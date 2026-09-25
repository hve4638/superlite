//! 플러그인 앱 백엔드 (와이어 v30, ticket plugin-apps, ws decision/plugin-architecture B "앱 백엔드"·"앱 등록·기동").
//!
//! 플러그인 매니페스트 `apps: [{id, command, url?}]` 의 프로세스를 데몬이 띄우고 죽인다 (spawn 모델 — 외부 프로세스에
//! 붙는 attach 는 agent-core-spike 뒤 결정). 프로세스는 tmux 세션 안에서 돌아 데몬·앱(superlite)을 내렸다 올려도
//! 살아 있다 — 터미널과 같은 원장(세션 환경변수), 표식은 tmux::ENV_APP. Windows 와 tmux 없는 unix 는 데몬 자식으로
//! 폴백한다 (데몬과 함께 죽는다 — 사용자 결정, 결정 문서 "버린 대안").
//!
//! pane 안 프로세스의 stdio 는 pty 에 묶여 데몬이 직접 읽을 수 없다. 그래서 pane 에서 앱 명령을 바로 띄우지 않고 이
//! 바이너리의 헬퍼 모드 `--app-host`(host_main)를 띄운다: 헬퍼가 앱을 자식으로(stdin/stdout 파이프) 띄우고, 앱 stdout 의
//! JSON 한 줄을 데몬 소켓으로(appOut), 데몬이 보낸 줄을 앱 stdin 으로(appIn) 옮긴다. `--pipe`·`--credential` 과 같은
//! "헬퍼가 곧 데몬 바이너리" 방식. 데몬이 죽으면 헬퍼는 1초마다 재접속을 시도하며 앱은 그대로 돈다 — 그동안의 앱
//! 출력은 상한(BACKLOG_MAX)까지 들고 있다가 재접속 뒤 보낸다. JSON 이 아닌 stdout 줄과 stderr 는 pane 에 그대로 남는다
//! (tmux 스크롤백이 곧 앱 로그 — sessions-view others 항목의 "탭 열기" 가 그 pane 을 연다. 폴백은 daemon.log).
//!
//! 데몬 쪽: 헬퍼 연결은 attach 없이 appHost 로 자기를 알리고(HOSTS 원장) 연결이 곧 통로다. 프론트 와이어는 appStart·
//! appStop·appList·appSend 요청과 appState(started·connected·disconnected·stopped)·appMessage 이벤트 — 이벤트는 같은
//! root 에 attach 된 세션 전부에 방송한다 (main::broadcast_root). 앱의 소속은 터미널과 같이 워크스페이스 root 단위다.
//!
//! 헬퍼의 소켓은 자기 빌드의 sock() — 데몬이 다른 빌드로 바뀌면 옛 헬퍼는 새 데몬을 못 찾는다 (앱은 살아 목록에
//! 보이고 connected 만 false). 그때는 stop 뒤 다시 start 한다. ponytail: 빌드 간 인계는 후속.

use std::collections::{HashMap, VecDeque};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};

use crate::tmux::{self, ENV_APP, ENV_APP_URL, ENV_ROOT};
use crate::{broadcast_root, err, Sessions};

/// 헬퍼에 앱 명령을 넘기는 환경변수 — 셸 문자열 그대로 (`sh -lc`/`cmd /C`)
const ENV_CMD: &str = "SUPERLITE_APP_CMD";

/// 데몬이 끊긴 동안 헬퍼가 들고 있는 앱 출력 줄 상한 — 넘치면 오래된 것부터 버린다
const BACKLOG_MAX: usize = 1000;

/// 붙어 있는 헬퍼 연결 — key(root + app) → 그 연결의 writer 채널
struct Host {
    tx: UnboundedSender<String>,
}

static HOSTS: Mutex<Option<HashMap<String, Host>>> = Mutex::new(None);

/// 폴백(plain·Windows) 자식 — 데몬이 직접 띄운 헬퍼 프로세스. 데몬과 함께 죽는다
struct Fallback {
    child: std::process::Child,
    root: PathBuf,
    app: String,
    name: String,
    url: Option<String>,
    created: u64,
}

static CHILDREN: Mutex<Option<HashMap<String, Fallback>>> = Mutex::new(None);

fn hosts() -> std::sync::MutexGuard<'static, Option<HashMap<String, Host>>> {
    HOSTS.lock().unwrap_or_else(|e| e.into_inner())
}

fn children() -> std::sync::MutexGuard<'static, Option<HashMap<String, Fallback>>> {
    CHILDREN.lock().unwrap_or_else(|e| e.into_inner())
}

/// 원장 키 — root 와 `<플러그인>/<앱>` 을 합친다 (같은 앱이 다른 워크스페이스에서 따로 돈다)
pub(crate) fn key(root: &Path, app: &str) -> String {
    format!("{}\u{0}{app}", root.to_string_lossy())
}

/// `<플러그인 id>/<앱 id>` 검사 — 두 조각 모두 영숫자·-·_·. 만 (세션 환경변수·경로 조각으로 쓰인다)
fn app_id(plugin: &str, app: &str) -> Result<String, String> {
    let ok = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
    if !ok(plugin) || !ok(app) {
        return Err(format!("잘못된 앱 id: {plugin}/{app}"));
    }
    Ok(format!("{plugin}/{app}"))
}

fn split_id(id: &str) -> (String, String) {
    match id.split_once('/') {
        Some((p, a)) => (p.to_string(), a.to_string()),
        None => (String::new(), id.to_string()),
    }
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn state_event(root: &Path, app: &str, state: &str, code: Option<i32>) -> String {
    let (plugin, name) = split_id(app);
    json!({"event": "appState", "plugin": plugin, "app": name, "root": root.to_string_lossy(), "state": state, "code": code}).to_string()
}

/// 프론트 요청 appStart·appStop·appList·appSend (와이어 v30) — attach 된 연결의 root 로. 방송은 여기서
pub(crate) async fn request(method: &str, p: &Value, root: &Path, sessions: &Sessions) -> Result<Value, String> {
    match method {
        "appStart" => {
            let id = app_id(p["plugin"].as_str().unwrap_or(""), p["app"].as_str().unwrap_or(""))?;
            let command = p["command"].as_str().filter(|c| !c.is_empty()).ok_or("command 없음")?;
            let cwd = p["cwd"].as_str().filter(|c| !c.is_empty()).ok_or("cwd 없음")?;
            let url = p["url"].as_str().map(str::to_string);
            let out = start(root, &id, command, Path::new(cwd), url).await?;
            broadcast_root(sessions, root, state_event(root, &id, "started", None));
            Ok(out)
        }
        "appStop" => {
            let id = app_id(p["plugin"].as_str().unwrap_or(""), p["app"].as_str().unwrap_or(""))?;
            stop(root, &id).await?;
            broadcast_root(sessions, root, state_event(root, &id, "stopped", None));
            Ok(json!({"ok": true}))
        }
        "appList" => list(if p["all"].as_bool() == Some(true) { None } else { Some(root) }).await.map(Value::Array),
        "appSend" => {
            let id = app_id(p["plugin"].as_str().unwrap_or(""), p["app"].as_str().unwrap_or(""))?;
            send(root, &id, p["message"].clone())?;
            Ok(json!({"ok": true}))
        }
        _ => Err(format!("unknown method: {method}")),
    }
}

/// 앱 기동 — tmux 방식이면 헬퍼를 첫 pane 명령으로 하는 세션을 만들고, 아니면 헬퍼를 데몬 자식으로. 이미 돌고 있으면 에러.
/// 반환 {id(tmux 세션 id 또는 폴백 "pid:N"), name}
async fn start(root: &Path, id: &str, command: &str, cwd: &Path, url: Option<String>) -> Result<Value, String> {
    if list(Some(root)).await?.iter().any(|c| c["plugin"].as_str().zip(c["app"].as_str()).is_some_and(|(p, a)| format!("{p}/{a}") == id)) {
        return Err(format!("이미 실행 중: {id}"));
    }
    if !cwd.is_dir() {
        return Err(format!("앱 폴더 없음: {}", cwd.display()));
    }
    let exe = std::env::current_exe().map_err(err)?;
    let mut env: Vec<(&str, String)> = vec![
        (ENV_ROOT, root.to_string_lossy().into_owned()),
        (ENV_APP, id.to_string()),
        (ENV_CMD, command.to_string()),
        ("SUPERLITE_SOCK", crate::sock().to_string_lossy().into_owned()),
    ];
    if let Some(u) = &url {
        env.push((ENV_APP_URL, u.clone()));
    }
    if let tmux::Mode::Tmux { bin } = tmux::mode() {
        let program: Vec<OsString> = vec![exe.into_os_string(), "--app-host".into()];
        let (cwd_c, id_c, bin_c) = (cwd.to_path_buf(), id.to_string(), bin.clone());
        let (sid, name) = tokio::task::spawn_blocking(move || {
            tmux::new_session_with(&bin_c, &cwd_c, &env, Some(&program), &|n| tmux::app_session_name(&id_c, n))
        })
        .await
        .map_err(err)??;
        return Ok(json!({"id": sid, "name": name}));
    }
    // 폴백 — 헬퍼를 데몬 자식으로. pane 이 없으니 JSON 아닌 출력·stderr 는 daemon.log 로
    let mut c = std::process::Command::new(exe);
    c.arg("--app-host").current_dir(cwd).stdin(std::process::Stdio::null());
    for k in crate::HARNESS_MARKERS {
        c.env_remove(k);
    }
    for (k, v) in &env {
        c.env(k, v);
    }
    match superlite_common::daemon_log_file() {
        Some(f) => {
            c.stdout(f.try_clone().map_err(err)?).stderr(f);
        }
        None => {
            c.stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        }
    }
    let child = c.spawn().map_err(|e| format!("앱 헬퍼 실행 실패: {e}"))?;
    let pid = child.id();
    let name = tmux::app_session_name(id, 1);
    children().get_or_insert_with(HashMap::new).insert(
        key(root, id),
        Fallback { child, root: root.to_path_buf(), app: id.to_string(), name: name.clone(), url, created: now_ms() },
    );
    Ok(json!({"id": format!("pid:{pid}"), "name": name}))
}

/// 앱 중지 — 붙어 있는 헬퍼에 appKill(자식을 죽이고 나간다)을 보낸 뒤 tmux 세션을 죽인다(헬퍼가 죽어 있어도 pane 이
/// 남지 않게). 폴백은 헬퍼 프로세스 kill. HOSTS 에서 먼저 지워 뒤따르는 appExit 가 stopped 를 두 번 방송하지 않게 한다
async fn stop(root: &Path, id: &str) -> Result<(), String> {
    let k = key(root, id);
    // 락 가드를 임시값으로 두지 않는다 — if let 의 임시값은 블록 끝까지 살아 아래 await 를 건너면 Send 가 깨진다
    let host = hosts().as_mut().and_then(|m| m.remove(&k));
    if let Some(h) = host {
        let _ = h.tx.send(json!({"method": "appKill"}).to_string());
    }
    let fallback = children().as_mut().and_then(|m| m.remove(&k));
    if let Some(mut fb) = fallback {
        // 헬퍼가 appKill 을 받아 자식을 거둘 시간 — 그 뒤 남아 있으면 강제
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        if fb.child.try_wait().map_err(err)?.is_none() {
            let _ = fb.child.kill();
            let _ = fb.child.wait();
        }
        return Ok(());
    }
    let tmux::Mode::Tmux { bin } = tmux::mode() else {
        return Err(format!("실행 중이 아니다: {id}"));
    };
    let mut found = false;
    for c in tmux::list_apps(bin, Some(root)).await? {
        if c["app"].as_str() == Some(id) {
            if let Some(sid) = c["id"].as_str() {
                tmux::kill(bin, sid).await?;
                found = true;
            }
        }
    }
    if found { Ok(()) } else { Err(format!("실행 중이 아니다: {id}")) }
}

/// 살아 있는 앱 목록 [{plugin, app, id, name, root, url, connected, created}] — tmux 세션(ENV_APP 표식) 또는 폴백 자식.
/// connected 는 헬퍼 연결이 붙어 있는가 (데몬 재시작 직후·다른 빌드의 헬퍼는 false)
async fn list(root: Option<&Path>) -> Result<Vec<Value>, String> {
    let mut out = Vec::new();
    let connected = |root: &str, app: &str| hosts().as_ref().is_some_and(|m| m.contains_key(&key(Path::new(root), app)));
    if let tmux::Mode::Tmux { bin } = tmux::mode() {
        for c in tmux::list_apps(bin, root).await? {
            let (Some(app), Some(r)) = (c["app"].as_str(), c["root"].as_str()) else { continue };
            let (plugin, name) = split_id(app);
            out.push(json!({
                "plugin": plugin, "app": name, "id": c["id"], "name": c["name"], "root": r, "url": c["url"],
                "connected": connected(r, app), "created": c["created"],
            }));
        }
        return Ok(out);
    }
    let mut g = children();
    if let Some(m) = g.as_mut() {
        // 죽은 자식은 목록에서 걷는다 (헬퍼가 appExit 를 못 보낸 경우)
        m.retain(|_, fb| fb.child.try_wait().ok().flatten().is_none());
        for fb in m.values() {
            if root.is_some_and(|r| r != fb.root) {
                continue;
            }
            let (plugin, name) = split_id(&fb.app);
            let r = fb.root.to_string_lossy();
            out.push(json!({
                "plugin": plugin, "app": name, "id": format!("pid:{}", fb.child.id()), "name": fb.name, "root": r, "url": fb.url,
                "connected": connected(&r, &fb.app), "created": fb.created,
            }));
        }
    }
    Ok(out)
}

/// 프론트 → 앱 stdin (appSend) — 붙어 있는 헬퍼 연결로 appIn 한 줄. 헬퍼가 없으면(기동 직후·데몬 재시작 직후) 에러
fn send(root: &Path, id: &str, message: Value) -> Result<(), String> {
    let g = hosts();
    let h = g.as_ref().and_then(|m| m.get(&key(root, id))).ok_or_else(|| format!("앱이 연결돼 있지 않다: {id}"))?;
    h.tx.send(json!({"method": "appIn", "params": {"message": message}}).to_string()).map_err(|_| "헬퍼 연결이 닫혔다".to_string())
}

// ---------------------------------------------------------------- 헬퍼 연결 (데몬 쪽)

/// appHost{app, root} — 이 연결이 그 앱의 헬퍼다. 원장에 넣고 connected 방송. 반환은 원장 키 (연결 정리용)
pub(crate) fn host_attach(p: &Value, tx: &UnboundedSender<String>, sessions: &Sessions) -> Result<String, String> {
    let app = p["app"].as_str().filter(|a| a.contains('/')).ok_or("app 없음")?;
    let root = PathBuf::from(p["root"].as_str().ok_or("root 없음")?);
    let k = key(&root, app);
    hosts().get_or_insert_with(HashMap::new).insert(k.clone(), Host { tx: tx.clone() });
    broadcast_root(sessions, &root, state_event(&root, app, "connected", None));
    Ok(k)
}

/// 원장 키 → (root, app)
fn split_key(k: &str) -> (PathBuf, String) {
    match k.split_once('\u{0}') {
        Some((r, a)) => (PathBuf::from(r), a.to_string()),
        None => (PathBuf::new(), k.to_string()),
    }
}

/// appOut{message} — 앱 stdout 의 JSON 한 줄을 같은 root 세션들에 appMessage 로
pub(crate) fn host_out(k: &str, p: &Value, sessions: &Sessions) {
    let (root, app) = split_key(k);
    let (plugin, name) = split_id(&app);
    broadcast_root(
        sessions,
        &root,
        json!({"event": "appMessage", "plugin": plugin, "app": name, "root": root.to_string_lossy(), "message": p["message"]}).to_string(),
    );
}

/// appExit{code} — 앱 프로세스 종료. 원장에 아직 있으면(stop 이 먼저 지우지 않았으면) stopped 방송
pub(crate) fn host_exit(k: &str, p: &Value, sessions: &Sessions) {
    if hosts().as_mut().and_then(|m| m.remove(k)).is_some() {
        let (root, app) = split_key(k);
        children().as_mut().map(|m| m.remove(k));
        broadcast_root(sessions, &root, state_event(&root, &app, "stopped", p["code"].as_i64().map(|c| c as i32)));
    }
}

/// 헬퍼 연결 소실 (appExit 없이) — 데몬이 아닌 헬퍼 쪽이 끊겼다. 내 연결일 때만 원장에서 지우고 disconnected 방송
pub(crate) fn host_gone(k: &str, tx: &UnboundedSender<String>, sessions: &Sessions) {
    let mine = hosts().as_mut().is_some_and(|m| match m.get(k) {
        Some(h) if h.tx.same_channel(tx) => {
            m.remove(k);
            true
        }
        _ => false,
    });
    if mine {
        let (root, app) = split_key(k);
        broadcast_root(sessions, &root, state_event(&root, &app, "disconnected", None));
    }
}

// ---------------------------------------------------------------- 헬퍼 모드 `--app-host`

/// 헬퍼 본체 — 환경변수(ENV_APP·ENV_ROOT·ENV_CMD, 데몬이 세션 환경 또는 자식 env 로 심는다)로 앱을 자식으로 띄우고
/// 데몬 소켓과 앱 stdio 를 중계한다. 반환은 앱의 종료 코드. SIGHUP·SIGTERM(tmux kill-session)과 데몬의 appKill 은
/// 자식을 죽인다
pub(crate) async fn host_main() -> i32 {
    let app = std::env::var(ENV_APP).unwrap_or_default();
    let root = std::env::var(ENV_ROOT).unwrap_or_default();
    let cmd = std::env::var(ENV_CMD).unwrap_or_default();
    if app.is_empty() || root.is_empty() || cmd.is_empty() {
        eprintln!("superlite-daemon --app-host: {ENV_APP}·{ENV_ROOT}·{ENV_CMD} 가 필요하다");
        return 2;
    }
    #[cfg(unix)]
    let mut c = {
        // 로그인 셸로 — 터미널 셸과 같은 PATH(nvm·pyenv 등 프로필 초기화)를 얻는다. ssh 로 뜬 원격 데몬의 환경은 최소라
        // 그대로 물려주면 node 를 못 찾는다
        let sh = std::env::var("SHELL").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "sh".into());
        let mut c = tokio::process::Command::new(sh);
        c.arg("-lc").arg(&cmd);
        c
    };
    #[cfg(windows)]
    let mut c = {
        let mut c = tokio::process::Command::new("cmd");
        c.arg("/C").arg(&cmd);
        c
    };
    c.stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::inherit());
    c.env_remove(ENV_CMD).env_remove("TMUX").env_remove("TMUX_PANE");
    for k in crate::HARNESS_MARKERS {
        c.env_remove(k);
    }
    let mut child = match c.spawn() {
        Ok(ch) => ch,
        Err(e) => {
            eprintln!("superlite app {app}: 실행 실패: {e}");
            return 1;
        }
    };
    println!("superlite app {app}: started (pid {}) — {cmd}", child.id().unwrap_or(0));
    let stdout = child.stdout.take().expect("piped");
    let mut stdin = child.stdin.take().expect("piped");

    // 앱 → 데몬 (JSON 줄), 데몬 → 앱 stdin
    let (out_tx, out_rx) = unbounded_channel::<String>();
    let (in_tx, mut in_rx) = unbounded_channel::<String>();
    let (kill_tx, mut kill_rx) = unbounded_channel::<()>();
    tokio::spawn(async move {
        while let Some(line) = in_rx.recv().await {
            if stdin.write_all(line.as_bytes()).await.is_err() {
                break;
            }
        }
    });
    let out_tx2 = out_tx.clone();
    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            match serde_json::from_str::<Value>(&line) {
                // JSON 한 줄 = 프론트로 가는 메시지
                Ok(v) if v.is_object() || v.is_array() => {
                    let _ = out_tx2.send(json!({"method": "appOut", "params": {"message": v}}).to_string());
                }
                // 그 밖은 로그 — pane(폴백은 daemon.log)에 그대로
                _ => println!("{line}"),
            }
        }
    });
    tokio::spawn(link_loop(app.clone(), root.clone(), out_rx, in_tx, kill_tx));

    #[cfg(unix)]
    let mut hup = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::hangup()).ok();
    #[cfg(unix)]
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
    let code = loop {
        #[cfg(unix)]
        let sig = async {
            match (&mut hup, &mut term) {
                (Some(h), Some(t)) => {
                    tokio::select! { _ = h.recv() => {}, _ = t.recv() => {} }
                }
                (Some(h), None) => {
                    h.recv().await;
                }
                (None, Some(t)) => {
                    t.recv().await;
                }
                (None, None) => std::future::pending::<()>().await,
            }
        };
        #[cfg(windows)]
        let sig = std::future::pending::<()>();
        tokio::select! {
            st = child.wait() => break st.ok().and_then(|s| s.code()).unwrap_or(-1),
            _ = kill_rx.recv() => { let _ = child.start_kill(); }
            _ = sig => { let _ = child.start_kill(); }
        }
    };
    println!("superlite app {app}: exited ({code})");
    let _ = out_tx.send(json!({"method": "appExit", "params": {"code": code}}).to_string());
    // link_loop 이 appExit 를 써 보낼 시간 (연결이 없으면 그냥 나간다 — 데몬은 세션 소실로 안다)
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    code
}

/// 데몬 소켓 접속 루프 — 붙으면 appHost 로 알리고 밀린 출력(backlog)을 보낸 뒤, 데몬의 appIn 은 앱 stdin 으로·appKill 은
/// 자식 종료로, 앱 출력은 데몬으로. 끊기면 1초 뒤 재접속 (데몬 재시작·다른 빌드 대기)
async fn link_loop(
    app: String,
    root: String,
    mut out_rx: tokio::sync::mpsc::UnboundedReceiver<String>,
    in_tx: UnboundedSender<String>,
    kill_tx: UnboundedSender<()>,
) {
    let sock = crate::sock();
    let mut backlog: VecDeque<String> = VecDeque::new();
    let mut hello_logged = false;
    loop {
        let stream = {
            #[cfg(unix)]
            {
                tokio::net::UnixStream::connect(&sock).await.ok()
            }
            #[cfg(windows)]
            {
                tokio::net::windows::named_pipe::ClientOptions::new().open(sock.as_os_str()).ok()
            }
        };
        let Some(stream) = stream else {
            // 끊긴 동안의 앱 출력은 상한까지만 들고 있는다
            while let Ok(l) = out_rx.try_recv() {
                push_backlog(&mut backlog, l);
            }
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
            continue;
        };
        let (rd, mut wr) = tokio::io::split(stream);
        let hello = json!({"method": "appHost", "params": {"app": app, "root": root}}).to_string();
        if wr.write_all(format!("{hello}\n").as_bytes()).await.is_err() {
            continue;
        }
        if !hello_logged {
            println!("superlite app {app}: daemon linked");
            hello_logged = true;
        }
        let mut broken = false;
        while let Some(l) = backlog.pop_front() {
            if wr.write_all(format!("{l}\n").as_bytes()).await.is_err() {
                backlog.push_front(l);
                broken = true;
                break;
            }
        }
        if broken {
            continue;
        }
        let mut lines = BufReader::new(rd).lines();
        loop {
            tokio::select! {
                line = lines.next_line() => {
                    let Ok(Some(line)) = line else { break };
                    let Ok(req) = serde_json::from_str::<Value>(&line) else { continue };
                    match req["method"].as_str() {
                        Some("appIn") => {
                            let _ = in_tx.send(format!("{}\n", req["params"]["message"]));
                        }
                        Some("appKill") => {
                            let _ = kill_tx.send(());
                        }
                        _ => {}
                    }
                }
                out = out_rx.recv() => {
                    let Some(l) = out else { return };
                    if wr.write_all(format!("{l}\n").as_bytes()).await.is_err() {
                        push_backlog(&mut backlog, l);
                        break;
                    }
                }
            }
        }
        println!("superlite app {app}: daemon link lost — retrying");
        hello_logged = false;
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    }
}

fn push_backlog(backlog: &mut VecDeque<String>, line: String) {
    if backlog.len() >= BACKLOG_MAX {
        backlog.pop_front();
    }
    backlog.push_back(line);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn app_id_validates_both_parts() {
        assert_eq!(app_id("hello", "echo").unwrap(), "hello/echo");
        assert_eq!(app_id("com.example.x", "srv-1").unwrap(), "com.example.x/srv-1");
        assert!(app_id("", "echo").is_err(), "빈 플러그인 id");
        assert!(app_id("a/b", "echo").is_err(), "구분자 금지");
        assert!(app_id("hello", "e cho").is_err(), "공백 금지");
    }

    #[test]
    fn key_roundtrips_root_and_app() {
        let k = key(Path::new("/ws/a"), "p/x");
        let (root, app) = split_key(&k);
        assert_eq!(root, PathBuf::from("/ws/a"));
        assert_eq!(app, "p/x");
        assert_eq!(split_id("p/x"), ("p".to_string(), "x".to_string()));
    }

    #[test]
    fn backlog_is_bounded() {
        let mut b = VecDeque::new();
        for i in 0..(BACKLOG_MAX + 5) {
            push_backlog(&mut b, i.to_string());
        }
        assert_eq!(b.len(), BACKLOG_MAX);
        assert_eq!(b.front().map(String::as_str), Some("5"), "오래된 것부터 버린다");
    }

    #[test]
    fn session_name_sanitizes_tmux_forbidden_chars() {
        assert_eq!(tmux::app_session_name("hello/echo", 1), "app hello/echo");
        assert_eq!(tmux::app_session_name("com.example/a:b", 2), "app com-example/a-b 2");
    }
}
