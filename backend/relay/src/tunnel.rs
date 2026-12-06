//! 원격 머신마다 ssh 통로 하나 (ticket remote-ssh-robust, ws docs/decision/remote-ssh.md 2026-11-03 개정). 세션의 데몬 연결·포트 포워드·플러그인 원격 작업이
//! 모두 이 통로 안의 스트림이다 (superlite_tunnel). 그래서 Windows 에서도 인증이 한 번이고, 끊김 판정이 한 곳이다.
//!
//! - 여는 시도는 원격마다 하나다 (join). 세션 셋이 동시에 재접속해도 ssh 는 하나만 뜨고 업로드도 한 번이다. 기다리는 쪽이 모두 사라지면 시도를 접는다.
//! - 창이 기다리는 시도(interactive)만 사용자에게 묻는다. 질문은 기다리는 모든 창에 가고 먼저 온 답을 쓴다. 창 없는 시도(get — 플러그인 조회·포워드)는
//!   기억한 비밀번호로만 답하고 접속을 10초 안에 끝낸다.
//! - 끊기면(superlite_tunnel 판정 또는 ssh 종료) 스트림이 모두 끝나 세션들의 /ws 가 닫히고, 프런트 재접속이 새 시도를 부른다. 통로 자체는 스스로 다시 붙지 않는다 —
//!   쓰는 세션이 없으면 다시 붙을 이유가 없다.
//! - 망이 돌아오면 판정을 기다리지 않는다 (사용자 보고 2026-11-04: 복구 뒤 20초 가까이 기다렸다). 침묵 중인 통로와 망이 끊긴 동안 시작해 멈춘 시도는 ssh::path_ok 로 경로를 살피다가
//!   경로가 닿으면 버리고 새로 붙는다. IP 가 바뀐 옛 TCP 는 영영 답이 없고, 새 ssh 의 SYN 재전송은 몇십 초 간격까지 벌어지기 때문이다.
//! - 마지막 사용이 끝나고 keep 동안 다시 쓰지 않으면 닫는다 (enter). keep 은 사용처가 준다.

use std::collections::HashMap;
use std::process::{ExitStatus, Output};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite};
use tokio::sync::{mpsc, oneshot};

use crate::ssh::{self, RemoteInfo};
use crate::askpass;

/// 마지막 사용이 끝난 뒤 통로를 유지하는 기본 시간 — 원격 세션 grace 와 같은 재접속 약속 창 (사용자 결정 2026-11-03). SUPERLITE_TUNNEL_KEEP_SECS 로 바꾼다 (시험용)
pub const KEEP: Duration = Duration::from_secs(300);

/// 침묵 중 경로가 닿은 뒤 옛 통로를 버리기까지 — 같은 IP 로 잠깐 끊긴 TCP 는 재전송으로 스스로 살아나므로 조금 기다린다. 버려도 재접속이 터미널을 잇는다
const PATH_BACK_GRACE: Duration = Duration::from_secs(3);
/// 경로 확인 사이 쉬는 시간
const PATH_POLL: Duration = Duration::from_secs(1);
/// 시도가 이만큼 끝나지 않을 때부터 경로를 살핀다 — 보통 접속에는 확인 ssh 를 더 띄우지 않는다
const ATTEMPT_PROBE_AFTER: Duration = Duration::from_secs(3);

static TUNNELS: LazyLock<Mutex<HashMap<String, Host>>> = LazyLock::new(Default::default);
static NEXT: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
struct Host {
    active: usize,
    /// active 가 0 이 된 시각 — 만료 태스크는 이 값이 그대로일 때만 닫는다
    idle_since: Option<Instant>,
    slot: Slot,
}

#[derive(Default)]
enum Slot {
    #[default]
    Empty,
    Connecting(Arc<Attempt>),
    Up(Arc<Tunnel>),
}

/// 열린 통로 — drop 이 ssh 종료
pub struct Tunnel {
    pub client: superlite_tunnel::Client,
    pub info: RemoteInfo,
    /// 원격 헬퍼 경로 식 ("$HOME/...")
    pub bin: String,
    pub stderr_last: Arc<Mutex<String>>,
    _stop: oneshot::Sender<()>,
}

/// 통로를 여는 시도 하나의 소식
#[derive(Clone)]
pub enum Event {
    Stage(&'static str, Option<u64>),
    Ask { id: u64, prompt: String, secret: bool, retry: bool },
    AskDone { id: u64, cancelled: bool },
    Done(Result<Arc<Tunnel>, Failure>),
}

#[derive(Clone)]
pub struct Failure {
    pub reason: String,
    /// 서버가 인증을 거부했다 — 자동 재시도하면 서버에 실패만 쌓인다
    pub auth: bool,
    /// 창이 기다리는 시도였다 — 아니면 물어볼 수 없어 실패했을 수 있다
    pub interactive: bool,
    /// 망이 돌아와 멈춘 시도를 접었다 — 실패가 아니라 곧바로 다시 합류할 일이다
    pub restart: bool,
    /// 헬퍼를 원격에 둘 수 없었다 (와이어 v54, ssh::HELPER_FAIL) — 프런트가 Minimal 로 열지 묻는다
    pub helper: bool,
}

struct Attempt {
    interactive: bool,
    st: Mutex<AttemptState>,
    replies: mpsc::UnboundedSender<(u64, Option<String>)>,
    waiters: AtomicUsize,
    task: Mutex<Option<tokio::task::AbortHandle>>,
}

/// 늦게 합류한 쪽에 지금 단계와 떠 있는 질문을 다시 보여 준다
#[derive(Default)]
struct AttemptState {
    subs: Vec<mpsc::UnboundedSender<Event>>,
    stage: Option<Event>,
    asks: Vec<(u64, Event)>,
}

impl Attempt {
    fn publish(&self, ev: Event) {
        let mut st = self.st.lock().unwrap();
        match &ev {
            Event::Stage(..) => st.stage = Some(ev.clone()),
            Event::Ask { id, .. } => st.asks.push((*id, ev.clone())),
            Event::AskDone { id, .. } => st.asks.retain(|(i, _)| i != id),
            Event::Done(_) => {}
        }
        st.subs.retain(|s| s.send(ev.clone()).is_ok());
    }

    fn subscribe(self: &Arc<Self>, host: &str) -> Join {
        let (tx, rx) = mpsc::unbounded_channel();
        let mut st = self.st.lock().unwrap();
        if let Some(s) = &st.stage {
            let _ = tx.send(s.clone());
        }
        for (_, a) in &st.asks {
            let _ = tx.send(a.clone());
        }
        st.subs.push(tx);
        self.waiters.fetch_add(1, Ordering::SeqCst);
        Join { rx, attempt: Some(self.clone()), host: host.to_string() }
    }
}

/// 시도에 합류한 표 — next 로 소식을 받는다. 시도가 끝나기 전에 drop 하면 합류를 푼다 (아무도 안 남으면 시도를 접는다)
pub struct Join {
    rx: mpsc::UnboundedReceiver<Event>,
    attempt: Option<Arc<Attempt>>,
    host: String,
}

impl Join {
    pub async fn next(&mut self) -> Event {
        match self.rx.recv().await {
            Some(ev) => ev,
            // 시도 태스크가 소식 없이 사라졌다 (abort·panic)
            None => Event::Done(Err(Failure { reason: "접속 시도가 중단됐다".into(), auth: false, interactive: true, restart: false, helper: false })),
        }
    }

    /// 사용자의 답 — 먼저 온 것을 쓴다. None 은 취소
    pub fn answer(&self, id: u64, answer: Option<String>) {
        if let Some(a) = &self.attempt {
            let _ = a.replies.send((id, answer));
        }
    }
}

impl Drop for Join {
    fn drop(&mut self) {
        let Some(a) = self.attempt.take() else { return };
        if a.waiters.fetch_sub(1, Ordering::SeqCst) != 1 {
            return;
        }
        // 마지막으로 기다리던 쪽 — 아직 여는 중이면 접는다 (abort = ssh kill, 긴 업로드 중 탭 닫기가 바로 끝난다)
        let mut map = TUNNELS.lock().unwrap();
        if let Some(h) = map.get_mut(&self.host) {
            if matches!(&h.slot, Slot::Connecting(c) if Arc::ptr_eq(c, &a)) {
                h.slot = Slot::Empty;
                if let Some(t) = a.task.lock().unwrap().take() {
                    t.abort();
                }
            }
        }
    }
}

/// 통로 사용 시작 표시 — 가드가 살아 있는 동안 유휴 만료되지 않는다
pub struct Enter {
    host: String,
    keep: Duration,
}

pub fn enter(host: &str, keep: Duration) -> Enter {
    let mut map = TUNNELS.lock().unwrap();
    let h = map.entry(host.to_string()).or_default();
    h.active += 1;
    h.idle_since = None;
    Enter { host: host.to_string(), keep }
}

fn keep_of(keep: Duration) -> Duration {
    std::env::var("SUPERLITE_TUNNEL_KEEP_SECS").ok().and_then(|v| v.parse().ok()).map_or(keep, Duration::from_secs)
}

impl Drop for Enter {
    fn drop(&mut self) {
        let mut map = TUNNELS.lock().unwrap();
        let Some(h) = map.get_mut(&self.host) else { return };
        h.active -= 1;
        if h.active > 0 {
            return;
        }
        let now = Instant::now();
        h.idle_since = Some(now);
        drop(map);
        let (host, keep) = (self.host.clone(), keep_of(self.keep));
        // 프로세스 종료 중(런타임 없음)의 drop 은 만료를 예약하지 않는다 — ssh 는 stdin EOF 로 끝난다
        let Ok(rt) = tokio::runtime::Handle::try_current() else { return };
        rt.spawn(async move {
            tokio::time::sleep(keep).await;
            let mut map = TUNNELS.lock().unwrap();
            let Some(h) = map.get_mut(&host) else { return };
            // 사이에 사용이 있었으면(idle_since 갱신·해제) 그쪽의 만료 태스크가 맡는다
            if h.idle_since == Some(now) && matches!(h.slot, Slot::Up(_)) {
                h.slot = Slot::Empty;
                eprintln!("backend: ssh {host} — 통로 유휴 만료");
            }
        });
    }
}

/// 통로 찾기 또는 여는 시도에 합류. interactive 면 창이 기다리는 시도로 연다 — 이미 창 없는 시도가 돌고 있으면 거기에 합류하고, 그 실패(Failure.interactive=false)를
/// 받으면 호출자가 다시 부른다
pub fn join(host: &str, interactive: bool) -> Join {
    let mut map = TUNNELS.lock().unwrap();
    let h = map.entry(host.to_string()).or_default();
    match &h.slot {
        Slot::Up(t) if !t.client.is_closed() => {
            let (tx, rx) = mpsc::unbounded_channel();
            let _ = tx.send(Event::Done(Ok(t.clone())));
            return Join { rx, attempt: None, host: host.to_string() };
        }
        Slot::Connecting(a) => return a.subscribe(host),
        _ => {}
    }
    let (replies, replies_rx) = mpsc::unbounded_channel();
    let attempt = Arc::new(Attempt { interactive, st: Mutex::default(), replies, waiters: AtomicUsize::new(0), task: Mutex::new(None) });
    let joined = attempt.subscribe(host);
    h.slot = Slot::Connecting(attempt.clone());
    let task = tokio::spawn(run_attempt(host.to_string(), attempt.clone(), replies_rx));
    *attempt.task.lock().unwrap() = Some(task.abort_handle());
    joined
}

/// 창 없이 통로 얻기 — 플러그인 조회·포워드. 물을 수 없으므로 기억한 비밀번호나 키로만 열린다
pub async fn get(host: &str) -> Result<Arc<Tunnel>, String> {
    // Minimal 로 둔 원격 머신에는 새 통로를 열지 않는다 — 통로는 헬퍼를 올린다 (와이어 v54, ticket remote-mode-shell). Full 로 연 세션의
    // 통로가 이미 있거나 열리는 중이면 그대로 쓴다 (열린 세션은 연 때의 모드를 유지한다)
    let live = matches!(TUNNELS.lock().unwrap().get(host).map(|h| &h.slot), Some(Slot::Up(t)) if !t.client.is_closed())
        || matches!(TUNNELS.lock().unwrap().get(host).map(|h| &h.slot), Some(Slot::Connecting(_)));
    if !live && ssh::connect_mode(host) == "minimal" {
        return Err("Minimal 로 접속하는 원격 머신에는 헬퍼를 올리지 않는다".into());
    }
    let mut j = join(host, false);
    loop {
        if let Event::Done(r) = j.next().await {
            return r.map_err(|f| f.reason);
        }
    }
}

/// ssh 의 인증 거부 문구 — OpenSSH 는 이 문구를 번역하지 않는다. 원격 셸의 "Permission denied"(noexec 홈 등)와 가르려고 괄호까지 본다
pub(crate) fn is_auth_failure(reason: &str) -> bool {
    reason.contains("Permission denied (") || reason.contains("Host key verification failed") || reason.contains("Too many authentication failures")
}

enum Stop {
    Failed(String),
    Cancelled(String),
    PathBack,
}

/// 경로가 한 번 닿지 않았다가 닿게 되면 끝난다 — 처음부터 닿으면 끝나지 않는다 (시도가 느린 것은 망 탓이 아니다. 푸시 2FA 를 기다리는 시도를 끊으면 안 된다)
async fn path_came_back(host: &str, opts: &[String]) {
    tokio::time::sleep(ATTEMPT_PROBE_AFTER).await;
    let mut failed = false;
    loop {
        if ssh::path_ok(host, opts).await {
            if failed {
                return;
            }
            return std::future::pending().await;
        }
        failed = true;
        tokio::time::sleep(PATH_POLL).await;
    }
}

/// 침묵 중 경로를 살펴, 경로는 닿는데 통로만 답이 없으면 통로를 버린다
async fn abandon_when_path_back(host: String, opts: Vec<String>, client: superlite_tunnel::Client) {
    let mut unstable = client.unstable();
    // 판정으로 끝난 통로는 값이 true 인 채 멈추고 wait_for 는 그 값에 곧바로 Ok 다 — 끝난 통로에서 나가지 않으면 기다림 없이 돈다 (ticket app-cpu-busy-threads)
    while unstable.wait_for(|v| *v).await.is_ok() && !client.is_closed() {
        while *unstable.borrow() && !client.is_closed() {
            if ssh::path_ok(&host, &opts).await {
                tokio::time::sleep(PATH_BACK_GRACE).await;
                if *unstable.borrow() && !client.is_closed() {
                    eprintln!("backend: ssh {host} — 경로는 닿는데 통로가 답하지 않아 새로 붙는다");
                    client.abandon();
                    return;
                }
            } else {
                tokio::time::sleep(PATH_POLL).await;
            }
        }
    }
}

async fn run_attempt(host: String, attempt: Arc<Attempt>, mut replies: mpsc::UnboundedReceiver<(u64, Option<String>)>) {
    let interactive = attempt.interactive;
    let (stage_tx, mut stage_rx) = mpsc::unbounded_channel();
    let (ask_tx, mut ask_rx) = mpsc::unbounded_channel();
    // 고정 저장본 ssh 옵션 — 시도 한 번에 한 번만 읽는다. 창 없는 시도는 접속을 10초 안에 (닿지 않는 원격이 플러그인 목록을 오래 붙잡지 않게)
    let mut opts = ssh::ssh_opts(&host);
    if !interactive {
        opts.insert(0, "ConnectTimeout=10".to_string());
    }
    let conv = interactive.then(|| askpass::ConvGuard::open(&host, ask_tx));
    // 질문의 답 통로 — 취소로 시도를 접을 때는 ssh 를 죽인 뒤에 버린다 (먼저 버리면 askpass 실패를 받은 ssh 가 빈 비밀번호로 서버에 실패를 쌓는다). 선언 순서가 drop 역순이다
    let mut asks: HashMap<u64, oneshot::Sender<Option<String>>> = HashMap::new();
    let res: Result<ssh::Opened, Stop> = {
        let open = {
            let (h, o) = (host.clone(), opts.clone());
            let f = async move { ssh::open_tunnel(&h, &o, Some(&stage_tx)).await };
            let f: std::pin::Pin<Box<dyn std::future::Future<Output = Result<ssh::Opened, String>> + Send>> = match &conv {
                Some(c) => Box::pin(c.scope(f)),
                None => Box::pin(f),
            };
            f
        };
        tokio::pin!(open);
        let back = path_came_back(&host, &opts);
        tokio::pin!(back);
        // 아직 ssh 접속 단계인가 — 이 단계를 넘겼거나 사용자에게 묻는 중이면 멈춘 시도가 아니다
        let mut at_ssh = interactive;
        loop {
            tokio::select! {
                r = &mut open => break r.map_err(Stop::Failed),
                _ = &mut back, if at_ssh && asks.is_empty() => {
                    eprintln!("backend: ssh {host} — 망이 돌아와 멈춘 시도를 접고 새로 붙는다");
                    break Err(Stop::PathBack);
                }
                Some((stage, bytes)) = stage_rx.recv() => {
                    at_ssh = at_ssh && stage == "ssh";
                    attempt.publish(Event::Stage(stage, bytes));
                }
                Some(a) = ask_rx.recv() => {
                    let id = NEXT.fetch_add(1, Ordering::Relaxed);
                    asks.insert(id, a.reply);
                    attempt.publish(Event::Ask { id, prompt: a.prompt, secret: a.secret, retry: a.retry });
                }
                Some((id, answer)) = replies.recv() => {
                    // 먼저 온 답만 — 다른 창의 늦은 답은 항목이 없어 버려진다
                    let Some(reply) = asks.remove(&id) else { continue };
                    let cancelled = answer.is_none();
                    attempt.publish(Event::AskDone { id, cancelled });
                    if cancelled {
                        eprintln!("backend: ssh {host} — 사용자가 입력을 취소함");
                        break Err(Stop::Cancelled("입력을 취소했다".to_string()));
                    }
                    let _ = reply.send(answer);
                }
            }
        }
        // 여기서 open 이 drop 된다 — ssh kill (취소 경로)
    };
    drop(asks);
    drop(conv);
    let done = match res {
        Ok(o) => Ok(start(&host, &opts, &attempt, o)),
        Err(stop) => {
            let mut map = TUNNELS.lock().unwrap();
            if let Some(h) = map.get_mut(&host) {
                if matches!(&h.slot, Slot::Connecting(c) if Arc::ptr_eq(c, &attempt)) {
                    h.slot = Slot::Empty;
                }
            }
            Err(match stop {
                Stop::Failed(reason) => match reason.strip_prefix(crate::ssh::HELPER_FAIL) {
                    Some(r) => Failure { auth: false, reason: r.to_string(), interactive, restart: false, helper: true },
                    None => Failure { auth: is_auth_failure(&reason), reason, interactive, restart: false, helper: false },
                },
                Stop::Cancelled(reason) => Failure { auth: false, reason, interactive, restart: false, helper: false },
                Stop::PathBack => Failure { auth: false, reason: "망이 돌아와 다시 접속한다".into(), interactive, restart: true, helper: false },
            })
        }
    };
    attempt.publish(Event::Done(done));
}

/// 열린 ssh 위에 멀티플렉서를 시작하고 자리에 올린다. 감시 태스크가 ssh 를 쥔다 — 통로가 끝나면 자리를 비우고 ssh 를 죽인다
fn start(host: &str, opts: &[String], attempt: &Arc<Attempt>, o: ssh::Opened) -> Arc<Tunnel> {
    let ssh::Opened { mut child, reader, writer, info, bin, stderr_last } = o;
    let client = superlite_tunnel::Client::new(reader, writer, superlite_tunnel::Timing::default());
    let (stop, stop_rx) = oneshot::channel();
    let tunnel = Arc::new(Tunnel { client: client.clone(), info, bin, stderr_last: stderr_last.clone(), _stop: stop });
    tokio::spawn(abandon_when_path_back(host.to_string(), opts.to_vec(), client.clone()));
    let weak = Arc::downgrade(&tunnel);
    let h = host.to_string();
    tokio::spawn(async move {
        let why = tokio::select! {
            _ = client.closed() => "응답 없음 또는 끊김",
            _ = child.wait() => "ssh 종료",
            _ = stop_rx => "유휴 만료",
        };
        let last = stderr_last.lock().unwrap().clone();
        eprintln!("backend: ssh {h} 통로 종료 — {why}{}", if last.is_empty() { String::new() } else { format!(" ({last})") });
        let mut map = TUNNELS.lock().unwrap();
        if let (Some(host), Some(t)) = (map.get_mut(&h), weak.upgrade()) {
            if matches!(&host.slot, Slot::Up(cur) if Arc::ptr_eq(cur, &t)) {
                host.slot = Slot::Empty;
            }
        }
        // child drop = ssh kill
    });
    let mut map = TUNNELS.lock().unwrap();
    let h = map.entry(host.to_string()).or_default();
    if matches!(&h.slot, Slot::Connecting(c) if Arc::ptr_eq(c, attempt)) {
        h.slot = Slot::Up(tunnel.clone());
    }
    tunnel
}

// ---------------------------------------------------------------- 원격 명령

/// 원격 명령 하나 — tokio Child 와 같은 꼴로 쓴다 (rplugins 가 tar·스크립트를 흘린다). drop 하면 원격 명령이 끝난다
pub struct Proc {
    pub stdin: Option<Box<dyn AsyncWrite + Unpin + Send>>,
    pub stdout: Option<Box<dyn AsyncRead + Unpin + Send>>,
    pub stderr: Option<Box<dyn AsyncRead + Unpin + Send>>,
    inner: Inner,
    _enter: Option<Enter>,
}

enum Inner {
    Remote(superlite_tunnel::RemoteChild),
    #[cfg(test)]
    Local(tokio::process::Child),
}

#[cfg(unix)]
fn status(code: i32) -> ExitStatus {
    std::os::unix::process::ExitStatusExt::from_raw((code & 0xff) << 8)
}

#[cfg(windows)]
fn status(code: i32) -> ExitStatus {
    std::os::windows::process::ExitStatusExt::from_raw(code as u32)
}

/// 원격 명령 실행 — 통로가 없으면 창 없이 연다 (실패는 Err)
pub async fn proc(host: &str, cmd: &str) -> Result<Proc, String> {
    let enter = enter(host, KEEP);
    let t = get(host).await?;
    let mut c = t.client.exec(cmd).await?;
    let stdin = c.stdin.take().map(|s| Box::new(s) as Box<dyn AsyncWrite + Unpin + Send>);
    let stdout = c.stdout.take().map(|s| Box::new(s) as Box<dyn AsyncRead + Unpin + Send>);
    let stderr = c.stderr.take().map(|s| Box::new(s) as Box<dyn AsyncRead + Unpin + Send>);
    Ok(Proc { stdin, stdout, stderr, inner: Inner::Remote(c), _enter: Some(enter) })
}

impl Proc {
    #[cfg(test)]
    pub fn local(mut c: tokio::process::Child) -> Proc {
        let stdin = c.stdin.take().map(|s| Box::new(s) as Box<dyn AsyncWrite + Unpin + Send>);
        let stdout = c.stdout.take().map(|s| Box::new(s) as Box<dyn AsyncRead + Unpin + Send>);
        let stderr = c.stderr.take().map(|s| Box::new(s) as Box<dyn AsyncRead + Unpin + Send>);
        Proc { stdin, stdout, stderr, inner: Inner::Local(c), _enter: None }
    }

    /// 끝날 때까지 기다린다. 통로가 끊겨 코드를 받지 못하면 255 (종전 ssh 가 접속 실패에 내던 값 — rplugins 가 그렇게 읽는다)
    pub async fn wait(&mut self) -> Result<ExitStatus, String> {
        self.stdin = None;
        match &mut self.inner {
            Inner::Remote(c) => Ok(status(c.wait().await.unwrap_or(255))),
            #[cfg(test)]
            Inner::Local(c) => c.wait().await.map_err(|e| e.to_string()),
        }
    }

    pub async fn wait_with_output(mut self) -> Result<Output, String> {
        self.stdin = None;
        let (mut so, mut se) = (self.stdout.take(), self.stderr.take());
        let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
        tokio::join!(
            async {
                if let Some(s) = so.as_mut() {
                    let _ = s.read_to_end(&mut stdout).await;
                }
            },
            async {
                if let Some(s) = se.as_mut() {
                    let _ = s.read_to_end(&mut stderr).await;
                }
            },
        );
        let status = self.wait().await?;
        Ok(Output { status, stdout, stderr })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 침묵 판정으로 끝난 통로는 unstable 이 true 로 멈춘다 — 감시 태스크가 그 값을 보고 다시 돌지 않고 끝나야 한다 (ticket app-cpu-busy-threads:
    /// 끝난 통로마다 남은 감시 태스크가 코어 하나씩 채웠다)
    #[tokio::test]
    async fn path_watch_ends_with_tunnel() {
        let (a, _far) = tokio::io::duplex(1 << 16);
        let (r, w) = tokio::io::split(a);
        // unstable = dead — 판정과 불안정 알림이 한 번에 와서 감시가 경로를 살피지(ssh 실행) 않는다
        let t = Duration::from_millis(300);
        let client = superlite_tunnel::Client::new(r, w, superlite_tunnel::Timing { ping: Duration::from_millis(50), unstable: t, dead: t });
        let watch = tokio::spawn(abandon_when_path_back("invalid.invalid".into(), Vec::new(), client.clone()));
        tokio::time::timeout(Duration::from_secs(3), client.closed()).await.expect("침묵 판정이 통로를 끝내지 않았다");
        assert!(*client.unstable().borrow(), "판정으로 끝난 통로는 불안정 값이 true 로 남는다");
        tokio::time::timeout(Duration::from_secs(3), watch).await.expect("통로가 끝났는데 감시 태스크가 돌고 있다").unwrap();
    }
}
