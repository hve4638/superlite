//! superlite-daemon — 워크스페이스·터미널을 소유하는 단일 상주 프로세스 (v0, 로컬).
//!
//! 백엔드하고만 로컬 IPC(unix socket / Windows named pipe)로 통신한다 — 네트워크에 노출되지 않는다
//! (ws docs/decision/process-topology.md). 프레이밍은 개행 구분 JSON 한 줄:
//! {"id","method","params"} 요청 → {"id","result"|"error"} 응답, 터미널 출력은
//! {"event":"termData","term","data"} 푸시. 연결마다 첫 요청은 attach(root) 여야 하고
//! 이후 요청은 그 root 를 쓴다. IPC 주소는 데몬 빌드 식별(build)로 갈린다 — 백엔드는 제 빌드의
//! 데몬에만 붙는다 (superlite_common::socket_path, ticket update-compat).
//!
//! 수명(tmux 방식): 백엔드가 접속 실패 시 이 바이너리를 spawn 한다. 연결 0 인 상태가
//! grace(기본 3초) 지속되면 소켓을 지우고 스스로 종료한다.
//!
//! 세션 지속: attach 의 session id(프론트 페이지 수명 단위)로 터미널이 연결보다 오래 산다.
//! 끊김 중 터미널 출력은 세션 sink 에 버퍼링, 재접속 시 flush. detach 상태로 세션 grace
//! (기본 300초)를 넘기면 회수한다. session id 없는 attach(체크 스크립트)는 익명 세션 —
//! 연결 종료가 곧 터미널 정리다 (종전 동작).
//!
//! 파일 감시: attach 시 그 연결의 root 에 재귀 워처를 만들고, 이벤트를 75ms 집계·경로별
//! coalesce 해 {"event":"fsChanges","changes":[{path,kind}]} 로 푸시한다. 배치가 넘치면
//! changes 대신 overflow:true — 프론트는 전체 리프레시로 대응한다.
//!
//! 데몬→프론트 요청(와이어 v9): 소켓 요청자의 frontRequest 를 세션 프론트에 request 이벤트로
//! 전달하고 requestReply 를 되돌린다 (front 모듈). PTY 는 SUPERLITE_SOCK·SUPERLITE_SESSION
//! 환경변수로 요청자가 이 데몬·세션을 찾는 좌표를 받는다. 요청자의 tmux 세션 id 는 request 의
//! params.tmux 로 동봉한다 (와이어 v23 — 에이전트 등록 단위, ticket superlite-agent-registry).
//!
//! 모듈: req(RPC 요청 처리) · term(PTY) · watch(파일 감시) · front(프론트 요청 중계).
//! 이 파일은 수명과 연결만 안다.
//!
//! ponytail: 같은 session id 동시 attach 는 tmux 식 탈취 (마지막 연결이 이벤트를 가져간다).
//!
//! 터미널 이동 (와이어 v10): adoptTerminal {from, fromTerm, term} — 같은 root 의 다른 세션이
//! 소유한 터미널을 이 연결의 세션으로 옮긴다 (에디터·터미널 탭을 다른 창으로 끌어 옮기는
//! app-tab-detach-window). 응답이 있는 요청이다 — 프론트가 완료 후 화면을 이어 그린다.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
#[cfg(unix)]
use tokio::net::UnixListener;
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};

mod agent;
mod caller;
mod clean;
#[cfg(unix)]
mod demo;
mod front;
mod mainwin;
mod minimal;
mod pluginhost;
mod proc;
mod req;
mod service;
mod statestore;
mod store;
mod sysstats;
mod term;
mod tmux;
mod watch;

use term::{Sink, SinkState, Terms};

/// 연결보다 오래 사는 상태 한 벌 — attach 의 session id 가 키.
struct Session {
    /// attach 의 session id — PTY 환경변수(SUPERLITE_SESSION)로 요청자에게 알린다.
    /// 익명 세션은 None (요청자가 지목할 수 없다)
    id: Option<String>,
    root: PathBuf,
    terms: Terms,
    sink: Sink,
    /// None = 연결이 붙어 있다. Some(시각) 부터 세션 grace 를 재고 넘기면 회수.
    detached_at: Mutex<Option<Instant>>,
    /// 이 세션의 detach 유예 (와이어 v26) — attach params.grace(초)가 있으면 그 값, 없으면 데몬 기본
    /// (SUPERLITE_SESSION_GRACE_SECS, 300). 재접속 attach 마다 갱신 — 폰(웹 bin)은 화면 잠금이 곧
    /// 끊김이라 시간 단위 유예가 필요하고, 데스크톱 앱은 300초 그대로 (ticket web-remote-access)
    grace: Mutex<Duration>,
    /// 프론트 응답 대기 중인 요청자 요청 (와이어 v9)
    pending: front::Pending,
    /// 빠른 열기 파일 목록 캐시 (와이어 v12) — 세션 수명이라 재접속 뒤 첫 Ctrl+P 가 다시 걷지 않는다
    quick: req::QuickCache,
    /// 지금 붙은 연결의 창 id (winBind, ticket plugin-main-renderer) — 메인 창(mainwin)이 세션을 창으로 묶는다.
    /// 다른 창이 같은 세션을 이어받으면 그 창의 winBind 가 덮는다. None 은 창 id 를 보내지 않는 옛 프런트
    window: Mutex<Option<String>>,
    /// 이 연결의 창이 공개한 인터페이스 [{plugin, name, scope}] (winIfaces, ticket plugin-main-renderer 2단계) — main 이 창을 부를 때
    /// pluginhost 가 본다. 창이 접속마다 통째로 다시 보낸다
    ifaces: Mutex<Vec<Value>>,
}

type Sessions = Arc<Mutex<HashMap<String, Arc<Session>>>>;

/// detach 후 그 세션의 grace 를 넘긴 세션 회수 — 터미널 kill 후 맵에서 제거.
fn reap_sessions(sessions: &Sessions) {
    let mut dead = Vec::new();
    sessions.lock().unwrap().retain(|_, s| {
        let grace = *s.grace.lock().unwrap();
        let expired = s.detached_at.lock().unwrap().is_some_and(|t| t.elapsed() >= grace);
        if expired {
            dead.push(s.clone());
        }
        !expired
    });
    for s in dead {
        for (_, t) in s.terms.lock().unwrap().drain() {
            term::kill_term(t);
        }
    }
}

/// tmux 관리 메서드 (와이어 v17) — listTerminals{all?}·killTerminal{id}·renameTerminal{id,name}·
/// tmuxConf{content}. attach 전(root 없음)의 listTerminals 는 all 로만 동작한다.
/// listAgents·agentRegister{id,name,role?,lane?,parent?}(와이어 v23)는 에이전트 등록부 — 세션 환경변수
/// (tmux::ENV_AGENT)에 저장·조회, 서버 전체 범위. plain·unsupported 는 등록 단위가 없어 에러.
/// tmuxCapture{id,lines?}·tmuxSend{id,text,enter?}(와이어 v25)는 카드 제어 — 화면 읽기·입력 전송.
/// groupTerminal{id,group?}(와이어 v28)는 카드 그룹 — 세션 환경변수 SUPERLITE_TMUX_GROUP 지정·해제.
/// renameDeck{deck,name?}(와이어 v29)는 덱 이름 — 덱 구성원 전부의 SUPERLITE_TMUX_DECK 지정·해제.
/// killDeck{deck}(와이어 v29)은 덱 통째 — 덱 id 가 같은 카드 세션 전부. killTerminal{id} 는 세션 하나.
/// terminalInfo{id}(와이어 v28)는 세션 한 장의 카드 사실 + 등록 — 목록 전체를 훑지 않는다
/// termCwd{term}(와이어 v21)은 tmux_id(호출자가 terms 락에서 꺼낸 그 터미널의 tmux 세션 id)로
/// 활성 pane 의 cwd — plain·unsupported 는 root 를 cwd 로 돌려준다 (에러 아님, 터미널 경로 링크의
/// 상대 경로 기준). home 은 이 머신의 홈 — 링크의 `~` 해석
/// 목록·한 장의 gitAuth 를 보관소 값으로 (원본은 보관소 — store::git_auth). tmux 가 준 값은 옛 빌드가 남긴 것이라 이전 재료로만.
/// 보관소에 닿지 못하면 null (표시만이다 — 판정은 credential 요청 때 따로 한다)
async fn overlay_git_auth(it: &mut Value) {
    let (Some(root), Some(id)) = (it["root"].as_str().map(str::to_string), it["id"].as_str().map(str::to_string)) else { return };
    let legacy = it["gitAuth"].as_str().map(str::to_string);
    it["gitAuth"] = json!(store::git_auth(&root, &id, legacy.as_deref()).await.ok().flatten());
}

async fn tmux_request(method: &str, p: &Value, root: Option<&Path>, tmux_id: Option<&str>) -> Result<Value, String> {
    if method == "termCwd" {
        let home = std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(|h| h.to_string_lossy().into_owned())
            .unwrap_or_default();
        let fallback = root.map(|r| r.to_string_lossy().into_owned()).ok_or("attach 전 요청")?;
        let cwd = match (tmux::mode(), tmux_id) {
            (tmux::Mode::Tmux { bin }, Some(id)) => tmux::pane_cwd(bin, id).await.unwrap_or(fallback),
            _ => fallback,
        };
        return Ok(json!({"cwd": cwd, "home": home}));
    }
    let bin = match tmux::mode() {
        tmux::Mode::Tmux { bin } => bin,
        _ if method == "listTerminals" => return Ok(json!([])),
        _ => return Err("이 데몬은 tmux 를 쓰지 않는다".into()),
    };
    match method {
        "listTerminals" => {
            let scope = if p["all"].as_bool() == Some(true) { None } else { root };
            let mut items = tmux::list_polled(bin, scope).await?;
            // 에이전트 마지막 상태 동봉 (와이어 v24) — 아무 탭도 안 붙은 세션의 사이드바 행도 같은 값을 본다
            for it in &mut items {
                if let Some(a) = it["id"].as_str().and_then(agent::status_of) {
                    it["agent"] = a;
                }
                overlay_git_auth(it).await;
            }
            Ok(Value::Array(items))
        }
        "killTerminal" => {
            tmux::kill(bin, p["id"].as_str().ok_or("id 없음")?).await?;
            Ok(json!({"ok": true}))
        }
        // 덱 통째 (와이어 v29, ticket card-hierarchy, 사용자 결정 2026-09-22) — 덱 id 가 같은 카드 세션 전부
        "killDeck" => {
            tmux::kill_deck(bin, p["deck"].as_str().ok_or("deck 없음")?).await?;
            Ok(json!({"ok": true}))
        }
        "renameTerminal" => {
            tmux::rename(bin, p["id"].as_str().ok_or("id 없음")?, p["name"].as_str().ok_or("name 없음")?).await?;
            Ok(json!({"ok": true}))
        }
        // 자기 카드 한 장 (와이어 v28, ticket card-hierarchy) — 서버 전체를 훑지 않고 그 세션만 읽는다
        "terminalInfo" => {
            let mut it = tmux::self_info(bin, p["id"].as_str().ok_or("id 없음")?).await?;
            overlay_git_auth(&mut it).await;
            Ok(it)
        }
        // 카드 그룹 (와이어 v28, ticket card-hierarchy) — group 이 없거나 빈 문자열이면 해제
        "groupTerminal" => {
            let group = p["group"].as_str().filter(|g| !g.is_empty());
            tmux::set_group(bin, p["id"].as_str().ok_or("id 없음")?, group).await?;
            Ok(json!({"ok": true}))
        }
        // 카드의 터미널 git 인증 모드 (와이어 v32, ticket git-auth-link-toggle) — mode 가 deny|ask 면 쓰고, 없거나 allow 면 해제
        "gitAuthTerminal" => {
            let mode = match p["mode"].as_str() {
                Some(m @ ("deny" | "ask")) => Some(m),
                None | Some("allow") => None,
                Some(other) => return Err(format!("모르는 git 인증 모드: {other} (allow|deny|ask)")),
            };
            let id = p["id"].as_str().ok_or("id 없음")?;
            let root = tmux::root_and_git_auth(bin, id).await.0.ok_or("superlite 터미널이 아니다")?;
            store::set_git_auth(&root, id, mode).await?;
            Ok(json!({"ok": true}))
        }
        // 덱 이름 (와이어 v29, ticket card-hierarchy) — 구성원 전부에. name 이 없거나 빈 문자열이면 해제
        "renameDeck" => {
            let name = p["name"].as_str().filter(|d| !d.is_empty());
            tmux::set_deck(bin, p["deck"].as_str().ok_or("deck 없음")?, name).await?;
            Ok(json!({"ok": true}))
        }
        "listAgents" => tmux::agent_list(bin).await.map(Value::Array),
        // 카드 제어 (와이어 v25, ticket superlite-card-control) — 대상은 tmux 세션 id, 화면 읽기·입력 전송
        "tmuxCapture" => {
            let text = tmux::capture(bin, p["id"].as_str().ok_or("id 없음")?, p["lines"].as_u64()).await?;
            Ok(json!({"text": text}))
        }
        "tmuxSend" => {
            let id = p["id"].as_str().ok_or("id 없음")?;
            tmux::send_keys(bin, id, p["text"].as_str().unwrap_or(""), p["enter"].as_bool().unwrap_or(true)).await?;
            Ok(json!({"ok": true}))
        }
        "agentRegister" => {
            let id = p["id"].as_str().ok_or("id 없음")?;
            let name = p["name"].as_str().filter(|n| !n.is_empty()).ok_or("name 없음")?;
            let reg = json!({"name": name, "role": p["role"], "lane": p["lane"], "parent": p["parent"]});
            tmux::agent_register(bin, id, &reg).await?;
            Ok(json!({"ok": true}))
        }
        _ => {
            let msg = tmux::apply_conf(bin, p["content"].as_str().unwrap_or("")).await?;
            Ok(json!({"message": msg}))
        }
    }
}

/// 에이전트 하네스가 자기 자식에 심는 표식 환경변수 — 데몬이 띄우는 모든 자식(tmux 서버·plain 셸·앱 헬퍼·procRun)에서 뺀다
/// (2026-09-25 사용자 결정). 데몬(또는 relay·tmux 서버)을 claude 세션 안에서 띄우면 이 변수가 카드 셸까지 내려가, 카드에서 뜬
/// claude 가 자기를 그 세션의 자식으로 여긴다 — "Transcript saving is off (CLAUDE_CODE_CHILD_SESSION)" 경고·기록 미저장·부모
/// 세션의 메시징 소켓·effort 상속. 접두 전체(`CLAUDE_*`·`CODEX_*`)를 지우지 않는 이유: CLAUDE_CONFIG_DIR·CODEX_HOME·
/// OPENCODE_CONFIG 처럼 사용자가 셸 밖(Windows 시스템 환경 등)에서 준 설정 변수도 같은 접두라 잃는다. 목록은 실측 —
/// claude 2.1.281 의 Bash 자식 env, codex 0.153 `codex exec` 의 셸 env, gemini-cli 의 shell 도구(GEMINI_CLI=1). 표식이
/// 늘면 여기에 더한다
const HARNESS_MARKERS: &[&str] = &[
    // claude code
    "CLAUDECODE",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_PID",
    "CLAUDE_EFFORT",
    // codex
    "CODEX_CI",
    "CODEX_SESSION_ID",
    "CODEX_THREAD_ID",
    "CODEX_MANAGED_BY_NPM",
    "CODEX_MANAGED_PACKAGE_ROOT",
    // gemini cli
    "GEMINI_CLI",
];

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

/// 이 데몬 빌드의 식별 — 자기 실행 파일의 내용 해시 (common build_id). IPC 주소·락·pid 파일의 키라
/// 모든 모드(본체·--tunnel·--clean·--credential)가 같은 값을 쓴다. 한 번 계산. 자기 실행 파일을 읽지
/// 못하면 주소를 정할 수 없다 — 즉시 종료 (백엔드는 접속 실패 → 재시도로 드러낸다)
fn build() -> &'static str {
    static BUILD: OnceLock<String> = OnceLock::new();
    BUILD.get_or_init(|| {
        let r = std::env::current_exe().and_then(|p| superlite_common::build_id(&p));
        r.unwrap_or_else(|e| {
            eprintln!("superlite-daemon: 자기 실행 파일을 읽을 수 없어 빌드 식별 불가: {e}");
            std::process::exit(1);
        })
    })
}

/// 이 빌드의 데몬 IPC 주소 (socket_path(build)) — PTY env 주입·credential helper 도 이걸 쓴다
pub(crate) fn sock() -> PathBuf {
    superlite_common::socket_path(build())
}

/// 와이어의 상대 경로는 '/' 구분이 계약이다 — Windows 가 산출한 경로의 '\' 를 정규화한다.
/// unix 에선 '\' 가 파일명에 올 수 있는 문자라 치환하지 않는다.
fn wire_rel(s: &str) -> String {
    if cfg!(windows) { s.replace('\\', "/") } else { s.to_string() }
}

const USAGE: &str = "\
사용법:
  superlite-daemon                           데몬 본체 (보통 superlite-backend·앱이 띄운다)
  superlite-daemon --version
  superlite-daemon --help | -h

superlite 내부에서 부르는 모드:
  superlite-daemon --tunnel [--demo <데모 이름>]  ssh 헬퍼 (ssh 통로의 원격 쪽 끝)
  superlite-daemon --minimal                      Minimal 원격 접속 (이 PC 에서 stdio, 원격에는 아무것도 올리지 않는다)
  superlite-daemon --demo-guard <데모 이름>       데모 감시 프로세스
  superlite-daemon --demo-clean <데모 이름>       이 머신의 데모 폴더 정리
  superlite-daemon --service-host                 백그라운드 서비스 헬퍼 (unix 전용)
  superlite-daemon --statestore                   상태 보관소
  superlite-daemon --clean                        문제 데몬 정리
  superlite-daemon --credential <동작>            git credential helper";

/// 사용법에 적힌 꼴인가 (--help 제외). 인자 순서·조합까지 엄격하다 (ticket backend-unknown-option-reject, 사용자 결정 2026-11-04)
fn args_ok(args: &[&str]) -> bool {
    let is_value = |s: &str| !s.is_empty() && !s.starts_with('-');
    match *args {
        [] | ["--version" | "--tunnel" | "--minimal" | "--statestore" | "--clean"] => true,
        ["--service-host"] => cfg!(unix),
        ["--tunnel", "--demo", v] | ["--demo-guard" | "--demo-clean" | "--credential", v] => is_value(v),
        _ => false,
    }
}

#[tokio::main]
async fn main() {
    // 데몬은 어떤 tmux 의 클라이언트도 아니다 — 앱을 tmux 안에서 띄웠으면 상속된 TMUX/TMUX_PANE 이
    // 데몬이 spawn 하는 tmux 명령(new-session·attach·detach-client)의 클라이언트에 새어 들어가
    // 내장 tmux 서버 조작이 사용자의 바깥 tmux 서버와 섞인다. 프로세스 시작에서 지운다 (와이어 v17).
    std::env::remove_var("TMUX");
    std::env::remove_var("TMUX_PANE");
    // 사용법에 없는 꼴은 어떤 모드로도 가지 않는다 — 아래 분기는 인자 하나만 보므로 그냥 두면 `--help` 가 데몬 본체를 띄운다
    {
        let args: Vec<String> = std::env::args().skip(1).collect();
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        if matches!(args[..], ["--help" | "-h"]) {
            println!("{USAGE}");
            return;
        }
        if !args_ok(&args) {
            eprintln!("{USAGE}");
            std::process::exit(2);
        }
    }
    // --version: 버전·커밋·빌드 시각 한 줄 (버그 리포트·헬퍼 업로드 로그용) — 데몬을 띄우지 않는다
    if std::env::args().any(|a| a == "--version") {
        println!("{}", superlite_common::version_line("superlite-daemon"));
        return;
    }
    // 데모 모드 (ticket demo-tmux-server-lifecycle) — `--demo-guard <tag>`·`--demo-clean <tag>`·`--tunnel --demo <tag>`.
    // 값 인자라 위치로 읽는다. unix 전용 — Windows 는 --demo-clean 을 무동작 성공으로(원격이 Windows 인 데모의 정리 명령),
    // --tunnel --demo 는 데모 표시를 무시하고 보통 헬퍼로 뜬다 (tmux 가 없어 가를 서버가 없다)
    let demo_arg = |flag: &str| {
        let args: Vec<String> = std::env::args().collect();
        args.iter().position(|a| a == flag).and_then(|i| args.get(i + 1).cloned())
    };
    if let Some(tag) = demo_arg("--demo-guard") {
        #[cfg(unix)]
        std::process::exit(demo::guard_main(&tag));
        #[cfg(windows)]
        {
            let _ = tag;
            std::process::exit(1);
        }
    }
    if let Some(tag) = demo_arg("--demo-clean") {
        #[cfg(unix)]
        std::process::exit(demo::clean_main(&tag));
        #[cfg(windows)]
        {
            let _ = tag;
            std::process::exit(0);
        }
    }
    // --tunnel: ssh 헬퍼 모드 — 데몬 본체가 아니라 ssh 통로의 원격 쪽 끝으로 뜬다 (ticket remote-ssh-robust)
    if std::env::args().any(|a| a == "--tunnel") {
        #[cfg(unix)]
        if let Some(tag) = demo_arg("--demo") {
            if let Err(e) = demo::pipe_env(&tag) {
                eprintln!("superlite-daemon --tunnel: {e}");
                std::process::exit(1);
            }
        }
        tunnel_main().await;
        return;
    }
    // --minimal: Minimal 원격 접속 (와이어 v54, ticket remote-mode-shell) — relay 가 이 PC 에서 연결마다 띄운다. 데몬 본체가 아니다
    if std::env::args().any(|a| a == "--minimal") {
        minimal::main_mode().await;
        return;
    }
    // --service-host: 서비스 헬퍼 모드 (와이어 v33, ticket background-service) — tmux pane 안에서 서비스 프로세스를 띄우고
    // 제어 소켓을 연다 (데몬이 그 소켓에 붙는다). 데몬 본체가 아니다. tmux 방식(unix)에서만 쓰인다
    #[cfg(unix)]
    if std::env::args().any(|a| a == "--service-host") {
        std::process::exit(service::host_main().await);
    }
    // --statestore: 상태 보관소 모드 (와이어 v34, ticket card-ledger-daemon) — 본 데몬과 별개로 사는 프로세스. 본 데몬이
    // 고정 주소에 붙지 못하면 이 모드로 자기 바이너리를 띄운다 (store 모듈). 데몬 본체가 아니다
    if std::env::args().any(|a| a == "--statestore") {
        statestore::main_mode().await;
        return;
    }
    // --clean: 문제 데몬 정리 모드 — 사용자가 앱에서 명시적으로 승인했을 때만 relay 가 부른다
    if std::env::args().any(|a| a == "--clean") {
        clean::clean_main();
        return;
    }
    // --credential <get|store|erase>: git credential helper 모드 (와이어 v18) — git 이 credential.helper
    // 설정(credential_helper 값)으로 이 실행 파일을 부른다. 데몬 본체가 아니다
    {
        let args: Vec<String> = std::env::args().collect();
        if args.len() == 3 && args[1] == "--credential" {
            std::process::exit(credential_main(&args[2]).await);
        }
    }
    let sock = sock();
    // WHY: 단독 보장은 파일 락으로 — connect 검사→unlink→bind 순서는 원자적이지 않아
    //      동시 기동 시 산 데몬의 소켓 파일을 다른 데몬이 지우는 race 가 있다.
    //      락을 쥔 쪽만 소켓 파일을 만들고 지운다. 락은 프로세스 종료와 함께 풀린다.
    let Some(_lock) = acquire_lock(&sock) else {
        return; // 다른 데몬이 이미 있다(또는 기동 중) — 조용히 물러난다
    };
    // 헬퍼 캐시의 다른 빌드 폴더 정리 — 락을 쥔 지금이 "내 빌드는 돈다" 가 확실한 시점이다.
    // 다른 빌드는 그 빌드의 락 보유 여부로 가린다 (clean.rs). 캐시 밖 실행(로컬 빌드)이면 무동작
    let n = clean::clean_bin_cache();
    if n > 0 {
        log_line(&format!("superlite-daemon: 헬퍼 캐시의 다른 빌드 {n}개 삭제"));
    }
    // 터미널 붙여넣기 이미지의 보관 기한 정리 (와이어 v27) — 기동 때 한 번
    let n = clean::clean_paste_dir();
    if n > 0 {
        log_line(&format!("superlite-daemon: 붙여넣기 이미지 {n}개 삭제(30일 경과)"));
    }
    // 살아 있던 tmux 서버에 이 빌드의 base.conf 를 다시 적용 (서버는 데몬보다 오래 산다)
    if let tmux::Mode::Tmux { bin } = tmux::mode() {
        tmux::resource_base(bin);
    }
    #[cfg(unix)]
    let listener = {
        let _ = std::fs::remove_file(&sock); // 락을 쥐었으니 기존 소켓은 crash 잔재다
        UnixListener::bind(&sock).expect("socket bind 실패")
    };
    // named pipe 는 프로세스 종료와 함께 사라진다 — crash 잔재 정리가 없다.
    // first_pipe_instance 는 같은 사용자의 중복 기동(락이 막는다)이 아니라 타 프로세스의
    // 이름 선점을 드러내는 용도 — panic 대신 로그를 남겨 crash loop 의 원인이 보이게 한다
    #[cfg(windows)]
    let listener = match tokio::net::windows::named_pipe::ServerOptions::new()
        .first_pipe_instance(true)
        .create(&sock)
    {
        Ok(l) => l,
        Err(e) => {
            eprintln!("superlite-daemon: named pipe 생성 실패 {}: {e}", sock.display());
            return;
        }
    };
    eprintln!("superlite-daemon: {}", sock.display());

    let sessions: Sessions = Sessions::default();
    // 살아 있는 서비스의 헬퍼에 붙는다 (와이어 v33) — 앞 데몬(다른 빌드 포함)이 띄운 것도 원장에서 제어 소켓을 읽어 인계받는다
    service::adopt_all(sessions.clone());
    store::init(sessions.clone());
    mainwin::init(sessions.clone());
    pluginhost::init(sessions.clone());
    let conns = Arc::new(AtomicUsize::new(0));
    let grace: u64 = std::env::var("SUPERLITE_GRACE_SECS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(3);
    // 연결 0 이 grace 만큼 지속되면 자진 종료 (백엔드 전멸 = 쓰는 사람 없음).
    // 단 detach 세션이 남아 있으면 버틴다 — 세션 grace(재접속 약속)가 유휴 종료에
    // 조용히 잘리지 않게. reaper 가 세션을 회수하고 나서야 유휴 카운트가 시작된다.
    // 소켓 파일이 사라져도 종료 — 아무도 접속할 수 없는 프로세스는 락만 쥔 좀비다
    // (unix 만 — named pipe 는 프로세스와 수명을 같이한다).
    // ponytail: 종료 직전 새 접속이 오는 race 는 백엔드의 접속 실패 → spawn 재시도가 흡수.
    //           handle_conn 이 panic 해도 detach 전환·연결 카운터 감소는 drop guard
    //           (ConnCleanup·ConnCount)가 보장한다 — 이 조건이 영구히 붙드는 일은 없다.
    let watchdog = {
        let (conns, sock, sessions) = (conns.clone(), sock.clone(), sessions.clone());
        tokio::spawn(async move {
            let mut idle = 0u64;
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                if cfg!(unix) && !sock.exists() {
                    log_line("superlite-daemon: 소켓 파일 사라짐 — 종료");
                    std::process::exit(2);
                }
                // try_lock: 감시는 누구도 기다리지 않는다 — 다른 태스크가 세션 맵을 영원히 쥐면
                // 여기서 멈춰 소켓 확인까지 못 하는 좀비가 된다. 못 잡으면 이번 초는 '조용하지
                // 않음'으로 (유휴 카운트만 늦어진다)
                let quiet = conns.load(Ordering::SeqCst) == 0
                    && sessions.try_lock().is_ok_and(|s| s.is_empty());
                idle = if quiet { idle + 1 } else { 0 };
                if idle >= grace {
                    // 파일 정리는 unix 소켓만 — named pipe 는 프로세스 종료와 함께 사라진다
                    if cfg!(unix) {
                        let _ = std::fs::remove_file(&sock);
                    }
                    log_line(&format!("superlite-daemon: 유휴 {grace}s — 종료"));
                    std::process::exit(0);
                }
            }
        })
    };

    // 세션 기본 grace — attach 가 grace 를 주지 않은 세션(데스크톱 앱)의 유예. 웹 bin 은 attach 에 실어 온다
    let session_grace: u64 = std::env::var("SUPERLITE_SESSION_GRACE_SECS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(300);
    // 세션 reaper — detach 된 세션의 터미널을 그 세션의 grace 뒤 회수.
    // 데몬 자체가 유휴 종료하면 그때 함께 죽는다 (백엔드 제어 연결이 있는 한 안 죽는다)
    {
        let sessions = sessions.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(5)).await;
                reap_sessions(&sessions);
            }
        });
    }

    // accept 루프
    {
        let (conns, sessions) = (conns.clone(), sessions.clone());
        #[cfg(windows)]
        let sock = sock.clone();
        tokio::spawn(async move {
            #[cfg(windows)]
            let mut listener = listener;
            loop {
                #[cfg(unix)]
                let stream = match listener.accept().await {
                    Ok((s, _)) => s,
                    Err(_) => {
                        // fd 고갈처럼 지속되는 accept 에러에서 100% CPU 스핀 방지
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        continue;
                    }
                };
                // named pipe 는 인스턴스 단위 — 접속된 인스턴스를 연결에 넘기고 다음 것을 만든다
                #[cfg(windows)]
                let stream = {
                    if listener.connect().await.is_err() {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        continue;
                    }
                    // 재생성 실패는 이번 접속만 포기 (unix accept 에러와 같은 정책) —
                    // 접속된 인스턴스도 drop 되므로 클라이언트의 재시도 루프가 흡수한다
                    let Ok(next) =
                        tokio::net::windows::named_pipe::ServerOptions::new().create(&sock)
                    else {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        continue;
                    };
                    std::mem::replace(&mut listener, next)
                };
                // 접속 프로세스의 pid (와이어 v56, ticket front-request-gate) — 요청자 조사(caller)의 출발점. Windows 는 조사하지 않는다
                #[cfg(unix)]
                let peer = stream.peer_cred().ok().and_then(|c| c.pid()).and_then(caller::stamp);
                #[cfg(windows)]
                let peer = None;
                let conns = conns.clone();
                let sessions = sessions.clone();
                conns.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    // 감소는 drop guard 로 — handle_conn 이 panic 하면 이 뒤 코드는 실행되지 않아
                    // 카운터가 새고, 유휴 종료(연결 0 판정)가 영구히 막힌다
                    let _count = ConnCount(conns);
                    handle_conn(stream, peer, sessions, Duration::from_secs(session_grace)).await;
                });
            }
        });
    }

    // WHY: 프로세스 수명 = 유휴 감시 태스크 수명. 종료(exit)를 부르는 곳이 그 태스크 하나라,
    //      그것만 panic 으로 죽고 나머지(accept·reaper)가 살아남으면 락은 쥔 채 아무도 못
    //      끝내는 좀비가 된다 (실측 2026-09-03: 종료 경로의 eprintln! 이 EPIPE panic).
    //      어떤 이유로든 감시가 끝나면 프로세스 전체를 내린다
    let _ = watchdog.await;
    let _ = std::fs::remove_file(&sock);
    std::process::exit(1);
}

/// 종료·감시 경로의 로그 — 실패를 무시한다. eprintln! 은 stderr 가 닫힌 파이프면 panic 해
/// exit 까지 못 간다
fn log_line(s: &str) {
    use std::io::Write;
    let _ = writeln!(std::io::stderr(), "{s}");
}

/// ssh 통로의 원격 쪽 끝 — relay 가 `ssh <원격> sh -s` 안에서 이 모드로 exec 한다 (ws docs/decision/remote-ssh.md 2026-11-03 개정). stdin·stdout 이
/// 통로이고 그 안에서 스트림을 받는다 (superlite_tunnel). 데몬 스트림 하나가 이 머신의 데몬 소켓 연결 하나다 — 탭마다 따로라 데몬은 통로를
/// 모른다. "헬퍼가 곧 원격의 데몬" 대칭의 접점이고, 내용을 해석하지 않는다.
///
/// 통로가 끝나면(ssh 종료 = stdin EOF, 또는 침묵 10분 — 망이 끊기면 sshd 가 한참 모른다) 프로세스를 끝낸다. 데몬 쪽 연결 drop 이 세션을
/// detach 로 돌리고, 세션 grace 안의 재접속이 터미널을 이어받는다. 10분은 데몬의 무입력 판정과 같다
async fn tunnel_main() {
    let (in_r, mut out_w) = (tokio::io::stdin(), tokio::io::stdout());
    // WHY: 이 줄이 나가기 전까지 relay 는 yamux 를 시작하지 않는다 — 앞선 셸이 stdin 을 미리 읽어 프레임을 삼키는 일이 없다
    if out_w.write_all(format!("{}\n", superlite_tunnel::HELLO).as_bytes()).await.is_err() || out_w.flush().await.is_err() {
        std::process::exit(1);
    }
    superlite_tunnel::serve(in_r, out_w, connect_daemon, Duration::from_secs(600)).await;
    // WHY: return 으로 런타임을 내리면 stdin 을 읽는 블로킹 스레드가 끝나길 기다린다 (ssh 가 stdin 을 닫을 때까지 남는다)
    std::process::exit(0);
}

#[cfg(unix)]
type DaemonSock = tokio::net::UnixStream;
#[cfg(windows)]
type DaemonSock = tokio::net::windows::named_pipe::NamedPipeClient;

/// 이 머신의 데몬 소켓에 접속 (없으면 자기 자신을 데몬으로 spawn) — 로컬 relay 의 daemon_conn+spawn 대응물 (relay 는 별개 크레이트 + common 은
/// tokio 무의존이라 소량 중복 수용)
async fn connect_daemon() -> Result<DaemonSock, String> {
    let sock = sock();
    for i in 0..50 {
        #[cfg(unix)]
        let conn = tokio::net::UnixStream::connect(&sock).await;
        #[cfg(windows)]
        let conn = tokio::net::windows::named_pipe::ClientOptions::new().open(sock.as_os_str());
        if let Ok(s) = conn {
            return Ok(s);
        }
        if i == 0 {
            spawn_self_daemon();
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Err(format!("데몬 기동 실패 (5초): {}", sock.display()))
}

/// git 이 이 데몬을 credential helper 로 부르는 설정값 — `!'<exe>' --credential` (셸 명령 형식 —
/// git 은 helper 를 셸로 실행하고 action 을 뒤에 붙인다). 데몬이 띄우는 git 은 `-c credential.helper=`
/// 로, 터미널 셸은 GIT_CONFIG_* 환경으로 받는다 — 둘 다 그 머신의 helper 목록 뒤에 '덧붙는다'
/// (빈 값이 아니면 초기화가 아니라 추가): GCM·osxkeychain 이 먼저 답하고, 비었을 때만 우리 차례.
/// 성공 시 store·실패 시 erase 도 모든 helper 에 오므로 잘못 저장한 자격이 다음 시도 전에 지워진다 —
/// askpass 로는 받을 수 없던 신호 (2026-09-08 결정). 경로의 작은따옴표는 '\'' 로 이스케이프
pub(crate) fn credential_helper() -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    Some(format!("!'{}' --credential", exe.to_string_lossy().replace('\'', "'\\''")))
}

/// credential helper 모드 (와이어 v18) — stdin 의 git credential 규약(key=value 줄, 빈 줄로 끝)을 읽어
/// frontRequest("credential", {action, protocol, host, username?, path?}) 로 프론트에 보낸다.
/// get 은 답 {username, password} 를 같은 규약으로 stdout 에 내고(null 이면 무출력 — git 은 다음
/// 수단으로), store·erase 는 통지만. 대상 세션은 tty(ctty_name — 터미널 셸의 git 이면 그 pane, 데몬이
/// 띄운 git 이면 없음)와 SUPERLITE_SESSION 을 함께 실어 데몬(resolve_requester)이 고른다. 통로 실패는
/// 무출력 exit 0 — helper 실패는 git 에 치명적이지 않고, 터미널이면 git 프롬프트로 떨어진다. 데몬을
/// spawn 하지 않는다
async fn credential_main(action: &str) -> i32 {
    use std::io::Read as _;
    let mut input = String::new();
    let _ = std::io::stdin().read_to_string(&mut input);
    let mut params = serde_json::Map::new();
    params.insert("action".into(), json!(action));
    for line in input.lines() {
        if line.is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once('=') {
            if matches!(k, "protocol" | "host" | "username" | "path") {
                params.insert(k.into(), json!(v));
            }
        }
    }
    let session = std::env::var("SUPERLITE_SESSION").ok();
    let tty = ctty_name();
    if session.is_none() && tty.is_none() {
        eprintln!("superlite-daemon credential: 세션 좌표 없음 (SUPERLITE_SESSION·tty 둘 다 없음)");
        return 0;
    }
    let sock = sock();
    #[cfg(unix)]
    let conn = tokio::net::UnixStream::connect(&sock).await;
    #[cfg(windows)]
    let conn = tokio::net::windows::named_pipe::ClientOptions::new().open(sock.as_os_str());
    let stream = match conn {
        Ok(s) => s,
        Err(e) => {
            eprintln!("superlite-daemon credential: 데몬 접속 실패 {}: {e}", sock.display());
            return 0;
        }
    };
    let (read_half, mut write_half) = tokio::io::split(stream);
    let req = json!({
        "id": 1, "method": "frontRequest",
        "params": {"session": session, "tty": tty, "method": "credential", "params": Value::Object(params)},
    });
    if write_half.write_all(format!("{req}\n").as_bytes()).await.is_err() {
        return 0;
    }
    let mut lines = BufReader::new(read_half).lines();
    let Ok(Some(line)) = lines.next_line().await else { return 0 };
    let Ok(resp) = serde_json::from_str::<Value>(&line) else { return 0 };
    if let Some(e) = resp["error"].as_str() {
        eprintln!("superlite-daemon credential: {e}");
        return 0;
    }
    if action == "get" {
        if let (Some(u), Some(pw)) = (resp["result"]["username"].as_str(), resp["result"]["password"].as_str()) {
            println!("username={u}\npassword={pw}");
        }
    }
    0
}

/// 이 프로세스의 제어 터미널 경로 (stderr→stdin→stdout 순, git 은 askpass 에 stdin/stderr 를 물려준다). 셋 다
/// 파이프·파일이면 /proc/self/stat 의 tty_nr 로 제어 터미널을 찾는다 (linux, ticket git-auth-link-toggle) — 에이전트의
/// Bash 도구처럼 출력을 전부 파이프로 받는 git 도 pane 의 세션 안이라 제어 터미널은 있다. 이게 없으면 그런 git 은
/// SUPERLITE_SESSION 폴백으로 "터미널 아님" 이 돼 카드 모드 판정을 건너뛰었다. Windows 는 tty 개념이 없어 None —
/// 세션 id 환경변수만으로 찾는다
fn ctty_name() -> Option<String> {
    #[cfg(unix)]
    {
        for fd in [2, 0, 1] {
            // SAFETY: ttyname 은 정적 버퍼를 돌려준다 — 단일 스레드 시점에 즉시 복사한다
            let p = unsafe { libc::ttyname(fd) };
            if !p.is_null() {
                return Some(unsafe { std::ffi::CStr::from_ptr(p) }.to_string_lossy().into_owned());
            }
        }
    }
    #[cfg(target_os = "linux")]
    {
        return ctty_from_proc_stat(&std::fs::read_to_string("/proc/self/stat").ok()?);
    }
    #[allow(unreachable_code)]
    None
}

/// /proc/<pid>/stat 원문의 tty_nr(')' 뒤 5번째 필드) → /dev/pts/N (major 136 = pts). 제어 터미널 없음(0)·pts 아님은 None
#[cfg(target_os = "linux")]
fn ctty_from_proc_stat(stat: &str) -> Option<String> {
    // comm 에 공백·괄호가 올 수 있어 마지막 ')' 뒤부터 나눈다 — 그 뒤 필드 순서: state ppid pgrp session tty_nr …
    let rest = &stat[stat.rfind(')')? + 2..];
    let tty_nr: u64 = rest.split_whitespace().nth(4)?.parse().ok()?;
    let major = (tty_nr >> 8) & 0xfff;
    let minor = (tty_nr & 0xff) | ((tty_nr >> 12) & 0xfff00);
    (tty_nr != 0 && major == 136).then(|| format!("/dev/pts/{minor}"))
}

/// 요청자 좌표 해석 (와이어 v18) — tty 가 있으면 그 터미널의 메인 창을 고른다 (ticket plugin-main-renderer 1단계):
/// tmux 방식이면 pane tty → tmux 세션 id → 그 카드를 연 창들 가운데 메인 창(mainwin — 고정 > 그 카드의 마지막 포커스 >
/// 남은 창, AFK 는 맨 뒤)의 세션, plain 이면 셸 tty 가 곧 터미널의 pty 라 그 터미널을 가진 세션 하나. 그 터미널을 연 창이
/// 없으면 SUPERLITE_SESSION 폴백.
/// WHY: 종전에는 가장 늦게 붙은 창이었다 — 붙은 시각은 사용자가 그 창을 쓰는지와 관계가 없어, 여러 PC 가 같은 원격에
///      붙으면 셸 동사와 git 인증이 보고 있지 않은 창으로 갔다. 세션 id 환경변수는 셸이 태어날 때 고정되는데 tmux 셸은
///      프론트·데몬 세션보다 오래 산다 — 새로고침·다른 클라이언트의 이어받기 뒤엔 죽었거나 남의 세션을 가리켜 폴백일 뿐이다.
///      sessions 락 아래에서 terms 락을 잡지 않는다 — Arc 목록을 복사한 뒤 푼다.
/// 함께 돌려주는 tmux 세션 id 는 request 이벤트에 동봉된다 (와이어 v23) — 프론트의 에이전트 등록 단위
fn resolve_requester(
    sessions: &Sessions,
    tty: Option<&str>,
    session: Option<&str>,
) -> Option<(Arc<Session>, Option<String>)> {
    let mut tmux_id = None;
    if let Some(tty) = tty {
        tmux_id = match crate::tmux::mode() {
            crate::tmux::Mode::Tmux { bin } => crate::tmux::session_of_pane(bin, tty),
            _ => None,
        };
        let hit = match tmux_id.as_deref() {
            Some(tid) => mainwin::main_for_tmux(sessions, tid),
            None => {
                let all: Vec<Arc<Session>> = sessions.lock().unwrap().values().cloned().collect();
                all.into_iter()
                    .filter(|s| matches!(&*s.sink.lock().unwrap(), SinkState::Attached(_)))
                    .find(|s| term::owner_of(&s.terms, tty, None).is_some())
            }
        };
        if let Some(s) = hit {
            return Some((s, tmux_id));
        }
    }
    let all: Vec<Arc<Session>> = sessions.lock().unwrap().values().cloned().collect();
    session
        .and_then(|sid| all.into_iter().find(|s| s.id.as_deref() == Some(sid)))
        .map(|s| (s, tmux_id))
}

/// attach 된 모든 세션에 이벤트 한 줄 방송 (와이어 v24 termAgent) — detach 세션은 건너뛴다 (상태는 캐시가
/// 들고 있어 재접속 뒤 listTerminals 로 받는다). sessions 락 아래에서 sink 락을 잡지 않는다
pub(crate) fn broadcast(sessions: &Sessions, msg: String) {
    let all: Vec<Arc<Session>> = sessions.lock().unwrap().values().cloned().collect();
    for s in all {
        if matches!(&*s.sink.lock().unwrap(), SinkState::Attached(_)) {
            term::sink_send(&s.sink, msg.clone(), true);
        }
    }
}

/// 같은 root 에 attach 된 세션 전부에 이벤트 한 줄 (와이어 v33 serviceState·serviceMessage) — workspace·card 단위 서비스는
/// 소속이 워크스페이스 root 라 다른 워크스페이스의 창에는 가지 않는다. 그 밖은 broadcast 와 같다
pub(crate) fn broadcast_root(sessions: &Sessions, root: &Path, msg: String) {
    let all: Vec<Arc<Session>> = sessions.lock().unwrap().values().filter(|s| s.root == root).cloned().collect();
    for s in all {
        if matches!(&*s.sink.lock().unwrap(), SinkState::Attached(_)) {
            term::sink_send(&s.sink, msg.clone(), true);
        }
    }
}

/// 데몬 본체 spawn (헬퍼 → 자기 자신을 인자 없이) — relay 의 spawn_daemon 과 같은 정책
fn spawn_self_daemon() {
    let Ok(bin) = std::env::current_exe() else { return };
    let mut cmd = std::process::Command::new(bin);
    // 이 프로세스의 stdout 은 ssh 채널(와이어)이다 — 상속되면 데몬 로그가 프로토콜을
    // 오염시킨다 (데몬은 stderr 로만 쓰지만 fail-safe).
    // WHY: stderr 도 상속하지 않는다 — 데몬은 이 헬퍼(ssh 세션)보다 오래 산다. ssh 가 끊긴
    //      뒤 상속된 stderr 파이프에 eprintln! 하면 EPIPE 로 그 태스크가 panic 하는데, 유휴
    //      종료 경로가 "소켓 unlink → 로그 → exit" 순이라 소켓만 지운 채 락을 쥔 프로세스가
    //      영원히 남았다 (실측 2026-09-03: 이후 그 호스트의 모든 접속이 '데몬 기동 실패').
    //      로그는 캐시 밑 파일로 — 실패 시 null
    cmd.stdout(std::process::Stdio::null());
    cmd.stderr(
        superlite_common::daemon_log_file().map_or_else(std::process::Stdio::null, std::process::Stdio::from),
    );
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
    // CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP — relay spawn_daemon 과 같은 플래그
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x0800_0000 | 0x0000_0200);
    if let Ok(mut child) = cmd.spawn() {
        // 좀비 방지 — 데몬이 이미 있어 즉시 물러난 자식 회수 (헬퍼는 오래 살 수 있다)
        std::thread::spawn(move || {
            let _ = child.wait();
        });
    }
}

fn acquire_lock(sock: &Path) -> Option<std::fs::File> {
    let f = superlite_common::open_lock_file(&superlite_common::lock_path(sock)).ok()?;
    // WouldBlock 이든 다른 실패든 물러난다 (fail-closed)
    f.try_lock().ok()?;
    // 보유자 pid — `--clean` 이 좀비(락은 쥐고 소켓은 없음)를 지목하는 유일한 근거.
    // 락을 쥔 뒤에만 쓴다 (밀려난 후보가 산 데몬의 pid 를 덮지 않게). 실패해도 데몬은 뜬다
    let _ = std::fs::write(superlite_common::pid_path(sock), std::process::id().to_string());
    Some(f)
}

/// 세션 재사용 또는 신규 등록. 재접속이면 끊김 중 쌓인 이벤트를 flush 하고 sink 를 새
/// 연결로 교체한다 — 이미 붙어 있는 연결이 있으면 tmux 식 탈취 (이벤트가 새 연결로 간다).
fn attach_session(
    sessions: &Sessions,
    id: &str,
    root: &Path,
    grace: Duration,
    tx: &UnboundedSender<String>,
) -> Result<(Arc<Session>, bool), String> {
    let mut map = sessions.lock().unwrap();
    if let Some(s) = map.get(id) {
        // UUID 충돌이라기보다 다른 root 의 백엔드가 같은 id 를 재사용한 경우 — 거부가 안전
        if s.root != root {
            return Err("세션 root 불일치".into());
        }
        {
            let mut sink = s.sink.lock().unwrap();
            if let SinkState::Detached(buf, _) = &mut *sink {
                for (_, m) in buf.drain(..) {
                    let _ = tx.send(m);
                }
            }
            *sink = SinkState::Attached(tx.clone());
        }
        // WHY: 배압 리셋(terms 락)은 여기서 하지 않는다 — sessions 맵 락 아래에서 terms
        //      락을 잡으면, 오래 잡히는 terms 경로(kill 대기 등)가 전역 attach 를 막는다.
        //      호출자가 맵 락을 놓은 뒤 리셋한다.
        *s.detached_at.lock().unwrap() = None;
        *s.grace.lock().unwrap() = grace;
        return Ok((s.clone(), true));
    }
    let s = Arc::new(new_session(Some(id.to_string()), root.to_path_buf(), grace, tx));
    map.insert(id.to_string(), s.clone());
    Ok((s, false))
}

fn new_session(id: Option<String>, root: PathBuf, grace: Duration, tx: &UnboundedSender<String>) -> Session {
    Session {
        id,
        root,
        terms: Terms::default(),
        sink: Arc::new(Mutex::new(SinkState::Attached(tx.clone()))),
        detached_at: Mutex::new(None),
        grace: Mutex::new(grace),
        pending: front::Pending::default(),
        quick: req::QuickCache::default(),
        window: Mutex::new(None),
        ifaces: Mutex::new(Vec::new()),
    }
}

/// 연결 수 카운터의 drop guard — handle_conn 이 panic 해도 감소를 보장한다
struct ConnCount(Arc<AtomicUsize>);

impl Drop for ConnCount {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// 연결 종료 뒷정리의 drop guard — 정상 종료든 panic 이든 반드시 실행된다.
/// 누락되면 등록 세션이 detached_at=None 으로 영원히 남아 reaper 와 유휴 종료를
/// 무기한 막는다. 락은 poison 이어도 복구해 잡는다 — unwind 중의 뒷정리가 다시
/// panic 하면 이중 panic 으로 프로세스가 abort 된다.
struct ConnCleanup {
    session: Option<Arc<Session>>,
    /// 세션 맵에 등록됐는가 — 익명이면 연결 종료가 곧 세션 종료
    named: bool,
    tx: UnboundedSender<String>,
    sessions: Sessions,
}

impl Drop for ConnCleanup {
    fn drop(&mut self) {
        // 이 연결이 주인인 서비스 연결(와이어 v33 serviceConnect)은 detach — 서비스는 산다
        service::drop_conns_of(&self.tx, &self.sessions);
        // 창 구성이 바뀐다 — 메인 창 표시를 다시 계산 (30ms 뒤라 아래 detach 전환이 먼저 끝난다)
        mainwin::poke();
        // 익명 세션은 터미널을 즉시 정리, 등록 세션은 detach 로 전환해
        // 재접속을 기다린다 (회수는 reaper 몫)
        let Some(s) = self.session.take() else { return };
        if self.named {
            let mut sink = s.sink.lock().unwrap_or_else(|e| e.into_inner());
            // WHY: 내 연결의 sink 일 때만 detach — 다른 연결이 세션을 탈취했으면 그대로 둔다
            if matches!(&*sink, SinkState::Attached(cur) if cur.same_channel(&self.tx)) {
                *sink = SinkState::Detached(VecDeque::new(), 0);
                *s.detached_at.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
                drop(sink);
                // 응답할 프론트가 사라졌다 — 기다리는 요청자에게 알린다 (sink 락 밖)
                front::fail_all(&s.pending, "프론트 연결이 끊겼다");
                store::front_gone(&s); // 이 프런트가 연 deck 을 버린다 (와이어 v34)
            }
        } else {
            store::front_gone(&s);
            for (_, t) in s.terms.lock().unwrap_or_else(|e| e.into_inner()).drain() {
                term::kill_term(t);
            }
        }
    }
}

/// attach 뒤에만 허용되는 요청의 root — attach 전이면 응답 있는 요청(id 비-null)에만 에러를
/// 돌리고 None (알림은 조용히 버린다)
fn session_root(cleanup: &ConnCleanup, tx: &UnboundedSender<String>, id: &serde_json::Value) -> Option<PathBuf> {
    match &cleanup.session {
        Some(s) => Some(s.root.clone()),
        None => {
            if !id.is_null() {
                let _ = tx.send(json!({"id": id, "error": "attach 전 요청"}).to_string());
            }
            None
        }
    }
}

/// 바이너리 payload 프레임 (와이어 v6) — IPC: 0x00 매직 + 4B BE payload 길이 + payload.
/// payload 는 relay 가 WS 바이너리 프레임으로 그대로 나르는 단위: 4B BE 헤더 길이 +
/// 헤더 JSON(id·result 메타·payload 명세) + 본문 바이트. JSON 줄은 '{' 로 시작하므로
/// 0x00 첫 바이트로 무모호하게 구분된다.
fn payload_frame(header: &serde_json::Value, body: &[u8]) -> Vec<u8> {
    let h = header.to_string().into_bytes();
    let payload_len = 4 + h.len() + body.len();
    let mut out = Vec::with_capacity(5 + payload_len);
    out.push(0x00);
    out.extend_from_slice(&(payload_len as u32).to_be_bytes());
    out.extend_from_slice(&(h.len() as u32).to_be_bytes());
    out.extend_from_slice(&h);
    out.extend_from_slice(body);
    out
}

/// 연결별 텍스트 쓰기 큐의 상한(줄 수). 넘으면 연결을 닫는다 — 프런트는 재접속해 세션을 잇고 목록을 다시 받는다.
/// WHY: 읽지 못하는 클라이언트 앞에 쌓인 줄이 데몬 메모리를 수 GB 까지 채웠다 (ticket service-link-daemon-tug).
/// 터미널 출력은 배압이 따로 있어 평소에는 닿지 않는다.
/// ponytail: 줄 수만 본다 (채널이 바이트를 세지 않는다). 바이너리 큐는 요청에 대한 응답뿐이라 상한 밖이다
const WRITE_QUEUE_MAX: usize = 50_000;

/// 연결의 단일 writer. 큐 상한을 넘거나 쓰기가 실패하면 끝나고, 그러면 채널이 닫혀 handle_conn 도 연결을 닫는다
async fn conn_writer(
    mut w: impl tokio::io::AsyncWrite + Unpin,
    mut rx: UnboundedReceiver<String>,
    mut brx: UnboundedReceiver<Vec<u8>>,
    max: usize,
) {
    // 한쪽 채널이 닫혀도(연결 종료로 송신단 drop) 다른 쪽에 남은 응답은 다 쓰고 끝난다.
    // WHY: 닫힌 쪽의 None 에서 바로 break 하면 attach 실패 응답처럼 종료 직전에 보낸
    //      마지막 줄이 절반쯤 유실됐다 (두 송신단의 drop 순서 경합, 실측 2026-09-03)
    let (mut rx_open, mut brx_open) = (true, true);
    loop {
        let buf: Vec<u8> = tokio::select! {
            s = rx.recv(), if rx_open => match s {
                Some(mut s) => {
                    s.push('\n'); // serde_json 직렬화엔 생 개행이 없다 — 개행 = 프레임 경계
                    s.into_bytes()
                }
                None => { rx_open = false; continue }
            },
            b = brx.recv(), if brx_open => match b {
                Some(b) => b,
                None => { brx_open = false; continue }
            },
            else => break,
        };
        // 쓰기가 막혀 있는 동안에도 큐를 본다 — 아예 읽지 않는 클라이언트는 이 write_all 에서 멈춘다
        let write = w.write_all(&buf);
        tokio::pin!(write);
        let ok = loop {
            if rx.len() > max {
                log_line(&format!("superlite-daemon: 연결 쓰기 큐 {}줄 — 상한 초과로 연결을 닫는다", rx.len()));
                break false;
            }
            if let Ok(r) = tokio::time::timeout(Duration::from_secs(1), &mut write).await {
                break r.is_ok();
            }
        };
        if !ok {
            break;
        }
        // Minimal 데몬(stdout)은 줄 단위 버퍼라 개행 없는 payload 프레임이 다음 줄까지 묶인다 — 프레임마다 비운다. 소켓에는 무동작
        if w.flush().await.is_err() {
            break;
        }
    }
}

async fn handle_conn(
    stream: impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + 'static,
    peer: Option<(i32, u64)>,
    sessions: Sessions,
    default_grace: Duration,
) {
    let (read_half, write_half) = tokio::io::split(stream);
    // WHY: 응답·터미널 이벤트가 여러 태스크/스레드에서 나오므로 단일 writer 태스크로 직렬화.
    //      바이너리 payload(와이어 v6)는 별도 채널 — 기존 String 채널의 송신처를
    //      건드리지 않는다. 응답은 id 로 대응되므로 두 채널 간 순서 보장은 계약이 아니다
    //      (handle_req 가 이미 태스크 병렬이라 종전에도 응답 순서는 비결정적).
    let (tx, rx) = unbounded_channel::<String>();
    let (btx, brx) = unbounded_channel::<Vec<u8>>();
    tokio::spawn(conn_writer(write_half, rx, brx, WRITE_QUEUE_MAX));

    let mut cleanup = ConnCleanup { session: None, named: false, tx: tx.clone(), sessions: sessions.clone() };
    let watcher_slot = watch::WatcherSlot::default();
    let watch_extra = watch::WatchExtra::default();
    let mut lines = BufReader::new(read_half).lines();
    loop {
        // 백엔드는 30초마다 ping 을 보낸다 — 10분 무입력이면 산 척하는 죽은 연결로 보고 닫는다
        let line = tokio::select! {
            l = tokio::time::timeout(Duration::from_secs(600), lines.next_line()) => match l {
                Ok(Ok(Some(l))) => l,
                _ => break,
            },
            // writer 가 끝났다 (쓰기 실패·큐 상한) — 응답을 못 보내는 연결은 닫아 클라이언트가 재접속하게 한다
            _ = tx.closed() => break,
        };
        let Ok(req) = serde_json::from_str::<Value>(&line) else { continue };
        let method = req["method"].as_str().unwrap_or("").to_string();
        match method.as_str() {
            "ping" => {} // 생존 신호 — read timeout 리셋이 목적의 전부, 응답 없음
            // 요청자(셸 심)의 프론트 요청 (와이어 v9) — attach 없이 허용. 응답은 프론트의
            // requestReply 가 올 때 front::reply 가 이 연결로 돌려준다.
            // 대상은 params.tty(지금 그 터미널을 보는 세션, 와이어 v18) 우선, 없으면 params.session.
            // 해석은 tmux 조회(subprocess)를 낄 수 있어 블로킹 풀에서. 해석에서 얻은 요청자의 tmux
            // 세션 id 는 params.tmux 로 동봉 (와이어 v23, 없으면 null — plain·Windows)
            "frontRequest" => {
                let (id, p) = (req["id"].clone(), req["params"].clone());
                let (sessions, tx) = (sessions.clone(), tx.clone());
                tokio::spawn(async move {
                    let (tty, sid) = (p["tty"].as_str().map(str::to_string), p["session"].as_str().map(str::to_string));
                    let from_terminal = tty.is_some();
                    let verb = p["method"].as_str().unwrap_or("");
                    // `$` 로 시작하는 이름은 데몬이 창에 보내는 내부 요청이다 (pluginhost — $node·$notify·$iface·$fetch) — 셸이 흉내 내지 못하게
                    if verb.starts_with('$') {
                        let _ = tx.send(json!({"id": id, "error": format!("unknown verb: {verb}")}).to_string());
                        return;
                    }
                    // 새 방식 플러그인의 main 동사 (ticket plugin-main-renderer 2단계) — 창을 거치지 않고 이 머신의 main 으로
                    let argv: Vec<String> =
                        p["params"]["args"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default();
                    if let Some(r) = pluginhost::route(verb, &argv) {
                        let tmux = tokio::task::spawn_blocking(move || match (crate::tmux::mode(), tty) {
                            (crate::tmux::Mode::Tmux { bin }, Some(tty)) => crate::tmux::session_of_pane(bin, &tty),
                            _ => None,
                        })
                        .await
                        .ok()
                        .flatten();
                        // 셸 env(params 밖 — 창으로 가는 request 에는 실리지 않는다)는 run_verb 가 그 플러그인의 선언 이름만 고른다 (와이어 v49, ticket plugin-verb-env)
                        let msg = match pluginhost::run_verb(r, p["params"]["cwd"].as_str().unwrap_or(""), tmux, &p["env"]).await {
                            Ok(v) => json!({"id": id, "result": v}),
                            Err(e) => json!({"id": id, "error": e}),
                        };
                        let _ = tx.send(msg.to_string());
                        return;
                    }
                    let s2 = sessions.clone();
                    let shim_tty = tty.clone();
                    let target = tokio::task::spawn_blocking(move || resolve_requester(&s2, tty.as_deref(), sid.as_deref()))
                        .await
                        .ok()
                        .flatten();
                    // 서비스 카드 안 git 의 인증은 창에 보내지 않는다 — 카드 모드 판정이 서비스 카드를 다루기 전엔 창의 저장 자격을 주는 길을 열지 않는다
                    let target = target.filter(|(_, t)| !(verb == "credential" && t.as_deref().is_some_and(service::is_service_tmux)));
                    match target {
                        Some((s, tmux)) => {
                            let mut params = p["params"].clone();
                            // 요청자 (와이어 v56, ticket front-request-gate) — 창의 허용 판정이 쓰는 위치. 위의 tmux 와 달리 심이 적어 보낸
                            // tty 가 아니라 접속 pid 에서 조사한다 (caller). 같은 tty 면 위에서 얻은 tmux 세션 id 를 그대로 쓴다
                            let (terms, tmux2) = (s.terms.clone(), tmux.clone());
                            let caller = tokio::task::spawn_blocking(move || {
                                let found = peer.and_then(caller::inspect);
                                let term = found.as_ref().and_then(|f| term::plain_id_of(&terms, &f.tty));
                                let tmux = match (&found, crate::tmux::mode()) {
                                    (Some(f), _) if Some(&f.tty) == shim_tty.as_ref() => tmux2,
                                    (Some(f), crate::tmux::Mode::Tmux { bin }) => crate::tmux::session_of_pane(bin, &f.tty),
                                    _ => None,
                                };
                                caller::json(found, term, tmux)
                            })
                            .await
                            .unwrap_or(Value::Null);
                            if let Value::Object(m) = &mut params {
                                m.insert("tmux".into(), json!(tmux));
                                m.insert("caller".into(), caller);
                                // credential 요청(와이어 v18)에는 판정 재료를 더 싣는다 (와이어 v32, ticket git-auth-link-toggle):
                                // terminal(tty 가 있으면 터미널의 git — 데몬이 띄운 SCM 뷰 git 은 tty 가 없어 false)과 요청자
                                // 카드의 모드 gitAuth(원본은 보관소 — store::git_auth, deny|ask, 없으면 null=allow). 보관소에 닿지 못하면
                                // ask — 풀린 쪽으로 실패하지 않게. 판정은 프론트
                                if p["method"].as_str() == Some("credential") {
                                    m.insert("terminal".into(), json!(from_terminal));
                                    let mode = match (crate::tmux::mode(), tmux.as_deref()) {
                                        (crate::tmux::Mode::Tmux { bin }, Some(id)) => match crate::tmux::root_and_git_auth(bin, id).await {
                                            (Some(root), legacy) => store::git_auth(&root, id, legacy.as_deref()).await.unwrap_or_else(|_| Some("ask".into())),
                                            (None, _) => None,
                                        },
                                        _ => None,
                                    };
                                    m.insert("gitAuth".into(), json!(mode));
                                }
                            }
                            front::request(&s.pending, &s.sink, &tx, id, p["method"].as_str().unwrap_or(""), params)
                        }
                        // 이 터미널을 보는 창이 없다 — 에이전트가 읽는 메시지라 영어로 (exit 3 은 그대로, 사용자 결정 2026-10-17)
                        None => {
                            let _ = tx.send(json!({"id": id, "error": "no superlite window is showing this terminal", "code": front::UNREACHABLE}).to_string());
                        }
                    }
                });
            }
            // 에이전트 훅의 상태 사건 (와이어 v24, ticket agent-hooks-status) — attach 없이 허용. 요청자 tty →
            // tmux 세션 id 로 단위를 정하고(tmux 방식만 — plain 은 세션 단위가 없어 무시), 캐시 갱신 뒤 attach 된
            // 모든 세션에 termAgent 방송. 응답은 {ok} 한 줄 — 심은 0.5초만 기다린다
            "agentEvent" => {
                let (id, p) = (req["id"].clone(), req["params"].clone());
                let (sessions, tx) = (sessions.clone(), tx.clone());
                tokio::spawn(async move {
                    let tty = p["tty"].as_str().map(str::to_string);
                    let tmux_id = tokio::task::spawn_blocking(move || match (crate::tmux::mode(), tty) {
                        (crate::tmux::Mode::Tmux { bin }, Some(tty)) => crate::tmux::session_of_pane(bin, &tty),
                        _ => None,
                    })
                    .await
                    .ok()
                    .flatten();
                    let ok = match tmux_id {
                        Some(tid) => {
                            let ev = agent::record(&tid, p["agent"].as_str().unwrap_or("unknown"), &p["event"]);
                            if let Some(ev) = ev {
                                broadcast(&sessions, ev.to_string());
                            }
                            true
                        }
                        None => false,
                    };
                    let _ = tx.send(json!({"id": id, "result": {"ok": ok}}).to_string());
                });
            }
            // 셸 심의 동사 목록 (와이어 v46, ticket superlite-agent-skills) — attach 없이 허용. 내장 표 + 이 머신의 main 동사를
            // {verbs:[{name, help, visibility, description?, args, plugin?}]} 로. 창을 거치지 않아 창이 없어도 같은 목록이다
            "verbList" => {
                let _ = tx.send(json!({"id": req["id"], "result": pluginhost::verb_list()}).to_string());
            }
            // 에이전트 훅 설치·제거 (와이어 v24) — 이 머신 홈의 설정 파일. 파일 IO 라 블로킹 풀
            "agentHooks" => {
                let (id, p) = (req["id"].clone(), req["params"].clone());
                let tx = tx.clone();
                tokio::spawn(async move {
                    let out = tokio::task::spawn_blocking(move || {
                        agent::hooks(p["agent"].as_str().unwrap_or("claude"), p["action"].as_str().unwrap_or("install"))
                    })
                    .await
                    .unwrap_or_else(|e| Err(e.to_string()));
                    let msg = match out {
                        Ok(v) => json!({"id": id, "result": v}),
                        Err(e) => json!({"id": id, "error": e}),
                    };
                    let _ = tx.send(msg.to_string());
                });
            }
            // 백그라운드 서비스 (와이어 v33, ticket background-service — v30 appStart 계열을 흡수) — serviceStart(attach-or-start)·
            // serviceStop·serviceRelease{owner}·serviceList{all?}·serviceSend·serviceConnect(준비 대기 뒤 conn)·serviceWrite{conn,data}·
            // serviceDisconnect{conn}. attach 된 연결의 root 가 workspace·card 단위의 소속, 이 연결이 소켓 연결의 주인. tmux·대기라 태스크
            "serviceStart" | "serviceStop" | "serviceRelease" | "serviceList" | "serviceSend" | "serviceConnect" | "serviceWrite"
            | "serviceDisconnect" => {
                let Some(root) = session_root(&cleanup, &tx, &req["id"]) else { continue };
                let (id, params) = (req["id"].clone(), req["params"].clone());
                let (tx, sessions) = (tx.clone(), sessions.clone());
                tokio::spawn(async move {
                    let msg = match service::request(&method, &params, &root, &sessions, &tx).await {
                        Ok(v) => json!({"id": id, "result": v}),
                        Err(e) => json!({"id": id, "error": e}),
                    };
                    let _ = tx.send(msg.to_string());
                });
            }
            // 상태 보관소 중계 (와이어 v34, ticket card-ledger-daemon) — storeSnapshot·storeDeckNew·storeDeckRename·storeCardAdd·
            // storeCardMove·storeCardUpdate·storeCardRemove·storeDeckRemove·storeOpenDecks·storeStateGet·storeStateSet. attach 된
            // 연결의 root 가 보관소의 단위이고 세션이 프런트 id 다. 보관소 왕복(부재 시 기동·재시도)이라 태스크
            m if m.starts_with("store") => {
                let Some(s) = cleanup.session.clone() else {
                    let _ = tx.send(json!({"id": req["id"], "error": "attach 전 요청"}).to_string());
                    continue;
                };
                let (id, params) = (req["id"].clone(), req["params"].clone());
                let tx = tx.clone();
                tokio::spawn(async move {
                    let msg = match store::request(&method, &params, &s).await {
                        Ok(v) => json!({"id": id, "result": v}),
                        Err(e) => json!({"id": id, "error": e}),
                    };
                    let _ = tx.send(msg.to_string());
                });
            }
            // 한 번 실행하고 끝나는 명령 (와이어 v31, proc 모듈) — procRun{command, cwd?} → {code, stdout, stderr, truncated}.
            // attach 된 연결만 (cwd 의 상대 기준이 세션 root). 프로세스 대기라 태스크
            "procRun" => {
                let Some(root) = session_root(&cleanup, &tx, &req["id"]) else { continue };
                let (id, params) = (req["id"].clone(), req["params"].clone());
                let tx = tx.clone();
                tokio::spawn(async move {
                    let msg = match proc::run(&params, &root).await {
                        Ok(v) => json!({"id": id, "result": v}),
                        Err(e) => json!({"id": id, "error": e}),
                    };
                    let _ = tx.send(msg.to_string());
                });
            }
            // 메인 창 (ticket plugin-main-renderer 1단계, 와이어 v42) — 프런트가 접속마다 winBind{window} 로 창 id 를 알리고,
            // winFocus{tmux?}(창이 포커스를 되찾거나 포커스 상태에서 카드를 앞으로 꺼냄)·winAfk{afk}·winPin{tmux, on} 을 보낸다.
            // attach 뒤에만 뜻이 있다 (relay 가 attach 줄 뒤에 보낸다). 응답은 id 가 있을 때만 {ok}
            "winBind" | "winFocus" | "winAfk" | "winPin" => {
                if let Some(s) = &cleanup.session {
                    let p = &req["params"];
                    match method.as_str() {
                        "winBind" => {
                            if let Some(w) = p["window"].as_str().filter(|w| !w.is_empty()) {
                                mainwin::bind(s, w);
                            }
                        }
                        "winFocus" => mainwin::focus(s, p["tmux"].as_str()),
                        "winAfk" => mainwin::afk(s, p["afk"].as_bool().unwrap_or(false)),
                        _ => {
                            if let Some(t) = p["tmux"].as_str() {
                                mainwin::pin(s, t, p["on"].as_bool().unwrap_or(false));
                            }
                        }
                    }
                }
                if !req["id"].is_null() {
                    let _ = tx.send(json!({"id": req["id"], "result": {"ok": true}}).to_string());
                }
            }
            // 플러그인 main 런타임 (와이어 v43, ticket plugin-main-renderer 2단계) — mainList·mainReload·mainEnable{id,on}·
            // mainData{id,area,op,key?,value?}, mainCall{id,iface,method,args}(와이어 v44, 3단계 — 창의 renderer·화면이 짝 main 이 공개한
            // 함수를 부른다), mainUninstall{id}(와이어 v47 — 플러그인 제거 직전 main 의 uninstall). 이 머신의 것이라 root 는 쓰지 않지만
            // attach 된 창만. 호스트 재기동·파일 IO·main 의 처리라 태스크
            "mainList" | "mainReload" | "mainEnable" | "mainData" | "mainCall" | "mainUninstall" => {
                if session_root(&cleanup, &tx, &req["id"]).is_none() {
                    continue;
                }
                let (id, params) = (req["id"].clone(), req["params"].clone());
                let tx = tx.clone();
                tokio::spawn(async move {
                    let msg = match pluginhost::request(&method, &params).await {
                        Ok(v) => json!({"id": id, "result": v}),
                        Err(e) => json!({"id": id, "error": e}),
                    };
                    let _ = tx.send(msg.to_string());
                });
            }
            // 창이 공개한 인터페이스 목록 통째 교체 (와이어 v43) — main 이 창을 부를 때 pluginhost 가 본다. 응답은 id 가 있을 때만
            "winIfaces" => {
                if let Some(s) = &cleanup.session {
                    let list = req["params"]["list"].as_array().cloned().unwrap_or_default();
                    *s.ifaces.lock().unwrap_or_else(|e| e.into_inner()) = list;
                }
                if !req["id"].is_null() {
                    let _ = tx.send(json!({"id": req["id"], "result": {"ok": true}}).to_string());
                }
            }
            // 프론트의 요청 응답 — 이 연결의 세션에서 대기 중인 요청자에게 회신
            "requestReply" => {
                if let Some(s) = &cleanup.session {
                    front::reply(&s.pending, &req["params"]);
                }
            }
            "attach" => {
                // WHY: 재-attach 를 허용하면 클라이언트가 root 를 갈아끼워 safe_join 의
                //      루트 봉쇄를 통째로 우회한다 — 연결당 한 번만
                if cleanup.session.is_some() {
                    let _ = tx.send(json!({"id": req["id"], "error": "이미 attach 된 연결"}).to_string());
                    continue;
                }
                // plain: verbatim 루트는 '/' 와이어 경로 join·자식 cwd 를 깨뜨린다 (common 참조)
                match PathBuf::from(req["params"]["root"].as_str().unwrap_or(""))
                    .canonicalize()
                    .map(superlite_common::plain)
                {
                    Ok(r) => {
                        // resumed — 재접속인데 false 면 세션이 이미 회수됐다는 뜻.
                        // 프론트가 죽은 터미널을 정리할 유일한 단서다
                        // grace (와이어 v26): 이 세션의 detach 유예(초). 웹 bin(relay Fixed)이 실어 보낸다 —
                        // 없으면 데몬 기본. 재접속마다 갱신되므로 같은 세션에 다른 클라이언트가 붙어도 마지막 값
                        let grace = req["params"]["grace"].as_u64().map_or(default_grace, Duration::from_secs);
                        let (s, resumed) = match req["params"]["session"].as_str() {
                            Some(sid) => match attach_session(&sessions, sid, &r, grace, &tx) {
                                Ok(pair) => {
                                    cleanup.named = true;
                                    pair
                                }
                                Err(e) => {
                                    let _ = tx.send(json!({"id": req["id"], "error": e}).to_string());
                                    break;
                                }
                            },
                            None => (Arc::new(new_session(None, r.clone(), grace, &tx)), false),
                        };
                        // terms (와이어 v22): 이 세션에 살아 있는 터미널 id — 같은 session id 로 새 프론트가
                        // 붙는 경우(창 새로고침·세션 탭 창 분리)에 프론트가 term id 카운터를 그 위로 올려,
                        // 새 createTerminal 이 옛 PTY 번호와 겹쳐 다른 tmux 세션에 입력이 들어가는 사고를
                        // 막는다 (ticket multi-client-terminal-crosstalk). resumed 가 아니면 빈 목록
                        let mut live_terms = Vec::new();
                        if resumed {
                            // 배압 카운터 리셋 — 프론트도 재연결 시 0 에서 다시 센다
                            // (유실 프레임 몫 정리). sessions 맵 락 밖이라 안전하다
                            term::reset_flow(&s.terms);
                            live_terms = term::ids(&s.terms);
                        }
                        let path = r.to_string_lossy().into_owned();
                        // 감시 실패(inotify 한도 등)는 치명적이지 않다 — 감시 없이 동작.
                        // 워처는 연결 스코프 — 끊김 중 놓친 이벤트는 프론트가 재접속 시 전체 리프레시.
                        // watch:false (와이어 v7) 는 탐색 전용 attach — 원격 빈 세션이 폴더 열기
                        // 퀵인풋으로 이 머신을 탐색만 하는 동안 홈 전체에 재귀 워처를 걸지 않는다
                        if req["params"]["watch"].as_bool() != Some(false) {
                            watch::start_watcher(r, tx.clone(), watcher_slot.clone(), watch_extra.clone());
                        }
                        cleanup.session = Some(s);
                        // terminal (와이어 v17): 이 데몬의 터미널 방식 — 프론트가 사이드바 아이콘·경고를 정한다.
                        // mode (와이어 v54, ticket remote-mode-shell): 접속 모드 — 본체는 full, Minimal 데몬(minimal 모듈)은 minimal, 이후 Lite 는 lite
                        let _ = tx.send(
                            json!({"id": req["id"], "result": {"rootPath": path, "resumed": resumed, "terminal": tmux::mode_json(), "terms": live_terms, "mode": "full"}})
                                .to_string(),
                        );
                    }
                    Err(e) => {
                        let _ = tx.send(json!({"id": req["id"], "error": format!("attach 실패: {e}")}).to_string());
                        break; // 루트 없는 연결은 쓸모없다 — 닫아서 실패를 드러낸다
                    }
                }
            }
            // 감시 필터 통과 목록 교체 (와이어 v38, ticket external-shared-link) — 프론트가 Open Externally 연결 파일
            // 전체를 매번 통째로 보낸다(멱등, 재접속 뒤 다시 보낸다). 연결 스코프라 attach 전에도 받아 둔다
            "watchPaths" => {
                let paths = req["params"]["paths"].as_array().map(|a| a.iter().filter_map(|v| v.as_str()).map(wire_rel).collect());
                *watch_extra.lock().unwrap() = paths.unwrap_or_default();
                // Linux 는 디렉터리 단위 감시라 산출물 폴더 깊은 곳의 연결 파일은 부모 폴더를 따로 건다 (ticket daemon-inotify-exhaustion)
                watch::extra_changed(&watcher_slot, &watch_extra);
                let _ = tx.send(json!({"id": req["id"], "result": {"ok": true}}).to_string());
            }
            // 터미널 계열은 입력 순서 보장이 필요해 read 루프에서 즉시 처리 (전부 논블로킹)
            "createTerminal" | "termWrite" | "termResize" | "termAck" | "disposeTerminal" => {
                let Some(s) = &cleanup.session else { continue };
                term::handle_term(&method, &req["params"], &s.terms, &s.sink, &s.root, s.id.as_deref());
            }
            // 세션 간 터미널 이동 (와이어 v10) — 출처 세션은 맵에서 Arc 만 꺼내고 락을 놓은 뒤
            // 옮긴다 (sessions → terms 락 중첩을 만들지 않는다). 같은 root 사이에서만 —
            // 셸 cwd·와이어 경로가 root 기준이라 다른 root 로 옮기면 의미가 깨진다
            "adoptTerminal" => {
                let Some(s) = &cleanup.session else {
                    // 응답 있는 요청 — 무응답이면 프론트 프로미스가 영구 대기한다
                    let _ = tx.send(json!({"id": req["id"], "error": "attach 전 요청"}).to_string());
                    continue;
                };
                let p = &req["params"];
                let out = match (p["from"].as_str(), p["fromTerm"].as_u64(), p["term"].as_u64()) {
                    (Some(from), Some(from_term), Some(term)) => {
                        let src = sessions.lock().unwrap().get(from).cloned();
                        match src {
                            Some(src) if src.root == s.root => {
                                term::adopt(&src.terms, from_term, &s.terms, term, &s.sink)
                            }
                            Some(_) => Err("세션 root 불일치".to_string()),
                            None => Err("출처 세션 없음".to_string()),
                        }
                    }
                    _ => Err("잘못된 인자".to_string()),
                };
                let msg = match out {
                    Ok(()) => json!({"id": req["id"], "result": {"ok": true}}),
                    Err(e) => json!({"id": req["id"], "error": e}),
                };
                let _ = tx.send(msg.to_string());
            }
            // 내장 tmux 세션 관리 (와이어 v17) — 목록·종료·이름·클라이언트 conf 적용. tmux 명령은
            // 서브프로세스라 태스크로. tmuxConf 는 relay 가 attach 직후 id 없이 밀어 넣는 것도 받는다
            // (응답은 id 가 있을 때만). plain·unsupported 면 목록은 비고 나머지는 에러
            "listTerminals" | "killTerminal" | "renameTerminal" | "tmuxConf" | "termCwd" | "listAgents" | "agentRegister"
            | "tmuxCapture" | "tmuxSend" | "groupTerminal" | "renameDeck" | "killDeck" | "terminalInfo" | "gitAuthTerminal" => {
                let (id, params) = (req["id"].clone(), req["params"].clone());
                let root = cleanup.session.as_ref().map(|s| s.root.clone());
                // termCwd (와이어 v21): 터미널 → tmux 세션 id 는 read 루프에서 terms 락으로 바로 (짧다)
                let tmux_id = cleanup
                    .session
                    .as_ref()
                    .zip(params["term"].as_u64())
                    .and_then(|(s, term)| term::tmux_id_of(&s.terms, term));
                let tx = tx.clone();
                tokio::spawn(async move {
                    let out = tmux_request(&method, &params, root.as_deref(), tmux_id.as_deref()).await;
                    if id.is_null() {
                        return;
                    }
                    let msg = match out {
                        Ok(v) => json!({"id": id, "result": v}),
                        Err(e) => json!({"id": id, "error": e}),
                    };
                    let _ = tx.send(msg.to_string());
                });
            }
            // readFile 은 대형 응답이 바이너리 payload 프레임을 탄다 (와이어 v6) — 반환형이
            // 달라 일반 경로와 분리 라우팅
            "readFile" => {
                let (id, params) = (req["id"].clone(), req["params"].clone());
                let Some(root) = session_root(&cleanup, &tx, &id) else { continue };
                let (tx, btx) = (tx.clone(), btx.clone());
                tokio::spawn(async move {
                    match req::read_file(&params, &root).await {
                        Ok(req::ReadOut::Json(v)) => {
                            let _ = tx.send(json!({"id": id, "result": v}).to_string());
                        }
                        Ok(req::ReadOut::Payload { mut meta, body, enc, typ }) => {
                            meta["payload"] = json!({"enc": enc, "type": typ});
                            let header = json!({"id": id, "result": meta});
                            let _ = btx.send(payload_frame(&header, &body));
                        }
                        Err(e) => {
                            let _ = tx.send(json!({"id": id, "error": e}).to_string());
                        }
                    }
                });
            }
            // 원격 동기화(와이어 v18)는 askpass 가 지목할 세션 id 가 필요하다 — handle_req 는 root 만 받는다
            "gitFetch" | "gitPull" | "gitPush" => {
                let (id, params) = (req["id"].clone(), req["params"].clone());
                let Some(s) = cleanup.session.clone() else {
                    let _ = tx.send(json!({"id": id, "error": "attach 전 요청"}).to_string());
                    continue;
                };
                let tx = tx.clone();
                tokio::spawn(async move {
                    let out = match req::git_sync(&method, &params, &s.root, s.id.as_deref()).await {
                        Ok(v) => json!({"id": id, "result": v}),
                        Err(e) => json!({"id": id, "error": e}),
                    };
                    let _ = tx.send(out.to_string());
                });
            }
            // quickOpen 은 세션 캐시(와이어 v12)가 필요하다 — handle_req 는 root 만 받는다
            "quickOpen" => {
                let (id, params) = (req["id"].clone(), req["params"].clone());
                let Some(s) = cleanup.session.clone() else {
                    let _ = tx.send(json!({"id": id, "error": "attach 전 요청"}).to_string());
                    continue;
                };
                let tx = tx.clone();
                tokio::spawn(async move {
                    let out = match req::quick_open(&params, &s.root, &s.quick).await {
                        Ok(v) => json!({"id": id, "result": v}),
                        Err(e) => json!({"id": id, "error": e}),
                    };
                    let _ = tx.send(out.to_string());
                });
            }
            _ => {
                let (id, params) = (req["id"].clone(), req["params"].clone());
                let Some(root) = session_root(&cleanup, &tx, &id) else { continue };
                let tx = tx.clone();
                tokio::spawn(async move {
                    let out = match req::handle_req(&method, &params, &root).await {
                        Ok(v) => json!({"id": id, "result": v}),
                        Err(e) => json!({"id": id, "error": e}),
                    };
                    let _ = tx.send(out.to_string());
                });
            }
        }
    }
    // 연결 종료 뒷정리는 cleanup(ConnCleanup)의 Drop 이 수행한다 — panic 경로와 통일
}

#[cfg(test)]
mod args_tests {
    use super::args_ok;

    #[test]
    fn args_ok_only_documented_forms() {
        for args in [
            &[][..],
            &["--version"],
            &["--tunnel"],
            &["--minimal"],
            &["--tunnel", "--demo", "repo-1"],
            &["--demo-guard", "repo-1"],
            &["--demo-clean", "repo-1"],
            &["--statestore"],
            &["--clean"],
            &["--credential", "get"],
        ] {
            assert!(args_ok(args), "{args:?}");
        }
        assert_eq!(args_ok(&["--service-host"]), cfg!(unix));
        for args in [
            &["--unknown"][..],
            &["-x"],
            &["x"],
            &["--"],
            &["--help", "x"],
            &["--demo", "repo-1"],
            &["--demo-guard"],
            &["--demo-clean"],
            &["--demo-clean", "--help"],
            &["--credential"],
            &["--credential", "get", "x"],
            &["--tunnel", "--demo"],
            &["--tunnel", "x"],
            &["--tunnel", "-x"],
            &["--tunnel", "--demo", "-x"],
            &["--demo", "x", "--tunnel"],
            &["--clean", "--tunnel"],
            &["--pipe"],
            &["--pipe", "--demo", "repo-1"],
            &["--version", "--help"],
            &["--statestore", "x"],
            &["--minimal", "x"],
            &["--minimal", "--tunnel"],
        ] {
            assert!(!args_ok(args), "{args:?}");
        }
    }
}

#[cfg(test)]
mod ctty_tests {
    #[test]
    #[cfg(target_os = "linux")]
    fn ctty_from_proc_stat_parses() {
        // pts/281 = major 136, minor 281 → tty_nr = (136<<8) | (281 & 0xff) | ((281 & ~0xff) << 12)
        let nr = (136u64 << 8) | (281 & 0xff) | ((281u64 & !0xff) << 12);
        let stat = format!("1 (git cred (x)) S 2 3 4 {nr} 5 0 0");
        assert_eq!(super::ctty_from_proc_stat(&stat).as_deref(), Some("/dev/pts/281"));
        assert_eq!(super::ctty_from_proc_stat("1 (git) S 2 3 4 0 5"), None, "제어 터미널 없음");
        assert_eq!(super::ctty_from_proc_stat(&format!("1 (git) S 2 3 4 {} 5", 4u64 << 8)), None, "pts 가 아니면 None");
    }

    /// 읽지 않는 클라이언트 — 큐가 상한을 넘으면 write_all 에 막혀 있어도 writer 가 끝나 채널이 닫힌다
    #[tokio::test]
    async fn conn_writer_closes_on_queue_overflow() {
        let (w, _peer) = tokio::io::duplex(64); // _peer 를 읽지 않는다
        let (tx, rx) = super::unbounded_channel::<String>();
        let (_btx, brx) = super::unbounded_channel::<Vec<u8>>();
        tokio::spawn(super::conn_writer(w, rx, brx, 100));
        for _ in 0..50 {
            tx.send("x".repeat(100)).unwrap();
        }
        tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
        assert!(!tx.is_closed(), "상한 아래면 막혀 있어도 닫지 않는다");
        for _ in 0..200 {
            tx.send("x".repeat(100)).unwrap();
        }
        tokio::time::timeout(std::time::Duration::from_secs(3), tx.closed()).await.expect("상한을 넘으면 닫는다");
    }

    /// 읽는 클라이언트 — 상한보다 많은 줄을 보내도 큐가 빠지면 전부 도착하고, 송신단을 닫으면 끝까지 쓰고 끝난다
    #[tokio::test]
    async fn conn_writer_delivers_when_read() {
        use tokio::io::AsyncReadExt;
        let (w, mut peer) = tokio::io::duplex(4096);
        let (tx, rx) = super::unbounded_channel::<String>();
        let (btx, brx) = super::unbounded_channel::<Vec<u8>>();
        tokio::spawn(super::conn_writer(w, rx, brx, 100));
        let reader = tokio::spawn(async move {
            let mut out = Vec::new();
            peer.read_to_end(&mut out).await.unwrap();
            out
        });
        for i in 0..1000 {
            tx.send(i.to_string()).unwrap();
            tokio::task::yield_now().await;
        }
        btx.send(b"bin".to_vec()).unwrap();
        drop(tx);
        drop(btx);
        let out = tokio::time::timeout(std::time::Duration::from_secs(5), reader).await.unwrap().unwrap();
        let text = String::from_utf8(out).unwrap();
        assert_eq!(text.lines().filter(|l| l.parse::<u32>().is_ok()).count(), 1000);
        assert!(text.contains("bin"));
    }
}
