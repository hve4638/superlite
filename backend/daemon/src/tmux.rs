//! 내장 tmux 통합 — 터미널의 "꺼지지 않는 실행 요소"를 tmux 서버에 위임한다 (ticket
//! term-list-reconnect 2026-09-07 결정, ws decision/process-topology.md 같은 날짜 개정). 데몬은 PTY
//! 안에서 tmux 클라이언트(attach-session)를 띄울 뿐이고, 셸 생존·스크롤백·다중 attach·detach 는
//! 전부 tmux 서버 몫이다. 세션 원장도 tmux 다 — 별도 DB 없이 세션 환경변수
//! SUPERLITE_TMUX_WORKSPACE_PATH 가 워크스페이스를 가리키고 기본 키는 #{session_id}.
//! 서버는 -L <TMUX_SERVER> 전용 소켓 (stable superlite, 채널 superlite-<channel>, 맨 cargo build 는
//! superlite-dev-<저장소 폴더명> — 데모·테스트 세션을 사용자 서버와 가른다. SUPERLITE_TMUX_SOCK 이면 -S 그 경로 — check 하니스 격리).
//! unix 전용 — Windows 는 plain(PTY 직접, 앱 종료와 함께 죽는다. 사용자 결정 2026-09-07).

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::{json, Value};

use crate::err;

/// 세션 환경변수 — 이 세션이 어느 워크스페이스 것인가 (역방향 조회 키)
pub(crate) const ENV_ROOT: &str = "SUPERLITE_TMUX_WORKSPACE_PATH";
/// 덱 id (와이어 v29, ticket card-hierarchy — 사용자 결정 2026-09-22: 덱은 일급 객체, 모든 세션은 카드). 카드가 속한 덱의
/// 불투명한 열쇠 — 값은 그 덱을 처음 연 세션의 id 지만 그 세션이 죽어도 남은 카드는 같은 덱이다. 새 터미널은 이 변수가
/// 없고(덱 id = 자기 id), `superlite card new` 가 만든 카드는 요청자의 덱 id 를 물려받는다. 마지막 카드가 죽으면 덱도 없다
pub(crate) const ENV_DECK_ID: &str = "SUPERLITE_TMUX_DECK_ID";
/// 옛 카드 세션(와이어 v25~v28)의 호스트 세션 id — 읽기 호환용. ENV_DECK_ID 가 없으면 이 값을 덱 id 로 본다 (쓰지 않는다)
pub(crate) const ENV_HOST: &str = "SUPERLITE_TMUX_HOST";
/// 카드 그룹 이름 (와이어 v28, ticket card-hierarchy) — `superlite group` 이 붙이는 세션 환경변수. 뜻이 있는 범위는
/// 한 덱(덱 id 가 같은 카드 묶음)뿐이라 같은 이름이 다른 덱에 있으면 다른 그룹이다 (사용자 결정 2026-09-22). 세션과 함께
/// 살고 죽는 표시 정보 — 카드 목록·사이드바가 같은 이름끼리 모아 보인다. 없으면 그룹 없음
pub(crate) const ENV_GROUP: &str = "SUPERLITE_TMUX_GROUP";
/// 옛 빌드가 쓰던 카드의 터미널 git 인증 모드 (와이어 v32, ticket git-auth-link-toggle) — 값은 deny|ask. 원본은 상태 보관소로
/// 옮겼다 (store::git_auth, ticket superlite-agent-skills — 카드 안 프로세스가 `tmux set-environment` 로 풀 수 있었다). 남은
/// 값은 처음 읽을 때 보관소로 옮기고 지운다
pub(crate) const ENV_GIT_AUTH: &str = "SUPERLITE_GIT_AUTH";
/// 덱 이름 (와이어 v28·v29, ticket card-hierarchy) — 덱 구성원 전부에 같은 값으로 붙는 환경변수 (덱은 tmux 에 객체가 없어
/// 이름을 둘 곳이 세션뿐이고, 어느 카드가 먼저 죽어도 남은 카드가 이름을 들고 있어야 한다). 사용자가 붙인 덱 표시 이름이고
/// 자동 이름은 없다 (ticket deck-unify-all-tabs) — 이름이 없으면 첫 카드 이름이 보인다. 보관소가 있으면 원본은 보관소다
pub(crate) const ENV_DECK: &str = "SUPERLITE_TMUX_DECK";
/// 플러그인 앱 세션 표식 (와이어 v30, ticket plugin-apps) — 값은 `<플러그인 id>/<앱 id>`. 이 변수가 있는 세션은 앱 백엔드가
/// 도는 세션이라 터미널 목록(list)에서 빠지고 앱 목록(list_apps)에만 보인다. 세션 이름은 사용자가 바꿀 수 있으므로 표식은
/// 이름이 아니라 이 변수다 (sessions-view others 절·plugin-url-app 이 같은 표식으로 거른다)
pub(crate) const ENV_APP: &str = "SUPERLITE_TMUX_APP";
/// 앱의 url (와이어 v30) — 매니페스트 apps[].url 이 있는 `url` 앱만. 목록 항목의 url 로 되돌아간다 (plugin-url-app 몫)
pub(crate) const ENV_APP_URL: &str = "SUPERLITE_APP_URL";
/// 서비스 선언 (와이어 v33, ticket background-service — ENV_APP 표식 세션에 붙는다). 없으면 v30 앱 (workspace·persistent·stdio).
/// unit: machine|workspace|card, owner: card 단위의 카드 id, lifetime: persistent|transient|owned, channel: stdio|uds|tcp,
/// address: 해석된 소켓 주소(서비스 자신도 이 변수로 받는다), host: 헬퍼 제어 소켓, kind: app|service
pub(crate) const ENV_SVC_UNIT: &str = "SUPERLITE_SERVICE_UNIT";
pub(crate) const ENV_SVC_OWNER: &str = "SUPERLITE_SERVICE_OWNER";
pub(crate) const ENV_SVC_LIFETIME: &str = "SUPERLITE_SERVICE_LIFETIME";
pub(crate) const ENV_SVC_CHANNEL: &str = "SUPERLITE_SERVICE_CHANNEL";
pub(crate) const ENV_SVC_ADDRESS: &str = "SUPERLITE_SERVICE_ADDRESS";
pub(crate) const ENV_SVC_HOST: &str = "SUPERLITE_SERVICE_HOST";
pub(crate) const ENV_SVC_KIND: &str = "SUPERLITE_SERVICE_KIND";
/// 서비스 웹 소켓 주소 (와이어 v37, ticket plugin-service-web) — start 의 web 이면 데몬이 정한다. uds 경로 또는 host:port. 서비스
/// 자신도 이 변수로 받아 그 주소에 HTTP 를 연다 (relay /svc 입구가 serviceConnect{web} 로 붙는다)
pub(crate) const ENV_SVC_WEB: &str = "SUPERLITE_SERVICE_WEB";
const BASE_CONF: &str = superlite_common::TMUX_BASE_CONF;

/// 이 데몬의 터미널 방식 — 데몬당 한 번 판정 (tmux -V)
pub(crate) enum Mode {
    Tmux { bin: PathBuf },
    /// unix 인데 tmux 를 못 찾았다/못 돌렸다 — 경고와 함께 종전 PTY 직접 실행으로 대체
    Plain { error: Option<String> },
    /// Windows — 터미널 보존 없음, 경고도 없음
    Unsupported,
}

static MODE: OnceLock<Mode> = OnceLock::new();

pub(crate) fn mode() -> &'static Mode {
    MODE.get_or_init(probe)
}

/// Minimal 데몬 (와이어 v54) — 이 PC 의 tmux 를 보지 않는다. 터미널은 원격 셸에 붙은 ssh 라 보존할 것이 없다. mode() 보다 먼저 부른다
pub(crate) fn force_plain() {
    let _ = MODE.set(Mode::Plain { error: None });
}

/// attach 응답의 terminal 필드 — 프론트가 사이드바 아이콘·경고 배지를 정한다
pub(crate) fn mode_json() -> Value {
    match mode() {
        Mode::Tmux { .. } => json!({"mode": "tmux"}),
        Mode::Plain { error } => json!({"mode": "plain", "error": error}),
        Mode::Unsupported => json!({"mode": "unsupported"}),
    }
}

fn probe() -> Mode {
    if cfg!(windows) {
        return Mode::Unsupported;
    }
    // 개발·검증용 강제 plain — raw PTY 의미(배압·detach 버퍼)를 재는 check 스크립트가 쓴다
    if std::env::var("SUPERLITE_TMUX").is_ok_and(|v| v == "0") {
        return Mode::Plain { error: None };
    }
    let mut tried = Vec::new();
    for c in candidates() {
        match std::process::Command::new(&c).arg("-V").output() {
            Ok(o) if o.status.success() => return Mode::Tmux { bin: c },
            Ok(o) => tried.push(format!("{}: {}", c.display(), String::from_utf8_lossy(&o.stderr).trim())),
            Err(e) => tried.push(format!("{}: {e}", c.display())),
        }
    }
    Mode::Plain { error: Some(format!("tmux 를 찾지 못했다 ({})", tried.join("; "))) }
}

/// tmux 바이너리 후보 — 우회 env → 데몬 옆 `tmux`(원격 헬퍼 폴더에 같이 올린 것) → 데몬 옆
/// `tmux-<os>-<arch>`(앱 설치본 daemon/ 배치) → PATH
fn candidates() -> Vec<PathBuf> {
    let mut v = Vec::new();
    if let Ok(p) = std::env::var("SUPERLITE_TMUX_BIN") {
        v.push(PathBuf::from(p));
    }
    if let Some(dir) = std::env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf)) {
        v.push(dir.join("tmux"));
        v.push(dir.join(format!("tmux-{}-{}", std::env::consts::OS, std::env::consts::ARCH)));
    }
    v.push(PathBuf::from("tmux"));
    v.into_iter().filter(|p| !p.is_absolute() || p.is_file()).collect()
}

/// 데몬 전역 소켓 경로 — SUPERLITE_TMUX_SOCK 이면 그 경로(-S), 없으면 None(-L <SLUG>). 데몬당 한 번 읽는다.
/// 테스트는 env 를 바꾸지 않고 `_on` 변형에 소켓을 직접 넘긴다 (ticket daemon-tmux-test-env-race —
/// 테스트가 set_var/remove_var 로 켰다 끄면 같은 바이너리의 병렬 테스트가 그 사이 값을 본다)
fn socket() -> Option<&'static Path> {
    static SOCK: OnceLock<Option<PathBuf>> = OnceLock::new();
    SOCK.get_or_init(|| std::env::var_os("SUPERLITE_TMUX_SOCK").map(PathBuf::from)).as_deref()
}

fn socket_args() -> Vec<OsString> {
    socket_args_on(socket())
}

fn socket_args_on(sock: Option<&Path>) -> Vec<OsString> {
    match sock {
        Some(p) => vec!["-S".into(), p.into()],
        None => vec!["-L".into(), superlite_common::TMUX_SERVER.into()],
    }
}

fn conf_dir() -> PathBuf {
    superlite_common::cache_dir().unwrap_or_else(std::env::temp_dir).join("tmux")
}

fn user_conf_path() -> PathBuf {
    conf_dir().join("user.conf")
}

/// pane 안 TERM — 그 머신 terminfo 에 tmux-256color 가 있으면 그것 (이탤릭 sitm·커서 모양 Ss/Se·스타일 밑줄 Smulx 가
/// 있어 pane 안 프로그램이 쓴다), 없으면 어디나 있는 screen-256color (그 기능들이 terminfo 에 없어 프로그램이 안 쓴다).
/// 데몬당 한 번 판정 (ticket terminal-font-color)
fn default_terminal() -> &'static str {
    static TERM: OnceLock<&'static str> = OnceLock::new();
    TERM.get_or_init(|| {
        let ok = std::process::Command::new("infocmp")
            .arg("tmux-256color")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        if ok { "tmux-256color" } else { "screen-256color" }
    })
}

/// base.conf 를 캐시 폴더에 (재)기록하고 경로를 돌려준다 — 내용이 같으면 쓰지 않는다.
/// 내용은 사용자 프로필(user.conf)이 비어 있지 않으면 그것 통째, 없으면 내장 기본값 — 프로필은 내장 기본값을
/// 복사해 파생한 완전한 설정이라 겹쳐 source 하지 않는다 (사용자 결정 2026-09-10, config-editors). 그 뒤에
/// default-terminal 판정값을 붙이되 설정이 스스로 default-terminal 을 정하면 붙이지 않는다 (사용자 값 존중)
fn base_conf_path() -> Result<PathBuf, String> {
    let dir = conf_dir();
    std::fs::create_dir_all(&dir).map_err(err)?;
    let path = dir.join("base.conf");
    let user = std::fs::read_to_string(user_conf_path()).unwrap_or_default();
    let mut content = if user.trim().is_empty() { BASE_CONF.to_string() } else { user };
    let sets_term = content.lines().any(|l| l.trim_start().starts_with("set") && l.contains("default-terminal"));
    if !sets_term {
        content.push_str(&format!("\nset -g default-terminal \"{}\"\n", default_terminal()));
    }
    if std::fs::read_to_string(&path).ok().as_deref() != Some(content.as_str()) {
        std::fs::write(&path, content).map_err(err)?;
    }
    Ok(path)
}

/// 공통 앞부분 `tmux -L <TMUX_SERVER> -f base.conf` — TMUX·TMUX_PANE 은 지운다 (데몬이 tmux 안에서
/// 떴더라도 클라이언트가 중첩 경고를 내지 않게)
pub(crate) fn base_args() -> Result<Vec<OsString>, String> {
    base_args_on(socket())
}

fn base_args_on(sock: Option<&Path>) -> Result<Vec<OsString>, String> {
    let mut a = socket_args_on(sock);
    a.push("-f".into());
    a.push(base_conf_path()?.into());
    Ok(a)
}

/// 데몬 환경에 UTF-8 로케일이 없을 때 tmux 클라이언트·셸에 줄 LANG (ticket tmux-server-cwd-utf8). ssh 로
/// 뜬 원격 데몬은 LANG 이 없다 (Windows OpenSSH 는 로케일을 보내지 않고 비대화 셸은 .bashrc 를 안 탄다) —
/// 그러면 셸 안 bash·ls·git 이 한글을 8진 이스케이프로 찍고 readline 이 바이트 단위로 움직인다. 그 머신에
/// ko_KR.UTF-8 이 설치돼 있으면 그것(개발 환경과 동일), 없으면 glibc 내장 C.UTF-8. LC_ALL 이 있거나 LANG 이
/// 이미 UTF-8 이면 None (사용자 설정 존중). 데몬당 한 번 판정 — 목록 갱신(3초 주기)마다 locale -a 를 띄우지
/// 않는다. ponytail: 한글 중심 — 언어별 후보는 후순위 ticket
pub(crate) fn locale_fallback() -> Option<&'static str> {
    static LANG: OnceLock<Option<&'static str>> = OnceLock::new();
    *LANG.get_or_init(|| locale_fallback_for(std::env::var_os("LC_ALL").is_some(), std::env::var("LANG").ok().as_deref()))
}

fn locale_fallback_for(has_lc_all: bool, lang: Option<&str>) -> Option<&'static str> {
    if has_lc_all || lang.is_some_and(|v| v.to_ascii_lowercase().contains("utf")) {
        return None;
    }
    let installed = std::process::Command::new("locale")
        .arg("-a")
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();
    let ko = installed.lines().any(|l| l.replace('-', "").eq_ignore_ascii_case("ko_KR.utf8"));
    Some(if ko { "ko_KR.UTF-8" } else { "C.UTF-8" })
}

// WHY: 관리 명령(ls·show-environment·list-panes·display-message)도 UTF-8 로케일로 띄운다 — C 로케일의
//      tmux 클라이언트는 출력의 비출력 문자(-F 의 탭 구분자)와 비ASCII(한글 세션 이름)를 전부 `_` 로
//      바꿔 찍는다. LANG 없는 원격 데몬에서 list 가 필드 분리에 실패해 사이드바 목록이 늘 비었다
//      (ticket term-persist-status, 2026-09-09 실측: tmux 3.7b)
fn command(bin: &Path) -> Result<std::process::Command, String> {
    command_on(bin, socket())
}

fn command_on(bin: &Path, sock: Option<&Path>) -> Result<std::process::Command, String> {
    let mut c = std::process::Command::new(bin);
    c.env_remove("TMUX").env_remove("TMUX_PANE").args(base_args_on(sock)?);
    // tmux 서버는 처음 부른 클라이언트의 환경을 전역 환경으로 기억해 모든 새 pane 에 준다 — 하네스 표식은 여기서 끊는다
    for k in crate::HARNESS_MARKERS {
        c.env_remove(k);
    }
    if let Some(lang) = locale_fallback() {
        c.env("LANG", lang);
    }
    Ok(c)
}

/// 데몬이 동시에 띄우는 비동기 tmux 클라이언트 상한. tmux 서버는 프로세스 하나라 서버가 느려지면 클라이언트가 답을 기다리며
/// 쌓이고, 쌓일수록 새 요청도 늦어진다 (ticket daemon-tmux-query-storm — 2026-11-02 약 42,800개·39.6GB). 넘치는 호출은
/// 프로세스 없이 여기서 기다린다
static TMUX_PROCS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(8);

/// TMUX_PROCS 허가를 쥐고 실행하는 tmux 명령 — 허가는 프로세스 하나가 끝날 때까지만 쥐므로 서로 기다리는 일이 없다
struct AsyncCommand(tokio::process::Command);

impl AsyncCommand {
    fn arg<S: AsRef<std::ffi::OsStr>>(&mut self, a: S) -> &mut Self {
        self.0.arg(a);
        self
    }
    fn args<I: IntoIterator<Item = S>, S: AsRef<std::ffi::OsStr>>(&mut self, a: I) -> &mut Self {
        self.0.args(a);
        self
    }
    async fn output(&mut self) -> std::io::Result<std::process::Output> {
        let _permit = TMUX_PROCS.acquire().await.expect("닫지 않는 세마포어");
        self.0.output().await
    }
}

fn async_command(bin: &Path) -> Result<AsyncCommand, String> {
    async_command_on(bin, socket())
}

fn async_command_on(bin: &Path, sock: Option<&Path>) -> Result<AsyncCommand, String> {
    let mut c = tokio::process::Command::new(bin);
    c.env_remove("TMUX").env_remove("TMUX_PANE").args(base_args_on(sock)?);
    for k in crate::HARNESS_MARKERS {
        c.env_remove(k);
    }
    if let Some(lang) = locale_fallback() {
        c.env("LANG", lang);
    }
    Ok(AsyncCommand(c))
}

fn out_text(o: std::process::Output) -> Result<String, String> {
    if o.status.success() {
        Ok(String::from_utf8_lossy(&o.stdout).trim_end().to_string())
    } else {
        Err(String::from_utf8_lossy(&o.stderr).trim().to_string())
    }
}

/// 세션 이름 — 워크스페이스 폴더명 + 번호. tmux 이름 규칙('.'·':' 금지)에 맞춰 치환
/// 새 세션 이름 — `terminal <n>` (사용자 결정 2026-09-14). 종전엔 워크스페이스 폴더명이었지만 탭·목록에 긴 이름이
/// 그대로 떠서 읽기 어려웠다. 서버는 워크스페이스 공용이라 번호는 서버 전체에서 고유하다 (소속은 ENV_ROOT 가 안다)
fn session_name(n: u32) -> String {
    format!("terminal {n}")
}

/// 새 tmux 세션 (detached) — 반환 (session_id, name). 이름 충돌은 번호를 올려 재시도.
/// env 는 세션 환경변수(-e)로 — 셸 심 좌표(SUPERLITE_SOCK·SESSION)와 워크스페이스 역방향 키.
/// cwd 는 첫 pane 의 작업 폴더 — 보통 root 와 같고, 카드 생성(`superlite card new --cwd`, 와이어 v25)만 다른
/// 폴더(워크트리)를 준다
pub(crate) fn new_session(bin: &Path, cwd: &Path, env: &[(&str, String)]) -> Result<(String, String), String> {
    let mut last = String::new();
    for n in 1..=99u32 {
        let name = session_name(n);
        match try_new_session(bin, cwd, env, None, &name) {
            Ok(id) => return Ok((id, name)),
            Err(e) if e.contains("duplicate session") => last = e,
            Err(e) => return Err(e),
        }
    }
    Err(format!("세션 이름 소진: {last}"))
}

/// 앱·서비스 세션 이름 — `<prefix> <app> <key 해시>`. app 의 tmux 금지 문자(`.`·`:`)는 `-` 로 바꾼다. 같은 key 는 항상 같은
/// 이름이라 데몬이 여럿이어도 tmux 가 중복 기동을 거절한다 (START_LOCKS 는 데몬 안에서만 유효하다)
pub(crate) fn app_session_name(prefix: &str, app: &str, key: &str) -> String {
    let safe: String = app.chars().map(|c| if matches!(c, '.' | ':') { '-' } else { c }).collect();
    format!("{prefix} {safe} {:08x}", superlite_common::fnv64(key.as_bytes()) as u32)
}

/// 이 이름으로 세션 하나를 만든다 — 세션 id 를 돌려준다. 겹치면 tmux 의 "duplicate session" 오류를 그대로 돌려주고, 재시도는
/// 부른 쪽이 정한다. program 이 있으면 셸 대신 그 명령을 첫 pane 에서 돈다 (앱 헬퍼 `superlite-daemon --app-host`, 와이어 v30).
/// 명령이 끝나면 pane·세션이 함께 끝난다
pub(crate) fn try_new_session(
    bin: &Path,
    cwd: &Path,
    env: &[(&str, String)],
    program: Option<&[OsString]>,
    name: &str,
) -> Result<String, String> {
    let mut c = command(bin)?;
    // 서버가 아직 없으면 이 명령이 서버를 띄우고, 서버는 이 프로세스의 cwd 를 물려받아 데몬보다 오래
    // 산다. 워크트리에서 뜬 서버는 그 폴더가 삭제되면 이후 모든 new-session 의 -c 를 무시하고 옛 cwd 에
    // 서 pane 을 띄운다 (tmux 3.7b 실측, ticket tmux-server-cwd-utf8) — 사라지지 않는 / 로 고정
    c.current_dir("/");
    c.args(["new-session", "-d", "-s", name, "-c"]).arg(cwd).args(["-P", "-F", "#{session_id}"]);
    for (k, v) in env {
        c.arg("-e").arg(format!("{k}={v}"));
        // PATH 만은 -e 로 안 들어간다 — tmux 는 새 pane 의 PATH 를 세션 환경이 아니라 new-session 을
        // 부른 클라이언트(이 프로세스)의 환경에서 가져온다 (3.7b 실측: -e FOO 는 보이고 -e PATH 는
        // 무시). 클라이언트 환경에 같이 실어 셸 심 폴더가 PATH 앞에 남게 한다
        if *k == "PATH" {
            c.env("PATH", v);
        }
    }
    if let Some(prog) = program {
        c.args(prog);
    }
    let id = out_text(c.output().map_err(err)?)?;
    // 새 세션의 id 는 캐시에서 잊는다 — 서버가 마지막 세션과 함께 내려갔다 다시 뜨면 id 가 $0 부터 다시 매겨져
    // 같은 초 안에 만든 세션이 (id, 생성 시각) 키로 옛 세션의 환경을 물려받는다 (서비스 stop 직후 start 실측)
    env_cache_forget(bin, &id);
    Ok(id)
}

/// pane 의 tty 로 그 pane 이 속한 세션 id (askpass 요청자 좌표 해석 — 요청자는 tmux 안의 셸 자식이라
/// 자기 tty 만 안다). 없거나 서버 부재면 None
pub(crate) fn session_of_pane(bin: &Path, tty: &str) -> Option<String> {
    // spawn_blocking 에서만 불린다 — 서버가 느려도 프로세스가 쌓이지 않게 하나씩 (TMUX_PROCS 의 동기판)
    static ONE: Mutex<()> = Mutex::new(());
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    // 죽은 pane(remain-on-exit)은 뺀다 — 옛 tty 를 그대로 들고 있어, 그 pts 번호가 새 터미널에 다시 쓰이면 거기서 온 요청이 이
    // 세션의 것으로 잡힌다 (ticket front-request-gate 리뷰)
    let out = command(bin).ok()?.args(["list-panes", "-a", "-F", "#{pane_dead}\t#{pane_tty}\t#{session_id}"]).output().ok()?;
    out_text(out).ok()?.lines().find_map(|l| {
        let (t, sid) = l.strip_prefix("0\t")?.split_once('\t')?;
        (t == tty).then(|| sid.to_string())
    })
}

/// 세션 활성 pane 의 현재 디렉토리 (와이어 v21 termCwd) — `#{pane_current_path}` 는 셸 통합 없이 전경
/// 프로세스의 cwd 를 준다 (조사 terminal-path-links-research 실측 약 1.5ms). 분할 pane 이면 활성 pane
pub(crate) async fn pane_cwd(bin: &Path, id: &str) -> Result<String, String> {
    let o = async_command(bin)?
        .args(["display-message", "-p", "-t", id, "#{pane_current_path}"])
        .output()
        .await
        .map_err(err)?;
    out_text(o).map(|t| t.trim_end().to_string())
}

/// 세션 이름 조회 (attach 시 프론트 탭 제목) — 실패면 id 그대로
pub(crate) fn name_of(bin: &Path, id: &str) -> String {
    command(bin)
        .and_then(|mut c| c.args(["display-message", "-p", "-t", id, "#{session_name}"]).output().map_err(err))
        .and_then(out_text)
        .unwrap_or_else(|_| id.to_string())
}

fn no_server(e: &str) -> bool {
    e.contains("no server running") || e.contains("No such file or directory")
}

/// 살아 있는 세션 목록 — root 를 주면 그 워크스페이스 것만, None 이면 전부 (ENV_ROOT 없는 세션은
/// 우리 것이 아니라 제외). [{id, name, root, attached, activity, created, command}]. 부른 뒤에 시작한 조회의 결과다 —
/// 판단에 쓰는 호출(reconcile 등)은 이것을 쓴다. 화면 갱신용 폴링은 list_polled
pub(crate) async fn list(bin: &Path, root: Option<&Path>) -> Result<Vec<Value>, String> {
    list_logged(bin, root, false).await
}

/// 폴링용 목록 (listTerminals) — SNAPSHOT_REUSE 안의 결과를 다시 쓴다. 프런트·세션이 늘어도 tmux ls 는 늘지 않는다
pub(crate) async fn list_polled(bin: &Path, root: Option<&Path>) -> Result<Vec<Value>, String> {
    list_logged(bin, root, true).await
}

/// 요약 한 줄(받은 줄 수·반환 개수·사유별 개수)을 daemon.log 에 남긴다 — 3초 폴링이라 블록이 직전과
/// 같으면 찍지 않는다 (상태가 바뀔 때만). ticket term-list-diag-logging
async fn list_logged(bin: &Path, root: Option<&Path>, reuse: bool) -> Result<Vec<Value>, String> {
    static LAST: Mutex<String> = Mutex::new(String::new());
    let (items, diag) = list_rows(&*snapshot_on(bin, socket(), reuse).await?, root);
    // 앱 세션(ENV_APP 표식, 와이어 v30)은 터미널이 아니다 — 앱 목록(list_apps)으로만 보인다
    let items: Vec<Value> = items.into_iter().filter(|c| c["app"].is_null()).collect();
    let block = diag_block(&diag, items.is_empty(), diag_verbose());
    let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    if *last != block {
        eprintln!("{block}");
        *last = block;
    }
    Ok(items)
}

/// 살아 있는 앱 세션 목록 (와이어 v30, ticket plugin-apps) — ENV_APP 표식이 있는 세션만. root 를 주면 그 워크스페이스 것.
/// 항목은 list 와 같은 모양에 app(`<플러그인 id>/<앱 id>`)·url 이 든다. 진단 로그는 list 몫이라 여기선 남기지 않는다.
/// reuse 는 폴링(serviceList)만 켠다
pub(crate) async fn list_apps(bin: &Path, root: Option<&Path>, reuse: bool) -> Result<Vec<Value>, String> {
    let (items, _) = list_rows(&*snapshot_on(bin, socket(), reuse).await?, root);
    Ok(items.into_iter().filter(|c| !c["app"].is_null()).collect())
}

/// 상세 진단 우회 `SUPERLITE_DAEMON_DIAG=1` — 켜면 제외 세션 줄을 전부 찍는다. 데몬당 한 번 판정
fn diag_verbose() -> bool {
    static V: OnceLock<bool> = OnceLock::new();
    *V.get_or_init(|| std::env::var("SUPERLITE_DAEMON_DIAG").is_ok_and(|v| v == "1"))
}

/// 0개 반환일 때 요약과 함께 찍을 제외 세션 줄의 상한 — 나머지는 줄 수만 알린다
const DIAG_DETAIL_MAX: usize = 8;

/// list_diag 의 진단 줄(마지막이 요약) 중 실제로 찍을 것만 고른다.
///
/// WHY: 제외 세션마다 한 줄은 tmux 세션이 많은 머신에서 daemon.log 를 GB 로 불린다 — 세션 121개·데몬
///      7개짜리 머신에서 목록이 조금만 바뀌어도 데몬마다 120줄을 다시 쌓아 3.4 GB 가 됐다 (ticket
///      daemon-log-growth 2026-09-15). 그래서 기본은 요약 한 줄뿐이고, 상세는 (a) 후보가 있었는데 0개
///      반환이라 원인(로케일·ENV_ROOT·root 불일치)을 갈라야 하는 경우 상한까지, (b) SUPERLITE_DAEMON_DIAG=1
///      일 때 전부 찍는다. 요약에 사유별 개수가 들어 있어 평시 진단은 그것으로 충분하다
fn diag_block(diag: &[String], empty: bool, verbose: bool) -> String {
    let (detail, summary) = diag.split_at(diag.len().saturating_sub(1));
    let mut out: Vec<String> = Vec::new();
    if verbose {
        out.extend_from_slice(detail);
    } else if empty && !detail.is_empty() {
        out.extend(detail.iter().take(DIAG_DETAIL_MAX).cloned());
        if let Some(n) = detail.len().checked_sub(DIAG_DETAIL_MAX).filter(|n| *n > 0) {
            out.push(format!("superlite-daemon: 제외 {n}줄 더 (SUPERLITE_DAEMON_DIAG=1 로 전부)"));
        }
    }
    out.extend_from_slice(summary);
    out.join("\n")
}

/// 서버 전체 조회 결과 하나 — 워크스페이스 거르기는 부른 쪽이 한다 (list_rows)
struct Snapshot {
    /// tmux ls 출력. None 이면 서버 없음
    ls: Option<String>,
    /// 세션 id → show-environment 텍스트 (없거나 사라진 세션은 Err)
    envs: std::collections::HashMap<String, Result<String, String>>,
}

struct LastRun {
    run: u64,
    /// 이 조회를 시작할 때의 Server.writes
    writes: u64,
    at: std::time::Instant,
    result: Result<Arc<Snapshot>, String>,
}

/// tmux 서버 하나의 조회 상태 — 서버 키(tmux 경로·소켓)별로 하나씩이라 테스트의 격리 소켓끼리 섞이지 않는다
#[derive(Default)]
struct Server {
    /// 마지막 조회 결과. 이 잠금을 쥔 쪽만 조회를 실행하므로 서버 전체 조회는 한 번에 하나다
    last: tokio::sync::Mutex<Option<LastRun>>,
    /// 지금까지 시작한 조회 수
    started: AtomicU64,
    /// 데몬이 세션을 바꾼 횟수 — 조회 시작 뒤에 늘었으면 그 결과를 재사용하지 않는다
    writes: AtomicU64,
    envs: Mutex<EnvCache>,
}

fn server_of(bin: &Path, sock: Option<&Path>) -> Arc<Server> {
    type Key = (PathBuf, Vec<OsString>);
    static SERVERS: OnceLock<Mutex<std::collections::HashMap<Key, Arc<Server>>>> = OnceLock::new();
    let mut m = SERVERS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    m.entry((bin.to_path_buf(), socket_args_on(sock))).or_default().clone()
}

/// 폴링 조회가 앞 결과를 다시 쓰는 시간. 그만큼 활동 시각·현재 폴더와 데몬 밖의 변화(세션 자연 종료, 다른 데몬의 조작)가 늦게 보인다
const SNAPSHOT_REUSE: std::time::Duration = std::time::Duration::from_secs(1);

/// 서버 전체 조회 — 서버당 한 번에 하나만 실행하고, 실행 중에 들어온 요청은 다음 한 번의 결과를 함께 받는다. 진행 중인
/// 결과를 그대로 나누지 않는 이유: 세션을 닫자마자 다시 물으면 닫기 전 목록을 받는다. 종전엔 요청마다 프로세스를 띄워 서버가
/// 느려지면 tmux ls 가 수만 개 쌓였다 (ticket daemon-tmux-query-storm). 시간 제한은 두지 않는다 — 실패하면 프런트가 목록을
/// 비우므로, 느린 서버에서는 마지막 목록을 둔 채 기다리는 편이 낫다
async fn snapshot_on(bin: &Path, sock: Option<&Path>, reuse: bool) -> Result<Arc<Snapshot>, String> {
    let sv = server_of(bin, sock);
    let arrived = sv.started.load(SeqCst);
    let mut last = sv.last.lock().await;
    if let Some(l) = last.as_ref() {
        let unchanged = reuse && l.writes == sv.writes.load(SeqCst) && l.at.elapsed() < SNAPSHOT_REUSE;
        if l.run > arrived || unchanged {
            return l.result.clone();
        }
    }
    let run = sv.started.fetch_add(1, SeqCst) + 1;
    let writes = sv.writes.load(SeqCst);
    let result = read_snapshot(bin, sock, &sv).await.map(Arc::new);
    *last = Some(LastRun { run, writes, at: std::time::Instant::now(), result: result.clone() });
    result
}

async fn read_snapshot(bin: &Path, sock: Option<&Path>, sv: &Server) -> Result<Snapshot, String> {
    // cwd(활성 pane 의 현재 폴더, 와이어 v25)는 카드 정리(`superlite card close --cwd` — 사라진 워크트리에 앉은 카드)가 대조한다
    const FMT: &str = "#{session_id}\t#{session_name}\t#{session_attached}\t#{session_activity}\t#{session_created}\t#{pane_current_command}\t#{pane_current_path}";
    let o = async_command_on(bin, sock)?.args(["ls", "-F", FMT]).output().await.map_err(err)?;
    let text = match out_text(o) {
        Ok(t) => t,
        Err(e) if no_server(&e) => return Ok(Snapshot { ls: None, envs: Default::default() }),
        Err(e) => {
            // daemon.log 에 남긴다 — 프론트는 실패를 빈 목록으로 오인하기 쉽다 (ticket term-layout-restore-flaky)
            eprintln!("superlite-daemon: tmux ls 실패: {e}");
            return Err(e);
        }
    };
    // 변수 하나가 아니라 전체를 읽는다 — ENV_ROOT·덱 id·ENV_GROUP·ENV_DECK·등록을 한 번에. 캐시에 없는 세션만, 묶어서 (envs_cached)
    let keys: Vec<(&str, &str)> = text
        .lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split('\t').collect();
            (f.len() >= 6).then(|| (f[0], f[4]))
        })
        .collect();
    let envs = envs_cached_on(bin, sock, sv, &keys).await?;
    for (id, e) in &envs {
        // "unknown variable" = 우리 것이 아닌 세션(정상 제외). 그 외(ls 뒤 사라짐 등)는 목록 누락의 단서라 기록
        if let Err(e) = e {
            if !e.contains("unknown variable") {
                eprintln!("superlite-daemon: tmux show-environment {id} 실패: {e}");
            }
        }
    }
    Ok(Snapshot { ls: Some(text), envs })
}

/// list 본체 — 진단 줄을 stderr 대신 돌려준다 (테스트가 사유를 검사한다). 마지막 줄이 요약
#[cfg(test)]
async fn list_diag_on(bin: &Path, sock: Option<&Path>, root: Option<&Path>) -> Result<(Vec<Value>, Vec<String>), String> {
    Ok(list_rows(&*snapshot_on(bin, sock, false).await?, root))
}

/// 조회 결과에서 root 의 세션 목록과 진단 줄을 만든다 — 프로세스를 띄우지 않는다
fn list_rows(snap: &Snapshot, root: Option<&Path>) -> (Vec<Value>, Vec<String>) {
    let Some(text) = snap.ls.as_deref() else {
        return (Vec::new(), vec!["superlite-daemon: tmux ls: 서버 없음 → 0개".into()]);
    };
    let want = root.map(|r| r.to_string_lossy().into_owned());
    let mut out = Vec::new();
    let mut diag = Vec::new();
    let (mut lines, mut broken, mut no_root, mut other_root) = (0usize, 0usize, 0usize, 0usize);
    let mut rows: Vec<Vec<&str>> = Vec::new();
    for line in text.lines() {
        lines += 1;
        let f: Vec<&str> = line.split('\t').collect();
        if f.len() < 6 {
            // C 로케일 tmux 는 탭을 _ 로 찍어 필드가 하나로 뭉친다 — 원문 앞부분을 남겨 로케일 문제를 가려낸다
            broken += 1;
            let head: String = line.chars().take(80).collect();
            diag.push(format!("superlite-daemon: tmux ls 줄 건너뜀 (필드 {}개 < 6): {head:?}", f.len()));
            continue;
        }
        rows.push(f);
    }
    for f in rows {
        let (r, deck, group, deck_name, app, url, git_auth, service) = match snap.envs.get(f[0]) {
            Some(Ok(s)) => (
                env_value(s, ENV_ROOT),
                deck_of(s, f[0]),
                env_value(s, ENV_GROUP),
                env_value(s, ENV_DECK),
                env_value(s, ENV_APP),
                env_value(s, ENV_APP_URL),
                env_value(s, ENV_GIT_AUTH),
                service_of(s),
            ),
            _ => (None, f[0].to_string(), None, None, None, None, None, Value::Null),
        };
        let Some(r) = r else {
            no_root += 1;
            diag.push(format!("superlite-daemon: tmux 세션 {} ({}) 제외: {ENV_ROOT} 없음", f[0], f[1]));
            continue;
        };
        if let Some(w) = want.as_deref().filter(|w| *w != r) {
            other_root += 1;
            diag.push(format!("superlite-daemon: tmux 세션 {} ({}) 제외: root 불일치 want={w:?} got={r:?}", f[0], f[1]));
            continue;
        }
        out.push(json!({
            "id": f[0], "name": f[1], "root": r,
            "attached": f[2].parse::<u64>().unwrap_or(0),
            "activity": f[3].parse::<u64>().unwrap_or(0) * 1000,
            "created": f[4].parse::<u64>().unwrap_or(0) * 1000,
            "command": f[5],
            "cwd": f.get(6).copied().unwrap_or(""),
            "deck": deck,
            "deckName": deck_name,
            "group": group,
            "app": app,
            "url": url,
            "gitAuth": git_auth,
            "service": service,
        }));
    }
    diag.push(format!(
        "superlite-daemon: tmux ls: {lines}줄 → {}개 반환 (필드 깨짐 {broken}, {ENV_ROOT} 없음 {no_root}, root 불일치 {other_root}; want={want:?})",
        out.len()
    ));
    (out, diag)
}

/// show-environment 전체 출력에서 변수 하나의 값 — 없거나 해제 표기(`-NAME`)면 None
fn env_value(env: &str, key: &str) -> Option<String> {
    env.lines().find_map(|l| l.strip_prefix(key)?.strip_prefix('=').map(str::to_string))
}

/// 서비스 선언 (와이어 v33) {unit, owner, lifetime, channel, address, host, kind, web(v37)} — ENV_APP 표식 세션만, 아니면 null.
/// 값이 없는 칸은 null (v30 앱 세션은 전부 null — service 모듈이 기본값으로 읽는다)
fn service_of(env: &str) -> Value {
    if env_value(env, ENV_APP).is_none() {
        return Value::Null;
    }
    json!({
        "unit": env_value(env, ENV_SVC_UNIT), "owner": env_value(env, ENV_SVC_OWNER),
        "lifetime": env_value(env, ENV_SVC_LIFETIME), "channel": env_value(env, ENV_SVC_CHANNEL),
        "address": env_value(env, ENV_SVC_ADDRESS), "host": env_value(env, ENV_SVC_HOST), "kind": env_value(env, ENV_SVC_KIND),
        "web": env_value(env, ENV_SVC_WEB),
    })
}

/// 세션의 덱 id (와이어 v29) — ENV_DECK_ID, 없으면 옛 카드의 ENV_HOST(호환), 그것도 없으면 자기 id (혼자인 덱)
fn deck_of(env: &str, id: &str) -> String {
    env_value(env, ENV_DECK_ID).or_else(|| env_value(env, ENV_HOST)).unwrap_or_else(|| id.to_string())
}

/// 특정 클라이언트(그 pty tty)를 clean detach 하는 인자 — tmux 세션·pane 은 산다. 탭 닫기
/// 정리(term::kill_term)가 tmux::bin() 과 함께 쓴다. SIGHUP·master 급종료는 그 pane 까지 죽인다
pub(crate) fn detach_args(tty: &str) -> Vec<OsString> {
    let mut a = socket_args();
    a.push("detach-client".into());
    a.push("-t".into());
    a.push(tty.into());
    a
}

/// tmux 바이너리 경로 (Tmux 모드일 때만) — kill_term 의 detach 명령용
pub(crate) fn bin() -> Option<&'static Path> {
    match mode() {
        Mode::Tmux { bin } => Some(bin.as_path()),
        _ => None,
    }
}

/// tty 의 클라이언트가 tmux 클라이언트 목록에서 사라질 때까지 (또는 timeout) 블로킹.
/// detach-client 뒤 이 시점까지 기다린 뒤에야 pty(master)를 닫아야 한다 — 클라이언트 프로세스가
/// 종료(child.wait)해도 tmux 서버가 detach 처리를 끝내기 전이면, master 닫힘이 그 pane 까지 죽인다
/// (실측 2026-09-07). 동기 blocking (kill_term 의 전용 스레드에서 부른다)
pub(crate) fn wait_client_gone(bin: &Path, tty: &str, timeout: std::time::Duration) {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        let out = std::process::Command::new(bin)
            .env_remove("TMUX")
            .env_remove("TMUX_PANE")
            .args(socket_args())
            .args(["list-clients", "-F", "#{client_tty}"])
            .output();
        let present = out
            .map(|o| String::from_utf8_lossy(&o.stdout).lines().any(|l| l == tty))
            .unwrap_or(false);
        if !present || std::time::Instant::now() >= deadline {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(15));
    }
}

pub(crate) async fn kill(bin: &Path, id: &str) -> Result<(), String> {
    let o = async_command(bin)?.args(["kill-session", "-t", id]).output().await.map_err(err)?;
    list_changed(bin);
    out_text(o).map(|_| ())
}

/// 덱의 구성원 세션 id — 서버 전체 목록에서 덱 id 가 같은 것. 목록 조회는 세션 수만큼 프로세스를 띄우지만 덱 단위 조작은
/// 드문 일이라 감수한다
async fn deck_members(bin: &Path, deck: &str) -> Vec<String> {
    list(bin, None)
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|c| c["deck"].as_str() == Some(deck))
        .filter_map(|c| c["id"].as_str().map(str::to_string))
        .collect()
}

/// 덱 통째 종료 (와이어 v29, ticket card-hierarchy, 사용자 결정 2026-09-22) — 덱 id 가 같은 카드 세션을 전부 죽인다 (tmux 에서
/// 세션을 죽이면 window 가 따로 남지 않는 것과 같다). 구성원이 없으면 없는 덱이라 에러
pub(crate) async fn kill_deck(bin: &Path, deck: &str) -> Result<(), String> {
    let members = deck_members(bin, deck).await;
    if members.is_empty() {
        return Err(format!("없는 덱: {deck}"));
    }
    let mut failed = Vec::new();
    for id in members {
        if let Err(e) = kill(bin, &id).await {
            eprintln!("superlite-daemon: 덱 {deck} 의 카드 {id} 종료 실패: {e}");
            failed.push(id);
        }
    }
    if failed.is_empty() { Ok(()) } else { Err(format!("종료 실패: {}", failed.join(", "))) }
}

pub(crate) async fn rename(bin: &Path, id: &str, name: &str) -> Result<(), String> {
    let o = async_command(bin)?.args(["rename-session", "-t", id, name]).output().await.map_err(err)?;
    list_changed(bin);
    out_text(o).map(|_| ())
}

/// 세션 활성 pane 의 화면 텍스트 (와이어 v25, `superlite card read`) — 기본은 보이는 화면, lines 를 주면 스크롤백을
/// 포함한 마지막 lines 줄 (capture-pane -S -N). 에이전트가 읽는 용도라 기본을 화면으로 좁힌다 (사용자 결정 2026-09-13)
pub(crate) async fn capture(bin: &Path, id: &str, lines: Option<u64>) -> Result<String, String> {
    let mut c = async_command(bin)?;
    c.args(["capture-pane", "-p", "-t", id]);
    if let Some(n) = lines {
        c.arg("-S").arg(format!("-{n}"));
    }
    let o = c.output().await.map_err(err)?;
    let text = out_text(o)?;
    // -S -N 은 "화면 위 N 줄부터 화면 끝까지" 라 화면 높이만큼 더 온다 — 끝의 빈 줄을 걷고 마지막 N 줄만
    Ok(match lines {
        Some(n) => {
            let all: Vec<&str> = text.lines().collect();
            all[all.len().saturating_sub(n as usize)..].join("\n")
        }
        None => text,
    })
}

/// 세션 활성 pane 에 텍스트 입력 (와이어 v25, `superlite card send`) — send-keys -l 로 글자 그대로, enter 면 Enter 키를
/// 뒤따라 보낸다. wtree post-create 훅이 claude 를 띄우던 방식과 같다 (new-window <cmd> 는 비대화형 셸이라 alias 를
/// 건너뛴다). `--` 로 텍스트가 -로 시작해도 옵션으로 읽히지 않게 한다
pub(crate) async fn send_keys(bin: &Path, id: &str, text: &str, enter: bool) -> Result<(), String> {
    if !text.is_empty() {
        let o = async_command(bin)?.args(["send-keys", "-t", id, "-l", "--", text]).output().await.map_err(err)?;
        out_text(o)?;
    }
    if enter {
        let o = async_command(bin)?.args(["send-keys", "-t", id, "Enter"]).output().await.map_err(err)?;
        out_text(o)?;
    }
    Ok(())
}

/// 세션 하나의 카드 사실 + 등록 (와이어 v28, ticket card-hierarchy — `superlite whoami`·카드 생성의 그룹 상속).
/// 서버 전체를 훑는 list/agent_list 와 달리 프로세스 둘만 띄운다: display-message 로 이름·cwd 를 한 줄로,
/// show-environment 로 root·host·group·등록을 한 번에. 자기 한 장을 묻는 데 세션 수만큼 프로세스를 띄우던
/// 비용을 없앤다 (2026-09-21 whoami 지연). 없는 세션은 에러
pub(crate) async fn self_info(bin: &Path, id: &str) -> Result<Value, String> {
    let o = async_command(bin)?
        .args(["display-message", "-p", "-t", id, "#{session_name}\t#{pane_current_path}"])
        .output()
        .await
        .map_err(err)?;
    let line = out_text(o)?;
    // 로케일이 깨진 tmux 는 탭을 찍지 못한다 (list 와 같은 사유) — 원문을 담아 가려낼 수 있게
    let (name, cwd) = line.split_once('\t').ok_or_else(|| format!("세션 정보 파싱 실패: {line:?}"))?;
    let env = async_command(bin)?.args(["show-environment", "-t", id]).output().await.map_err(err)?;
    let env = out_text(env).unwrap_or_default();
    Ok(json!({
        "id": id,
        "name": name,
        "root": env_value(&env, ENV_ROOT),
        "cwd": cwd,
        "deck": deck_of(&env, id),
        "deckName": env_value(&env, ENV_DECK),
        "group": env_value(&env, ENV_GROUP),
        "gitAuth": env_value(&env, ENV_GIT_AUTH),
        "registration": agent_item(id, name, &env),
    }))
}

/// 카드 그룹 지정·해제 (와이어 v28, `superlite group`·`ungroup`) — 세션 환경변수 ENV_GROUP 을
/// set-environment 로 쓰거나(-u) 지운다. 값은 셸을 거치지 않아 공백·따옴표도 그대로 들어간다
pub(crate) async fn set_group(bin: &Path, id: &str, group: Option<&str>) -> Result<(), String> {
    let mut c = async_command(bin)?;
    match group {
        Some(g) => c.args(["set-environment", "-t", id, ENV_GROUP, g]),
        None => c.args(["set-environment", "-u", "-t", id, ENV_GROUP]),
    };
    let o = c.output().await.map_err(err)?;
    env_cache_forget(bin, id);
    out_text(o).map(|_| ())
}

/// 옛 빌드가 남긴 ENV_GIT_AUTH 를 지운다 — store::set_git_auth 가 보관소에 옮긴 뒤 부른다
pub(crate) async fn clear_git_auth(bin: &Path, id: &str) -> Result<(), String> {
    let o = async_command(bin)?.args(["set-environment", "-u", "-t", id, ENV_GIT_AUTH]).output().await.map_err(err)?;
    env_cache_forget(bin, id);
    out_text(o).map(|_| ())
}

/// 세션의 덱 id 를 적는다 (와이어 v34, ticket card-ledger-daemon) — 소속의 원본은 상태 보관소이고, 이 변수는 옛 빌드가 읽도록
/// 적어 두는 사본이다 (store::mirror)
pub(crate) async fn set_deck_id(bin: &Path, id: &str, deck: &str) -> Result<(), String> {
    let o = async_command(bin)?.args(["set-environment", "-t", id, ENV_DECK_ID, deck]).output().await.map_err(err)?;
    env_cache_forget(bin, id);
    out_text(o).map(|_| ())
}

/// 세션 하나의 root 와 옛 빌드가 남긴 git 인증 모드 — credential 요청마다 show-environment 한 번 (드문 요청이라 캐시를
/// 거치지 않는다 — 캐시 키의 생성 시각을 모른다). 실패면 (None, None)
pub(crate) async fn root_and_git_auth(bin: &Path, id: &str) -> (Option<String>, Option<String>) {
    let Ok(mut c) = async_command(bin) else { return (None, None) };
    let Ok(o) = c.args(["show-environment", "-t", id]).output().await else { return (None, None) };
    let env = out_text(o).unwrap_or_default();
    (env_value(&env, ENV_ROOT), env_value(&env, ENV_GIT_AUTH))
}

/// 덱 이름 지정·해제 (와이어 v29, ticket card-hierarchy) — 덱 구성원 전부의 ENV_DECK 을 set_group 과 같은 방식으로 쓰거나 지운다
/// (이름은 구성원마다 복제돼 있다 — ENV_DECK 참조). 구성원이 없으면 없는 덱이라 에러
pub(crate) async fn set_deck(bin: &Path, deck: &str, name: Option<&str>) -> Result<(), String> {
    let members = deck_members(bin, deck).await;
    if members.is_empty() {
        return Err(format!("없는 덱: {deck}"));
    }
    for id in members {
        let mut c = async_command(bin)?;
        match name {
            Some(d) => c.args(["set-environment", "-t", &id, ENV_DECK, d]),
            None => c.args(["set-environment", "-u", "-t", &id, ENV_DECK]),
        };
        let o = c.output().await.map_err(err)?;
        env_cache_forget(bin, &id);
        out_text(o)?;
    }
    Ok(())
}

/// 에이전트 등록 정보의 세션 환경변수 (와이어 v23, ticket superlite-agent-registry) — 값은 JSON
/// {name, role, lane, parent}. 세션 원장 = tmux 원칙 그대로: 파일도 데몬 캐시도 없이 세션과 함께 살고
/// 죽으며, 원격이면 원격 tmux 서버에 있다 (사용자 결정 2026-09-13). 단위는 tmux 세션 id
pub(crate) const ENV_AGENT: &str = "SUPERLITE_AGENT";

/// 세션 id 에 등록 정보를 (덮어)쓴다 — set-environment 의 인자는 셸을 거치지 않아 JSON 그대로 들어간다
pub(crate) async fn agent_register(bin: &Path, id: &str, reg: &Value) -> Result<(), String> {
    let o = async_command(bin)?
        .args(["set-environment", "-t", id, ENV_AGENT, &reg.to_string()])
        .output()
        .await
        .map_err(err)?;
    env_cache_forget(bin, id);
    out_text(o).map(|_| ())
}

/// 등록된 에이전트 전부 — 서버의 모든 root (오케스트레이터와 워커는 다른 워크트리에 산다).
/// [{id, session, root, name, role, lane, parent}] — parent 는 상위 에이전트의 tmux 세션 id. 서버 없음은 빈 목록
pub(crate) async fn agent_list(bin: &Path) -> Result<Vec<Value>, String> {
    let snap = snapshot_on(bin, socket(), true).await?;
    let mut out = Vec::new();
    for l in snap.ls.as_deref().unwrap_or("").lines() {
        let mut f = l.split('\t');
        let (Some(id), Some(session)) = (f.next(), f.next()) else { continue };
        if let Some(item) = snap.envs.get(id).and_then(|e| e.as_ref().ok()).and_then(|e| agent_item(id, session, e)) {
            out.push(item);
        }
    }
    Ok(out)
}

/// 세션 환경 캐시 (사용자 결정 2026-09-22, ticket card-hierarchy) — 세션 환경변수는 이 데몬의 RPC(그룹·덱 이름·
/// 등록)로만 바뀌므로 세션 id 별 show-environment 텍스트를 들고 있으면 목록 조회는 ls 한 번에 새 id 만 읽는다:
/// 서버에 세션이 아무리 쌓여도 조회 비용이 거의 일정하다. 자기 쓰기는 그 id 를 잊고(다음 조회가 다시 읽는다),
/// ls 에 없는 id 는 버린다. 같은 서버를 보는 다른 데몬의 쓰기와 사용자의 직접 set-environment 는 못 보니
/// ENV_CACHE_TTL 마다 전부 다시 읽는다 (묶음 읽기라 145개에 35ms). 키는 세션 id + 생성 시각 — tmux 서버는 마지막 세션이 죽으면 내려가고 다음 세션이
/// 다시 띄우며 id 를 $0 부터 다시 매기므로, id 만으로는 새 세션이 옛 세션의 그룹·덱을 물려받았다 (2026-09-23 사용자 발견)
#[derive(Default)]
struct EnvCache {
    envs: std::collections::HashMap<String, String>,
    full_at: Option<std::time::Instant>,
    /// 읽는 도중 잊은 세션 — 읽기 시작 전 값을 읽었을 수 있어 그 결과를 캐시에 넣지 않는다
    forgot: std::collections::HashSet<String>,
}
const ENV_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(30);

/// 캐시를 거친 envs_of — keys 는 (세션 id, 생성 시각). 없거나 사라진 세션은 Err. 캐시에서 쓸 값은 읽기 전에 복사해 둔다 —
/// 읽는 사이 쓰기가 그 세션을 잊어도 결과에서 빠지지 않는다 (종전엔 끝난 뒤 캐시를 다시 봐 살아 있는 세션이 "캐시에 없는 세션"
/// 으로 목록에서 빠졌다)
async fn envs_cached_on(
    bin: &Path,
    sock: Option<&Path>,
    sv: &Server,
    keys: &[(&str, &str)],
) -> Result<std::collections::HashMap<String, Result<String, String>>, String> {
    let key_of = |(id, created): &(&str, &str)| format!("{id}\t{created}");
    let mut out = std::collections::HashMap::new();
    let need: Vec<&str> = {
        let mut c = sv.envs.lock().unwrap_or_else(|e| e.into_inner());
        c.forgot.clear();
        let stale = c.full_at.is_none_or(|t| t.elapsed() >= ENV_CACHE_TTL);
        let mut need = Vec::new();
        for k in keys {
            match c.envs.get(&key_of(k)).filter(|_| !stale) {
                Some(e) => {
                    out.insert(k.0.to_string(), Ok(e.clone()));
                }
                None => need.push(k.0),
            }
        }
        need
    };
    let full = need.len() == keys.len();
    let read = if need.is_empty() { Vec::new() } else { envs_of_on(bin, sock, &need).await? };
    let mut c = sv.envs.lock().unwrap_or_else(|e| e.into_inner());
    if full {
        c.full_at = Some(std::time::Instant::now());
    }
    let alive: std::collections::HashSet<String> = keys.iter().map(key_of).collect();
    c.envs.retain(|k, _| alive.contains(k));
    let fresh: std::collections::HashMap<&str, Result<String, String>> = need.into_iter().zip(read).collect();
    for k in keys {
        if let Some(r) = fresh.get(k.0) {
            if let (Ok(e), false) = (r, c.forgot.contains(k.0)) {
                c.envs.insert(key_of(k), e.clone());
            }
            out.insert(k.0.to_string(), r.clone());
        }
    }
    Ok(out)
}

/// 세션 환경을 바꾼 뒤 — 그 id 를 캐시에서 잊고 (다음 목록 조회가 다시 읽는다), 앞 조회 결과의 재사용을 막는다
fn env_cache_forget(bin: &Path, id: &str) {
    let sv = server_of(bin, socket());
    {
        let mut c = sv.envs.lock().unwrap_or_else(|e| e.into_inner());
        c.envs.retain(|k, _| k.split('\t').next() != Some(id));
        c.forgot.insert(id.to_string());
    }
    sv.writes.fetch_add(1, SeqCst);
}

/// 세션이 바뀌었다 (이름·종료·detach) — 앞 조회 결과를 재사용하지 않는다
pub(crate) fn list_changed(bin: &Path) {
    server_of(bin, socket()).writes.fetch_add(1, SeqCst);
}

/// 여러 세션의 show-environment 전체를 tmux 프로세스 하나로 — `display-message -p @@<id> ; show-environment -t <id>` 를
/// 세션마다 이어 붙여 한 번에 보내고, 출력을 `@@<id>` 표식으로 세션별로 가른다. 종전엔 세션마다 프로세스 하나였는데
/// 서버에 세션이 145개면 목록 한 번에 300ms 가 들어 카드 그룹 드래그가 그만큼 늦게 반영됐다 (사용자 지적 2026-09-22).
/// tmux 는 이어 붙인 명령 중 하나가 실패하면 그 뒤를 실행하지 않는다 (ls 뒤 사라진 세션) — 표식은 실패해도 찍히므로 표식이 나온
/// 마지막 세션이 실패한 세션이고, 그 다음 세션부터 묶음으로 이어 읽는다. 종전엔 남은 세션을 하나씩 읽어 실패 하나에 프로세스가
/// 수십 개 떴다 (ticket daemon-tmux-query-storm 실측 72개). 반환 순서는 ids 와 같다
async fn envs_of_on(bin: &Path, sock: Option<&Path>, ids: &[&str]) -> Result<Vec<Result<String, String>>, String> {
    // tmux 는 명령줄 전체를 메시지 하나로 보내 길면 "command too long" 이다 (tmux 3.7 실측: 세션 120개·6.5 KB 는 되고
    // 145개·7.9 KB 는 안 된다) — 인자 바이트 합이 CHAIN_MAX 를 넘지 않게 끊어 프로세스 몇 개로 나눈다
    const CHAIN_MAX: usize = 4 * 1024;
    let mut out = Vec::with_capacity(ids.len());
    let mut i = 0;
    while i < ids.len() {
        let mut c = async_command_on(bin, sock)?;
        let (mut bytes, mut end) = (0usize, i);
        while end < ids.len() && (end == i || bytes + ids[end].len() * 2 + 48 <= CHAIN_MAX) {
            if end > i {
                c.arg(";");
            }
            c.args(["display-message", "-p", &format!("{ENV_MARK}{}", ids[end]), ";", "show-environment", "-t", ids[end]]);
            bytes += ids[end].len() * 2 + 48;
            end += 1;
        }
        let o = c.output().await.map_err(err)?;
        let mut got = split_env_chain(&String::from_utf8_lossy(&o.stdout));
        let error = String::from_utf8_lossy(&o.stderr).trim().to_string();
        let ran = ids[i..end].iter().take_while(|id| got.contains_key(**id)).count();
        if ran == 0 {
            // 아무것도 실행되지 않았다 (서버가 사라졌다 등) — 이 묶음 전부 같은 에러
            out.extend(ids[i..end].iter().map(|_| Err(error.clone())));
            i = end;
            continue;
        }
        out.extend(ids[i..i + ran].iter().map(|id| Ok(got.remove(*id).expect("표식을 확인했다"))));
        if !o.status.success() {
            *out.last_mut().expect("ran > 0") = Err(error);
        }
        i += ran;
    }
    Ok(out)
}

/// envs_of 출력 표식 — 변수 줄은 `NAME=값` 또는 해제 `-NAME` 이라 `@@` 로 시작할 수 없다
const ENV_MARK: &str = "@@";

/// envs_of 의 출력을 표식 기준으로 세션별 env 텍스트로 — 표식 앞의 줄(없어야 정상)은 버린다
fn split_env_chain(text: &str) -> std::collections::HashMap<String, String> {
    let mut out: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    let mut cur: Option<String> = None;
    for line in text.lines() {
        if let Some(id) = line.strip_prefix(ENV_MARK) {
            cur = Some(id.to_string());
            out.entry(id.to_string()).or_default();
        } else if let Some(id) = &cur {
            let e = out.get_mut(id).expect("표식으로 넣었다");
            e.push_str(line);
            e.push('\n');
        }
    }
    out
}

/// show-environment 전체 출력에서 등록 항목 하나 — ENV_AGENT 가 없거나 JSON 이 아니면 None (미등록)
fn agent_item(id: &str, session: &str, env: &str) -> Option<Value> {
    let (mut root, mut reg) = (None, None);
    for l in env.lines() {
        if let Some(v) = l.strip_prefix(ENV_ROOT).and_then(|r| r.strip_prefix('=')) {
            root = Some(v.to_string());
        } else if let Some(v) = l.strip_prefix(ENV_AGENT).and_then(|r| r.strip_prefix('=')) {
            reg = serde_json::from_str::<Value>(v).ok();
        }
    }
    let reg = reg?;
    Some(json!({
        "id": id, "session": session, "root": root,
        "name": reg["name"], "role": reg["role"], "lane": reg["lane"], "parent": reg["parent"],
    }))
}

/// 데몬 시작 시 살아 있는 서버에 base.conf 를 다시 source — 서버는 데몬보다 오래 살아 -f 로 준 옛 base.conf 값
/// (default-terminal·COLORTERM 등)을 그대로 들고 있다. 이후 새 pane 부터 적용된다 (기존 pane 은 TERM 이 이미 넘어갔다).
/// base.conf 는 재적용해도 값이 불어나지 않게 써 두었다. 서버가 없으면 무동작 (ticket terminal-font-color)
pub(crate) fn resource_base(bin: &Path) {
    if let (Ok(mut c), Ok(path)) = (command(bin), base_conf_path()) {
        let _ = c.arg("source-file").arg(path).output();
    }
}

/// 클라이언트의 tmux 프로필을 user.conf 로 기록하고(빈 내용 = 내장 기본값으로 복귀), base.conf 를 다시 만든 뒤
/// 서버가 떠 있으면 즉시 적용 (source-file base.conf). 반환: tmux 가 낸 경고·오류 텍스트 (문법 오류를 프론트가
/// 알림으로 보인다). 서버 없음은 빈 문자열
pub(crate) async fn apply_conf(bin: &Path, content: &str) -> Result<String, String> {
    let path = user_conf_path();
    std::fs::create_dir_all(path.parent().unwrap()).map_err(err)?;
    std::fs::write(&path, content).map_err(err)?;
    let base = base_conf_path()?;
    let o = async_command(bin)?.arg("source-file").arg(&base).output().await.map_err(err)?;
    match out_text(o) {
        Ok(t) => Ok(t),
        Err(e) if no_server(&e) => Ok(String::new()),
        Err(e) => Ok(e), // 설정 오류는 실패가 아니라 사용자에게 보일 메시지
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// show-environment 전체 출력에서 등록 항목을 고른다 — 미등록(변수 없음·`-SUPERLITE_AGENT` 해제 표기)은 None,
    /// 등록은 root 와 함께 (ticket superlite-agent-registry)
    #[test]
    fn agent_item_parses_registration() {
        let env = "SUPERLITE_TMUX_WORKSPACE_PATH=/ws/a\nSUPERLITE_AGENT={\"name\":\"w1\",\"role\":\"worker\",\"lane\":null,\"parent\":\"$1\"}\nTERM=x";
        let item = agent_item("$3", "a-1", env).unwrap();
        assert_eq!(item["id"], "$3");
        assert_eq!(item["session"], "a-1");
        assert_eq!(item["root"], "/ws/a");
        assert_eq!(item["name"], "w1");
        assert_eq!(item["role"], "worker");
        assert!(item["lane"].is_null());
        assert_eq!(item["parent"], "$1");
        assert!(agent_item("$4", "b", "SUPERLITE_TMUX_WORKSPACE_PATH=/ws/b\n-SUPERLITE_AGENT").is_none(), "해제된 변수는 미등록");
        assert!(agent_item("$5", "c", "SUPERLITE_AGENT=not json").is_none(), "JSON 아니면 미등록");
    }

    /// envs_of 의 묶음 출력 가르기 — 표식 뒤 줄이 그 세션 것, 실패로 끊긴 뒤쪽 세션은 항목이 없다 (하나씩 다시 읽는다)
    #[test]
    fn split_env_chain_by_marker() {
        let got = split_env_chain("@@$1\nSUPERLITE_TMUX_WORKSPACE_PATH=/ws/a\n-SUPERLITE_AGENT\n@@$2\n@@$3\nX=1\n");
        assert_eq!(got.len(), 3);
        assert_eq!(env_value(&got["$1"], ENV_ROOT).as_deref(), Some("/ws/a"));
        assert_eq!(got["$2"], "", "변수 없는 세션은 빈 텍스트");
        assert_eq!(got["$3"], "X=1\n");
        assert!(!got.contains_key("$4"), "출력에 없는 세션은 항목 없음 → 그 세션부터 이어 읽는다");
    }

    /// LANG 없는 원격 데몬은 UTF-8 로케일을 채워야 한다 (없으면 tmux 가 -F 의 탭·한글을 _ 로 찍어
    /// 목록 파싱이 깨진다 — ticket term-persist-status). 사용자 설정(LC_ALL·UTF-8 LANG)은 존중
    #[cfg(unix)]
    #[test]
    fn locale_fallback_fills_missing_utf8() {
        assert!(locale_fallback_for(false, None).is_some_and(|l| l.ends_with(".UTF-8")), "LANG 없음 → UTF-8 폴백");
        assert!(locale_fallback_for(false, Some("C")).is_some_and(|l| l.ends_with(".UTF-8")), "C 로케일 → UTF-8 폴백");
        assert_eq!(locale_fallback_for(false, Some("ko_KR.UTF-8")), None, "이미 UTF-8 이면 존중");
        assert_eq!(locale_fallback_for(false, Some("en_US.utf8")), None, "utf8 표기도 UTF-8");
        assert_eq!(locale_fallback_for(true, None), None, "LC_ALL 이 있으면 존중");
    }

    /// 걸러진 사유가 진단 줄에 남는다 — 가짜 tmux 스크립트로 세 갈래(C 로케일식 필드 뭉침·ENV_ROOT 없음·
    /// root 불일치)를 한 번에 재현한다 (ticket term-list-diag-logging)
    #[cfg(unix)]
    #[tokio::test]
    async fn list_diag_names_each_filter_reason() {
        let dir = std::env::temp_dir().join(format!("superlite-list-diag-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let bin = dir.join("tmux");
        // ls: 정상 3줄 + C 로케일처럼 탭이 _ 로 뭉친 1줄. show-environment: $1 은 변수 없음, $2 는 다른 root
        install_script(
            &bin,
            "#!/bin/sh\necho \"$*\" >> \"$(dirname \"$0\")/calls\"\nwhile [ $# -gt 0 ]; do case \"$1\" in ls) printf '$0\\tmine-1\\t0\\t1\\t1\\tbash\\n$1\\tstray\\t0\\t1\\t1\\tsh\\n$2\\tother-1\\t0\\t1\\t1\\tvim\\n$3_한글-1_0_1_1_bash\\n'; exit 0;; \
-p) echo \"$2\"; shift;; \
-t) case \"$2\" in '$0') echo 'SUPERLITE_TMUX_WORKSPACE_PATH=/ws/mine'; echo '-SUPERLITE_AGENT'; echo 'SUPERLITE_TMUX_HOST=$9';; '$2') echo 'SUPERLITE_TMUX_WORKSPACE_PATH=/ws/other';; *) echo 'unknown variable' >&2; exit 1;; esac; shift;; esac; shift; done\n",
        );
        let (items, diag) = list_diag_on(&bin, None, Some(Path::new("/ws/mine"))).await.unwrap();
        // 두 번째 조회는 캐시 — 읽힌 세션($0·$2)의 show-environment 를 다시 띄우지 않는다 (실패한 $1 은 다시 읽는다)
        let calls_path = dir.join("calls");
        let first = std::fs::read_to_string(&calls_path).unwrap();
        assert!(first.contains("show-environment -t $0"), "첫 조회는 읽는다: {first}");
        std::fs::write(&calls_path, "").unwrap();
        let (again, _) = list_diag_on(&bin, None, Some(Path::new("/ws/mine"))).await.unwrap();
        let second = std::fs::read_to_string(&calls_path).unwrap();
        std::fs::remove_dir_all(&dir).ok();
        assert_eq!(again.len(), 1, "캐시 조회도 같은 결과");
        assert!(!second.contains("-t $0") && !second.contains("-t $2"), "캐시된 세션은 다시 읽지 않는다: {second}");
        assert!(second.contains("show-environment -t $1"), "실패한 세션은 다시 읽는다: {second}");
        assert_eq!(items.len(), 1, "{diag:?}");
        assert_eq!(items[0]["id"], "$0");
        assert_eq!(items[0]["deck"], "$9", "옛 카드의 SUPERLITE_TMUX_HOST 를 덱 id 로 읽는다 (호환)");
        assert_eq!(items[0]["deckName"], Value::Null, "덱 이름 없음");
        let joined = diag.join("\n");
        assert!(joined.contains("필드 1개 < 6") && joined.contains("$3_한글-1_0_1_1_bash"), "깨진 줄 원문: {joined}");
        assert!(joined.contains("$1 (stray) 제외: SUPERLITE_TMUX_WORKSPACE_PATH 없음"), "ENV_ROOT 없음: {joined}");
        assert!(joined.contains("$2 (other-1) 제외: root 불일치 want=\"/ws/mine\" got=\"/ws/other\""), "root 불일치: {joined}");
        assert!(joined.ends_with("4줄 → 1개 반환 (필드 깨짐 1, SUPERLITE_TMUX_WORKSPACE_PATH 없음 1, root 불일치 1; want=Some(\"/ws/mine\"))"), "요약: {joined}");
    }

    /// 기본 출력은 요약 한 줄뿐 — 제외 세션 줄은 0개 반환이거나 verbose 일 때만 (ticket daemon-log-growth)
    #[test]
    fn diag_block_keeps_summary_only_by_default() {
        let diag: Vec<String> = (0..12).map(|i| format!("제외 {i}")).chain(["요약".to_string()]).collect();
        assert_eq!(diag_block(&diag, false, false), "요약", "반환이 있으면 요약만");
        assert_eq!(diag_block(&diag, true, true), format!("{}\n요약", diag[..12].join("\n")), "verbose 는 전부");
        let capped = diag_block(&diag, true, false);
        assert!(capped.starts_with("제외 0\n") && capped.contains("제외 7\n") && !capped.contains("제외 8"), "{capped}");
        assert!(capped.contains("제외 4줄 더 (SUPERLITE_DAEMON_DIAG=1 로 전부)"), "{capped}");
        assert!(capped.ends_with("\n요약"), "{capped}");
        assert_eq!(diag_block(&["요약만".to_string()], true, false), "요약만", "제외 줄이 없으면 요약만");
    }

    /// 실행 스크립트를 쓰고 실행될 때까지 기다린다 — 병렬 테스트의 다른 스레드가 fork 하면 자식이 exec 전까지 쓰기 fd 를 물고 있어
    /// 방금 쓴 파일의 실행이 "Text file busy" 로 실패한다. 한 번 실행되면 그런 자식이 더 생기지 않는다. 확인 호출의 기록은 지운다
    #[cfg(unix)]
    fn install_script(path: &Path, body: &str) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(path, body).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
        while std::process::Command::new(path).arg("-V").output().is_err_and(|e| e.raw_os_error() == Some(26)) {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        std::fs::remove_file(path.with_file_name("calls")).ok();
    }

    /// 조회 폭주 재현용 가짜 tmux (ticket daemon-tmux-query-storm) — 호출을 calls 에 적고, ls 는 세션 n 개를 찍으며 delay 초 걸린다.
    /// fail 세션의 show-environment 는 실패하고 묶음을 끊는다. hold 파일이 있으면 show-environment 가 entered 파일을 만들고 hold 가 지워질 때까지 기다린다
    #[cfg(unix)]
    fn fake_tmux(name: &str, n: u32, fail: &str, delay: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("superlite-storm-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let bin = dir.join("tmux");
        let script = format!(
            "#!/bin/sh\nd=\"$(dirname \"$0\")\"\necho \"$*\" >> \"$d/calls\"\nwhile [ $# -gt 0 ]; do case \"$1\" in \
ls) echo start >> \"$d/order\"; sleep {delay}; i=0; while [ $i -lt {n} ]; do printf '$%s\\ts%s\\t0\\t1\\t1\\tsh\\t/\\n' $i $i; i=$((i+1)); done; echo end >> \"$d/order\"; exit 0;; \
-p) echo \"$2\"; shift;; \
-t) if [ -e \"$d/hold\" ]; then : > \"$d/entered\"; while [ -e \"$d/hold\" ]; do sleep 0.01; done; fi; case \"$2\" in '{fail}') echo \"no such session: $2\" >&2; exit 1;; esac; echo 'SUPERLITE_TMUX_WORKSPACE_PATH=/ws/mine'; shift;; esac; shift; done\n"
        );
        install_script(&bin, &script);
        bin
    }

    #[cfg(unix)]
    fn fake_calls(bin: &Path, file: &str) -> Vec<String> {
        std::fs::read_to_string(bin.with_file_name(file)).unwrap_or_default().lines().map(str::to_string).collect()
    }

    /// 요청이 동시에 몰려도 tmux ls 는 겹치지 않고, 실행 중 들어온 요청은 다음 한 번을 함께 받는다
    #[cfg(unix)]
    #[tokio::test]
    async fn concurrent_lists_run_one_at_a_time() {
        let bin = fake_tmux("single", 3, "none", "0.2");
        let tasks: Vec<_> = (0..30)
            .map(|_| {
                let bin = bin.clone();
                tokio::spawn(async move { list_diag_on(&bin, None, None).await.unwrap().0.len() })
            })
            .collect();
        for t in tasks {
            assert_eq!(t.await.unwrap(), 3);
        }
        let order = fake_calls(&bin, "order");
        std::fs::remove_dir_all(bin.parent().unwrap()).ok();
        assert!(order.len() <= 6, "요청 30건에 tmux ls 최대 3번(실행 중 1번 + 다음 1번, 스폰 시차 여유 1번): {order:?}");
        assert!(order.chunks(2).all(|c| c == ["start", "end"]), "겹치면 start 가 연달아 나온다: {order:?}");
    }

    /// 폴링은 1초 안의 결과를 다시 쓰되, 데몬이 세션을 바꾼 뒤에는 쓰지 않고, 재사용을 끈 호출은 항상 새로 읽는다
    #[cfg(unix)]
    #[tokio::test]
    async fn polled_snapshot_reused_until_write() {
        let bin = fake_tmux("reuse", 2, "none", "0");
        let ls_count = || fake_calls(&bin, "order").iter().filter(|l| *l == "start").count();
        snapshot_on(&bin, None, true).await.unwrap();
        snapshot_on(&bin, None, true).await.unwrap();
        assert_eq!(ls_count(), 1, "1초 안의 폴링은 다시 쓴다");
        list_changed(&bin);
        snapshot_on(&bin, None, true).await.unwrap();
        assert_eq!(ls_count(), 2, "세션을 바꾼 뒤에는 새로 읽는다");
        env_cache_forget(&bin, "$0");
        snapshot_on(&bin, None, true).await.unwrap();
        assert_eq!(ls_count(), 3, "환경을 바꾼 뒤에도 새로 읽는다");
        snapshot_on(&bin, None, false).await.unwrap();
        assert_eq!(ls_count(), 4, "판단용 호출은 재사용하지 않는다");
        std::thread::sleep(SNAPSHOT_REUSE);
        snapshot_on(&bin, None, true).await.unwrap();
        assert_eq!(ls_count(), 5, "1초가 지나면 폴링도 새로 읽는다");
        std::fs::remove_dir_all(bin.parent().unwrap()).ok();
    }

    /// 묶음 중간의 세션이 실패해도 남은 세션을 하나씩 읽지 않고, 실패한 세션만 에러다
    #[cfg(unix)]
    #[tokio::test]
    async fn chain_failure_resumes_as_chain() {
        let bin = fake_tmux("chain", 0, "$3", "0");
        let ids: Vec<String> = (0..50).map(|i| format!("${i}")).collect();
        let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
        let got = envs_of_on(&bin, None, &refs).await.unwrap();
        let calls = fake_calls(&bin, "calls").len();
        std::fs::remove_dir_all(bin.parent().unwrap()).ok();
        assert_eq!(calls, 2, "실패 앞까지 한 번 + 그 뒤 묶음 한 번");
        assert_eq!(got.len(), 50);
        assert!(got[3].as_ref().is_err_and(|e| e.contains("no such session")), "{:?}", got[3]);
        assert!(got.iter().enumerate().all(|(i, r)| i == 3 || r.as_ref().is_ok_and(|e| e.contains("/ws/mine"))), "나머지는 정상");
    }

    /// 읽는 도중 환경 쓰기가 끼어도 살아 있는 세션이 목록에서 빠지지 않고, 쓰기 전 값이 캐시에 남지 않는다
    #[cfg(unix)]
    #[tokio::test]
    async fn write_during_read_keeps_session_listed() {
        // $1 은 늘 실패해 매 조회가 $1 만 다시 읽는다 — 그 읽기 도중 캐시에 있는 $0 을 잊는다
        let bin = fake_tmux("race", 2, "$1", "0");
        assert_eq!(list_diag_on(&bin, None, None).await.unwrap().0.len(), 1, "첫 조회로 $0 이 캐시에 든다");
        std::fs::write(bin.with_file_name("hold"), "").unwrap();
        let read = tokio::spawn({
            let bin = bin.clone();
            async move { list_diag_on(&bin, None, None).await.unwrap().0.len() }
        });
        while !bin.with_file_name("entered").exists() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        env_cache_forget(&bin, "$0");
        std::fs::remove_file(bin.with_file_name("hold")).unwrap();
        assert_eq!(read.await.unwrap(), 1, "읽는 도중 잊어도 $0 이 빠지면 안 된다 (종전 '캐시에 없는 세션')");
        std::fs::write(bin.with_file_name("calls"), "").unwrap();
        assert_eq!(list_diag_on(&bin, None, None).await.unwrap().0.len(), 1);
        let calls = fake_calls(&bin, "calls").join("\n");
        std::fs::remove_dir_all(bin.parent().unwrap()).ok();
        assert!(calls.contains("-t $0"), "잊은 세션은 다시 읽는다: {calls}");
    }

    /// 진짜 tmux 를 격리 소켓으로 띄워 ENV_ROOT 없는 세션·다른 root 세션이 사유와 함께 걸러지는지 확인.
    /// tmux 가 없으면 건너뛴다
    #[cfg(unix)]
    #[tokio::test]
    async fn list_diag_with_real_tmux_isolated_socket() {
        let Ok(out) = std::process::Command::new("tmux").arg("-V").output() else { return };
        if !out.status.success() {
            return;
        }
        let bin = Path::new("tmux");
        let sock = std::env::temp_dir().join(format!("superlite-list-diag-{}.sock", std::process::id()));
        let run = |args: &[&str]| {
            let o = command_on(bin, Some(&sock)).unwrap().args(args).output().unwrap();
            assert!(o.status.success(), "tmux {args:?}: {}", String::from_utf8_lossy(&o.stderr));
        };
        // 서버는 자기 PID 로만 내린다 — 테스트라도 kill-server 를 쓰지 않는다
        let stop_server = || {
            let o = command_on(bin, Some(&sock)).unwrap().args(["display-message", "-p", "#{pid}"]).output().unwrap();
            let pid = String::from_utf8_lossy(&o.stdout).trim().to_string();
            std::process::Command::new("kill").arg(&pid).status().unwrap();
            while std::path::Path::new(&format!("/proc/{pid}")).exists() {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        };
        run(&["new-session", "-d", "-s", "noroot"]);
        run(&["new-session", "-d", "-s", "other", "-e", &format!("{ENV_ROOT}=/ws/other")]);
        run(&["new-session", "-d", "-s", "mine", "-e", &format!("{ENV_ROOT}=/ws/mine")]);
        let res = list_diag_on(bin, Some(&sock), Some(Path::new("/ws/mine"))).await;
        let all = list_diag_on(bin, Some(&sock), None).await;
        // 서버 재시작 — 마지막 세션이 죽고 새 세션이 서버를 다시 띄우면 id 가 $0 부터 다시 매겨진다. 캐시가 옛 $0 의 환경(그룹)을
        // 새 $0 에 물려주면 안 된다 (2026-09-23 사용자 발견: 새 터미널에 지난 그룹 A 가 남았다)
        run(&["set-environment", "-t", "mine", ENV_GROUP, "a"]);
        let _ = list_diag_on(bin, Some(&sock), Some(Path::new("/ws/mine"))).await; // 그룹 a 를 캐시에 넣는다
        stop_server();
        std::thread::sleep(std::time::Duration::from_millis(1100)); // session_created 는 초 단위 — 다른 초에 다시 띄운다
        run(&["new-session", "-d", "-s", "fresh", "-e", &format!("{ENV_ROOT}=/ws/mine")]);
        let after = list_diag_on(bin, Some(&sock), Some(Path::new("/ws/mine"))).await;
        stop_server();
        std::fs::remove_file(&sock).ok();
        let (fresh, _) = after.unwrap();
        assert_eq!(fresh.len(), 1);
        assert_eq!(fresh[0]["name"], "fresh");
        assert_eq!(fresh[0]["group"], Value::Null, "재시작한 서버의 새 세션이 옛 세션의 그룹을 물려받으면 안 된다");
        let (items, diag) = res.unwrap();
        let joined = diag.join("\n");
        assert_eq!(items.len(), 1, "{joined}");
        assert_eq!(items[0]["name"], "mine");
        assert!(joined.contains("(noroot) 제외: SUPERLITE_TMUX_WORKSPACE_PATH 없음"), "{joined}");
        assert!(joined.contains("(other) 제외: root 불일치 want=\"/ws/mine\" got=\"/ws/other\""), "{joined}");
        assert!(joined.contains("3줄 → 1개 반환 (필드 깨짐 0, SUPERLITE_TMUX_WORKSPACE_PATH 없음 1, root 불일치 1"), "{joined}");
        let (items, diag) = all.unwrap();
        assert_eq!(items.len(), 2, "root None 은 ENV_ROOT 있는 것 전부: {diag:?}");
    }
}
