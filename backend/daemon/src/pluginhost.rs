//! 플러그인 main 런타임 (ticket plugin-main-renderer 2단계, 사용자 확정 2026-10-15~16) — 이 머신에 설치된 새 방식 플러그인
//! (plugin.json `apiVersion` 2, workspace)의 main 을 node 프로세스 하나(pluginhost.mjs)에서 켠다. 창이 몇 개 붙어 있든 main 은 이
//! 머신에 한 번 돈다 (VS Code Extension Host 방식). 기존 방식(apiVersion 없음)은 지금처럼 창에서 돌고 여기서 다루지 않는다.
//!
//! - 플러그인 폴더는 relay 와 같은 자리: `config_dir()/plugins/<id>/` 와 이 머신 settings.json 의 plugins.devFolders.
//! - node 는 로그인 셸에서 찾아 NODE_MIN 이상이면 쓰고, 아니면 캐시(`cache_dir()/node/<배포 이름>/`)의 것. 둘 다 없으면 데몬 전체의
//!   메인 창에 `$node` 를 보내 설치를 맡긴다 — 창이 relay 로 받는다 (세션 머신이 직접 받거나, 못 받으면 이 PC 가 받아 넘긴다).
//! - 호스트는 데몬의 자식이다 (stdin 이 닫히면 끝난다). 죽으면 다시 띄운다 — 1분에 CRASH_MAX 번을 넘기면 멈추고 오류로 둔다.
//! - 셸 동사: frontRequest 의 method 가 main 의 선언 동사면(route) 창을 거치지 않고 호스트로 간다. 선언 이름은 내장 동사의 이름
//!   (RESERVED)과 겹칠 수 없다 — 데몬은 창이 없어도 여기서 가른다.
//! - storage·설정값·끄기는 이 머신의 `config_dir()/plugin-data/<id>.json` 에 둔다 — 같은 머신에 붙은 PC 들이 같은 값을 본다.
//!   끄기(Disable)는 이 머신 단위 (사용자 결정 2026-10-16).
//! - main 이 창에 하는 일(notify·인터페이스 호출·창의 동사)은 메인 창(mainwin)의 세션에 front 요청(`$notify`·`$iface`·동사 이름)으로.
//!   반대로 창의 renderer·화면은 mainCall 로 main 이 api.expose 한 함수를 부른다 (와이어 v44, 3단계).
//! - main 의 folder.fetch 는 이 머신의 메인 창에 `$fetch` 로 맡긴다 (와이어 v45, 4단계) — 받기·풀기·"이 PC 를 거쳐 받기"는 창의 relay
//!   몫이라 `$node` 와 같은 길이다. 창이 없으면 FETCH_WAIT 까지 기다리고, 같은 자리·주소를 받는 중이면 그 결과를 함께 받는다.
//!
//! 상태가 바뀌면 attach 된 모든 세션에 mainPlugins{node, log, plugins} 를 방송한다 (와이어 v43).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};

use crate::{front, mainwin, Session, Sessions};

const HOST_JS: &str = include_str!("pluginhost.mjs");
/// 설치하는 node 판 — 호스트 코드가 기대는 최소 판은 NODE_MIN
pub(crate) const NODE_VERSION: &str = "22.22.0";
/// 로그인 셸의 node 를 쓸 수 있는 최소 판 (주·부·수) — orchestration 의 node:sqlite(22.5+) 때문에 22.22.0 (ticket plugin-node-min-22)
const NODE_MIN: [u64; 3] = [22, 22, 0];
/// 1분 안에 이만큼 죽으면 다시 띄우지 않는다
const CRASH_MAX: usize = 5;
/// 내릴 때 deactivate 를 기다리는 시간 — 넘기면 프로세스 그룹째 죽인다
const STOP_GRACE: Duration = Duration::from_secs(3);
/// 제거 직전 uninstall 을 기다리는 시간 — 넘기면 창은 그대로 제거한다 (에이전트 CLI 몇 번을 돌리는 정도)
const UNINSTALL_WAIT: Duration = Duration::from_secs(60);
/// 내장 동사의 첫 이름 — main 동사가 가로채면 안 된다 (front/src/model 의 registerVerb 들. front 테스트 builtinVerbs 가 대조한다).
/// agent-event·agents(`agents.md`)는 심이 혼자 처리하는 동사다
pub(crate) const RESERVED: &[&str] = &[
    "agent", "agent-event", "agents", "app", "card", "credential", "download", "group", "help", "llm", "nest", "notify", "open", "pin", "ping",
    "ref", "service", "ungroup", "unnest", "unpin", "whoami",
];

/// 내장 동사 표 (ticket superlite-agent-skills, 사용자 결정 2026-10-16) — 이름·help·args 는 창의 registerVerb 와 같고(front 테스트
/// builtinVerbs 가 대조한다), 유형(visibility)과 에이전트용 description 은 여기에만 있다. 창이 없어도 같은 목록을 주고, 창이 없을 때
/// 내장 동사를 부르면 frontRequest 가 실패한다
const BUILTIN_VERBS: &str = include_str!("verbs.json");

/// 셸 심의 `verbList` (와이어 v46) — 내장 표와 이 머신에서 켜진 main 의 선언 동사. 플러그인 동사에는 plugin(id)을 붙인다. 유형으로
/// 거르지 않는다 (조합은 심 몫 — `agents.md` 는 advertise 만)
pub(crate) fn verb_list() -> Value {
    let mut verbs: Vec<Value> = serde_json::from_str(BUILTIN_VERBS).unwrap_or_default();
    for p in st().plugs.iter().filter(|p| runnable(p)) {
        for v in p.manifest["verbs"].as_array().into_iter().flatten() {
            let mut v = v.clone();
            v["plugin"] = json!(p.id);
            verbs.push(v);
        }
    }
    json!({"verbs": verbs})
}

#[derive(Clone)]
struct Plug {
    id: String,
    dir: PathBuf,
    manifest: Value,
    disabled: bool,
    /// 매니페스트·이름 충돌 오류 — 고치고 다시 훑기 전에는 켜지 않는다 (호스트 사망 같은 실행 오류는 status 만 error)
    bad: bool,
    /// active·waiting·error·disabled
    status: String,
    error: Option<String>,
}

#[derive(Clone)]
enum Node {
    Unknown,
    Ready(PathBuf, String),
    Missing(String),
    Installing,
    Failed(String),
}

struct Host {
    tx: mpsc::UnboundedSender<String>,
    gen: u64,
    kill: Option<oneshot::Sender<()>>,
    /// 프로세스가 끝나면 닫힌다 — 다시 띄울 때 옛 호스트의 deactivate 를 기다린다
    gone: Option<oneshot::Receiver<()>>,
}

struct St {
    plugs: Vec<Plug>,
    node: Node,
    host: Option<Host>,
    gen: u64,
    rid: u64,
    waits: HashMap<u64, oneshot::Sender<Result<Value, String>>>,
    crashes: Vec<Instant>,
    /// 1분에 CRASH_MAX 번 죽어 멈췄다 — 다시 훑기(mainReload·mainEnable) 전에는 띄우지 않는다
    gave_up: bool,
    /// 이번 훑기 뒤 node 설치를 한 번 마쳤다 — 그런데도 쓸 node 가 없으면 다시 맡기지 않는다 (설치본이 이 머신에서 돌지 않는다)
    installed: bool,
    /// 마지막으로 방송한 목록 — 같으면 다시 보내지 않는다
    sent: Value,
}

fn st() -> std::sync::MutexGuard<'static, St> {
    static S: OnceLock<Mutex<St>> = OnceLock::new();
    S.get_or_init(|| {
        Mutex::new(St {
            plugs: Vec::new(),
            node: Node::Unknown,
            host: None,
            gen: 0,
            rid: 0,
            waits: HashMap::new(),
            crashes: Vec::new(),
            gave_up: false,
            installed: false,
            sent: Value::Null,
        })
    })
    .lock()
    .unwrap_or_else(|e| e.into_inner())
}

static SESSIONS: OnceLock<Sessions> = OnceLock::new();

/// 기동·재기동 판단을 한 번에 하나만 — 동시에 온 mainList·동사가 호스트를 둘 띄우지 않게
fn ensure_lock() -> &'static tokio::sync::Mutex<()> {
    static L: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    L.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn home() -> PathBuf {
    std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"))
}

fn log_path() -> Option<PathBuf> {
    superlite_common::cache_dir().map(|d| d.join("plugin-main.log"))
}

/// 데몬 기동 때 한 번 — 플러그인을 훑고 켤 main 이 있으면 호스트를 띄운다. 다시 띄우기(호스트 사망·node 설치 끝)는 kick 이 깨우는
/// 태스크 하나가 맡는다 — ensure 를 서로 부르는 async 함수 고리는 Send 추론이 풀지 못한다
pub(crate) fn init(sessions: Sessions) {
    let _ = SESSIONS.set(sessions);
    tokio::spawn(refresh());
    tokio::spawn(async {
        loop {
            kicker().notified().await;
            ensure().await;
        }
    });
}

fn kicker() -> &'static tokio::sync::Notify {
    static N: OnceLock<tokio::sync::Notify> = OnceLock::new();
    N.get_or_init(tokio::sync::Notify::new)
}

/// 켤 main 이 있는데 호스트가 없으면 띄우라고 깨운다
fn kick() {
    kicker().notify_one();
}

// ---------------------------------------------------------------- 훑기

fn dev_folders() -> Vec<PathBuf> {
    let Some(f) = superlite_common::config_dir().map(|d| d.join("settings.json")) else { return Vec::new() };
    let Ok(v) = std::fs::read_to_string(f).map(|t| serde_json::from_str::<Value>(&t).unwrap_or(Value::Null)) else { return Vec::new() };
    v["plugins"]["devFolders"].as_array().map(|a| a.iter().filter_map(|x| x.as_str()).map(PathBuf::from).collect()).unwrap_or_default()
}

/// 설치 폴더와 개발 폴더의 plugin.json 폴더들 (relay conf::list_plugins 와 같은 규칙 — 개발 폴더는 그 자체가 플러그인이거나 그 아래)
fn plugin_dirs() -> Vec<PathBuf> {
    let mut out = Vec::new();
    let scan = |root: &Path, out: &mut Vec<PathBuf>| {
        let Ok(rd) = std::fs::read_dir(root) else { return };
        let mut dirs: Vec<PathBuf> = rd.flatten().map(|e| e.path()).filter(|p| p.join("plugin.json").is_file()).collect();
        dirs.sort();
        out.extend(dirs);
    };
    if let Some(root) = superlite_common::config_dir().map(|d| d.join("plugins")) {
        scan(&root, &mut out);
    }
    for d in dev_folders() {
        if d.join("plugin.json").is_file() {
            out.push(d);
        } else {
            scan(&d, &mut out);
        }
    }
    out
}

fn name_ok(name: &str) -> bool {
    !name.is_empty()
        && name.split('.').all(|seg| !seg.is_empty() && seg.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-'))
}

fn env_name_ok(n: &str) -> bool {
    n.chars().next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_') && n.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// superlite·sl 은 셸 심 이름 — 셸 심 폴더가 PATH 에서 앞이라 가려질 뿐이지만, 선언 자체를 막아 혼동을 없앤다
fn bin_name_ok(n: &str) -> bool {
    id_ok(n) && !matches!(n, "superlite" | "sl")
}

fn rel_path_ok(p: &str) -> bool {
    let drive = p.as_bytes().get(1) == Some(&b':') && p.as_bytes()[0].is_ascii_alphabetic();
    !p.is_empty() && !drive && !Path::new(p).is_absolute() && !p.starts_with(['/', '\\']) && p.split(['/', '\\']).all(|seg| seg != "..")
}

fn id_ok(id: &str) -> bool {
    id.chars().next().is_some_and(|c| c.is_ascii_alphanumeric()) && id.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
}

/// 새 방식 main 플러그인의 매니페스트 검사 — 기존 방식(apiVersion 없음)·ui 는 None (여기서 다루지 않는다)
fn check(m: &Value) -> Option<Result<(), String>> {
    let api = m.get("apiVersion")?;
    if m["type"].as_str() == Some("ui") {
        return None;
    }
    Some((|| {
        if api.as_u64() != Some(2) {
            return Err(format!("unsupported apiVersion {api} (this superlite knows 2)"));
        }
        if !m["main"].as_str().is_some_and(|s| !s.is_empty()) {
            return Err("plugin.json: \"main\" must be a non-empty string".into());
        }
        let verbs = match &m["verbs"] {
            Value::Null => &Vec::new(),
            Value::Array(a) => a,
            _ => return Err("plugin.json: \"verbs\" must be an array".into()),
        };
        let mut seen = Vec::new();
        for v in verbs {
            let name = v["name"].as_str().unwrap_or("");
            if !name_ok(name) {
                return Err(format!("plugin.json: invalid verb name \"{name}\" (lowercase, digits, '-', dot-separated)"));
            }
            let top = name.split('.').next().unwrap_or("");
            if RESERVED.contains(&top) {
                return Err(format!("verb \"{name}\" conflicts with the built-in verb \"{top}\""));
            }
            if !matches!(v["visibility"].as_str(), None | Some("advertise" | "normal" | "hidden")) {
                return Err(format!("verb \"{name}\": visibility must be \"advertise\", \"normal\" or \"hidden\""));
            }
            if seen.contains(&name) {
                return Err(format!("verb \"{name}\" is declared twice"));
            }
            seen.push(name);
        }
        // 정확한 이름만 — 창이 선언만 보고 Install 때 경고하므로 와일드카드를 받지 않는다 (와이어 v49, ticket plugin-verb-env)
        match &m["env"] {
            Value::Null => {}
            Value::Array(a) if a.iter().all(|n| n.as_str().is_some_and(env_name_ok)) => {}
            _ => return Err("plugin.json: \"env\" must be an array of environment variable names (letters, digits, '_'; no wildcards)".into()),
        }
        // 터미널·서비스 카드 PATH 의 명령 (ticket plugin-command-path) — 이름 → 플러그인 폴더 기준 상대 경로
        match &m["bin"] {
            Value::Null => {}
            Value::Object(o) => {
                for (name, rel) in o {
                    if !bin_name_ok(name) {
                        return Err(format!("plugin.json: invalid bin name \"{name}\" (letters, digits, '.', '_', '-'; not superlite or sl)"));
                    }
                    if !rel.as_str().is_some_and(rel_path_ok) {
                        return Err(format!("plugin.json: bin \"{name}\" must be a relative path inside the plugin folder"));
                    }
                }
            }
            _ => return Err("plugin.json: \"bin\" must be an object of {command name: relative path}".into()),
        }
        Ok(())
    })())
}

fn scan() -> Vec<Plug> {
    let mut out: Vec<Plug> = Vec::new();
    for dir in plugin_dirs() {
        let Ok(text) = std::fs::read_to_string(dir.join("plugin.json")) else { continue };
        let Ok(m) = serde_json::from_str::<Value>(&text) else { continue }; // 매니페스트 오류는 창의 로더가 알린다
        let Some(ok) = check(&m) else { continue };
        let id = m["id"].as_str().unwrap_or("").to_string();
        if !id_ok(&id) {
            continue;
        }
        let mut p = Plug { id: id.clone(), dir, manifest: m, disabled: false, bad: false, status: "waiting".into(), error: None };
        if out.iter().any(|x| x.id == id) {
            p.bad = true;
            p.status = "error".into();
            p.error = Some(format!("duplicate id \"{id}\" (another folder already provides it)"));
        } else if let Err(e) = ok {
            p.bad = true;
            p.status = "error".into();
            p.error = Some(e);
        } else if data_read(&id)["disabled"].as_bool() == Some(true) {
            p.disabled = true;
            p.status = "disabled".into();
        }
        out.push(p);
    }
    mark_cycles(&mut out);
    // 다른 플러그인끼리 같은 동사 — 나중 것을 오류로 (창의 레지스트리처럼 먼저 온 쪽이 이긴다)
    let mut owners: HashMap<String, String> = HashMap::new();
    for p in &mut out {
        if p.bad {
            continue;
        }
        for v in p.manifest["verbs"].as_array().cloned().unwrap_or_default() {
            let name = v["name"].as_str().unwrap_or("").to_string();
            if let Some(o) = owners.get(&name) {
                p.bad = true;
                p.status = "error".into();
                p.error = Some(format!("verb \"{name}\" is already declared by \"{o}\""));
                break;
            }
            owners.insert(name, p.id.clone());
        }
    }
    out
}

/// 켜진 플러그인의 bin 선언 — 이름 → 가리킬 절대 경로. 두 플러그인이 같은 이름을 선언하면 어느 쪽도 넣지 않는다 (사유는 로그)
#[cfg(unix)]
fn bin_links(plugs: &[Plug]) -> std::collections::BTreeMap<String, PathBuf> {
    let mut owners: HashMap<String, Vec<(String, PathBuf)>> = HashMap::new();
    for p in plugs.iter().filter(|p| runnable(p)) {
        for (name, rel) in p.manifest["bin"].as_object().into_iter().flatten() {
            if let Some(rel) = rel.as_str() {
                owners.entry(name.clone()).or_default().push((p.id.clone(), p.dir.join(rel)));
            }
        }
    }
    let mut out = std::collections::BTreeMap::new();
    for (name, mut v) in owners {
        if v.len() == 1 {
            out.insert(name, v.remove(0).1);
        } else {
            let ids: Vec<&str> = v.iter().map(|(id, _)| id.as_str()).collect();
            eprintln!("superlite-daemon: 플러그인 명령 \"{name}\" 을 {} 가 함께 선언해 PATH 에 넣지 않는다", ids.join(", "));
        }
    }
    out
}

/// 플러그인 명령 폴더를 선언 그대로 다시 만든다 (ticket plugin-command-path) — 가리키는 파일이 아직 없어도 링크를 둔다 (받기 전에는
/// 셸이 건너뛰어 command not found, 받으면 그대로 실행된다). 새 링크는 임시 이름에 만든 뒤 rename — 같은 폴더를 맞추는 다른 빌드의
/// 데몬과 겹쳐도 반쯤 만든 링크가 남지 않는다. ponytail: unix 만 (Windows 는 .cmd 심이 필요해 후속 ticket)
fn sync_bin(dir: &Path, plugs: &[Plug]) {
    #[cfg(unix)]
    {
        let want = bin_links(plugs);
        if let Err(e) = std::fs::create_dir_all(dir) {
            eprintln!("superlite-daemon: 플러그인 명령 폴더 {} 를 만들지 못함: {e}", dir.display());
            return;
        }
        for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            let keep = want.get(&name).is_some_and(|t| std::fs::read_link(e.path()).is_ok_and(|cur| &cur == t));
            if !keep {
                let _ = std::fs::remove_file(e.path());
            }
        }
        for (name, target) in &want {
            let at = dir.join(name);
            if std::fs::read_link(&at).is_ok_and(|cur| &cur == target) {
                continue;
            }
            let tmp = dir.join(format!(".{name}.{}", std::process::id()));
            let _ = std::fs::remove_file(&tmp);
            if let Err(e) = std::os::unix::fs::symlink(target, &tmp).and_then(|_| std::fs::rename(&tmp, &at)) {
                let _ = std::fs::remove_file(&tmp);
                eprintln!("superlite-daemon: 플러그인 명령 {name} 링크 실패: {e}");
            }
        }
    }
    #[cfg(not(unix))]
    let _ = (dir, plugs);
}

/// depends 의 고리(자기 자신 포함)를 bad 로 — 호스트는 고리를 풀 수 없다 (서로를 기다린다)
fn mark_cycles(plugs: &mut [Plug]) {
    let deps = |p: &Plug| -> Vec<String> {
        // 항목은 "id" 또는 "id<semver 범위>" — 고리는 앞의 id 글자만 본다 (범위는 main 호스트가 본다)
        let id = |s: &str| s.trim_start().chars().take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')).collect::<String>();
        p.manifest["depends"].as_array().map(|a| a.iter().filter_map(|d| d.as_str().map(id)).collect()).unwrap_or_default()
    };
    let graph: HashMap<String, Vec<String>> = plugs.iter().filter(|p| !p.bad).map(|p| (p.id.clone(), deps(p))).collect();
    let mut bad: HashMap<String, String> = HashMap::new();
    for start in graph.keys() {
        // start 에서 다시 start 로 돌아오는 길
        let mut stack: Vec<(String, Vec<String>)> = vec![(start.clone(), vec![start.clone()])];
        let mut seen = std::collections::HashSet::new();
        while let Some((at, path)) = stack.pop() {
            for d in graph.get(&at).into_iter().flatten() {
                if d == start {
                    bad.entry(start.clone()).or_insert_with(|| format!("circular depends: {} → {start}", path.join(" → ")));
                } else if graph.contains_key(d) && seen.insert(d.clone()) {
                    let mut next = path.clone();
                    next.push(d.clone());
                    stack.push((d.clone(), next));
                }
            }
        }
    }
    for p in plugs.iter_mut() {
        if let Some(e) = bad.remove(&p.id) {
            p.bad = true;
            p.status = "error".into();
            p.error = Some(e);
        }
    }
}

fn runnable(p: &Plug) -> bool {
    !p.bad && !p.disabled
}

// ---------------------------------------------------------------- 상태 방송

fn list_json(st: &St) -> Value {
    let node = match &st.node {
        Node::Unknown => json!({"state": "unknown"}),
        Node::Ready(path, v) => json!({"state": "ready", "version": v, "path": path.to_string_lossy()}),
        Node::Missing(e) => json!({"state": "missing", "error": e}),
        Node::Installing => json!({"state": "installing"}),
        Node::Failed(e) => json!({"state": "failed", "error": e}),
    };
    let plugins: Vec<Value> = st
        .plugs
        .iter()
        .map(|p| json!({"id": p.id, "dir": p.dir.to_string_lossy(), "status": p.status, "error": p.error, "bad": p.bad}))
        .collect();
    json!({"node": node, "log": log_path().map(|p| p.to_string_lossy().into_owned()), "plugins": plugins})
}

/// 바뀌었으면 attach 된 모든 세션에 mainPlugins — 계산과 방송을 한 잠금 아래에서 (두 방송의 순서가 계산 순서와 엇갈리면 창이 옛
/// 목록에 남고 같은 값 거르기가 바로잡기를 막는다)
fn announce() {
    static ORDER: Mutex<()> = Mutex::new(());
    let _order = ORDER.lock().unwrap_or_else(|e| e.into_inner());
    let msg = {
        let mut st = st();
        let v = list_json(&st);
        if v == st.sent {
            return;
        }
        st.sent = v.clone();
        let mut m = v;
        m["event"] = json!("mainPlugins");
        m.to_string()
    };
    if let Some(s) = SESSIONS.get() {
        crate::broadcast(s, msg);
    }
}

// ---------------------------------------------------------------- 호스트 수명

/// 다시 훑고 호스트를 새로 띄운다 — 설치·제거·업데이트·켜고 끄기·개발 폴더 변경 뒤 (mainReload·mainEnable)
async fn refresh() {
    let _g = ensure_lock().lock().await;
    let plugs = tokio::task::spawn_blocking(|| {
        let plugs = scan();
        if let Some(dir) = crate::term::plugin_bin_dir() {
            sync_bin(&dir, &plugs);
        }
        plugs
    })
    .await
    .unwrap_or_default();
    // 옛 호스트가 deactivate 하고 나갈 때까지 — 새 main 이 옛 main 과 겹쳐 돌지 않게 (포트·감시 중복)
    if let Some(gone) = stop_host() {
        let _ = tokio::time::timeout(STOP_GRACE + Duration::from_secs(1), gone).await;
    }
    {
        let mut st = st();
        st.plugs = plugs;
        // 다시 훑기는 사용자의 다시 시도다 — 멈춤·설치 실패를 푼다 (설치 중이면 그대로 둔다)
        st.crashes.clear();
        st.gave_up = false;
        st.installed = false;
        if !matches!(st.node, Node::Installing) {
            st.node = Node::Unknown;
        }
    }
    start_locked().await;
}

/// 켤 main 이 있는데 호스트가 없으면 띄운다 (mainList·동사가 부른다 — node 설치를 기다리던 중이면 다시 시도)
async fn ensure() {
    let _g = ensure_lock().lock().await;
    start_locked().await;
}

async fn start_locked() {
    let (want, running) = {
        let st = st();
        (st.plugs.iter().any(runnable), st.host.is_some())
    };
    if !want {
        let _ = stop_host();
        announce();
        return;
    }
    // 설치 중·설치 실패·연이은 사망은 다시 훑기(mainReload)까지 그대로 — 붙을 때마다·동사마다 다시 시도하면 알림과 로그인 셸이 쏟아진다
    {
        let st = st();
        if running || st.gave_up || matches!(st.node, Node::Installing | Node::Failed(_)) {
            return;
        }
        // 없다는 것을 이미 안다 — 다시 찾지 않고 설치만 다시 맡긴다 (설치를 맡을 창이 이제 붙었을 수 있다)
        if matches!(st.node, Node::Missing(_)) {
            drop(st);
            tokio::spawn(ask_install());
            return;
        }
    }
    match find_node().await {
        Ok((path, version)) => {
            st().node = Node::Ready(path.clone(), version);
            if let Err(e) = spawn_host(&path) {
                fail_all(&format!("main host failed to start: {e}"));
            }
        }
        Err(NoNode { why, broken }) => {
            let ask = {
                // node 를 찾는 사이(로그인 셸 — 느리다) 앞선 시도가 설치를 맡겼으면 그 상태를 덮지 않는다 — 덮으면 설치를 한 번 더 맡긴다
                let mut st = st();
                if matches!(st.node, Node::Installing) {
                    return;
                }
                // 설치본이 있는데 돌지 않거나(musl·낮은 glibc·noexec) 방금 설치했는데도 없으면 다시 받아도 같다 — 멈추고 사유를 보인다
                if broken || st.installed {
                    st.node = Node::Failed(why);
                    false
                } else {
                    st.node = Node::Missing(why);
                    true
                }
            };
            fail_all("Node.js is not ready on this machine");
            if ask {
                tokio::spawn(ask_install());
            }
        }
    }
    announce();
}

/// 켜진 플러그인 전부를 오류로 (호스트가 없다)
fn fail_all(reason: &str) {
    let mut st = st();
    for p in st.plugs.iter_mut().filter(|p| runnable(p)) {
        p.status = "error".into();
        p.error = Some(reason.to_string());
    }
}

/// 호스트를 내린다 — Host 를 버리면 stdin 쓰기 태스크가 끝나 호스트가 EOF 를 받고 deactivate 뒤 스스로 나간다. 기다리는 쪽(spawn_host 의
/// 종료 태스크)이 STOP_GRACE 안에 끝나지 않으면 프로세스 그룹째 죽인다
fn stop_host() -> Option<oneshot::Receiver<()>> {
    let host = st().host.take();
    let mut gone = None;
    if let Some(mut h) = host {
        if let Some(k) = h.kill.take() {
            let _ = k.send(());
        }
        gone = h.gone.take();
        drop(h);
    }
    let waits: Vec<_> = st().waits.drain().collect();
    for (_, w) in waits {
        let _ = w.send(Err("main host restarted".into()));
    }
    gone
}

fn node_dist() -> String {
    let plat = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win",
        o => o,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        a => a,
    };
    format!("node-v{NODE_VERSION}-{plat}-{arch}")
}

fn cached_node() -> Option<PathBuf> {
    let d = superlite_common::cache_dir()?.join("node").join(node_dist());
    Some(if cfg!(windows) { d.join("node.exe") } else { d.join("bin").join("node") })
}

/// 쓸 node 가 없는 사유 — broken 은 캐시 설치본이 있는데 돌지 않는다 (다시 받아도 같다)
struct NoNode {
    why: String,
    broken: bool,
}

/// `process.version` (`v22.21.0`, `v24.0.0-nightly…`) 의 주·부·수 판 — 셋이 다 없으면 None
fn node_semver(v: &str) -> Option<[u64; 3]> {
    let mut it = v.trim().trim_start_matches('v').split(['-', '+']).next()?.split('.').map(|n| n.parse().ok());
    let out = [it.next()??, it.next()??, it.next()??];
    it.next().is_none().then_some(out)
}

/// node 하나 — 로그인 셸의 node 가 NODE_MIN 이상이면 그것, 아니면 캐시 설치본. 없으면 사유
async fn find_node() -> Result<(PathBuf, String), NoNode> {
    // (경로, 판, 주·부·수 판) 또는 stderr 마지막 줄
    let probe = |mut c: tokio::process::Command| async move {
        c.stdin(std::process::Stdio::null()).kill_on_drop(true);
        let out = match tokio::time::timeout(Duration::from_secs(15), c.output()).await {
            Ok(Ok(o)) => o,
            Ok(Err(e)) => return Err(e.to_string()),
            Err(_) => return Err("did not answer in 15 seconds".into()),
        };
        let text = String::from_utf8_lossy(&out.stdout).into_owned();
        let mut lines = text.lines().rev();
        let parsed = (|| {
            let path = lines.next()?.trim().to_string();
            let version = lines.next()?.trim().to_string();
            let semver = node_semver(&version)?;
            Some((PathBuf::from(path), version, semver))
        })();
        parsed.ok_or_else(|| {
            let e = String::from_utf8_lossy(&out.stderr);
            e.lines().rfind(|l| !l.trim().is_empty()).unwrap_or("no output").trim().to_string()
        })
    };
    const PRINT: &str = "process.stdout.write(process.version+'\\n'+process.execPath+'\\n')";
    let mut why = "Node.js was not found".to_string();
    if let Ok((path, v, semver)) = probe(crate::service::shell(&format!("node -e \"{PRINT}\""))).await {
        if semver >= NODE_MIN {
            return Ok((path, v));
        }
        let [a, b, c] = NODE_MIN;
        why = format!("Node.js {v} is older than {a}.{b}.{c}");
    }
    if let Some(bin) = cached_node().filter(|p| p.is_file()) {
        let mut c = tokio::process::Command::new(&bin);
        c.arg("-e").arg(PRINT);
        return match probe(c).await {
            Ok((path, v, _)) => Ok((path, v)),
            Err(e) => Err(NoNode { why: format!("the installed Node.js at {} does not run on this machine: {e}", bin.display()), broken: true }),
        };
    }
    Err(NoNode { why, broken: false })
}

/// 데몬 전체의 메인 창에 node 설치를 맡긴다 (`$node`) — 붙은 창이 없으면 다음 mainList 에서 다시
async fn ask_install() {
    let Some(sessions) = SESSIONS.get() else { return };
    let Some((_, s)) = mainwin::main_window(sessions, None) else { return };
    {
        let mut st = st();
        if matches!(st.node, Node::Installing) {
            return;
        }
        st.node = Node::Installing;
    }
    announce();
    let dir = superlite_common::cache_dir().map(|d| d.join("node").to_string_lossy().into_owned());
    let params = json!({
        "version": NODE_VERSION, "os": std::env::consts::OS, "arch": std::env::consts::ARCH, "dir": dir, "name": node_dist(),
    });
    let out = ask_front(&s, "$node", params).await;
    let done = {
        // 그사이 다시 훑기·다른 길로 상태가 바뀌었으면(설치 중이 아니면) 덮지 않는다
        let mut st = st();
        if !matches!(st.node, Node::Installing) {
            return;
        }
        match out {
            Ok(_) => {
                st.installed = true;
                st.node = Node::Unknown;
                true
            }
            Err(e) => {
                st.node = Node::Failed(e);
                false
            }
        }
    };
    announce();
    if done {
        kick();
    }
}

/// 호스트 스크립트를 캐시에 쓰고(내용 해시 이름 — 같은 판이면 그대로) node 로 띄운다
fn spawn_host(node: &Path) -> Result<(), String> {
    let dir = superlite_common::cache_dir().ok_or("no cache dir")?.join("pluginhost");
    std::fs::create_dir_all(&dir).map_err(crate::err)?;
    let script = dir.join(format!("host-{:016x}.mjs", superlite_common::fnv64(HOST_JS.as_bytes())));
    if !script.is_file() {
        let tmp = dir.join(format!(".host-{}.tmp", std::process::id()));
        std::fs::write(&tmp, HOST_JS).map_err(crate::err)?;
        std::fs::rename(&tmp, &script).map_err(crate::err)?;
    }
    let mut cmd = tokio::process::Command::new(node);
    cmd.arg(&script)
        .current_dir(home())
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(superlite_common::log_file("plugin-main.log").map_or_else(std::process::Stdio::null, std::process::Stdio::from))
        .env_remove("TMUX")
        .env_remove("TMUX_PANE")
        .kill_on_drop(true);
    for k in crate::HARNESS_MARKERS {
        cmd.env_remove(k);
    }
    // 그룹의 리더로 — 내릴 때 main 이 띄운 자식까지 함께 끝낸다 (service::shell 과 같다)
    #[cfg(unix)]
    cmd.process_group(0);
    let mut child = cmd.spawn().map_err(crate::err)?;
    let (mut stdin, stdout) = (child.stdin.take().ok_or("no stdin")?, child.stdout.take().ok_or("no stdout")?);
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    let (kill_tx, kill_rx) = oneshot::channel::<()>();
    let (gone_tx, gone_rx) = oneshot::channel::<()>();
    let gen = {
        let mut st = st();
        st.gen += 1;
        let gen = st.gen;
        // 켤 것 — 꺼짐·오류가 아닌 것. activate 조건이 없으면 바로, 있으면 동사가 올 때
        let load: Vec<Value> = st
            .plugs
            .iter_mut()
            .filter(|p| runnable(p))
            .map(|p| {
                p.status = "waiting".into();
                p.error = None;
                let eager = p.manifest["activate"].as_array().is_none_or(|a| a.is_empty());
                json!({"id": p.id, "dir": p.dir.to_string_lossy(), "manifest": p.manifest, "eager": eager})
            })
            .collect();
        let _ = tx.send(json!({"op": "load", "plugins": load}).to_string());
        st.host = Some(Host { tx: tx.clone(), gen, kill: Some(kill_tx), gone: Some(gone_rx) });
        gen
    };
    tokio::spawn(async move {
        while let Some(mut line) = rx.recv().await {
            line.push('\n');
            if stdin.write_all(line.as_bytes()).await.is_err() {
                break;
            }
        }
    });
    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(m) = serde_json::from_str::<Value>(&line) {
                on_line(gen, m);
            }
        }
    });
    tokio::spawn(async move {
        let _gone = gone_tx; // 이 태스크가 끝나면(프로세스가 끝났다) 닫힌다
        let code = tokio::select! {
            s = child.wait() => s.ok().and_then(|s| s.code()),
            _ = kill_rx => {
                // 의도한 종료 — 다시 띄우지 않는다. stdin 은 Host 와 함께 닫혔다 (deactivate 뒤 스스로 나간다)
                if tokio::time::timeout(STOP_GRACE, child.wait()).await.is_err() {
                    #[cfg(unix)]
                    if let Some(pid) = child.id() {
                        // SAFETY: 이 호스트가 리더인 그룹에 신호만 보낸다
                        unsafe { libc::killpg(pid as i32, libc::SIGKILL) };
                    }
                    let _ = child.kill().await;
                }
                return;
            }
        };
        on_exit(gen, code).await;
    });
    Ok(())
}

async fn on_exit(gen: u64, code: Option<i32>) {
    let again = {
        let mut st = st();
        if st.host.as_ref().is_none_or(|h| h.gen != gen) {
            return;
        }
        st.host = None;
        let now = Instant::now();
        st.crashes.retain(|t| now.duration_since(*t) < Duration::from_secs(60));
        st.crashes.push(now);
        let again = st.crashes.len() < CRASH_MAX;
        st.gave_up = !again;
        let reason = if again {
            format!("main host exited (code {}) — restarting", code.map_or("signal".into(), |c| c.to_string()))
        } else {
            format!("main host exited {CRASH_MAX} times in a minute — stopped. See the main log")
        };
        drop(st);
        fail_all(&reason);
        again
    };
    let waits: Vec<_> = st().waits.drain().collect();
    for (_, w) in waits {
        let _ = w.send(Err("main host exited".into()));
    }
    announce();
    if again {
        tokio::time::sleep(Duration::from_secs(1)).await;
        kick();
    }
}

fn host_send(gen: u64, m: Value) {
    let st = st();
    if let Some(h) = st.host.as_ref().filter(|h| h.gen == gen) {
        let _ = h.tx.send(m.to_string());
    }
}

fn on_line(gen: u64, m: Value) {
    match m["op"].as_str() {
        Some("state") => {
            {
                let mut st = st();
                if st.host.as_ref().is_none_or(|h| h.gen != gen) {
                    return;
                }
                if let Some(p) = st.plugs.iter_mut().find(|p| Some(p.id.as_str()) == m["id"].as_str()) {
                    p.status = m["status"].as_str().unwrap_or("error").to_string();
                    p.error = m["error"].as_str().map(str::to_string);
                }
            }
            announce();
        }
        Some("reply") => {
            let Some(rid) = m["rid"].as_u64() else { return };
            if let Some(w) = st().waits.remove(&rid) {
                let _ = w.send(match m.get("error").filter(|e| !e.is_null()) {
                    Some(e) => Err(e.as_str().map_or_else(|| e.to_string(), str::to_string)),
                    None => Ok(m["result"].clone()),
                });
            }
        }
        Some("call") => {
            // 내려가는(또는 이미 바뀐) 호스트가 남긴 호출은 버린다 — 부수 효과(명령·서비스·알림)가 있다
            if st().host.as_ref().is_none_or(|h| h.gen != gen) {
                return;
            }
            tokio::spawn(async move {
                let rid = m["rid"].clone();
                let out = on_call(m["method"].as_str().unwrap_or(""), &m["params"]).await;
                let mut r = json!({"op": "result", "rid": rid});
                match out {
                    Ok(v) => r["result"] = v,
                    Err(e) => r["error"] = json!(e),
                }
                host_send(gen, r);
            });
        }
        _ => {}
    }
}

/// 호스트에 묻고 답을 기다린다 (verb·invoke)
async fn ask_host(mut m: Value) -> Result<Value, String> {
    let (tx, rx) = oneshot::channel();
    {
        let mut st = st();
        let Some(h) = st.host.as_ref() else {
            return Err(match &st.node {
                Node::Missing(e) | Node::Failed(e) => format!("plugin mains are not running: {e}"),
                Node::Installing => "plugin mains are not running yet: installing Node.js".into(),
                _ => "plugin mains are not running".into(),
            });
        };
        let htx = h.tx.clone();
        st.rid += 1;
        let rid = st.rid;
        st.waits.insert(rid, tx);
        m["rid"] = json!(rid);
        let _ = htx.send(m.to_string());
    }
    rx.await.unwrap_or_else(|_| Err("main host restarted".into()))
}

// ---------------------------------------------------------------- 셸 동사

/// main 으로 갈 동사 한 건
pub(crate) struct Route {
    id: String,
    name: String,
    argv: Vec<String>,
    /// 그 플러그인의 manifest env — 동사 ctx.env 로 갈 이름 (와이어 v49, ticket plugin-verb-env)
    env: Vec<String>,
}

/// frontRequest 의 method·args 가 이 머신에서 켜진 main 의 선언 동사인가 — `method.args[0]` 우선, 아니면 method (창의 resolve 와 같다).
/// 그 밖(하위 동사만 있는 이름의 사용법, 꺼진 main 의 동사)은 창으로 보낸다 — 창의 레지스트리에 같은 이름의 기존 방식 동사가 있을 수
/// 있고(데몬은 모른다), 창도 매니페스트로 main 동사를 알아 사용법·꺼짐 사유를 답한다
pub(crate) fn route(method: &str, argv: &[String]) -> Option<Route> {
    let st = st();
    let declared = |p: &Plug, n: &str| p.manifest["verbs"].as_array().is_some_and(|a| a.iter().any(|v| v["name"].as_str() == Some(n)));
    for (cand, rest) in [(argv.first().map(|a| format!("{method}.{a}")), 1), (Some(method.to_string()), 0)] {
        let Some(cand) = cand else { continue };
        if let Some(p) = st.plugs.iter().find(|p| runnable(p) && declared(p, &cand)) {
            let env = p.manifest["env"].as_array().map(|a| a.iter().filter_map(|n| n.as_str().map(str::to_string)).collect()).unwrap_or_default();
            return Some(Route { id: p.id.clone(), name: cand, argv: argv[rest..].to_vec(), env });
        }
    }
    None
}

/// 동사 한 건 — 결과는 셸 심의 응답 그대로 (result 문자열이면 stdout). shell_env 는 셸 심이 실은 셸 env 전부이고, ctx.env 에는 그 플러그인이
/// plugin.json env 에 선언한 이름만 간다 (와이어 v49, ticket plugin-verb-env, 사용자 확정 2026-10-22). 값은 위조할 수 있어 정보일 뿐이다
pub(crate) async fn run_verb(r: Route, cwd: &str, tmux: Option<String>, shell_env: &Value) -> Result<Value, String> {
    ensure().await;
    let env = pick_env(&r.env, shell_env);
    ask_host(json!({"op": "verb", "id": r.id, "name": r.name, "argv": r.argv, "cwd": cwd, "tmux": tmux, "env": env})).await
}

/// 선언한 이름 가운데 셸에 있는 것만 — 없는 이름은 키도 넣지 않는다
fn pick_env(declared: &[String], shell_env: &Value) -> Value {
    Value::Object(declared.iter().filter_map(|n| Some((n.clone(), json!(shell_env.get(n)?.as_str()?)))).collect())
}

// ---------------------------------------------------------------- 호스트의 api 호출

async fn on_call(method: &str, p: &Value) -> Result<Value, String> {
    let sessions = SESSIONS.get().ok_or("daemon not ready")?;
    let caller = p["id"].as_str().unwrap_or("");
    match method {
        "data" => tokio::task::spawn_blocking({
            let p = p.clone();
            move || data_op(&p)
        })
        .await
        .map_err(crate::err)?,
        "proc" => crate::proc::run(p, &home()).await,
        "service" => {
            let mut params = p["params"].clone();
            params["plugin"] = json!(caller);
            let root = params["root"].as_str().map(PathBuf::from).unwrap_or_else(home);
            let (tx, _rx) = mpsc::unbounded_channel();
            crate::service::request(p["method"].as_str().unwrap_or(""), &params, &root, sessions, &tx).await
        }
        "window.main" => {
            let tmux = p["unit"]["tmux"].as_str();
            Ok(mainwin::main_window(sessions, tmux).map_or(Value::Null, |(w, _)| json!(w)))
        }
        "window.all" => {
            let iface = p["iface"].as_str().unwrap_or("");
            let ws = mainwin::windows_where(sessions, |s| exposes(s, iface, caller));
            Ok(json!(ws.into_iter().map(|(w, _)| w).collect::<Vec<_>>()))
        }
        "window.call" => {
            let (win, iface) = (p["window"].as_str().unwrap_or(""), p["iface"].as_str().unwrap_or(""));
            let s = mainwin::windows_where(sessions, |s| exposes(s, iface, caller))
                .into_iter()
                .find(|(w, _)| w == win)
                .map(|(_, s)| s)
                .ok_or_else(|| format!("window {win} does not expose \"{iface}\" (closed or not published)"))?;
            ask_front(&s, "$iface", json!({"caller": caller, "iface": iface, "method": p["method"], "args": p["args"]})).await
        }
        "folder.fetch" => {
            let dir = st().plugs.iter().find(|q| q.id == caller).map(|q| q.dir.to_string_lossy().into_owned()).ok_or("unknown plugin")?;
            let (sub, url) = (p["sub"].as_str().unwrap_or("").to_string(), p["url"].as_str().unwrap_or("").to_string());
            let key = format!("{dir}\n{sub}\n{url}");
            let caller = caller.to_string();
            fetch_once(key, move || fetch_via_window(sessions, caller, dir, sub, url)).await
        }
        // 알림 (ticket notify-options, 와이어 v57) — 옵션 검사와 보낸 카드 찾기는 창이 한다. 답을 기다려 틀린 옵션을 main 에 돌려준다.
        // clear 가 있으면 그 main(tmux 를 주면 그 카드)의 알림을 비활성으로
        "notify" => {
            let tmux = p["tmux"].as_str();
            let (_, s) = main_or_any(sessions, tmux).ok_or("no window is connected")?;
            let params = match p.get("clear").filter(|c| !c.is_null()) {
                Some(c) => json!({"plugin": caller, "tmux": tmux, "clear": c}),
                None => json!({"plugin": caller, "tmux": tmux, "message": p["message"], "opts": p["opts"]}),
            };
            ask_front(&s, "$notify", params).await.map(|_| Value::Null)
        }
        // 이 호스트에 없는 동사 — 내장(창 기능)·기존 방식 플러그인의 동사. tmux 를 주면 그 터미널을 연 창 가운데 메인 창만 — 다른
        // 워크스페이스 창으로 넘기면 card.new 같은 동사가 엉뚱한 곳에 연다 (셸 동사와 같은 규칙, 4단계). 없으면 데몬 전체의 메인 창
        "verb.run" => {
            // `$` 이름은 데몬이 창에 보내는 내부 요청이다 — 셸 동사와 같이 main 도 흉내 내지 못한다
            let name = p["name"].as_str().unwrap_or("");
            if name.starts_with('$') {
                return Err(format!("unknown verb: {name}"));
            }
            let tmux = p["tmux"].as_str();
            let (_, s) = mainwin::main_window(sessions, tmux).ok_or_else(|| match tmux {
                Some(t) => format!("no window has terminal {t} open"),
                None => "no window is connected".to_string(),
            })?;
            let cwd = p["cwd"].as_str().map_or_else(|| s.root.to_string_lossy().into_owned(), str::to_string);
            ask_front(&s, name, json!({"args": p["argv"], "cwd": cwd, "tmux": tmux})).await
        }
        _ => Err(format!("unknown main api call: {method}")),
    }
}

/// main 의 folder.fetch 가 창을 기다리는 한도 — 데몬 기동·Restart Mains 직후의 activate 는 창이 붙기 직전일 때가 많다
const FETCH_WAIT: Duration = Duration::from_secs(60);

/// 창에 맡긴 받기 한 건의 상한 — 답이 끝내 오지 않아도(창 연결이 다른 연결에 넘어가 답이 사라지는 등) 합치기 자리가 데몬이 사는
/// 동안 막히지 않게
const FETCH_LIMIT: Duration = Duration::from_secs(30 * 60);

/// 받는 중인 `<dir>\n<sub>\n<url>` → 함께 기다리는 쪽들 — 같은 받기를 두 번 돌리지 않는다 (relay 는 같은 자리 동시 받기를 409 로 거부)
type FetchWaiters = Vec<oneshot::Sender<Result<Value, String>>>;
fn fetching() -> &'static Mutex<HashMap<String, FetchWaiters>> {
    static F: OnceLock<Mutex<HashMap<String, FetchWaiters>>> = OnceLock::new();
    F.get_or_init(Default::default)
}

/// 합치기 자리의 주인 — 어떤 길로 끝나든(태스크 취소 포함) 자리를 비우고, 결과를 받지 못한 쪽들에는 오류를 준다
struct FetchOwner(String);
impl Drop for FetchOwner {
    fn drop(&mut self) {
        let waiters = fetching().lock().unwrap_or_else(|e| e.into_inner()).remove(&self.0).unwrap_or_default();
        for tx in waiters {
            let _ = tx.send(Err("the download was abandoned".into()));
        }
    }
}

/// folder.fetch 한 건 — 같은 key 의 받기가 진행 중이면 그 결과를, 아니면 run 을 돌려 기다리던 쪽들에도 나눈다
async fn fetch_once<F, Fut>(key: String, run: F) -> Result<Value, String>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<Value, String>>,
{
    let joined = {
        let mut f = fetching().lock().unwrap_or_else(|e| e.into_inner());
        match f.get_mut(&key) {
            Some(w) => {
                let (tx, rx) = oneshot::channel();
                w.push(tx);
                Some(rx)
            }
            None => {
                f.insert(key.clone(), Vec::new());
                None
            }
        }
    };
    if let Some(rx) = joined {
        return rx.await.unwrap_or_else(|_| Err("the download was abandoned".into()));
    }
    let owner = FetchOwner(key);
    let out = run().await;
    let waiters = fetching().lock().unwrap_or_else(|e| e.into_inner()).remove(&owner.0).unwrap_or_default();
    for tx in waiters {
        let _ = tx.send(out.clone());
    }
    out
}

/// 이 머신의 메인 창(데몬 전체 단위)에 `$fetch` {dir, sub, url} — 답은 창의 api.folder.fetch 와 같은 {manifest}. 창을 기다리는
/// 사이 그 플러그인이 꺼지거나 사라지면 받지 않는다 (창에 맡긴 뒤에는 끝까지 간다)
async fn fetch_via_window(sessions: &Sessions, caller: String, dir: String, sub: String, url: String) -> Result<Value, String> {
    let until = Instant::now() + FETCH_WAIT;
    let s = loop {
        if !st().plugs.iter().any(|q| q.id == caller && runnable(q)) {
            return Err(format!("plugin \"{caller}\" was stopped before the download started"));
        }
        if let Some((_, s)) = mainwin::main_window(sessions, None) {
            break s;
        }
        if Instant::now() >= until {
            return Err(format!("no window is connected to this machine to download through (waited {}s)", FETCH_WAIT.as_secs()));
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    };
    tokio::time::timeout(FETCH_LIMIT, ask_front(&s, "$fetch", json!({"dir": dir, "sub": sub, "url": url})))
        .await
        .unwrap_or_else(|_| Err(format!("the window did not finish the download within {} minutes", FETCH_LIMIT.as_secs() / 60)))
}

/// 그 터미널(tmux)의 메인 창, 그 터미널을 연 창이 없으면 이 머신의 메인 창 (notify — verb.run·window.main 은 단위를 엄격히 지킨다)
fn main_or_any(sessions: &Sessions, tmux: Option<&str>) -> Option<(String, Arc<Session>)> {
    mainwin::main_window(sessions, tmux).or_else(|| tmux.and_then(|_| mainwin::main_window(sessions, None)))
}

/// 그 세션의 창이 caller 에게 보이는 인터페이스를 공개했는가 — `<플러그인>/<이름>`, scope own 은 그 플러그인의 main 에만
fn exposes(s: &Session, iface: &str, caller: &str) -> bool {
    s.ifaces.lock().unwrap_or_else(|e| e.into_inner()).iter().any(|i| {
        let full = format!("{}/{}", i["plugin"].as_str().unwrap_or(""), i["name"].as_str().unwrap_or(""));
        full == iface && (i["scope"].as_str() != Some("own") || i["plugin"].as_str() == Some(caller))
    })
}

/// 세션의 창에 front 요청 하나 — 답(requestReply)을 기다린다
async fn ask_front(s: &Arc<Session>, method: &str, params: Value) -> Result<Value, String> {
    let (tx, mut rx) = mpsc::unbounded_channel();
    front::request(&s.pending, &s.sink, &tx, json!(0), method, params);
    let line = rx.recv().await.ok_or("window connection closed")?;
    let v: Value = serde_json::from_str(&line).map_err(crate::err)?;
    match v.get("error").filter(|e| !e.is_null()) {
        Some(e) => Err(e.as_str().map_or_else(|| e.to_string(), str::to_string)),
        None => Ok(v["result"].clone()),
    }
}

/// 서비스 출력 한 줄(serviceMessage 사건) — 그 플러그인의 main 에도 (services.onMessage)
pub(crate) fn service_message(plugin: &str, ev: &Value) {
    let gen = {
        let st = st();
        match (&st.host, st.plugs.iter().any(|p| p.id == plugin && runnable(p))) {
            (Some(h), true) => h.gen,
            _ => return,
        }
    };
    host_send(gen, json!({"op": "service", "id": plugin, "event": ev}));
}

// ---------------------------------------------------------------- storage·설정값·끄기 (이 머신의 plugin-data/<id>.json)

fn data_lock() -> std::sync::MutexGuard<'static, ()> {
    static L: Mutex<()> = Mutex::new(());
    L.lock().unwrap_or_else(|e| e.into_inner())
}

fn data_file(id: &str) -> Option<PathBuf> {
    id_ok(id).then_some(())?;
    Some(superlite_common::config_dir()?.join("plugin-data").join(format!("{id}.json")))
}

fn data_read(id: &str) -> Value {
    let v = data_file(id).and_then(|f| std::fs::read_to_string(f).ok()).and_then(|t| serde_json::from_str::<Value>(&t).ok());
    match v {
        Some(v @ Value::Object(_)) => v,
        _ => json!({}),
    }
}

fn data_write(id: &str, v: &Value) -> Result<(), String> {
    let f = data_file(id).ok_or("invalid plugin id")?;
    std::fs::create_dir_all(f.parent().unwrap()).map_err(crate::err)?;
    let tmp = f.with_extension(format!("json.{}.tmp", std::process::id()));
    std::fs::write(&tmp, format!("{}\n", serde_json::to_string_pretty(v).unwrap_or_default())).map_err(crate::err)?;
    std::fs::rename(&tmp, &f).map_err(crate::err)
}

/// 매니페스트 settings.items 의 기본값
fn setting_defaults(id: &str) -> serde_json::Map<String, Value> {
    let st = st();
    let mut out = serde_json::Map::new();
    if let Some(items) = st.plugs.iter().find(|p| p.id == id).and_then(|p| p.manifest["settings"]["items"].as_array()) {
        for it in items {
            if let (Some(k), Some(d)) = (it["key"].as_str(), it.get("default")) {
                out.insert(k.to_string(), d.clone());
            }
        }
    }
    out
}

/// data{id, area: storage|settings, op: get|set|all, key?, value?} — 설정의 get·all 은 저장값이 없으면 매니페스트 기본값.
/// set 의 value 가 null 이면 지운다. 설정값이 바뀌면 창들(mainSetting)과 main(settings.onChange)에 알린다
fn data_op(p: &Value) -> Result<Value, String> {
    let id = p["id"].as_str().ok_or("id 없음")?;
    let area = match p["area"].as_str() {
        Some(a @ ("storage" | "settings")) => a,
        _ => return Err("area must be storage or settings".into()),
    };
    let key = p["key"].as_str();
    match p["op"].as_str() {
        Some("get") => {
            let k = key.ok_or("key 없음")?;
            let v = data_read(id)[area][k].clone();
            Ok(if v.is_null() && area == "settings" { setting_defaults(id).remove(k).unwrap_or(Value::Null) } else { v })
        }
        Some("all") => {
            let mut out = if area == "settings" { setting_defaults(id) } else { serde_json::Map::new() };
            if let Some(m) = data_read(id)[area].as_object() {
                out.extend(m.clone());
            }
            Ok(Value::Object(out))
        }
        Some("set") => {
            let k = key.ok_or("key 없음")?;
            let value = p.get("value").cloned().unwrap_or(Value::Null);
            {
                let _g = data_lock();
                let mut v = data_read(id);
                if !v[area].is_object() {
                    v[area] = json!({});
                }
                let m = v[area].as_object_mut().unwrap();
                if value.is_null() {
                    m.remove(k);
                } else {
                    m.insert(k.to_string(), value.clone());
                }
                data_write(id, &v)?;
            }
            if area == "settings" {
                let shown = if value.is_null() { setting_defaults(id).remove(k).unwrap_or(Value::Null) } else { value };
                if let Some(s) = SESSIONS.get() {
                    crate::broadcast(s, json!({"event": "mainSetting", "id": id, "key": k, "value": shown}).to_string());
                }
                let gen = st().host.as_ref().map(|h| h.gen);
                if let Some(g) = gen {
                    host_send(g, json!({"op": "setting", "id": id, "key": k, "value": shown}));
                }
            }
            Ok(json!({"ok": true}))
        }
        _ => Err("op must be get, set or all".into()),
    }
}

// ---------------------------------------------------------------- 창의 요청 (와이어 v43)

/// mainList — 목록 (켤 main 이 있는데 호스트가 없으면 다시 시도한다 — node 설치를 맡을 창이 이제 붙었을 수 있다) ·
/// mainReload — 다시 훑고 호스트를 새로 · mainEnable{id, on} — 이 머신에서 켜고 끄기 · mainData{…} — storage·설정값 ·
/// mainCall{id, iface, method, args} — main 이 api.expose 한 함수 (와이어 v44) · mainUninstall{id} — 제거 직전 (와이어 v47)
pub(crate) async fn request(method: &str, p: &Value) -> Result<Value, String> {
    match method {
        "mainList" => {
            kick();
            let v = list_json(&st());
            Ok(v)
        }
        "mainReload" => {
            refresh().await;
            Ok(list_json(&st()))
        }
        "mainEnable" => {
            let id = p["id"].as_str().ok_or("id 없음")?.to_string();
            let on = p["on"].as_bool().unwrap_or(true);
            tokio::task::spawn_blocking(move || {
                let _g = data_lock();
                let mut v = data_read(&id);
                if on {
                    v.as_object_mut().map(|m| m.remove("disabled"));
                } else {
                    v["disabled"] = json!(true);
                }
                data_write(&id, &v)
            })
            .await
            .map_err(crate::err)??;
            refresh().await;
            Ok(list_json(&st()))
        }
        "mainData" => {
            let p = p.clone();
            tokio::task::spawn_blocking(move || data_op(&p)).await.map_err(crate::err)?
        }
        // 와이어 v44 (3단계) — 창이 그 플러그인의 renderer·화면 대신 부른다 (다른 플러그인 코드가 부르지 못하게 거르는 것은 창 몫)
        "mainCall" => {
            let id = p["id"].as_str().ok_or("id 없음")?;
            match st().plugs.iter().find(|x| x.id == id) {
                None => return Err(format!("plugin \"{id}\" has no main on this machine")),
                Some(x) if x.disabled => return Err(format!("plugin \"{id}\" is disabled on this machine")),
                Some(x) if x.bad => return Err(format!("plugin \"{id}\" was rejected: {}", x.error.as_deref().unwrap_or("bad manifest"))),
                Some(_) => {}
            }
            ensure().await;
            ask_host(json!({"op": "invoke", "id": id, "iface": p["iface"], "method": p["method"], "args": p["args"]})).await
        }
        // 와이어 v47 — 창이 플러그인 폴더를 지우기 직전에 한 번 (사용자 결정 2026-10-17: superlite-for-agents 를 지우면 에이전트에서도
        // 뺀다). main 의 uninstall 을 부른다. main 이 없거나 꺼졌거나 거부된 플러그인은 부르지 않고 null — 제거는 창이 이어 간다
        "mainUninstall" => {
            let id = p["id"].as_str().ok_or("id 없음")?;
            if !st().plugs.iter().any(|x| x.id == id && !x.disabled && !x.bad) {
                return Ok(Value::Null);
            }
            ensure().await;
            match tokio::time::timeout(UNINSTALL_WAIT, ask_host(json!({"op": "uninstall", "id": id}))).await {
                Ok(r) => r,
                Err(_) => Err(format!("the uninstall of \"{id}\" did not finish in {}s", UNINSTALL_WAIT.as_secs())),
            }
        }
        _ => Err(format!("unknown method {method}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 판은 주·부·수 모두 비교한다 — 22.21 은 모자라고 22.22.0 이상은 된다. 설치판은 최소 판을 넘는다
    #[test]
    fn node_version_compare() {
        assert_eq!(node_semver("v22.21.0"), Some([22, 21, 0]));
        assert_eq!(node_semver("v24.0.0-nightly20250101abc\n"), Some([24, 0, 0]));
        for bad in ["", "v22", "v22.22", "v22.x.0", "v22.22.0.1", "node"] {
            assert_eq!(node_semver(bad), None, "{bad}");
        }
        let ok = |v: &str| node_semver(v).is_some_and(|s| s >= NODE_MIN);
        for v in ["v22.22.0", "v22.22.1", "v22.23.0", "v23.0.0", "v100.0.0"] {
            assert!(ok(v), "{v}");
        }
        for v in ["v20.19.0", "v22.21.9", "v22.5.0", "v21.99.99", "v18.20.4"] {
            assert!(!ok(v), "{v}");
        }
        assert!(ok(&format!("v{NODE_VERSION}")));
    }

    /// 같은 key 의 받기는 한 번만 돌고 결과를 나눈다. 주인이 끝나지 않고 사라지면(취소) 기다리던 쪽은 오류를 받고 자리는 비워진다
    #[tokio::test]
    async fn fetch_once_merges_and_releases() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static RUNS: AtomicUsize = AtomicUsize::new(0);
        let key = "test-dir\nsub\nurl".to_string();
        let (go, wait) = oneshot::channel::<()>();
        let a = tokio::spawn(fetch_once(key.clone(), move || async move {
            RUNS.fetch_add(1, Ordering::SeqCst);
            let _ = wait.await;
            Ok(json!({"manifest": 1}))
        }));
        tokio::time::sleep(Duration::from_millis(50)).await;
        let b = tokio::spawn(fetch_once(key.clone(), || async {
            RUNS.fetch_add(1, Ordering::SeqCst);
            Ok(Value::Null)
        }));
        tokio::time::sleep(Duration::from_millis(50)).await;
        go.send(()).unwrap();
        assert_eq!(a.await.unwrap(), Ok(json!({"manifest": 1})));
        assert_eq!(b.await.unwrap(), Ok(json!({"manifest": 1})), "합류한 쪽도 같은 결과");
        assert_eq!(RUNS.load(Ordering::SeqCst), 1, "한 번만 받는다");
        assert!(!fetching().lock().unwrap().contains_key(&key));

        let key = "test-dir\nsub\nurl2".to_string();
        let a = tokio::spawn(fetch_once(key.clone(), std::future::pending::<Result<Value, String>>));
        tokio::time::sleep(Duration::from_millis(50)).await;
        let b = tokio::spawn(fetch_once(key.clone(), || async { Ok(Value::Null) }));
        tokio::time::sleep(Duration::from_millis(50)).await;
        a.abort();
        assert!(b.await.unwrap().unwrap_err().contains("abandoned"));
        assert!(!fetching().lock().unwrap().contains_key(&key), "자리가 비워진다");
    }

    fn plug(id: &str, deps: &[&str]) -> Plug {
        Plug {
            id: id.into(),
            dir: PathBuf::new(),
            manifest: json!({"id": id, "depends": deps}),
            disabled: false,
            bad: false,
            status: "waiting".into(),
            error: None,
        }
    }

    #[test]
    fn cycles_are_bad() {
        let mut ps = vec![plug("a", &["b^1.0.0 <1.5.0"]), plug("b", &["a"]), plug("c", &["a"]), plug("d", &["d"]), plug("e", &[])];
        mark_cycles(&mut ps);
        let bad: Vec<&str> = ps.iter().filter(|p| p.bad).map(|p| p.id.as_str()).collect();
        assert_eq!(bad, ["a", "b", "d"], "고리 위의 것과 자기 의존만 — 고리에 기대는 c 는 호스트가 depends 실패로 알린다");
        assert!(ps[0].error.as_deref().unwrap().contains("circular depends: a → b → a"));
    }

    #[test]
    fn manifest_check() {
        assert!(check(&json!({"id": "a", "main": "m.js"})).is_none(), "기존 방식");
        assert!(check(&json!({"id": "a", "apiVersion": 2, "type": "ui"})).is_none(), "ui");
        assert!(check(&json!({"id": "a", "apiVersion": 2, "main": "m.js"})).unwrap().is_ok());
        assert!(check(&json!({"id": "a", "apiVersion": 3, "main": "m.js"})).unwrap().is_err());
        let v = |verbs: Value| check(&json!({"id": "a", "apiVersion": 2, "main": "m.js", "verbs": verbs})).unwrap();
        assert!(v(json!([{"name": "hello"}, {"name": "hello.list", "visibility": "hidden"}])).is_ok());
        assert!(v(json!([{"name": "open"}])).unwrap_err().contains("built-in"));
        assert!(v(json!([{"name": "card.x"}])).unwrap_err().contains("built-in"));
        assert!(v(json!([{"name": "Hello"}])).is_err());
        assert!(v(json!([{"name": "a", "visibility": "secret"}])).is_err());
        assert!(v(json!([{"name": "a"}, {"name": "a"}])).is_err());
        assert!(v(json!([{"name": "agents.md"}])).unwrap_err().contains("built-in"), "심의 agents.md 를 가리지 않는다");
    }

    #[test]
    fn env_declaration() {
        let e = |env: Value| check(&json!({"id": "a", "apiVersion": 2, "main": "m.js", "env": env})).unwrap();
        assert!(e(json!(["SLCODE_SESSION_ID", "_X", "a1"])).is_ok());
        for bad in [json!("SLCODE_SESSION_ID"), json!(["SLCODE_*"]), json!(["1X"]), json!([""]), json!(["A-B"]), json!([1])] {
            assert!(e(bad.clone()).is_err(), "{bad}");
        }
        let shell = json!({"SLCODE_SESSION_ID": "s1", "GITHUB_TOKEN": "t", "HOME": "/h"});
        let picked = pick_env(&["SLCODE_SESSION_ID".into(), "CODEX_THREAD_ID".into()], &shell);
        assert_eq!(picked, json!({"SLCODE_SESSION_ID": "s1"}), "선언한 이름만, 셸에 없는 이름은 키도 없다");
        assert_eq!(pick_env(&["HOME".into()], &Value::Null), json!({}), "옛 심(env 없음)");
    }

    #[test]
    fn bin_declaration() {
        let e = |bin: Value| check(&json!({"id": "a", "apiVersion": 2, "main": "m.js", "bin": bin})).unwrap();
        assert!(e(json!({"slcode": "bin/linux-x64/bin/slcode", "a.b_c-1": "x"})).is_ok());
        for bad in [
            json!(["slcode"]),
            json!({"slcode": ""}),
            json!({"slcode": "/usr/bin/slcode"}),
            json!({"slcode": "bin/../../x"}),
            json!({"slcode": "C:\\x"}),
            json!({"slcode": 1}),
            json!({"superlite": "x"}),
            json!({"sl": "x"}),
            json!({"a/b": "x"}),
            json!({".x": "x"}),
        ] {
            assert!(e(bad.clone()).is_err(), "{bad}");
        }
    }

    /// 링크 폴더는 켜진 플러그인의 선언 그대로 — 대상이 아직 없어도 링크, 겹친 이름·꺼진 플러그인·선언에서 빠진 이름은 없다
    #[cfg(unix)]
    #[test]
    fn sync_bin_follows_declarations() {
        let root = std::env::temp_dir().join(format!("pcp-sync-bin-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dir = root.join("plugin-bin");
        let mk = |id: &str, bin: Value| {
            let mut p = plug(id, &[]);
            p.dir = root.join(id);
            p.manifest["bin"] = bin;
            p
        };
        let mut off = mk("off", json!({"offcmd": "x"}));
        off.disabled = true;
        let plugs = vec![
            mk("a", json!({"acmd": "bin/acmd", "dup": "d"})),
            mk("b", json!({"dup": "d"})),
            off,
        ];
        sync_bin(&dir, &plugs);
        let names = || {
            let mut v: Vec<String> = std::fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
            v.sort();
            v
        };
        assert_eq!(names(), ["acmd"]);
        assert_eq!(std::fs::read_link(dir.join("acmd")).unwrap(), root.join("a/bin/acmd"), "대상이 아직 없어도 링크");
        // 경로가 바뀐 판·사라진 플러그인·손으로 넣은 파일
        std::fs::write(dir.join("stray"), "").unwrap();
        sync_bin(&dir, &[mk("a", json!({"acmd": "bin/v2/acmd"}))]);
        assert_eq!(names(), ["acmd"]);
        assert_eq!(std::fs::read_link(dir.join("acmd")).unwrap(), root.join("a/bin/v2/acmd"));
        sync_bin(&dir, &[]);
        assert!(names().is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn builtin_verb_table() {
        let verbs: Vec<Value> = serde_json::from_str(BUILTIN_VERBS).expect("verbs.json");
        let mut names = Vec::new();
        for v in &verbs {
            let name = v["name"].as_str().unwrap();
            assert!(name_ok(name), "{name}");
            assert!(RESERVED.contains(&name.split('.').next().unwrap()), "{name} 의 첫 이름이 RESERVED 에 없다");
            let vis = v["visibility"].as_str().unwrap();
            assert!(matches!(vis, "advertise" | "normal" | "hidden"), "{name}: {vis}");
            assert_eq!(vis == "advertise", v["description"].is_string(), "{name}: 광고 동사만 description 을 가진다");
            assert!(!names.contains(&name), "{name} 중복");
            names.push(name);
        }
    }
}
