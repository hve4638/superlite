//! SSH 원격 접속 — 시스템 OpenSSH subprocess 로 원격 데몬에 닿는 통로
//! (ws docs/decision/remote-ssh.md). SSH 프로토콜을 직접 구현하지 않는다: 인증·
//! ~/.ssh/config·ProxyJump 는 ssh 바이너리에 위임하고, exec 채널 하나(원격 명령의
//! stdin/stdout) 위에 통로를 연다 (open_tunnel → tunnel 모듈, ticket remote-ssh-robust).
//!
//! 원격 요구: sshd + 인증(키·agent, 또는 접속을 기다리는 창에 묻는 비밀번호·2FA 코드 — askpass.rs, ticket ssh-password-prompt) +
//! 바이너리 업로드·실행 가능한 unix 원격. 헬퍼는 별도 바이너리가 아니라 데몬 자신의
//! --tunnel 모드다 — "헬퍼가 곧 원격의 데몬" 대칭 (decision 2026-08-31). 데몬 바이너리는
//! 원격 OS·아키텍처에 맞는 것을 고른다 — 로컬 조회와 같은 규칙으로 앱 옆
//! daemon/<os>-<arch> (remote_daemon_bin → lib daemon_bin_for).

use std::path::PathBuf;
use std::process::Stdio;

use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};

/// `ssh://<host>/<절대경로>` 파싱 — 원격 워크스페이스 root 표기 (프론트·레지스트리 공용).
/// host 는 ~/.ssh/config 별칭 또는 user@host. 경로 유효성은 원격 데몬 attach 가 최종 검증.
/// 경로 없는 `ssh://<host>` 는 루트 없는 원격 빈 세션 (path "") — 시작 페이지 + 그 호스트
/// 탐색만 (relay 가 홈에 watch:false 로 attach).
pub fn parse_remote(s: &str) -> Option<(String, String)> {
    let rest = s.strip_prefix("ssh://")?;
    let (host, path) = match rest.find('/') {
        Some(slash) => rest.split_at(slash),
        None => (rest, ""),
    };
    if host.is_empty() || !host_ok(host) {
        return None;
    }
    Some((host.to_string(), path.to_string()))
}

/// host 가 ssh argv 로 안전한가 — '-' 선두는 ssh 옵션으로 해석된다 (옵션 주입 봉쇄).
/// 개행은 원격 명령 문자열의 줄 경계를 깨뜨린다.
fn host_ok(host: &str) -> bool {
    !host.starts_with('-') && !host.contains(['\n', '\r'])
}

/// ~/.ssh/config 를 Host 블록 단위로 읽는다 (읽기 전용) — (별칭, 옵션 줄들) 을 파일 순서로.
/// 와일드카드 패턴(*·?)과 부정(!)은 접속 대상 이름이 아니라 제외한다. Include 는 v0 미지원.
/// 옵션 줄은 공백 정규화된 "Key Value" 형 — 고정 스냅샷·drift 비교·`ssh -o` 재투입에 그대로
/// 쓴다 (ssh -o 는 config 와 같은 "Key Value" 표기를 받는다). Host 블록 밖(전역) 옵션은
/// ssh 가 config 에서 직접 읽으므로 스냅샷 대상이 아니다.
pub fn config_blocks() -> Vec<(String, Vec<String>)> {
    let Some(home) = home_dir() else { return Vec::new() };
    let Ok(text) = std::fs::read_to_string(home.join(".ssh").join("config")) else {
        return Vec::new();
    };
    let mut out: Vec<(String, Vec<String>)> = Vec::new();
    // 현재 Host 줄의 별칭들이 out 에서 차지하는 인덱스 — 옵션 줄을 각 별칭 블록에 복사
    let mut cur: Vec<usize> = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some(rest) = strip_keyword(line, "host") {
            // "Host a b" — 공백 구분 다중 별칭 ("Host=a" 형 '=' 구분은 드물어 v0 미지원)
            cur.clear();
            for name in rest.split_whitespace() {
                if name.contains(['*', '?', '!']) || out.iter().any(|(h, _)| h == name) {
                    continue;
                }
                out.push((name.to_string(), Vec::new()));
                cur.push(out.len() - 1);
            }
            continue;
        }
        if strip_keyword(line, "match").is_some() {
            cur.clear();
            continue;
        }
        let norm = line.split_whitespace().collect::<Vec<_>>().join(" ");
        for &i in &cur {
            out[i].1.push(norm.clone());
        }
    }
    out
}

// ---------------------------------------------------------------- 즐겨찾기·고정·최근 상태

/// superlite 가 별도로 관리하는 원격 탐색기 상태 (백엔드 머신의 설정 파일) — 즐겨찾기(선택적
/// 고정 스냅샷)·pane 접힘·호스트 행 접힘·호스트별 최근 폴더. ~/.ssh/config 는 건드리지 않는다.
#[derive(Default, serde::Serialize, serde::Deserialize)]
struct RemoteState {
    #[serde(default)]
    favorites: Vec<Favorite>,
    /// None = 아직 정한 적 없음 (첫 실행·구 파일) — load_state 가 한 번 정한다
    #[serde(default)]
    panes: Option<Panes>,
    /// 최근 폴더 목록을 접어 둔 host (기본은 펼침) — 호스트별 지속 (remote-explorer-polish)
    #[serde(default)]
    collapsed: Vec<String>,
    /// host → 경로 아이템 목록 (remote-path-items) — 고정(pinned) 단일 아이템이 위, 그 아래는 최근순.
    /// 항상 normalize_items 를 거친 형태로 저장한다
    #[serde(default)]
    items: std::collections::BTreeMap<String, Vec<Item>>,
    /// host → 접속 모드 (와이어 v54, ticket remote-mode-shell) — "lite"·"minimal". 없으면 full (기본값은 적지 않는다)
    #[serde(default)]
    modes: std::collections::BTreeMap<String, String>,
    /// 구 형식(2026-09-02 이전 고정 목록) — 읽을 때 favorites 로 옮긴다
    #[serde(default, skip_serializing)]
    pinned: Vec<Favorite>,
    /// 구 형식(2026-09-08 이전 최근 폴더 문자열 목록) — 읽을 때 items 로 옮긴다 (pin 없는 단일 아이템)
    #[serde(default, skip_serializing)]
    recent: std::collections::BTreeMap<String, Vec<String>>,
}

/// 호스트 아래 경로 아이템 — 단일 경로 또는 그룹(경로 여러 개 = 한 번에 여러 탭, 별칭 선택). 둘 다
/// pin 가능 (그룹 pin 은 2026-09-08 사용자 요청 — 최근 기록에 밀리지 않게). JSON 은
/// {path, pinned} | {alias?, paths, pinned}
#[derive(Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(untagged)]
pub enum Item {
    Group {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        alias: Option<String>,
        paths: Vec<String>,
        #[serde(default)]
        pinned: bool,
    },
    Path {
        path: String,
        #[serde(default)]
        pinned: bool,
    },
}

impl Item {
    fn pinned(&self) -> bool {
        matches!(self, Item::Path { pinned: true, .. } | Item::Group { pinned: true, .. })
    }
}

/// 아이템 목록 정규화 — 프론트가 보낸 목록(set-items)과 record_recent 결과가 모두 거친다.
/// 규칙: 경로는 절대 경로만, 평면(최상위·각 그룹)마다 같은 경로는 앞의 것 하나(뒤에 온 쪽이 사라진다 —
/// 이동·복사 병합), 멤버가 하나 남은 그룹은 단일 아이템으로 풀리고 별칭도 버린다, 빈 그룹 제거, 빈 별칭은
/// 없음, pin 된 아이템(단일·그룹)이 맨 위(안정 분할 — pin 끼리의 순서는 그대로), pin 안 된 단일 아이템만
/// RECENT_MAX 상한 (pin·그룹은 상한 밖)
fn normalize_items(items: Vec<Item>) -> Vec<Item> {
    let abs = |p: &String| p.starts_with('/');
    let mut top: Vec<String> = Vec::new();
    let mut out: Vec<Item> = Vec::new();
    for it in items {
        let it = match it {
            Item::Group { alias, paths, pinned } => {
                let mut ps: Vec<String> = Vec::new();
                for p in paths.into_iter().filter(abs) {
                    if !ps.contains(&p) {
                        ps.push(p);
                    }
                }
                match ps.len() {
                    0 => continue,
                    1 => Item::Path { path: ps.remove(0), pinned },
                    _ => Item::Group { alias: alias.map(|a| a.trim().to_string()).filter(|a| !a.is_empty()), paths: ps, pinned },
                }
            }
            p => p,
        };
        if let Item::Path { path, .. } = &it {
            if !abs(path) || top.contains(path) {
                continue;
            }
            top.push(path.clone());
        }
        out.push(it);
    }
    let (mut pins, rest): (Vec<Item>, Vec<Item>) = out.into_iter().partition(Item::pinned);
    let mut unpinned = 0;
    pins.extend(rest.into_iter().filter(|i| {
        if matches!(i, Item::Path { .. }) {
            unpinned += 1;
            unpinned <= RECENT_MAX
        } else {
            true
        }
    }));
    pins
}

#[derive(serde::Serialize, serde::Deserialize)]
struct Favorite {
    host: String,
    /// 고정(fix) 시점의 config 블록 옵션 줄 — 있으면 접속 시 `-o` 로 재투입하므로 config 에서
    /// 사라져도 접속되고, config 가 바뀌어도 이 저장본이 우선한다. None = 고정 안 함
    #[serde(default)]
    options: Option<Vec<String>>,
    /// '이 경고 숨김' 으로 인정한 config 상태 키 — 그 상태인 동안만 drift 표시를 끈다
    #[serde(default)]
    ack: Option<String>,
}

/// pane 접힘 상태 — 전역 (새 창에도 반영)
#[derive(Clone, Copy, serde::Serialize, serde::Deserialize)]
pub struct Panes {
    pub favorite: bool,
    pub all: bool,
}

impl Default for Panes {
    fn default() -> Self {
        Panes { favorite: true, all: true }
    }
}

/// 사실상 한도 없음 (2026-09-07 사용자 결정 — 10 은 밀려남이 눈에 띄었다)
const RECENT_MAX: usize = 128;

/// 원격 탐색기 한 항목 — 프론트 응답 형태
#[derive(serde::Serialize)]
pub struct HostEntry {
    pub name: String,
    pub favorite: bool,
    pub pinned: bool,
    /// 고정 저장본과 현재 config 블록이 다름 (사라짐 포함) — 인정(ack)한 상태면 false
    pub drift: bool,
    /// config 에 없고 고정도 안 됨 (즐겨찾기만 남은 host) — 접속 시도는 ssh 가 거절한다
    pub missing: bool,
    /// 접속 모드 full|lite|minimal (와이어 v54)
    pub mode: String,
}

/// 접속 모드 값 — remote.json modes 와 attach 의 mode 가 같은 낱말을 쓴다 (remote-mode-lite 가 lite 를 이어 쓴다)
pub const MODES: [&str; 3] = ["full", "lite", "minimal"];

fn mode_in(st: &RemoteState, host: &str) -> String {
    st.modes.get(host).filter(|m| MODES.contains(&m.as_str())).cloned().unwrap_or_else(|| "full".into())
}

/// 원격 머신의 접속 모드 — 접속을 시작할 때 relay 가 한 번 읽는다
pub fn connect_mode(host: &str) -> String {
    mode_in(&load_state(), host)
}

/// 원격 탐색기 전체 응답 — FAVORITE pane(즐겨찾기 순), ALL pane(config 순, 즐겨찾기 표시),
/// pane 접힘, 접어 둔 host, 호스트별 경로 아이템
#[derive(serde::Serialize)]
pub struct HostList {
    pub favorites: Vec<HostEntry>,
    pub all: Vec<HostEntry>,
    pub panes: Panes,
    pub collapsed: Vec<String>,
    pub items: std::collections::BTreeMap<String, Vec<Item>>,
}

/// 채널별 분리 (release-channel 결정) — dev 는 superlite-dev/remote.json. 폴더 규칙은 config_dir 하나
fn state_path() -> Option<PathBuf> {
    superlite_common::config_dir().map(|d| d.join("remote.json"))
}

fn load_state() -> RemoteState {
    let mut st: RemoteState = state_path()
        .and_then(|p| std::fs::read(p).ok())
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    // 구 형식 이전 — 고정이었던 host 는 고정된 즐겨찾기로
    for p in st.pinned.drain(..) {
        if !st.favorites.iter().any(|f| f.host == p.host) {
            st.favorites.push(p);
        }
    }
    // 구 형식 이전 — 최근 폴더 문자열 목록은 pin 없는 단일 아이템으로 (items 가 이미 있으면 그쪽 우선)
    for (host, paths) in std::mem::take(&mut st.recent) {
        st.items.entry(host).or_insert_with(|| {
            normalize_items(paths.into_iter().map(|path| Item::Path { path, pinned: false }).collect())
        });
    }
    // pane 초기값은 딱 한 번 — 즐겨찾기가 없으면 FAVORITE 닫힘·ALL 열림, 있으면 둘 다 열림. 그 뒤는
    // 사용자가 접고 펼친 대로만 (2026-09-07 개정: 종전의 "즐겨찾기가 비면 항상 강제" 는 헤더 클릭이
    // 되돌아가고 즐겨찾기 추가 순간 상태가 뒤바뀌는 버그였다). 다음 save 에 굳는다
    if st.panes.is_none() {
        st.panes = Some(if st.favorites.is_empty() { Panes { favorite: false, all: true } } else { Panes::default() });
    }
    st
}

fn save_state(st: &RemoteState) -> Result<(), String> {
    let p = state_path().ok_or("설정 디렉터리를 알 수 없음")?;
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    std::fs::write(&p, serde_json::to_vec_pretty(st).unwrap()).map_err(|e| e.to_string())
}

/// config 블록 상태의 비교 키 — 부재와 "옵션 없는 블록" 을 구분한다
fn block_key(block: Option<&[String]>) -> String {
    match block {
        None => "\u{0}absent".into(),
        Some(lines) => lines.join("\n"),
    }
}

/// 원격 탐색기 목록. favorites 는 즐겨찾기 순서(고정 항목은 config 에서 사라져도 남고 저장본으로
/// 접속, 고정 안 한 항목은 missing 표시), all 은 config 순서 전체(즐겨찾기 여부 표시).
/// panes·collapsed 는 저장값 그대로 (초기값은 load_state 가 한 번 정한다).
pub fn host_list() -> HostList {
    let st = load_state();
    let blocks = config_blocks();
    let favorites: Vec<HostEntry> = st
        .favorites
        .iter()
        .map(|f| {
            let cur = blocks.iter().find(|(h, _)| *h == f.host).map(|(_, o)| o.as_slice());
            let key = block_key(cur);
            let drift = match &f.options {
                Some(opts) => key != block_key(Some(opts)) && f.ack.as_deref() != Some(key.as_str()),
                None => false,
            };
            HostEntry {
                name: f.host.clone(),
                favorite: true,
                pinned: f.options.is_some(),
                drift,
                missing: cur.is_none() && f.options.is_none(),
                mode: mode_in(&st, &f.host),
            }
        })
        .collect();
    let all = blocks
        .iter()
        .map(|(h, _)| HostEntry {
            name: h.clone(),
            favorite: st.favorites.iter().any(|f| f.host == *h),
            pinned: false,
            drift: false,
            missing: false,
            mode: mode_in(&st, h),
        })
        .collect();
    let panes = st.panes.unwrap_or_default();
    HostList { favorites, all, panes, collapsed: st.collapsed, items: st.items }
}

/// 상태 변경 한 번 — op: fav·unfav·pin·unpin·ack·refresh·set-items·pane·expand. 성공 시 갱신된 목록.
/// pin 은 즐겨찾기에서만(사용자 결정) config 블록을 스냅샷, unfav 는 고정도 함께 버린다.
/// ack = 현재 config 상태를 인정(경고만 끈다), refresh = 저장본을 현재 config 로 교체.
/// set-items 는 호스트의 경로 아이템 목록 교체(q.items = JSON 배열 — pin·그룹·순서·별칭·제거를 프론트가
/// 계산해 통째로 보내고 relay 는 normalize_items 로 검증한다. 시작 페이지 Pinned 의 set_pinned 와 같은
/// 방식 — op 를 다섯 개 늘리는 대신 하나. 대가: attach 의 record_recent 와 경합하면 프론트 스냅샷이
/// 그 최근 항목을 덮을 수 있다 — 세션 변화마다 목록을 다시 읽으므로 감수).
/// pane 은 접힘 상태(q.host = favorite|all, q.open = 0|1),
/// expand 는 호스트 행의 경로 아이템 펼침(q.open = 0|1 — 0 이면 collapsed 에 기록).
/// mode 는 접속 모드(q.mode = full|lite|minimal, 와이어 v54) — full 은 항목을 지운다.
pub fn update_state(op: &str, q: &std::collections::HashMap<String, String>) -> Result<HostList, String> {
    let host = q.get("host").map(String::as_str).unwrap_or("");
    if host.is_empty() || !host_ok(host) {
        return Err("잘못된 host".into());
    }
    let mut st = load_state();
    let cur = || {
        config_blocks().into_iter().find(|(h, _)| h == host).map(|(_, o)| o)
    };
    fn fav_of<'a>(st: &'a mut RemoteState, host: &str) -> Option<&'a mut Favorite> {
        st.favorites.iter_mut().find(|f| f.host == host)
    }
    match op {
        "fav" => {
            if !st.favorites.iter().any(|f| f.host == host) {
                st.favorites.push(Favorite { host: host.to_string(), options: None, ack: None });
            }
        }
        "unfav" => st.favorites.retain(|f| f.host != host),
        "pin" => {
            let options = cur().ok_or("~/.ssh/config 에 없는 host")?;
            let f = fav_of(&mut st, host).ok_or("즐겨찾기가 아닌 host 는 고정할 수 없음")?;
            if f.options.is_none() {
                f.options = Some(options);
                f.ack = None;
            }
        }
        "unpin" => {
            let f = fav_of(&mut st, host).ok_or("즐겨찾기가 아닌 host")?;
            f.options = None;
            f.ack = None;
        }
        "ack" | "refresh" => {
            let block = cur();
            let f = fav_of(&mut st, host).filter(|f| f.options.is_some()).ok_or("고정되지 않은 host")?;
            if op == "ack" {
                f.ack = Some(block_key(block.as_deref()));
            } else {
                f.options = Some(block.ok_or("~/.ssh/config 에 없는 host")?);
                f.ack = None;
            }
        }
        "set-items" => {
            let raw = q.get("items").map(String::as_str).unwrap_or("[]");
            let items: Vec<Item> = serde_json::from_str(raw).map_err(|e| format!("items 형식 오류: {e}"))?;
            let items = normalize_items(items);
            if items.is_empty() {
                st.items.remove(host);
            } else {
                st.items.insert(host.to_string(), items);
            }
        }
        "pane" => {
            let open = q.get("open").map(String::as_str) == Some("1");
            let panes = st.panes.get_or_insert_with(Panes::default);
            match host {
                "favorite" => panes.favorite = open,
                "all" => panes.all = open,
                _ => return Err("알 수 없는 pane".into()),
            }
        }
        "mode" => match q.get("mode").map(String::as_str) {
            Some("full") => {
                st.modes.remove(host);
            }
            Some(m) if MODES.contains(&m) => {
                st.modes.insert(host.to_string(), m.to_string());
            }
            _ => return Err("알 수 없는 접속 모드".into()),
        },
        "expand" => {
            let open = q.get("open").map(String::as_str) == Some("1");
            st.collapsed.retain(|h| h != host);
            if !open {
                st.collapsed.push(host.to_string());
            }
        }
        _ => return Err("알 수 없는 op".into()),
    }
    save_state(&st)?;
    Ok(host_list())
}

/// 최근 폴더 기록 — relay 가 원격 attach 성공(데몬이 돌려준 정규화 경로) 시 부른다.
/// pin 안 된 단일 아이템은 pin 바로 아래 맨 위로 (있던 것은 옮기고 없던 것은 새로), pin 된 것은 자리
/// 그대로. 그룹 안의 같은 경로는 다른 평면이라 건드리지 않는다. 상한은 normalize_items. 저장 실패는
/// 로그만 (접속에는 무관)
pub fn record_recent(host: &str, path: &str) {
    let mut st = load_state();
    let list = st.items.entry(host.to_string()).or_default();
    if let Some(pos) = list.iter().position(|i| matches!(i, Item::Path { path: p, .. } if p == path)) {
        if matches!(list[pos], Item::Path { pinned: true, .. }) {
            return;
        }
        list.remove(pos);
    }
    let at = list.iter().take_while(|i| i.pinned()).count();
    list.insert(at, Item::Path { path: path.to_string(), pinned: false });
    *list = normalize_items(std::mem::take(list));
    if let Err(e) = save_state(&st) {
        eprintln!("backend: 최근 폴더 저장 실패: {e}");
    }
}

/// ssh_config 키워드는 대소문자 무관 — 키워드 뒤 공백까지 확인해 "Hostname" 오인을 막는다
fn strip_keyword<'a>(line: &'a str, kw: &str) -> Option<&'a str> {
    let (head, rest) = line.split_at_checked(kw.len())?;
    (head.eq_ignore_ascii_case(kw) && rest.starts_with([' ', '\t'])).then_some(rest)
}

pub(crate) fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

/// 공통 ssh 명령 골격 — 질문 통로(askpass::configure — 창에 묻거나 기억한 비밀번호로 답하고, 둘 다 아니면 BatchMode). 원격 머신마다 ssh 는 통로
/// 하나(tunnel 모듈)라 ControlMaster 를 쓰지 않는다 — 망 변화 뒤 멈춘 마스터가 새 접속까지 막는다 (ticket remote-ssh-robust). opts 는 ssh_opts 로
/// 접속 시작 시 한 번 읽어 넘긴다. kill_on_drop — 접속 태스크 abort(대화상자 취소·창 닫기)가 곧 ssh 종료여야 askpass 실패 뒤 ssh 가 빈 비밀번호를
/// 보내는 일이 없다
fn ssh_cmd(host: &str, opts: &[String]) -> Command {
    let mut c = Command::new("ssh");
    crate::askpass::configure(&mut c, host);
    // 사용자 ~/.ssh/config 의 ControlPath 도 막는다 — 명령줄 -o 가 먼저 읽혀 이긴다. Windows OpenSSH 는 ControlMaster 미지원이라 그럴 일이 없다
    #[cfg(unix)]
    c.arg("-o").arg("ControlPath=none");
    for line in opts {
        c.arg("-o").arg(line);
    }
    // 응답 없이 멈춘 연결(망 변화 뒤 FIN·RST 가 오지 않는 TCP)을 ssh 가 끝내게 한다. relay 는 ssh 가 끝나야 끊김을 알고, 그래야 프런트
    // 재시도가 돈다 (ticket remote-ssh-robust). 이 곱(60초)은 인증 중 서버 응답 대기 상한이기도 해서 (실측 OpenSSH 9.6) 더 줄이면 푸시
    // 2FA 처럼 답이 늦는 서버가 접속에 실패한다. ConnectTimeout 은 TCP·배너까지인데 ProxyJump 면 경유지 인증이 그 안에 들어 입력할
    // 시간을 둔다. 고정 저장본 옵션이 먼저라 그쪽이 이긴다
    c.arg("-o").arg("ServerAliveInterval=15");
    c.arg("-o").arg("ServerAliveCountMax=4");
    c.arg("-o").arg("ConnectTimeout=60");
    // CREATE_NO_WINDOW(0x08000000) — GUI 앱(콘솔 없음)이 콘솔 프로그램을 spawn 하면 Windows 가
    // 새 콘솔 창을 만들어 접속마다 빈 창이 깜빡인다. stdio 는 전부 파이프라 콘솔이 필요 없다
    #[cfg(windows)]
    c.creation_flags(0x0800_0000);
    c.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    c.kill_on_drop(true);
    c.arg(host);
    c
}

/// Minimal 데몬(데몬 `--minimal`)에 넘기는 ssh 호출 골격 (와이어 v54) — ssh_cmd 와 같은 옵션·askpass 환경을 {program, args, host, env} 로.
/// 묻는 창이 있는 접속(askpass::ConvGuard::scope) 안에서 부른다. 데몬이 원격 이름 앞에 -t/-T 를, 뒤에 원격 명령을 붙이고 ssh 마다 nonce 를 바꾼다
pub fn ssh_skeleton(host: &str, opts: &[String]) -> serde_json::Value {
    let c = ssh_cmd(host, opts);
    let std = c.as_std();
    let mut args: Vec<String> = std.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
    args.pop(); // 끝의 host
    let env: serde_json::Map<String, serde_json::Value> = std
        .get_envs()
        .filter_map(|(k, v)| Some((k.to_string_lossy().into_owned(), serde_json::Value::String(v?.to_string_lossy().into_owned()))))
        .collect();
    serde_json::json!({"program": std.get_program().to_string_lossy(), "args": args, "host": host, "env": env})
}

/// 헬퍼를 원격에 둘 수 없었다는 표식 (와이어 v54) — 해당 OS·arch 바이너리 없음, 업로드 실패(용량 부족 등), 헬퍼 실행 불가(noexec 126·127).
/// tunnel 이 이 접두를 떼어 Failure.helper 로 옮기고, 프런트는 close 4504 로 받아 Minimal 로 열지 묻는다
pub(crate) const HELPER_FAIL: &str = "\u{1}helper:";

fn helper_fail(e: String) -> String {
    format!("{HELPER_FAIL}{e}")
}

/// 호스트의 고정 저장본 ssh 옵션 — config 보다 명령줄 -o 가 우선하므로 config 가 바뀌거나
/// 사라져도 고정 시점 설정으로 접속한다 (사용자 결정: 고정 = 저장본으로 접속). 고정 안 한
/// 호스트는 빈 목록. 접속 한 번에 remote.json 을 한 번만 읽도록 호출자가 넘긴다
pub fn ssh_opts(host: &str) -> Vec<String> {
    load_state().favorites.into_iter().find(|f| f.host == host).and_then(|f| f.options).unwrap_or_default()
}

/// 원격에서 sh 스크립트 1회 — stdin 으로 보낸다 (로그인 셸이 sh 계열이 아니어도 같은 문법, 인자 인용은 스크립트 안에서). 통로가 없으면 창 없이
/// 연다 (tunnel::proc). 접속 실패는 Err 이고, 원격 명령은 끝까지 돈다
#[cfg_attr(test, allow(dead_code))] // remote.rs 테스트는 ssh 없이 sh 로 돈다
pub async fn exec(host: &str, script: &str) -> Result<std::process::Output, String> {
    if !host_ok(host) {
        return Err("잘못된 host".into());
    }
    let mut p = crate::tunnel::proc(host, "sh -s").await?;
    if let Some(mut si) = p.stdin.take() {
        let _ = si.write_all(script.as_bytes()).await;
        let _ = si.shutdown().await;
    }
    p.wait_with_output().await
}

/// stderr 없이 끝난 ssh 의 종료 사유. 원격 명령이 시그널로 죽으면 sshd 는 exit-status 대신 exit-signal 을 보내고
/// OpenSSH 클라이언트는 -1 로 끝난다 — Windows 는 -1 그대로, unix 는 255 (ticket remote-attach-drop-clean-fails: 잘린
/// 헬퍼가 SIGSEGV 로 죽은 것이 "ssh 실패 (exit Some(-1))" 로 보였다). 255 는 접속 실패 코드이기도 하지만 그때는 stderr 에
/// 사유가 남는다. lib.rs 의 attach 전 끊김도 쓴다
pub(crate) fn silent_exit(status: std::process::ExitStatus) -> String {
    match status.code() {
        Some(c @ (-1 | 255)) => format!("원격 프로그램이 비정상 종료됨 (시그널 등, ssh exit {c})"),
        Some(c) => format!("원격 명령 실패 (exit {c})"),
        None => "ssh 프로세스가 시그널로 종료됨".into(),
    }
}

/// 원격 기본 정보 — 홈 경로와 OS·아키텍처 (통로를 열 때 한 번 읽는다). os/arch 는 데몬 바이너리 선택 키.
#[derive(Clone)]
pub struct RemoteInfo {
    pub home: String,
    /// std::env::consts::OS 표기 (linux·macos) — uname -s 를 정규화
    pub os: String,
    /// std::env::consts::ARCH 표기 (x86_64·aarch64) — uname -m 을 정규화
    pub arch: String,
}

/// 접속 단계 통보 채널 — relay 가 프론트에 connectStage 이벤트로 흘린다 (ssh-connect-status).
/// (단계, 부가 바이트 수 — upload 만). None 이면 통보 없음 (clean_remote 등)
pub type StageTx = tokio::sync::mpsc::UnboundedSender<(&'static str, Option<u64>)>;

fn stage(tx: Option<&StageTx>, s: &'static str, bytes: Option<u64>) {
    if let Some(tx) = tx {
        let _ = tx.send((s, bytes));
    }
}

/// `~` 표기 해석 — 프론트는 원격 홈 경로를 모르므로 세션 root 를 `ssh://host/~`(홈) 또는
/// `ssh://host/~/sub` 로 적는다. attach 직전 원격 $HOME(RemoteInfo.home)으로 치환한다.
/// '~' 가 아니면 그대로.
pub fn expand_home(home: &str, path: &str) -> String {
    match path.strip_prefix("/~").filter(|r| r.is_empty() || r.starts_with('/')) {
        Some(rest) => format!("{home}{rest}"),
        None => path.to_string(),
    }
}

/// 원격 OS·아키텍처용 데몬 바이너리 — 로컬 조회와 같은 규칙(앱 옆 `daemon/<os>-<arch>`,
/// crate::daemon_bin_for). Windows 배포 세트가 musl 정적 daemon/linux-x86_64·linux-aarch64 를 동봉한다
/// (build.sh). 없으면 그 OS·아키텍처를 지원하지 않는다고 알린다
fn remote_daemon_bin(info: &RemoteInfo) -> Result<PathBuf, String> {
    crate::daemon_bin_for(&info.os, &info.arch)
}

/// 파일 업로드 명령 — stdin 의 정확히 len 바이트를 임시 파일(.$$ — 원격 셸 pid, 동시 접속 둘이 같은 파일을 쓰지 않게)로 받고, 내용이 data 와 같을
/// 때만 실행 비트를 붙여 t 로 옮긴다. 다르면 임시 파일을 지우고 실패. 업로드 중 접속 태스크가 abort 되면(프론트 WS 닫힘 — lib
/// connect_remote) ssh 의 stdin 이 닫히고 원격 cat 은 그 EOF 를 정상 종료로 받는다 — 검증 없이 옮기면 잘린 파일이 정상 경로에
/// 들어가고, 폴더가 내용 해시라 다시는 올리지 않는다 (ticket remote-attach-drop-clean-fails: lab 에 6 MB 중 2 MiB, 실행 시
/// SIGSEGV). 비교는 sha256 — Linux sha256sum(coreutils·busybox), macOS shasum. 둘 다 없으면 크기로 물러나고 접속은 막지 않는다.
/// 해시는 업로드할 때만 계산한다 — 존재 검사만 하는 보통 접속에는 비용이 없다
fn upload_cmd(t: &str, data: &[u8]) -> String {
    use sha2::Digest;
    let sha: String = sha2::Sha256::digest(data).iter().map(|b| format!("{b:02x}")).collect();
    let len = data.len();
    // 폴더가 내용 해시라 이미 있는 파일은 같은 내용이다 — 덮으면 떠 있는 데몬의 실행 파일이 바뀐다 (ticket relay-remote-bin-upload-race)
    // set -- <기대값> <받은 값> — sha256sum·shasum 은 "<해시>  -", wc -c 는 앞 공백이 붙어도 단어 분리로 첫 단어만 남는다
    // len 바이트는 폴더 만들기·파일 쓰기가 실패해도 head 가 끝까지 읽는다 — 남기면 원격 sh 가 바이너리를 다음 명령으로 읽는다. 사유는 실패한 도구의 stderr
    // (mkdir: cannot create directory ...) 가 마지막 줄로 남는다 (ticket relay-upload-mkdir-fail-message)
    format!(
        r#"head -c {len} | {{ mkdir -p "$(dirname "{t}")" && cat > "{t}.$$" || {{ cat > /dev/null; rm -f "{t}.$$"; false; }}; }} && {{ if command -v sha256sum >/dev/null 2>&1; then set -- {sha} $(sha256sum < "{t}.$$"); elif command -v shasum >/dev/null 2>&1; then set -- {sha} $(shasum -a 256 < "{t}.$$"); else set -- {len} $(wc -c < "{t}.$$"); fi; [ "$1" = "$2" ] || {{ rm -f "{t}.$$"; echo "받은 내용이 보낸 것과 다름 (전송 끊김?)" >&2; false; }}; }} && chmod +x "{t}.$$" && {{ [ -x "{t}" ] && rm -f "{t}.$$" || mv "{t}.$$" "{t}"; }}"#
    )
}

/// ssh 프로세스 하나로 연 통로 — 원격 쪽에서 헬퍼가 HELLO 를 낸 뒤의 상태. reader·writer 위에서 tunnel 모듈이 멀티플렉서를 시작한다
pub struct Opened {
    pub child: Child,
    pub reader: tokio::io::BufReader<tokio::process::ChildStdout>,
    pub writer: tokio::process::ChildStdin,
    pub info: RemoteInfo,
    /// 원격 헬퍼 경로 식 ("$HOME/...")
    pub bin: String,
    /// ssh·헬퍼 stderr 의 마지막 줄
    pub stderr_last: std::sync::Arc<std::sync::Mutex<String>>,
}

/// 통로 부트스트랩의 원격 셸 — `ssh <원격> sh -s` 의 stdin 으로 한 단계씩 보내고 표식 줄을 받는다. 단계마다 답을 받은 뒤 다음을 보내므로 셸이 stdin
/// 을 미리 읽어도(dash 등) 뒤따르는 바이트를 삼키지 않는다
struct Boot {
    child: Child,
    si: tokio::process::ChildStdin,
    so: tokio::io::BufReader<tokio::process::ChildStdout>,
    last: std::sync::Arc<std::sync::Mutex<String>>,
    stderr: tokio::task::JoinHandle<()>,
}

const MARK_A: &str = "SL-BOOT-A";
const MARK_B: &str = "SL-BOOT-B";

impl Boot {
    async fn send(&mut self, line: &str) -> Result<(), String> {
        if self.si.write_all(format!("{line}\n").as_bytes()).await.is_err() {
            return Err(self.failure().await);
        }
        Ok(())
    }

    /// ssh 가 끝난 사유 — stderr 마지막 줄, 비었으면 종료 코드
    async fn failure(&mut self) -> String {
        let status = tokio::time::timeout(std::time::Duration::from_secs(2), self.child.wait()).await;
        let _ = tokio::time::timeout(std::time::Duration::from_millis(500), &mut self.stderr).await;
        let last = self.last.lock().unwrap().clone();
        if !last.is_empty() {
            return last;
        }
        match status {
            Ok(Ok(st)) => silent_exit(st),
            _ => "ssh 가 응답 없이 끊겼다".into(),
        }
    }

    /// MARK_A 앞의 줄(로그인 스크립트 출력)을 버리고 MARK_A 와 MARK_B 사이의 줄을 돌려준다
    async fn answer(&mut self) -> Result<Vec<String>, String> {
        let mut out = Vec::new();
        let mut inside = false;
        loop {
            let mut l = String::new();
            match self.so.read_line(&mut l).await {
                Ok(0) | Err(_) => return Err(self.failure().await),
                Ok(_) => {}
            }
            let l = l.trim_end_matches(['\n', '\r']);
            match (inside, l) {
                (false, MARK_A) => inside = true,
                (true, MARK_B) => return Ok(out),
                (true, _) => out.push(l.to_string()),
                (false, _) => {}
            }
        }
    }

    /// 파일 하나 올리기 — 명령을 보내고 원격이 받을 준비가 된 뒤(표식)에 내용을 보낸다. after 는 받은 뒤 이어 할 셸 명령
    async fn upload(&mut self, target: &str, data: &[u8], after: &str) -> Result<(), String> {
        self.send(&format!(r#"printf '{MARK_A}\n{MARK_B}\n'; {}{after}; printf '{MARK_A}\n%s\n{MARK_B}\n' "$?""#, upload_cmd(target, data))).await?;
        self.answer().await?;
        if self.si.write_all(data).await.is_err() {
            return Err(self.failure().await);
        }
        let rc = self.answer().await?;
        if rc.first().map(String::as_str) != Some("0") {
            return Err(self.last.lock().unwrap().clone());
        }
        Ok(())
    }
}

/// 통로 열기 — ssh 프로세스 하나 안에서 원격 정보 조회·헬퍼 배치·헬퍼 시작까지 한다. 인증이 한 번이다 (ControlMaster 가 없는 Windows 에서 2FA 를
/// 거듭 묻지 않는다). 헬퍼는 원격 OS·아키텍처에 맞춘다 (remote_daemon_bin). 폴더 키는 버전이 아니라 바이너리 내용 해시 (common build_id — 원격
/// 데몬의 IPC 주소 키와 같은 값) 라 재빌드가 곧 재배포이고 다른 빌드끼리 섞이지 않는다
/// 이 PC 에서 원격 머신의 sshd 까지 지금 닿는가 — 인증은 하지 않는다. PreferredAuthentications=none 이면 ssh 가 키 교환까지 하고 거부를 받아 끝나므로 ProxyJump 까지 실제
/// 접속과 같은 경로를 보면서 인증 실패가 쌓이지 않고(sshd 는 첫 none 을 실패로 세지 않는다) 2FA 도 울리지 않는다. 입력이 필요한 경유지는 BatchMode 로 실패한다 — 그때는 false 라 판정이 늦어질 뿐이다
pub async fn path_ok(host: &str, opts: &[String]) -> bool {
    let mut o = vec!["ConnectTimeout=3".to_string(), "BatchMode=yes".to_string(), "PreferredAuthentications=none".to_string()];
    o.extend_from_slice(opts);
    let mut c = ssh_cmd(host, &o);
    c.arg("true").stdin(Stdio::null());
    match tokio::time::timeout(std::time::Duration::from_secs(4), c.output()).await {
        Ok(Ok(out)) => out.status.success() || String::from_utf8_lossy(&out.stderr).contains("Permission denied ("),
        _ => false,
    }
}

pub async fn open_tunnel(host: &str, opts: &[String], tx: Option<&StageTx>) -> Result<Opened, String> {
    if !host_ok(host) {
        return Err("잘못된 host".into());
    }
    stage(tx, "ssh", None);
    let mut child = ssh_cmd(host, opts).arg("sh -s").spawn().map_err(|e| format!("ssh 실행 실패: {e}"))?;
    let si = child.stdin.take().unwrap();
    let so = tokio::io::BufReader::new(child.stdout.take().unwrap());
    let stderr = child.stderr.take().unwrap();
    let last = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
    let (h, l) = (host.to_string(), last.clone());
    // stderr 는 백엔드 로그로 흘리면서 마지막 줄을 남긴다. 통로가 사는 동안 계속 읽는다 (안 읽으면 ssh 가 막힌다)
    let stderr = tokio::spawn(async move {
        let mut lines = tokio::io::BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            eprintln!("backend: ssh {h}: {line}");
            if !line.trim().is_empty() {
                *l.lock().unwrap() = line;
            }
        }
    });
    let mut b = Boot { child, si, so, last: last.clone(), stderr };

    b.send(&format!(r#"printf '{MARK_A}\n%s\n%s\n%s\n{MARK_B}\n' "$HOME" "$(uname -s)" "$(uname -m)""#)).await?;
    let a = b.answer().await?;
    let info = parse_info(&a).ok_or("원격 정보($HOME·uname) 확인 실패")?;

    let bin = remote_daemon_bin(&info).map_err(helper_fail)?;
    let data = std::fs::read(&bin).map_err(|e| format!("데몬 바이너리 읽기 실패 {}: {e}", bin.display()))?;
    let dir = format!("$HOME/.cache/{}/bin/{:016x}", superlite_common::SLUG, superlite_common::fnv64(&data));
    let target = format!("{dir}/superlite-daemon");
    // 동봉 tmux (와이어 v17) 도 같은 폴더에 `tmux` 로 — 데몬이 자기 옆에서 먼저 찾는다. 동봉본이 없으면 원격의 tmux 에 맡긴다
    let tmux = crate::tmux_bin_for(&info.os, &info.arch).and_then(|p| std::fs::read(p).ok());
    let tmux_target = format!("{dir}/tmux");
    // 셸 심(ticket cli-control-discussion)은 하위 폴더 cli/ 에 `superlite` + `sl` 링크로 — 데몬이 그 폴더만 PATH 앞에 넣는다 (데몬 폴더째 넣으면 동봉
    // tmux 가 사용자 tmux 를 가린다). 폴더 키는 데몬 해시 그대로 — 심만 바뀐 빌드는 데몬이 같은 폴더의 옛 심을 쓴다 (데몬과 함께 바뀌는 게 보통)
    let cli = crate::cli_bin_for(&info.os, &info.arch).and_then(|p| std::fs::read(p).ok());
    let cli_target = format!("{dir}/cli/superlite");
    stage(tx, "helper", None);
    b.send(&format!(
        r#"printf '{MARK_A}\n'; test -x "{target}" && echo D; test -x "{tmux_target}" && echo T; test -x "{cli_target}" && echo C; printf '{MARK_B}\n'"#
    ))
    .await?;
    let have = b.answer().await?.concat();
    if !have.contains('D') {
        stage(tx, "upload", Some(data.len() as u64));
        b.upload(&target, &data, "").await.map_err(|e| helper_fail(format!("헬퍼 업로드 실패: {e}")))?;
        eprintln!("backend: ssh {host} — 헬퍼 업로드 완료 ({} bytes)", data.len());
    }
    if let Some(t) = tmux.filter(|_| !have.contains('T')) {
        stage(tx, "upload", Some(t.len() as u64));
        b.upload(&tmux_target, &t, "").await.map_err(|e| helper_fail(format!("tmux 업로드 실패: {e}")))?;
        eprintln!("backend: ssh {host} — tmux 업로드 완료 ({} bytes)", t.len());
    }
    if let Some(c) = cli.filter(|_| !have.contains('C')) {
        stage(tx, "upload", Some(c.len() as u64));
        let link = format!(r#" && ln -sfn superlite "{dir}/cli/sl""#);
        b.upload(&cli_target, &c, &link).await.map_err(|e| helper_fail(format!("셸 심 업로드 실패: {e}")))?;
        eprintln!("backend: ssh {host} — 셸 심 업로드 완료 ({} bytes)", c.len());
    }

    stage(tx, "daemon", None);
    b.send(&helper_start(host, opts, &target)).await?;
    let mut hello = String::new();
    match b.so.read_line(&mut hello).await {
        Ok(n) if n > 0 && hello.trim_end() == superlite_tunnel::HELLO => {}
        _ => {
            let reason = b.failure().await;
            // 126(실행 권한 없음 — noexec)·127(없음) 은 헬퍼를 둘 수 없는 머신이다
            let code = b.child.try_wait().ok().flatten().and_then(|s| s.code());
            return Err(if matches!(code, Some(126 | 127)) { helper_fail(reason) } else { reason });
        }
    }
    let Boot { child, si, so, last, .. } = b;
    Ok(Opened { child, reader: so, writer: si, info, bin: target, stderr_last: last })
}

/// 헬퍼 시작 줄 — 이 줄 이후 stdin·stdout 은 통로다. 데모 relay 면 원격 데몬도 원격 머신의 데모 폴더로 (ticket demo-tmux-server-lifecycle)
fn helper_start(host: &str, opts: &[String], bin: &str) -> String {
    let mut cmd = format!(r#"exec "{bin}" --tunnel"#);
    if let Some(d) = crate::demo() {
        cmd.push_str(&format!(" --demo {}", d.remote_tag));
        demo_record_remote(d, host, opts, bin);
    }
    cmd
}

/// 원격 답 세 줄 (홈·uname -s·uname -m) — darwin→macos·arm64→aarch64 정규화
fn parse_info(lines: &[String]) -> Option<RemoteInfo> {
    let home = lines.first()?.trim_end_matches('/').to_string();
    let os = lines.get(1)?.trim().to_ascii_lowercase();
    let arch = lines.get(2)?.trim().to_string();
    if home.is_empty() || os.is_empty() || arch.is_empty() {
        return None;
    }
    let os = match os.as_str() {
        "darwin" => "macos".into(),
        o => o.to_string(),
    };
    let arch = match arch.as_str() {
        "arm64" => "aarch64".into(),
        "amd64" => "x86_64".into(),
        a => a.to_string(),
    };
    Some(RemoteInfo { home, os, arch })
}

/// 데모가 접속한 원격 머신을 데모 폴더의 remotes 에 한 줄씩 (같은 줄은 한 번만) — 데몬 `--demo-guard` 가 relay 종료 뒤 읽어
/// `ssh <host> "<bin>" --demo-clean <원격 데모 이름>` 을 보낸다. 적지 못하면 그 원격 쪽은 정리되지 않을 뿐이라 로그만 남긴다
fn demo_record_remote(d: &crate::Demo, host: &str, opts: &[String], bin: &str) {
    use std::io::Write;
    let path = d.dir.join(superlite_common::DEMO_REMOTES);
    let line = serde_json::json!({"host": host, "opts": opts, "bin": bin, "tag": d.remote_tag}).to_string();
    if std::fs::read_to_string(&path).is_ok_and(|t| t.lines().any(|l| l == line)) {
        return;
    }
    let res = std::fs::OpenOptions::new().append(true).create(true).open(&path).and_then(|mut f| writeln!(f, "{line}"));
    if let Err(e) = res {
        eprintln!("backend: 데모 원격 목록 기록 실패 {}: {e}", path.display());
    }
}

/// 포트 포워드 대상 host 검사 — 원격 쪽 tcp 스트림의 접속 대상이 된다 (forward.rs)
pub fn forward_target_ok(host: &str) -> bool {
    !(host.is_empty() || host.starts_with('-') || host.contains(|c: char| c.is_whitespace() || c.is_control() || c == '/'))
}

/// 원격 문제 데몬 정리 — 헬퍼 배치 보장 후 `ssh host superlite-daemon --clean`. 헬퍼가
/// 곧 원격의 데몬이므로 정리 명령도 같은 바이너리다. 반환은 --clean 의 stdout
pub async fn clean_remote(host: &str) -> Result<String, String> {
    if !host_ok(host) {
        return Err("잘못된 host".into());
    }
    // 정리 명령 전 단계(접속·헬퍼 배치)의 실패와 정리 명령 자체의 실패를 가른다 — 앞쪽이면 원격에 손이 닿지 않았다
    let not_run = |e: String| format!("정리 명령을 실행하지 못함 (정리 안 됨): {e}");
    let bin = crate::tunnel::get(host).await.map_err(not_run)?.bin.clone();
    let p = crate::tunnel::proc(host, &format!(r#""{bin}" --clean"#)).await.map_err(not_run)?;
    let out = p.wait_with_output().await.map_err(not_run)?;
    if !out.status.success() {
        return Err(format!("정리 명령이 원격에서 끝까지 실행되지 못함: {}", crate::rplugins::failed(&out)));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// 올릴 항목 하나 — 상대 경로, 실제 경로, 메타데이터(심링크는 대상의 것)
pub(crate) struct Entry {
    pub(crate) rel: String,
    pub(crate) path: PathBuf,
    pub(crate) md: std::fs::Metadata,
}

/// 폴더 아래 파일·폴더를 경로순으로 (같은 내용은 같은 바이트·같은 해시). 심링크는 따라간다(대상이 폴더면 안으로 —
/// node_modules/.bin 류), .git 은 건너뛴다
pub(crate) fn walk_dir(root: &std::path::Path) -> Result<Vec<Entry>, String> {
    fn walk(dir: &std::path::Path, rel: &str, depth: usize, out: &mut Vec<Entry>) -> Result<(), String> {
        if depth > 32 {
            return Err(format!("폴더가 너무 깊다(심링크 순환?): {rel}"));
        }
        let mut items: Vec<_> = std::fs::read_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))?.flatten().collect();
        items.sort_by_key(|e| e.file_name());
        for e in items {
            let name = e.file_name().to_string_lossy().into_owned();
            if name == ".git" {
                continue;
            }
            let path = e.path();
            let r = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            let md = std::fs::metadata(&path).map_err(|e| format!("{}: {e}", path.display()))?; // 심링크는 대상으로
            if md.is_dir() {
                out.push(Entry { rel: r.clone(), path: path.clone(), md });
                walk(&path, &r, depth + 1, out)?;
            } else if md.is_file() {
                out.push(Entry { rel: r, path, md });
            }
        }
        Ok(())
    }
    let mut out = Vec::new();
    walk(root, "", 0, &mut out)?;
    Ok(out)
}

/// tar 에 실을 모드. unix 는 파일 시스템 권한 그대로. Windows relay 는 실행 비트가 없어 폴더 755, 파일은 내용이 ELF(\x7fELF)나
/// `#!` 로 시작하면 755 그 밖은 644 — 호스트 Windows 가 받아 둔 Linux 바이너리·스크립트(ticket plugin-fetch-deploy, slcode
/// zip 대조: 실행 비트 5개 전부 맞음, #! 달린 .js 등 14개가 더 755)를 원격에서 바로 실행할 수 있게
fn mode_of(e: &Entry) -> Result<u32, String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        Ok(e.md.permissions().mode() & 0o777)
    }
    #[cfg(not(unix))]
    {
        if e.md.is_dir() {
            return Ok(0o755);
        }
        let mut head = [0u8; 4];
        let n = std::io::Read::read(&mut std::fs::File::open(&e.path).map_err(|x| format!("{}: {x}", e.path.display()))?, &mut head)
            .map_err(|x| format!("{}: {x}", e.path.display()))?;
        Ok(if head[..n].starts_with(b"\x7fELF") || head[..n].starts_with(b"#!") { 0o755 } else { 0o644 })
    }
}

/// 업로드 끝 표식 파일 이름 — tar 의 마지막 항목. 원격이 내용을 확인하고 지운다 (rplugins.rs 의 놓기 스크립트)
pub(crate) const DONE_MARK: &str = ".superlite-upload-done";

/// 항목들을 ustar 스트림으로 w 에 흘린다 (외부 tar 없이 — Windows relay 도 같은 코드). 파일은 조각으로 복사해 메모리에 올리지
/// 않는다 — 받은 바이너리 폴더는 400MB 다 (ticket plugin-fetch-deploy). 마지막 항목은 끝 표식(DONE_MARK, 내용 = mark).
/// 반환은 보낸 바이트 수
pub(crate) async fn write_tar(w: &mut (impl tokio::io::AsyncWrite + Unpin), entries: &[Entry], mark: &str) -> Result<u64, String> {
    use tokio::io::AsyncReadExt;
    let pipe = |e: std::io::Error| format!("업로드 스트림: {e}");
    let mut sent = 0u64;
    for e in entries {
        let is_dir = e.md.is_dir();
        let size = if is_dir { 0 } else { e.md.len() };
        let mtime = e.md.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_secs());
        w.write_all(&tar_header(&e.rel, mode_of(e)?, is_dir, size, mtime)?).await.map_err(pipe)?;
        if !is_dir {
            let f = tokio::fs::File::open(&e.path).await.map_err(|x| format!("{}: {x}", e.path.display()))?;
            let n = tokio::io::copy(&mut f.take(size), w).await.map_err(|x| format!("{}: {x}", e.path.display()))?;
            if n != size {
                return Err(format!("{}: 올리는 중에 파일 크기가 바뀌었다", e.path.display()));
            }
            w.write_all(&[0u8; 512][..((512 - size % 512) % 512) as usize]).await.map_err(pipe)?;
        }
        sent += 512 + size.div_ceil(512) * 512;
    }
    let mark = mark.as_bytes();
    w.write_all(&tar_header(DONE_MARK, 0o644, false, mark.len() as u64, 0)?).await.map_err(pipe)?;
    w.write_all(mark).await.map_err(pipe)?;
    w.write_all(&[0u8; 512][..(512 - mark.len() % 512) % 512]).await.map_err(pipe)?;
    sent += 512 + (mark.len() as u64).div_ceil(512) * 512;
    w.write_all(&[0u8; 1024]).await.map_err(pipe)?; // tar 끝 — 빈 블록 둘
    Ok(sent + 1024)
}

/// ustar 헤더 하나 (내용은 뒤에 512 배수로 채워 붙인다). 긴 이름은 prefix(155)/name(100) 로 가른다
fn tar_header(rel: &str, mode: u32, is_dir: bool, size: u64, mtime: u64) -> Result<[u8; 512], String> {
    let name = if is_dir { format!("{rel}/") } else { rel.to_string() };
    let (prefix, base) = if name.len() <= 100 {
        ("", name.as_str())
    } else {
        // 마지막 '/' 앞을 prefix 로 — 둘 다 상한 안이어야 한다. 폴더 끝의 '/' 는 name 쪽에 남기고 그 앞에서 찾는다.
        // 바이트로 찾는다 — 156 이 한글 같은 여러 바이트 글자 가운데일 수 있다
        let body = &name.as_bytes()[..name.len() - is_dir as usize];
        let cut = body[..body.len().min(156)].iter().rposition(|&c| c == b'/').ok_or_else(|| format!("tar 이름이 너무 길다: {rel}"))?;
        let (p, b) = (&name[..cut], &name[cut + 1..]);
        if p.len() > 155 || b.len() > 100 || b.is_empty() {
            return Err(format!("tar 이름이 너무 길다: {rel}"));
        }
        (p, b)
    };
    let mut h = [0u8; 512];
    let put = |h: &mut [u8; 512], off: usize, s: &[u8]| h[off..off + s.len()].copy_from_slice(s);
    put(&mut h, 0, base.as_bytes());
    put(&mut h, 100, format!("{mode:07o}\0").as_bytes());
    put(&mut h, 108, b"0000000\0");
    put(&mut h, 116, b"0000000\0");
    put(&mut h, 124, format!("{size:011o}\0").as_bytes());
    put(&mut h, 136, format!("{mtime:011o}\0").as_bytes()); // 원본 파일의 수정 시각 (원격 설치본이 이 PC 의 것과 같은 시각을 보인다)
    put(&mut h, 156, if is_dir { b"5" } else { b"0" });
    put(&mut h, 257, b"ustar\0");
    put(&mut h, 263, b"00");
    put(&mut h, 345, prefix.as_bytes());
    put(&mut h, 148, b"        ");
    let sum: u32 = h.iter().map(|b| *b as u32).sum();
    put(&mut h, 148, format!("{sum:06o}\0 ").as_bytes());
    Ok(h)
}

#[cfg(test)]
mod backend_tests {
    use super::*;

    /// 없는 아키텍처의 오류는 알림 문구 그대로다 — 경로 없이, close 사유 한도(lib close_with 의 120B) 안에
    #[test]
    fn missing_remote_daemon_message_has_no_path() {
        let info = RemoteInfo { home: "/h".into(), os: "linux".into(), arch: "riscv64".into() };
        let e = remote_daemon_bin(&info).unwrap_err();
        assert_eq!(e, "이 설치본은 원격 linux/riscv64 를 지원하지 않습니다");
        assert!(e.len() <= 120);
    }

    /// 모든 ssh 가 keepalive 를 갖고, 고정 저장본 옵션이 앞에 있어 그쪽이 이긴다 (ssh 는 먼저 읽은 값을 쓴다)
    #[tokio::test]
    async fn every_ssh_has_keepalive_after_pinned_options() {
        let c = ssh_cmd("h", &["ServerAliveInterval=5".to_string()]);
        let args: Vec<String> = c.as_std().get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        let at = |o: &str| args.iter().position(|a| a == o).unwrap_or_else(|| panic!("{o} 없음: {args:?}"));
        assert!(at("ServerAliveInterval=5") < at("ServerAliveInterval=15"));
        at("ServerAliveCountMax=4");
        at("ConnectTimeout=60");
    }

    /// 만든 tar 를 시스템 tar 가 풀 수 있다 — .git 은 싣지 않고, 마지막 항목은 끝 표식
    #[cfg(unix)]
    #[test]
    fn tar_dir_roundtrips_with_system_tar() {
        let base = std::env::temp_dir().join(format!("superlite-tar-{}", std::process::id()));
        let src = base.join("src");
        std::fs::create_dir_all(src.join("lib/deep")).unwrap();
        std::fs::write(src.join("server.js"), "console.log(1)\n").unwrap();
        std::fs::write(src.join("lib/deep/a.txt"), vec![b'x'; 1000]).unwrap();
        std::fs::create_dir_all(src.join(".git")).unwrap();
        std::fs::write(src.join(".git/HEAD"), "ref").unwrap();
        // 100자를 넘는 경로 — prefix/name 으로 갈라 싣는다 (ticket relay-tar-long-dirname)
        let long = src.join("a".repeat(60)).join("b".repeat(59));
        std::fs::create_dir_all(&long).unwrap();
        std::fs::write(long.join("c.txt"), "c").unwrap();
        let empty = src.join("p".repeat(90)).join("p".repeat(59)).join("q".repeat(50)).join("r".repeat(20));
        std::fs::create_dir_all(&empty).unwrap();
        let ko = src.join("가".repeat(30)).join("나".repeat(30));
        std::fs::create_dir_all(&ko).unwrap();
        std::fs::write(ko.join("x"), "x").unwrap();
        let e = walk_dir(&src).unwrap();
        let mut tar = Vec::new();
        tokio::runtime::Builder::new_current_thread().build().unwrap().block_on(write_tar(&mut tar, &e, "mark")).unwrap();
        let dst = base.join("dst");
        std::fs::create_dir_all(&dst).unwrap();
        let mut child = std::process::Command::new("tar")
            .args(["xf", "-", "-C"])
            .arg(&dst)
            .stdin(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        std::io::Write::write_all(child.stdin.as_mut().unwrap(), &tar).unwrap();
        drop(child.stdin.take());
        assert!(child.wait().unwrap().success());
        assert_eq!(std::fs::read_to_string(dst.join("server.js")).unwrap(), "console.log(1)\n");
        assert_eq!(std::fs::read(dst.join("lib/deep/a.txt")).unwrap().len(), 1000);
        assert!(!dst.join(".git").exists(), ".git 은 올리지 않는다");
        let under = |p: &std::path::Path| dst.join(p.strip_prefix(&src).unwrap());
        assert_eq!(std::fs::read_to_string(under(&long).join("c.txt")).unwrap(), "c");
        assert!(under(&empty).is_dir(), "빈 폴더도 풀린다");
        assert_eq!(std::fs::read_to_string(under(&ko).join("x")).unwrap(), "x");
        assert_eq!(std::fs::read_to_string(dst.join(DONE_MARK)).unwrap(), "mark", "마지막 항목은 끝 표식");
        std::fs::remove_dir_all(&base).ok();
    }

    /// 긴 이름은 마지막 '/' 에서 prefix(155)/name(100) 으로 가른다. 폴더 끝의 '/' 는 name 에 남는다 (ticket relay-tar-long-dirname)
    #[test]
    fn tar_header_splits_long_names() {
        let split = |rel: &str, is_dir: bool| {
            let h = tar_header(rel, 0o755, is_dir, 0, 0).map_err(|e| e.to_string())?;
            let field = |r: std::ops::Range<usize>| {
                let f = &h[r];
                String::from_utf8(f[..f.iter().position(|&c| c == 0).unwrap_or(f.len())].to_vec()).unwrap()
            };
            Ok::<_, String>((field(345..500), field(0..100)))
        };
        let (a, b) = ("a".repeat(60), "b".repeat(59));
        assert_eq!(split(&format!("{a}/{b}"), true).unwrap(), (a.clone(), format!("{b}/")), "101~156자 폴더");
        assert_eq!(split(&format!("{a}/{b}/c.txt"), false).unwrap(), (format!("{a}/{b}"), "c.txt".into()), "그 아래 파일");
        let (a, b) = ("a".repeat(100), "b".repeat(54));
        assert_eq!(split(&format!("{a}/{b}"), true).unwrap(), (a, format!("{b}/")), "끝의 '/' 까지 156자");
        let (p, q) = ("p".repeat(155), "q".repeat(10));
        assert_eq!(split(&format!("{p}/{q}"), true).unwrap(), (p, format!("{q}/")), "prefix 155자");
        let (p, q, r) = ("p".repeat(150), "q".repeat(50), "r".repeat(20));
        assert_eq!(split(&format!("{p}/{q}/{r}"), true).unwrap(), (p, format!("{q}/{r}/")), "156자 넘는 경로");
        let (k, n) = ("가".repeat(30), "나".repeat(30));
        assert_eq!(split(&format!("{k}/{n}/x"), false).unwrap(), (k, format!("{n}/x")), "156 바이트가 글자 가운데");
        assert!(split(&format!("a/{}", "b".repeat(100)), true).is_err(), "name 이 끝의 '/' 까지 101자");
        assert!(split(&"a".repeat(101), false).is_err(), "가를 '/' 가 없다");
        assert!(split(&format!("{}/b", "a".repeat(156)), false).is_err(), "prefix 156자");
    }

    /// 원격 명령을 sh -c 로 돌린다 — stdin 에 input 을 다 써넣고 닫는다 (업로드가 끊기면 원격은 짧은 stdin 의 EOF 를 본다).
    /// path 가 있으면 그 PATH 로 (sha256sum·shasum 없는 원격 흉내)
    #[cfg(unix)]
    fn sh(cmd: &str, input: &[u8], path: Option<&std::path::Path>) -> std::process::Output {
        let mut c = std::process::Command::new("/bin/sh");
        c.arg("-c").arg(cmd).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        if let Some(p) = path {
            c.env("PATH", p);
        }
        let mut child = c.spawn().unwrap();
        std::io::Write::write_all(child.stdin.as_mut().unwrap(), input).unwrap();
        drop(child.stdin.take());
        child.wait_with_output().unwrap()
    }

    /// 업로드 명령은 받은 내용이 보낸 것과 같을 때만 정상 경로에 설치하고, 다르면 임시 파일까지 지운다 — sha256sum 이 있는
    /// 원격과 없어서 크기로 물러나는 원격 둘 다 (ticket remote-attach-drop-clean-fails)
    #[cfg(unix)]
    #[test]
    fn upload_installs_only_verified_content() {
        use std::os::unix::fs::PermissionsExt;
        let base = std::env::temp_dir().join(format!("superlite-up-{}", std::process::id()));
        let bare = base.join("bare-bin");
        std::fs::create_dir_all(&bare).unwrap();
        for tool in ["mkdir", "dirname", "head", "cat", "wc", "rm", "chmod", "mv", "test"] {
            let found = std::env::split_paths(&std::env::var_os("PATH").unwrap()).map(|d| d.join(tool)).find(|p| p.is_file()).unwrap();
            std::os::unix::fs::symlink(found, bare.join(tool)).unwrap();
        }
        let data: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
        for (name, path) in [("sha256", None), ("size", Some(bare.as_path()))] {
            let t = base.join(name).join("bin/superlite-daemon");
            let cmd = upload_cmd(t.to_str().unwrap(), &data);
            let left = || std::fs::read_dir(t.parent().unwrap()).unwrap().count();
            // 끊긴 전송 — 앞부분만 오고 EOF
            let out = sh(&cmd, &data[..200_000], path);
            assert!(!out.status.success(), "{name}: 잘린 업로드는 실패");
            assert!(String::from_utf8_lossy(&out.stderr).contains("받은 내용이 보낸 것과 다름"), "{name}: {out:?}");
            assert!(!t.exists(), "{name}: 잘린 파일이 정상 경로에 들어가지 않는다");
            assert_eq!(left(), 0, "{name}: 임시 파일을 지운다");
            if path.is_none() {
                // 길이가 같아도 내용이 다르면 거부 — 크기가 아니라 해시를 본다
                let mut other = data.clone();
                other[1000] ^= 1;
                assert!(!sh(&cmd, &other, path).status.success());
                assert!(!t.exists() && left() == 0);
            }
            let out = sh(&cmd, &data, path);
            assert!(out.status.success(), "{name}: {out:?}");
            assert_eq!(std::fs::read(&t).unwrap(), data);
            assert_ne!(t.metadata().unwrap().permissions().mode() & 0o111, 0, "{name}: 실행 비트");
            assert_eq!(left(), 1, "{name}: 임시 파일 없이 정상본 하나");
        }
        std::fs::remove_dir_all(&base).ok();
    }

    /// 폴더를 만들지 못해도 업로드는 len 바이트를 다 읽는다 — 원격 sh 가 바이너리를 명령으로 읽지 않고(Syntax error 대신 mkdir 의 사유),
    /// 같은 셸이 다음 단계를 그대로 받는다. ssh 대신 이 PC 의 sh -s 에 같은 부트스트랩을 건다 (ticket relay-upload-mkdir-fail-message)
    #[cfg(unix)]
    #[tokio::test]
    async fn upload_failure_does_not_feed_binary_to_shell() {
        let base = std::env::temp_dir().join(format!("superlite-upfail-{}", std::process::id()));
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(base.join("bin"), "not a dir").unwrap();
        let t = base.join("bin/0123/superlite-daemon");
        let mut child = tokio::process::Command::new("/bin/sh")
            .arg("-s")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let si = child.stdin.take().unwrap();
        let so = tokio::io::BufReader::new(child.stdout.take().unwrap());
        let mut err = tokio::io::BufReader::new(child.stderr.take().unwrap()).lines();
        let last = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let l = last.clone();
        let stderr = tokio::spawn(async move {
            while let Ok(Some(line)) = err.next_line().await {
                *l.lock().unwrap() = line;
            }
        });
        let mut b = Boot { child, si, so, last, stderr };
        // 줄바꿈·괄호가 섞인 내용 — 셸이 읽으면 Syntax error 가 난다
        let data: Vec<u8> = (0..300_000u32).map(|i| b"x\n(\"'"[i as usize % 5]).collect();
        let e = b.upload(t.to_str().unwrap(), &data, "").await.unwrap_err();
        assert!(e.starts_with("mkdir: "), "실패한 단계가 사유로: {e}");
        b.send(&format!(r#"printf '{MARK_A}\nalive\n{MARK_B}\n'"#)).await.unwrap();
        assert_eq!(b.answer().await.unwrap(), ["alive"], "셸이 바이너리를 삼키지 않고 다음 단계를 받는다");
        assert!(!b.last.lock().unwrap().contains("rror"), "{}", b.last.lock().unwrap());
        // 막던 파일을 치우면 같은 셸에서 업로드가 된다
        std::fs::remove_file(base.join("bin")).unwrap();
        b.upload(t.to_str().unwrap(), &data, "").await.unwrap();
        assert_eq!(std::fs::read(&t).unwrap(), data);
        std::fs::remove_dir_all(&base).ok();
    }
}
