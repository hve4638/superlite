//! 헬퍼 업로드 도중 접속 태스크 abort (ticket remote-attach-drop-clean-fails). 업로드 중 프론트 WS 가 닫히면 relay 는 접속 태스크를
//! abort 하고 ssh 의 stdin 이 닫힌다 — 원격 cat 은 그 EOF 를 정상 종료로 받으므로, 검증 없이 옮기면 잘린 헬퍼가 정상 경로에 남았다.
//! 진짜 ssh 대신 PATH 앞에 둔 가짜 `ssh`(sh) 가 명령을 격리 HOME 에서 sh -c 로 돌린다. gate 파일이 있으면 업로드 명령은 relay 가
//! stdin 을 닫을 때(POLLHUP)까지 읽지 않는다 — relay 의 쓰기는 파이프 버퍼에서 멈춘 채 abort 되고, 원격은 abort 뒤에야 앞부분만
//! 받는다. 고정 sleep 없이 순서가 정해진다 (부하 상황 실패, 2026-10-09). POLLHUP(쓰는 쪽이 모두 닫히면 남은 데이터와 무관하게
//! 켜짐)은 Linux 동작으로 확인했다
#![cfg(target_os = "linux")]

use tokio::io::{AsyncReadExt, AsyncWriteExt};

const FAKE_SSH: &str = r#"#!/bin/sh
while [ "$1" = "-o" ]; do shift 2; done
shift
cmd="$1"
export HOME="@BASE@/home"
case "$cmd" in
*"cat >"*)
  # 원격 쪽은 서브셸 — relay 가 abort 로 이 ssh 를 죽여도(kill_on_drop, ticket ssh-password-prompt) 실제 원격처럼 살아서 EOF 를
  # 받고 끝난다. 비동기 목록의 stdin 은 /dev/null 로 바뀌므로(dash 는 <&0 도 그 뒤에 적용한다) fd 3 에 옮겨 물려준다
  exec 3<&0
  (
  if [ -e "@BASE@/gate" ]; then
    : > "@BASE@/waiting"
    python3 -c 'import select, time
p = select.poll()
p.register(0, select.POLLIN)
while not any(e & select.POLLHUP for _, e in p.poll()):
    time.sleep(0.05)'
  fi
  sh -c "$cmd"; s=$?
  echo $s > "@BASE@/exit.tmp" && mv "@BASE@/exit.tmp" "@BASE@/exit"
  exit $s
  ) <&3 3<&- &
  wait $!
  exit $? ;;
esac
exec sh -c "$cmd"
"#;

/// 가짜 HOME 아래 superlite-daemon 으로 시작하는 파일 전부 (정상본·임시 파일)
fn helpers(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let p = e.path();
        if p.is_dir() {
            helpers(&p, out);
        } else if e.file_name().to_string_lossy().starts_with("superlite-daemon") {
            out.push(p);
        }
    }
}

async fn wait_file(p: &std::path::Path) {
    for _ in 0..600 {
        if p.exists() {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("{} 가 생기지 않았다", p.display());
}

/// /ws?folder=ssh://up/~ 를 열고 받은 바이트를 모은다 — until 이 나오거나 서버가 닫을 때까지
async fn ws_until(port: u16, until: Option<&[u8]>) -> (tokio::net::TcpStream, Vec<u8>) {
    let req = format!(
        "GET /ws?folder=ssh://up/~ HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer t0k\r\nConnection: Upgrade\r\n\
         Upgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
    );
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(req.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let _ = tokio::time::timeout(std::time::Duration::from_secs(30), async {
        loop {
            match s.read(&mut tmp).await {
                Ok(0) | Err(_) => break,
                Ok(n) => buf.extend_from_slice(&tmp[..n]),
            }
            if until.is_some_and(|u| buf.windows(u.len()).any(|w| w == u)) {
                break;
            }
        }
    })
    .await;
    (s, buf)
}

#[tokio::test]
async fn aborted_upload_leaves_no_truncated_helper() {
    let base = std::env::temp_dir().join(format!("slt-upload-abort-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(base.join("bin")).unwrap();
    std::fs::create_dir_all(base.join("home")).unwrap();
    let ssh = base.join("bin/ssh");
    std::fs::write(&ssh, FAKE_SSH.replace("@BASE@", base.to_str().unwrap())).unwrap();
    // 가짜 데몬 — relay 가 응답을 읽기 전에 쓰는 두 줄(attach·tmuxConf)을 받고 exit 3 하는 스크립트에 파이프 버퍼(64 KiB)보다
    // 큰 채움을 붙인다. 곧바로 죽으면 부하 상황에서 relay 의 attach 쓰기가 EPIPE 로 실패해 사유 없이 닫힌다
    let mut daemon = b"#!/bin/sh\nread a; read b; exit 3\n".to_vec();
    daemon.resize(1 << 20, b'#');
    let daemon_path = base.join("daemon");
    std::fs::write(&daemon_path, &daemon).unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        for p in [&ssh, &daemon_path] {
            std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }
    let path = std::env::var("PATH").unwrap_or_default();
    std::env::set_var("PATH", format!("{}:{path}", base.join("bin").display()));
    std::env::set_var("SUPERLITE_DAEMON_BIN", &daemon_path);
    // ControlPath 디렉터리를 실 환경과 분리
    std::env::set_var("SUPERLITE_SOCK", base.join("none.sock"));

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(superlite_backend::serve(listener, superlite_backend::SessionRoots::Fixed(base.clone()), Some("t0k".into()), None));
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;

    // 1) 업로드가 파이프에서 멈춘 사이 WS 를 끊는다 → relay 가 접속 태스크를 abort → 원격은 앞부분만 받고 EOF
    std::fs::write(base.join("gate"), "").unwrap();
    let (s, buf) = ws_until(port, Some(br#""stage":"upload""#)).await;
    assert!(String::from_utf8_lossy(&buf).contains(r#""stage":"upload""#), "업로드 단계까지 가야 한다");
    wait_file(&base.join("waiting")).await;
    drop(s);
    wait_file(&base.join("exit")).await;
    let code = std::fs::read_to_string(base.join("exit")).unwrap();
    assert_ne!(code.trim(), "0", "잘린 업로드는 원격에서 실패로 끝난다");
    let mut found = Vec::new();
    helpers(&base.join("home"), &mut found);
    assert!(found.is_empty(), "정상 경로에도 임시 파일로도 남지 않는다: {found:?}");

    // 2) 다음 접속은 '없음' 으로 보고 온전히 다시 올린다. 가짜 데몬이 attach 전에 exit 3 → 그 종료 코드가 사유
    std::fs::remove_file(base.join("gate")).unwrap();
    std::fs::remove_file(base.join("exit")).unwrap();
    let (_s, buf) = ws_until(port, None).await;
    let text = String::from_utf8_lossy(&buf);
    assert!(text.contains(r#""stage":"upload""#), "{text}");
    assert!(text.contains("데몬이 attach 전에 끊김: 원격 명령 실패 (exit 3)"), "{text}");
    let mut found = Vec::new();
    helpers(&base.join("home"), &mut found);
    assert_eq!(found.len(), 1, "{found:?}");
    assert_eq!(std::fs::read(&found[0]).unwrap(), daemon);
    std::fs::remove_dir_all(&base).ok();
}
