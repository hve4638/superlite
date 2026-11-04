//! ssh 의 질문(비밀번호·호스트 키 확인·2FA 코드)을 창으로 넘기는 통로 (ticket ssh-password-prompt, 사용자 결정 2026-11-02:
//! 입력 대화상자 + relay 메모리 기억). ssh 에 SSH_ASKPASS=이 실행 파일 + SSH_ASKPASS_REQUIRE=force 를 주면 ssh 는 물을 때마다
//! `<exe> <질문>` 을 띄우고 그 stdout 한 줄을 답으로 쓴다. 띄워진 쪽(askpass_main)은 ASKPASS_ENV 의 주소로 이 relay 에
//! 질문을 보내고, relay 는 접속을 시작한 창(connect_remote 의 WebSocket)에 묻거나 기억한 값으로 답한다.
//!
//! 비밀번호는 relay 메모리에 (호스트, 질문 문구) 단위로 둔다. 앱에서는 OS 자격 증명 저장소에도 두어 재시작 뒤에 다시 읽는다
//! (sshpass 모듈, ticket ssh-password-store). 웹 서빙은 메모리뿐이라 relay 를 끄면 사라진다. Windows OpenSSH 는 ControlMaster 가
//! 없어 접속 한 번에 ssh 를 여러 번 띄우고 포트 포워드·플러그인 조회도 매번 새로 인증하는데, 그 질문에 기억한 값으로 답해
//! 대화상자는 처음 한 번만 뜬다. 같은 ssh 프로세스(nonce)가 같은 질문을 다시 하면 앞의 답이 틀린 것이라 기억을 지우고 다시
//! 묻는다. 묻는 창이 없는 ssh(예비 파이프 보충·포워드·플러그인 조회)는 기억한 값으로만 답하고, 기억한 값이 없는 호스트는
//! 종전처럼 BatchMode=yes 로 띄운다 — 키 인증 접속은 동작이 그대로다.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot};

/// ssh → 띄워진 askpass 로 건너가는 환경변수 하나 — {addr, key, host, conv, nonce} JSON. 이 변수가 있으면 실행 파일은
/// askpass 모드다 (app·bin main 이 맨 앞에서 본다). SSH_ASKPASS 에는 인자를 붙일 수 없어 플래그 대신 환경변수로 가른다
pub const ASKPASS_ENV: &str = "SUPERLITE_ASKPASS";

/// 창에 넘기는 질문 하나 — 답(None = 취소)은 reply 로
pub struct Ask {
    pub prompt: String,
    /// 입력을 가린다 — 호스트 키 확인(yes/no)만 보이게 받는다
    pub secret: bool,
    /// 같은 ssh 가 같은 질문을 다시 했다 — 앞의 답(기억한 값 또는 입력)이 틀렸다
    pub retry: bool,
    pub reply: oneshot::Sender<Option<String>>,
}

/// 묻는 창이 있는 접속 하나 (connect_remote 부터 첫 프레임까지 — lib AskChannel)
struct Conv {
    host: String,
    tx: mpsc::UnboundedSender<Ask>,
    /// 이미 답한 (ssh nonce, 질문) — 다시 오면 retry
    seen: HashSet<(String, String)>,
}

struct State {
    addr: String,
    /// 같은 머신의 다른 프로세스가 질문을 가로채거나 기억한 비밀번호를 꺼내지 못하게 — relay 기동마다 새 값
    key: String,
    cache: Mutex<HashMap<(String, String), String>>,
    convs: Mutex<HashMap<u64, Conv>>,
}

static STATE: OnceLock<Option<State>> = OnceLock::new();
static NEXT: AtomicU64 = AtomicU64::new(1);

tokio::task_local! {
    /// 지금 태스크가 묻는 창이 있는 접속의 것인가 — connect_remote 가 접속 태스크를 scope 로 감싼다. probe·헬퍼 배치·
    /// pipe_conn 이 모두 ssh_base 를 거치므로 함수마다 인자로 나르지 않는다
    static CONV: u64;
}

fn rand_hex() -> String {
    let mut b = [0u8; 16];
    let _ = getrandom::fill(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// 질문을 받는 127.0.0.1 리스너 — 처음 쓸 때 연다. 런타임 밖이거나 bind 실패면 None (ssh 는 종전처럼 BatchMode)
fn state() -> Option<&'static State> {
    STATE
        .get_or_init(|| {
            let handle = tokio::runtime::Handle::try_current().ok()?;
            let std_l = std::net::TcpListener::bind("127.0.0.1:0").ok()?;
            std_l.set_nonblocking(true).ok()?;
            let addr = std_l.local_addr().ok()?.to_string();
            let l = {
                let _g = handle.enter();
                tokio::net::TcpListener::from_std(std_l).ok()?
            };
            handle.spawn(async move {
                while let Ok((s, _)) = l.accept().await {
                    tokio::spawn(serve_one(s));
                }
            });
            Some(State { addr, key: rand_hex(), cache: Mutex::default(), convs: Mutex::default() })
        })
        .as_ref()
}

/// 기억할 질문인가 — 비밀번호·키 암호만. 2FA 코드처럼 매번 바뀌는 값은 기억하지 않는다
fn rememberable(prompt: &str) -> bool {
    let p = prompt.to_ascii_lowercase();
    p.contains("password") || p.contains("passphrase")
}

/// 가릴 질문인가 — 호스트 키 확인만 보이게. 그 밖은 모르는 질문도 가린다 (PAM 이 지역화한 비밀번호 문구 등)
fn secret(prompt: &str) -> bool {
    !prompt.contains("(yes/no")
}

/// ssh 명령에 질문 통로를 붙인다 — ssh_base 가 부른다. 묻는 창이 있는 접속이거나 그 호스트의 비밀번호를 기억하고 있으면
/// askpass, 아니면 BatchMode=yes (종전 동작). 창 없는 ssh 는 NumberOfPasswordPrompts=1 — 기억한 값이 틀렸을 때 서버에
/// 실패를 거듭 쌓지 않게
pub(crate) fn configure(c: &mut tokio::process::Command, host: &str) {
    let conv = CONV.try_with(|v| *v).ok();
    let st = state().filter(|st| conv.is_some() || st.cache.lock().unwrap().keys().any(|(h, _)| h == host) || crate::sshpass::has_host(host));
    let (Some(st), Ok(exe)) = (st, std::env::current_exe()) else {
        c.arg("-o").arg("BatchMode=yes");
        return;
    };
    if conv.is_none() {
        c.arg("-o").arg("NumberOfPasswordPrompts=1");
    }
    let env = json!({"addr": st.addr, "key": st.key, "host": host, "conv": conv.unwrap_or(0), "nonce": rand_hex()});
    c.env("SSH_ASKPASS", exe).env("SSH_ASKPASS_REQUIRE", "force").env(ASKPASS_ENV, env.to_string());
}

/// 묻는 창이 있는 접속 — drop 이 등록을 푼다
pub struct ConvGuard(u64);

impl ConvGuard {
    pub fn open(host: &str, tx: mpsc::UnboundedSender<Ask>) -> ConvGuard {
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        if let Some(st) = state() {
            st.convs.lock().unwrap().insert(id, Conv { host: host.to_string(), tx, seen: HashSet::new() });
        }
        ConvGuard(id)
    }

    /// 접속 태스크를 이 접속의 scope 로 — 그 안에서 띄우는 ssh 는 창에 묻는다
    pub fn scope<F: std::future::Future>(&self, f: F) -> impl std::future::Future<Output = F::Output> {
        CONV.scope(self.0, f)
    }
}

impl Drop for ConvGuard {
    fn drop(&mut self) {
        if let Some(st) = STATE.get().and_then(Option::as_ref) {
            st.convs.lock().unwrap().remove(&self.0);
        }
    }
}

/// 프론트의 답 `{"method":"sshAskReply","params":{"id":N,"answer":"…"}}` — answer 가 없으면 취소. 아니면 None (데몬 요청)
pub fn parse_reply(line: &str) -> Option<(u64, Option<String>)> {
    if !line.contains("sshAskReply") {
        return None;
    }
    let v: Value = serde_json::from_str(line).ok()?;
    if v["method"] != "sshAskReply" {
        return None;
    }
    Some((v["params"]["id"].as_u64()?, v["params"]["answer"].as_str().map(str::to_string)))
}

/// 질문 하나에 답한다 — None 이면 askpass 가 실패로 끝나 ssh 는 그 인증을 포기한다
async fn answer(st: &State, host: String, conv: u64, nonce: String, prompt: String) -> Option<String> {
    let (tx, retry) = {
        let mut convs = st.convs.lock().unwrap();
        match convs.get_mut(&conv).filter(|c| c.host == host) {
            Some(c) => (Some(c.tx.clone()), !c.seen.insert((nonce, prompt.clone()))),
            None => (None, false),
        }
    };
    let remember = rememberable(&prompt);
    eprintln!("backend: askpass {host} conv={conv} retry={retry} 질문: {}", prompt.trim());
    let key = (host, prompt.clone());
    if remember {
        if retry {
            st.cache.lock().unwrap().remove(&key);
            crate::sshpass::forget(&key.0, &key.1).await;
        } else {
            let hit = st.cache.lock().unwrap().get(&key).cloned();
            if hit.is_some() {
                eprintln!("backend: askpass {} — 메모리 기억으로 답함", key.0);
                return hit;
            }
            if let Some(v) = crate::sshpass::load(&key.0, &key.1).await {
                eprintln!("backend: askpass {} — 저장한 값으로 답함", key.0);
                st.cache.lock().unwrap().insert(key, v.clone());
                return Some(v);
            }
        }
    }
    if tx.is_none() {
        eprintln!("backend: askpass {} — 답할 값도 묻는 창도 없음", key.0);
    }
    let (rtx, rrx) = oneshot::channel();
    tx?.send(Ask { secret: secret(&prompt), prompt, retry, reply: rtx }).ok()?;
    let a = rrx.await.ok().flatten()?;
    if remember {
        crate::sshpass::save(&key.0, &key.1, &a).await;
        st.cache.lock().unwrap().insert(key, a.clone());
    }
    Some(a)
}

/// 메모리 기억에서 지운다 — 저장한 비밀번호를 지웠을 때 (sshpass)
pub(crate) fn forget_cached(host: &str, prompt: &str) {
    if let Some(st) = STATE.get().and_then(Option::as_ref) {
        st.cache.lock().unwrap().remove(&(host.to_string(), prompt.to_string()));
    }
}

/// askpass 연결 하나 — 요청 한 줄 {key, host, conv, nonce, prompt} → 답 한 줄 {answer} 또는 답 없이 닫기
async fn serve_one(s: tokio::net::TcpStream) {
    let Some(st) = STATE.get().and_then(Option::as_ref) else { return };
    let (r, mut w) = s.into_split();
    let mut line = String::new();
    if tokio::io::BufReader::new(r.take(64 * 1024)).read_line(&mut line).await.is_err() {
        return;
    }
    let Ok(v) = serde_json::from_str::<Value>(&line) else { return };
    if v["key"].as_str() != Some(st.key.as_str()) {
        return;
    }
    let (Some(host), Some(nonce), Some(prompt)) = (v["host"].as_str(), v["nonce"].as_str(), v["prompt"].as_str()) else { return };
    let conv = v["conv"].as_u64().unwrap_or(0);
    if let Some(a) = answer(st, host.to_string(), conv, nonce.to_string(), prompt.to_string()).await {
        let _ = w.write_all(format!("{}\n", json!({"answer": a})).as_bytes()).await;
    }
}

/// askpass 모드 본체 — ssh 가 `<exe> <질문>` 으로 띄운다. 질문을 relay 로 보내고 답을 stdout 한 줄로. 실패는 1
pub fn askpass_main() -> i32 {
    let prompt = std::env::args().nth(1).unwrap_or_default();
    let Some(mut req) = std::env::var(ASKPASS_ENV).ok().and_then(|e| serde_json::from_str::<Value>(&e).ok()) else { return 1 };
    let Some(addr) = req["addr"].as_str().map(str::to_string) else { return 1 };
    req["prompt"] = json!(prompt);
    let Ok(mut s) = std::net::TcpStream::connect(addr) else { return 1 };
    if writeln!(s, "{req}").is_err() {
        return 1;
    }
    let mut line = String::new();
    if std::io::BufReader::new(s).read_line(&mut line).is_err() {
        return 1;
    }
    match serde_json::from_str::<Value>(&line).ok().and_then(|v| v["answer"].as_str().map(str::to_string)) {
        Some(a) => {
            println!("{a}");
            #[cfg(windows)]
            wait_until_read();
            0
        }
        None => 1,
    }
}

/// Win32-OpenSSH 에서 답이 사라지는 경합을 막는다 — 답을 쓰고 곧바로 끝나면 ssh 의 첫 read 가 파이프 완료보다 자식 종료(SIGCHLD)를
/// 먼저 보고 EINTR 로 돌아오고, 다시 부른 read 는 진행 중이던 읽기가 끝나도 EAGAIN 을 낸다 (win32compat fileio_read). readpass.c
/// 는 EINTR 만 다시 읽으므로 읽은 것 없이 빠져나와 빈 비밀번호를 서버로 보낸다. 기억한 값처럼 답이 빠를 때 간헐적으로 난다
/// (앱 로그: 같은 값이 30~50ms 만에 거부). FlushFileBuffers 는 파이프의 상대가 다 읽을 때까지 기다리고, 그 완료가 ssh 스레드에
/// 전달될 틈을 조금 더 준다
#[cfg(windows)]
fn wait_until_read() {
    use std::os::windows::io::{AsRawHandle, FromRawHandle};
    let h = std::io::stdout().as_raw_handle();
    if !h.is_null() {
        // 표준 출력 핸들은 빌린 것이라 닫지 않는다
        let f = std::mem::ManuallyDrop::new(unsafe { std::fs::File::from_raw_handle(h) });
        let _ = f.sync_all();
    }
    std::thread::sleep(std::time::Duration::from_millis(100));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompt_kinds() {
        assert!(rememberable("u@h's password: "));
        assert!(rememberable("Enter passphrase for key '/k': "));
        assert!(!rememberable("Verification code: "));
        assert!(secret("u@h's password: "));
        assert!(secret("Verification code: "));
        assert!(!secret("Are you sure you want to continue connecting (yes/no/[fingerprint])? "));
    }

    #[test]
    fn reply_parse() {
        assert_eq!(parse_reply(r#"{"method":"sshAskReply","params":{"id":3,"answer":"pw"}}"#), Some((3, Some("pw".into()))));
        assert_eq!(parse_reply(r#"{"method":"sshAskReply","params":{"id":3}}"#), Some((3, None)));
        assert_eq!(parse_reply(r#"{"id":1,"method":"readDir","params":{"path":"sshAskReply"}}"#), None);
    }

    /// 기억·재질문 규칙 — 접속(conv) 안의 첫 질문은 창에, 다른 ssh(nonce)의 같은 질문은 기억으로, 같은 ssh 의 재질문은
    /// 기억을 지우고 창에 (retry). 창 없는 ssh 는 기억으로만
    #[tokio::test]
    async fn remember_and_retry() {
        let st = state().unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let g = ConvGuard::open("h1", tx);
        let p = "u@h1's password: ".to_string();
        let ask = |nonce: &str| answer(st, "h1".into(), g.0, nonce.into(), p.clone());
        // 창이 답한다
        let (a, asked) = tokio::join!(ask("n1"), async {
            let q = rx.recv().await.unwrap();
            assert!(q.secret && !q.retry);
            q.reply.send(Some("wrong".into())).unwrap();
        });
        let _ = asked;
        assert_eq!(a.as_deref(), Some("wrong"));
        // 같은 ssh 가 다시 물음 → retry, 기억 지움
        let (a, _) = tokio::join!(ask("n1"), async {
            let q = rx.recv().await.unwrap();
            assert!(q.retry);
            q.reply.send(Some("right".into())).unwrap();
        });
        assert_eq!(a.as_deref(), Some("right"));
        // 다른 ssh → 창 없이 기억한 값
        assert_eq!(ask("n2").await.as_deref(), Some("right"));
        // 창 없는 ssh(conv 0)도 기억으로
        assert_eq!(answer(st, "h1".into(), 0, "n3".into(), p.clone()).await.as_deref(), Some("right"));
        // 기억 없는 호스트의 창 없는 ssh 는 실패
        assert_eq!(answer(st, "h2".into(), 0, "n4".into(), p.clone()).await, None);
        // 2FA 코드는 기억하지 않는다
        let code = "Verification code: ".to_string();
        let (a, _) = tokio::join!(answer(st, "h1".into(), g.0, "n5".into(), code.clone()), async {
            rx.recv().await.unwrap().reply.send(Some("123".into())).unwrap();
        });
        assert_eq!(a.as_deref(), Some("123"));
        assert_eq!(answer(st, "h1".into(), 0, "n6".into(), code).await, None);
        // 취소
        let (a, _) = tokio::join!(answer(st, "h1".into(), g.0, "n7".into(), "other's password: ".into()), async {
            rx.recv().await.unwrap().reply.send(None).unwrap();
        });
        assert_eq!(a, None);
    }

    /// 재시작 흉내(메모리 기억만 비움) — 저장한 값으로 묻지 않고 답하고, 틀렸다고 나오면 저장도 지우고 다시 묻는다
    #[tokio::test]
    async fn saved_survives_restart() {
        crate::sshpass::enable();
        let st = state().unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let g = ConvGuard::open("h3", tx);
        let p = "u@h3's password: ".to_string();
        let ask = |nonce: &str| answer(st, "h3".into(), g.0, nonce.into(), p.clone());
        let (a, _) = tokio::join!(ask("r1"), async {
            rx.recv().await.unwrap().reply.send(Some("old".into())).unwrap();
        });
        assert_eq!(a.as_deref(), Some("old"));
        forget_cached("h3", &p);
        // 창 없는 ssh 도 저장한 값으로
        assert_eq!(answer(st, "h3".into(), 0, "r2".into(), p.clone()).await.as_deref(), Some("old"));
        forget_cached("h3", &p);
        assert_eq!(ask("r3").await.as_deref(), Some("old"));
        // 같은 ssh 가 다시 물음 → 저장도 지운다
        let (a, _) = tokio::join!(ask("r3"), async {
            let q = rx.recv().await.unwrap();
            assert!(q.retry);
            assert!(!crate::sshpass::has_host("h3"));
            q.reply.send(Some("new".into())).unwrap();
        });
        assert_eq!(a.as_deref(), Some("new"));
        forget_cached("h3", &p);
        assert_eq!(answer(st, "h3".into(), 0, "r4".into(), p.clone()).await.as_deref(), Some("new"));
    }

    /// 앱에서 지우면 메모리 기억도 사라진다 — 창 있는 접속은 다시 묻고, 창 없는 ssh 는 답하지 못한다
    #[tokio::test]
    async fn deleted_asks_again() {
        crate::sshpass::enable();
        let st = state().unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let g = ConvGuard::open("h4", tx);
        let p = "u@h4's password: ".to_string();
        let ask = |nonce: &str| answer(st, "h4".into(), g.0, nonce.into(), p.clone());
        let (a, _) = tokio::join!(ask("d1"), async {
            rx.recv().await.unwrap().reply.send(Some("pw".into())).unwrap();
        });
        assert_eq!(a.as_deref(), Some("pw"));
        assert_eq!(ask("d2").await.as_deref(), Some("pw"));
        crate::sshpass::delete("h4", &p).await;
        assert_eq!(answer(st, "h4".into(), 0, "d3".into(), p.clone()).await, None);
        let (a, _) = tokio::join!(ask("d4"), async {
            let q = rx.recv().await.unwrap();
            assert!(!q.retry);
            q.reply.send(Some("pw2".into())).unwrap();
        });
        assert_eq!(a.as_deref(), Some("pw2"));
    }
}
