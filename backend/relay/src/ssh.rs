//! SSH 원격 접속 — 시스템 OpenSSH subprocess 로 원격 데몬에 닿는 통로
//! (ws docs/decision/remote-ssh.md). SSH 프로토콜을 직접 구현하지 않는다: 인증·
//! ~/.ssh/config·ProxyJump 는 ssh 바이너리에 위임하고, exec 채널(원격 명령의
//! stdin/stdout) 위에서 데몬 와이어를 그대로 말한다 — 포트 포워딩 불요.
//!
//! 원격 요구: sshd + 비대화형 인증(BatchMode — 키·agent 전제, 대화형 2FA 는 v0 밖) +
//! 바이너리 업로드·실행 가능한 unix 원격. 헬퍼는 별도 바이너리가 아니라 데몬 자신의
//! --pipe 모드다 — "헬퍼가 곧 원격의 데몬" 대칭 (decision 2026-08-31). 데몬 바이너리는
//! 원격 OS·아키텍처에 맞는 것을 고른다 — 로컬 조회와 같은 규칙으로 앱 옆
//! daemon/<os>-<arch> (remote_daemon_bin → lib daemon_bin_for).

use std::path::PathBuf;
use std::process::Stdio;

use tokio::io::AsyncWriteExt;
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

/// 공통 ssh 명령 골격 — BatchMode(프롬프트 대신 실패) + unix 는 ControlMaster 연결 공유
/// (같은 호스트 두 번째부터 핸드셰이크 없이 즉시 — 수명 자체 구현 대신 OpenSSH 위임,
/// decision/process-topology.md 개정). Windows OpenSSH 는 ControlMaster 미지원이라 뺀다
/// — 접속마다 인증할 뿐 동작은 같다. opts 는 ssh_opts 로 접속 시작 시 한 번 읽어 넘긴다
fn ssh_cmd(host: &str, opts: &[String]) -> Command {
    let mut c = ssh_base(opts, true);
    c.arg(host);
    c
}

/// ssh_cmd 에서 host 인자를 뺀 골격 — host 뒤는 원격 명령이라 `-N -L` 같은 옵션은 host 앞에 와야
/// 한다 (forward_cmd). 옵션·stdio·Windows 콘솔 처리는 여기 하나. mux 가 false 면 마스터를 쓰지 않는
/// 자기 연결 (forward_cmd)
fn ssh_base(opts: &[String], mux: bool) -> Command {
    let mut c = Command::new("ssh");
    c.arg("-o").arg("BatchMode=yes");
    #[cfg(unix)]
    {
        if mux {
            // 마스터 소켓은 데몬 IPC 와 같은 0700 디렉터리 — 타 사용자 탈취 방지가 이미 돼 있다
            let dir = superlite_common::ipc_dir();
            c.arg("-o").arg("ControlMaster=auto");
            c.arg("-o").arg(format!("ControlPath={}/ssh-%C", dir.display()));
            c.arg("-o").arg("ControlPersist=60");
        } else {
            // 사용자 ~/.ssh/config 의 ControlPath 도 막는다 — 명령줄 -o 가 먼저 읽혀 이긴다
            c.arg("-o").arg("ControlPath=none");
        }
    }
    #[cfg(windows)]
    let _ = mux; // Windows OpenSSH 는 ControlMaster 미지원 — 늘 자기 연결
    for line in opts {
        c.arg("-o").arg(line);
    }
    // CREATE_NO_WINDOW(0x08000000) — GUI 앱(콘솔 없음)이 콘솔 프로그램을 spawn 하면 Windows 가
    // 새 콘솔 창을 만들어 접속마다 빈 창이 깜빡인다. stdio 는 전부 파이프라 콘솔이 필요 없다
    #[cfg(windows)]
    c.creation_flags(0x0800_0000);
    c.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    c
}

/// 호스트의 고정 저장본 ssh 옵션 — config 보다 명령줄 -o 가 우선하므로 config 가 바뀌거나
/// 사라져도 고정 시점 설정으로 접속한다 (사용자 결정: 고정 = 저장본으로 접속). 고정 안 한
/// 호스트는 빈 목록. 접속 한 번에 remote.json 을 한 번만 읽도록 호출자가 넘긴다
pub fn ssh_opts(host: &str) -> Vec<String> {
    load_state().favorites.into_iter().find(|f| f.host == host).and_then(|f| f.options).unwrap_or_default()
}

/// 원격 명령 1회 실행 — stdin 을 다 써넣고 닫은 뒤 종료를 기다린다.
/// write 실패는 무시한다: 원격이 stdin 을 안 읽고 죽는 경로인데, 그때는 어차피
/// status 가 실패라 에러가 그쪽에서 드러난다.
async fn run_ssh(host: &str, opts: &[String], cmd: &str, stdin_data: &[u8]) -> Result<std::process::Output, String> {
    let mut child = ssh_cmd(host, opts).arg(cmd).spawn().map_err(|e| format!("ssh 실행 실패: {e}"))?;
    let mut si = child.stdin.take().unwrap();
    let _ = si.write_all(stdin_data).await;
    let _ = si.shutdown().await;
    drop(si);
    child.wait_with_output().await.map_err(|e| e.to_string())
}

/// 원격에서 sh 스크립트 1회 — `ssh <host> sh -s` 의 stdin 으로 보낸다 (로그인 셸이 sh 계열이 아니어도 같은 문법, 인자 인용은
/// 스크립트 안에서). 고정 저장본 옵션(ssh_opts)으로, 접속은 10초 안에 — 닿지 않는 호스트의 플러그인 출처 확인이 오래 붙잡히지
/// 않게 (ticket plugin-remote-source-install). 종료 코드 255 는 ssh 자신의 실패(접속·인증)다
#[cfg_attr(test, allow(dead_code))] // remote.rs 테스트는 ssh 없이 sh 로 돈다
pub async fn exec(host: &str, script: &str) -> Result<std::process::Output, String> {
    if !host_ok(host) {
        return Err("잘못된 host".into());
    }
    let mut opts = vec!["ConnectTimeout=10".to_string()];
    opts.extend(ssh_opts(host));
    run_ssh(host, &opts, "sh -s", script.as_bytes()).await
}

fn ssh_err(out: &std::process::Output) -> String {
    let stderr = String::from_utf8_lossy(&out.stderr);
    let last = stderr.lines().last().unwrap_or("").trim();
    if last.is_empty() {
        silent_exit(out.status)
    } else {
        last.to_string()
    }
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

/// 원격 기본 정보 — 홈 경로와 OS·아키텍처. 접속마다 exec 한 번 (ControlMaster 덕에 왕복
/// 하나 값, Windows 는 핸드셰이크 하나). os/arch 는 데몬 바이너리 선택 키.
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

pub async fn probe_remote(host: &str, opts: &[String], tx: Option<&StageTx>) -> Result<RemoteInfo, String> {
    if !host_ok(host) {
        return Err("잘못된 host".into());
    }
    stage(tx, "ssh", None);
    let out = run_ssh(host, opts, r#"printf '%s
' "$HOME" "$(uname -s)" "$(uname -m)""#, b"").await?;
    if !out.status.success() {
        return Err(ssh_err(&out));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut lines = text.lines();
    let home = lines.next().unwrap_or("").trim_end_matches('/').to_string();
    let os = lines.next().unwrap_or("").trim().to_ascii_lowercase();
    let arch = lines.next().unwrap_or("").trim().to_string();
    if home.is_empty() || os.is_empty() || arch.is_empty() {
        return Err("원격 정보($HOME·uname) 확인 실패".into());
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
    Ok(RemoteInfo { home, os, arch })
}

/// `~` 표기 해석 — 프론트는 원격 홈 경로를 모르므로 세션 root 를 `ssh://host/~`(홈) 또는
/// `ssh://host/~/sub` 로 적는다. attach 직전 원격 $HOME(probe_remote)으로 치환한다.
/// '~' 가 아니면 그대로.
pub fn expand_home(home: &str, path: &str) -> String {
    match path.strip_prefix("/~").filter(|r| r.is_empty() || r.starts_with('/')) {
        Some(rest) => format!("{home}{rest}"),
        None => path.to_string(),
    }
}

/// 원격 OS·아키텍처용 데몬 바이너리 — 로컬 조회와 같은 규칙(앱 옆 `daemon/<os>-<arch>`,
/// crate::daemon_bin_for). Windows 배포 세트가 musl 정적 daemon/linux-x86_64 를 동봉한다
/// (build.sh). 없으면 무엇을 어디에 둬야 하는지 알린다
fn remote_daemon_bin(info: &RemoteInfo) -> Result<PathBuf, String> {
    crate::daemon_bin_for(&info.os, &info.arch)
}

/// 파일 업로드 명령 — stdin 을 임시 파일(.$$ — 원격 셸 pid, 동시 접속 둘이 같은 파일을 쓰지 않게)로 받고, 내용이 data 와 같을
/// 때만 실행 비트를 붙여 t 로 옮긴다. 다르면 임시 파일을 지우고 실패. 업로드 중 접속 태스크가 abort 되면(프론트 WS 닫힘 — lib
/// connect_remote) ssh 의 stdin 이 닫히고 원격 cat 은 그 EOF 를 정상 종료로 받는다 — 검증 없이 옮기면 잘린 파일이 정상 경로에
/// 들어가고, 폴더가 내용 해시라 다시는 올리지 않는다 (ticket remote-attach-drop-clean-fails: lab 에 6 MB 중 2 MiB, 실행 시
/// SIGSEGV). 비교는 sha256 — Linux sha256sum(coreutils·busybox), macOS shasum. 둘 다 없으면 크기로 물러나고 접속은 막지 않는다.
/// 해시는 업로드할 때만 계산한다 — 존재 검사만 하는 보통 접속에는 비용이 없다
fn upload_cmd(t: &str, data: &[u8]) -> String {
    use sha2::Digest;
    let sha: String = sha2::Sha256::digest(data).iter().map(|b| format!("{b:02x}")).collect();
    let len = data.len();
    // set -- <기대값> <받은 값> — sha256sum·shasum 은 "<해시>  -", wc -c 는 앞 공백이 붙어도 단어 분리로 첫 단어만 남는다
    format!(
        r#"mkdir -p "$(dirname "{t}")" && cat > "{t}.$$" && {{ if command -v sha256sum >/dev/null 2>&1; then set -- {sha} $(sha256sum < "{t}.$$"); elif command -v shasum >/dev/null 2>&1; then set -- {sha} $(shasum -a 256 < "{t}.$$"); else set -- {len} $(wc -c < "{t}.$$"); fi; [ "$1" = "$2" ] || {{ rm -f "{t}.$$"; echo "받은 내용이 보낸 것과 다름 (전송 끊김?)" >&2; false; }}; }} && chmod +x "{t}.$$" && mv "{t}.$$" "{t}""#
    )
}

/// 원격 헬퍼(=데몬 바이너리) 배치 보장 — 없으면 로컬 산출물을 ssh stdin 으로 업로드.
/// 디렉터리 키는 버전이 아니라 바이너리 내용 해시(common build_id — 원격 데몬의 IPC 주소 키와 같은
/// 값) — 개발 중 재빌드가 곧 재배포이고, 다른 빌드끼리 섞이지 않는다.
/// 반환: 원격 셸이 해석할 경로 식 ("$HOME/..." — 원격 홈 경로를 이쪽에서 모른다).
/// 올리는 바이너리는 원격 OS·아키텍처에 맞춘다 (remote_daemon_bin).
pub async fn ensure_remote_bin(
    host: &str,
    opts: &[String],
    info: &RemoteInfo,
    tx: Option<&StageTx>,
) -> Result<String, String> {
    let bin = remote_daemon_bin(info)?;
    let data = std::fs::read(&bin)
        .map_err(|e| format!("데몬 바이너리 읽기 실패 {}: {e}", bin.display()))?;
    let dir = format!("$HOME/.cache/{}/bin/{:016x}", superlite_common::SLUG, superlite_common::fnv64(&data));
    let target = format!("{dir}/superlite-daemon");
    // 동봉 tmux (와이어 v17) 도 같은 폴더에 `tmux` 로 — 데몬이 자기 옆에서 먼저 찾는다. 동봉본이
    // 없으면 원격의 tmux 에 맡긴다
    let tmux = crate::tmux_bin_for(&info.os, &info.arch).and_then(|p| std::fs::read(p).ok());
    let tmux_target = format!("{dir}/tmux");
    // 셸 심(ticket cli-control-discussion)은 하위 폴더 cli/ 에 `superlite` + `sl` 링크로 — 데몬이 그
    // 폴더만 PATH 앞에 넣는다 (데몬 폴더째 넣으면 동봉 tmux 가 사용자 tmux 를 가린다). 폴더 키는
    // 데몬 해시 그대로 — 심만 바뀐 빌드는 데몬이 같은 폴더의 옛 심을 쓴다 (데몬과 함께 바뀌는 게 보통)
    let cli = crate::cli_bin_for(&info.os, &info.arch).and_then(|p| std::fs::read(p).ok());
    let cli_target = format!("{dir}/cli/superlite");
    stage(tx, "helper", None);
    // 존재 검사와 업로드를 나눈다 — 한 번에 하면 이미 있을 때도 stdin 으로 바이너리를 다
    // 보내게 된다 (원격이 안 읽으면 전송이 어중간히 끊긴다). ControlMaster 덕에 두 번째
    // exec 는 왕복 하나 값이다. 검사 하나로 둘 다 — stdout 에 있는 것의 표식을 찍는다
    let probe = run_ssh(host, opts, &format!(r#"test -x "{target}" && echo D; test -x "{tmux_target}" && echo T; test -x "{cli_target}" && echo C; true"#), b"").await?;
    if !probe.status.success() {
        return Err(ssh_err(&probe)); // true 로 끝나므로 실패는 접속 실패(255 등)뿐
    }
    let have = String::from_utf8_lossy(&probe.stdout);
    if !have.contains('D') {
        stage(tx, "upload", Some(data.len() as u64));
        let out = run_ssh(host, opts, &upload_cmd(&target, &data), &data).await?;
        if !out.status.success() {
            return Err(format!("헬퍼 업로드 실패: {}", ssh_err(&out)));
        }
        eprintln!("backend: ssh {host} — 헬퍼 업로드 완료 ({} bytes)", data.len());
    }
    if let Some(t) = tmux.filter(|_| !have.contains('T')) {
        stage(tx, "upload", Some(t.len() as u64));
        let out = run_ssh(host, opts, &upload_cmd(&tmux_target, &t), &t).await?;
        if !out.status.success() {
            return Err(format!("tmux 업로드 실패: {}", ssh_err(&out)));
        }
        eprintln!("backend: ssh {host} — tmux 업로드 완료 ({} bytes)", t.len());
    }
    if let Some(c) = cli.filter(|_| !have.contains('C')) {
        stage(tx, "upload", Some(c.len() as u64));
        let cmd = format!(r#"{} && ln -sfn superlite "{dir}/cli/sl""#, upload_cmd(&cli_target, &c));
        let out = run_ssh(host, opts, &cmd, &c).await?;
        if !out.status.success() {
            return Err(format!("셸 심 업로드 실패: {}", ssh_err(&out)));
        }
        eprintln!("backend: ssh {host} — 셸 심 업로드 완료 ({} bytes)", c.len());
    }
    Ok(target)
}

/// 원격 데몬으로의 파이프 연결 — 배치된 헬퍼 경로(ensure_remote_bin 결과)로
/// `ssh host superlite-daemon --pipe`. 반환된 child 의 stdin/stdout 이 데몬 와이어다
/// (relay 가 로컬 소켓 자리에 물린다). kill_on_drop: relay 종료 = ssh 종료 → 원격 --pipe 가
/// EOF 로 물러나고 원격 데몬은 세션을 detach 로 돌린다 (재접속 약속은 원격 데몬의 세션
/// grace 가 지킨다). attach 를 보내기 전까지는 어느 경로·세션에도 묶이지 않는다 — Spares 가
/// 미리 만들어 두는 근거.
pub fn pipe_conn(host: &str, opts: &[String], bin: &str, tx: Option<&StageTx>) -> Result<Child, String> {
    if !host_ok(host) {
        return Err("잘못된 host".into());
    }
    stage(tx, "daemon", None);
    let mut c = ssh_cmd(host, opts);
    c.arg(format!(r#""{bin}" --pipe"#));
    // 헬퍼 stderr 는 relay 가 읽어 백엔드 로그로 흘리고 마지막 줄을 실패 사유로 쓴다 (lib.rs relay)
    c.stderr(Stdio::piped());
    c.kill_on_drop(true);
    c.spawn().map_err(|e| format!("ssh 실행 실패: {e}"))
}

/// 로컬 포트 포워드 (ticket remote-port-forward) — `ssh -N -L 127.0.0.1:<local>:<host>:<port> <ssh host>`.
/// 대상 host 는 원격 sshd 가 자기 네트워크에서 해석·접속하므로 localhost 뿐 아니라 원격에서만 닿는
/// 내부망 주소·호스트명도 그대로 넣는다. 빈 포트는 호출자(forward.rs)가 얻어 명시한다 — `-L` 의 포트 0 은
/// 할당 포트를 알려 주지 않는다 ("Allocated port" 는 -R 전용). `-N` 이라 성공하면 출력 없이 산다 —
/// 준비 판정은 로컬 포트 접속 여부 (forward.rs). kill_on_drop — 레지스트리에서 빠지면 곧 프로세스 종료.
///
/// ControlMaster 를 쓰지 않는 자기 연결이다 (ticket url-tab-forward-unreliable). 마스터를 거치면 리스너가 마스터 안에
/// 생겨 이 프로세스의 수명과 포워드의 수명이 갈린다 — 실측(OpenSSH 9.6): 이 프로세스를 죽여도 포트가 계속 열려 있고,
/// 마스터가 없을 때는 이 프로세스가 마스터로 갈라져 나가며 0 으로 끝나 준비 판정이 실패하고 포워드가 고아로 남는다.
/// 프로세스 = 포워드여야 forward.rs 의 생존 확인(try_wait)과 close 가 맞는다. 비용은 열 때 핸드셰이크 한 번 (Windows 와 같다)
pub fn forward_cmd(ssh_host: &str, opts: &[String], local_port: u16, host: &str, port: u16) -> Result<Child, String> {
    if !host_ok(ssh_host) {
        return Err("잘못된 ssh host".into());
    }
    if host.is_empty() || host.starts_with('-') || host.contains(|c: char| c.is_whitespace() || c.is_control() || c == '/' || c == '[' || c == ']') {
        return Err(format!("잘못된 대상 host: {host}"));
    }
    // IPv6 리터럴은 -L 표기에서 대괄호로 감싼다
    let host = if host.contains(':') { format!("[{host}]") } else { host.to_string() };
    let mut c = ssh_base(opts, false);
    c.arg("-N").arg("-L").arg(format!("127.0.0.1:{local_port}:{host}:{port}"));
    c.arg("-o").arg("ExitOnForwardFailure=yes");
    // 조용히 끊긴 연결(NAT·방화벽 유휴 만료 등)을 1분 안에 알아채 ssh 가 끝나게 한다 — 그래야 forward.rs 가 다음 open
    // 에서 죽은 포워드를 걸러 다시 띄운다. 오가는 keepalive 가 유휴 만료 자체도 늦춘다. 고정 저장본 옵션이 먼저라 그쪽이 이긴다
    c.arg("-o").arg("ServerAliveInterval=15");
    c.arg("-o").arg("ServerAliveCountMax=3");
    c.arg(ssh_host);
    c.kill_on_drop(true);
    c.spawn().map_err(|e| format!("ssh 실행 실패: {e}"))
}

// ---------------------------------------------------------------- 예비 파이프

/// 호스트별 예비 파이프 (ticket ssh-spare-pipe). 같은 호스트 두 번째 접속도 ~500ms 걸렸다 —
/// ControlMaster 가 아끼는 것은 인증뿐이고 relay 는 접속마다 ssh exec 3회(probe·test -x·
/// --pipe)를 직렬로 새로 했다 (각각 로컬 ssh spawn + 원격 sshd 셸 fork, 마지막은 원격 헬퍼
/// 기동까지). 그래서 접속 결과(attach 전 ssh child + 원격 정보 + 헬퍼 경로)를 호스트마다
/// 하나씩 미리 만들어 둔다. attach 는 소비자가 보내므로 경로·세션·watch 와 무관하게 어떤
/// 접속이든 소비할 수 있다 (재-attach 는 데몬이 거부 — 예비는 attach 없이 보관).
///
/// 만료: 예비가 살아 있는 동안 원격 데몬은 연결 수 ≥1 이라 유휴 종료하지 않는다
/// (daemon-cleanup 의 취지와 충돌). 그 호스트의 실제 접속이 0 이 된 뒤 SPARE_SECS 가 지나면
/// 항목을 버린다 — kill_on_drop → 원격 헬퍼 EOF 종료 → 원격 데몬은 기존 grace 규칙으로
/// 물러난다. 기본 300초 = 원격 세션 grace 와 같은 "재접속 약속" 창.
#[derive(Default)]
pub struct Spares(std::sync::Mutex<std::collections::HashMap<String, HostState>>);

#[derive(Default)]
struct HostState {
    spare: Option<Held>,
    /// 이 호스트의 실제 접속 수 (enter 가드)
    active: usize,
    /// active 가 0 이 된 시각 — 만료 태스크는 이 값이 그대로일 때만 버린다
    idle_since: Option<std::time::Instant>,
}

/// 소비자에게 넘기는 예비 — child 는 stdin/stdout 이 온전한 attach 전 ssh
pub struct Spare {
    pub child: Child,
    pub info: RemoteInfo,
    pub bin: String,
}

/// 보관 중인 예비 — stdin 은 ping 태스크가 쥔다. 데몬은 10분 무입력 연결을 죽은 것으로 보고
/// 닫으므로 예비도 relay 처럼 30초 ping 을 보낸다. take 가 stop 으로 멈추고 stdin 을 돌려받는다
struct Held {
    spare: Spare,
    stop: tokio::sync::oneshot::Sender<()>,
    stdin: tokio::sync::oneshot::Receiver<tokio::process::ChildStdin>,
}

impl Held {
    fn new(mut child: Child, info: RemoteInfo, bin: String) -> Held {
        let mut si = child.stdin.take().unwrap();
        let (stop, mut stop_rx) = tokio::sync::oneshot::channel();
        let (back, stdin) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let mut ping = tokio::time::interval(crate::PING_INTERVAL);
            ping.tick().await;
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    _ = ping.tick() => {
                        if si.write_all(format!("{}\n", crate::PING_LINE).as_bytes()).await.is_err() {
                            break;
                        }
                    }
                }
            }
            let _ = back.send(si);
        });
        Held { spare: Spare { child, info, bin }, stop, stdin }
    }
}

/// enter 의 반환 가드 — drop 이 leave (relay 의 어느 반환 경로든 놓치지 않게)
pub struct Enter {
    spares: std::sync::Arc<Spares>,
    host: String,
}

impl Drop for Enter {
    fn drop(&mut self) {
        let mut map = self.spares.0.lock().unwrap();
        let Some(st) = map.get_mut(&self.host) else { return };
        st.active -= 1;
        if st.active > 0 {
            return;
        }
        let now = std::time::Instant::now();
        st.idle_since = Some(now);
        drop(map);
        let (spares, host) = (self.spares.clone(), self.host.clone());
        tokio::spawn(async move {
            tokio::time::sleep(spare_secs()).await;
            let mut map = spares.0.lock().unwrap();
            // 사이에 접속이 있었으면(idle_since 갱신·해제) 그쪽의 만료 태스크가 맡는다
            if map.get(&host).is_some_and(|st| st.idle_since == Some(now)) {
                map.remove(&host);
                eprintln!("backend: ssh {host} — 예비 파이프 만료");
            }
        });
    }
}

fn spare_secs() -> std::time::Duration {
    let secs = std::env::var("SUPERLITE_SPARE_SECS").ok().and_then(|v| v.parse().ok()).unwrap_or(300);
    std::time::Duration::from_secs(secs)
}

impl Spares {
    /// 실제 접속 시작 — 가드가 살아 있는 동안 이 호스트의 예비는 만료되지 않는다
    pub fn enter(self: &std::sync::Arc<Self>, host: &str) -> Enter {
        let mut map = self.0.lock().unwrap();
        let st = map.entry(host.to_string()).or_default();
        st.active += 1;
        st.idle_since = None;
        Enter { spares: self.clone(), host: host.to_string() }
    }

    /// 예비 소비 — ssh 가 이미 죽었으면(네트워크 단절·원격 데몬 종료) None: 호출자는 기존
    /// 접속 경로로 간다. ping 태스크를 멈추고 stdin 을 child 에 되돌려 온전한 child 로 넘긴다
    pub async fn take(&self, host: &str) -> Option<Spare> {
        let Held { mut spare, stop, stdin } = self.0.lock().unwrap().get_mut(host)?.spare.take()?;
        if !matches!(spare.child.try_wait(), Ok(None)) {
            return None;
        }
        let _ = stop.send(());
        spare.child.stdin = Some(stdin.await.ok()?);
        Some(spare)
    }

    /// 예비 보충 — 슬롯이 비어 있을 때만 pipe_conn 한 번. spawn 은 fork 만이라 즉시 돌아오고
    /// 원격 헬퍼 기동은 뒤에서 진행된다 (소비가 먼저 오면 attach 줄이 파이프에서 기다릴 뿐).
    /// 접속 성립 직후 부른다
    pub fn fill(&self, host: &str, opts: &[String], info: RemoteInfo, bin: String) {
        let mut map = self.0.lock().unwrap();
        let st = map.entry(host.to_string()).or_default();
        if st.spare.is_some() {
            return;
        }
        match pipe_conn(host, opts, &bin, None) {
            Ok(c) => st.spare = Some(Held::new(c, info, bin)),
            Err(e) => eprintln!("backend: ssh {host} — 예비 파이프 실패: {e}"),
        }
    }
}

/// 원격 문제 데몬 정리 — 헬퍼 배치 보장 후 `ssh host superlite-daemon --clean`. 헬퍼가
/// 곧 원격의 데몬이므로 정리 명령도 같은 바이너리다. 반환은 --clean 의 stdout
pub async fn clean_remote(host: &str) -> Result<String, String> {
    if !host_ok(host) {
        return Err("잘못된 host".into());
    }
    let opts = ssh_opts(host);
    // 정리 명령 전 단계(접속·헬퍼 배치)의 실패와 정리 명령 자체의 실패를 가른다 — 앞쪽이면 원격에 손이 닿지 않았다
    let not_run = |e: String| format!("정리 명령을 실행하지 못함 (정리 안 됨): {e}");
    let info = probe_remote(host, &opts, None).await.map_err(not_run)?;
    let bin = ensure_remote_bin(host, &opts, &info, None).await.map_err(not_run)?;
    let out = run_ssh(host, &opts, &format!(r#""{bin}" --clean"#), b"").await.map_err(not_run)?;
    if !out.status.success() {
        return Err(format!("정리 명령이 원격에서 끝까지 실행되지 못함: {}", ssh_err(&out)));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

// ---------------------------------------------------------------- 플러그인 backend/ 배치 (와이어 v30, ticket plugin-apps)

/// 플러그인 폴더의 하위 폴더(기본 `backend/`, ticket plugin-fetch-deploy 부터 /plugins/deploy 의 sub)를 원격에 올린다 (ws
/// decision/plugin-architecture "원격 배치") — 헬퍼(ensure_remote_bin)와 같은
/// 내용 해시 폴더 방식: `$HOME/.cache/<SLUG>/plugins/<플러그인 id>/<해시>/`. 해시는 상대 경로·모드·내용의 sha256 앞 16자라
/// 파일이 하나라도 바뀌면 새 폴더가 생기고, 같은 내용은 두 번 올리지 않는다. 존재 검사(exec 하나 — 있으면 절대 경로를
/// 찍는다)와 업로드(tar 스트림을 stdin 으로, 임시 폴더에 풀고 mv — 동시 접속 둘이 반쯤 풀린 폴더를 보지 않게)를 나눈다.
/// tar 는 원격에 없을 때만 만든다 — 받은 바이너리 폴더는 200MB 를 넘는다. 해시는 dir_hash 가 캐시한다.
/// 런타임(node·python)은 원격에 있어야 한다. 반환은 원격의 절대 경로 — 데몬 serviceStart(와이어 v33) 의 cwd. 앱 start 때마다 부른다
/// (사용자 결정 2026-09-24 권장안: 로드 때 전부가 아니라 쓰는 앱만, 코드 변경은 다음 start 에 반영)
pub async fn ensure_remote_backend(host: &str, plugin_id: &str, local: &std::path::Path) -> Result<String, String> {
    if !host_ok(host) {
        return Err("잘못된 host".into());
    }
    if plugin_id.is_empty() || !plugin_id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')) {
        return Err(format!("잘못된 플러그인 id: {plugin_id}"));
    }
    if !local.is_dir() {
        return Err(format!("올릴 폴더가 없다: {}", local.display()));
    }
    let (entries, hash) = tokio::task::spawn_blocking({
        let local = local.to_path_buf();
        move || dir_hash(&local)
    })
    .await
    .map_err(|e| e.to_string())??;
    let opts = ssh_opts(host);
    let dir = format!("$HOME/.cache/{}/plugins/{plugin_id}/{hash}", superlite_common::SLUG);
    // 있으면 절대 경로(pwd -P)를, 없으면 MISSING — $HOME 을 프론트·데몬이 해석할 필요가 없다
    let probe = run_ssh(host, &opts, &format!(r#"cd "{dir}" 2>/dev/null && pwd -P || echo MISSING"#), b"").await?;
    if !probe.status.success() {
        return Err(ssh_err(&probe));
    }
    let have = String::from_utf8_lossy(&probe.stdout).trim().to_string();
    if !have.is_empty() && have != "MISSING" {
        return Ok(have);
    }
    // run_ssh 와 같은 꼴이되 stdin 은 write_tar 가 흘린다 (tar 를 메모리에 만들지 않는다)
    let mut child = ssh_cmd(host, &opts).arg(deploy_cmd(&dir, &hash)).spawn().map_err(|e| format!("ssh 실행 실패: {e}"))?;
    let mut si = child.stdin.take().unwrap();
    let sent = write_tar(&mut si, &entries, &hash).await;
    let _ = si.shutdown().await;
    drop(si);
    let out = child.wait_with_output().await.map_err(|e| e.to_string())?;
    let sent = match (sent, out.status.success()) {
        (Ok(n), true) => n,
        (Err(e), true) => return Err(format!("원격 업로드 실패: {e}")),
        (Ok(_), false) => return Err(format!("원격 업로드 실패: {}", ssh_err(&out))),
        (Err(e), false) => return Err(format!("원격 업로드 실패: {e} — {}", ssh_err(&out))),
    };
    eprintln!("backend: ssh {host} — 플러그인 {plugin_id} {} 업로드 완료 ({sent} bytes, {hash})", local.display());
    let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if path.is_empty() {
        return Err("원격 업로드 뒤 경로를 못 받았다".into());
    }
    Ok(path)
}

/// 폴더 업로드 명령 — stdin 의 tar 를 임시 폴더(.$$)에 풀고 dir 로 옮긴다 (동시 접속 둘이 반쯤 풀린 폴더를 보지 않게). 끝 표식
/// (DONE_MARK, 내용 = 해시)이 tar 의 마지막 항목이라 그것이 온전히 있어야 스트림이 끝까지 온 것이다 — tar 는 파일 경계에서 끊긴
/// 스트림을 오류 없이 받는다 (GNU tar exit 0 확인, ticket remote-attach-drop-clean-fails — 요청이 끊기면 핸들러 future 가 drop 돼
/// 헬퍼 업로드와 같은 꼴로 stdin 이 닫힌다). 표식이 없거나 tar 가 실패하면 임시 폴더를 지우고 실패. 성공하면 절대 경로를 찍는다
fn deploy_cmd(dir: &str, hash: &str) -> String {
    format!(
        r#"rm -rf "{dir}.$$" && mkdir -p "{dir}.$$" && if tar xf - -C "{dir}.$$" && [ "$(cat "{dir}.$$/{DONE_MARK}" 2>/dev/null)" = "{hash}" ]; then rm -f "{dir}.$$/{DONE_MARK}" && rm -rf "{dir}" && mv "{dir}.$$" "{dir}" && cd "{dir}" && pwd -P; else rm -rf "{dir}.$$"; echo "받은 tar 가 끝까지 오지 않았거나 풀지 못함 (임시 폴더 지움)" >&2; false; fi"#
    )
}

/// 올릴 항목 하나 — 상대 경로, 실제 경로, 메타데이터(심링크는 대상의 것)
struct Entry {
    rel: String,
    path: PathBuf,
    md: std::fs::Metadata,
}

/// 폴더 아래 파일·폴더를 경로순으로 (같은 내용은 같은 바이트·같은 해시). 심링크는 따라간다(대상이 폴더면 안으로 —
/// node_modules/.bin 류), .git 은 건너뛴다
fn walk_dir(root: &std::path::Path) -> Result<Vec<Entry>, String> {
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

/// 폴더 → 내용 해시 캐시 (메타데이터 서명, 해시). 카드를 열 때마다 deploy 가 불리는데 받은 바이너리 폴더는 200MB 를 넘어
/// 매번 다 읽을 수 없다 (ticket plugin-fetch-deploy). 서명(상대 경로·크기·mtime·unix 모드)이 같으면 해시를 다시 쓴다 —
/// 받기(fetch.rs)가 폴더를 맞바꾸거나 앱 backend/ 를 고치면 mtime 이 바뀌어 저절로 무효가 된다
static HASHES: std::sync::Mutex<Option<std::collections::HashMap<PathBuf, (String, String)>>> = std::sync::Mutex::new(None);

/// 폴더의 항목들과 내용 해시 (상대 경로·모드·내용의 sha256 앞 16자)
fn dir_hash(root: &std::path::Path) -> Result<(Vec<Entry>, String), String> {
    use sha2::Digest;
    let entries = walk_dir(root)?;
    let mut sig = sha2::Sha256::new();
    for e in &entries {
        sig.update(e.rel.as_bytes());
        sig.update([0u8, e.md.is_dir() as u8]);
        sig.update(e.md.len().to_le_bytes());
        let mtime = e.md.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos());
        sig.update(mtime.to_le_bytes());
        #[cfg(unix)]
        sig.update(mode_of(e)?.to_le_bytes());
    }
    let sig: String = sig.finalize().iter().map(|b| format!("{b:02x}")).collect();
    if let Some((s, h)) = HASHES.lock().unwrap().get_or_insert_with(Default::default).get(root) {
        if *s == sig {
            return Ok((entries, h.clone()));
        }
    }
    let mut hasher = sha2::Sha256::new();
    for e in &entries {
        let is_dir = e.md.is_dir();
        hasher.update(e.rel.as_bytes());
        hasher.update([0u8]);
        hasher.update(mode_of(e)?.to_le_bytes());
        hasher.update((if is_dir { 0 } else { e.md.len() }).to_le_bytes());
        if !is_dir {
            let mut f = std::fs::File::open(&e.path).map_err(|x| format!("{}: {x}", e.path.display()))?;
            std::io::copy(&mut f, &mut hasher).map_err(|x| format!("{}: {x}", e.path.display()))?;
        }
    }
    let hash: String = hasher.finalize().iter().take(8).map(|b| format!("{b:02x}")).collect();
    HASHES.lock().unwrap().get_or_insert_with(Default::default).insert(root.to_path_buf(), (sig, hash.clone()));
    Ok((entries, hash))
}

/// 업로드 끝 표식 파일 이름 — tar 의 마지막 항목, 내용은 폴더 해시. 원격이 확인하고 지운다 (ensure_remote_backend)
const DONE_MARK: &str = ".superlite-upload-done";

/// 항목들을 ustar 스트림으로 w 에 흘린다 (외부 tar 없이 — Windows relay 도 같은 코드). 파일은 조각으로 복사해 메모리에 올리지
/// 않는다 — 받은 바이너리 폴더는 400MB 다 (ticket plugin-fetch-deploy). 마지막 항목은 끝 표식(DONE_MARK, 내용 = mark).
/// 반환은 보낸 바이트 수
async fn write_tar(w: &mut (impl tokio::io::AsyncWrite + Unpin), entries: &[Entry], mark: &str) -> Result<u64, String> {
    use tokio::io::AsyncReadExt;
    let pipe = |e: std::io::Error| format!("업로드 스트림: {e}");
    let mut sent = 0u64;
    for e in entries {
        let is_dir = e.md.is_dir();
        let size = if is_dir { 0 } else { e.md.len() };
        w.write_all(&tar_header(&e.rel, mode_of(e)?, is_dir, size)?).await.map_err(pipe)?;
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
    w.write_all(&tar_header(DONE_MARK, 0o644, false, mark.len() as u64)?).await.map_err(pipe)?;
    w.write_all(mark).await.map_err(pipe)?;
    w.write_all(&[0u8; 512][..(512 - mark.len() % 512) % 512]).await.map_err(pipe)?;
    sent += 512 + (mark.len() as u64).div_ceil(512) * 512;
    w.write_all(&[0u8; 1024]).await.map_err(pipe)?; // tar 끝 — 빈 블록 둘
    Ok(sent + 1024)
}

/// ustar 헤더 하나 (내용은 뒤에 512 배수로 채워 붙인다). 긴 이름은 prefix(155)/name(100) 로 가른다
fn tar_header(rel: &str, mode: u32, is_dir: bool, size: u64) -> Result<[u8; 512], String> {
    let name = if is_dir { format!("{rel}/") } else { rel.to_string() };
    let (prefix, base) = if name.len() <= 100 {
        ("", name.as_str())
    } else {
        // 마지막 '/' 앞을 prefix 로 — 둘 다 상한 안이어야 한다
        let cut = name[..name.len().min(156)].rfind('/').ok_or_else(|| format!("tar 이름이 너무 길다: {rel}"))?;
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
    put(&mut h, 136, b"00000000000\0"); // mtime 0 — 내용 해시 폴더라 시각은 의미 없다 (재현 가능한 바이트)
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

    /// 만든 tar 를 시스템 tar 가 풀 수 있고, 같은 내용은 같은 해시·다른 내용은 다른 해시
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
        let tar_dir = |p: &std::path::Path| {
            HASHES.lock().unwrap().take(); // 내용 해시 자체를 본다 — 캐시는 따로
            let (e, h) = dir_hash(p).unwrap();
            let mut tar = Vec::new();
            tokio::runtime::Builder::new_current_thread().build().unwrap().block_on(write_tar(&mut tar, &e, &h)).unwrap();
            (tar, h)
        };
        let (tar, h1) = tar_dir(&src);
        let (_, h1b) = tar_dir(&src);
        assert_eq!(h1, h1b, "같은 내용은 같은 해시");
        assert_eq!(h1.len(), 16);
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
        assert_eq!(std::fs::read_to_string(dst.join(DONE_MARK)).unwrap(), h1, "마지막 항목은 끝 표식 (내용 = 해시)");
        std::fs::write(src.join("server.js"), "console.log(2)\n").unwrap();
        let (_, h2) = tar_dir(&src);
        assert_ne!(h1, h2, "내용이 바뀌면 해시가 바뀐다");
        std::fs::write(src.join("server.js"), "console.log(333)\n").unwrap();
        assert_ne!(dir_hash(&src).unwrap().1, h2, "캐시는 크기·mtime 이 바뀌면 무효");
        std::fs::remove_dir_all(&base).ok();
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
        for tool in ["mkdir", "dirname", "cat", "wc", "rm", "chmod", "mv"] {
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

    /// 폴더 업로드는 tar 끝 표식이 온 경우에만 옮긴다 — 항목 경계에서 끊긴 tar 는 tar 자체가 exit 0 으로 받는다
    #[cfg(unix)]
    #[test]
    fn deploy_rejects_tar_cut_at_entry_boundary() {
        let base = std::env::temp_dir().join(format!("superlite-deploy-{}", std::process::id()));
        let src = base.join("src");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("a.txt"), vec![b'a'; 1000]).unwrap();
        std::fs::write(src.join("b.txt"), "b").unwrap();
        let (e, h) = dir_hash(&src).unwrap();
        let mut tar = Vec::new();
        tokio::runtime::Builder::new_current_thread().build().unwrap().block_on(write_tar(&mut tar, &e, &h)).unwrap();
        let dir = base.join("plugins").join(&h);
        let cmd = deploy_cmd(dir.to_str().unwrap(), &h);
        // 끝 표식 항목(헤더 512 + 내용 512) 과 tar 끝(1024) 직전 — 실제 파일은 다 왔지만 표식이 없다
        let out = sh(&cmd, &tar[..tar.len() - 2048], None);
        assert!(!out.status.success(), "{out:?}");
        assert!(!dir.exists());
        assert_eq!(std::fs::read_dir(base.join("plugins")).unwrap().count(), 0, "임시 폴더를 지운다");
        let out = sh(&cmd, &tar, None);
        assert!(out.status.success(), "{out:?}");
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), dir.canonicalize().unwrap().to_str().unwrap());
        assert_eq!(std::fs::read(dir.join("a.txt")).unwrap().len(), 1000);
        assert!(!dir.join(DONE_MARK).exists(), "표식은 확인 뒤 지운다");
        std::fs::remove_dir_all(&base).ok();
    }
}
