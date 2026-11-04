//! 데모 수명 (ticket demo-tmux-server-lifecycle, 사용자 결정 2026-10-25) — `superlite-backend --demo` 가 만든 데모 폴더
//! (common demo_dir) 를 정리한다. 데모 폴더에는 그 데모의 데몬 소켓·락·pid, 상태 보관소, tmux 서버 소켓(-S)이 모인다.
//!
//! - `--demo-guard <tag>`: relay 가 띄우는 감시 프로세스. relay 가 쥔 owner.lock 이 풀리길 기다렸다가(relay 가 어떤 식으로든
//!   끝남 — SIGKILL 포함) 원격 데모와 이 머신의 데모 폴더를 정리한다. relay 의 정리 경로는 이것 하나다 — relay 가 직접
//!   정리하지 않는 이유: 그러면 신호마다 경로가 갈리고, SIGKILL 은 어차피 relay 가 못 받는다
//! - `--demo-clean <tag>`: 이 머신의 데모 폴더 정리 — 감시 프로세스가 원격 머신에 ssh 로 부른다
//! - `--tunnel --demo <tag>`: 원격 헬퍼가 데몬 소켓·tmux 소켓을 원격 머신의 데모 폴더로 돌린다 (pipe_env)
//!
//! unix 전용 — tmux 가 없는 Windows 는 데모 모드가 없다 (main.rs 가 cfg 로 가른다)

use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use superlite_common::{demo_dir, DEMO_DAEMON_SOCK, DEMO_OWNER_LOCK, DEMO_REMOTES, DEMO_TMUX_SOCK};

use crate::log_line;

/// `--tunnel --demo <tag>` — 이 프로세스와 이것이 띄울 데몬(spawn_self_daemon 이 env 를 물려받는다)의 데몬 소켓·tmux 소켓을
/// 데모 폴더로. 소켓을 읽기(sock()·tmux::socket()) 전에 불러야 한다
pub(crate) fn pipe_env(tag: &str) -> Result<(), String> {
    let dir = demo_dir(tag).ok_or_else(|| format!("잘못된 데모 이름: {tag}"))?;
    superlite_common::demo_create(&dir, false).map_err(|e| format!("데모 폴더 {}: {e}", dir.display()))?;
    std::env::set_var("SUPERLITE_SOCK", dir.join(DEMO_DAEMON_SOCK));
    std::env::set_var("SUPERLITE_TMUX_SOCK", dir.join(DEMO_TMUX_SOCK));
    Ok(())
}

/// `--demo-guard <tag>` — 종료 코드를 돌려준다
pub(crate) fn guard_main(tag: &str) -> i32 {
    let Some(dir) = demo_dir(tag) else {
        log_line(&format!("superlite-daemon --demo-guard: 잘못된 데모 이름: {tag}"));
        return 2;
    };
    // relay 와 같은 터미널에서 떴다 — 터미널의 Ctrl+C·창 닫힘이 감시자까지 끝내면 정리할 쪽이 없다.
    // 프로세스 그룹은 relay 가 갈라 두었고(SIGINT), 남는 SIGHUP 은 여기서 무시한다
    unsafe {
        libc::signal(libc::SIGHUP, libc::SIG_IGN);
        libc::signal(libc::SIGINT, libc::SIG_IGN);
    }
    let owner = match superlite_common::open_lock_file(&dir.join(DEMO_OWNER_LOCK)) {
        Ok(f) => f,
        Err(e) => {
            log_line(&format!("superlite-daemon --demo-guard: {}: {e}", dir.display()));
            return 1;
        }
    };
    // relay 가 끝날 때까지 막힌다. 락을 얻지 못한 채(오류) 정리하면 살아 있는 데모를 지우므로 오류면 손대지 않고 물러난다
    loop {
        match owner.lock() {
            Ok(()) => break,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => {
                log_line(&format!("superlite-daemon --demo-guard: 락 대기 실패 — 정리하지 않는다: {e}"));
                return 1;
            }
        }
    }
    // relay.pid 를 먼저 지운다 — `--demo-stop` 이 끝난 relay 의 (재사용됐을 수 있는) pid 에 신호를 보내지 않게
    let _ = std::fs::remove_file(dir.join(superlite_common::DEMO_RELAY_PID));
    log_line(&format!("superlite-daemon --demo-guard: relay 종료 — 데모 {tag} 정리"));
    // remotes 도 폴더 안의 파일이다 — 남이 바꿀 수 있는 자리면 그 목록대로 ssh 를 보내지 않는다
    if let Err(e) = superlite_common::demo_verify(&dir) {
        log_line(&format!("superlite-daemon: 정리하지 않는다 — {e}"));
        return 1;
    }
    clean_remotes(&dir);
    if !clean(&dir) {
        return 1;
    }
    0
}

/// `--demo-clean <tag>` — 원격 머신 쪽 정리. 결과는 stdout 한 줄 (감시자가 로그로 옮긴다)
pub(crate) fn clean_main(tag: &str) -> i32 {
    let Some(dir) = demo_dir(tag) else {
        println!("잘못된 데모 이름: {tag}");
        return 2;
    };
    if !dir.exists() {
        println!("{}: 없음", dir.display());
        return 0;
    }
    if !clean(&dir) {
        println!("{}: 정리하지 않음 (데모 폴더 검사 실패)", dir.display());
        return 1;
    }
    println!("{}: 정리", dir.display());
    0
}

/// 데모 폴더 하나를 정리한다 — 데몬 → 그 밖의 락 보유자(상태 보관소) → tmux 서버 → 폴더 순.
/// 데몬이 먼저인 이유: 데몬이 살아 있으면 내린 상태 보관소를 다시 띄운다. tmux 서버는 -S 그 폴더의 소켓으로만 지목한다 —
/// 사용자 서버·다른 데모 서버에는 닿지 않는다. tmux 는 내려가도 소켓 파일을 지우지 않으므로 폴더째 지운다 (2026-10-25 실측).
/// 폴더 검사에서 거부하면 false
fn clean(dir: &Path) -> bool {
    // 폴더가 우리 전용 자리가 아니면 아무것도 하지 않는다 — 아래의 tmux -S·삭제가 경로를 따라가기 때문 (common demo_verify)
    if let Err(e) = superlite_common::demo_verify(dir) {
        log_line(&format!("superlite-daemon: 정리하지 않는다 — {e}"));
        return false;
    }
    let daemon_lock = superlite_common::lock_path(&dir.join(DEMO_DAEMON_SOCK));
    let mut locks = vec![daemon_lock.clone()];
    if let Ok(entries) = std::fs::read_dir(dir) {
        for e in entries.flatten() {
            let p = e.path();
            let name = e.file_name();
            if p.extension().is_some_and(|x| x == "lock") && p != daemon_lock && name != DEMO_OWNER_LOCK {
                locks.push(p);
            }
        }
    }
    for lock in &locks {
        stop_holder(lock);
    }
    // 소켓 자체도 심볼릭 링크가 아닌 우리 소유 소켓일 때만 — 링크면 tmux 가 따라가 다른 서버(사용자 서버 포함)에 닿는다.
    // 폴더가 0700 이라 검사 뒤 이 이름을 바꿀 수 있는 쪽은 같은 사용자뿐이다
    let sock = dir.join(DEMO_TMUX_SOCK);
    let own_socket = std::fs::symlink_metadata(&sock).is_ok_and(|m| {
        use std::os::unix::fs::{FileTypeExt, MetadataExt};
        m.file_type().is_socket() && m.uid() == unsafe { libc::geteuid() }
    });
    if own_socket {
        if let crate::tmux::Mode::Tmux { bin } = crate::tmux::mode() {
            let out = Command::new(bin)
                .env_remove("TMUX")
                .env_remove("TMUX_PANE")
                .arg("-S")
                .arg(&sock)
                .arg("kill-server")
                .stdin(Stdio::null())
                .output();
            if let Some(o) = out.ok().filter(|o| !o.status.success()) {
                // 서버가 이미 없으면(마지막 세션이 끝남) 여기로 온다 — 소켓 파일만 남은 상태라 정상
                log_line(&format!("superlite-daemon: tmux kill-server: {}", String::from_utf8_lossy(&o.stderr).trim()));
            }
        }
    }
    match std::fs::remove_dir_all(dir) {
        Ok(()) => log_line(&format!("superlite-daemon: 데모 폴더 정리 {}", dir.display())),
        Err(e) => log_line(&format!("superlite-daemon: 데모 폴더 삭제 실패 {}: {e}", dir.display())),
    }
    true
}

/// 락 보유자를 내린다 — 보유자가 없으면 할 일이 없다. pid 는 보유자가 락을 쥔 뒤 쓴 옆 파일 (common pid_path).
/// 신호는 pidfd 로 고정해 그 락을 쥔 프로세스에만 보낸다 (common pidfd_lock_holder). SIGTERM 뒤 3초 안에 락이 풀리지 않으면 SIGKILL.
/// pidfd 가 없는 unix(macOS 원격 머신)는 신호를 보내지 않는다 — 재사용된 pid 에 신호를 보낼 위험보다 데몬이 남는 쪽을 고른다:
/// 소켓 폴더가 지워진 데몬은 손님이 없어 grace 뒤 스스로 내려간다
fn stop_holder(lock: &Path) {
    let held = |l: &Path| superlite_common::open_lock_file(l).is_ok_and(|f| f.try_lock().is_err());
    if !held(lock) {
        return;
    }
    #[cfg(not(target_os = "linux"))]
    {
        log_line(&format!("superlite-daemon: {} 보유자에 신호를 보내지 않음 (pidfd 없음)", lock.display()));
    }
    #[cfg(target_os = "linux")]
    {
        let pid = std::fs::read_to_string(lock.with_extension("pid")).ok().and_then(|s| s.trim().parse::<i32>().ok());
        let Some(fd) = pid.and_then(|p| superlite_common::pidfd_lock_holder(lock, p)) else {
            log_line(&format!("superlite-daemon: {} 보유자를 pid 파일로 확인하지 못함 — 건너뜀", lock.display()));
            return;
        };
        for (sig, wait) in [(libc::SIGTERM, 3), (libc::SIGKILL, 2)] {
            if !superlite_common::pidfd_signal(&fd, sig) {
                return; // 이미 끝났다
            }
            let deadline = Instant::now() + Duration::from_secs(wait);
            while Instant::now() < deadline {
                if !held(lock) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        }
        log_line(&format!("superlite-daemon: pid {} 이 내려가지 않음 ({})", pid.unwrap_or(0), lock.display()));
    }
}

/// 데모가 접속한 원격 머신마다 `ssh <host> "<헬퍼>" --demo-clean <원격 데모 이름>` — relay 가 접속 때 remotes 에 적어 둔 줄
/// ({host, opts, bin, tag}). 마스터 연결(ControlMaster)은 쓰지 않는다: 그 소켓은 이 데모 폴더에 있고 relay 와 함께 끝났다.
/// 원격 머신에 닿지 않으면(네트워크·꺼짐) 그쪽은 남는다 — 로그만 남긴다
fn clean_remotes(dir: &Path) {
    let Ok(text) = std::fs::read_to_string(dir.join(DEMO_REMOTES)) else { return };
    for line in text.lines().filter(|l| !l.trim().is_empty()) {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };
        let (Some(host), Some(bin), Some(tag)) = (v["host"].as_str(), v["bin"].as_str(), v["tag"].as_str()) else {
            continue;
        };
        let mut c = Command::new("ssh");
        c.args(["-o", "BatchMode=yes", "-o", "ControlPath=none", "-o", "ConnectTimeout=10"]);
        for o in v["opts"].as_array().into_iter().flatten().filter_map(|o| o.as_str()) {
            c.arg("-o").arg(o);
        }
        c.arg(host).arg(format!(r#""{bin}" --demo-clean {tag}"#));
        c.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let res = match c.spawn() {
            Ok(child) => wait_timeout(child, Duration::from_secs(30)),
            Err(e) => Err(e.to_string()),
        };
        match res {
            Ok(out) => log_line(&format!("superlite-daemon: 원격 {host} 데모 정리 — {}", out.trim())),
            Err(e) => log_line(&format!("superlite-daemon: 원격 {host} 데모 정리 실패 — {e}")),
        }
    }
}

fn wait_timeout(mut child: std::process::Child, limit: Duration) -> Result<String, String> {
    let deadline = Instant::now() + limit;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(100)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("{}초 안에 끝나지 않음", limit.as_secs()));
            }
            Err(e) => return Err(e.to_string()),
        }
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    let text = if out.status.success() { out.stdout } else { out.stderr };
    Ok(String::from_utf8_lossy(&text).into_owned())
}
