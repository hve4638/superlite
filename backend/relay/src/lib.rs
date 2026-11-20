//! superlite-backend 중계 코어 — /ws ↔ 데몬 IPC(unix socket / named pipe) 중계.
//!
//! 유일한 네트워크 노출 지점 (_docs/decision/process-topology.md). 데몬을 tmux 방식으로
//! 자동 기동하고(접속 실패 → spawn → 재시도), 프론트 WS 연결마다 데몬 IPC 연결을
//! 1:1 로 열어 그대로 중계한다 — id 재매핑 없음. 각 데몬 연결에 30초 주기 ping(생존 신호).
//!
//! bin(main.rs)은 env 를 해석해 dist 정적 서빙을 얹은 단독 웹서버로 뜨고,
//! Tauri 앱(app/)은 front 를 자산으로 번들하므로 dist 없이 in-process 로 serve 를 부른다.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

/// 데몬 연결 생존 신호 — 데몬의 read timeout(daemon main.rs, 600초)보다 충분히 짧아야 한다.
/// 제어 연결·/ws 업스트림이 같은 값을 쓴다.
pub(crate) const PING_LINE: &str = r#"{"method":"ping"}"#;
pub(crate) const PING_INTERVAL: Duration = Duration::from_secs(30);

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::json;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tower_http::services::{ServeDir, ServeFile};

mod ssh;
// 원격 머신마다 ssh 통로 하나 (ticket remote-ssh-robust)
mod tunnel;
// ssh 의 질문(비밀번호·호스트 키·2FA)을 접속을 시작한 창에 묻는 통로 — ssh 가 이 실행 파일을 SSH_ASKPASS 로 띄운다 (ticket ssh-password-prompt).
// app·bin main 은 맨 앞에서 ASKPASS_ENV 를 보고 askpass_main 으로 끝낸다
mod askpass;
mod sshpass;
pub use askpass::{askpass_main, ASKPASS_ENV};
// 원격 포트 포워드 레지스트리 (/forward·/forward/close) — 데몬 와이어 밖 relay 자체 자원 (ticket remote-port-forward)
mod forward;
// 서비스 웹 입구 (/svc/open·/svc/close·/svc/<토큰>/…) — 세션 /ws 의 데몬 연결에 relay 요청을 끼워 서비스 웹 소켓을 iframe 에 잇는다
// (ticket plugin-service-web, 와이어 v37)
mod svc;
mod gitcred;
// 클라이언트 설정 파일(tmux 프로필·~/.ssh/config) — 편집기 탭이 HTTP 로 읽고 쓴다 (ticket config-editors)
mod conf;
// 플러그인 받기 (/plugins/fetch) — URL 의 zip 을 플러그인 폴더의 하위 폴더에 푼다 (ticket plugin-fetch-deploy)
mod fetch;
// 외부 출처 플러그인 검색·설치·업데이트 (/plugins/<출처>/*) — 출처의 소스 폴더를 설치 폴더로. 공통 흐름은 source, 출처는 github(HTTP 만)·
// local(호스트 git 저장소 — git 실행)·remote(ssh 원격 git 저장소 — 원격에서 git 실행) (ticket plugin-github-install,
// plugin-local-source-install, plugin-remote-source-install)
mod source;
mod github;
mod local;
mod remote;
// 마켓플레이스 출처 — 저장소의 목록 파일 (ticket plugin-marketplace-source)
mod market;
// 원격 머신의 플러그인 설치 폴더 — 목록·파일·놓기·제거·받기 (ticket plugin-placement-local-remote)
mod rplugins;
// 플러그인 main 런타임의 node 설치 (/runtime/node, ticket plugin-main-renderer 2단계)
mod noderun;
// LLM 모델 연결 (/llm/key·/llm/chat) — 키는 이 머신의 OS 자격 증명 저장소(없으면 메모리), 요청도 relay 가 보낸다 (ticket llm-model-config)
mod llm;

#[cfg(unix)]
type DaemonStream = tokio::net::UnixStream;
#[cfg(windows)]
type DaemonStream = tokio::net::windows::named_pipe::NamedPipeClient;

// 임베드 Neovim 중계 (/nvim) — 데몬 와이어 밖 relay 자체 자원 (ticket editor-vim-mode)
mod nvim;

/// 접속 대상 — 세션 root 문자열이 `ssh://` 스킴이면 원격이다. 레지스트리·지속 저장은
/// PathBuf 를 불투명하게 나르고, 해석은 접속 직전 이 한 곳에서만 한다.
enum Target {
    Local(PathBuf),
    Remote { host: String, path: String },
}

fn to_target(root: PathBuf) -> Target {
    match ssh::parse_remote(&root.to_string_lossy()) {
        Some((host, path)) => Target::Remote { host, path },
        None => Target::Local(root),
    }
}

/// 세션 id → root 해석기. root 결정권은 native(레지스트리 등록자)에 남는다 —
/// front 는 session id 만 말하고 임의 경로를 지목할 통로가 없다 (decision/workspace-session-tabs.md).
#[derive(Clone)]
pub enum SessionRoots {
    /// 모든 세션이 root 하나를 쓴다 — bin(기동 인자)·종전 동작
    Fixed(PathBuf),
    /// 등록된 세션만 허용 — Tauri 앱이 dialog·드롭·argv 로 얻은 root 를 등록한다.
    /// Vec 인 이유: 등록 순서가 곧 세션 탭 순서다 — 순서의 단일 출처를 레지스트리에 둔다
    /// (세션 수가 한 자리라 조회는 선형 탐색으로 충분).
    /// root 가 None 인 엔트리는 루트 없는 빈 세션(시작 페이지 탭) — 탭으로는 살지만
    /// 데몬 attach 대상이 아니다 (front 도 연결을 열지 않는다, ticket app-empty-session)
    Registry(Registry),
}

/// (세션 id, root) 등록 순서 목록 — SessionRoots::Registry 의 본체
pub type Registry = Arc<Mutex<Vec<(String, Option<PathBuf>)>>>;

impl SessionRoots {
    fn resolve(&self, session: Option<&str>) -> Option<PathBuf> {
        match self {
            SessionRoots::Fixed(root) => Some(root.clone()),
            SessionRoots::Registry(list) => {
                let session = session?;
                let list = list.lock().unwrap();
                list.iter().find(|(id, _)| id == session).and_then(|(_, root)| root.clone())
            }
        }
    }
}

#[derive(Clone)]
struct App {
    roots: SessionRoots,
    /// 설정 시 접속 비밀번호 — 로컬(loopback+Origin 검증)은 무인증이 기본이라 옵션이다. bin 은
    /// SUPERLITE_PASSWORD(사용자가 정한 값), Tauri 앱은 기동마다 랜덤 토큰
    password: Option<String>,
    /// password 의 sha256 hex — 쿠키(superlite_auth)에 담기는 값. 쿠키 jar 에 원문을 두지 않고
    /// 쿠키 안전 문자만 쓰기 위함이지 별도 비밀은 아니다 (세션 토큰은 범위 밖, ticket web-remote-access)
    cookie: Option<String>,
    /// attach 에 실을 세션 detach 유예(초, 와이어 v26) — Fixed(단독 bin) 만 Some. 웹 클라이언트(폰)는
    /// 화면 잠금이 곧 끊김이라 데몬 기본 300초로는 세션이 회수된다. SUPERLITE_SESSION_GRACE_SECS,
    /// 기본 12시간. Registry(Tauri 앱)는 None — 데몬 기본 그대로
    grace: Option<u64>,
    /// 원격 포트 포워드 레지스트리 — (세션, host, port) → ssh -L child, /ws 수명에 묶인다 (ticket remote-port-forward)
    forwards: Arc<forward::Forwards>,
    /// 서비스 웹 입구 — 세션별 /ws Link 와 토큰, 세션의 마지막 /ws 종료에 그 세션 토큰을 거둔다 (ticket plugin-service-web)
    svc: Arc<svc::Svc>,
}

/// 서버 기동 단일 진입점 — 제어 연결을 spawn 하고 /ws(+옵션 dist) 라우터를 listener 위에 serve.
pub async fn serve(listener: TcpListener, roots: SessionRoots, password: Option<String>, dist: Option<String>) {
    // 상주 제어 연결 — 데몬 기동 보장 + 백엔드 생존 신호. 이게 있는 한 데몬은 안 죽는다.
    tokio::spawn(control_loop());
    // ssh 비밀번호 영속 저장은 앱만 (ticket ssh-password-store) — 웹 서빙은 메모리 기억뿐
    if matches!(roots, SessionRoots::Registry(_)) {
        sshpass::enable();
    }

    let cookie = password.as_deref().map(sha256_hex);
    let grace = matches!(roots, SessionRoots::Fixed(_)).then(|| {
        std::env::var("SUPERLITE_SESSION_GRACE_SECS").ok().and_then(|s| s.parse().ok()).unwrap_or(12 * 3600)
    });
    let state = App { roots, password, cookie, grace, forwards: Arc::default(), svc: Arc::default() };
    let mut app = Router::new()
        .route("/ws", get(ws_handler))
        .route("/auth", get(auth_handler))
        .route("/auth/login", axum::routing::post(auth_login_handler))
        .route("/ssh/hosts", get(hosts_handler))
        .route("/ssh/state", axum::routing::post(state_handler))
        .route("/daemon/clean", axum::routing::post(clean_handler))
        .route("/tmux-conf", get(tmux_conf_get).put(tmux_conf_put).options(conf_options))
        .route("/tmux-conf/profiles", get(tmux_profiles_get).post(tmux_profiles_post))
        .route("/ssh-config", get(ssh_config_get).put(ssh_config_put).options(conf_options))
        .route("/settings", get(settings_get).put(settings_put).options(conf_options))
        .route("/request-rules", get(request_rules_get).put(request_rules_put).options(conf_options))
        .route("/plugins", get(plugins_get))
        .route("/plugins/file", get(plugin_file_get))
        .route("/plugins/uninstall", axum::routing::post(plugin_uninstall_post))
        .route("/plugin-storage", get(plugin_storage_get).put(plugin_storage_put).options(conf_options))
        .route("/plugins/copy", axum::routing::post(plugin_copy_post))
        .route("/plugins/fetch", axum::routing::post(plugin_fetch_post))
        .route("/runtime/node", axum::routing::post(runtime_node_post))
        .route("/plugins/platform", get(plugin_platform_get))
        .route("/plugins/market/list", get(plugin_market_list_get))
        .route("/plugins/{source}/lookup", get(plugin_source_lookup_get))
        .route("/plugins/{source}/install", axum::routing::post(plugin_source_install_post))
        .route("/plugins/{source}/update", axum::routing::post(plugin_source_update_post))
        .route("/plugins/{source}/check", axum::routing::post(plugin_source_check_post))
        .route("/forward", axum::routing::post(forward_post))
        .route("/forward/close", axum::routing::post(forward_close_post))
        .route("/svc/open", axum::routing::post(svc_open_post))
        .route("/svc/close", axum::routing::post(svc_close_post))
        .route("/svc/{token}", get(svc_bare))
        .route("/svc/{token}/", axum::routing::any(svc_root))
        .route("/svc/{token}/{*rest}", axum::routing::any(svc_handler))
        .route("/version", get(version_handler))
        .route("/github/oauth", axum::routing::post(github_oauth_handler))
        .route("/git/credentials", get(git_credentials_get).post(git_credentials_post))
        .route("/ssh/passwords", get(ssh_passwords_get).post(ssh_passwords_post))
        .route("/llm/key", get(llm_key_get).post(llm_key_post))
        .route("/llm/chat", axum::routing::post(llm_chat_post))
        .route("/nvim", get(nvim::nvim_handler))
        // 위 라우트 전부에 건다 (dist 정적 서빙은 밖) — 새 라우트도 이 줄 위에 두면 자동으로 든다
        .route_layer(axum::middleware::from_fn_with_state(state.clone(), cookie_origin_guard));
    if let Some(dist) = &dist {
        // 정적 dist 만 authed 를 거치지 않는다 — 번들에 비밀이 없고, 프론트가 /auth 로 로그인 화면을 띄운다.
        // gzip (ticket url-tab-slow-first-load): 원격 PC 에서 캐시 없이 열면 비압축 번들 약 5MB 를 받느라 load 가 2초를 넘었다
        // /mobile 은 모바일 셸 진입 경로 (ticket mobile-shell) — 별개의 vite 진입 mobile.html (데스크톱 index.html 과 청크·CSS 가 갈린다)
        // dist 라우터 안에 두어야 dist_cache_control(no-cache)이 같이 걸린다 — 밖에 두면 브라우저 휴리스틱 캐시로 옛 html 이
        // 남아 재빌드가 폰에 반영되지 않았다 (2026-09-14 실측)
        let index = ServeFile::new(format!("{dist}/mobile.html"));
        app = app.fallback_service(
            Router::new()
                .route("/mobile", axum::routing::get_service(index.clone()))
                .route("/mobile/", axum::routing::get_service(index))
                .fallback_service(ServeDir::new(dist))
                .layer(axum::middleware::from_fn(dist_cache_control))
                .layer(tower_http::compression::CompressionLayer::new()),
        );
    }
    let app = app.with_state(state);
    // WHY: Nagle 끄기 — axum 0.8 serve 는 TCP_NODELAY 를 걸지 않는다. 데몬 출력은 작은 WS 프레임(termData)으로
    //      연달아 나가는데, Nagle 이 켜져 있으면 둘째 프레임부터 앞 프레임의 지연 ACK(리눅스 40ms)를 기다렸다가
    //      나가 스크롤 갱신이 늦었다 (ticket remote-term-scroll-latency)
    use axum::serve::ListenerExt;
    let listener = listener.tap_io(|tcp| {
        let _ = tcp.set_nodelay(true);
    });
    axum::serve(listener, app).await.unwrap();
}

/// dist 정적 응답의 캐시 정책 (ticket url-tab-stale-content). ServeDir 는 Cache-Control 을 붙이지 않아
/// 브라우저가 Last-Modified 기준 휴리스틱 캐시를 쓰고, iframe(앱 URL 탭) 안 재로드는 최상위 새로고침과 달리
/// 재검증 없이 그 캐시를 그대로 쓴다 — dist 를 재빌드해도 옛 index.html 이 옛 해시 자산을 가리킨 채 남는다.
/// vite 산출물은 /assets/ 아래만 내용 해시 이름이라 영구 캐시(immutable)해도 되고, 그 밖(index.html·아이콘)은
/// 이름이 고정이라 매번 재검증(no-cache — 캐시는 하되 If-Modified-Since 로 확인, 안 바뀌면 304)한다
async fn dist_cache_control(req: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let immutable = req.uri().path().starts_with("/assets/");
    let mut res = next.run(req).await;
    if res.status().is_success() || res.status() == StatusCode::NOT_MODIFIED {
        let v = if immutable { "public, max-age=31536000, immutable" } else { "no-cache" };
        res.headers_mut().insert(axum::http::header::CACHE_CONTROL, axum::http::HeaderValue::from_static(v));
    }
    res
}

// ---------------------------------------------------------------- demo

/// 데모 모드 (ticket demo-tmux-server-lifecycle) — bin 의 `--demo` 가 정한 데모 폴더와 원격 쪽 데모 이름. Tauri 앱은 정하지
/// 않는다. 정해져 있으면 원격 헬퍼도 데모로 띄우고(ssh helper_start) 접속한 원격 머신을 폴더의 remotes 에 적는다 — relay 가
/// 끝나면 감시 프로세스가 그 목록으로 원격 쪽을 정리한다
pub(crate) struct Demo {
    pub dir: PathBuf,
    /// 원격 머신의 데모 폴더 이름 — 이 PC 의 이름에 임의 접미를 붙인다. 같은 이름이면 같은 머신으로 붙은 ssh(가짜 ssh·
    /// localhost)나 워크트리 이름이 같은 두 PC 가 한 원격 머신에서 폴더를 함께 쓴다
    pub remote_tag: String,
}

static DEMO: OnceLock<Demo> = OnceLock::new();

pub fn set_demo(tag: &str, dir: PathBuf) {
    let mut r = [0u8; 4];
    let _ = getrandom::fill(&mut r);
    let remote_tag = format!("{tag}-r{:08x}", u32::from_le_bytes(r));
    let _ = DEMO.set(Demo { dir, remote_tag });
}

pub(crate) fn demo() -> Option<&'static Demo> {
    DEMO.get()
}

// ---------------------------------------------------------------- daemon

/// 로컬 데몬의 빌드 식별 — spawn 할 데몬 바이너리(daemon_bin_path)의 내용 해시 (common build_id).
/// 데몬은 자기 실행 파일로 같은 값을 내므로 두 프로세스가 같은 IPC 주소를 계산한다. 한 번 계산 —
/// 백엔드 수명 동안 데몬 바이너리는 바뀌지 않는다 (바뀌면 앱 재시작이 곧 새 빌드 접속이다).
/// 바이너리가 없거나 못 읽으면 주소도 없다 — 접속 실패 사유로 그대로 나간다
fn daemon_build() -> Result<&'static str, String> {
    static BUILD: OnceLock<Result<String, String>> = OnceLock::new();
    BUILD
        .get_or_init(|| {
            let bin = daemon_bin_path()?;
            superlite_common::build_id(&bin).map_err(|e| format!("데몬 바이너리 읽기 실패 {}: {e}", bin.display()))
        })
        .as_deref()
        .map_err(Clone::clone)
}

/// 데몬 연결 확보. spawn 은 제어 루프에서만 — relay 까지 spawn 하면 백엔드 하나가
/// 데몬을 두 번 띄우는 race 가 생긴다. 데몬 부재 시 제어 루프가 곧 재기동하므로
/// relay 는 재시도만으로 충분하다.
async fn daemon_conn(spawn: bool) -> Result<DaemonStream, String> {
    let sock = superlite_common::socket_path(daemon_build()?);
    for i in 0..50 {
        #[cfg(unix)]
        let conn = DaemonStream::connect(&sock).await;
        // open 은 동기 — 파이프 부재·인스턴스 소진(busy) 모두 이 재시도 루프가 흡수한다
        #[cfg(windows)]
        let conn = tokio::net::windows::named_pipe::ClientOptions::new().open(sock.as_os_str());
        if let Ok(s) = conn {
            return Ok(s);
        }
        if spawn && i == 0 {
            spawn_daemon()?;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Err(format!("데몬 기동 실패 (5초): {}", sock.display()))
}

/// OS·아키텍처에 맞는 데몬 바이너리 — 로컬 spawn 과 원격 업로드(ssh 모듈)가 같은 규칙 하나를
/// 쓴다: 실행 파일 옆 `daemon/<os>-<arch>[.exe]` (이름은 std::env::consts::OS·ARCH 값
/// 그대로 — build.sh 가 이 배치로 배포 세트를 만든다). 로컬(내 OS·arch)은
/// SUPERLITE_DAEMON_BIN 우회가 먼저고, daemon/ 에 없으면 형제 `superlite-daemon` 으로
/// 폴백한다 — cargo 는 target/debug 에 평평하게 놓는다 (check 하니스·cargo run 이 기댄다).
/// 원격용(다른 OS·arch)은 daemon/ 에 없으면 오류 — 설치본 사용자는 파일을 구할 곳이 없으므로 지원하지
/// 않는다는 사실만 알린다 (파일 이름·경로는 로그에만).
pub(crate) fn daemon_bin_for(os: &str, arch: &str) -> Result<PathBuf, String> {
    let local = os == std::env::consts::OS && arch == std::env::consts::ARCH;
    if local {
        if let Ok(p) = std::env::var("SUPERLITE_DAEMON_BIN") {
            return Ok(PathBuf::from(p));
        }
    }
    let exe = std::env::current_exe().map_err(|e| format!("current_exe: {e}"))?;
    let name = format!("{os}-{arch}{}", if os == "windows" { ".exe" } else { "" });
    let p = exe.with_file_name("daemon").join(&name);
    if p.is_file() {
        Ok(p)
    } else if local {
        Ok(exe.with_file_name("superlite-daemon"))
    } else {
        // 짧게 — 프론트에 close 사유(123B 한도)로 그대로 간다. 전체 경로는 로그에
        eprintln!("backend: 원격 데몬 바이너리 없음: {}", p.display());
        Err(format!("이 설치본은 원격 {os}/{arch} 를 지원하지 않습니다"))
    }
}

/// 동봉 셸 심 바이너리(원격 업로드용) — 앱 옆 `daemon/cli-<os>-<arch>` (build.sh 가 musl 정적
/// 빌드를 둔다, ticket cli-control-discussion). 없으면 None — 원격 셸에 `superlite` 명령이 없을 뿐
pub(crate) fn cli_bin_for(os: &str, arch: &str) -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let p = exe.with_file_name("daemon").join(format!("cli-{os}-{arch}"));
    p.is_file().then_some(p)
}

/// 동봉 tmux 바이너리 — 앱 옆 `daemon/tmux-<os>-<arch>` (build.sh 가 정적 릴리스를 내려받아 둔다).
/// 로컬은 SUPERLITE_TMUX_BIN 우회 먼저. 없으면 None — 로컬 데몬은 PATH 의 tmux 를, 원격은 원격
/// 호스트의 tmux 를 쓴다 (없으면 데몬이 plain 으로 대체하고 경고)
pub(crate) fn tmux_bin_for(os: &str, arch: &str) -> Option<PathBuf> {
    let local = os == std::env::consts::OS && arch == std::env::consts::ARCH;
    if local {
        if let Ok(p) = std::env::var("SUPERLITE_TMUX_BIN") {
            return Some(PathBuf::from(p));
        }
    }
    let exe = std::env::current_exe().ok()?;
    let p = exe.with_file_name("daemon").join(format!("tmux-{os}-{arch}"));
    p.is_file().then_some(p)
}

/// GET /tmux-conf?profile= — 프로필 내용 (profile 생략 = 현재 적용 프로필). 편집기 탭이 연다
async fn tmux_conf_get(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    let name = query.get("profile").cloned().unwrap_or_else(conf::active_name);
    cors(match conf::read_profile(&name) {
        Ok(text) => text.into_response(),
        Err(e) => (StatusCode::NOT_FOUND, e).into_response(),
    })
}

/// PUT /tmux-conf?profile= — 본문을 프로필 파일로. 접속 중인 데몬 적용은 프론트가 세션마다 tmuxConf 로
/// (relay 는 연결을 모아 두지 않는다)
async fn tmux_conf_put(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
    body: String,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    let name = query.get("profile").cloned().unwrap_or_else(conf::active_name);
    // WHY: default 프로필 거부는 409 — 서버가 고장난 것이 아니라 읽기 전용 자원을 고치려 한
    //      요청이라, 500 은 원인을 오해하게 만든다 (ticket check-tmux-conf-broken). 403 을 쓰지
    //      않는 것은 이 relay 에서 403 이 이미 인증 거부 하나를 뜻하기 때문이다. 나머지 Err 는
    //      실제 쓰기 실패라 500 그대로. 프론트는 상태 코드와 본문을 그대로 오류 문구로 쓴다
    //      (configfiles.writeConfig) — 이 변경에 프론트 수정은 없다
    cors(match conf::write_profile(&name, &body) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) if name == conf::DEFAULT => (StatusCode::CONFLICT, e).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    })
}

/// GET /tmux-conf/profiles — 프로필 목록·active·실제 경로 (사이드바 폼과 탭 툴팁)
async fn tmux_profiles_get(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    cors(match conf::list() {
        Ok(l) => Json(l).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    })
}

/// POST /tmux-conf/profiles?op=&name=&from= — 프로필 create·clone·delete·select. 인자는 쿼리로
/// (preflight 회피 — /ssh/state 와 같은 이유). 응답은 갱신된 목록
async fn tmux_profiles_post(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    let arg = |k: &str| query.get(k).map(String::as_str).unwrap_or("");
    cors(match conf::update(arg("op"), arg("name"), arg("from")) {
        Ok(l) => Json(l).into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, e).into_response(),
    })
}

/// GET /ssh-config — 이 머신의 ~/.ssh/config 내용 (없으면 빈 문자열)
async fn ssh_config_get(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    cors(match conf::read_ssh_config() {
        Ok(text) => text.into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    })
}

/// PUT /ssh-config — 본문으로 통째 교체. 호스트 목록 갱신은 프론트가 /ssh/hosts 를 다시 읽는다
async fn ssh_config_put(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
    body: String,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    cors(match conf::write_ssh_config(&body) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    })
}

/// GET /settings — 이 머신의 사용자 설정 settings.json 원문 (없으면 `{}`, ticket user-settings)
async fn settings_get(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    cors(match conf::read_settings() {
        Ok(text) => text.into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    })
}

/// PUT /settings — 본문으로 통째 교체. 내용 해석은 프론트 몫 (relay 는 파일 IO 만)
async fn settings_put(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
    body: String,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    cors(match conf::write_settings(&body) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    })
}

/// GET /request-rules — 이 머신의 창 요청 허용 규칙 request-rules.json 원문 (없으면 빈 본문, ticket front-request-gate)
async fn request_rules_get(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    cors(match conf::read_request_rules() {
        Ok(text) => text.into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    })
}

/// PUT /request-rules — 본문으로 통째 교체. 내용 해석은 프론트 몫 (relay 는 파일 IO 만)
async fn request_rules_put(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
    body: String,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    cors(match conf::write_request_rules(&body) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    })
}

/// GET /plugins?dev=<JSON 문자열 배열> — 설치 폴더 + 개발 폴더의 플러그인 목록 (매니페스트 원문·mtime, ticket plugin-core).
/// 해석은 프론트 model/plugin 몫. `host=<ssh host>` 면 그 원격 머신의 설치 폴더 목록 (dir 은 원격 절대 경로, ssh 실패는 502)
async fn plugins_get(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    // host 가 있으면 그 원격 머신의 설치 폴더 (ticket plugin-placement-local-remote — workspace 플러그인), 개발 폴더는 이 PC 만
    if let Some(host) = remote_host(&query) {
        return cors(match rplugins::list(host).await {
            Ok(l) => Json(l).into_response(),
            Err(e) => (StatusCode::BAD_GATEWAY, e).into_response(),
        });
    }
    let dev: Vec<String> = query.get("dev").and_then(|s| serde_json::from_str(s).ok()).unwrap_or_default();
    cors(Json(conf::list_plugins(&dev)).into_response())
}

/// 플러그인 요청의 대상 머신 — `host` 가 있으면 그 ssh 원격 (ticket plugin-placement-local-remote), 없거나 비면 이 PC
fn remote_host(query: &std::collections::HashMap<String, String>) -> Option<&str> {
    query.get("host").map(String::as_str).filter(|h| !h.is_empty())
}

/// 출처 설치·업데이트·확인의 자리 — host 가 있으면 그 원격의 설치 폴더
fn source_target(query: &std::collections::HashMap<String, String>) -> source::Target {
    remote_host(query).map_or(source::Target::Here, |h| source::Target::Remote(h.to_string()))
}

/// POST /plugins/uninstall?name=<폴더 이름> — 설치본 폴더 삭제 (외부 출처 설치본과 예전 동봉 설치본만, conf::uninstall_plugin). `host=<ssh host>` 면
/// 그 원격의 설치본 (원격 설치 폴더의 것은 다 지운다, rplugins::uninstall)
async fn plugin_uninstall_post(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    let Some(name) = query.get("name") else {
        return cors((StatusCode::BAD_REQUEST, "name 필요").into_response());
    };
    if let Some(host) = remote_host(&query) {
        return cors(match rplugins::uninstall(host, name).await {
            Ok(()) => StatusCode::NO_CONTENT.into_response(),
            Err(e) => (StatusCode::BAD_REQUEST, e).into_response(),
        });
    }
    cors(match conf::uninstall_plugin(name) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, e).into_response(),
    })
}

/// POST /plugins/copy?host=<ssh host>&dir=<이 PC 의 플러그인 폴더 절대 경로> — 이 PC 의 설치본(또는 개발 폴더)을 그 원격의 설치 폴더에
/// 복사한다 (Install on <원격>, ticket plugin-placement-local-remote — rplugins::copy). 응답은 /plugins/fetch 와 같은 NDJSON — 진행
/// {"phase":"upload"} 뒤 마지막 줄 {"ok":true,"id"} 또는 {"error"}. 설치·업데이트와 한 번에 하나 (409). 인증·CORS 는 /ssh/* 와 같다
async fn plugin_copy_post(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    let (Some(host), Some(dir)) = (remote_host(&query), query.get("dir")) else {
        return cors((StatusCode::BAD_REQUEST, "host·dir 필요").into_response());
    };
    let Some(op) = source::begin_op() else {
        return cors((StatusCode::CONFLICT, "다른 플러그인 설치·업데이트가 진행 중입니다. 끝난 뒤 다시 시도하세요").into_response());
    };
    let (host, dir) = (host.to_string(), std::path::PathBuf::from(dir));
    let (tx, rx) = tokio::sync::mpsc::channel::<String>(16);
    tokio::spawn(async move {
        let _op = op;
        let last = match rplugins::copy(&host, &dir, &tx).await {
            Ok(mut v) => {
                v["ok"] = json!(true);
                v
            }
            Err(e) => {
                eprintln!("backend: ssh {host} — 플러그인 복사 실패 {}: {e}", dir.display());
                json!({ "error": e })
            }
        };
        let _ = tx.send(format!("{last}\n")).await;
    });
    ndjson(rx)
}

/// POST /plugins/fetch?dir=<플러그인 폴더 절대 경로>&sub=<하위 폴더>&url=<http(s)> — url 의 zip 을 받아 dir/sub 에 푼다 (ticket
/// plugin-fetch-deploy, api.folder.fetch — fetch.rs). 응답은 application/x-ndjson 스트림: 진행 줄 {"phase":"download"|"extract",
/// "done","total"} 들 뒤 마지막 줄 {"ok":true,"manifest"} 또는 {"error"}. 시작 전 거부는 400(인자·sub 형식·plugin.json 없는 dir)과
/// 409(같은 dir/sub 를 받는 중). 요청이 끊기면 받기도 멈춘다. 인자는 쿼리로(preflight 없음). 인증·CORS 는 /ssh/* 와 같다.
/// host 가 있으면 dir 은 그 원격의 플러그인 폴더다 — 원격이 curl·unzip 으로 직접 받고, 도구가 없거나 원격이 인터넷에 닿지 않거나
/// via=local 이면 이 PC 가 받아 풀어 tar 로 넘긴다 (진행 {"phase":"upload"} 가 더해진다, ticket plugin-placement-local-remote — rplugins.rs)
async fn plugin_fetch_post(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    let (Some(dir), Some(sub), Some(url)) = (query.get("dir"), query.get("sub"), query.get("url")) else {
        return cors((StatusCode::BAD_REQUEST, "dir·sub·url 필요").into_response());
    };
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return cors((StatusCode::BAD_REQUEST, format!("http(s) 주소가 아니다: {url}")).into_response());
    }
    let busy = || cors((StatusCode::CONFLICT, format!("{sub} 를 다른 창에서 이미 받는 중입니다. 끝난 뒤 다시 시도하세요")).into_response());
    // 원격 설치본(host)은 원격이 직접 받고, 안 되면(또는 via=local) 이 PC 가 받아 넘긴다 (ticket plugin-placement-local-remote)
    if let Some(host) = remote_host(&query) {
        let job = match rplugins::begin(host, dir, sub) {
            Ok(j) => j,
            Err(fetch::Refuse::Bad(e)) => return cors((StatusCode::BAD_REQUEST, e).into_response()),
            Err(fetch::Refuse::Busy) => return busy(),
        };
        let (tx, rx) = tokio::sync::mpsc::channel::<String>(16);
        tokio::spawn(rplugins::run_fetch(job, url.clone(), query.get("via").is_some_and(|v| v == "local"), tx));
        return ndjson(rx);
    }
    let job = match fetch::begin(dir, sub) {
        Ok(j) => j,
        Err(fetch::Refuse::Bad(e)) => return cors((StatusCode::BAD_REQUEST, e).into_response()),
        Err(fetch::Refuse::Busy) => return busy(),
    };
    let (tx, rx) = tokio::sync::mpsc::channel::<String>(16);
    tokio::spawn(fetch::run(job, url.clone(), tx));
    ndjson(rx)
}

/// POST /runtime/node?version=&os=&arch=&dir=&name=[&host=][&via=local] — 세션 머신에 플러그인 main 런타임의 node 를 놓는다 (ticket
/// plugin-main-renderer 2단계, noderun.rs). 데몬이 node 를 못 찾으면 메인 창에 `$node` 를 보내고 창이 부른다 — 인자는 그 데몬이 준 것
/// (판·OS·아키텍처·놓을 자리·배포 이름). 주소는 판·OS·아키텍처로 만든 nodejs.org 공식 배포본뿐이다. 응답은 /plugins/fetch 와 같은 NDJSON.
/// 같은 자리를 받는 중이면 409
async fn runtime_node_post(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    let q = |k: &str| query.get(k).map_or("", String::as_str);
    let dist = match noderun::Dist::new(q("version"), q("os"), q("arch")) {
        Ok(d) => d,
        Err(e) => return cors((StatusCode::BAD_REQUEST, e).into_response()),
    };
    if q("name") != dist.name {
        return cors((StatusCode::BAD_REQUEST, format!("배포 이름이 맞지 않는다: {} (기대 {})", q("name"), dist.name)).into_response());
    }
    let host = remote_host(&query).map(str::to_string);
    let dir = q("dir").to_string();
    if let Err(e) = noderun::check_dir(&dir, host.is_some()) {
        return cors((StatusCode::BAD_REQUEST, e).into_response());
    }
    let spot = match &host {
        Some(h) => rplugins::spot(h, &format!(".node/{}", dist.name)),
        None => std::path::PathBuf::from(&dir).join(&dist.name),
    };
    let Some(claim) = fetch::claim(&spot) else {
        return cors((StatusCode::CONFLICT, "다른 창이 이미 node 를 받는 중입니다. 끝난 뒤 다시 시도하세요").into_response());
    };
    let this_pc = q("via") == "local";
    let (tx, rx) = tokio::sync::mpsc::channel::<String>(16);
    tokio::spawn(async move {
        let _claim = claim;
        noderun::run(host, dir, dist, this_pc, tx).await;
    });
    ndjson(rx)
}

/// 작업 태스크가 보내는 줄들을 application/x-ndjson 스트림 응답으로 (/plugins/fetch·/plugins/<출처>/install·update)
fn ndjson(rx: tokio::sync::mpsc::Receiver<String>) -> Response {
    let lines = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|l| (Ok::<_, std::convert::Infallible>(l), rx))
    });
    let mut resp = cors(axum::body::Body::from_stream(lines).into_response());
    let h = resp.headers_mut();
    h.insert(axum::http::header::CONTENT_TYPE, axum::http::HeaderValue::from_static("application/x-ndjson"));
    h.insert(axum::http::header::CACHE_CONTROL, axum::http::HeaderValue::from_static("no-cache"));
    resp
}

/// 경로의 출처 이름 → source::Kind — 모르는 출처는 404
fn source_kind(name: &str) -> Result<source::Kind, Response> {
    source::Kind::from_name(name).ok_or_else(|| cors((StatusCode::NOT_FOUND, format!("모르는 플러그인 출처: {name}")).into_response()))
}

/// 설치·업데이트 공통 — 다른 설치·업데이트가 도는 중이면 409, 시작 전 거부는 400, 아니면 source::run 을 띄워 NDJSON 으로
async fn source_job(job: impl std::future::Future<Output = Result<source::Job, String>>) -> Response {
    let Some(op) = source::begin_op() else {
        return cors((StatusCode::CONFLICT, "다른 플러그인 설치·업데이트가 진행 중입니다. 끝난 뒤 다시 시도하세요").into_response());
    };
    let job = match job.await {
        Ok(j) => j,
        Err(e) => return cors((StatusCode::BAD_REQUEST, e).into_response()),
    };
    let (tx, rx) = tokio::sync::mpsc::channel::<String>(16);
    tokio::spawn(source::run(op, job, tx));
    ndjson(rx)
}

/// GET /plugins/market/list?src=<마켓플레이스> → market::Market JSON — Plugins 뷰 Marketplace 절의 목록 (ticket plugin-marketplace-source).
/// src 는 `github:owner/repo[@ref]` 또는 `local:/절대경로[@ref]`. 저장소·목록을 읽지 못하면 502 + 사유
async fn plugin_market_list_get(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    cors(match market::list_cached(query.get("src").map_or("", String::as_str), query.get("cached").is_some_and(|v| v == "1")).await {
        Ok(m) => Json(m).into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, e).into_response(),
    })
}

/// GET /plugins/<출처>/lookup?q=<검색어> → source::Found JSON — Plugins 뷰 검색의 출처 결과 (github: GitHub repo, local: 호스트 git
/// 저장소, remote: ssh 원격 git 저장소). 검색어가 그 출처로 읽히고 저장소와 그 ref 의 plugin.json 이 있을 때만 200, 아니면 404 (결과
/// 없음). 출처 조회 실패(접속·git)는 502 + 사유 — remote 는 없는 폴더·ref·plugin.json 도 사유로 (remote.rs lookup)
async fn plugin_source_lookup_get(
    State(app): State<App>,
    axum::extract::Path(name): axum::extract::Path<String>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    let kind = match source_kind(&name) {
        Ok(k) => k,
        Err(r) => return r,
    };
    cors(match kind.lookup(query.get("q").map_or("", String::as_str)).await {
        Ok(Some(found)) => Json(found).into_response(),
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, e).into_response(),
    })
}

/// POST /plugins/<출처>/install?src=<그 출처의 설치 인자> — 저장소의 소스 폴더를 받아 config_dir/plugins/<plugin.json id>/ 에 둔다
/// (source.rs). github 는 `[github:]owner/repo[/하위 경로][@ref]` 또는 github.com URL(ref 가 없으면 최신 release 태그, 없으면 기본
/// 브랜치), local 은 `local:<절대 경로>[@ref]`(ref 가 없으면 HEAD), remote 는 `remote:ssh://<host>/<절대 경로>[@ref]`(local 과 같은 규칙을
/// 원격에서). 같은 출처의 설치본이 이미 있으면 업데이트와 같이 갈아 끼운다
/// (플러그인이 만든 항목은 남김). 응답은 /plugins/fetch 와 같은 NDJSON — 진행 {"phase":"resolve"|"archive"|"download"|"extract"} 뒤 마지막
/// 줄 {"ok":true,"id","resolved","commit"} 또는 {"error"}. 시작 전 거부는 400(src 형식)·404(모르는 출처)·409(다른 설치·업데이트 중).
/// 인자는 쿼리로(preflight 없음). 인증·CORS 는 /ssh/* 와 같다
async fn plugin_source_install_post(
    State(app): State<App>,
    axum::extract::Path(name): axum::extract::Path<String>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    let kind = match source_kind(&name) {
        Ok(k) => k,
        Err(r) => return r,
    };
    let src = query.get("src").cloned().unwrap_or_default();
    let at = source_target(&query);
    source_job(async move { kind.parse(&src).await.map(|s| source::Job::Install(kind, s, at)) }).await
}

/// POST /plugins/<출처>/update?name=<설치본 폴더 이름> — 기록된 출처(repo·ref·path)를 다시 해석해 커밋이 바뀌었으면 받아 갈아 끼운다.
/// 같으면 받지 않고 마지막 줄에 "unchanged":true. 응답은 install 과 같다. 그 출처의 기록이 없거나 그 폴더를 받는 중이면 400
async fn plugin_source_update_post(
    State(app): State<App>,
    axum::extract::Path(name): axum::extract::Path<String>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    let kind = match source_kind(&name) {
        Ok(k) => k,
        Err(r) => return r,
    };
    let folder = query.get("name").cloned().unwrap_or_default();
    let at = source_target(&query);
    source_job(async move { source::begin_update(kind, &folder, at).await }).await
}

/// POST /plugins/<출처>/check?name=<설치본 폴더 이름>(&force=1) → {"record": 출처 기록, "checked": 이번에 출처에 물었는지} — 새 버전
/// 확인. force 가 없으면 출처의 간격(github 6시간, local·remote 매번) 안일 때 기록 그대로 (프론트가 플러그인 로드마다 부른다). 출처 실패는
/// record.checkError
async fn plugin_source_check_post(
    State(app): State<App>,
    axum::extract::Path(name): axum::extract::Path<String>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    let kind = match source_kind(&name) {
        Ok(k) => k,
        Err(r) => return r,
    };
    let folder = query.get("name").cloned().unwrap_or_default();
    cors(match source::check(kind, &folder, query.get("force").is_some_and(|f| f == "1"), source_target(&query)).await {
        Ok((record, checked)) => Json(json!({ "record": record, "checked": checked })).into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, e).into_response(),
    })
}

/// GET /plugins/platform(?host=<ssh host>) → {"os","arch"} — 데몬 머신의 OS·아키텍처 (ticket plugin-fetch-deploy, api.platform).
/// host 가 없으면 이 relay 머신(로컬 세션의 데몬 머신), 있으면 원격 uname (통로를 열 때 읽은 값 — 데몬 바이너리 선택과 같은 정규화,
/// std::env::consts 표기). ssh 실패는 502. 인증·CORS 는 /ssh/* 와 같다
async fn plugin_platform_get(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    cors(match query.get("host").filter(|h| !h.is_empty()) {
        None => Json(json!({ "os": std::env::consts::OS, "arch": std::env::consts::ARCH })).into_response(),
        Some(host) => match tunnel::get(host).await.map(|t| t.info.clone()) {
            Ok(i) => Json(json!({ "os": i.os, "arch": i.arch })).into_response(),
            Err(e) => (StatusCode::BAD_GATEWAY, e).into_response(),
        },
    })
}

/// 포워드 요청의 ssh host — 세션이 원격일 때만. Registry(Tauri 앱)는 등록 세션의 root 에서, Fixed(bin)는
/// /ws 와 같은 ?folder= 의 ssh:// 표기에서 (bin 은 root 를 세션 단위로 들지 않는다 — 웹 모드는 이번 범위 밖이라
/// 프론트가 부르지 않지만 검증 스크립트·curl 이 같은 인자로 확인한다). 로컬 세션은 None → 400
fn forward_ssh_host(app: &App, query: &std::collections::HashMap<String, String>, session: &str) -> Option<String> {
    match (&app.roots, query.get("folder").filter(|f| !f.is_empty())) {
        (SessionRoots::Fixed(_), Some(folder)) => ssh::parse_remote(folder).map(|(h, _)| h),
        _ => match app.roots.resolve(Some(session)).map(to_target)? {
            Target::Remote { host, .. } => Some(host),
            Target::Local(_) => None,
        },
    }
}

/// 포워드 인자 (session·host·port) — 셋 다 있어야 하고 port 는 u16. 실패는 400 사유
fn forward_args(query: &std::collections::HashMap<String, String>) -> Result<(&str, &str, u16), &'static str> {
    let session = query.get("session").map(String::as_str).filter(|s| !s.is_empty()).ok_or("session 필요")?;
    let host = query.get("host").map(String::as_str).filter(|s| !s.is_empty()).ok_or("host 필요")?;
    let port = query.get("port").and_then(|p| p.parse::<u16>().ok()).filter(|p| *p != 0).ok_or("port 필요 (1..65535)")?;
    Ok((session, host, port))
}

/// POST /forward?session=&host=&port=(&folder=) → {"port": N, "url": "http://127.0.0.1:N/"} (ticket remote-port-forward).
/// 세션이 원격이면 `ssh -N -L 127.0.0.1:N:host:port <ssh host>` 를 띄우거나 같은 키의 기존 포워드를 공유한다
/// (forward::Forwards). 대상 host 는 원격 sshd 가 해석 — localhost 든 내부망 주소든 그대로. 로컬 세션은 400,
/// ssh 실패는 502 + 사유. 인자는 쿼리로(preflight 없음), 인증·CORS 는 /ssh/* 와 같다. 데몬 와이어 밖
async fn forward_post(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    let (session, host, port) = match forward_args(&query) {
        Ok(a) => a,
        Err(e) => return cors((StatusCode::BAD_REQUEST, e).into_response()),
    };
    let Some(ssh_host) = forward_ssh_host(&app, &query, session) else {
        return cors((StatusCode::BAD_REQUEST, "원격 세션이 아니다 — 포워드 대상이 없다").into_response());
    };
    // Minimal 세션의 포워드는 후속 ticket — 통로(헬퍼)를 올리지 않는 접속이다 (와이어 v54)
    if session_mode_of(session).as_deref() == Some("minimal") {
        return cors((StatusCode::BAD_REQUEST, "Minimal 세션에서는 포트 포워드를 쓸 수 없다").into_response());
    }
    cors(match app.forwards.open(session, &ssh_host, host, port).await {
        Ok(p) => Json(json!({ "port": p, "url": format!("http://127.0.0.1:{p}/") })).into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, e).into_response(),
    })
}

/// POST /forward/close?session=&host=&port= — 참조 하나 반납, 마지막이면 ssh 종료. 모르는 키(이미 /ws 종료로
/// 거둔 것)는 그냥 204. 탭 닫힘·토글 끔·재접속 직전에 프론트가 부른다
async fn forward_close_post(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    let (session, host, port) = match forward_args(&query) {
        Ok(a) => a,
        Err(e) => return cors((StatusCode::BAD_REQUEST, e).into_response()),
    };
    app.forwards.close(session, host, port);
    cors(StatusCode::NO_CONTENT.into_response())
}

/// POST /svc/open?session=&plugin=&service=&unit=&owner=&keys=&reuse= → {"path": "/svc/<토큰>/"} (ticket plugin-service-web). 그 세션의
/// 서비스 웹 입구 토큰을 새로 발급한다 (매번 새 무작위). reuse 는 직전 토큰 — 살아 있고 같은 세션·같은 좌표면 그것을 돌려준다
/// (ticket app-ws-reconnect-blip). 인증·CORS 는 /forward 와 같다. 토큰은 로그에 찍지 않는다.
/// keys 는 우선 키 {chords, codeKeys} JSON — 있으면 그 토큰의 문서에 키 전달 스크립트를 넣는다 (ticket plugin-focus-shortcuts-lost)
async fn svc_open_post(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    let arg = |k: &str| query.get(k).filter(|v| !v.is_empty());
    let (Some(session), Some(plugin), Some(service)) = (arg("session"), arg("plugin"), arg("service")) else {
        return cors((StatusCode::BAD_REQUEST, "session·plugin·service 필요").into_response());
    };
    let mut coords = json!({"plugin": plugin, "service": service});
    for k in ["unit", "owner"] {
        if let Some(v) = arg(k) {
            coords[k] = json!(v);
        }
    }
    let keys = arg("keys").and_then(|k| serde_json::from_str::<serde_json::Value>(k).ok()).filter(|v| v.is_object()).map(|v| v.to_string());
    cors(match app.svc.open(session, coords, keys, arg("reuse").map(String::as_str)) {
        Ok(t) => Json(json!({ "path": format!("/svc/{t}/") })).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    })
}

/// POST /svc/close?token= — 토큰 폐기 (프론트 서비스 연결 close — card 제거·detach). 모르는 토큰은 그냥 204
async fn svc_close_post(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    if let Some(t) = query.get("token") {
        app.svc.close(t);
    }
    cors(StatusCode::NO_CONTENT.into_response())
}

/// /svc/<토큰> — 끝 / 를 붙여 돌려보낸다 (서비스 웹의 상대 경로가 토큰 아래로 풀리게)
async fn svc_bare(axum::extract::Path(token): axum::extract::Path<String>) -> Response {
    axum::response::Redirect::temporary(&format!("/svc/{token}/")).into_response()
}

/// /svc/<토큰>/ — 서비스 웹의 루트. 경로의 토큰이 자격이라 authed 를 거치지 않는다 (svc 모듈 머리말)
async fn svc_root(State(app): State<App>, axum::extract::Path(token): axum::extract::Path<String>, req: axum::extract::Request) -> Response {
    svc::proxy(app.svc.clone(), token, String::new(), req).await
}

/// /svc/<토큰>/<나머지> — 서비스 웹으로 프록시 (HTTP·WebSocket)
async fn svc_handler(
    State(app): State<App>,
    axum::extract::Path((token, rest)): axum::extract::Path<(String, String)>,
    req: axum::extract::Request,
) -> Response {
    svc::proxy(app.svc.clone(), token, rest, req).await
}

/// GET /plugins/file?dir=<절대 경로>&path=<상대 경로> — 플러그인 파일 하나 (main.js·css). 프론트가 동적 import 하므로
/// 모듈 응답에 CORS(앱은 tauri.localhost 오리진)와 no-cache(개발 폴더 재로드는 ?v=mtime 으로 갈라 받는다)가 필요하다.
/// `host=<ssh host>` 면 그 원격의 파일 (ssh, 실패는 502)
async fn plugin_file_get(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    let (Some(dir), Some(rel)) = (query.get("dir"), query.get("path")) else {
        return cors((StatusCode::BAD_REQUEST, "dir·path 필요").into_response());
    };
    // 원격 설치본(host)은 ssh 로 읽는다 — v(버전 표식)가 있으면 relay 가 캐시한다 (ticket plugin-placement-local-remote)
    let body = if let Some(host) = remote_host(&query) {
        match rplugins::read_file(host, dir, rel, query.get("v").map(String::as_str)).await {
            Ok(Some(b)) => b,
            Ok(None) => return cors(StatusCode::NOT_FOUND.into_response()),
            Err(e) => return cors((StatusCode::BAD_GATEWAY, e).into_response()),
        }
    } else {
        let p = match conf::plugin_file_path(dir, rel) {
            Ok(p) => p,
            Err(e) => return cors((StatusCode::BAD_REQUEST, e).into_response()),
        };
        match std::fs::read(&p) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return cors(StatusCode::NOT_FOUND.into_response()),
            Err(e) => return cors((StatusCode::INTERNAL_SERVER_ERROR, format!("{}: {e}", p.display())).into_response()),
        }
    };
    let ct = match std::path::Path::new(rel).extension().and_then(|e| e.to_str()) {
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("html") => "text/html; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        _ => "application/octet-stream",
    };
    let mut resp = cors(body.into_response());
    let h = resp.headers_mut();
    h.insert(axum::http::header::CONTENT_TYPE, axum::http::HeaderValue::from_static(ct));
    h.insert(axum::http::header::CACHE_CONTROL, axum::http::HeaderValue::from_static("no-cache"));
    resp
}

/// GET /plugin-storage?id= — 플러그인 storage 원문 (없으면 `{}`)
async fn plugin_storage_get(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    let id = query.get("id").cloned().unwrap_or_default();
    cors(match conf::read_plugin_storage(&id) {
        Ok(text) => text.into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, e).into_response(),
    })
}

/// PUT /plugin-storage?id= — 본문으로 통째 교체
async fn plugin_storage_put(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
    body: String,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    let id = query.get("id").cloned().unwrap_or_default();
    cors(match conf::write_plugin_storage(&id, &body) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, e).into_response(),
    })
}

/// OPTIONS /tmux-conf·/ssh-config·/settings — PUT 의 CORS preflight 응답. Tauri 앱은 프론트 오리진(tauri.localhost)과
/// relay 가 달라 PUT 앞에 브라우저가 OPTIONS 를 먼저 보내는데, 종전에는 405 라 저장이 "Failed to
/// fetch" 로 실패했다 (웹 모드는 같은 오리진이라 드러나지 않았다 — ticket relay-conn-fixes).
/// 이 파일의 다른 끝점은 쿼리 인자·text/plain 본문으로 preflight 자체를 피하지만, 이 둘은
/// PUT 의미(본문 = 파일 전체 교체)를 유지하는 쪽을 택했다.
/// 인증은 하지 않는다 — preflight 는 메타데이터 응답일 뿐이고 실제 PUT 이 authed 를 거친다
async fn conf_options() -> Response {
    let mut resp = cors(StatusCode::NO_CONTENT.into_response());
    let h = resp.headers_mut();
    h.insert("access-control-allow-methods", axum::http::HeaderValue::from_static("GET, PUT"));
    h.insert("access-control-allow-headers", axum::http::HeaderValue::from_static("content-type"));
    resp
}

/// 로컬 데몬 바이너리 — 내 OS·아키텍처용 (daemon_bin_for). bin 의 `--demo` 가 감시 프로세스(`--demo-guard`)로도 띄운다
pub fn daemon_bin_path() -> Result<PathBuf, String> {
    daemon_bin_for(std::env::consts::OS, std::env::consts::ARCH)
}

fn spawn_daemon() -> Result<(), String> {
    let bin = daemon_bin_path()?;
    let mut cmd = std::process::Command::new(&bin);
    // 프로세스 그룹 분리 — 백엔드 터미널의 Ctrl+C 가 데몬까지 죽이지 않게.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
    // CREATE_NO_WINDOW(0x08000000) | CREATE_NEW_PROCESS_GROUP(0x200) — 콘솔 창 없이 뜬다.
    // 초기에는 CREATE_NEW_CONSOLE 로 데몬이 자기 창을 갖게 했다 ("창이 있다 = 데몬이 살아
    // 있다", 로그도 창으로) — 지금은 로그가 daemon.log 로 가고 좀비 정리(--clean)도 있어
    // 앱마다 딸려 뜨는 콘솔 창이 마찰일 뿐이라 사용자 결정으로 없앴다 (2026-09-07,
    // daemon-no-console-window). 콘솔이 없으니 Ctrl+C 전파 자체가 없지만 그룹 분리는 남긴다.
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x0800_0000 | 0x0000_0200);
    // stdout 은 null, stderr 는 daemon.log (실패면 null) — 원격 헬퍼(spawn_self_daemon)·Windows 와
    // 같은 정책이다.
    // WHY: unix 에서도 상속하지 않는다 — 데몬은 그룹이 분리돼 백엔드보다 오래 사는데, relay 를
    //      파이프나 터미널로 띄웠다가 그쪽이 닫히면 상속한 stderr 가 죽은 파이프가 된다. 그 뒤
    //      진단을 eprintln 하는 순간 EPIPE 로 panic 한다 (listTerminals 가 그 자리 — ticket
    //      relay-daemon-stdio-inherit 2026-09-15). 개발 중 로그는 백엔드 터미널 대신
    //      `tail -f ~/.cache/<SLUG>/daemon.log` 로 본다.
    cmd.stdout(std::process::Stdio::null());
    cmd.stderr(
        superlite_common::daemon_log_file().map_or_else(std::process::Stdio::null, std::process::Stdio::from),
    );
    let mut child = cmd.spawn().map_err(|e| format!("데몬 spawn 실패 {}: {e}", bin.display()))?;
    // 좀비 방지 — 이미 데몬이 있어 즉시 물러난 자식도 회수해야 한다
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

/// 백엔드 수명 내내 데몬에 제어 연결을 유지하며 30초마다 ping. 끊기면 재기동·재접속.
async fn control_loop() {
    let mut next = tokio::time::Instant::now();
    loop {
        // 접속 즉시 끊기는 병리 상황(종료 직전 데몬, 소켓 선점 등)에서 스핀 방지
        tokio::time::sleep_until(next).await;
        next = tokio::time::Instant::now() + Duration::from_secs(1);
        let stream = match daemon_conn(true).await {
            Ok(s) => s,
            Err(e) => {
                eprintln!("backend: {e} — 5초 후 재시도");
                tokio::time::sleep(Duration::from_secs(5)).await;
                continue;
            }
        };
        let (read_half, mut write_half) = tokio::io::split(stream);
        let mut lines = BufReader::new(read_half).lines();
        loop {
            tokio::select! {
                _ = tokio::time::sleep(PING_INTERVAL) => {
                    if write_line(&mut write_half, PING_LINE).await.is_err() {
                        break;
                    }
                }
                l = lines.next_line() => match l {
                    Ok(Some(_)) => {} // 제어 연결엔 응답이 없어야 정상 — 오면 버린다
                    _ => break,       // 데몬 사망 → 바깥 루프가 재기동
                },
            }
        }
    }
}

async fn write_line(w: &mut (impl AsyncWrite + Unpin), s: &str) -> std::io::Result<()> {
    w.write_all(s.as_bytes()).await?;
    w.write_all(b"\n").await
}

// ---------------------------------------------------------------- relay

/// GET /auth — 지금 요청이 인증되는가: 204 또는 401. 프론트가 부팅 때 불러 로그인 화면 여부를 정한다.
/// 비밀번호 미설정(로컬)은 Origin 검증만 거쳐 204. 403 이 아니라 401 인 이유: 다른 끝점의 403(거부)과
/// 달리 "비밀번호를 물어라" 는 신호라서
async fn auth_handler(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if authed(&app, &query, &headers) { StatusCode::NO_CONTENT } else { StatusCode::UNAUTHORIZED }.into_response()
}

/// POST /auth/login — 본문(text/plain)이 비밀번호. 일치면 superlite_auth 쿠키(HttpOnly·SameSite=Strict·
/// 1년)를 심고 204, 불일치 403. Secure 는 붙이지 않는다 — LAN·VPN 의 http 가 전제 (TLS 는 범위 밖).
/// 비밀번호 미설정이면 쿠키 없이 204. 로그아웃·만료·해지는 없다 (세션 토큰은 범위 밖) — 비밀번호를
/// 바꾸면 sha256 이 달라져 옛 쿠키가 무효가 된다
async fn auth_login_handler(State(app): State<App>, headers: HeaderMap, body: String) -> Response {
    let Some(password) = &app.password else {
        // 로컬 무인증 — Origin 검증은 그대로 (임의 페이지가 fetch 로 두드려도 얻는 것이 없다)
        return if authed(&app, &Default::default(), &headers) { StatusCode::NO_CONTENT } else { StatusCode::FORBIDDEN }
            .into_response();
    };
    if !token_eq(body.trim_end_matches(['\r', '\n']), password) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let cookie = format!(
        "{AUTH_COOKIE}={}; Path=/; HttpOnly; SameSite=Strict; Max-Age={}",
        app.cookie.as_deref().unwrap_or(""),
        365 * 24 * 3600
    );
    let mut resp = StatusCode::NO_CONTENT.into_response();
    resp.headers_mut().insert("set-cookie", axum::http::HeaderValue::from_str(&cookie).unwrap());
    resp
}

/// 이른 반환 없는 상수시간 비교 — 토큰 대조가 타이밍으로 새지 않게 (길이는 샌다)
fn token_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn sha256_hex(s: &str) -> String {
    format!("{:x}", <sha2::Sha256 as sha2::Digest>::digest(s.as_bytes()))
}

/// 쿠키 헤더에서 이름이 name 인 값 — 없으면 None. 브라우저 형식(`a=1; b=2`)만 다룬다
fn cookie_value<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get_all("cookie")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|kv| kv.trim().split_once('='))
        .find(|(k, _)| *k == name)
        .map(|(_, v)| v)
}

const AUTH_COOKIE: &str = "superlite_auth";

/// /ws·/nvim·HTTP API 가 공유하는 접속 인증 — 통과 = 워크스페이스(터미널 포함) 접근 권한.
/// 비밀번호가 설정돼 있으면 일치가 곧 인증이다 — Tauri webview(tauri://·http://tauri.localhost)처럼 Origin 이
/// Host 와 다를 수밖에 없는 정당한 클라이언트가 이 경로로 들어오므로 여기서는 Origin 을 보지 않는다.
/// 쿠키로 들어온 요청의 Origin 은 cookie_origin_guard 가 라우트 앞에서 따로 본다. 전달 경로 셋:
/// - 쿠키 superlite_auth = sha256(비밀번호) — 웹 브라우저. WebSocket 은 헤더를 못 붙이므로 웹의
///   /ws·/nvim 은 이것뿐이다. /auth/login 이 심는다 (ticket web-remote-access)
/// - Authorization: Bearer <비밀번호> — 비브라우저(검증 스크립트·후속 APK 의 fetch)
/// - ?tkn= 쿼리 — Registry(Tauri 앱) 만. 앱은 webview 오리진이 relay 와 달라 쿠키를 못 쓰고, 주입
///   URL 은 주소창·히스토리에 남지 않는다. 단독 bin(Fixed) 은 거부 — 비밀이 URL·북마크에 남던 경로를 닫는다
fn authed(app: &App, query: &std::collections::HashMap<String, String>, headers: &HeaderMap) -> bool {
    if app.password.is_some() {
        return cookie_ok(app, headers) || explicit_ok(app, query, headers);
    }
    // WHY: WS 는 CORS 밖 — Origin 검증이 없으면 사용자가 방문한 임의의 웹페이지가
    //      localhost 백엔드에 붙어 셸을 얻는다. 브라우저 요청은 Origin 호스트가 Host 와
    //      같아야 하고(같은 오리진·vite 프록시 모두 충족), 비브라우저(체크 스크립트)는
    //      Origin 이 없어 통과한다.
    origin_is_host(headers).unwrap_or(true)
}

/// superlite_auth 쿠키가 맞는가 — 비밀번호 미설정이면 항상 false
fn cookie_ok(app: &App, headers: &HeaderMap) -> bool {
    app.cookie.as_deref().is_some_and(|want| cookie_value(headers, AUTH_COOKIE).is_some_and(|c| token_eq(c, want)))
}

/// 요청이 스스로 실어 온 자격(Bearer, Registry 의 ?tkn=)이 맞는가 — 브라우저가 알아서 붙이는 쿠키와 달리
/// 비밀을 아는 쪽만 만들 수 있어 CSRF 대상이 아니다
fn explicit_ok(app: &App, query: &std::collections::HashMap<String, String>, headers: &HeaderMap) -> bool {
    let Some(password) = &app.password else { return false };
    headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .is_some_and(|t| token_eq(t, password))
        || matches!(app.roots, SessionRoots::Registry(_)) && query.get("tkn").is_some_and(|t| token_eq(t, password))
}

/// Origin 호스트(포트 포함)가 Host 와 같은가 — Origin 헤더가 없으면 None
fn origin_is_host(headers: &HeaderMap) -> Option<bool> {
    let origin = headers.get("origin")?.to_str().ok()?;
    let host = headers.get("host").and_then(|v| v.to_str().ok()).unwrap_or("");
    let origin_host = origin.strip_prefix("http://").or_else(|| origin.strip_prefix("https://"));
    Some(origin_host == Some(host))
}

/// 쿠키만으로 인증되는 요청의 same-origin 관문 — 라우트 전체에 한 번 건다 (ticket relay-csrf-origin-check).
/// WHY: 쿠키는 포트를 구분하지 않고 SameSite=Strict 도 scheme + 등록 도메인 기준이라, 같은 호스트의 다른
///      포트에 뜬 페이지(사용자의 dev 서버 등)가 보내는 form POST 와 WebSocket 에도 쿠키가 실린다 (Chrome 147
///      실측) — 비밀을 몰라도 /daemon/clean 을 부르고 /ws 로 셸을 얻는다. 브라우저는 POST·PUT·WebSocket 에
///      항상 Origin 을 붙이므로 그것이 Host 와 같아야 통과시킨다. Sec-Fetch-Site 는 WebSocket handshake 에
///      실리지 않아 기준이 못 된다. Origin 없는 요청은 GET·HEAD 만 통과 — 브라우저의 same-origin GET 과
///      비브라우저 WS 가 여기 들고, 읽기는 교차 오리진에서 응답을 볼 수 없다 (cors 의 '*' 는 쿠키 실린 요청에
///      무효). Bearer·?tkn= 은 explicit_ok 로 면제 — Tauri 앱(오리진 tauri.localhost)과 검증 스크립트의 경로다.
///      거부는 비밀번호 없는 모드의 Origin 탈락과 같은 403 이고 /ws 도 소켓을 열지 않는다 (4401 은 "로그인하면
///      된다" 는 신호라 주지 않는다)
async fn cookie_origin_guard(State(app): State<App>, req: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let query = Query::<std::collections::HashMap<String, String>>::try_from_uri(req.uri()).map(|q| q.0).unwrap_or_default();
    let headers = req.headers();
    if cookie_ok(&app, headers) && !explicit_ok(&app, &query, headers) {
        let safe = matches!(*req.method(), axum::http::Method::GET | axum::http::Method::HEAD);
        if !origin_is_host(headers).unwrap_or(safe) {
            return (StatusCode::FORBIDDEN, "cross-origin 요청 거부").into_response();
        }
    }
    next.run(req).await
}

/// /ssh/* 는 Tauri webview(http://tauri.localhost 오리진)가 fetch 로 부른다 — WebSocket 인
/// /ws 와 달리 CORS 대상이라 허용 헤더가 없으면 브라우저가 응답을 버린다 ("Failed to fetch").
/// 접근 통제는 authed(토큰 일치 / Origin=Host)가 이미 하므로 '*' 가 권한을 넓히지 않는다 —
/// 토큰 없는 교차 오리진 요청은 어차피 403 이다. GET + 표준 헤더뿐이라 preflight 도 없다
fn cors(mut resp: Response) -> Response {
    resp.headers_mut()
        .insert("access-control-allow-origin", axum::http::HeaderValue::from_static("*"));
    resp
}

/// 원격 탐색기의 호스트 목록 — 백엔드가 실행된 머신의 ~/.ssh/config (읽기 전용) 에
/// superlite 자체 상태(즐겨찾기·고정·drift·missing)를 합친 것. /ws 를 거치지 않는 백엔드 자체 응답 —
/// 주소·연결은 백엔드 소유라는 결정 (decision/remote-ssh.md 2026-08-31)의 첫 표면이다.
async fn hosts_handler(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    cors(Json(ssh::host_list()).into_response())
}

/// POST /ssh/state?op=&host= — 즐겨찾기·고정·경로 아이템·pane 상태 변경 (fav·unfav·pin·unpin·ack·refresh·
/// set-items·pane·expand). 인자는 쿼리로 — JSON content-type 본문은 CORS preflight(OPTIONS) 를 유발해
/// 라우트가 하나 더 필요해진다. set-items 의 아이템 배열만은 크기 때문에 본문으로 받되 프론트가
/// text/plain 으로 보내 preflight 없이(단순 요청) 들어온다 — 여기서 쿼리 items 자리에 넣는다.
/// 응답은 갱신된 목록 (GET 과 같은 형태) — 프론트가 재조회 없이 갈아끼운다
async fn state_handler(
    State(app): State<App>,
    Query(mut query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
    body: String,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    if !body.is_empty() {
        query.insert("items".into(), body);
    }
    let op = query.get("op").map(String::as_str).unwrap_or("");
    cors(match ssh::update_state(op, &query) {
        Ok(list) => Json(list).into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, e).into_response(),
    })
}

/// POST /daemon/clean?host= — 문제 데몬 정리 (`superlite-daemon --clean`). host 가 없으면
/// 로컬 데몬 바이너리를 직접, 있으면 ssh 로 원격에서 실행한다. 프론트가 "데몬 기동 실패"
/// 뒤 사용자 승인을 받은 경우에만 부른다 — 자동으로 부르는 곳은 없다 (사용자 결정
/// 2026-09-04: 강제 종료는 명시적 승인 하에서만). 응답 본문은 --clean 의 stdout 그대로
async fn clean_handler(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    let result = match query.get("host").filter(|h| !h.is_empty()) {
        Some(host) => ssh::clean_remote(host).await,
        None => clean_local().await,
    };
    cors(match result {
        Ok(report) => report.into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, e).into_response(),
    })
}

/// GET /version — 이 백엔드 빌드의 버전·채널(빈 문자열 = stable)·커밋·빌드 시각·daemonBuild(로컬
/// 데몬 빌드 식별 = IPC 주소 키, 부재면 오류 문자열)·로컬 데몬 경로·tmuxBin(이 OS·arch 의 tmux 배치
/// 경로, 프론트 미소비 — 진단용) (JSON). 프론트의 About·시작 페이지가 쓴다. 데몬 와이어(/ws) 밖
/// relay 자체 응답이라 웹·앱이 같은 경로를 탄다 (ticket release-versioning). 데몬 경로는 배치 규칙
/// (daemon_bin_for)의 결과 — 부재면 그 오류 문자열을 그대로 보인다
async fn version_handler(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    let daemon = daemon_bin_path().map(|p| p.display().to_string()).unwrap_or_else(|e| e);
    cors(
        Json(json!({
            "version": superlite_common::VERSION,
            "channel": superlite_common::CHANNEL,
            "commit": superlite_common::COMMIT,
            "builtAt": superlite_common::BUILT_AT,
            "daemonBuild": daemon_build().map(str::to_string).unwrap_or_else(|e| e),
            "daemonBin": daemon,
            "tmuxBin": tmux_bin_for(std::env::consts::OS, std::env::consts::ARCH),
        }))
        .into_response(),
    )
}

/// POST /github/oauth?path=<device/code|oauth/access_token>&<폼 인자…> — GitHub device flow 의
/// 두 끝점(https://github.com/login/<path>)으로 폼 인자를 그대로 전달하고 JSON 응답을 되돌린다
/// (ticket scm-subrepo-credential). 프론트가 직접 부르지 못하는 이유: github.com 의 로그인 끝점은
/// CORS 헤더가 없어 브라우저·webview 가 응답을 버린다. 인자를 본문이 아니라 query 로 받는 이유:
/// 본문 없는 POST 는 단순 요청이라 preflight 가 없다 (/ssh/* 와 같은 cors() 로 충분).
/// 데몬 와이어 밖 relay 자체 응답. 토큰은 응답으로 프론트에만 간다 —
/// relay 는 저장하지 않는다. path 는 둘만 허용 — 임의 GitHub 경로 중계기가 되지 않게
async fn github_oauth_handler(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    let path = match query.get("path").map(String::as_str) {
        Some(p @ ("device/code" | "oauth/access_token")) => p,
        _ => return cors((StatusCode::BAD_REQUEST, "path 는 device/code 또는 oauth/access_token").into_response()),
    };
    // application/x-www-form-urlencoded 본문 — reqwest 의 form 기능(추가 의존) 대신 직접 인코딩
    let form = query
        .iter()
        .filter(|(k, _)| k.as_str() != "tkn" && k.as_str() != "path")
        .map(|(k, v)| format!("{}={}", form_encode(k), form_encode(v)))
        .collect::<Vec<_>>()
        .join("&");
    let res = reqwest::Client::new()
        .post(format!("https://github.com/login/{path}"))
        .header("accept", "application/json")
        .header("content-type", "application/x-www-form-urlencoded")
        .body(form)
        .send()
        .await;
    cors(match res {
        Ok(r) => {
            let status = r.status().as_u16();
            let body = r.text().await.unwrap_or_default();
            (StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY), [("content-type", "application/json")], body)
                .into_response()
        }
        Err(e) => (StatusCode::BAD_GATEWAY, format!("github.com 요청 실패: {e}")).into_response(),
    })
}

/// GET /git/credentials[?host=] — host 없으면 목록 {keychain, items[{host,username,label?,insecure}]}
/// (토큰 없음), 있으면 그 호스트의 {username, secret, label?} 또는 null. git 이 credential get 을 보낼 때
/// 프론트(gitauth)가 부른다 — 토큰은 응답으로 메모리에만 (gitcred 모듈). 인증·CORS 는 /ssh/* 와 같다
async fn git_credentials_get(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    let v = match query.get("host").filter(|h| !h.is_empty()) {
        Some(h) => gitcred::get(h.clone()).await,
        None => gitcred::list().await,
    };
    cors(Json(v).into_response())
}

/// POST /git/credentials?action=set&host=&username=[&label=] (본문 = 토큰, text/plain — 단순 요청이라
/// preflight 없음) / ?action=delete&host=. set 응답 {insecure} — 키체인 부재로 파일에 갔는지
async fn git_credentials_post(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
    body: String,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    let host = query.get("host").cloned().unwrap_or_default();
    if host.is_empty() {
        return cors((StatusCode::BAD_REQUEST, "host 필요").into_response());
    }
    let result = match query.get("action").map(String::as_str) {
        Some("set") => {
            let username = query.get("username").cloned().unwrap_or_default();
            if username.is_empty() || body.is_empty() {
                return cors((StatusCode::BAD_REQUEST, "username·본문(토큰) 필요").into_response());
            }
            gitcred::set(host, username, query.get("label").cloned(), body).await
        }
        Some("delete") => gitcred::delete(host).await.map(|_| json!(null)),
        _ => return cors((StatusCode::BAD_REQUEST, "action 은 set 또는 delete").into_response()),
    };
    cors(match result {
        Ok(v) => Json(v).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    })
}

/// GET /ssh/passwords — 저장한 ssh 비밀번호 목록 {items[{host,prompt,user?,savedAt}]} (비밀번호 없음, sshpass 모듈).
/// 인증·CORS 는 /ssh/* 와 같다. 데몬 와이어 밖
async fn ssh_passwords_get(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    cors(Json(sshpass::list().await).into_response())
}

/// POST /ssh/passwords?action=delete&host=&prompt= — 그 항목을 저장소·목록·메모리 기억에서 지운다. 본문 없는 단순 요청이라 preflight 없음
async fn ssh_passwords_post(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    let (Some("delete"), Some(host), Some(prompt)) = (query.get("action").map(String::as_str), query.get("host"), query.get("prompt")) else {
        return cors((StatusCode::BAD_REQUEST, "action=delete·host·prompt 필요").into_response());
    };
    sshpass::delete(host, prompt).await;
    cors(Json(json!(null)).into_response())
}

/// GET /llm/key — 키 저장 상태 {keychain, stored} (원문 없음)
async fn llm_key_get(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    cors(Json(llm::status().await).into_response())
}

/// POST /llm/key?action=set (본문 = 키, text/plain — preflight 없음) / ?action=delete. set 응답 {stored}
async fn llm_key_post(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
    body: String,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    let result = match query.get("action").map(String::as_str) {
        Some("set") => llm::set_key(body).await,
        Some("delete") => llm::delete_key().await.map(|_| json!(null)),
        _ => return cors((StatusCode::BAD_REQUEST, "action 은 set 또는 delete").into_response()),
    };
    cors(match result {
        Ok(v) => Json(v).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    })
}

/// POST /llm/chat (본문 = {messages} JSON 을 text/plain 으로 — preflight 없음) → 공급자 응답 JSON. 주소·모델은 settings.json
async fn llm_chat_post(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
    body: String,
) -> Response {
    if !authed(&app, &query, &headers) {
        return cors(StatusCode::FORBIDDEN.into_response());
    }
    cors(match llm::chat(&body).await {
        Ok(v) => Json(v).into_response(),
        Err((code, e)) => (StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_GATEWAY), e).into_response(),
    })
}

/// 폼 값 percent-encoding — 비예약 문자(영숫자·-_.~)만 그대로
fn form_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

async fn clean_local() -> Result<String, String> {
    let bin = daemon_bin_path()?;
    let out = tokio::process::Command::new(&bin)
        .arg("--clean")
        .output()
        .await
        .map_err(|e| format!("데몬 정리 실행 실패 {}: {e}", bin.display()))?;
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

async fn ws_handler(
    State(app): State<App>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if !authed(&app, &query, &headers) {
        // WHY: 비밀번호가 걸린 백엔드의 인증 실패는 handshake 403 이 아니라 upgrade 뒤 close
        //      4401 로 알린다 — 브라우저 WS 는 handshake 의 HTTP status 를 앱에 주지 않아 403 이
        //      백엔드 다운과 구분되지 않고, 프론트가 1초 간격 무한 재연결에 빠진 채 사유도 띄우지
        //      못한다 (4403 과 같은 결, ticket ws-auth-reject-reconnect-storm).
        //      비밀번호 미설정일 때의 실패는 Origin 검증 탈락뿐이라 403 을 유지한다 — 정당한
        //      프론트는 겪지 않는 상황이고, 임의 페이지의 CSRF 시도에 소켓을 열어 줄 이유가 없다.
        if app.password.is_none() {
            return StatusCode::FORBIDDEN.into_response();
        }
        return ws.on_upgrade(|sock| async move {
            use futures_util::StreamExt;
            let (mut tx, mut rx) = sock.split();
            close_with(&mut tx, &mut rx, 4401, "unauthorized").await;
        });
    }
    // 세션 id — 데몬이 재접속 시 같은 세션(터미널)을 이어 붙이는 키.
    // 없으면(체크 스크립트) 익명 세션 — 연결과 함께 죽는 종전 동작.
    // 빈 문자열은 익명 취급 — ?session= 만 넘긴 클라이언트들이 "" 키 하나를 공유하지 않게
    let session = query.get("session").cloned().filter(|s| !s.is_empty());
    // 웹 '폴더 열기' — Fixed(bin) 는 ?folder= 절대 경로로 root 를 넘겨받는다 (VS Code web
    // 의 ?folder= 상당). /ws 인증 통과자는 이미 터미널로 셸을 얻으므로 임의 root 가 권한을
    // 넓히지 않는다 — ssh:// 원격도 마찬가지다 (로컬 셸 보유자는 ssh 를 직접 부를 수 있다).
    // Registry(Tauri) 는 무시 — root 결정권은 native 에 남는다.
    let target = match (&app.roots, query.get("folder").filter(|f| !f.is_empty())) {
        (SessionRoots::Fixed(_), Some(folder)) => match ssh::parse_remote(folder) {
            // 원격 경로 검증은 원격 데몬의 attach canonicalize 가 한다 — 여기선 형식만
            Some((host, path)) => Target::Remote { host, path },
            // plain: Windows verbatim 루트는 '/' 와이어 경로·자식 cwd 를 깨뜨린다 (common 참조)
            None => match std::path::Path::new(folder).canonicalize() {
                Ok(p) if p.is_dir() => Target::Local(superlite_common::plain(p)),
                _ => return StatusCode::FORBIDDEN.into_response(),
            },
        },
        // Registry 모드는 미등록·부재·루트 없는 세션을 거부한다 — root 는 등록 시점에
        // native 가 정한 것만.
        // WHY: 거부를 HTTP 403 이 아니라 upgrade 후 close 4403 으로 — 브라우저 WS 는
        //      handshake 실패의 HTTP status 를 노출하지 않아, 403 은 백엔드 다운(재시도
        //      가치 있음)과 구분되지 않고 front 가 1초 간격 무한 재연결에 빠진다.
        //      close code 만이 "재시도 무의미"를 전할 수 있는 통로다.
        _ => match app.roots.resolve(session.as_deref()) {
            Some(root) => to_target(root),
            None => {
                return ws.on_upgrade(|sock| async move {
                    use futures_util::StreamExt;
                    let (mut tx, mut rx) = sock.split();
                    close_with(&mut tx, &mut rx, 4403, "unknown session").await;
                });
            }
        },
    };
    let forwards = app.forwards.clone();
    let svc = app.svc.clone();
    let grace = app.grace;
    ws.on_upgrade(move |sock| relay(sock, target, session, grace, forwards, svc))
}

/// payload 프레임의 상한 — READ_MAX_BYTES(50MB)보다 넉넉한 방어선. 초과는 프레임
/// 오염(동기화 깨짐)으로 보고 연결을 닫는다.
const PAYLOAD_MAX: u32 = 64 * 1024 * 1024;

/// 데몬 IPC 의 다음 프레임 — JSON 줄(Line) 또는 0x00 매직 + 4B BE 길이의 바이너리
/// payload(Bin, 와이어 v6). 첫 바이트로 구분한다 (JSON 줄은 항상 '{').
enum DaemonFrame {
    Line(String),
    Bin(Vec<u8>),
}

/// 데몬 쪽 스트림의 읽기/쓰기 반쪽 — 로컬은 IPC 소켓 split, 원격은 통로 안 스트림의
/// stdout/stdin. 프레이밍은 양쪽 동일하다 (원격 헬퍼는 생 바이트 중계)
type DaemonRead = Box<dyn AsyncRead + Send + Unpin>;
type DaemonWrite = Box<dyn AsyncWrite + Send + Unpin>;

/// 순차 읽기 전용 — select 안에서 쓰면 취소 시 부분 읽기가 유실돼 프레임 동기가 깨진다.
/// (전용 태스크에서만 호출할 것)
async fn read_frame(r: &mut BufReader<DaemonRead>) -> std::io::Result<Option<DaemonFrame>> {
    use tokio::io::AsyncReadExt;
    let mut first = [0u8; 1];
    if r.read_exact(&mut first).await.is_err() {
        return Ok(None); // EOF — 데몬 연결 종료
    }
    if first[0] == 0x00 {
        let len = r.read_u32().await?;
        if len > PAYLOAD_MAX {
            return Err(std::io::Error::other("payload 길이 초과 — 프레임 오염"));
        }
        let mut buf = vec![0u8; len as usize];
        r.read_exact(&mut buf).await?;
        return Ok(Some(DaemonFrame::Bin(buf)));
    }
    let mut line = vec![first[0]];
    r.read_until(b'\n', &mut line).await?;
    if line.last() == Some(&b'\n') {
        line.pop();
    }
    match String::from_utf8(line) {
        Ok(s) => Ok(Some(DaemonFrame::Line(s))),
        Err(_) => Err(std::io::Error::other("비 UTF-8 줄 — 프레임 오염")),
    }
}

/// '이 연결로는 안 된다' 를 close code 로 프론트에 — 4401(인증 필요)·4403(미등록 세션)·4502(접속 실패 + 사유).
/// 코드 없는 close 는 프론트가 재연결(원격은 매번 ssh 재시도)한다. 사유는 WS close
/// 한도(123B) 안에서 문자 경계로 자른다.
/// WHY: Close 를 보낸 뒤 클라이언트의 Close 응답(닫기 핸드셰이크)을 기다린다 — 바로 소켓을
///      drop 하면 Chrome 은 비정상 종료(1006)로 보고해 코드·사유가 유실되고 프론트는 무한
///      재연결에 빠진다 (실측 2026-09-03 — node 클라이언트는 코드를 보여 줘 눈에 안 띄었다)
async fn close_with(
    tx: &mut (impl futures_util::Sink<Message> + Unpin),
    rx: &mut (impl futures_util::Stream<Item = Result<Message, axum::Error>> + Unpin),
    code: u16,
    reason: &str,
) {
    use futures_util::{SinkExt, StreamExt};
    let mut reason = reason.to_string();
    while reason.len() > 120 {
        // 123B 한도 아래 여유 3B — 정확히 채울 이유가 없다
        reason.pop();
    }
    let close = Message::Close(Some(axum::extract::ws::CloseFrame { code, reason: reason.into() }));
    let _ = tx.send(close).await;
    let _ = tokio::time::timeout(Duration::from_secs(2), async {
        while let Some(Ok(m)) = rx.next().await {
            if matches!(m, Message::Close(_)) {
                break;
            }
        }
    })
    .await;
}

/// 프론트 Text 프레임 하나를 데몬에 한 줄로. 생 개행이 든 프레임은 데몬 쪽에서 N개 요청으로
/// 쪼개진다(1:1 불변식 파괴 — JSON.stringify 출력엔 있을 수 없다) — 프로토콜 위반으로 보고
/// false (연결 종료). 쓰기 실패도 false
async fn forward_client_line(w: &mut DaemonWrite, line: &str) -> bool {
    !line.contains('\n') && write_line(w, line).await.is_ok()
}

/// 세션 id → 접속 모드 (와이어 v54, ticket remote-mode-shell) — 이미 열린 세션은 연 때의 모드를 유지한다 (재접속도 같은 모드). 새 세션은
/// remote.json 의 그 원격 머신 설정을 따른다. relay 메모리에만 — 앱을 다시 띄우면 복원되는 세션은 그때의 설정을 따른다.
/// ponytail: 닫힌 세션의 항목을 지우지 않는다 (세션 id 와 낱말 하나뿐이라 작다)
static SESSION_MODES: Mutex<Option<std::collections::HashMap<String, String>>> = Mutex::new(None);

fn session_mode_of(session: &str) -> Option<String> {
    SESSION_MODES.lock().unwrap().as_ref()?.get(session).cloned()
}

/// 이 연결의 접속 모드 — 세션에 적힌 것, 없으면 지금 설정. 적는 것은 attach 가 성공한 뒤(remember_mode)다 — 실패한 세션(4504 등)은
/// 모드를 바꾸고 같은 세션으로 다시 열 수 있어야 한다
fn connect_mode(session: Option<&str>, host: &str) -> String {
    session.and_then(session_mode_of).unwrap_or_else(|| ssh::connect_mode(host))
}

fn remember_mode(session: Option<&str>, mode: &str) {
    if let Some(s) = session {
        SESSION_MODES.lock().unwrap().get_or_insert_with(Default::default).entry(s.to_string()).or_insert_with(|| mode.to_string());
    }
}

/// Minimal 접속 하나 (와이어 v54) — 이 PC 의 `superlite-daemon --minimal` 자식과 이 연결의 질문 통로. 이 연결의 ssh(작업 연결과
/// 터미널마다의 ssh)가 묻는 질문은 이 창에만 간다. drop 하면 자식의 stdin 이 닫혀 스스로 끝나고, 3초 안에 끝나지 않으면 죽인다
struct MinimalConn {
    host: String,
    browse_only: bool,
    child: Option<tokio::process::Child>,
    _conv: askpass::ConvGuard,
    asks: Option<tokio::sync::mpsc::UnboundedReceiver<askpass::Ask>>,
    ssh: serde_json::Value,
}

impl Drop for MinimalConn {
    fn drop(&mut self) {
        let Some(mut child) = self.child.take() else { return };
        tokio::spawn(async move {
            if tokio::time::timeout(Duration::from_secs(3), child.wait()).await.is_err() {
                let _ = child.kill().await;
            }
        });
    }
}

/// Minimal 데몬을 띄운다 — ssh 골격은 이 연결의 질문 통로 안에서 만든다 (askpass::configure 가 창에 묻는 접속으로 본다)
async fn start_minimal(host: String, path: &str) -> Result<(DaemonRead, DaemonWrite, MinimalConn), String> {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    let conv = askpass::ConvGuard::open(&host, tx);
    let skeleton = conv.scope(async { ssh::ssh_skeleton(&host, &ssh::ssh_opts(&host)) }).await;
    let bin = daemon_bin_path()?;
    let mut cmd = tokio::process::Command::new(&bin);
    cmd.arg("--minimal")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW — ssh_cmd 와 같은 이유
    let mut child = cmd.spawn().map_err(|e| format!("Minimal 데몬 spawn 실패 {}: {e}", bin.display()))?;
    let (Some(w), Some(r), Some(err)) = (child.stdin.take(), child.stdout.take(), child.stderr.take()) else {
        return Err("Minimal 데몬 stdio 없음".into());
    };
    // 자식의 로그(ssh stderr 포함)는 백엔드 로그로
    let h = host.clone();
    tokio::spawn(async move {
        let mut lines = BufReader::new(err).lines();
        while let Ok(Some(l)) = lines.next_line().await {
            eprintln!("backend: minimal {h}: {l}");
        }
    });
    let conn = MinimalConn { host, browse_only: path.is_empty(), child: Some(child), _conv: conv, asks: Some(rx), ssh: skeleton };
    Ok((Box::new(r), Box::new(w), conn))
}

/// Minimal 연결의 질문 번호 — 창이 sshAskReply 로 되돌려준다
static ASK_NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

type AskReplies = Arc<Mutex<std::collections::HashMap<u64, tokio::sync::oneshot::Sender<Option<String>>>>>;

/// 질문 하나를 창에 — {"event":"sshAsk",…} (connect_remote 와 같은 꼴)
fn ask_frame(host: &str, a: askpass::Ask, replies: &AskReplies) -> String {
    let id = ASK_NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    replies.lock().unwrap().insert(id, a.reply);
    json!({"event": "sshAsk", "id": id, "host": host, "prompt": a.prompt, "secret": a.secret, "retry": a.retry}).to_string()
}

/// 창의 답 — 기다리던 질문이면 답을 넘기고 sshAskDone 프레임을 돌려준다
fn ask_answer(replies: &AskReplies, id: u64, answer: Option<String>) -> Option<String> {
    let reply = replies.lock().unwrap().remove(&id)?;
    let cancelled = answer.is_none();
    let _ = reply.send(answer);
    Some(json!({"event": "sshAskDone", "id": id, "cancelled": cancelled}).to_string())
}

/// 원격 접속 하나 — 통로는 함께 쓰고 이 연결은 그 안의 스트림 하나다. _enter drop 이 이 원격의 접속 leave (통로 유휴 만료의 기준)
struct RemoteConn {
    _enter: tunnel::Enter,
    tunnel: Arc<tunnel::Tunnel>,
    host: String,
    /// 경로 없는 ssh://host(원격 빈 세션) — attach 에 watch:false, 최근 폴더 기록 안 함
    browse_only: bool,
    /// 접속 중에 프론트가 보낸 요청 — attach 줄 뒤에 순서대로 보낸다
    early: Vec<String>,
}

/// 원격 접속: 통로가 있으면 바로 스트림을 열고, 없으면 여는 시도에 합류한다 (세션들이 시도 하나를 함께 쓴다, tunnel 모듈). 시도의 단계를 프론트에 흘린다 —
/// {"event":"connectStage","stage":ssh|helper|upload|daemon} (데몬 와이어 밖 relay 자체 이벤트). ssh 가 묻는 질문(askpass)은
/// {"event":"sshAsk",id,host,prompt,secret,retry} 로 기다리는 모든 창에 가고 먼저 온 {"method":"sshAskReply"} 를 쓴다 — 나머지 창에는 {"event":"sshAskDone",cancelled}
/// (사용자 결정 2026-11-03). 답 없는 답장(취소)은 시도를 접고 close 4502. 그동안 프론트 Close 는 이 연결만 접고 (기다리는 연결이 모두 사라지면 시도가 ssh 를 죽인다),
/// 프론트 Text 요청은 attach 뒤에 보내도록 모아 둔다. 실패는 close 4502(망 등 — 프런트가 재시도) 또는 4503(인증 거부 — Retry 로만, 사용자 결정 2026-11-03) + 사유. 프론트가
/// 먼저 끊어도 None
async fn connect_remote(
    ws_tx: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    ws_rx: &mut futures_util::stream::SplitStream<WebSocket>,
    host: String,
    path: String,
) -> Option<(DaemonRead, DaemonWrite, String, RemoteConn)> {
    use futures_util::{SinkExt, StreamExt};
    let browse_only = path.is_empty();
    let enter = tunnel::enter(&host, tunnel::KEEP);
    let mut early: Vec<String> = Vec::new();
    let mut join = tunnel::join(&host, true);
    let tunnel = loop {
        tokio::select! {
            ev = join.next() => {
                let frame = match ev {
                    tunnel::Event::Stage(stage, bytes) => {
                        let mut ev = json!({"event": "connectStage", "stage": stage});
                        if let Some(b) = bytes {
                            ev["bytes"] = json!(b);
                        }
                        ev
                    }
                    tunnel::Event::Ask { id, prompt, secret, retry } => json!({"event": "sshAsk", "id": id, "host": host, "prompt": prompt, "secret": secret, "retry": retry}),
                    tunnel::Event::AskDone { id, cancelled } => json!({"event": "sshAskDone", "id": id, "cancelled": cancelled}),
                    tunnel::Event::Done(Ok(t)) => break t,
                    tunnel::Event::Done(Err(f)) => {
                        // 창 없는 시도(플러그인 조회 등)의 실패는 이 창의 몫이 아니다 — 이 창이 물을 수 있는 시도를 새로 연다
                        if !f.interactive || f.restart {
                            join = tunnel::join(&host, true);
                            continue;
                        }
                        eprintln!("backend: ssh {host} 연결 실패: {}", f.reason);
                        // 4504 (와이어 v54): 헬퍼를 원격에 둘 수 없다 — 프런트가 실패 알림에서 Minimal 로 열지 묻는다
                        let code = if f.auth { 4503 } else if f.helper { 4504 } else { 4502 };
                        close_with(ws_tx, ws_rx, code, &f.reason).await;
                        return None;
                    }
                };
                if ws_tx.send(Message::Text(frame.to_string().into())).await.is_err() {
                    return None;
                }
            }
            m = ws_rx.next() => match m {
                Some(Ok(Message::Text(t))) => match askpass::parse_reply(&t) {
                    Some((id, answer)) => join.answer(id, answer),
                    None => early.push(t.to_string()),
                },
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => return None,
                _ => {}
            },
        }
    };
    drop(join);
    let root = ssh::expand_home(&tunnel.info.home, if browse_only { "/~" } else { &path });
    // 데몬 스트림 — 헬퍼가 원격 데몬 소켓에 잇는다 (없으면 데몬을 띄운다, 5초). 그동안의 프론트 요청도 모은다
    let stream = {
        let opening = tunnel.client.daemon();
        tokio::pin!(opening);
        loop {
            tokio::select! {
                r = &mut opening => match r {
                    Ok(s) => break s,
                    Err(e) => {
                        eprintln!("backend: ssh {host} 데몬 연결 실패: {e}");
                        if tunnel.client.is_closed() {
                            send_ssh_stage(ws_tx).await;
                        }
                        close_with(ws_tx, ws_rx, 4502, &e).await;
                        return None;
                    }
                },
                m = ws_rx.next() => match m {
                    Some(Ok(Message::Text(t))) => early.push(t.to_string()),
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => return None,
                    _ => {}
                },
            }
        }
    };
    let (r, w) = tokio::io::split(stream);
    let conn = RemoteConn { _enter: enter, tunnel, host, browse_only, early };
    Some((Box::new(r), Box::new(w), root, conn))
}

/// attach 전 실패가 데몬이 아니라 ssh 단계의 것임을 알린다 — 이어지는 close 를 프론트가 이 단계의 실패로 잡는다
async fn send_ssh_stage(ws_tx: &mut futures_util::stream::SplitSink<WebSocket, Message>) {
    use futures_util::SinkExt;
    let _ = ws_tx.send(Message::Text(json!({"event": "connectStage", "stage": "ssh"}).to_string().into())).await;
}

/// 프론트 WS ↔ 데몬 1:1 중계 (로컬은 IPC 소켓, 원격은 ssh exec 채널의 stdio — 어느 쪽이든
/// 내용은 불투명). 어느 쪽이 끊겨도 둘 다 정리 — 데몬 쪽 연결 drop 이 그 연결의 터미널을
/// 정리한다 (원격은 detach 전환 — 원격 데몬의 세션 grace 가 재접속을 기다린다).
/// 방향별 전용 태스크 — 바이너리 프레임 읽기(read_frame)는 다중 await 라 select 취소에
/// 안전하지 않아, 종전의 단일 select 루프 구조를 쓸 수 없다.
async fn relay(
    ws: WebSocket,
    target: Target,
    session: Option<String>,
    grace: Option<u64>,
    forwards: Arc<forward::Forwards>,
    svc: Arc<svc::Svc>,
) {
    use futures_util::{SinkExt, StreamExt};
    // 서비스 웹 입구의 Link — 이 연결에 relay 요청을 끼워 보내고 그 응답·data 를 가로챈다. 가드 drop 이 세션의 마지막 연결이면
    // 그 세션의 /svc 토큰을 거둔다 (ticket plugin-service-web). 익명 세션은 입구가 없다
    let (_svc_enter, svc_link, mut svc_inject) = match session.as_deref().map(|s| svc.enter(s)) {
        Some((e, l, rx)) => (Some(e), Some(l), Some(rx)),
        None => (None, None, None),
    };
    // 이 연결이 살아 있는 동안 세션의 포트 포워드가 산다 — 어느 반환 경로든 가드 drop 이 세션의 마지막 연결이면
    // 포워드를 거둔다 (ticket remote-port-forward). 익명 세션(체크 스크립트)은 포워드가 없다
    let _forward_conn = session.as_deref().map(|s| forwards.enter(s));
    let (mut ws_tx, mut ws_rx) = ws.split();
    let mut minimal: Option<MinimalConn> = None;
    // 원격이면 이 연결의 접속 모드 (와이어 v54) — attach 가 성공하면 세션에 적는다
    let mode = match &target {
        Target::Remote { host, .. } => Some(connect_mode(session.as_deref(), host)),
        Target::Local(_) => None,
    };
    let (read_half, mut write_half, root_str, mut remote): (
        DaemonRead,
        DaemonWrite,
        String,
        Option<RemoteConn>,
    ) = match target {
        Target::Local(root) => {
            let Ok(stream) = daemon_conn(false).await else {
                return; // ws 는 drop 으로 닫힌다 — 프론트 onclose 가 진행 중 요청을 실패 처리
            };
            let (r, w) = tokio::io::split(stream);
            (Box::new(r), Box::new(w), root.to_string_lossy().into_owned(), None)
        }
        Target::Remote { host, path } if mode.as_deref() == Some("minimal") => {
            // Minimal (와이어 v54) — 통로·헬퍼 없이 이 PC 의 Minimal 데몬. 루트 해소(~ 포함)는 그 데몬이 원격에서 한다
            send_ssh_stage(&mut ws_tx).await;
            match start_minimal(host, &path).await {
                Ok((r, w, m)) => {
                    minimal = Some(m);
                    (r, w, path, None)
                }
                Err(e) => {
                    eprintln!("backend: {e}");
                    close_with(&mut ws_tx, &mut ws_rx, 4502, &e).await;
                    return;
                }
            }
        }
        Target::Remote { host, path } => {
            let Some((r, w, root, conn)) = connect_remote(&mut ws_tx, &mut ws_rx, host, path).await else {
                return;
            };
            (r, w, root, Some(conn))
        }
    };
    // 첫 줄은 attach. 응답(id 0)이 프론트로 중계돼도 무시된다 — 프론트 id 는 1부터.
    let mut attach = json!({"id": 0, "method": "attach", "params": {"root": root_str}});
    if let Some(s) = &session {
        attach["params"]["session"] = json!(s);
    }
    // grace (와이어 v26): 단독 bin 의 연결만 — 폰의 화면 잠금을 견디는 detach 유예. 원격 데몬에도 이 값이
    // 간다 (환경변수는 ssh 너머로 전달되지 않는다)
    if let Some(g) = grace {
        attach["params"]["grace"] = json!(g);
    }
    if remote.as_ref().is_some_and(|r| r.browse_only) {
        attach["params"]["watch"] = json!(false);
    }
    // Minimal 데몬이 원격에 붙을 ssh 골격 (와이어 v54)
    if let Some(m) = &minimal {
        attach["params"]["ssh"] = m.ssh.clone();
    }
    if write_line(&mut write_half, &attach.to_string()).await.is_err() {
        return;
    }
    // 클라이언트 tmux 프로필(active)을 데몬에 (와이어 v17 tmuxConf, id 없음 — 응답 불요). 파일이 없으면 빈
    // 내용으로 보내 원격에 남은 옛 conf 를 지운다. 데몬이 plain 이면 무시한다
    let conf = conf::active_content();
    if write_line(&mut write_half, &json!({"method": "tmuxConf", "params": {"content": conf}}).to_string()).await.is_err() {
        return;
    }
    for l in remote.as_mut().map(|r| std::mem::take(&mut r.early)).unwrap_or_default() {
        if !forward_client_line(&mut write_half, &l).await {
            return;
        }
    }
    // 첫 프레임 = attach 응답 (데몬은 attach 전 다른 응답을 내지 않는다). 여기서 실패가
    // 드러나면 — 데몬이 에러를 돌려주고 끊거나(경로 부재 등), 응답 전에 EOF(원격 헬퍼의
    // 데몬 기동 실패·바이너리 실행 불가) — 그냥 닫지 않고 close 4502 + 사유로 프론트에
    // 알린다. 종전에는 코드 없는 close 라 프론트가 1초 간격 재연결(원격은 매번 ssh)에
    // 빠져 "Reconnecting…" 만 영원히 보였다 (2026-09-03 사용자 보고)
    // 기다리는 동안의 프론트 요청은 그대로 데몬에 흘리고(프론트는 attach 응답을 기다리지
    // 않고 첫 요청을 보낸다), 프론트가 끊으면(탭 닫기·페이지 이탈) 그대로 접는다 — ssh child
    // 는 drop 으로 죽는다. read_frame 취소는 어차피 이 연결을 버리므로 무해
    // Minimal 은 attach 가 곧 ssh 접속·인증이라 이 사이에 질문(sshAsk)이 오고 답(sshAskReply)을 받는다
    let ask_replies: AskReplies = Arc::default();
    let mut asks = minimal.as_mut().and_then(|m| m.asks.take());
    let ask_host = minimal.as_ref().map(|m| m.host.clone()).unwrap_or_default();
    let mut reader = BufReader::new(read_half);
    let frame = {
        // read_frame 은 취소에 안전하지 않다 — 고정해 두고 다른 갈래가 끝나도 이어 읽는다
        let rf = read_frame(&mut reader);
        tokio::pin!(rf);
        loop {
            tokio::select! {
                f = &mut rf => break f,
                m = ws_rx.next() => match m {
                    Some(Ok(Message::Text(t))) => {
                        if asks.is_some() {
                            if let Some((id, answer)) = askpass::parse_reply(&t) {
                                if let Some(done) = ask_answer(&ask_replies, id, answer) {
                                    if ws_tx.send(Message::Text(done.into())).await.is_err() {
                                        return;
                                    }
                                }
                                continue;
                            }
                        }
                        if !forward_client_line(&mut write_half, t.as_str()).await {
                            return;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => return,
                    _ => {}
                },
                Some(a) = async { match asks.as_mut() { Some(rx) => rx.recv().await, None => std::future::pending().await } } => {
                    let frame = ask_frame(&ask_host, a, &ask_replies);
                    if ws_tx.send(Message::Text(frame.into())).await.is_err() {
                        return;
                    }
                }
            }
        }
    };
    let first = match frame {
        Ok(Some(DaemonFrame::Line(l))) => {
            let v: serde_json::Value = serde_json::from_str(&l).unwrap_or_default();
            if let Some(e) = v["error"].as_str() {
                eprintln!("backend: attach 실패 ({root_str}): {e}");
                // Minimal 의 attach 는 ssh 인증이다 — 거부면 4503 (자동 재시도하지 않는다, connect_remote 와 같다)
                let code = if minimal.is_some() && tunnel::is_auth_failure(e) { 4503 } else { 4502 };
                close_with(&mut ws_tx, &mut ws_rx, code, e).await;
                return;
            }
            // 원격 폴더 세션은 데몬이 돌려준 정규화 경로(rootPath)를 최근 폴더로 적는다
            if let Some(m) = &mode {
                remember_mode(session.as_deref(), m);
            }
            let recent = remote.as_ref().filter(|r| !r.browse_only).map(|r| &r.host);
            let recent = recent.or(minimal.as_ref().filter(|m| !m.browse_only).map(|m| &m.host));
            if let Some(host) = recent {
                if let Some(p) = v["result"]["rootPath"].as_str() {
                    ssh::record_recent(host, p);
                }
            }
            l
        }
        _ => {
            // 데몬이 응답 없이 끊었거나 통로가 끊겼다. 통로면 ssh 의 마지막 줄이 사유다
            let reason = match remote.as_ref().filter(|r| r.tunnel.client.is_closed()) {
                Some(r) => {
                    let last = r.tunnel.stderr_last.lock().unwrap().clone();
                    if last.is_empty() { "통로가 attach 전에 끊김".to_string() } else { last }
                }
                None => "데몬이 attach 전에 연결을 끊음".to_string(),
            };
            eprintln!("backend: attach 전 끊김 ({root_str}): {reason}");
            // 통로가 끊긴 것은 데몬 문제가 아니다. 이 단계로 알려야 프론트가 원격 데몬 강제 정리를 묻지 않는다
            if remote.as_ref().is_some_and(|r| r.tunnel.client.is_closed()) {
                send_ssh_stage(&mut ws_tx).await;
            }
            close_with(&mut ws_tx, &mut ws_rx, 4502, &reason).await;
            return;
        }
    };

    // 데몬 → 프론트: 순차 프레임 읽기 → WS 재프레이밍 (Line→Text, Bin→Binary)
    let ws_tx = Arc::new(tokio::sync::Mutex::new(ws_tx));
    // 통로 침묵 알림 (ticket remote-ssh-robust) — 재접속 판정 전에도 프런트가 불안정을 보이게. 데몬이 아니라 relay 가 내는 이벤트다
    let link = remote.as_ref().map(|r| {
        let (mut rx, tx) = (r.tunnel.client.unstable(), ws_tx.clone());
        tokio::spawn(async move {
            let mut sent = false;
            loop {
                let now = *rx.borrow_and_update();
                if now != sent {
                    sent = now;
                    let frame = json!({"event": "linkState", "unstable": now}).to_string();
                    if tx.lock().await.send(Message::Text(frame.into())).await.is_err() {
                        return;
                    }
                }
                if rx.changed().await.is_err() {
                    return;
                }
            }
        })
    });
    // 접속 뒤의 질문 — 터미널 탭마다의 ssh 가 묻는다 (Minimal)
    let ask_task = asks.map(|mut rx| {
        let (tx, replies, host) = (ws_tx.clone(), ask_replies.clone(), ask_host.clone());
        tokio::spawn(async move {
            while let Some(a) = rx.recv().await {
                let frame = ask_frame(&host, a, &replies);
                if tx.lock().await.send(Message::Text(frame.into())).await.is_err() {
                    return;
                }
            }
        })
    });
    let up_ws = ask_task.as_ref().map(|_| (ws_tx.clone(), ask_replies.clone()));
    let mut down = tokio::spawn(async move {
        if ws_tx.lock().await.send(Message::Text(first.into())).await.is_err() {
            return;
        }
        loop {
            match read_frame(&mut reader).await {
                Ok(Some(DaemonFrame::Line(l))) => {
                    svc.observe(&l);
                    if svc_link.as_ref().is_some_and(|k| k.intercept(&l)) {
                        continue;
                    }
                    if ws_tx.lock().await.send(Message::Text(l.into())).await.is_err() {
                        break;
                    }
                }
                Ok(Some(DaemonFrame::Bin(b))) => {
                    if ws_tx.lock().await.send(Message::Binary(b.into())).await.is_err() {
                        break;
                    }
                }
                _ => break,
            }
        }
    });

    // 프론트 → 데몬 + 30초 ping (둘 다 취소 안전한 await 만 쓴다)
    let mut up = tokio::spawn(async move {
        let mut ping = tokio::time::interval(PING_INTERVAL);
        ping.tick().await; // interval 의 첫 즉시 틱 소비
        loop {
            tokio::select! {
                msg = ws_rx.next() => match msg {
                    Some(Ok(Message::Text(t))) => {
                        if let Some((tx, replies)) = &up_ws {
                            if let Some((id, answer)) = askpass::parse_reply(&t) {
                                if let Some(done) = ask_answer(replies, id, answer) {
                                    let _ = tx.lock().await.send(Message::Text(done.into())).await;
                                }
                                continue;
                            }
                        }
                        if !forward_client_line(&mut write_half, t.as_str()).await {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    Some(Ok(_)) => {} // 프론트발 binary/ping/pong 프레임은 프로토콜에 없다
                },
                _ = ping.tick() => {
                    if write_line(&mut write_half, PING_LINE).await.is_err() {
                        break;
                    }
                }
                // /svc 입구가 끼워 넣는 줄 (recv 는 취소 안전)
                Some(l) = async { match svc_inject.as_mut() { Some(rx) => rx.recv().await, None => std::future::pending().await } } => {
                    if write_line(&mut write_half, &l).await.is_err() {
                        break;
                    }
                }
            }
        }
    });

    // 한쪽이 끝나면 반대쪽도 중단 — 남은 태스크가 죽은 소켓을 영원히 기다리지 않게
    let first_end = tokio::select! {
        _ = &mut down => {
            up.abort();
            "데몬(ssh) 쪽"
        }
        _ = &mut up => {
            down.abort();
            "프론트 쪽"
        }
    };
    if let Some(l) = link {
        l.abort();
    }
    if let Some(t) = ask_task {
        t.abort();
    }
    if let Some(m) = minimal.as_ref() {
        eprintln!("backend: minimal {} 연결 종료 ({root_str}) — {first_end}이 먼저 끊김", m.host);
    }
    // 원격 연결의 끝을 남긴다 (ticket remote-new-session-drops-all) — 여러 세션이 한꺼번에 끊길 때 ssh 가 먼저 죽었는지
    // (네트워크·sshd 쪽) 프론트가 먼저 닫았는지와 ssh 종료 코드를 가른다. ssh 의 마지막 stderr 줄(client_loop: … 등)은
    // 위 stderr 태스크가 이미 로그에 흘렸다
    if let Some(r) = remote.as_ref() {
        eprintln!("backend: ssh {} 연결 종료 ({root_str}) — {first_end}이 먼저 끊김, 통로 {}", r.host, if r.tunnel.client.is_closed() { "끊김" } else { "유지" });
    }
}
