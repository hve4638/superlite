//! /forward·/forward/close 와 포워드 레지스트리 검증 (ticket remote-port-forward, remote-ssh-robust).
//! 진짜 ssh 대신 PATH 앞에 둔 가짜 `ssh`(sh) 가 원격 명령을 격리 HOME 에서 돌린다 — 통로 부트스트랩이 그대로 돌고, 헬퍼는 시험용 examples/tunnel_helper 다.
//! 레지스트리(참조 수·공유·close·/ws 수명 회수)와 통로가 끊긴 뒤의 동작을 본다. 가짜 ssh 는 자기 pid 와 인자를 `ssh-<host>` 파일에 남긴다.

use std::sync::Arc;
use std::sync::Mutex;

use tokio::io::{AsyncReadExt, AsyncWriteExt};

const FAKE_SSH: &str = r#"#!/bin/sh
all="$*"
while [ "$1" = "-o" ]; do shift 2; done
host="$1"
shift
if [ "$host" = bad ]; then
  echo 'fake ssh: cannot connect to bad' >&2
  exit 255
fi
d="$(dirname "$0")"
printf '%s\n%s\n' "$$" "$all" > "$d/ssh-$host"
export HOME="$d/home-$host"
mkdir -p "$HOME"
exec sh -c "$1"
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
    std::env::set_var("SUPERLITE_SOCK", std::env::temp_dir().join("slt-none.sock"));
    std::env::set_var("SUPERLITE_FORWARD_LINGER_SECS", "0");
    // 통로 헬퍼 — cargo test 가 함께 빌드한 시험용 실행 파일 (relay 가 "원격" 에 올린다)
    let helper = std::env::current_exe().unwrap().parent().unwrap().parent().unwrap().join("examples/tunnel_helper");
    assert!(helper.is_file(), "{} 가 없다", helper.display());
    std::env::set_var("SUPERLITE_DAEMON_BIN", helper);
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
    // 끝(EOF)은 기다리지 않는다 — 대상이 닫아도 relay 는 브라우저 쪽을 CLIENT_LINGER 동안 남긴다
    let mut buf = [0u8; 5];
    matches!(tokio::time::timeout(std::time::Duration::from_secs(2), s.read_exact(&mut buf)).await, Ok(Ok(_))) && &buf == b"hello"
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
    let list = Arc::new(Mutex::new(vec![("r1".to_string(), Some(std::path::PathBuf::from("ssh://share/home/x")))]));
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
    // 마지막 반납 → 포트 닫힘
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
    let (st, body) = post(port, &format!("/forward?session=a&folder=ssh://reap/home/x&host=127.0.0.1&port={target}"), true).await;
    assert_eq!(st, 200, "{body}");
    let pa = fwd_port(&body);
    let (_, body) = post(port, &format!("/forward?session=b&folder=ssh://reap/home/x&host=127.0.0.1&port={target}"), true).await;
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

/// 그 원격의 가짜 ssh 의 (pid, 인자)
fn fake_ssh(host: &str) -> (String, Vec<String>) {
    let text = std::fs::read_to_string(fake_dir().join(format!("ssh-{host}"))).unwrap();
    let mut lines = text.lines().map(str::to_string);
    (lines.next().unwrap(), lines.next().unwrap().split(' ').map(str::to_string).collect())
}

#[tokio::test]
async fn same_port_works_after_tunnel_dies() {
    // ticket url-tab-forward-unreliable·remote-ssh-robust — 통로가 끊겨도 포트는 그대로이고, 다음 연결이 통로를 다시 연다
    let list = Arc::new(Mutex::new(vec![("r2".to_string(), Some(std::path::PathBuf::from("ssh://revive/home/x")))]));
    let port = spawn_serve(superlite_backend::SessionRoots::Registry(list)).await;
    let target = spawn_target().await;
    let q = format!("session=r2&host=127.0.0.1&port={target}");
    let (st, body) = post(port, &format!("/forward?{q}"), true).await;
    assert_eq!(st, 200, "{body}");
    let p1 = fwd_port(&body);
    assert!(read_hello(p1).await);
    // 모든 ssh 는 keepalive 를 갖고 ControlMaster 를 쓰지 않는다
    let (pid, args) = fake_ssh("revive");
    assert!(args.iter().any(|a| a == "ServerAliveInterval=15"), "{args:?}");
    assert!(args.iter().any(|a| a == "ServerAliveCountMax=4"), "{args:?}");
    assert!(args.iter().all(|a| !a.starts_with("ControlMaster=")), "{args:?}");
    #[cfg(unix)]
    assert!(args.iter().any(|a| a == "ControlPath=none"), "{args:?}");
    // 연결 reset 등으로 ssh 가 죽는다
    assert!(std::process::Command::new("kill").arg(&pid).status().unwrap().success());
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(read_hello(p1).await, "같은 포트로 다시 닿는다");
    assert_ne!(fake_ssh("revive").0, pid, "새 ssh 로 다시 열렸다");
    let (_, body) = post(port, &format!("/forward?{q}"), true).await;
    assert_eq!(fwd_port(&body), p1, "참조가 이어진다");
}

/// 요청을 끝까지 읽고 응답을 쓴 뒤 곧바로 닫는 HTTP 서버 흉내 (slcode 시작 화면 서버처럼 응답마다 connection: close)
async fn spawn_close_server(body_len: usize) -> u16 {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((mut s, _)) = l.accept().await else { break };
            tokio::spawn(async move {
                let mut req = Vec::new();
                let mut b = [0u8; 4096];
                // 머리 끝 + content-length 만큼 읽는다
                let need = loop {
                    let Ok(n) = s.read(&mut b).await else { return };
                    if n == 0 {
                        return;
                    }
                    req.extend_from_slice(&b[..n]);
                    if let Some(i) = req.windows(4).position(|w| w == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&req[..i]).to_ascii_lowercase();
                        let cl = head.lines().find_map(|l| l.strip_prefix("content-length:")).map_or(0, |v| v.trim().parse().unwrap());
                        break i + 4 + cl;
                    }
                };
                while req.len() < need {
                    let Ok(n) = s.read(&mut b).await else { return };
                    if n == 0 {
                        return;
                    }
                    req.extend_from_slice(&b[..n]);
                }
                let body = "x".repeat(body_len);
                let res = format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {body_len}\r\nconnection: close\r\n\r\n{body}");
                let _ = s.write_all(res.as_bytes()).await;
            });
        }
    });
    port
}

/// 브라우저 fetch 흉내 — 머리와 본문을 따로 쓰고, content-length 만큼 읽으면 끝낸다 (연결 끝을 기다리지 않는다). 응답 전체를 받았으면 Ok 와 연결
async fn post_through(port: u16, body_len: usize) -> Result<tokio::net::TcpStream, String> {
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.map_err(|e| e.to_string())?;
    let body = "{\"a\":1}";
    let head = format!("POST /api/profile.list HTTP/1.1\r\nHost: 127.0.0.1\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n", body.len());
    s.write_all(head.as_bytes()).await.map_err(|e| e.to_string())?;
    s.write_all(body.as_bytes()).await.map_err(|e| e.to_string())?;
    let mut buf = Vec::new();
    let read = async {
        let mut b = [0u8; 4096];
        loop {
            if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                if buf.len() >= i + 4 + body_len {
                    return Ok(());
                }
            }
            match s.read(&mut b).await {
                Ok(0) => return Err("끝까지 받기 전에 닫힘".to_string()),
                Ok(n) => buf.extend_from_slice(&b[..n]),
                Err(e) => return Err(e.to_string()),
            }
        }
    };
    match tokio::time::timeout(std::time::Duration::from_secs(5), read).await {
        Err(_) => return Err(format!("시간 초과 ({} 바이트)", buf.len())),
        Ok(Err(e)) => return Err(format!("{e} ({} 바이트)", buf.len())),
        Ok(Ok(())) => {}
    }
    let text = String::from_utf8_lossy(&buf);
    if text.starts_with("HTTP/1.1 200") && text.ends_with(&"x".repeat(body_len)) {
        Ok(s)
    } else {
        Err(format!("응답 불완전 ({} 바이트)", buf.len()))
    }
}

/// 짧은 연결 서버 하나로 포워드를 연다 — 로컬 포트
async fn open_close_forward(session: &str, ssh_host: &str) -> u16 {
    let list = Arc::new(Mutex::new(vec![(session.to_string(), Some(std::path::PathBuf::from(format!("ssh://{ssh_host}/home/x"))))]));
    let port = spawn_serve(superlite_backend::SessionRoots::Registry(list)).await;
    let target = spawn_close_server(962).await;
    let (st, body) = post(port, &format!("/forward?session={session}&host=127.0.0.1&port={target}"), true).await;
    assert_eq!(st, 200, "{body}");
    fwd_port(&body)
}

#[tokio::test]
async fn short_close_connections_deliver_whole_response() {
    // ticket slcode-start-page-failed-to-fetch·url-tab-first-open-fails — 서버가 응답 직후 닫는 짧은 연결이 몰려도 응답이 다 닿는다
    let p = open_close_forward("sc", "shortconn").await;
    let mut fails = Vec::new();
    for round in 0..200 {
        let rs = futures_util::future::join_all((0..6).map(|_| post_through(p, 962))).await;
        for (i, r) in rs.into_iter().enumerate() {
            if let Err(e) = r {
                fails.push(format!("#{round}.{i}: {e}"));
            }
        }
    }
    assert!(fails.is_empty(), "{} 건 실패: {:?}", fails.len(), &fails[..fails.len().min(10)]);
}

#[tokio::test]
async fn target_close_leaves_browser_side_open_until_linger() {
    // Windows 에서 relay 가 응답 직후 브라우저 쪽을 닫으면 브라우저가 받은 응답을 연결 끊김으로 버렸다 — 대상이 닫아도 relay 는 곧바로 닫지 않고,
    // CLIENT_LINGER(1초) 뒤에는 닫는다 (길이 없이 닫힘으로 끝을 알리는 응답이 끝나야 한다)
    let p = open_close_forward("lg", "linger").await;
    let mut s = post_through(p, 962).await.unwrap();
    let t0 = std::time::Instant::now();
    let mut b = [0u8; 16];
    assert!(tokio::time::timeout(std::time::Duration::from_millis(300), s.read(&mut b)).await.is_err(), "응답 직후에는 닫지 않는다");
    let n = tokio::time::timeout(std::time::Duration::from_secs(3), s.read(&mut b)).await.expect("상한이 지나면 닫는다");
    assert!(matches!(n, Ok(0)), "{n:?}");
    assert!(t0.elapsed() < std::time::Duration::from_millis(2500), "{:?}", t0.elapsed());
}

#[tokio::test]
async fn reusing_closed_target_connection_closes_at_once() {
    // 대상이 닫은 연결로 브라우저가 다음 요청을 보내면 기다리지 않고 닫는다 — 브라우저는 다시 쓴 연결이 끊기면 새 연결로 다시 보낸다
    let p = open_close_forward("ru", "reuse").await;
    let mut s = post_through(p, 962).await.unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    let t0 = std::time::Instant::now();
    s.write_all(b"POST /api/profile.list HTTP/1.1\r\nHost: 127.0.0.1\r\ncontent-length: 0\r\n\r\n").await.unwrap();
    let mut b = [0u8; 16];
    let r = tokio::time::timeout(std::time::Duration::from_secs(3), s.read(&mut b)).await.expect("닫혀야 한다");
    assert!(matches!(r, Ok(0) | Err(_)), "{r:?}");
    assert!(t0.elapsed() < std::time::Duration::from_millis(500), "{:?}", t0.elapsed());
}
