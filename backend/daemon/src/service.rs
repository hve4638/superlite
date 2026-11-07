//! 백그라운드 서비스 (와이어 v33, ticket background-service — 사용자 결정 2026-09-25). 플러그인 앱(와이어 v30, plugin-apps)을
//! 흡수했다: 앱은 "워크스페이스 단위·stdio·상주" 서비스이고 kind 가 app 일 뿐이다.
//!
//! 서비스는 데몬이 tmux 세션 안에서 띄우는 상주 프로세스다 — 터미널과 같은 원장(세션 환경변수)이라 데몬·superlite 를
//! 내렸다 올려도 산다. 선언은 두 축이다: 공유 범위 unit(machine — 머신에 하나, workspace — root 마다 하나, card — owner
//! 카드마다 하나; 같은 범위 안에서 `<plugin>/<service>` 는 하나)과 수명 lifetime(persistent — stop·자진 종료로만 끝남,
//! transient — 연결이 모두 끊기고 TRANSIENT_GRACE 뒤 끝남, owned — 소속 카드가 제거될 때 serviceRelease 로 끝남). start 는
//! attach-or-start 다 — 같은 키가 이미 돌면 그것을 돌려준다 (키마다 async 잠금이라 동시에 불러도 하나만 뜬다). 연결(connect)을
//! 끊는 것은 detach 일 뿐이고 프로세스는 stop 이 죽인다.
//!
//! 통로 channel 은 셋이다. stdio 는 JSON 한 줄씩 중계한다 (종전 앱과 같다 — 메시지는 unit 의 청중에 serviceMessage 로 방송).
//! uds·tcp 는 서비스가 스스로 listen 하는 소켓에 데몬이 접속해 바이트를 해석 없이 연결(conn) 하나에 중계한다
//! (serviceData·serviceWrite, base64). 원격 워크스페이스도 원격 데몬이 자기 쪽에서 접속하므로 포트 포워드가 없다. 준비
//! 신호는 따로 없다: stdio 는 헬퍼 링크가 붙은 때, 소켓은 접속 시도가 성공한 때가 준비다 — connect 는 그때까지 기다리고
//! (기본 READY_DEFAULT, 요청의 timeout) 그 사이 서비스가 사라지면 바로 에러.
//!
//! tmux 방식에서 pane 이 바로 서비스 명령을 돌지 않고 이 바이너리의 헬퍼 모드 `--service-host`(host_main)가 돈다: pane 의
//! stdio 는 pty 라 데몬이 못 읽기 때문이다. 헬퍼는 서비스를 자식으로 띄우고(stdio 통로면 stdin/stdout 파이프, 소켓 통로면
//! 상속 — pane 이 곧 로그) 자기 제어 소켓(ENV_SVC_HOST, 세션 환경에 적힌 경로)을 연다. 데몬이 그 소켓에 접속한다 — 종전
//! 앱 헬퍼는 반대로 헬퍼가 자기 빌드의 데몬 소켓을 찾아가서 데몬 빌드가 바뀌면 다시 못 붙었다. 경로가 원장에 있으니 어느
//! 빌드의 데몬이든 목록을 읽고 붙는다 (붙은 데몬 전부에 출력을 보낸다). 링크가 없는 동안의 stdout JSON 은 헬퍼가
//! BACKLOG_MAX 줄까지 들고 있다. Windows 와 tmux 없는 unix 는 헬퍼 없이 데몬이 서비스를 자식으로 직접 띄운다 (데몬과 함께
//! 죽는다 — 사용자 결정, 결정 문서 "버린 대안").

use std::collections::HashMap;
#[cfg(unix)]
use std::collections::VecDeque;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};

use crate::tmux::{self, ENV_APP, ENV_APP_URL, ENV_ROOT, ENV_SVC_ADDRESS, ENV_SVC_CHANNEL, ENV_SVC_HOST, ENV_SVC_KIND, ENV_SVC_LIFETIME, ENV_SVC_OWNER, ENV_SVC_UNIT, ENV_SVC_WEB};
use crate::{broadcast, broadcast_root, err, Sessions};

/// 헬퍼에 서비스 명령을 넘기는 환경변수 — 셸 문자열 그대로 (`$SHELL -lc`/`cmd /C`). 자식에는 넘기지 않는다
const ENV_CMD: &str = "SUPERLITE_SERVICE_CMD";
/// 링크가 없는 동안 헬퍼가 들고 있는 stdout JSON 줄 상한 — 넘치면 오래된 것부터 버린다
#[cfg(unix)]
const BACKLOG_MAX: usize = 1000;
/// connect 의 준비 대기 기본 상한 (사용자 결정 2026-09-25) — 요청의 timeout(ms)으로 바꾼다
const READY_DEFAULT: Duration = Duration::from_secs(10);
/// transient 서비스가 연결 0 으로 버티는 유예 — 잠깐 끊겼다 다시 붙는 경우(재접속·창 이동)를 넘긴다
const TRANSIENT_GRACE: Duration = Duration::from_secs(10);
/// 종료 요청(SIGTERM) 뒤 강제 종료(SIGKILL)까지의 유예 (unix)
#[cfg(unix)]
const KILL_GRACE: Duration = Duration::from_secs(3);

#[derive(Clone, Copy, PartialEq, Debug)]
enum Unit {
    Machine,
    Workspace,
    Card,
}

impl Unit {
    fn parse(s: &str) -> Result<Unit, String> {
        match s {
            "machine" => Ok(Unit::Machine),
            "workspace" | "" => Ok(Unit::Workspace),
            "card" => Ok(Unit::Card),
            _ => Err(format!("잘못된 unit: {s}")),
        }
    }
    fn as_str(self) -> &'static str {
        match self {
            Unit::Machine => "machine",
            Unit::Workspace => "workspace",
            Unit::Card => "card",
        }
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Lifetime {
    Persistent,
    Transient,
    Owned,
}

impl Lifetime {
    fn parse(s: &str) -> Result<Lifetime, String> {
        match s {
            "persistent" | "" => Ok(Lifetime::Persistent),
            "transient" => Ok(Lifetime::Transient),
            "owned" => Ok(Lifetime::Owned),
            _ => Err(format!("잘못된 lifetime: {s}")),
        }
    }
    fn as_str(self) -> &'static str {
        match self {
            Lifetime::Persistent => "persistent",
            Lifetime::Transient => "transient",
            Lifetime::Owned => "owned",
        }
    }
}

#[derive(Clone, PartialEq, Debug)]
enum Channel {
    Stdio,
    Uds(PathBuf),
    /// host:port
    Tcp(String),
}

impl Channel {
    fn kind(&self) -> &'static str {
        match self {
            Channel::Stdio => "stdio",
            Channel::Uds(_) => "uds",
            Channel::Tcp(_) => "tcp",
        }
    }
    fn address(&self) -> Option<String> {
        match self {
            Channel::Stdio => None,
            Channel::Uds(p) => Some(p.to_string_lossy().into_owned()),
            Channel::Tcp(a) => Some(a.clone()),
        }
    }
    /// 웹 소켓 주소 (ENV_SVC_WEB) → Channel — `/` 로 시작하면 uds, 아니면 host:port
    fn from_web(a: &str) -> Channel {
        if a.starts_with('/') {
            Channel::Uds(PathBuf::from(a))
        } else {
            Channel::Tcp(a.to_string())
        }
    }
    /// 원장에 적힌 (kind, address) → Channel. 해석은 start 가 끝냈으므로 그대로
    fn from_ledger(kind: Option<&str>, address: Option<&str>) -> Channel {
        match (kind, address) {
            (Some("uds"), Some(a)) => Channel::Uds(PathBuf::from(a)),
            (Some("tcp"), Some(a)) => Channel::Tcp(a.to_string()),
            _ => Channel::Stdio,
        }
    }
}

/// 소켓 주소 해석 (start 때 한 번 — 원장에는 해석된 값이 남는다). uds: `~/` 는 HOME, 상대 경로는 cwd 기준.
/// tcp: `port` 는 127.0.0.1:port, `host:port` 는 그대로
fn resolve_channel(kind: &str, address: Option<&str>, cwd: &Path) -> Result<Channel, String> {
    match kind {
        "stdio" | "" => Ok(Channel::Stdio),
        "uds" => {
            if cfg!(windows) {
                return Err("uds 통로는 Windows 에서 쓸 수 없다 — tcp 를 쓴다".into());
            }
            let a = address.filter(|a| !a.is_empty()).ok_or("uds 통로에 address(소켓 경로) 없음")?;
            let p = match a.strip_prefix("~/") {
                Some(rest) => PathBuf::from(std::env::var("HOME").map_err(|_| "HOME 없음")?).join(rest),
                None => PathBuf::from(a),
            };
            Ok(Channel::Uds(if p.is_absolute() { p } else { cwd.join(p) }))
        }
        "tcp" => {
            let a = address.filter(|a| !a.is_empty()).ok_or("tcp 통로에 address(포트 또는 host:port) 없음")?;
            if a.parse::<u16>().is_ok() {
                return Ok(Channel::Tcp(format!("127.0.0.1:{a}")));
            }
            match a.rsplit_once(':') {
                Some((h, p)) if !h.is_empty() && p.parse::<u16>().is_ok() => Ok(Channel::Tcp(a.to_string())),
                _ => Err(format!("잘못된 tcp address: {a}")),
            }
        }
        _ => Err(format!("잘못된 channel: {kind}")),
    }
}

/// 이름 조각 검사 — 영숫자·-·_·. 만 (세션 환경변수·세션 이름에 들어간다)
fn name_ok(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// `<plugin>/<service>` 검사
fn service_id(plugin: &str, service: &str) -> Result<String, String> {
    if !name_ok(plugin) || !name_ok(service) {
        return Err(format!("잘못된 서비스 id: {plugin}/{service}"));
    }
    Ok(format!("{plugin}/{service}"))
}

/// 카드 owner — 불투명한 카드 id (deck-card-model 이 정한다). 제어 문자·공백만 막는다
fn owner_ok(s: &str) -> bool {
    !s.is_empty() && s.len() <= 200 && !s.chars().any(|c| c.is_control() || c.is_whitespace())
}

/// 원장 키 — unit·범위(machine 은 빈 값, workspace 는 root, card 는 owner)·id 를 NUL 로 잇는다
fn key(unit: Unit, scope: &str, id: &str) -> String {
    format!("{}\u{0}{scope}\u{0}{id}", unit.as_str())
}

fn scope_of(unit: Unit, root: &Path, owner: Option<&str>) -> String {
    match unit {
        Unit::Machine => String::new(),
        Unit::Workspace => root.to_string_lossy().into_owned(),
        Unit::Card => owner.unwrap_or("").to_string(),
    }
}

/// 요청 params 의 서비스 좌표 {plugin, service, unit?, owner?} → (id, unit, owner, key). root 는 attach 된 세션의 것
fn target(p: &Value, root: &Path) -> Result<(String, Unit, Option<String>, String), String> {
    let id = service_id(p["plugin"].as_str().unwrap_or(""), p["service"].as_str().unwrap_or(""))?;
    let unit = Unit::parse(p["unit"].as_str().unwrap_or(""))?;
    let owner = p["owner"].as_str().map(str::to_string);
    if unit == Unit::Card && !owner.as_deref().is_some_and(owner_ok) {
        return Err("card 단위에는 owner(카드 id)가 필요하다".into());
    }
    let k = key(unit, &scope_of(unit, root, owner.as_deref()), &id);
    Ok((id, unit, if unit == Unit::Card { owner } else { None }, k))
}

/// 살아 있는 서비스 한 건 — 원장(tmux 세션 환경 또는 폴백 CHILDREN)에서 읽은 것
#[derive(Clone, Debug)]
struct Rec {
    key: String,
    id: String,
    unit: Unit,
    owner: Option<String>,
    root: PathBuf,
    lifetime: Lifetime,
    channel: Channel,
    kind: String,
    url: Option<String>,
    /// tmux 세션 id, 폴백은 "pid:N"
    sid: String,
    name: String,
    /// 헬퍼 제어 소켓 (tmux 방식만). 없으면 v30 앱 헬퍼(데몬으로 접속하던 옛 것) — 붙을 수 없다
    host: Option<PathBuf>,
    /// 웹 소켓 (와이어 v37) — start 의 web 이면 데몬이 정한 uds·tcp. 기본 통로와 별개라 stdio 서비스도 웹을 낼 수 있다
    web: Option<Channel>,
    created: u64,
}

impl Rec {
    fn to_json(&self) -> Value {
        let (plugin, service) = split_id(&self.id);
        json!({
            "plugin": plugin, "service": service, "unit": self.unit.as_str(), "owner": self.owner,
            "lifetime": self.lifetime.as_str(), "channel": self.channel.kind(), "address": self.channel.address(),
            "kind": self.kind, "id": self.sid, "name": self.name, "root": self.root.to_string_lossy(), "url": self.url,
            "connected": linked(&self.key), "created": self.created, "web": self.web.is_some(),
        })
    }
}

fn split_id(id: &str) -> (String, String) {
    match id.split_once('/') {
        Some((p, s)) => (p.to_string(), s.to_string()),
        None => (String::new(), id.to_string()),
    }
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

// ---------------------------------------------------------------- 원장

/// 헬퍼(또는 폴백 자식)로 가는 제어
enum Ctl {
    /// stdio 서비스 stdin 에 JSON 한 줄
    In(Value),
    Kill,
}

/// 붙어 있는 링크 — key → 제어 채널. gen 은 링크 세대 (끊김 정리가 새 링크를 지우지 않게)
struct Host {
    tx: UnboundedSender<Ctl>,
    gen: u64,
}

/// 소켓·stdio 연결 — conn id → 이 연결의 주인(프론트 연결 tx)·서비스 키·소켓 쓰기 채널·읽기 태스크
struct Conn {
    key: String,
    owner: UnboundedSender<String>,
    write: Option<UnboundedSender<Vec<u8>>>,
    reader: Option<tokio::task::AbortHandle>,
    /// transient 판정과 청중 계산용 — 연결 당시의 서비스
    lifetime: Lifetime,
    /// 서비스의 tmux 세션 id(폴백은 "pid:N")와 연결 시각 — 메인 창 규칙의 단위 (mainwin views)
    sid: String,
    at: Instant,
}

static HOSTS: Mutex<Option<HashMap<String, Host>>> = Mutex::new(None);
static CONNS: Mutex<Option<HashMap<u64, Conn>>> = Mutex::new(None);
/// 폴백(plain·Windows) 서비스 — 데몬 자식. key → Rec
static CHILDREN: Mutex<Option<HashMap<String, Rec>>> = Mutex::new(None);
/// attach-or-start 잠금 — key → async 뮤텍스 (확인과 기동 사이에 다른 start 가 끼지 않게)
static START_LOCKS: Mutex<Option<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = Mutex::new(None);
/// 링크 중복 방지 — 동시에 두 번 붙으면 데몬이 하나를 버려, 헬퍼가 그쪽으로 보낸 줄(첫 줄 hello)이 사라진다
static LINK_LOCKS: Mutex<Option<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = Mutex::new(None);
/// 종료 보고(exit)를 받았지만 tmux 세션이 아직 남은 서비스의 세션 id — 헬퍼는 exit 를 보낸 뒤 잠깐 더 살아 그 사이 원장에
/// 보인다. 그 틈의 attach-or-start 가 죽어 가는 서비스에 붙지 않게 원장 조회에서 뺀다. 같은 id 로 새 세션을 만들면 지운다
/// (tmux 서버가 다시 뜨면 id 가 $0 부터 다시 매겨진다)
static EXITED: Mutex<Option<std::collections::HashSet<String>>> = Mutex::new(None);
/// 종료 보고를 낸 헬퍼가 세션과 함께 사라지는 데 걸리는 시간의 상한 (헬퍼는 200ms 더 산다). 이보다 오래 이름을 잡은 세션은
/// 죽어 가는 옛 세션이 아니라 새 세션이다
const EXITED_LINGER: Duration = Duration::from_secs(1);
static NEXT: AtomicU64 = AtomicU64::new(1);

fn lock<T>(m: &'static Mutex<Option<T>>) -> std::sync::MutexGuard<'static, Option<T>> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn linked(k: &str) -> bool {
    lock(&HOSTS).as_ref().is_some_and(|m| m.contains_key(k))
}

fn start_lock(k: &str) -> Arc<tokio::sync::Mutex<()>> {
    lock(&START_LOCKS).get_or_insert_with(HashMap::new).entry(k.to_string()).or_default().clone()
}

fn conn_count(k: &str) -> usize {
    lock(&CONNS).as_ref().map_or(0, |m| m.values().filter(|c| c.key == k).count())
}

/// 원장 전부 — tmux 면 ENV_APP 표식 세션(root 무관), 폴백은 CHILDREN
async fn all_recs() -> Result<Vec<Rec>, String> {
    recs_of(false).await
}

/// reuse 는 폴링(serviceList)만 켠다 — 시작·중지·연결 판단은 새로 읽은 목록으로 한다
async fn recs_of(reuse: bool) -> Result<Vec<Rec>, String> {
    if let tmux::Mode::Tmux { bin } = tmux::mode() {
        let recs: Vec<Rec> = tmux::list_apps(bin, None, reuse).await?.iter().filter_map(rec_of).collect();
        let exited = lock(&EXITED);
        return Ok(recs.into_iter().filter(|r| !exited.as_ref().is_some_and(|e| e.contains(&r.sid))).collect());
    }
    Ok(lock(&CHILDREN).as_ref().map(|m| m.values().cloned().collect()).unwrap_or_default())
}

/// tmux::list_apps 항목 → Rec. unit 이 없는 세션은 v30 앱 (workspace·persistent·stdio)
fn rec_of(c: &Value) -> Option<Rec> {
    let id = c["app"].as_str()?.to_string();
    let root = PathBuf::from(c["root"].as_str()?);
    let s = &c["service"];
    let unit = Unit::parse(s["unit"].as_str().unwrap_or("")).ok()?;
    let owner = s["owner"].as_str().map(str::to_string);
    Some(Rec {
        key: key(unit, &scope_of(unit, &root, owner.as_deref()), &id),
        unit,
        owner: if unit == Unit::Card { owner } else { None },
        lifetime: Lifetime::parse(s["lifetime"].as_str().unwrap_or("")).ok()?,
        channel: Channel::from_ledger(s["channel"].as_str(), s["address"].as_str()),
        kind: s["kind"].as_str().unwrap_or("app").to_string(),
        url: c["url"].as_str().map(str::to_string),
        sid: c["id"].as_str().unwrap_or("").to_string(),
        name: c["name"].as_str().unwrap_or("").to_string(),
        host: s["host"].as_str().map(PathBuf::from),
        web: s["web"].as_str().map(Channel::from_web),
        created: c["created"].as_u64().unwrap_or(0),
        id,
        root,
    })
}

/// 이 key 의 세션을 EXITED 에서 뺀다 — 서버가 마지막 세션과 함께 내려갔다 다시 뜨면 다른 데몬이 만든 새 세션이 옛 세션의
/// id 를 받아, 그대로 두면 이 데몬의 원장에서 계속 가려진다
async fn clear_exited_mark(bin: &Path, k: &str) -> Result<(), String> {
    let recs: Vec<Rec> = tmux::list_apps(bin, None, false).await?.iter().filter_map(rec_of).collect();
    if let Some(r) = recs.iter().find(|r| r.key == k) {
        lock(&EXITED).as_mut().map(|e| e.remove(&r.sid));
    }
    Ok(())
}

async fn find(k: &str) -> Result<Option<Rec>, String> {
    Ok(all_recs().await?.into_iter().find(|r| r.key == k))
}

/// 이 세션(root)에 보이는 것인가 — machine 은 어디서나, 나머지는 같은 root
fn visible(r: &Rec, root: &Path) -> bool {
    r.unit == Unit::Machine || r.root == root
}

/// 서비스 이벤트의 청중 — machine 은 attach 된 세션 전부, 나머지는 같은 root
fn announce(sessions: &Sessions, unit: Unit, root: &Path, msg: String) {
    if unit == Unit::Machine {
        broadcast(sessions, msg);
    } else {
        broadcast_root(sessions, root, msg);
    }
}

fn state_event(r: &Rec, state: &str, code: Option<i32>) -> String {
    let (plugin, service) = split_id(&r.id);
    json!({
        "event": "serviceState", "plugin": plugin, "service": service, "unit": r.unit.as_str(), "owner": r.owner,
        "root": r.root.to_string_lossy(), "kind": r.kind, "state": state, "code": code,
    })
    .to_string()
}

// ---------------------------------------------------------------- 프론트 요청

/// 프론트 요청 (와이어 v33) — serviceStart·serviceStop·serviceRelease·serviceList·serviceSend·serviceConnect·serviceWrite·
/// serviceDisconnect. root 는 attach 된 연결의 것, tx 는 그 연결 (소켓 연결의 주인)
pub(crate) async fn request(method: &str, p: &Value, root: &Path, sessions: &Sessions, tx: &UnboundedSender<String>) -> Result<Value, String> {
    match method {
        "serviceStart" => start(p, root, sessions).await,
        "serviceStop" => {
            let (_, _, _, k) = target(p, root)?;
            let r = find(&k).await?.ok_or_else(|| format!("실행 중이 아니다: {}/{}", p["plugin"], p["service"]))?;
            stop(&r, sessions).await?;
            Ok(json!({"ok": true}))
        }
        "serviceRelease" => {
            let owner = p["owner"].as_str().filter(|o| owner_ok(o)).ok_or("owner 없음")?;
            let mut n = 0;
            for r in all_recs().await? {
                if r.unit == Unit::Card && r.lifetime == Lifetime::Owned && r.owner.as_deref() == Some(owner) {
                    stop(&r, sessions).await?;
                    n += 1;
                }
            }
            Ok(json!({"stopped": n}))
        }
        "serviceList" => {
            let all = p["all"].as_bool() == Some(true);
            // WHY: 여기서 링크를 걸면 옛 헬퍼(링크 하나만 쓴다)를 두 데몬이 빼앗는다. 빼앗긴 쪽의 disconnected → 프런트의 serviceList →
            //      되빼앗기가 저절로 돌아 데몬이 코어를 쓰고 메모리가 수 GB 까지 찼다 (ticket service-link-daemon-tug)
            let recs = recs_of(true).await?;
            Ok(Value::Array(recs.iter().filter(|r| all || visible(r, root)).map(Rec::to_json).collect()))
        }
        "serviceSend" => {
            let (_, _, _, k) = target(p, root)?;
            if !linked(&k) {
                if let Some(r) = find(&k).await? {
                    ensure_link(&r, sessions).await;
                }
            }
            send_ctl(&k, Ctl::In(p["message"].clone())).map(|_| json!({"ok": true}))
        }
        "serviceConnect" => connect(p, root, sessions, tx).await,
        "serviceWrite" => {
            let conn = p["conn"].as_u64().ok_or("conn 없음")?;
            let data = base64::engine::general_purpose::STANDARD.decode(p["data"].as_str().unwrap_or("")).map_err(err)?;
            let g = lock(&CONNS);
            let c = g.as_ref().and_then(|m| m.get(&conn)).ok_or("닫힌 연결")?;
            let w = c.write.as_ref().ok_or("stdio 연결에는 serviceSend 를 쓴다")?;
            w.send(data).map_err(|_| "닫힌 연결".to_string())?;
            Ok(json!({"ok": true}))
        }
        "serviceDisconnect" => {
            let conn = p["conn"].as_u64().ok_or("conn 없음")?;
            drop_conn(conn, sessions, false);
            Ok(json!({"ok": true}))
        }
        _ => Err(format!("unknown method: {method}")),
    }
}

fn send_ctl(k: &str, ctl: Ctl) -> Result<(), String> {
    let g = lock(&HOSTS);
    let h = g.as_ref().and_then(|m| m.get(k)).ok_or("서비스가 연결돼 있지 않다")?;
    h.tx.send(ctl).map_err(|_| "서비스 링크가 닫혔다".to_string())
}

/// serviceStart{plugin, service, command, cwd?, unit?, owner?, lifetime?, channel?, address?, kind?, url?, web?} — attach-or-start.
/// web(와이어 v37)이면 웹 소켓 주소를 정해 ENV_SVC_WEB 로 넘긴다.
/// cwd 가 없으면 이 세션의 root. 반환은 목록 항목 + started(이번에 띄웠는가)
async fn start(p: &Value, root: &Path, sessions: &Sessions) -> Result<Value, String> {
    let (id, unit, owner, k) = target(p, root)?;
    let lifetime = Lifetime::parse(p["lifetime"].as_str().unwrap_or(""))?;
    if lifetime == Lifetime::Owned && unit != Unit::Card {
        return Err("owned 수명은 card 단위에만 쓴다".into());
    }
    let guard = start_lock(&k);
    let _g = guard.lock().await;
    if let Some(r) = find(&k).await? {
        ensure_link(&r, sessions).await;
        let mut v = r.to_json();
        v["started"] = json!(false);
        return Ok(v);
    }
    let command = p["command"].as_str().filter(|c| !c.is_empty()).ok_or("command 없음")?;
    let cwd = p["cwd"].as_str().filter(|c| !c.is_empty()).map_or_else(|| root.to_path_buf(), PathBuf::from);
    if !cwd.is_dir() {
        return Err(format!("서비스 폴더 없음: {}", cwd.display()));
    }
    let channel = resolve_channel(p["channel"].as_str().unwrap_or(""), p["address"].as_str(), &cwd)?;
    let kind = match p["kind"].as_str() {
        Some("app") => "app",
        _ => "service",
    };
    let url = p["url"].as_str().map(str::to_string);
    let mut env: Vec<(&str, String)> = vec![
        (ENV_ROOT, root.to_string_lossy().into_owned()),
        (ENV_APP, id.clone()),
        (ENV_CMD, command.to_string()),
        (ENV_SVC_UNIT, unit.as_str().into()),
        (ENV_SVC_LIFETIME, lifetime.as_str().into()),
        (ENV_SVC_CHANNEL, channel.kind().into()),
        (ENV_SVC_KIND, kind.into()),
        ("SUPERLITE_SOCK", crate::sock().to_string_lossy().into_owned()),
    ];
    if let Some(o) = &owner {
        env.push((ENV_SVC_OWNER, o.clone()));
    }
    if let Some(a) = channel.address() {
        env.push((ENV_SVC_ADDRESS, a));
    }
    if let Some(u) = &url {
        env.push((ENV_APP_URL, u.clone()));
    }
    let web = if p["web"].as_bool() == Some(true) { Some(web_address()?) } else { None };
    if let Some(w) = web.as_ref().and_then(Channel::address) {
        env.push((ENV_SVC_WEB, w));
    }
    let mut rec = Rec {
        key: k.clone(),
        id: id.clone(),
        unit,
        owner,
        root: root.to_path_buf(),
        lifetime,
        channel: channel.clone(),
        kind: kind.into(),
        url,
        sid: String::new(),
        name: String::new(),
        host: None,
        web,
        created: now_ms(),
    };
    let prefix = if kind == "app" { "app" } else { "svc" };
    if let tmux::Mode::Tmux { bin } = tmux::mode() {
        let host = host_sock_path()?;
        env.push((ENV_SVC_HOST, host.to_string_lossy().into_owned()));
        let exe = std::env::current_exe().map_err(err)?;
        let program: Vec<OsString> = vec![exe.into_os_string(), "--service-host".into()];
        // 헬퍼는 사용자 셸 env 를 다시 읽지 않는다 — 데몬이 읽은 것을 세션 환경으로 물려준다 (서비스 고유 값이 이긴다)
        let mut all: Vec<(&str, String)> =
            user_env().iter().filter(|(k, _)| !env.iter().any(|(e, _)| e == k)).map(|(k, v)| (k.as_str(), v.clone())).collect();
        all.extend(env);
        let env = all;
        let name = tmux::app_session_name(prefix, &id, &k);
        let raced = Instant::now();
        let sid = loop {
            let (bin_c, cwd_c, env_c, program_c, name_c) = (bin.clone(), cwd.clone(), env.clone(), program.clone(), name.clone());
            let made = tokio::task::spawn_blocking(move || tmux::try_new_session(&bin_c, &cwd_c, &env_c, Some(&program_c), &name_c))
                .await
                .map_err(err)?;
            match made {
                Ok(sid) => break sid,
                // 이 key 의 세션이 이미 있다 — 다른 데몬이 먼저 띄웠거나, 종료 중인 옛 세션이 이름을 잡고 있다
                Err(e) if e.contains("duplicate session") => {
                    if raced.elapsed() >= EXITED_LINGER {
                        clear_exited_mark(bin, &k).await?;
                    }
                    if let Some(r) = find(&k).await? {
                        ensure_link(&r, sessions).await;
                        let mut v = r.to_json();
                        v["started"] = json!(false);
                        return Ok(v);
                    }
                    if raced.elapsed() >= EXITED_LINGER * 3 {
                        return Err(e);
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                Err(e) => return Err(e),
            }
        };
        lock(&EXITED).as_mut().map(|e| e.remove(&sid));
        rec.sid = sid;
        rec.name = name;
        rec.host = Some(host);
        // 헬퍼가 제어 소켓을 열 때까지 기다려 붙인다 — 응답은 기다리지 않는다 (connect 가 준비를 기다린다)
        let (r, s) = (rec.clone(), sessions.clone());
        tokio::spawn(async move {
            let until = Instant::now() + READY_DEFAULT;
            while Instant::now() < until && !linked(&r.key) {
                if ensure_link(&r, &s).await {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        });
    } else {
        let (pid, name) = spawn_fallback(&rec, command, &cwd, &env, sessions)?;
        rec.sid = format!("pid:{pid}");
        rec.name = name;
    }
    if lifetime == Lifetime::Transient {
        // 아무도 붙지 않으면 — 기동 직후라 준비 대기 상한만큼 더 봐준다
        arm_transient(k, READY_DEFAULT + TRANSIENT_GRACE, sessions.clone());
    }
    announce(sessions, unit, root, state_event(&rec, "started", None));
    let mut v = rec.to_json();
    v["started"] = json!(true);
    Ok(v)
}

/// 헬퍼 제어 소켓 경로 — 데몬 소켓 옆 svc/ 폴더, 이름은 무작위 (unix 소켓 경로 길이 상한 108 을 넘지 않게 짧게)
fn host_sock_path() -> Result<PathBuf, String> {
    let dir = crate::sock().parent().map(|p| p.join("svc")).ok_or("소켓 폴더 없음")?;
    std::fs::create_dir_all(&dir).map_err(err)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    let n = now_ms() ^ ((std::process::id() as u64) << 20) ^ NEXT.fetch_add(1, Ordering::Relaxed);
    Ok(dir.join(format!("{n:x}.sock")))
}

/// 웹 소켓 주소 (와이어 v37) — unix 는 제어 소켓과 같은 svc/ 폴더의 uds(짧은 무작위 이름, 0700 폴더라 같은 사용자만),
/// Windows 는 uds 가 없어 127.0.0.1 의 빈 포트. ponytail: 포트는 bind 뒤 놓아 서비스가 다시 bind 한다 — 그 사이 뺏기면 서비스
/// 기동이 실패한다 (forward.rs free_port 와 같은 자세)
fn web_address() -> Result<Channel, String> {
    #[cfg(unix)]
    {
        let p = host_sock_path()?;
        Ok(Channel::Uds(p.with_file_name(format!("w{}", p.file_name().unwrap_or_default().to_string_lossy()))))
    }
    #[cfg(not(unix))]
    {
        let l = std::net::TcpListener::bind("127.0.0.1:0").map_err(err)?;
        Ok(Channel::Tcp(l.local_addr().map_err(err)?.to_string()))
    }
}

/// 서비스 중지 — 링크에 Kill 을 보내고(자식을 죽이고 헬퍼가 나간다) tmux 세션을 죽인다 (헬퍼가 죽어 있어도 pane 이 남지
/// 않게). 링크를 먼저 지워 뒤따르는 exit 가 stopped 를 두 번 방송하지 않게 한다. 연결은 전부 닫는다
async fn stop(r: &Rec, sessions: &Sessions) -> Result<(), String> {
    // 락 가드를 임시값으로 두지 않는다 — if let 의 임시값은 블록 끝까지 살아 아래 await 를 건너면 Send 가 깨진다
    let host = lock(&HOSTS).as_mut().and_then(|m| m.remove(&r.key));
    if let Some(h) = host {
        let _ = h.tx.send(Ctl::Kill);
    }
    if let tmux::Mode::Tmux { bin } = tmux::mode() {
        if !r.sid.starts_with("pid:") {
            // 헬퍼가 Kill 을 받아 자식을 거둘 짧은 틈 — kill-session 의 SIGHUP 도 헬퍼가 받아 자식을 죽인다
            tokio::time::sleep(Duration::from_millis(100)).await;
            if let Err(e) = tmux::kill(bin, &r.sid).await {
                if !e.contains("can't find session") {
                    return Err(e);
                }
            }
        }
    }
    lock(&CHILDREN).as_mut().map(|m| m.remove(&r.key));
    close_conns_of(&r.key);
    announce(sessions, r.unit, &r.root, state_event(r, "stopped", None));
    Ok(())
}

/// transient 판정 — delay 뒤 연결이 0 이고 아직 돌면 stop
fn arm_transient(k: String, delay: Duration, sessions: Sessions) {
    tokio::spawn(async move {
        tokio::time::sleep(delay).await;
        if conn_count(&k) > 0 {
            return;
        }
        if let Ok(Some(r)) = find(&k).await {
            if r.lifetime == Lifetime::Transient {
                eprintln!("superlite-daemon: transient 서비스 {} 연결 없음 — 중지", r.id);
                let _ = stop(&r, &sessions).await;
            }
        }
    });
}

// ---------------------------------------------------------------- 연결 (connect)

/// serviceConnect{plugin, service, unit?, owner?, timeout?(ms), web?} → {conn, channel, tmux}. 준비될 때까지 기다린다: stdio 는 링크,
/// 소켓은 접속 성공. 상한 안에 서비스가 사라지면(원장에서 빠짐 — 1초마다 확인) 바로 에러. web(와이어 v37)이면 기본 통로 대신
/// 웹 소켓에 붙는다 (relay /svc 입구). tmux(와이어 v48)는 서비스의 tmux 세션 id(폴백 서비스면 null) — 창이 그 카드의 포커스·고정을
/// 이 id 로 알린다 (mainwin)
async fn connect(p: &Value, root: &Path, sessions: &Sessions, tx: &UnboundedSender<String>) -> Result<Value, String> {
    let (id, _, _, k) = target(p, root)?;
    let web = p["web"].as_bool() == Some(true);
    let limit = p["timeout"].as_u64().map(Duration::from_millis).unwrap_or(READY_DEFAULT);
    let until = Instant::now() + limit;
    let mut rec: Option<Rec> = None;
    let mut checked = Instant::now() - Duration::from_secs(2);
    loop {
        if checked.elapsed() >= Duration::from_secs(1) {
            rec = find(&k).await?;
            checked = Instant::now();
        }
        let Some(r) = &rec else { return Err(format!("실행 중이 아니다: {id}")) };
        let conn = NEXT.fetch_add(1, Ordering::Relaxed);
        let tmux = (!r.sid.is_empty() && !r.sid.starts_with("pid:")).then(|| r.sid.clone());
        let ch = if web { r.web.as_ref().ok_or_else(|| format!("웹 소켓이 없는 서비스: {id}"))? } else { &r.channel };
        match ch {
            Channel::Stdio => {
                if linked(&k) || ensure_link(r, sessions).await {
                    add_conn(conn, Conn { key: k.clone(), owner: tx.clone(), write: None, reader: None, lifetime: r.lifetime, sid: r.sid.clone(), at: Instant::now() });
                    return Ok(json!({"conn": conn, "channel": "stdio", "tmux": tmux}));
                }
            }
            #[cfg(unix)]
            Channel::Uds(path) => {
                if let Ok(s) = tokio::net::UnixStream::connect(path).await {
                    pump(conn, s, r, tx);
                    return Ok(json!({"conn": conn, "channel": "uds", "tmux": tmux}));
                }
            }
            #[cfg(not(unix))]
            Channel::Uds(_) => return Err("uds 통로는 Windows 에서 쓸 수 없다".into()),
            Channel::Tcp(addr) => {
                if let Ok(s) = tokio::net::TcpStream::connect(addr.as_str()).await {
                    pump(conn, s, r, tx);
                    return Ok(json!({"conn": conn, "channel": "tcp", "tmux": tmux}));
                }
            }
        }
        if Instant::now() >= until {
            return Err(format!("서비스 준비 대기 시간 초과 ({}ms): {id}", limit.as_millis()));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

fn add_conn(id: u64, c: Conn) {
    lock(&CONNS).get_or_insert_with(HashMap::new).insert(id, c);
    crate::mainwin::poke();
}

/// 소켓 연결 중계 — 읽은 바이트는 이 연결의 주인에게 serviceData(base64), serviceWrite 는 소켓에. 어느 쪽이든 끝나면
/// serviceClosed 를 보내고 연결을 지운다
fn pump<S>(conn: u64, stream: S, r: &Rec, tx: &UnboundedSender<String>)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + 'static,
{
    let (mut rd, mut wr) = tokio::io::split(stream);
    let (wtx, mut wrx) = unbounded_channel::<Vec<u8>>();
    let owner = tx.clone();
    let reader = tokio::spawn(async move {
        let mut buf = vec![0u8; 64 * 1024];
        let error = loop {
            match rd.read(&mut buf).await {
                Ok(0) => break None,
                Ok(n) => {
                    let data = base64::engine::general_purpose::STANDARD.encode(&buf[..n]);
                    if owner.send(json!({"event": "serviceData", "conn": conn, "data": data}).to_string()).is_err() {
                        break None;
                    }
                }
                Err(e) => break Some(e.to_string()),
            }
        };
        // 서비스 쪽이 닫았다 — 주인에게 알리고 연결을 지운다 (이미 지워졌으면 disconnect·stop 이 먼저다)
        if lock(&CONNS).as_mut().and_then(|m| m.remove(&conn)).is_some() {
            crate::mainwin::poke();
            let _ = owner.send(json!({"event": "serviceClosed", "conn": conn, "error": error}).to_string());
        }
    });
    tokio::spawn(async move {
        while let Some(b) = wrx.recv().await {
            if wr.write_all(&b).await.is_err() {
                break;
            }
        }
        let _ = wr.shutdown().await;
    });
    add_conn(conn, Conn {
        key: r.key.clone(),
        owner: tx.clone(),
        write: Some(wtx),
        reader: Some(reader.abort_handle()),
        lifetime: r.lifetime,
        sid: r.sid.clone(),
        at: Instant::now(),
    });
}

/// 연결 하나 닫기 (detach — 서비스는 산다). notify 면 주인에게 serviceClosed. transient 면 마지막 연결일 때 유예 판정
fn drop_conn(conn: u64, sessions: &Sessions, notify: bool) {
    let Some(c) = lock(&CONNS).as_mut().and_then(|m| m.remove(&conn)) else { return };
    crate::mainwin::poke();
    if let Some(a) = &c.reader {
        a.abort();
    }
    if notify {
        let _ = c.owner.send(json!({"event": "serviceClosed", "conn": conn, "error": null}).to_string());
    }
    if c.lifetime == Lifetime::Transient && conn_count(&c.key) == 0 {
        arm_transient(c.key, TRANSIENT_GRACE, sessions.clone());
    }
}

/// 프론트 연결 소실 (main ConnCleanup) — 그 연결이 주인인 서비스 연결을 전부 닫는다
pub(crate) fn drop_conns_of(tx: &UnboundedSender<String>, sessions: &Sessions) {
    let ids: Vec<u64> = lock(&CONNS).as_ref().map(|m| m.iter().filter(|(_, c)| c.owner.same_channel(tx)).map(|(i, _)| *i).collect()).unwrap_or_default();
    for id in ids {
        drop_conn(id, sessions, false);
    }
}

/// 이 프론트 연결이 연 서비스들의 tmux 세션 id와 연결 시각 — 창이 보고 있는 단위 (mainwin views). 폴백(pid:) 서비스는 빼고,
/// 같은 서비스에 여럿 붙었으면 가장 늦은 것 하나
pub(crate) fn tmux_conns(owner: &UnboundedSender<String>) -> Vec<(String, Instant)> {
    let mut out: Vec<(String, Instant)> = Vec::new();
    for c in lock(&CONNS).as_ref().into_iter().flat_map(|m| m.values()) {
        if !c.owner.same_channel(owner) || c.sid.is_empty() || c.sid.starts_with("pid:") {
            continue;
        }
        match out.iter_mut().find(|(t, _)| *t == c.sid) {
            Some(e) => e.1 = e.1.max(c.at),
            None => out.push((c.sid.clone(), c.at)),
        }
    }
    out
}

/// 그 tmux 세션 id 가 연결된 서비스의 것인가 — 요청자 해석이 서비스 카드에서 온 git 인증을 거른다 (main.rs frontRequest)
pub(crate) fn is_service_tmux(tmux_id: &str) -> bool {
    lock(&CONNS).as_ref().is_some_and(|m| m.values().any(|c| c.sid == tmux_id))
}

/// 서비스가 끝났다 — 그 서비스의 연결을 전부 닫고 주인들에게 알린다
fn close_conns_of(k: &str) {
    let gone: Vec<(u64, Conn)> = {
        let mut g = lock(&CONNS);
        let Some(m) = g.as_mut() else { return };
        let ids: Vec<u64> = m.iter().filter(|(_, c)| c.key == k).map(|(i, _)| *i).collect();
        ids.into_iter().filter_map(|i| m.remove(&i).map(|c| (i, c))).collect()
    };
    crate::mainwin::poke();
    for (id, c) in gone {
        if let Some(a) = &c.reader {
            a.abort();
        }
        let _ = c.owner.send(json!({"event": "serviceClosed", "conn": id, "error": "서비스 종료"}).to_string());
    }
}

// ---------------------------------------------------------------- 링크 (데몬 → 헬퍼)

/// 서비스 출력 한 줄(JSON) — unit 의 청중에 serviceMessage
fn on_out(r: &Rec, message: Value, sessions: &Sessions) {
    let (plugin, service) = split_id(&r.id);
    let msg = json!({
        "event": "serviceMessage", "plugin": plugin, "service": service, "unit": r.unit.as_str(), "owner": r.owner,
        "root": r.root.to_string_lossy(), "message": message,
    });
    crate::pluginhost::service_message(&plugin, &msg); // 새 방식 플러그인의 main 도 듣는다 (services.onMessage)
    announce(sessions, r.unit, &r.root, msg.to_string());
}

/// 서비스 종료 보고 — 링크가 아직 원장에 있으면(stop 이 먼저 지우지 않았으면) 지우고 stopped{code}
fn on_exit(r: &Rec, gen: u64, code: Option<i32>, sessions: &Sessions) {
    let mine = lock(&HOSTS).as_mut().is_some_and(|m| match m.get(&r.key) {
        Some(h) if h.gen == gen => m.remove(&r.key).is_some(),
        _ => false,
    });
    if mine {
        lock(&CHILDREN).as_mut().map(|m| m.remove(&r.key));
        if !r.sid.starts_with("pid:") {
            lock(&EXITED).get_or_insert_with(Default::default).insert(r.sid.clone());
        }
        close_conns_of(&r.key);
        announce(sessions, r.unit, &r.root, state_event(r, "stopped", code));
    }
}

/// 헬퍼 제어 소켓에 붙는다 (이미 붙어 있으면 true). tmux 방식의 서비스만 — 폴백 자식은 기동 때 붙어 있다.
/// 붙으면 connected 방송, 헬퍼가 끊기면(exit 없이) disconnected
async fn ensure_link(r: &Rec, sessions: &Sessions) -> bool {
    if linked(&r.key) {
        return true;
    }
    let guard = lock(&LINK_LOCKS).get_or_insert_with(HashMap::new).entry(r.key.clone()).or_default().clone();
    let _g = guard.lock().await;
    if linked(&r.key) {
        return true;
    }
    let Some(host) = &r.host else { return false };
    #[cfg(unix)]
    return link_host(r, host, sessions).await;
    #[cfg(not(unix))]
    {
        let _ = (host, sessions);
        false
    }
}

/// ensure_link 의 unix 본체 — 제어 소켓 접속과 링크 태스크
#[cfg(unix)]
async fn link_host(r: &Rec, host: &Path, sessions: &Sessions) -> bool {
    let Ok(stream) = tokio::net::UnixStream::connect(host).await else { return false };
    let gen = NEXT.fetch_add(1, Ordering::Relaxed);
    let (ctx, mut crx) = unbounded_channel::<Ctl>();
    {
        let mut g = lock(&HOSTS);
        let m = g.get_or_insert_with(HashMap::new);
        // 그새 다른 태스크가 붙었다 — 이 스트림은 버린다
        if m.contains_key(&r.key) {
            return true;
        }
        m.insert(r.key.clone(), Host { tx: ctx, gen });
    }
    let (rd, mut wr) = stream.into_split();
    tokio::spawn(async move {
        while let Some(c) = crx.recv().await {
            let line = match c {
                Ctl::In(v) => json!({"in": v}),
                Ctl::Kill => json!({"kill": true}),
            };
            if wr.write_all(format!("{line}\n").as_bytes()).await.is_err() {
                break;
            }
        }
    });
    let (r2, s2) = (r.clone(), sessions.clone());
    tokio::spawn(async move {
        let mut lines = BufReader::new(rd).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
            if let Some(m) = v.get("out") {
                on_out(&r2, m.clone(), &s2);
            } else if let Some(c) = v.get("exit") {
                on_exit(&r2, gen, c.as_i64().map(|c| c as i32), &s2);
                return;
            }
        }
        // exit 없이 끊겼다 (헬퍼가 죽었거나, 옛 헬퍼가 다른 데몬에 넘어갔다) — 내 세대일 때만
        let mine = lock(&HOSTS).as_mut().is_some_and(|m| match m.get(&r2.key) {
            Some(h) if h.gen == gen => m.remove(&r2.key).is_some(),
            _ => false,
        });
        if mine {
            announce(&s2, r2.unit, &r2.root, state_event(&r2, "disconnected", None));
        }
    });
    announce(sessions, r.unit, &r.root, state_event(r, "connected", None));
    true
}

/// 데몬 기동 때 한 번 — 살아 있는 서비스에 붙고, transient 는 유예 판정을 건다 (앞 데몬이 내려간 사이 연결이 사라졌다)
pub(crate) fn adopt_all(sessions: Sessions) {
    tokio::spawn(async move {
        let Ok(recs) = all_recs().await else { return };
        for r in recs {
            ensure_link(&r, &sessions).await;
            if r.lifetime == Lifetime::Transient {
                arm_transient(r.key.clone(), TRANSIENT_GRACE, sessions.clone());
            }
        }
    });
}

// ---------------------------------------------------------------- 서비스 프로세스 (헬퍼·폴백 공용)

/// 사용자 셸 env (VS Code 방식, ticket service-card-shell-env — 사용자 결정 2026-10-18). `$SHELL -lc` 만으로는 Debian 기본
/// .bashrc 첫머리의 `[ -z "$PS1" ] && return` 에 걸려 그 아래의 fnm·nvm PATH 가 빠진다 — 처음 쓸 때 한 번 `$SHELL -ilc` 로
/// env 를 읽어 데몬 env 와 다른 것만 기억한다. .bashrc 를 바꾸면 데몬 재시작 전까지 반영되지 않는다. 실패·타임아웃이면 빈
/// 목록(종전 동작). 헬퍼(host_main)는 데몬이 읽은 것을 세션 환경으로 받으므로 다시 읽지 않는다
static USER_ENV: std::sync::OnceLock<Vec<(String, String)>> = std::sync::OnceLock::new();
/// 사용자 셸 env 읽기 상한 — .bashrc 가 입력을 기다리거나 tmux attach 를 하면 여기서 끊고 폴백
#[cfg(unix)]
const USER_ENV_TIMEOUT: Duration = Duration::from_secs(10);
/// 읽어 온 env 에서 버리는 키 — 셸 자신의 상태와 tmux 좌표 (하네스 표식은 crate::HARNESS_MARKERS 로 따로)
#[cfg(unix)]
const USER_ENV_SKIP: &[&str] = &["PWD", "OLDPWD", "SHLVL", "_", "TMUX", "TMUX_PANE", "PS1", "PS2", "PS4", "PROMPT_COMMAND"];

// cfg 없음 — with_cli_path 가 Windows 에서도 부른다 (거기서는 path_prefixed 가 셸과 무관하게 명령을 그대로 둔다)
fn login_shell() -> String {
    std::env::var("SHELL").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "sh".into())
}

pub(crate) fn user_env() -> &'static [(String, String)] {
    USER_ENV.get_or_init(|| tokio::task::block_in_place(read_user_env))
}

#[cfg(windows)]
fn read_user_env() -> Vec<(String, String)> {
    Vec::new()
}

/// `$SHELL -ilc` 로 env 를 마커 사이에 찍게 해 읽는다 — .bashrc 의 출력·"no job control" 경고는 마커 밖이라 버려진다.
/// 읽는 셸도 TMUX·하네스 표식을 뺀 채 띄운다 (.bashrc 의 tmux 자동 attach 류가 반응하지 않게). 회수는 별 스레드
#[cfg(unix)]
fn read_user_env() -> Vec<(String, String)> {
    use std::io::Read;
    use std::os::unix::process::CommandExt;
    let sh = login_shell();
    let mark = format!("_SUPERLITE_ENV_{}_", std::process::id());
    let mut c = std::process::Command::new(&sh);
    c.arg("-ilc").arg(format!("printf %s {mark}; env -0; printf %s {mark}"));
    c.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null());
    c.process_group(0).env_remove("TMUX").env_remove("TMUX_PANE");
    for k in crate::HARNESS_MARKERS {
        c.env_remove(k);
    }
    let mut child = match c.spawn() {
        Ok(ch) => ch,
        Err(e) => {
            eprintln!("superlite-daemon: 사용자 셸 env 읽기 실패 ({sh} -ilc): {e} — 로그인 셸 env 만 쓴다");
            return Vec::new();
        }
    };
    let group = -(child.id() as i32);
    let Some(mut out) = child.stdout.take() else { return Vec::new() };
    let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
    // EOF 를 기다리지 않는다 — .bashrc 가 띄운 백그라운드 프로세스가 stdout 을 쥐고 남을 수 있다
    std::thread::spawn(move || {
        let mut chunk = [0u8; 8192];
        while let Ok(n) = out.read(&mut chunk) {
            if n == 0 || tx.send(chunk[..n].to_vec()).is_err() {
                break;
            }
        }
    });
    let until = Instant::now() + USER_ENV_TIMEOUT;
    let mut buf = Vec::new();
    let parsed = loop {
        if let Some(env) = parse_user_env(&buf, mark.as_bytes()) {
            break Ok(env);
        }
        match rx.recv_timeout(until.saturating_duration_since(Instant::now())) {
            Ok(b) => buf.extend(b),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => break Err(format!("{}초 안에 끝나지 않음", USER_ENV_TIMEOUT.as_secs())),
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break Err("출력에 마커 없음".to_string()),
        }
    };
    if parsed.is_err() {
        // SAFETY: 음수 pid 는 process_group(0) 으로 만든 읽기 셸의 그룹이다
        unsafe { libc::kill(group, libc::SIGKILL) };
    }
    std::thread::spawn(move || child.wait());
    match parsed {
        Ok(env) => {
            let env: Vec<_> = env.into_iter().filter(|(k, v)| std::env::var(k).ok().as_deref() != Some(v.as_str())).collect();
            eprintln!("superlite-daemon: 사용자 셸 env ({sh} -ilc) — 데몬과 다른 {}개를 서비스에 얹는다", env.len());
            env
        }
        Err(why) => {
            eprintln!("superlite-daemon: 사용자 셸 env 읽기 실패 ({sh} -ilc): {why} — 로그인 셸 env 만 쓴다");
            Vec::new()
        }
    }
}

/// 두 마커 사이의 `env -0` 출력 → (키, 값). 마커가 둘 다 오기 전이면 None. UTF-8 이 아닌 항목·버리는 키는 뺀다
#[cfg(unix)]
fn parse_user_env(out: &[u8], mark: &[u8]) -> Option<Vec<(String, String)>> {
    let find = |hay: &[u8]| hay.windows(mark.len()).position(|w| w == mark);
    let start = find(out)? + mark.len();
    let body = &out[start..start + find(&out[start..])?];
    Some(
        body.split(|b| *b == 0)
            .filter_map(|kv| std::str::from_utf8(kv).ok()?.split_once('='))
            .filter(|(k, _)| !k.is_empty() && !USER_ENV_SKIP.contains(k) && !crate::HARNESS_MARKERS.contains(k))
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
    )
}

/// 로그인 셸 명령 — 터미널과 같은 PATH (ssh 로 뜬 원격 데몬의 환경은 최소라 그대로 물려주면 node 를 못 찾는다). 사용자 셸
/// env(user_env)를 먼저 얹고 호출자의 env 가 그 위를 덮는다.
/// unix 는 자기 프로세스 그룹의 리더로 띄운다 — 종료(terminate)를 그룹 전체에 보내야 셸 아래의 손자(`tsx` → `node` 등)까지
/// 끝난다 (셸만 죽이면 손자가 남아 소켓을 계속 쥔다 — 스파이크 core 실측)
pub(crate) fn shell(command: &str) -> tokio::process::Command {
    #[cfg(unix)]
    let mut c = {
        let mut c = tokio::process::Command::new(login_shell());
        c.arg("-lc").arg(command);
        c
    };
    #[cfg(windows)]
    let mut c = {
        let mut c = tokio::process::Command::new("cmd");
        c.arg("/C").arg(command);
        c
    };
    #[cfg(unix)]
    c.process_group(0);
    c.envs(user_env().iter().map(|(k, v)| (k, v)));
    c.env_remove(ENV_CMD).env_remove(ENV_SVC_HOST).env_remove("TMUX").env_remove("TMUX_PANE");
    for k in crate::HARNESS_MARKERS {
        c.env_remove(k);
    }
    c
}

/// 서비스 명령 앞에 셸 심 폴더·플러그인 명령 폴더(term::path_dirs)를 PATH 로 — 카드 안 에이전트도 `superlite`·플러그인 명령을
/// 찾게 (터미널은 term::program 이 env 로 넣는다). env 가 아니라 명령 문자열 안에서 export 한다: 로그인 셸의 /etc/profile·rc 가
/// PATH 를 다시 정해도 그 뒤에 붙는다. sh 계열·fish(3+) 만 같은 문법으로 읽는다 — 다른 셸(nushell·elvish·tcsh 등)에서는 서비스가
/// 아예 뜨지 않으므로 붙이지 않는다. ponytail: 작은따옴표가 든 경로는 인용이 셸마다 달라 그 폴더만 건너뛴다
fn with_cli_path(command: &str) -> String {
    let dirs: Vec<String> = crate::term::path_dirs().iter().map(|d| d.to_string_lossy().into_owned()).collect();
    path_prefixed(&dirs, &login_shell(), command)
}

fn path_prefixed(dirs: &[String], shell: &str, command: &str) -> String {
    let name = Path::new(shell).file_name().and_then(|n| n.to_str()).unwrap_or("");
    let posixish = matches!(name, "sh" | "bash" | "zsh" | "dash" | "ksh" | "mksh" | "ash" | "fish");
    let quoted: Vec<String> = dirs.iter().filter(|d| !d.contains('\'')).map(|d| format!("'{d}'")).collect();
    if !cfg!(unix) || !posixish || quoted.is_empty() {
        return command.to_string();
    }
    format!("export PATH={}:\"$PATH\"; {command}", quoted.join(":"))
}

/// 서비스 종료 — unix 는 그룹 전체에 SIGTERM, KILL_GRACE 뒤에도 남으면 SIGKILL. Windows 는 자식만 kill
fn terminate(child: &mut tokio::process::Child) {
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        let group = -(pid as i32);
        // SAFETY: 음수 pid 는 프로세스 그룹 — 우리가 process_group(0) 으로 만든 그룹이다
        unsafe { libc::kill(group, libc::SIGTERM) };
        tokio::spawn(async move {
            tokio::time::sleep(KILL_GRACE).await;
            // 이미 끝났으면 ESRCH 로 무동작
            unsafe { libc::kill(group, libc::SIGKILL) };
        });
        return;
    }
    let _ = child.start_kill();
}

/// stdout 의 한 줄 — JSON 객체·배열이면 메시지, 그 밖은 로그
fn json_line(line: &str) -> Option<Value> {
    serde_json::from_str::<Value>(line).ok().filter(|v| v.is_object() || v.is_array())
}

/// 폴백 — 헬퍼 없이 데몬이 서비스를 자식으로. stdio 통로면 파이프, 아니면 출력은 daemon.log. 링크는 곧바로 붙은 것으로
/// 원장에 넣는다. 반환 (pid, 이름)
fn spawn_fallback(rec: &Rec, command: &str, cwd: &Path, env: &[(&str, String)], sessions: &Sessions) -> Result<(u32, String), String> {
    let mut c = shell(&with_cli_path(command));
    c.current_dir(cwd).kill_on_drop(true);
    for (k, v) in env {
        if *k != ENV_CMD {
            c.env(k, v);
        }
    }
    let stdio = rec.channel == Channel::Stdio;
    let log = || superlite_common::daemon_log_file().map_or_else(std::process::Stdio::null, std::process::Stdio::from);
    c.stdin(if stdio { std::process::Stdio::piped() } else { std::process::Stdio::null() });
    c.stdout(if stdio { std::process::Stdio::piped() } else { log() });
    c.stderr(log());
    let mut child = c.spawn().map_err(|e| format!("서비스 실행 실패: {e}"))?;
    let pid = child.id().unwrap_or(0);
    let name = tmux::app_session_name(if rec.kind == "app" { "app" } else { "svc" }, &rec.id, &rec.key);
    let mut r = rec.clone();
    r.sid = format!("pid:{pid}");
    r.name = name.clone();
    let gen = NEXT.fetch_add(1, Ordering::Relaxed);
    let (ctx, mut crx) = unbounded_channel::<Ctl>();
    lock(&HOSTS).get_or_insert_with(HashMap::new).insert(r.key.clone(), Host { tx: ctx, gen });
    lock(&CHILDREN).get_or_insert_with(HashMap::new).insert(r.key.clone(), r.clone());
    let mut stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let s2 = sessions.clone();
    let r2 = r.clone();
    tokio::spawn(async move {
        let mut lines = stdout.map(|o| BufReader::new(o).lines());
        let code = loop {
            tokio::select! {
                st = child.wait() => break st.ok().and_then(|s| s.code()),
                line = async { match lines.as_mut() { Some(l) => l.next_line().await, None => std::future::pending().await } } => {
                    match line {
                        Ok(Some(l)) => match json_line(&l) {
                            Some(v) => on_out(&r2, v, &s2),
                            None => eprintln!("superlite service {}: {l}", r2.id),
                        },
                        _ => lines = None,
                    }
                }
                c = crx.recv() => match c {
                    Some(Ctl::In(v)) => {
                        if let Some(w) = stdin.as_mut() {
                            let _ = w.write_all(format!("{v}\n").as_bytes()).await;
                        }
                    }
                    Some(Ctl::Kill) | None => terminate(&mut child),
                },
            }
        };
        eprintln!("superlite service {}: exited ({code:?})", r2.id);
        lock(&CHILDREN).as_mut().map(|m| m.remove(&r2.key));
        on_exit(&r2, gen, code, &s2);
    });
    Ok((pid, name))
}

// ---------------------------------------------------------------- 헬퍼 모드 `--service-host`

/// 헬퍼 본체 (unix, tmux pane 안) — 환경변수(ENV_APP·ENV_CMD·ENV_SVC_CHANNEL·ENV_SVC_HOST, 데몬이 세션 환경에 심는다)로 서비스를
/// 자식으로 띄우고 제어 소켓을 연다. 데몬 링크는 가장 나중에 붙은 하나만 쓴다 (데몬 교체 인계). 링크로 오는 {"in"} 은
/// stdin 에, {"kill"} 은 자식 종료. 자식 stdout 의 JSON 줄은 {"out"} 으로(링크가 없으면 backlog), 그 밖의 줄은 pane 에.
/// SIGHUP·SIGTERM(tmux kill-session)도 자식을 죽인다. 자식이 끝나면 {"exit"} 를 보내고 그 코드로 나간다
#[cfg(unix)]
pub(crate) async fn host_main() -> i32 {
    // 사용자 셸 env 는 데몬이 읽어 세션 환경(-e)으로 이미 넣어 줬다
    let _ = USER_ENV.set(Vec::new());
    let id = std::env::var(ENV_APP).unwrap_or_default();
    let cmd = std::env::var(ENV_CMD).unwrap_or_default();
    let host = std::env::var(ENV_SVC_HOST).unwrap_or_default();
    let stdio = std::env::var(ENV_SVC_CHANNEL).map_or(true, |c| c == "stdio" || c.is_empty());
    if id.is_empty() || cmd.is_empty() || host.is_empty() {
        eprintln!("superlite-daemon --service-host: {ENV_APP}·{ENV_CMD}·{ENV_SVC_HOST} 가 필요하다");
        return 2;
    }
    let _ = std::fs::remove_file(&host);
    let listener = match tokio::net::UnixListener::bind(&host) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("superlite service {id}: 제어 소켓 {host} 실패: {e}");
            return 1;
        }
    };
    let mut c = shell(&with_cli_path(&cmd));
    if stdio {
        c.stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped());
    } else {
        c.stdin(std::process::Stdio::null());
    }
    let mut child = match c.spawn() {
        Ok(ch) => ch,
        Err(e) => {
            eprintln!("superlite service {id}: 실행 실패: {e}");
            let _ = std::fs::remove_file(&host);
            return 1;
        }
    };
    println!("superlite service {id}: started (pid {}) — {cmd}", child.id().unwrap_or(0));
    let mut stdin = child.stdin.take();
    let mut lines = child.stdout.take().map(|o| BufReader::new(o).lines());
    let (ctl_tx, mut ctl_rx) = unbounded_channel::<Value>();
    let mut links: Vec<UnboundedSender<String>> = Vec::new();
    let mut backlog: VecDeque<String> = VecDeque::new();
    let mut hup = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::hangup()).ok();
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
    let code = loop {
        let sig = async {
            match (&mut hup, &mut term) {
                (Some(h), Some(t)) => {
                    tokio::select! { _ = h.recv() => {}, _ = t.recv() => {} }
                }
                _ => std::future::pending::<()>().await,
            }
        };
        tokio::select! {
            st = child.wait() => break st.ok().and_then(|s| s.code()).unwrap_or(-1),
            line = async { match lines.as_mut() { Some(l) => l.next_line().await, None => std::future::pending().await } } => {
                match line {
                    Ok(Some(l)) => match json_line(&l) {
                        Some(v) => {
                            let out = json!({"out": v}).to_string();
                            links.retain(|t| t.send(out.clone()).is_ok());
                            if links.is_empty() {
                                push_backlog(&mut backlog, out);
                            }
                        }
                        None => println!("{l}"),
                    },
                    _ => lines = None,
                }
            }
            acc = listener.accept() => {
                let Ok((stream, _)) = acc else { continue };
                // 데몬 링크를 더한다 — 같은 tmux 서버를 쓰는 데몬 여럿이 함께 붙는다 (ticket service-link-daemon-tug). 데몬 교체는 앞 데몬이 끊겨 저절로 빠진다
                let t = host_link(stream, ctl_tx.clone());
                while let Some(l) = backlog.pop_front() {
                    if t.send(l).is_err() {
                        break;
                    }
                }
                links.retain(|t| !t.is_closed());
                links.push(t);
            }
            c = ctl_rx.recv() => {
                let Some(c) = c else { continue };
                if c.get("kill").is_some() {
                    terminate(&mut child);
                } else if let (Some(m), Some(w)) = (c.get("in"), stdin.as_mut()) {
                    let _ = w.write_all(format!("{m}\n").as_bytes()).await;
                }
            }
            _ = sig => terminate(&mut child),
        }
    };
    println!("superlite service {id}: exited ({code})");
    if !links.is_empty() {
        for t in &links {
            let _ = t.send(json!({"exit": code}).to_string());
        }
        // 쓰기 태스크가 보낼 틈
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let _ = std::fs::remove_file(&host);
    code
}

/// 헬퍼 쪽 링크 하나 — 쓰기 태스크(반환 채널 → 스트림)와 읽기 태스크(스트림 → ctl). 데몬이 끊으면 쓰기 태스크도 거둬
/// 반환 채널이 닫힌다 — 출력이 없는 서비스에서도 끊긴 데몬의 소켓이 쌓이지 않고, 다음 줄은 산 링크·backlog 로 간다
#[cfg(unix)]
fn host_link(stream: tokio::net::UnixStream, ctl: UnboundedSender<Value>) -> UnboundedSender<String> {
    let (rd, mut wr) = stream.into_split();
    let (tx, mut rx) = unbounded_channel::<String>();
    let writer = tokio::spawn(async move {
        while let Some(l) = rx.recv().await {
            if wr.write_all(format!("{l}\n").as_bytes()).await.is_err() {
                break;
            }
        }
    });
    tokio::spawn(async move {
        let mut lines = BufReader::new(rd).lines();
        while let Ok(Some(l)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str::<Value>(&l) {
                let _ = ctl.send(v);
            }
        }
        writer.abort();
    });
    tx
}

#[cfg(unix)]
fn push_backlog(backlog: &mut VecDeque<String>, line: String) {
    if backlog.len() >= BACKLOG_MAX {
        backlog.pop_front();
    }
    backlog.push_back(line);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn parse_user_env_between_marks() {
        let out = b"bash: no job control in this shell\nhello from bashrc\nMKPATH=/a:/b\0MULTI=x\ny\0PWD=/tmp\0CLAUDECODE=1\0BAD\0MK";
        let env = parse_user_env(out, b"MK").unwrap();
        assert_eq!(env, vec![("PATH".into(), "/a:/b".into()), ("MULTI".into(), "x\ny".into())]);
        // 끝 마커가 오기 전이면 아직
        assert_eq!(parse_user_env(b"MKPATH=/a\0", b"MK"), None);
        assert_eq!(parse_user_env(b"no marks", b"MK"), None);
    }

    /// 창이 보고 있는 서비스 단위 — 그 주인의 연결만, 폴백 서비스는 빼고, 같은 서비스는 가장 늦은 연결 시각 하나
    #[test]
    fn tmux_conns_of_owner() {
        let (mine, _r1) = unbounded_channel::<String>();
        let (other, _r2) = unbounded_channel::<String>();
        let t0 = Instant::now();
        let t1 = t0 + Duration::from_secs(1);
        let conn = |owner: &UnboundedSender<String>, sid: &str, at: Instant| Conn {
            key: format!("k{sid}"),
            owner: owner.clone(),
            write: None,
            reader: None,
            lifetime: Lifetime::Owned,
            sid: sid.into(),
            at,
        };
        let ids: Vec<u64> = (0..4).map(|_| NEXT.fetch_add(1, Ordering::Relaxed)).collect();
        add_conn(ids[0], conn(&mine, "$t-a", t0));
        add_conn(ids[1], conn(&mine, "$t-a", t1));
        add_conn(ids[2], conn(&mine, "pid:4242", t0));
        add_conn(ids[3], conn(&other, "$t-b", t0));
        assert_eq!(tmux_conns(&mine), vec![("$t-a".to_string(), t1)]);
        assert!(is_service_tmux("$t-b"));
        if let Some(m) = lock(&CONNS).as_mut() {
            for i in &ids {
                m.remove(i);
            }
        }
        assert!(tmux_conns(&mine).is_empty());
    }

    /// 셸 심 폴더·플러그인 명령 폴더는 로그인 셸이 PATH 를 다시 정한 뒤에도 앞에 남는다 — 명령 문자열 안의 export 라서
    #[cfg(unix)]
    #[test]
    fn cli_path_survives_profile_reset() {
        let d = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let cmd = path_prefixed(&d(&["/opt/sl cli", "/c/plugin-bin"]), "/bin/sh", "printf %s \"$PATH\"");
        // /etc/profile 이 PATH 를 통째로 덮는 상황 — 그 뒤에 명령 문자열이 돈다
        let out = std::process::Command::new("sh").arg("-c").arg(format!("PATH=/reset; {cmd}")).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout), "/opt/sl cli:/c/plugin-bin:/reset");
        assert_eq!(path_prefixed(&d(&["/a'b", "/c"]), "/bin/sh", "x"), "export PATH='/c':\"$PATH\"; x", "작은따옴표 경로만 건너뛴다");
        assert_eq!(path_prefixed(&d(&["/a'b"]), "/bin/sh", "x"), "x");
        assert_eq!(path_prefixed(&[], "/bin/sh", "x"), "x");
        assert_eq!(path_prefixed(&d(&["/a"]), "/usr/bin/nu", "x"), "x", "sh 계열·fish 가 아닌 셸은 건너뛴다");
        assert_eq!(path_prefixed(&d(&["/a", "/b"]), "/usr/bin/fish", "x"), "export PATH='/a':'/b':\"$PATH\"; x");
    }

    #[test]
    fn service_id_validates_both_parts() {
        assert_eq!(service_id("hello", "echo").unwrap(), "hello/echo");
        assert_eq!(service_id("com.example.x", "srv-1").unwrap(), "com.example.x/srv-1");
        assert!(service_id("", "echo").is_err(), "빈 플러그인 id");
        assert!(service_id("a/b", "echo").is_err(), "구분자 금지");
        assert!(service_id("hello", "e cho").is_err(), "공백 금지");
    }

    #[test]
    fn key_separates_units_and_scopes() {
        let root = Path::new("/ws/a");
        let m = key(Unit::Machine, &scope_of(Unit::Machine, root, None), "p/x");
        let w = key(Unit::Workspace, &scope_of(Unit::Workspace, root, None), "p/x");
        let w2 = key(Unit::Workspace, &scope_of(Unit::Workspace, Path::new("/ws/b"), None), "p/x");
        let c = key(Unit::Card, &scope_of(Unit::Card, root, Some("%3")), "p/x");
        // machine 은 root 와 무관
        assert_eq!(m, key(Unit::Machine, &scope_of(Unit::Machine, Path::new("/ws/b"), None), "p/x"));
        assert_ne!(w, w2, "workspace 는 root 마다");
        assert_ne!(m, w);
        assert_ne!(w, c);
    }

    #[test]
    fn target_requires_owner_for_card() {
        let root = Path::new("/ws");
        assert!(target(&json!({"plugin": "p", "service": "s", "unit": "card"}), root).is_err());
        let (_, unit, owner, _) = target(&json!({"plugin": "p", "service": "s", "unit": "card", "owner": "%3"}), root).unwrap();
        assert_eq!((unit, owner.as_deref()), (Unit::Card, Some("%3")));
        // workspace 는 owner 를 무시한다 (키가 흔들리지 않게)
        let (_, _, owner, _) = target(&json!({"plugin": "p", "service": "s", "owner": "%3"}), root).unwrap();
        assert_eq!(owner, None);
    }

    #[test]
    fn channel_resolution() {
        let cwd = Path::new("/srv/app");
        assert_eq!(resolve_channel("", None, cwd).unwrap(), Channel::Stdio);
        assert_eq!(resolve_channel("tcp", Some("8797"), cwd).unwrap(), Channel::Tcp("127.0.0.1:8797".into()));
        assert_eq!(resolve_channel("tcp", Some("0.0.0.0:80"), cwd).unwrap(), Channel::Tcp("0.0.0.0:80".into()));
        assert!(resolve_channel("tcp", Some("nope"), cwd).is_err());
        assert!(resolve_channel("tcp", None, cwd).is_err());
        #[cfg(unix)]
        {
            assert_eq!(resolve_channel("uds", Some("run/core.sock"), cwd).unwrap(), Channel::Uds("/srv/app/run/core.sock".into()));
            assert_eq!(resolve_channel("uds", Some("/tmp/x.sock"), cwd).unwrap(), Channel::Uds("/tmp/x.sock".into()));
        }
        assert!(resolve_channel("pipe", None, cwd).is_err());
    }

    #[test]
    fn ledger_without_unit_is_v30_app() {
        let item = json!({"app": "hello/echo", "root": "/ws", "id": "$3", "name": "app hello/echo", "url": null, "created": 5, "service": null});
        let r = rec_of(&item).unwrap();
        assert_eq!((r.unit, r.lifetime, r.channel.clone(), r.kind.as_str()), (Unit::Workspace, Lifetime::Persistent, Channel::Stdio, "app"));
        assert!(r.host.is_none(), "옛 헬퍼는 제어 소켓이 없다");
    }

    #[cfg(unix)]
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
        let hash = |k: &str| format!("{:08x}", superlite_common::fnv64(k.as_bytes()) as u32);
        assert_eq!(tmux::app_session_name("app", "hello/echo", "k1"), format!("app hello/echo {}", hash("k1")));
        assert_eq!(tmux::app_session_name("svc", "com.example/a:b", "k2"), format!("svc com-example/a-b {}", hash("k2")));
        assert_ne!(tmux::app_session_name("svc", "p/s", "k1"), tmux::app_session_name("svc", "p/s", "k2"));
    }
}
