//! ssh 통로 하나 안의 스트림 (ticket remote-ssh-robust). relay 와 원격 헬퍼(데몬의 --tunnel 모드)가 ssh 의 stdin·stdout 위에서
//! yamux 로 스트림을 나눈다. 데몬·tcp·명령·ping 네 종류이고, 스트림을 열 때 JSON 한 줄로 종류를 고른다. relay 와 헬퍼는 한 빌드로
//! 배포되므로 이 규약에 버전을 두지 않는다.
//!
//! 끊김 판정은 relay 몫이다: ping 스트림으로 2초마다 왕복을 만들고, 통로에 아무 바이트도 들어오지 않은 채 5초가 지나면 불안정, 20초가 지나면 죽은 것으로
//! 본다. ssh keepalive 로 대신하지 않는 이유는 그 값이 인증 중 응답 대기 상한이기도 해 짧게 잡을 수 없기 때문이다. 헬퍼도 침묵이
//! 길어지면 스스로 끝난다 (망이 끊기면 sshd 가 한참 모르므로).

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use futures_util::future::poll_fn;
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, DuplexStream, ReadBuf};
use tokio::sync::{mpsc, oneshot, watch, Notify};
use tokio_util::compat::{Compat, FuturesAsyncReadCompatExt, TokioAsyncReadCompatExt};

/// 헬퍼가 멀티플렉서를 시작하기 직전에 stdout 에 내는 첫 줄 — relay 는 이 줄까지 읽고 나서 yamux 를 시작한다
pub const HELLO: &str = "SL-TUNNEL-1";

/// 통로 안의 스트림 하나 — 끝까지 쓰고 shutdown 하면 상대에게 EOF, drop 은 상대에게 끊김으로 간다
pub type Stream = Compat<yamux::Stream>;

/// 스트림 수 상한 (탭·포워드 연결·원격 명령을 다 합쳐서)
const MAX_STREAMS: usize = 512;

/// 스트림 창을 yamux 최소값(256KiB)에 묶는다 — 연결 창 상한을 "스트림 수 × 최소값" 으로 주면 자동 확장 여유가 0 이 된다. 망 안에 떠 있는 양이 곧 다른 탭이 기다리는 양이다:
/// 자동 확장을 그대로 두면 ssh 채널 창(2MiB)까지 차서 5Mbit 링크에서 터미널 반응이 3초까지 늘었다 (실측). 대가로 스트림 하나의 속도 상한이 256KiB/왕복 시간이 된다
fn config() -> yamux::Config {
    let mut c = yamux::Config::default();
    c.set_max_num_streams(MAX_STREAMS);
    c.set_max_connection_receive_window(Some(MAX_STREAMS * yamux::DEFAULT_CREDIT as usize));
    c
}

/// 읽은 시각을 남기는 읽기 반쪽 — 끊김 판정은 "통로에 무엇이든 들어왔는가" 로 한다. 큰 전송에 밀려 ping 답이 늦어도 다른 바이트가
/// 오면 살아 있는 것이다
struct Watched<R> {
    inner: R,
    start: Instant,
    last: Arc<AtomicU64>,
}

impl<R: AsyncRead + Unpin> AsyncRead for Watched<R> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let r = Pin::new(&mut self.inner).poll_read(cx, buf);
        if matches!(r, Poll::Ready(Ok(()))) && buf.filled().len() > before {
            self.last.store(self.start.elapsed().as_millis() as u64, Ordering::Relaxed);
        }
        r
    }
}

type OpenReq = oneshot::Sender<Result<Stream, String>>;

/// yamux 연결은 한 태스크가 계속 poll 해야 돈다 — 스트림 열기 요청과 받은 스트림을 채널로 잇는다. 연결이 끝나면 돌아온다
async fn drive<T>(mut conn: yamux::Connection<T>, mut open_rx: mpsc::UnboundedReceiver<OpenReq>, inbound: mpsc::UnboundedSender<Stream>)
where
    T: futures_util::AsyncRead + futures_util::AsyncWrite + Unpin,
{
    let mut waiting: Option<OpenReq> = None;
    poll_fn(|cx| {
        loop {
            if waiting.is_none() {
                match open_rx.poll_recv(cx) {
                    Poll::Ready(Some(r)) => waiting = Some(r),
                    // 쪽 끝이 Client 를 모두 놓았다 — 연결은 스트림이 남아 있는 동안 계속 돈다
                    Poll::Ready(None) | Poll::Pending => {}
                }
            }
            if waiting.is_some() {
                if let Poll::Ready(r) = conn.poll_new_outbound(cx) {
                    let out = r.map(FuturesAsyncReadCompatExt::compat).map_err(|e| e.to_string());
                    let _ = waiting.take().unwrap().send(out);
                    continue;
                }
            }
            match conn.poll_next_inbound(cx) {
                Poll::Ready(Some(Ok(s))) => {
                    let _ = inbound.send(s.compat());
                }
                Poll::Ready(Some(Err(_))) | Poll::Ready(None) => return Poll::Ready(()),
                Poll::Pending => return Poll::Pending,
            }
        }
    })
    .await;
}

/// 첫 줄 읽기 — 뒤따르는 데이터를 건드리지 않도록 한 바이트씩 (규약 줄은 짧다)
async fn read_line(s: &mut (impl AsyncRead + Unpin)) -> Result<String, String> {
    let mut line = Vec::new();
    let mut b = [0u8; 1];
    loop {
        let n = s.read(&mut b).await.map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("통로가 끊겼다".into());
        }
        if b[0] == b'\n' {
            return String::from_utf8(line).map_err(|e| e.to_string());
        }
        line.push(b[0]);
        if line.len() > 64 * 1024 {
            return Err("규약 줄이 너무 길다".into());
        }
    }
}

async fn write_line(s: &mut (impl AsyncWrite + Unpin), v: &Value) -> Result<(), String> {
    s.write_all(format!("{v}\n").as_bytes()).await.map_err(|e| e.to_string())?;
    s.flush().await.map_err(|e| e.to_string())
}

// ---------------------------------------------------------------- relay 쪽

/// 끊김 판정 간격 — 시험에서만 줄인다
#[derive(Clone, Copy)]
pub struct Timing {
    pub ping: Duration,
    /// 이만큼 침묵하면 불안정으로 알린다 — ping 간격 + 왕복 시간보다 커야 멀쩡한 링크에서 깜빡이지 않는다
    pub unstable: Duration,
    pub dead: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Timing { ping: Duration::from_secs(2), unstable: Duration::from_secs(5), dead: Duration::from_secs(20) }
    }
}

/// relay 쪽 통로 — 복제해 나눠 쓴다. closed() 가 끝나면 모든 스트림이 끝난 것이다
#[derive(Clone)]
pub struct Client {
    open_tx: mpsc::UnboundedSender<OpenReq>,
    closed: watch::Receiver<bool>,
    unstable: watch::Receiver<bool>,
    abandon: Arc<Notify>,
}

impl Client {
    /// r·w: ssh child 의 stdout·stdin (HELLO 줄까지 읽은 뒤). 끊김 판정이 죽음을 알리면 호출자가 ssh 를 끝낸다 — closed()
    pub fn new<R, W>(r: R, w: W, timing: Timing) -> Client
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let last = Arc::new(AtomicU64::new(0));
        let start = Instant::now();
        let io = tokio::io::join(Watched { inner: r, start, last: last.clone() }, w);
        let conn = yamux::Connection::new(io.compat(), config(), yamux::Mode::Client);
        let (open_tx, open_rx) = mpsc::unbounded_channel();
        let (closed_tx, closed) = watch::channel(false);
        let (unstable_tx, unstable) = watch::channel(false);
        let abandon = Arc::new(Notify::new());
        let abandoned = abandon.clone();
        // 멀티플렉서와 판정은 한 태스크 — 판정이 죽음을 내리면 연결이 함께 버려져 모든 스트림이 끝난다
        tokio::spawn(async move {
            let (inbound_tx, _inbound_rx) = mpsc::unbounded_channel();
            tokio::select! {
                _ = drive(conn, open_rx, inbound_tx) => {}
                _ = watch_silence(start, last, timing, unstable_tx) => {}
                _ = abandoned.notified() => {}
            }
            let _ = closed_tx.send(true);
        });
        let client = Client { open_tx, closed, unstable, abandon };
        let c = client.clone();
        tokio::spawn(async move {
            let _ = ping_loop(c, timing.ping).await;
        });
        client
    }

    /// 통로가 끝날 때까지 기다린다
    pub async fn closed(&self) {
        let mut c = self.closed.clone();
        let _ = c.wait_for(|v| *v).await;
    }

    pub fn is_closed(&self) -> bool {
        *self.closed.borrow()
    }

    /// 침묵이 Timing.unstable 을 넘었는가 — 답이 다시 오면 false 로 돌아온다. 통로가 끝나면 값이 더 바뀌지 않는다
    pub fn unstable(&self) -> watch::Receiver<bool> {
        self.unstable.clone()
    }

    /// 판정을 기다리지 않고 통로를 끝낸다 — 침묵 중인데 같은 경로로 새 접속이 되는 것을 호출자가 확인했을 때
    pub fn abandon(&self) {
        self.abandon.notify_one();
    }

    async fn open(&self, head: &Value) -> Result<Stream, String> {
        let (tx, rx) = oneshot::channel();
        self.open_tx.send(tx).map_err(|_| "통로가 끊겼다".to_string())?;
        let mut s = rx.await.map_err(|_| "통로가 끊겼다".to_string())??;
        write_line(&mut s, head).await?;
        Ok(s)
    }

    /// 머리 줄을 보내고 답 {"ok":true} 또는 {"error":"…"} 을 받는다 — 그 뒤는 생 바이트
    async fn open_checked(&self, head: &Value) -> Result<Stream, String> {
        let mut s = self.open(head).await?;
        let line = read_line(&mut s).await?;
        let v: Value = serde_json::from_str(&line).map_err(|e| e.to_string())?;
        match v["error"].as_str() {
            Some(e) => Err(e.to_string()),
            None => Ok(s),
        }
    }

    /// 데몬 연결 — 헬퍼가 serve 의 connect 로 잇는다
    pub async fn daemon(&self) -> Result<Stream, String> {
        self.open_checked(&json!({"t": "daemon"})).await
    }

    /// 원격 머신에서 닿는 tcp 대상
    pub async fn tcp(&self, host: &str, port: u16) -> Result<Stream, String> {
        self.open_checked(&json!({"t": "tcp", "host": host, "port": port})).await
    }

    /// 원격 명령 `sh -c <cmd>`
    pub async fn exec(&self, cmd: &str) -> Result<RemoteChild, String> {
        let s = self.open_checked(&json!({"t": "exec", "cmd": cmd})).await?;
        Ok(RemoteChild::new(s))
    }
}

async fn watch_silence(start: Instant, last: Arc<AtomicU64>, t: Timing, unstable: watch::Sender<bool>) {
    let step = (t.unstable / 4).min(Duration::from_secs(1));
    let mut prev = Instant::now();
    loop {
        tokio::time::sleep(step).await;
        // 이 PC 가 잠들었다 깨면 타이머가 한꺼번에 밀린다 — 깨어난 뒤의 침묵만 센다
        if prev.elapsed() > step * 5 {
            last.store(start.elapsed().as_millis() as u64, Ordering::Relaxed);
        }
        prev = Instant::now();
        let silent = start.elapsed().as_millis() as u64 - last.load(Ordering::Relaxed);
        unstable.send_if_modified(|v| {
            let now = silent >= t.unstable.as_millis() as u64;
            std::mem::replace(v, now) != now
        });
        if silent >= t.dead.as_millis() as u64 {
            return;
        }
    }
}

async fn ping_loop(c: Client, every: Duration) -> Result<(), String> {
    let mut s = c.open(&json!({"t": "ping"})).await?;
    let mut b = [0u8; 1];
    let mut tick = tokio::time::interval(every);
    loop {
        tick.tick().await;
        s.write_all(b"p").await.map_err(|e| e.to_string())?;
        s.flush().await.map_err(|e| e.to_string())?;
        s.read_exact(&mut b).await.map_err(|e| e.to_string())?;
    }
}

const F_STDOUT: u8 = 1;
const F_STDERR: u8 = 2;
const F_EXIT: u8 = 3;
const F_STDIN: u8 = 4;
const F_STDIN_EOF: u8 = 5;
const FRAME_MAX: usize = 64 * 1024;

async fn write_frame(w: &mut (impl AsyncWrite + Unpin), kind: u8, data: &[u8]) -> std::io::Result<()> {
    let mut head = [0u8; 5];
    head[0] = kind;
    head[1..].copy_from_slice(&(data.len() as u32).to_be_bytes());
    w.write_all(&head).await?;
    w.write_all(data).await?;
    w.flush().await
}

async fn read_frame(r: &mut (impl AsyncRead + Unpin)) -> std::io::Result<Option<(u8, Vec<u8>)>> {
    let mut head = [0u8; 5];
    if let Err(e) = r.read_exact(&mut head).await {
        return if e.kind() == std::io::ErrorKind::UnexpectedEof { Ok(None) } else { Err(e) };
    }
    let n = u32::from_be_bytes([head[1], head[2], head[3], head[4]]) as usize;
    if n > FRAME_MAX {
        return Err(std::io::Error::other("프레임이 너무 크다"));
    }
    let mut data = vec![0u8; n];
    r.read_exact(&mut data).await?;
    Ok(Some((head[0], data)))
}

/// 원격 명령 하나 — tokio Child 처럼 stdin·stdout·stderr 를 뗄 수 있다. drop 하면 스트림이 끊겨 원격 명령이 죽는다 (ssh 를 죽이던 종전과 같다)
pub struct RemoteChild {
    pub stdin: Option<DuplexStream>,
    pub stdout: Option<DuplexStream>,
    pub stderr: Option<DuplexStream>,
    status: Option<oneshot::Receiver<Option<i32>>>,
    _pump: AbortOnDrop,
}

struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

impl RemoteChild {
    fn new(s: Stream) -> RemoteChild {
        let (mut sr, mut sw) = tokio::io::split(s);
        let (stdin_user, mut stdin_pump) = tokio::io::duplex(FRAME_MAX);
        let (mut out_pump, stdout_user) = tokio::io::duplex(FRAME_MAX);
        let (mut err_pump, stderr_user) = tokio::io::duplex(FRAME_MAX);
        let (status_tx, status) = oneshot::channel();
        let pump = tokio::spawn(async move {
            let up = async {
                let mut buf = vec![0u8; FRAME_MAX];
                loop {
                    match stdin_pump.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            if write_frame(&mut sw, F_STDIN, &buf[..n]).await.is_err() {
                                break;
                            }
                        }
                    }
                }
                let _ = write_frame(&mut sw, F_STDIN_EOF, &[]).await;
                // 받는 쪽이 끝날 때까지 스트림을 쥔다 — 여기서 놓으면 원격이 끊김으로 본다
                std::future::pending::<()>().await;
            };
            let down = async {
                let mut code = None;
                while let Ok(Some((kind, data))) = read_frame(&mut sr).await {
                    // 사용자가 stdout·stderr 를 놓았으면 쓰기가 실패할 뿐 나머지는 계속 받는다
                    match kind {
                        F_STDOUT => drop(out_pump.write_all(&data).await),
                        F_STDERR => drop(err_pump.write_all(&data).await),
                        F_EXIT => {
                            if data.len() == 4 {
                                code = Some(i32::from_be_bytes([data[0], data[1], data[2], data[3]]));
                            }
                            break;
                        }
                        _ => {}
                    }
                }
                let _ = out_pump.shutdown().await;
                let _ = err_pump.shutdown().await;
                let _ = status_tx.send(code);
            };
            tokio::select! {
                _ = up => {}
                _ = down => {}
            }
        });
        RemoteChild { stdin: Some(stdin_user), stdout: Some(stdout_user), stderr: Some(stderr_user), status: Some(status), _pump: AbortOnDrop(pump) }
    }

    /// 끝날 때까지 기다린다 — 종료 코드. None 은 시그널로 끝났거나 통로가 끊긴 경우 (ssh 가 끊긴 종전의 실패에 해당)
    pub async fn wait(&mut self) -> Option<i32> {
        drop(self.stdin.take());
        match self.status.take() {
            Some(rx) => rx.await.ok().flatten(),
            None => None,
        }
    }

    /// stdout·stderr 를 모으며 끝까지 기다린다
    pub async fn wait_with_output(mut self) -> (Option<i32>, Vec<u8>, Vec<u8>) {
        drop(self.stdin.take());
        let mut so = self.stdout.take();
        let mut se = self.stderr.take();
        let (mut out, mut err) = (Vec::new(), Vec::new());
        tokio::join!(
            async {
                if let Some(s) = so.as_mut() {
                    let _ = s.read_to_end(&mut out).await;
                }
            },
            async {
                if let Some(s) = se.as_mut() {
                    let _ = s.read_to_end(&mut err).await;
                }
            },
        );
        (self.wait().await, out, err)
    }
}

// ---------------------------------------------------------------- 헬퍼 쪽

/// 헬퍼 본체 — 통로가 끝날 때까지 돈다. connect 가 "데몬 스트림을 어디에 잇는가" 의 유일한 자리다. silent 동안 아무 바이트도 오지 않으면
/// 끝낸다 (relay 가 5초마다 ping 을 보내므로 침묵은 relay 가 사라졌다는 뜻이다. 망이 끊기면 ssh 가 EOF 를 주지 않는다)
pub async fn serve<R, W, F, Fut, S>(r: R, w: W, connect: F, silent: Duration)
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
    F: Fn() -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<S, String>> + Send,
    S: AsyncRead + AsyncWrite + Send + 'static,
{
    let last = Arc::new(AtomicU64::new(0));
    let start = Instant::now();
    let io = tokio::io::join(Watched { inner: r, start, last: last.clone() }, w);
    let conn = yamux::Connection::new(io.compat(), config(), yamux::Mode::Server);
    let (_open_tx, open_rx) = mpsc::unbounded_channel();
    let (inbound_tx, mut inbound) = mpsc::unbounded_channel();
    let connect = Arc::new(connect);
    let accept = async move {
        while let Some(s) = inbound.recv().await {
            let connect = connect.clone();
            tokio::spawn(async move {
                let _ = serve_stream(s, connect.as_ref()).await;
            });
        }
    };
    tokio::select! {
        _ = drive(conn, open_rx, inbound_tx) => {}
        _ = accept => {}
        _ = watch_silence(start, last, Timing { ping: silent, unstable: silent, dead: silent }, watch::channel(false).0) => {}
    }
}

async fn serve_stream<F, Fut, S>(mut s: Stream, connect: &F) -> Result<(), String>
where
    F: Fn() -> Fut,
    Fut: Future<Output = Result<S, String>>,
    S: AsyncRead + AsyncWrite + Send + 'static,
{
    let head: Value = serde_json::from_str(&read_line(&mut s).await?).map_err(|e| e.to_string())?;
    match head["t"].as_str() {
        Some("ping") => {
            let mut b = [0u8; 1];
            while s.read_exact(&mut b).await.is_ok() {
                s.write_all(&b).await.map_err(|e| e.to_string())?;
                s.flush().await.map_err(|e| e.to_string())?;
            }
            Ok(())
        }
        Some("daemon") => match connect().await {
            Ok(d) => {
                write_line(&mut s, &json!({"ok": true})).await?;
                pipe(s, d).await;
                Ok(())
            }
            Err(e) => write_line(&mut s, &json!({"error": e})).await,
        },
        Some("tcp") => {
            let (host, port) = (head["host"].as_str().unwrap_or(""), head["port"].as_u64().unwrap_or(0) as u16);
            match tokio::net::TcpStream::connect((host, port)).await {
                Ok(t) => {
                    write_line(&mut s, &json!({"ok": true})).await?;
                    pipe(s, t).await;
                    Ok(())
                }
                Err(e) => write_line(&mut s, &json!({"error": format!("{host}:{port} 접속 실패: {e}")})).await,
            }
        }
        Some("exec") => serve_exec(s, head["cmd"].as_str().unwrap_or("")).await,
        _ => write_line(&mut s, &json!({"error": "모르는 스트림 종류"})).await,
    }
}

/// 양방향 중계 — 한쪽이 끝나면 그 방향을 닫고, 반대쪽이 끝나거나 오류면 끝낸다
async fn pipe(a: Stream, b: impl AsyncRead + AsyncWrite + Send + 'static) {
    let mut a = a;
    let mut b = Box::pin(b);
    let _ = tokio::io::copy_bidirectional(&mut a, &mut b).await;
}

async fn pump_output(kind: u8, mut r: impl AsyncRead + Unpin, tx: mpsc::Sender<(u8, Vec<u8>)>) {
    let mut buf = vec![0u8; FRAME_MAX];
    while let Ok(n) = r.read(&mut buf).await {
        if n == 0 || tx.send((kind, buf[..n].to_vec())).await.is_err() {
            break;
        }
    }
}

async fn serve_exec(mut s: Stream, cmd: &str) -> Result<(), String> {
    use std::process::Stdio;
    let spawned = tokio::process::Command::new("sh")
        .arg("-c")
        .arg(cmd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn();
    let mut child = match spawned {
        Ok(c) => c,
        Err(e) => return write_line(&mut s, &json!({"error": format!("명령 실행 실패: {e}")})).await,
    };
    write_line(&mut s, &json!({"ok": true})).await?;
    let (mut sr, mut sw) = tokio::io::split(s);
    let mut stdin = child.stdin.take();
    let (frames_tx, mut frames) = mpsc::channel::<(u8, Vec<u8>)>(8);
    let out = tokio::spawn(pump_output(F_STDOUT, child.stdout.take().unwrap(), frames_tx.clone()));
    let err = tokio::spawn(pump_output(F_STDERR, child.stderr.take().unwrap(), frames_tx));
    // 받는 쪽: stdin 프레임을 명령에 넣는다. 스트림이 끝나면(EOF 없이 끊김) relay 쪽이 사라진 것이라 명령을 끝낸다
    let cancelled = async {
        loop {
            match read_frame(&mut sr).await {
                Ok(Some((F_STDIN, data))) => {
                    if let Some(w) = stdin.as_mut() {
                        if w.write_all(&data).await.is_err() {
                            stdin = None;
                        }
                    }
                }
                Ok(Some((F_STDIN_EOF, _))) => stdin = None,
                Ok(Some(_)) => {}
                Ok(None) | Err(_) => return,
            }
        }
    };
    // 보내는 쪽: 출력을 다 보내고 나서 종료 코드
    let finish = async {
        while let Some((kind, data)) = frames.recv().await {
            if write_frame(&mut sw, kind, &data).await.is_err() {
                return;
            }
        }
        let _ = (out.await, err.await);
        let code = child.wait().await.ok().and_then(|st| st.code()).unwrap_or(-1);
        let _ = write_frame(&mut sw, F_EXIT, &code.to_be_bytes()).await;
        let _ = sw.shutdown().await;
    };
    tokio::select! {
        _ = cancelled => {}
        _ = finish => {}
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    type Pair = (tokio::io::ReadHalf<DuplexStream>, tokio::io::WriteHalf<DuplexStream>);

    /// 메모리 파이프 위의 relay·헬퍼 한 쌍. 헬퍼의 데몬 스트림은 echo 서버에 잇는다
    fn pair(timing: Timing) -> Client {
        let (a, b) = tokio::io::duplex(1 << 20);
        let (ar, aw): Pair = tokio::io::split(a);
        let (br, bw): Pair = tokio::io::split(b);
        tokio::spawn(serve(br, bw, echo_daemon, Duration::from_secs(600)));
        Client::new(ar, aw, timing)
    }

    async fn echo_daemon() -> Result<DuplexStream, String> {
        let (a, mut b) = tokio::io::duplex(1 << 16);
        tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            while let Ok(n) = b.read(&mut buf).await {
                if n == 0 || b.write_all(&buf[..n]).await.is_err() {
                    break;
                }
            }
        });
        Ok(a)
    }

    #[tokio::test]
    async fn daemon_streams_are_separate() {
        let c = pair(Timing::default());
        let (mut a, mut b) = (c.daemon().await.unwrap(), c.daemon().await.unwrap());
        a.write_all(b"aaa").await.unwrap();
        a.flush().await.unwrap();
        b.write_all(b"bb").await.unwrap();
        b.flush().await.unwrap();
        let (mut x, mut y) = ([0u8; 3], [0u8; 2]);
        a.read_exact(&mut x).await.unwrap();
        b.read_exact(&mut y).await.unwrap();
        assert_eq!((&x, &y), (b"aaa", b"bb"));
    }

    #[tokio::test]
    async fn daemon_connect_failure_reaches_client() {
        let (a, b) = tokio::io::duplex(1 << 20);
        let (ar, aw) = tokio::io::split(a);
        let (br, bw) = tokio::io::split(b);
        tokio::spawn(serve(br, bw, || async { Err::<DuplexStream, _>("데몬 기동 실패".to_string()) }, Duration::from_secs(600)));
        let c = Client::new(ar, aw, Timing::default());
        assert_eq!(c.daemon().await.err().as_deref(), Some("데몬 기동 실패"));
    }

    #[tokio::test]
    async fn one_unread_stream_does_not_block_others() {
        let c = pair(Timing::default());
        // 읽지 않는 스트림에 echo 가 막힐 때까지 쓴다 — 창이 차면 쓰기가 멈춘다
        let mut stuck = c.daemon().await.unwrap();
        let big = vec![7u8; 8 << 20];
        let filled = tokio::time::timeout(Duration::from_secs(2), stuck.write_all(&big)).await;
        assert!(filled.is_err(), "읽지 않는 스트림의 쓰기는 창에서 멈춰야 한다");
        // 다른 스트림은 그대로 오간다
        let mut other = c.daemon().await.unwrap();
        for _ in 0..50 {
            other.write_all(b"x").await.unwrap();
            other.flush().await.unwrap();
            let mut b = [0u8; 1];
            tokio::time::timeout(Duration::from_secs(2), other.read_exact(&mut b)).await.expect("다른 스트림이 막혔다").unwrap();
        }
    }

    #[tokio::test]
    async fn exec_runs_with_stdin_stderr_and_code() {
        let c = pair(Timing::default());
        let mut ch = c.exec("cat; echo oops >&2; exit 3").await.unwrap();
        let mut si = ch.stdin.take().unwrap();
        si.write_all(b"hello").await.unwrap();
        drop(si);
        let (code, out, err) = ch.wait_with_output().await;
        assert_eq!((code, out.as_slice(), err.as_slice()), (Some(3), &b"hello"[..], &b"oops\n"[..]));
    }

    #[tokio::test]
    async fn exec_large_output_arrives_whole() {
        let c = pair(Timing::default());
        let ch = c.exec("head -c 3000000 /dev/zero").await.unwrap();
        let (code, out, _) = ch.wait_with_output().await;
        assert_eq!((code, out.len()), (Some(0), 3_000_000));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn dropping_exec_kills_remote_command() {
        let c = pair(Timing::default());
        let dir = std::env::temp_dir().join(format!("sl-tunnel-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mark = dir.join("mark");
        let ch = c.exec(&format!("echo $$ > '{}'; exec sleep 60", mark.display())).await.unwrap();
        let pid = loop {
            match std::fs::read_to_string(&mark).ok().and_then(|s| s.trim().parse::<u32>().ok()) {
                Some(p) => break p,
                None => tokio::time::sleep(Duration::from_millis(20)).await,
            }
        };
        drop(ch);
        let proc = format!("/proc/{pid}");
        for _ in 0..200 {
            if !std::path::Path::new(&proc).exists() {
                let _ = std::fs::remove_dir_all(&dir);
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("원격 명령이 죽지 않았다");
    }

    #[tokio::test]
    async fn tcp_connects_and_reports_failure() {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut s, _) = l.accept().await.unwrap();
            s.write_all(b"hi").await.unwrap();
        });
        let c = pair(Timing::default());
        let mut s = c.tcp("127.0.0.1", port).await.unwrap();
        let mut b = [0u8; 2];
        s.read_exact(&mut b).await.unwrap();
        assert_eq!(&b, b"hi");
        assert!(c.tcp("127.0.0.1", 1).await.is_err());
    }

    /// 상대가 조용히 사라지면(EOF 없음) 통로가 닫히고 스트림이 끝난다
    #[tokio::test]
    async fn silence_closes_client_and_streams() {
        let (a, b) = tokio::io::duplex(1 << 16);
        let (br, bw) = tokio::io::split(b);
        let helper = tokio::spawn(serve(br, bw, echo_daemon, Duration::from_secs(600)));
        // 시험용 중계 없이 헬퍼 태스크만 멈춰 침묵을 만든다 — 파이프 b 쪽은 살아 있어 EOF 가 가지 않는다
        let (ar, aw) = tokio::io::split(a);
        let c = Client::new(ar, aw, Timing { ping: Duration::from_millis(50), unstable: Duration::from_millis(200), dead: Duration::from_millis(400) });
        let mut s = c.daemon().await.unwrap();
        tokio::time::sleep(Duration::from_millis(600)).await;
        assert!(!c.is_closed(), "ping 이 오가는 동안은 살아 있다");
        helper.abort();
        tokio::time::timeout(Duration::from_secs(3), c.closed()).await.expect("침묵을 알아채지 못했다");
        let mut b = [0u8; 1];
        let r = tokio::time::timeout(Duration::from_secs(1), s.read(&mut b)).await.expect("스트림이 끝나지 않았다");
        assert!(!matches!(r, Ok(n) if n > 0));
    }

    #[tokio::test]
    async fn silence_reports_unstable_before_closing() {
        // 헬퍼 → relay 방향 중간에서 바이트를 버린다 — 파이프는 살아 있어 EOF 가 가지 않는 망 끊김
        let (a, b) = tokio::io::duplex(1 << 16);
        let (br, bw) = tokio::io::split(b);
        tokio::spawn(serve(br, bw, echo_daemon, Duration::from_secs(600)));
        let (mut ar, aw) = tokio::io::split(a);
        let (mut down_w, down_r) = tokio::io::duplex(1 << 16);
        let muted = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let m = muted.clone();
        tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            while let Ok(n) = ar.read(&mut buf).await {
                if n == 0 {
                    return std::future::pending::<()>().await;
                }
                if !m.load(Ordering::Relaxed) {
                    let _ = down_w.write_all(&buf[..n]).await;
                }
            }
        });
        let c = Client::new(down_r, aw, Timing { ping: Duration::from_millis(50), unstable: Duration::from_millis(300), dead: Duration::from_secs(30) });
        let mut un = c.unstable();
        tokio::time::sleep(Duration::from_millis(600)).await;
        assert!(!*un.borrow(), "ping 이 오가는 동안은 안정이다");
        muted.store(true, Ordering::Relaxed);
        tokio::time::timeout(Duration::from_secs(3), un.wait_for(|v| *v)).await.expect("침묵을 알리지 않았다").unwrap();
        assert!(!c.is_closed(), "불안정은 끊김 판정이 아니다");
        c.abandon();
        tokio::time::timeout(Duration::from_secs(1), c.closed()).await.expect("abandon 이 통로를 끝내지 않았다");
    }
}
