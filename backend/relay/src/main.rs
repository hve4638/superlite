//! superlite-backend — 앱 인스턴스당 1개. 웹(정적) 서빙 + WS 인터페이스.
//! 중계 본체는 lib(serve) — 여기는 env 해석과 bind 만 한다.
//!
//! 실행: superlite-backend [워크스페이스루트]  (기본 cwd)   superlite-backend --version
//!   SUPERLITE_HTTP=127.0.0.1:8795  SUPERLITE_DIST=front/dist   (포트 0 이면 OS 가 고르고 기동 줄이 실제 주소를 알린다)
//!   SUPERLITE_PASSWORD=<비밀번호>  — 설정 시 접속마다 비밀번호 입력(쿠키) 또는 Authorization: Bearer 필수.
//!   loopback 밖 노출은 비밀번호 설정이 운영 규약이다 — 코드는 빈 값만 거부하고 미설정(무인증)은 막지 않는다
//!   SUPERLITE_PLUGINS_DIR=plugins  — 동봉 플러그인 폴더 우회 (기본은 실행 파일 옆 plugins/, Plugins 뷰 Built-in 절)
//!   SUPERLITE_SESSION_GRACE_SECS=43200  — 끊긴 세션의 터미널 유지 시간 (폰 화면 잠금 대비, 데몬 기본 300 과 별개)
//!
//! 데모: superlite-backend --demo [워크스페이스루트]   superlite-backend --demo-stop <데모 이름>
//!   (ticket demo-tmux-server-lifecycle, unix 전용) 데모마다 빈 데모 폴더(common demo_dir, 이름 `<저장소 폴더명>-<번호>`)를
//!   잡아 데몬 소켓(SUPERLITE_SOCK)·tmux 서버 소켓(SUPERLITE_TMUX_SOCK)을 그 안에 둔다 — 같은 워크트리의 데모끼리도 데몬·tmux
//!   서버가 갈린다. relay 가 어떻게 끝나든(Ctrl+C·kill·창 닫힘·SIGKILL·--demo-stop) 감시 프로세스(데몬 `--demo-guard`)가
//!   데몬·tmux 서버·폴더와 원격 머신의 데모 폴더를 정리한다. relay 는 신호를 잡지 않는다 — 정리 경로는 감시자 하나다

use std::path::PathBuf;

use tokio::net::TcpListener;

fn main() {
    // ssh 가 SSH_ASKPASS 로 띄운 것 — 질문을 relay 로 넘기고 끝난다 (ticket ssh-password-prompt)
    if std::env::var_os(superlite_backend::ASKPASS_ENV).is_some() {
        std::process::exit(superlite_backend::askpass_main());
    }
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (demo, root) = match parse_args(&args) {
        Some(Cli::Help) => {
            println!("{USAGE}");
            return;
        }
        Some(Cli::Version) => {
            println!("{}", superlite_common::version_line("superlite-backend"));
            return;
        }
        Some(Cli::DemoStop(tag)) => {
            #[cfg(unix)]
            std::process::exit(demo_stop(tag));
            #[cfg(windows)]
            {
                let _ = tag;
                eprintln!("superlite-backend: --demo-stop 은 Windows 에서 지원되지 않는다");
                std::process::exit(1);
            }
        }
        Some(Cli::Serve { demo, root }) => (demo, root),
        None => {
            eprintln!("{USAGE}");
            std::process::exit(2);
        }
    };
    let root = root.map(PathBuf::from).unwrap_or_else(|| std::env::current_dir().unwrap());
    // 오타가 폴더 이름으로 읽힌 경우도 여기서 끝난다 — 데모 폴더·감시 프로세스를 만들기 전에
    if !root.is_dir() {
        eprintln!("superlite-backend: 워크스페이스 루트가 폴더가 아니다: {}\n\n{USAGE}", root.display());
        std::process::exit(2);
    }
    if demo {
        #[cfg(unix)]
        demo_setup();
        #[cfg(windows)]
        {
            eprintln!("superlite-backend: --demo 는 Windows 에서 지원되지 않는다 (tmux 가 없다)");
            std::process::exit(1);
        }
    }
    serve_main(root);
}

const USAGE: &str = "\
사용법:
  superlite-backend [워크스페이스루트]               웹 서버 (루트 기본값은 현재 폴더)
  superlite-backend --demo [워크스페이스루트]        전용 데몬·tmux 서버를 쓰는 데모 (unix 전용)
  superlite-backend --demo-stop <데모 이름>          데모 종료 (이름은 데모 기동 줄에 있다)
  superlite-backend --version
  superlite-backend --help | -h

이름이 - 로 시작하는 폴더는 ./-이름 으로 쓴다.

환경 변수:
  SUPERLITE_HTTP=127.0.0.1:8795       바인딩 주소 (포트 0 이면 OS 가 고르고 기동 줄이 알린다)
  SUPERLITE_DIST=front/dist           서빙할 프론트 빌드 폴더
  SUPERLITE_PASSWORD=<비밀번호>       접속마다 비밀번호를 요구한다
  SUPERLITE_PLUGINS_DIR=plugins       동봉 플러그인 폴더 (기본은 실행 파일 옆 plugins/)
  SUPERLITE_SESSION_GRACE_SECS=43200  끊긴 세션의 터미널 유지 시간";

enum Cli<'a> {
    Help,
    Version,
    DemoStop(&'a str),
    Serve { demo: bool, root: Option<&'a str> },
}

/// 사용법에 적힌 꼴만 받는다. 인자 순서·조합까지 엄격하다 — 모르는 인자를 흘려보내면 `--help` 한 번에 격리 없는 relay·데몬이
/// 실제 HOME 으로 뜬다 (ticket backend-unknown-option-reject, 사용자 결정 2026-11-04 "최대한 strict")
fn parse_args(args: &[String]) -> Option<Cli<'_>> {
    let is_value = |s: &str| !s.is_empty() && !s.starts_with('-');
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    Some(match args[..] {
        [] => Cli::Serve { demo: false, root: None },
        ["--help" | "-h"] => Cli::Help,
        ["--version"] => Cli::Version,
        ["--demo-stop", tag] if is_value(tag) => Cli::DemoStop(tag),
        ["--demo"] => Cli::Serve { demo: true, root: None },
        ["--demo", root] if is_value(root) => Cli::Serve { demo: true, root: Some(root) },
        [root] if is_value(root) => Cli::Serve { demo: false, root: Some(root) },
        _ => return None,
    })
}

#[tokio::main]
async fn serve_main(root: PathBuf) {
    // plain: Windows verbatim 루트는 '/' 와이어 경로·자식 cwd 를 깨뜨린다 (common 참조)
    let root =
        superlite_common::plain(root.canonicalize().expect("워크스페이스 루트 경로가 존재해야 한다"));
    // 네트워크 노출 지점은 여기 하나 — 기본은 localhost. 개발 LAN 접근은 vite(8793)가 프록시.
    let addr = std::env::var("SUPERLITE_HTTP").unwrap_or_else(|_| "127.0.0.1:8795".into());
    // 빌드된 프론트가 있으면 서빙. 개발 중엔 vite 가 프론트를 서빙하고 /ws 만 여기로 프록시.
    let dist = std::env::var("SUPERLITE_DIST").unwrap_or_else(|_| "front/dist".into());

    let password = match std::env::var("SUPERLITE_PASSWORD") {
        // WHY: 값 계산이 빈 문자열을 낳은 배포 스크립트가 조용히 무인증 노출로 빠지지 않게
        Ok(t) if t.is_empty() => {
            eprintln!("superlite-backend: SUPERLITE_PASSWORD 가 비어 있다 — 무인증으로 열지 않는다");
            std::process::exit(1);
        }
        Ok(t) => Some(t),
        Err(_) => None,
    };
    let auth = if password.is_some() { "password" } else { "off" };
    let listener = TcpListener::bind(&addr).await.expect("bind 실패 (SUPERLITE_HTTP 로 변경)");
    // WHY: env 문자열이 아니라 실제 바인딩된 주소를 찍는다 — SUPERLITE_HTTP 의 포트를 0 으로 주면
    //      OS 가 빈 포트를 고르고 이 줄이 그 값을 알린다. check 하니스가 이 규약을 쓴다: 고정 포트는
    //      다른 워크트리의 백엔드와 충돌했고, 그때 하니스가 bind 실패를 못 보고 남의 서버에 붙어
    //      남의 워크스페이스를 대상으로 검사했다 (ticket check-tmux-conf-broken)
    let addr = listener.local_addr().map(|a| a.to_string()).unwrap_or(addr);
    // dist 는 cwd 상대 기본값 — 다른 디렉터리에서 띄우면 404 만 나므로 경로를 같이 찍는다
    eprintln!("superlite-backend: http://{addr} root={} dist={dist} auth={auth}", root.display());
    superlite_backend::serve(listener, superlite_backend::SessionRoots::Fixed(root), password, Some(dist)).await;
}

/// `--demo` — 빈 데모 폴더를 잡고 데몬·tmux 소켓을 그리로 돌린 뒤 감시 프로세스를 띄운다. env 를 바꾸므로 런타임(스레드)
/// 전에 부른다. 실패하면 데모 없이 뜨지 않고 종료한다 — 정리 약속을 못 지키는 데모는 쌓이는 서버를 다시 만든다
#[cfg(unix)]
fn demo_setup() {
    use superlite_common::{demo_create, demo_dir, DEMO_DAEMON_SOCK, DEMO_OWNER_LOCK, DEMO_RELAY_PID, DEMO_TMUX_SOCK};
    fn fail(msg: String) -> ! {
        eprintln!("superlite-backend --demo: {msg}");
        std::process::exit(1);
    }
    // 이름은 저장소 폴더명(맨 cargo build 의 tmux 서버 이름 superlite-dev-<폴더>) — 사람이 어느 워크트리 데모인지 알아보게.
    // 20자로 자른다: 원격 접속의 ssh 마스터 소켓 `/tmp/superlite-demo/<이름>/ssh-<%C 40자>` 에 ssh 가 임시 접미사 17자를 붙인다
    // — 이름 말고 82자라 unix 소켓 경로 한도 107자 안에 이름 25자(`<20자>-<번호 999까지>`)가 남는다 (2026-10-25 32자에서 실측 실패)
    let server = superlite_common::TMUX_SERVER;
    let folder: String = server
        .strip_prefix("superlite-dev-")
        .unwrap_or(server)
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') { c } else { '_' })
        .take(20)
        .collect();
    // 빈 자리 = 폴더를 새로 만들 수 있는 번호. 폴더가 있으면 살아 있는 데모든 정리 못 한 잔여든 쓰는 중으로 본다
    // (잔여는 치우지 않는다 — 사용자 결정 2026-10-25)
    let (tag, dir) = (1..)
        .find_map(|n| {
            let tag = format!("{folder}-{n}");
            let dir = demo_dir(&tag)?;
            match demo_create(&dir, true) {
                Ok(()) => Some((tag, dir)),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => None,
                Err(e) => fail(format!("데모 폴더 {}: {e}", dir.display())),
            }
        })
        .unwrap();
    // relay 수명 내내 쥐는 락 — 프로세스가 어떻게 끝나든 커널이 푼다. 감시자는 이게 풀리길 기다린다.
    // std 는 O_CLOEXEC 로 열어 자식(데몬·ssh)에 상속되지 않는다 — 상속되면 relay 가 죽어도 락이 남는다
    let owner = superlite_common::open_lock_file(&dir.join(DEMO_OWNER_LOCK))
        .and_then(|f| f.try_lock().map(|()| f).map_err(std::io::Error::other))
        .unwrap_or_else(|e| fail(format!("데모 락 {}: {e}", dir.display())));
    std::mem::forget(owner);
    let pid = std::process::id();
    if let Err(e) = std::fs::write(dir.join(DEMO_RELAY_PID), pid.to_string()) {
        fail(format!("relay pid 기록 {}: {e}", dir.display()));
    }
    for (key, name) in [("SUPERLITE_SOCK", DEMO_DAEMON_SOCK), ("SUPERLITE_TMUX_SOCK", DEMO_TMUX_SOCK)] {
        if let Ok(v) = std::env::var(key) {
            eprintln!("superlite-backend --demo: {key}={v} 대신 데모 폴더를 쓴다");
        }
        std::env::set_var(key, dir.join(name));
    }
    let bin = superlite_backend::daemon_bin_path().unwrap_or_else(|e| fail(e));
    let mut guard = std::process::Command::new(&bin);
    guard.arg("--demo-guard").arg(&tag).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null());
    // 프로세스 그룹 분리 — 터미널의 Ctrl+C 가 relay 와 함께 감시자까지 끝내지 않게 (SIGHUP 은 감시자가 무시한다).
    // stderr 는 relay 와 같은 곳 — 정리 결과가 데모 로그에 남는다
    std::os::unix::process::CommandExt::process_group(&mut guard, 0);
    match guard.spawn() {
        Ok(mut child) => {
            std::thread::spawn(move || {
                let _ = child.wait();
            });
        }
        Err(e) => {
            let _ = std::fs::remove_dir_all(&dir);
            fail(format!("감시 프로세스 실행 실패 {}: {e}", bin.display()));
        }
    }
    eprintln!(
        "superlite-backend: 데모 {tag} ({}) — 끄려면 `superlite-backend --demo-stop {tag}` 또는 `kill {pid}`. \
         어떻게 끝나든 데몬·tmux 서버·데모 폴더를 정리한다",
        dir.display()
    );
    superlite_backend::set_demo(&tag, dir);
}

/// `--demo-stop <데모 이름>` — 그 데모의 relay 에 SIGTERM 을 보내고 감시자가 데모 폴더를 지울 때까지 기다린다. 에이전트가
/// pid 를 찾아 kill -9 하지 않도록 주는 종료 수단이다. 종료 코드 0 = 정리 끝
#[cfg(unix)]
fn demo_stop(tag: &str) -> i32 {
    use std::time::{Duration, Instant};
    use superlite_common::{demo_dir, DEMO_OWNER_LOCK, DEMO_RELAY_PID};
    let Some(dir) = demo_dir(tag) else {
        eprintln!("사용법: superlite-backend --demo-stop <데모 이름> — 이름은 데모 기동 줄과 `ls <데모 폴더의 상위>` 에 있다");
        return 2;
    };
    if !dir.exists() {
        println!("데모 {tag}: 없음 (이미 정리됨)");
        return 0;
    }
    // relay.pid 는 감시자가 relay 종료를 알아챈 순간 지운다 — 없으면 relay 는 이미 끝났고 정리가 진행 중이다.
    // 신호는 owner.lock 을 쥔 프로세스로 고정해 보낸다 (common pidfd_lock_holder) — 끝난 relay 의 pid 가 재사용됐어도 남에게 가지 않는다
    let pid = std::fs::read_to_string(dir.join(DEMO_RELAY_PID)).ok().and_then(|s| s.trim().parse::<i32>().ok());
    #[cfg(target_os = "linux")]
    if let Some(fd) = pid.and_then(|p| superlite_common::pidfd_lock_holder(&dir.join(DEMO_OWNER_LOCK), p)) {
        superlite_common::pidfd_signal(&fd, libc::SIGTERM);
    }
    #[cfg(not(target_os = "linux"))]
    if let Some(pid) = pid {
        eprintln!("데모 {tag}: 이 OS 에는 pidfd 가 없어 신호를 보내지 않는다 — relay(pid {pid})를 직접 끈다 (Ctrl+C)");
        return 1;
    }
    // 원격 정리는 머신마다 최대 30초 (데몬 demo.rs)
    let deadline = Instant::now() + Duration::from_secs(90);
    while Instant::now() < deadline {
        if !dir.exists() {
            println!("데모 {tag}: 정리 끝");
            return 0;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    eprintln!("데모 {tag}: 90초 안에 정리되지 않았다 — 감시 프로세스가 없을 수 있다 ({})", dir.display());
    1
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str]) -> Option<String> {
        let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        parse_args(&args).map(|c| match c {
            Cli::Help => "help".into(),
            Cli::Version => "version".into(),
            Cli::DemoStop(t) => format!("stop {t}"),
            Cli::Serve { demo, root } => format!("serve {demo} {root:?}"),
        })
    }

    #[test]
    fn accepts_only_documented_forms() {
        assert_eq!(parse(&[]).unwrap(), "serve false None");
        assert_eq!(parse(&["/ws"]).unwrap(), "serve false Some(\"/ws\")");
        assert_eq!(parse(&["./-x"]).unwrap(), "serve false Some(\"./-x\")");
        assert_eq!(parse(&["--demo"]).unwrap(), "serve true None");
        assert_eq!(parse(&["--demo", "/ws"]).unwrap(), "serve true Some(\"/ws\")");
        assert_eq!(parse(&["--demo-stop", "repo-1"]).unwrap(), "stop repo-1");
        assert_eq!(parse(&["--version"]).unwrap(), "version");
        assert_eq!(parse(&["--help"]).unwrap(), "help");
        assert_eq!(parse(&["-h"]).unwrap(), "help");
    }

    #[test]
    fn rejects_everything_else() {
        for args in [
            &["--dem"][..],
            &["--unknown"],
            &["--"],
            &["-x"],
            &["-"],
            &[""],
            &["a", "b"],
            &["/ws", "--demo"],
            &["--demo", "--demo"],
            &["--demo", "a", "b"],
            &["--demo", "--help"],
            &["--demo", "-x"],
            &["--demo-stop"],
            &["--demo-stop", "--help"],
            &["--demo-stop", "a", "b"],
            &["--version", "--help"],
            &["--help", "x"],
            &["--demo=x"],
        ] {
            assert!(parse(args).is_none(), "{args:?}");
        }
    }
}
