//! 상태 보관소 중계 (와이어 v34 `store*`, ticket card-ledger-daemon). 프런트는 보관소(statestore 모듈의 별도 프로세스)에 직접
//! 붙지 않는다 — 원격은 relay 뒤의 본 데몬만 닿기 때문이다. 본 데몬은 보관소에 연결 하나를 두고 프런트의 `store*` 요청에 그
//! 연결의 root 를 실어 넘기고, 보관소의 알림을 같은 root 의 프런트들에 `store` 이벤트로 방송한다.
//!
//! 보관소는 기록·판정·방송만 하므로 부작용은 여기서 한다: 제거된 터미널 card 의 tmux 세션 종료(요청을 받은 본 데몬),
//! cardRemoved 알림마다 그 card 의 종속(owned) 서비스 release (멱등 — 여러 본 데몬이 받아도 무해).
//!
//! 터미널 소속의 원본은 보관소다 (사용자 결정 2026-09-30). tmux 세션 환경변수(덱 id·덱 이름·그룹)는 옛 빌드가 읽도록 계속
//! 적기만 한다. 보관소와 tmux 의 어긋남은 reconcile 이 맞춘다 — 사라진 세션의 card 는 'exited' 로 지우고, 보관소가 모르는
//! 세션(처음 보는 root, 옛 빌드가 만든 터미널)은 그 세션의 덱 id 를 열쇠로 들인다.
//!
//! 보관소 부재·인계 중: 접속하지 못하면 보관소를 띄우고(자기 바이너리 `--statestore`) RETRY 동안 다시 시도한다. 끝내
//! 실패하면 에러 — 프런트는 마지막 snapshot 을 보이고 변경만 막는다. 다시 붙으면 구독과 각 프런트의 open 을 되살리고
//! `resync` 를 방송한다 (프런트가 snapshot 을 다시 받는다).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};
use tokio::sync::oneshot;

use crate::{broadcast_root, log_line, service, statestore, tmux, Session, Sessions};

/// 보관소에 닿지 못할 때 다시 시도하는 시간 — 인계(파일 확정 + 주소 교체)와 기동이 이 안에 끝난다
const RETRY: Duration = Duration::from_secs(5);

/// 연결이 끊겼다(다시 시도할 일) / 보관소가 거절했다(그대로 돌려줄 에러)
enum Fail {
    Lost,
    App(String),
}

struct Link {
    tx: UnboundedSender<String>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>,
    dead: AtomicBool,
}

struct Ctx {
    sessions: Sessions,
    rt: tokio::runtime::Handle,
}

static CTX: OnceLock<Ctx> = OnceLock::new();
static LINK: tokio::sync::Mutex<Option<Arc<Link>>> = tokio::sync::Mutex::const_new(None);
static NEXT: AtomicU64 = AtomicU64::new(1);
/// 이 본 데몬이 구독한 root — 다시 붙을 때 되살린다
static ROOTS: Mutex<Option<HashSet<String>>> = Mutex::new(None);
/// 붙어 있는 각 프런트가 연 deck — 프런트 id → (root, 열쇠들). 보관소는 메모리에만 두므로 다시 붙을 때 되살린다
static OPEN: Mutex<Option<HashMap<String, (String, Value)>>> = Mutex::new(None);
/// 한 번이라도 붙었는가 — 그 뒤의 접속은 재접속이라 resync 를 방송한다
static EVER: AtomicBool = AtomicBool::new(false);

/// main 이 기동 때 한 번 — 알림 방송에 쓸 세션 맵과 런타임 (터미널 reader 스레드가 reconcile 을 부른다)
pub(crate) fn init(sessions: Sessions) {
    let _ = CTX.set(Ctx { sessions, rt: tokio::runtime::Handle::current() });
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// 보관소 프로세스를 띄운다 — spawn_self_daemon 과 같은 정책 (자기 프로세스 그룹, stderr 는 데몬 로그). 이미 같거나 더 새
/// 보관소가 있으면 그 자식은 바로 물러난다
fn spawn_statestore() {
    static LAST: Mutex<Option<Instant>> = Mutex::new(None);
    {
        let mut last = lock(&LAST);
        if last.is_some_and(|t| t.elapsed() < Duration::from_secs(1)) {
            return;
        }
        *last = Some(Instant::now());
    }
    let Ok(bin) = std::env::current_exe() else { return };
    let mut cmd = std::process::Command::new(bin);
    cmd.arg("--statestore");
    cmd.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null());
    cmd.stderr(superlite_common::daemon_log_file().map_or_else(std::process::Stdio::null, std::process::Stdio::from));
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x0800_0000 | 0x0000_0200);
    if let Ok(mut child) = cmd.spawn() {
        std::thread::spawn(move || {
            let _ = child.wait();
        });
    }
}

async fn raw(link: &Link, method: &str, params: Value) -> Result<Value, Fail> {
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = oneshot::channel();
    lock(&link.pending).insert(id, tx);
    // 넣은 뒤에 확인한다 — reader 가 그 사이 끝났으면 pending 을 비운 뒤라 영영 응답이 없다
    if link.dead.load(Ordering::SeqCst) || link.tx.send(json!({"id": id, "method": method, "params": params}).to_string()).is_err() {
        lock(&link.pending).remove(&id);
        return Err(Fail::Lost);
    }
    // 응답을 무한히 기다리지 않는다 — 주소는 쥐었지만 멈춘 보관소면 RETRY 뒤 Lost (호출자가 다시 시도하다 에러로 끝낸다)
    let Ok(out) = tokio::time::timeout(RETRY, rx).await else {
        lock(&link.pending).remove(&id);
        link.dead.store(true, Ordering::SeqCst);
        return Err(Fail::Lost);
    };
    match out {
        Ok(Ok(v)) => Ok(v),
        Ok(Err(e)) if e == "handoff" => Err(Fail::Lost), // 인계 중 — 새 보관소에 다시 보낸다
        Ok(Err(e)) => Err(Fail::App(e)),
        Err(_) => Err(Fail::Lost),
    }
}

/// 보관소 알림 → 프런트 `store` 이벤트. 와이어의 `event` 는 본 데몬 이벤트 이름이라 보관소의 것은 `type` 으로 옮기고 root 는
/// 뺀다 (프런트는 attach 한 root 의 것만 받는다)
fn on_event(mut v: Value) {
    let Some(ctx) = CTX.get() else { return };
    let Some(root) = v["root"].as_str().map(PathBuf::from) else { return };
    if v["event"] == "cardRemoved" {
        if let Some(card) = v["card"].as_str().map(str::to_string) {
            let (root, sessions) = (root.clone(), ctx.sessions.clone());
            tokio::spawn(async move {
                let (tx, _rx) = unbounded_channel();
                let _ = service::request("serviceRelease", &json!({"owner": card}), &root, &sessions, &tx).await;
            });
        }
    }
    let m = v.as_object_mut().unwrap();
    m.remove("root");
    let kind = m.remove("event").unwrap_or(Value::Null);
    m.insert("type".into(), kind);
    m.insert("event".into(), json!("store"));
    broadcast_root(&ctx.sessions, &root, v.to_string());
}

/// 끊긴 뒤 다시 붙기 — 반환형을 dyn 으로 적는다 (link 가 띄우는 reader 가 다시 link 를 부르는 재귀라 Send 추론이 돌지 않는다)
fn reconnect() -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    Box::pin(async {
        let deadline = Instant::now() + RETRY;
        while link().await.is_err() && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
}

/// 살아 있는 연결을 돌려주거나 새로 붙는다. 붙지 못하면 보관소를 띄우고 Err (호출자가 다시 시도한다)
async fn link() -> Result<Arc<Link>, Fail> {
    let mut slot = LINK.lock().await;
    if let Some(l) = slot.as_ref().filter(|l| !l.dead.load(Ordering::SeqCst)) {
        return Ok(l.clone());
    }
    // 붙어 있다가 끊긴 직후에는 띄우지 않고 기다린다 — 인계 중의 틈(옛 보관소가 주소를 놓고 새 보관소가 잡기 전)에 옛 빌드의
    // 본 데몬이 자기 보관소를 띄우면 그것이 주소를 먼저 잡아 인계가 되풀이된다 (실측 2026-09-30, 세 번 뒤집힘)
    static DOWN: Mutex<Option<Instant>> = Mutex::new(None);
    let Ok(stream) = statestore::connect(&superlite_common::statestore_path()).await else {
        let since = *lock(&DOWN).get_or_insert_with(Instant::now);
        if !EVER.load(Ordering::SeqCst) || since.elapsed() >= Duration::from_secs(1) {
            spawn_statestore();
        }
        return Err(Fail::Lost);
    };
    *lock(&DOWN) = None;
    let (rd, mut wr) = tokio::io::split(stream);
    let (tx, mut rx) = unbounded_channel::<String>();
    let l = Arc::new(Link { tx, pending: Mutex::new(HashMap::new()), dead: AtomicBool::new(false) });
    tokio::spawn(async move {
        while let Some(mut s) = rx.recv().await {
            s.push('\n');
            if wr.write_all(s.as_bytes()).await.is_err() {
                break;
            }
        }
    });
    let l2 = l.clone();
    tokio::spawn(async move {
        let mut lines = BufReader::new(rd).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
            if v["event"].is_string() {
                on_event(v);
            } else if let Some(tx) = v["id"].as_u64().and_then(|id| lock(&l2.pending).remove(&id)) {
                let _ = tx.send(match v["error"].as_str() {
                    Some(e) => Err(e.to_string()),
                    None => Ok(v["result"].clone()),
                });
            }
        }
        l2.dead.store(true, Ordering::SeqCst);
        lock(&l2.pending).clear(); // 기다리던 요청은 Lost 로 깨어난다
        // 보관소는 연결이 있는 동안 스스로 끝나지 않는다 — 끊겼다면 인계(또는 비정상 종료)다. 다음 요청을 기다리지 않고 다시
        // 붙는다: 그 사이의 알림을 놓친 프런트가 resync 로 snapshot 을 다시 받아야 한다
        tokio::spawn(reconnect());
    });
    let hello = raw(&l, "hello", json!({"proto": statestore::PROTO, "build": superlite_common::COMMIT})).await?;
    // 더 옛 보관소다 — 이 빌드의 보관소를 띄워 인계받게 하고, 이 연결은 쓰지 않는다 (호출자가 새 보관소에 다시 붙는다)
    if hello["proto"].as_u64() != Some(statestore::PROTO) {
        l.dead.store(true, Ordering::SeqCst);
        return Err(Fail::App(format!("상태 보관소 프로토콜이 다르다 ({} ≠ {})", hello["proto"], statestore::PROTO)));
    }
    if hello["version"].as_u64().unwrap_or(0) < statestore::VERSION {
        spawn_statestore();
        return Err(Fail::Lost);
    }
    let roots: Vec<String> = lock(&ROOTS).iter().flatten().cloned().collect();
    for r in &roots {
        raw(&l, "subscribe", json!({"root": r})).await?;
    }
    let open: Vec<(String, (String, Value))> = lock(&OPEN).iter().flatten().map(|(k, v)| (k.clone(), v.clone())).collect();
    for (front, (root, decks)) in open {
        raw(&l, "openDecks", json!({"root": root, "front": front, "decks": decks})).await?;
    }
    if EVER.swap(true, Ordering::SeqCst) {
        if let Some(ctx) = CTX.get() {
            for r in &roots {
                broadcast_root(&ctx.sessions, Path::new(r), json!({"event": "store", "type": "resync"}).to_string());
            }
        }
    }
    *slot = Some(l.clone());
    Ok(l)
}

/// 보관소 요청 한 건 — 닿지 못하면 RETRY 동안 다시 시도한다. params 에는 root 가 들어 있어야 한다
async fn call(method: &str, params: Value) -> Result<Value, String> {
    let root = params["root"].as_str().unwrap_or("").to_string();
    let deadline = Instant::now() + RETRY;
    loop {
        let out = async {
            let l = link().await?;
            if lock(&ROOTS).get_or_insert_with(HashSet::new).insert(root.clone()) {
                if let Err(e) = raw(&l, "subscribe", json!({"root": root})).await {
                    lock(&ROOTS).as_mut().unwrap().remove(&root);
                    return Err(e);
                }
            }
            raw(&l, method, params.clone()).await
        }
        .await;
        match out {
            Ok(v) => return Ok(v),
            Err(Fail::App(e)) => return Err(e),
            Err(Fail::Lost) if Instant::now() >= deadline => return Err("상태 보관소에 닿지 못했다".into()),
            Err(Fail::Lost) => tokio::time::sleep(Duration::from_millis(100)).await,
        }
    }
}

/// 본 데몬이 만드는 열쇠·card id — `<접두><16진>`. 시각·pid·순번을 섞어 본 데몬이 여럿이어도 겹치지 않는다
fn fresh_id(prefix: &str) -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(0);
    let n = superlite_common::fnv64(format!("{t}-{}-{}", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed)).as_bytes());
    format!("{prefix}{:012x}", n >> 16)
}

/// 프런트 id — attach 의 session id, 익명 세션은 그 세션 객체의 주소
fn front_of(s: &Arc<Session>) -> String {
    s.id.clone().unwrap_or_else(|| format!("anon-{:p}", Arc::as_ptr(s)))
}

/// 보관소와 tmux 를 맞춘다 (tmux 방식만). 사라진 세션의 터미널 card 는 'exited' 로 지운다 — 서버가 다시 떠 같은 id 를 새
/// 세션이 받은 경우는 desc.created 로 가려낸다. 보관소가 모르는 세션은 그 세션의 덱 id 를 열쇠로 들이고, 그때 새로 생긴 deck
/// 에는 세션이 들고 있던 덱 이름을 옮긴다. 요청이 모두 멱등이라 본 데몬 여럿이 함께 해도 무해하다
async fn reconcile(root: &Path) -> Result<(), String> {
    static BUSY: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let tmux::Mode::Tmux { bin } = tmux::mode() else { return Ok(()) };
    let _one = BUSY.lock().await;
    // snapshot 을 먼저, tmux 목록을 나중에 읽는다 — 거꾸로면 그 사이 만들어져 등록된 터미널이 snapshot 에는 있고 목록에는 없어
    // exited 로 지워진다. 이 순서의 틈(등록 전 세션이 목록에만 있음)은 같은 deck 으로의 멱등 등록이라 무해하다
    let root_s = root.to_string_lossy().into_owned();
    let snap = call("snapshot", json!({"root": root_s})).await?;
    let live = tmux::list(bin, Some(root)).await?;
    let root = root_s;
    let mut known: HashSet<&str> = HashSet::new();
    for c in snap["cards"].as_array().into_iter().flatten().filter(|c| c["kind"] == "terminal") {
        let id = c["id"].as_str().unwrap_or("");
        let alive = live.iter().find(|l| l["id"] == id).is_some_and(|l| c["desc"]["created"].is_null() || c["desc"]["created"] == l["created"]);
        if alive {
            known.insert(id);
        } else {
            call("cardRemove", json!({"root": root, "card": id, "reason": "exited"})).await?;
        }
    }
    let mut decks: HashSet<String> = snap["decks"].as_array().into_iter().flatten().filter_map(|d| d["key"].as_str().map(str::to_string)).collect();
    for l in live.iter().filter(|l| !known.contains(l["id"].as_str().unwrap_or(""))) {
        let deck = l["deck"].as_str().unwrap_or("");
        let card = json!({"id": l["id"], "kind": "terminal", "desc": {"created": l["created"]}, "group": l["group"]});
        call("cardAdd", json!({"root": root, "deck": deck, "card": card})).await?;
        if decks.insert(deck.to_string()) && l["deckName"].is_string() {
            call("deckRename", json!({"root": root, "deck": deck, "name": l["deckName"]})).await?;
        }
    }
    Ok(())
}

/// 터미널이 끝났다 (term 의 reader 스레드) — 그 tmux 세션이 사라졌으면 card 를 'exited' 로 지운다. 이 본 데몬이 보관소를 쓴
/// 적이 없는 root 면 아무것도 하지 않는다 (옛 프런트만 붙은 데몬이 보관소를 띄우지 않게)
pub(crate) fn term_ended(root: &Path) {
    let Some(ctx) = CTX.get() else { return };
    if !lock(&ROOTS).as_ref().is_some_and(|r| r.contains(root.to_string_lossy().as_ref())) {
        return;
    }
    let root = root.to_path_buf();
    ctx.rt.spawn(async move {
        if let Err(e) = reconcile(&root).await {
            log_line(&format!("superlite-daemon: statestore reconcile 실패: {e}"));
        }
    });
}

/// 프런트 연결이 끊겼다 (main ConnCleanup) — 그 프런트가 연 deck 을 버린다 ("닫힌 창은 세지 않는다")
pub(crate) fn front_gone(s: &Arc<Session>) {
    let front = front_of(s);
    let Some((root, _)) = lock(&OPEN).as_mut().and_then(|m| m.remove(&front)) else { return };
    if let Some(ctx) = CTX.get() {
        ctx.rt.spawn(async move {
            let _ = call("openDecks", json!({"root": root, "front": front, "decks": []})).await;
        });
    }
}

/// 카드의 터미널 git 인증 모드를 두는 card state 열쇠 — 플러그인 card 의 shared 열쇠와 겹치지 않게 접두를 붙인다
const GIT_AUTH: &str = "superlite.gitAuth";

/// 카드의 터미널 git 인증 모드 deny|ask (None = allow) — 원본은 보관소의 card state (ticket superlite-agent-skills, 사용자 결정
/// 2026-10-15). tmux 세션 환경에 두면 카드 안 프로세스가 `tmux set-environment` 로 풀 수 있다. 보관소에 값이 없고 옛 빌드가
/// 환경에 남긴 값(legacy)이 있으면 옮긴다
pub(crate) async fn git_auth(root: &str, id: &str, legacy: Option<&str>) -> Result<Option<String>, String> {
    let v = call("stateGet", json!({"root": root, "card": id, "key": GIT_AUTH})).await?;
    if let Some(m) = v["value"].as_str() {
        return Ok(Some(m.to_string()));
    }
    let Some(m) = legacy.filter(|m| matches!(*m, "deny" | "ask")) else { return Ok(None) };
    set_git_auth(root, id, Some(m)).await?;
    Ok(Some(m.to_string()))
}

/// 모드 지정·해제 (None = allow). 보관소가 아직 모르는 card 면 reconcile 로 들인 뒤 한 번 더. 끝에 세션 환경의 옛 값을 지운다
pub(crate) async fn set_git_auth(root: &str, id: &str, mode: Option<&str>) -> Result<(), String> {
    let p = json!({"root": root, "card": id, "key": GIT_AUTH, "value": mode});
    if call("stateSet", p.clone()).await.is_err() {
        reconcile(Path::new(root)).await?;
        call("stateSet", p).await?;
    }
    if let tmux::Mode::Tmux { bin } = tmux::mode() {
        let _ = tmux::clear_git_auth(bin, id).await;
    }
    Ok(())
}

/// tmux 세션 환경변수에 옛 빌드가 읽는 값을 적는다 — 실패는 무시한다 (원본은 보관소다). 터미널 card 만 (id 가 `$…`)
async fn mirror(method: &str, p: &Value, out: &Value) {
    let tmux::Mode::Tmux { bin } = tmux::mode() else { return };
    let term = |v: &Value| v.as_str().filter(|id| id.starts_with('$')).map(str::to_string);
    let _ = match method {
        "cardAdd" | "cardMove" => {
            let id = if method == "cardAdd" { term(&p["card"]["id"]) } else { term(&p["card"]) };
            match (id, p["deck"].as_str()) {
                (Some(id), Some(deck)) => tmux::set_deck_id(bin, &id, deck).await,
                _ => Ok(()),
            }
        }
        "deckRename" => tmux::set_deck(bin, p["deck"].as_str().unwrap_or(""), p["name"].as_str().filter(|n| !n.is_empty())).await,
        _ => Ok(()),
    };
    // 그룹 — 보관소가 고친 card 전부 (주인의 그룹을 고치면 아래 card 도 따라간다, 와이어 v62). 새 card 가 그룹과 함께 온 것도 여기서 적는다
    if let Some(groups) = out["groups"].as_object() {
        for (id, g) in groups.iter().filter(|(id, _)| id.starts_with('$')) {
            let _ = tmux::set_group(bin, id, g.as_str()).await;
        }
    }
}

/// 프런트 요청 (와이어 v34) — storeSnapshot·storeDeckNew·storeDeckRename·storeCardAdd·storeCardMove·storeCardUpdate·
/// storeCardRemove·storeDeckRemove·storeOpenDecks·storeStateGet·storeStateSet, storeDeckUpdate(와이어 v36 — deck multi·unlinked, 같은 판에
/// storeCardUpdate name). params 는 보관소 요청에서 root 를 뺀 꼴
pub(crate) async fn request(method: &str, p: &Value, s: &Arc<Session>) -> Result<Value, String> {
    let inner = match method.strip_prefix("store") {
        Some(m) if !m.is_empty() => format!("{}{}", m[..1].to_lowercase(), &m[1..]),
        _ => return Err(format!("unknown method: {method}")),
    };
    const ALLOWED: &[&str] =
        &["snapshot", "deckNew", "deckRename", "deckUpdate", "cardAdd", "cardMove", "cardUpdate", "cardRemove", "deckRemove", "openDecks", "stateGet", "stateSet"];
    if !ALLOWED.contains(&inner.as_str()) {
        return Err(format!("unknown method: {method}"));
    }
    let root = s.root.to_string_lossy().into_owned();
    let mut params = if p.is_object() { p.clone() } else { json!({}) };
    params["root"] = json!(root);
    match inner.as_str() {
        "snapshot" => {
            if let Err(e) = reconcile(&s.root).await {
                log_line(&format!("superlite-daemon: statestore reconcile 실패: {e}"));
            }
        }
        "openDecks" => {
            let front = front_of(s);
            let decks = if p["decks"].is_array() { p["decks"].clone() } else { json!([]) };
            let mut open = lock(&OPEN);
            let open = open.get_or_insert_with(HashMap::new);
            if decks.as_array().is_some_and(Vec::is_empty) {
                open.remove(&front);
            } else {
                open.insert(front.clone(), (root.clone(), decks));
            }
            params["front"] = json!(front);
        }
        // 터미널 card 에 세션 생성 시각을 적는다 — reconcile 이 서버 재기동 뒤 재사용된 id 를 가려낸다
        "cardAdd" if params["card"]["kind"] == "terminal" && !matches!(tmux::mode(), tmux::Mode::Tmux { .. }) => {
            return Err("tmux 를 쓰지 않는 데몬의 터미널은 보존하지 않는다".into());
        }
        // 열쇠·id 를 여기서 만든다 — 응답이 유실돼 다시 보내도 같은 것을 가리켜 중복이 생기지 않는다 (보관소는 같은 열쇠의 deckNew·
        // 같은 id 의 cardAdd 를 멱등으로 받는다)
        "deckNew" => params["key"] = json!(fresh_id("d")),
        "cardAdd" if !params["card"]["id"].is_string() => params["card"]["id"] = json!(fresh_id("c")),
        "cardAdd" if params["card"]["kind"] == "terminal" => {
            if let (tmux::Mode::Tmux { bin }, Some(id)) = (tmux::mode(), params["card"]["id"].as_str()) {
                let live = tmux::list(bin, Some(&s.root)).await.unwrap_or_default();
                if let Some(l) = live.iter().find(|l| l["id"] == id) {
                    if !params["card"]["desc"].is_object() {
                        params["card"]["desc"] = json!({});
                    }
                    params["card"]["desc"]["created"] = l["created"].clone();
                }
            }
        }
        _ => {}
    }
    let out = call(&inner, params.clone()).await?;
    mirror(&inner, &params, &out).await;
    // 제거된 터미널 card 는 tmux 세션도 끝낸다. 보존 끄기(unpreserve)는 card 가 프런트의 것으로 돌아갈 뿐이라 끝내지 않는다
    if let tmux::Mode::Tmux { bin } = tmux::mode() {
        let gone: Vec<&Value> = match inner.as_str() {
            "cardRemove" if p["reason"] != "unpreserve" => out["removed"].as_object().map(|_| &out["removed"]).into_iter().collect(),
            "deckRemove" => out["removed"].as_array().into_iter().flatten().collect(),
            _ => Vec::new(),
        };
        for c in gone.into_iter().filter(|c| c["kind"] == "terminal") {
            if let Some(id) = c["id"].as_str() {
                let _ = tmux::kill(bin, id).await;
            }
        }
    }
    Ok(out)
}
