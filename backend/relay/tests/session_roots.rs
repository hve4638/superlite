//! SessionRoots 해석 검증 — Registry 모드의 /ws 관문 거부·수용.
//! check*.mjs 는 bin(Fixed) 경로만 지나므로 Registry 는 여기서 잡는다.
//! 데몬은 안 띄운다 — upgrade 응답과 관문의 close 프레임까지만 본다
//! (attach 이후는 check 스크립트 몫).

use std::sync::{Arc, Mutex};

use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn upgrade_req(port: u16, query: &str, extra: &str) -> String {
    format!(
        "GET /ws{query} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: Upgrade\r\n\
         Upgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
         Sec-WebSocket-Version: 13\r\n{extra}\r\n"
    )
}

/// /ws 업그레이드 요청(extra = 추가 헤더 줄들, 각 줄 끝 \r\n)을 보내고 (HTTP 상태, 서버가 보낸 첫 close code) 를
/// 돌려받는다. 관문 거부(4401·4403)는 upgrade 직후 close 를 보내고 연결을 닫으므로 EOF 까지 읽으면 모인다.
/// 관문을 통과한 연결은 데몬 접속 단계로 넘어가 바로 닫히지 않는다 — 1초 안에 온 것만 본다
async fn ws_open(port: u16, query: &str, extra: &str) -> (u16, Option<u16>) {
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(upgrade_req(port, query, extra).as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    let mut tmp = [0u8; 512];
    let _ = tokio::time::timeout(std::time::Duration::from_secs(1), async {
        loop {
            match s.read(&mut tmp).await {
                Ok(0) | Err(_) => break,
                Ok(n) => buf.extend_from_slice(&tmp[..n]),
            }
        }
    })
    .await;
    let status = String::from_utf8_lossy(&buf).split(' ').nth(1).and_then(|c| c.parse().ok()).unwrap_or(0);
    let code = buf.windows(4).position(|w| w == b"\r\n\r\n").and_then(|i| {
        let frame = &buf[i + 4..];
        // 0x88 = FIN + close opcode, payload 앞 2바이트가 code (서버 프레임은 마스크 없음)
        (frame.len() >= 4 && frame[0] == 0x88).then(|| u16::from_be_bytes([frame[2], frame[3]]))
    });
    (status, code)
}

/// 인증·세션 관문을 통과했는가 — 101 이고 관문의 close(4401·4403)가 없다. 그 뒤(데몬 접속)는 범위 밖
async fn passes(port: u16, query: &str, extra: &str) -> bool {
    let (status, code) = ws_open(port, query, extra).await;
    status == 101 && !matches!(code, Some(4401 | 4403))
}

async fn spawn_serve(roots: superlite_backend::SessionRoots, password: Option<&str>) -> u16 {
    // 실 데몬 소켓을 건드리지 않게 격리 — 접속 실패는 이 테스트 범위 밖이라 무해
    std::env::set_var("SUPERLITE_SOCK", std::env::temp_dir().join("slt-none.sock"));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(superlite_backend::serve(listener, roots, password.map(Into::into), None));
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    port
}

#[tokio::test]
async fn registry_rejects_unknown_and_accepts_registered() {
    let list = Arc::new(Mutex::new(vec![
        ("s1".to_string(), Some(std::env::temp_dir())),
        ("e1".to_string(), None),
    ]));
    let port = spawn_serve(superlite_backend::SessionRoots::Registry(list), Some("t0k")).await;

    // 미등록·부재·루트 없는(빈) 세션 — upgrade 는 받되 close 4403 으로 거부.
    // HTTP 403 이면 브라우저 front 가 일반 끊김과 구분하지 못해 무한 재연결에 빠진다
    assert_eq!(ws_open(port, "?tkn=t0k&session=zz", "").await, (101, Some(4403)));
    assert_eq!(ws_open(port, "?tkn=t0k", "").await, (101, Some(4403)));
    assert_eq!(ws_open(port, "?tkn=t0k&session=e1", "").await, (101, Some(4403)));
    // 등록된 세션 — 관문 통과
    assert!(passes(port, "?tkn=t0k&session=s1", "").await);
    // 토큰 불일치는 레지스트리 이전에 걸린다 — 같은 이유로 close 4401 (ticket ws-auth-reject-reconnect-storm)
    assert_eq!(ws_open(port, "?tkn=bad&session=s1", "").await, (101, Some(4401)));
}

/// Fixed 는 루트 하나를 세션 유무·값과 무관하게 내준다 — 비밀번호 모드의 자격은 쿠키·Bearer 뿐이고
/// ?tkn= 은 Registry 전용이라 거부된다 (ticket web-remote-access)
#[tokio::test]
async fn fixed_with_password_accepts_any_session_by_cookie_or_bearer() {
    let port = spawn_serve(superlite_backend::SessionRoots::Fixed(std::env::temp_dir()), Some("t0k")).await;
    let bearer = "Authorization: Bearer t0k\r\n";
    let cookie = format!("Cookie: superlite_auth={:x}\r\n", <sha2::Sha256 as sha2::Digest>::digest(b"t0k"));

    for extra in [bearer, cookie.as_str()] {
        assert!(passes(port, "", extra).await, "{extra}");
        assert!(passes(port, "?session=whatever", extra).await, "{extra}");
    }
    assert_eq!(ws_open(port, "?tkn=t0k", "").await, (101, Some(4401)));
    assert_eq!(ws_open(port, "?tkn=t0k&session=whatever", "").await, (101, Some(4401)));
    assert_eq!(ws_open(port, "", "Authorization: Bearer bad\r\n").await, (101, Some(4401)));

    // 쿠키는 포트를 구분하지 않는다 — 다른 포트 페이지의 WebSocket 은 쿠키가 실려도 소켓을 열지 않는다
    // (ticket relay-csrf-origin-check). 같은 오리진과 Bearer 는 그대로
    let other = format!("{cookie}Origin: http://127.0.0.1:1\r\n");
    assert_eq!(ws_open(port, "", &other).await.0, 403);
    assert!(passes(port, "", &format!("{cookie}Origin: http://127.0.0.1:{port}\r\n")).await);
    assert!(passes(port, "", &format!("{bearer}Origin: http://127.0.0.1:1\r\n")).await);
}

/// 비밀번호 없는 Fixed 의 관문은 Origin = Host 하나 — 탈락은 소켓을 열지 않는 HTTP 403
#[tokio::test]
async fn fixed_without_password_checks_origin_only() {
    let port = spawn_serve(superlite_backend::SessionRoots::Fixed(std::env::temp_dir()), None).await;

    let same = format!("Origin: http://127.0.0.1:{port}\r\n");
    assert!(passes(port, "", &same).await);
    assert!(passes(port, "?session=whatever", &same).await);
    // Origin 없음 = 비브라우저
    assert!(passes(port, "?session=whatever", "").await);
    assert_eq!(ws_open(port, "", "Origin: http://127.0.0.1:1\r\n").await.0, 403);
}
