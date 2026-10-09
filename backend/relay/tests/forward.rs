//! /forward·/forward/close 와 포워드 레지스트리 검증 (ticket remote-port-forward).
//! 진짜 ssh 대신 PATH 앞에 둔 가짜 `ssh`(python) 가 `-N -L 127.0.0.1:P:H:Q` 를 TCP 중계로 흉내 낸다 —
//! 레지스트리(참조 수·공유·close·/ws 수명 회수)와 준비 판정(로컬 포트 접속)을 본다. 진짜 ssh 경로는
//! 원격 호스트로 손검증. 가짜 ssh 는 자기 pid 와 인자를 `fwd-<로컬 포트>` 파일에 남긴다 — 포워드 ssh 를 죽이는
//! 테스트(ticket url-tab-forward-unreliable)가 쓴다.

use std::sync::Arc;
use std::sync::Mutex;

use tokio::io::{AsyncReadExt, AsyncWriteExt};

const FAKE_SSH: &str = r#"#!/usr/bin/env python3
import os, socket, sys, threading
args = sys.argv[1:]
host = args[-1]
fwd = None
i = 0
while i < len(args):
    if args[i] == '-L':
        fwd = args[i + 1]
        i += 2
    else:
        i += 1
if host == 'bad':
    sys.stderr.write('fake ssh: cannot connect to bad\n')
    sys.exit(255)
lh, lp, th, tp = fwd.rsplit(':', 3)
with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'fwd-' + lp), 'w') as f:
    f.write('\n'.join([str(os.getpid())] + args))
srv = socket.socket()
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind((lh, int(lp)))
srv.listen(8)
def pipe(a, b):
    try:
        while True:
            d = a.recv(4096)
            if not d:
                break
            b.sendall(d)
    except OSError:
        pass
    try:
        b.shutdown(socket.SHUT_WR)
    except OSError:
        pass
while True:
    c, _ = srv.accept()
    try:
        t = socket.create_connection((th, int(tp)), timeout=2)
    except OSError:
        c.close()
        continue
    threading.Thread(target=pipe, args=(c, t), daemon=True).start()
    threading.Thread(target=pipe, args=(t, c), daemon=True).start()
"#;

fn fake_dir() -> std::path::PathBuf {
    std::env::temp_dir().join(format!("slt-fake-ssh-{}", std::process::id()))
}

fn install_fake_ssh() {
    static ONCE: Mutex<bool> = Mutex::new(false);
    let mut done = ONCE.lock().unwrap();
    if *done {
        return;
    }
    let dir = fake_dir();
    std::fs::create_dir_all(&dir).unwrap();
    let bin = dir.join("ssh");
    std::fs::write(&bin, FAKE_SSH).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let path = std::env::var("PATH").unwrap_or_default();
    std::env::set_var("PATH", format!("{}:{path}", dir.display()));
    // ControlPath 디렉터리·remote.json 을 실 환경과 분리
    std::env::set_var("SUPERLITE_SOCK", std::env::temp_dir().join("slt-none.sock"));
    *done = true;
}

async fn spawn_serve(roots: superlite_backend::SessionRoots) -> u16 {
    install_fake_ssh();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(superlite_backend::serve(listener, roots, Some("t0k".into()), None));
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    port
}

/// 접속하면 "hello" 를 쓰고 닫는 원격 대상 흉내
async fn spawn_target() -> u16 {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((mut s, _)) = l.accept().await else { break };
            tokio::spawn(async move {
                let _ = s.write_all(b"hello").await;
            });
        }
    });
    port
}

async fn post(port: u16, path: &str, bearer: bool) -> (u16, String) {
    let c = reqwest::Client::new();
    let mut r = c.post(format!("http://127.0.0.1:{port}{path}"));
    if bearer {
        r = r.header("authorization", "Bearer t0k");
    }
    let res = r.send().await.unwrap();
    (res.status().as_u16(), res.text().await.unwrap())
}

async fn read_hello(port: u16) -> bool {
    let Ok(mut s) = tokio::net::TcpStream::connect(("127.0.0.1", port)).await else { return false };
    let mut buf = Vec::new();
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), s.read_to_end(&mut buf)).await;
    buf == b"hello"
}

fn fwd_port(body: &str) -> u16 {
    let v: serde_json::Value = serde_json::from_str(body).unwrap();
    assert_eq!(v["url"].as_str().unwrap(), format!("http://127.0.0.1:{}/", v["port"]));
    v["port"].as_u64().unwrap() as u16
}

#[tokio::test]
async fn rejects_unauthed_bad_args_and_local_session() {
    let port = spawn_serve(superlite_backend::SessionRoots::Fixed(std::env::temp_dir())).await;
    assert_eq!(post(port, "/forward?session=s&host=localhost&port=80", false).await.0, 403);
    assert_eq!(post(port, "/forward", true).await.0, 400);
    assert_eq!(post(port, "/forward?session=s&host=localhost", true).await.0, 400);
    assert_eq!(post(port, "/forward?session=s&host=localhost&port=0", true).await.0, 400);
    // Fixed 에 folder 없음 = 로컬 세션 — 포워드 대상이 없다
    let (st, body) = post(port, "/forward?session=s&host=localhost&port=80", true).await;
    assert_eq!(st, 400, "{body}");
    assert!(body.contains("원격 세션이 아니다"));
    // 모르는 키의 close 는 무해
    assert_eq!(post(port, "/forward/close?session=s&host=localhost&port=80", true).await.0, 204);
}

#[tokio::test]
async fn registry_local_session_is_400_and_ssh_failure_is_502() {
    let list = Arc::new(Mutex::new(vec![
        ("l1".to_string(), Some(std::env::temp_dir())),
        ("bad".to_string(), Some(std::path::PathBuf::from("ssh://bad/home/x"))),
    ]));
    let port = spawn_serve(superlite_backend::SessionRoots::Registry(list)).await;
    assert_eq!(post(port, "/forward?session=l1&host=localhost&port=80", true).await.0, 400);
    assert_eq!(post(port, "/forward?session=zz&host=localhost&port=80", true).await.0, 400);
    let (st, body) = post(port, "/forward?session=bad&host=localhost&port=80", true).await;
    assert_eq!(st, 502, "{body}");
    assert!(body.contains("cannot connect to bad"), "stderr 마지막 줄이 사유: {body}");
}

#[tokio::test]
async fn shares_by_key_and_closes_on_last_ref() {
    let list = Arc::new(Mutex::new(vec![("r1".to_string(), Some(std::path::PathBuf::from("ssh://x/home/x")))]));
    let port = spawn_serve(superlite_backend::SessionRoots::Registry(list)).await;
    let target = spawn_target().await;
    let q = format!("session=r1&host=127.0.0.1&port={target}");
    let (st, body) = post(port, &format!("/forward?{q}"), true).await;
    assert_eq!(st, 200, "{body}");
    let p1 = fwd_port(&body);
    assert!(read_hello(p1).await, "포워드된 포트로 대상에 닿는다");
    // 같은 키 → 같은 포트 공유 (참조 2)
    let (_, body) = post(port, &format!("/forward?{q}"), true).await;
    assert_eq!(fwd_port(&body), p1);
    // 다른 대상 → 다른 포트
    let target2 = spawn_target().await;
    let (_, body2) = post(port, &format!("/forward?session=r1&host=127.0.0.1&port={target2}"), true).await;
    let p2 = fwd_port(&body2);
    assert_ne!(p2, p1);
    // 하나 반납 → 아직 산다
    assert_eq!(post(port, &format!("/forward/close?{q}"), true).await.0, 204);
    assert!(read_hello(p1).await);
    // 마지막 반납 → 프로세스 종료, 포트 닫힘
    assert_eq!(post(port, &format!("/forward/close?{q}"), true).await.0, 204);
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(!read_hello(p1).await, "마지막 참조 반납 뒤 포트가 닫힌다");
    assert!(read_hello(p2).await, "다른 키는 영향 없음");
    // 다시 열면 새 포트 (참조 0 이던 키)
    let (st, body) = post(port, &format!("/forward?{q}"), true).await;
    assert_eq!(st, 200, "{body}");
    assert!(read_hello(fwd_port(&body)).await);
}

#[tokio::test]
async fn ws_end_reaps_session_forwards() {
    // Fixed + ?folder=ssh://x/… 로 포워드를 열고, 같은 session 의 /ws 가 열렸다 끝나면(로컬 데몬 부재로 relay 즉시 반환)
    // 그 세션의 포워드가 전부 거둬진다. 다른 세션의 포워드는 남는다
    let port = spawn_serve(superlite_backend::SessionRoots::Fixed(std::env::temp_dir())).await;
    let target = spawn_target().await;
    let (st, body) = post(port, &format!("/forward?session=a&folder=ssh://x/home/x&host=127.0.0.1&port={target}"), true).await;
    assert_eq!(st, 200, "{body}");
    let pa = fwd_port(&body);
    let (_, body) = post(port, &format!("/forward?session=b&folder=ssh://x/home/x&host=127.0.0.1&port={target}"), true).await;
    let pb = fwd_port(&body);
    assert!(read_hello(pa).await && read_hello(pb).await);
    let req = format!(
        "GET /ws?session=a HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer t0k\r\nConnection: Upgrade\r\n\
         Upgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
    );
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(req.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    let _ = tokio::time::timeout(std::time::Duration::from_secs(5), s.read_to_end(&mut buf)).await; // 데몬 부재 → 서버가 닫는다
    assert!(String::from_utf8_lossy(&buf).starts_with("HTTP/1.1 101"));
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(!read_hello(pa).await, "세션 a 의 /ws 종료가 포워드를 거둔다");
    assert!(read_hello(pb).await, "세션 b 는 그대로");
}

/// 로컬 포트 p 를 맡은 가짜 ssh 의 (pid, 인자)
fn fake_fwd(p: u16) -> (String, Vec<String>) {
    let text = std::fs::read_to_string(fake_dir().join(format!("fwd-{p}"))).unwrap();
    let mut lines = text.lines().map(str::to_string);
    (lines.next().unwrap(), lines.collect())
}

#[tokio::test]
async fn dead_forward_ssh_is_respawned_on_next_open() {
    // ticket url-tab-forward-unreliable — 포워드 ssh 가 죽은 뒤 같은 대상을 다시 열면 죽은 포트가 아니라 새로 띄운
    // 살아 있는 포트가 온다. 참조 수는 이어져 죽기 전에 쥔 참조의 close 도 맞는다
    let list = Arc::new(Mutex::new(vec![("r2".to_string(), Some(std::path::PathBuf::from("ssh://x/home/x")))]));
    let port = spawn_serve(superlite_backend::SessionRoots::Registry(list)).await;
    let target = spawn_target().await;
    let q = format!("session=r2&host=127.0.0.1&port={target}");
    let (st, body) = post(port, &format!("/forward?{q}"), true).await;
    assert_eq!(st, 200, "{body}");
    let p1 = fwd_port(&body);
    let (_, body) = post(port, &format!("/forward?{q}"), true).await;
    assert_eq!(fwd_port(&body), p1, "살아 있으면 공유 (참조 2)");
    assert!(read_hello(p1).await);
    // 포워드 ssh 는 keepalive 를 갖고 ControlMaster 를 거치지 않는 자기 연결이다
    let (pid, args) = fake_fwd(p1);
    assert!(args.iter().any(|a| a == "ServerAliveInterval=15"), "{args:?}");
    assert!(args.iter().any(|a| a == "ServerAliveCountMax=3"), "{args:?}");
    assert!(args.iter().all(|a| !a.starts_with("ControlMaster=")), "{args:?}");
    #[cfg(unix)]
    assert!(args.iter().any(|a| a == "ControlPath=none"), "{args:?}");
    // 연결 reset 등으로 ssh 가 죽는다
    assert!(std::process::Command::new("kill").arg(&pid).status().unwrap().success());
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(!read_hello(p1).await, "죽은 ssh 의 포트는 닫혀 있다");
    // 다시 열면 새 ssh·새 포트 (참조 3)
    let (st, body) = post(port, &format!("/forward?{q}"), true).await;
    assert_eq!(st, 200, "{body}");
    let p2 = fwd_port(&body);
    assert_ne!(p2, p1, "죽은 포트를 돌려주지 않는다");
    assert!(read_hello(p2).await, "새 포트는 대상에 닿는다");
    // 되살린 항목은 다시 공유된다 (참조 4)
    let (_, body) = post(port, &format!("/forward?{q}"), true).await;
    assert_eq!(fwd_port(&body), p2);
    // 죽기 전 참조 둘 + 새 참조 하나 반납 → 아직 산다
    for _ in 0..3 {
        assert_eq!(post(port, &format!("/forward/close?{q}"), true).await.0, 204);
    }
    assert!(read_hello(p2).await, "참조가 남아 있으면 산다");
    // 마지막 반납 → 닫힘
    assert_eq!(post(port, &format!("/forward/close?{q}"), true).await.0, 204);
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(!read_hello(p2).await, "마지막 참조 반납 뒤 포트가 닫힌다");
}
