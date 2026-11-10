//! 백엔드·데몬이 공유하는 IPC 주소. 두 쪽이 어긋나면 백엔드가 데몬을 무한 재기동하므로
//! 한 곳에 둔다.

use std::path::{Path, PathBuf};

pub mod memo;

/// 데몬 IPC 주소 — unix 는 unix socket 경로, Windows 는 named pipe 이름. `build` 는 데몬 빌드 식별
/// (build_id) — 주소에 들어가므로 백엔드는 항상 제 빌드의 데몬에만 붙고, 빌드가 다른 상주 데몬은
/// 제 주소에서 기존 클라이언트를 계속 섬기다 수명 규칙대로 자진 종료한다 (ticket update-compat).
/// 죽이는 절차는 없다 — tmux 서버는 데몬 밖이라 터미널은 빌드가 바뀌어도 이어진다.
pub fn socket_path(build: &str) -> PathBuf {
    if let Ok(p) = std::env::var("SUPERLITE_SOCK") {
        return PathBuf::from(p); // 테스트·개발용 우회 — 검증 없음
    }
    ipc_path(build)
}

/// 데몬 빌드 식별 — 데몬 바이너리 내용의 FNV-1a 64 (16진 16자). 원격 헬퍼 폴더
/// `$HOME/.cache/<SLUG>/bin/<id>/` 의 이름과 같은 값이라 "어느 빌드가 도는가" 의 키 하나로 IPC
/// 주소·락·헬퍼 캐시가 묶인다. 커밋 해시(-dirty 가 전부 같다)·빌드 시각(build.rs 는 HEAD 변경 때만
/// 다시 돈다)이 아니라 내용 해시인 이유다. 데몬은 자기 실행 파일로, 백엔드는 spawn 할 데몬
/// 바이너리로 계산한다 — 두 값이 같아야 접속이 된다.
///
/// 종전(~2026-09-09)에는 주소가 WIRE_VERSION(프로토콜 번호, 마지막 19)으로만 갈렸다 — 프로토콜이
/// 그대로인 데몬 수정은 상주 데몬이 살아 있는 한 배포되지 않았다 (0.2.2 실사용 사고). 와이어
/// 이력 주석은 그 시점 git 이력의 이 파일에 있다. 프론트·백엔드·데몬은 한 빌드로 배포되므로
/// 프로토콜 번호를 대조할 상대가 없어 상수 자체를 없앴다.
pub fn build_id(bin: &Path) -> std::io::Result<String> {
    Ok(format!("{:016x}", fnv64(&std::fs::read(bin)?)))
}

/// FNV-1a 64 — 빌드 식별·배치 디렉터리 키용 내용 해시. 비적대적 용도(캐시 무효화)라 충분하고
/// 의존성이 없다
pub fn fnv64(data: &[u8]) -> u64 {
    let mut h = 0xcbf2_9ce4_8422_2325u64;
    for &b in data {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x100_0000_01b3);
    }
    h
}

/// 릴리스 버전 — 루트 Cargo.toml `[workspace.package] version` 하나에서 온다 (crate 4개가 상속).
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
/// 빌드된 git 커밋 (짧은 해시, 미커밋 변경 시 `-dirty`, git 부재 시 `unknown`) — build.rs 가 굽는다
pub const COMMIT: &str = env!("SUPERLITE_COMMIT");
/// 빌드 시각 (UTC ISO-8601) — build.rs 가 굽는다
pub const BUILT_AT: &str = env!("SUPERLITE_BUILT_AT");
/// 릴리스 채널 — build.rs 가 `SUPERLITE_CHANNEL` 로 굽는다. 빈 문자열이 stable. dev·stable
/// 설치본이 한 PC 에 공존하도록 이름이 고정된 자원을 채널별로 가르는 근거 (ticket
/// release-channel). 앱 쪽 이름(설치 폴더·identifier·exe)은 app/tauri.<channel>.conf.json 이 같은
/// 채널로 가른다 — build.sh --channel 이 둘을 함께 준다
pub const CHANNEL: &str = env!("SUPERLITE_CHANNEL");
/// 이름이 고정된 자원의 이름 줄기 — stable `superlite`, 그 외 `superlite-<channel>`. IPC 폴더·
/// 파이프·캐시·설정 폴더(relay remote.json)·원격 헬퍼 폴더가 전부 이걸 쓴다
pub const SLUG: &str = env!("SUPERLITE_SLUG");
/// 데몬 내장 tmux 서버 이름(`tmux -L`) — stable `superlite`, 채널 `superlite-<channel>`, 채널 미지정(맨
/// cargo build — 워커 데모·테스트) `superlite-dev-<저장소 폴더명>`. SLUG 와 달리 미지정을 stable 과 가른다:
/// 데모·테스트 세션이 사용자 서버에 쌓이지 않게 (2026-09-22 사용자 서버에 145개, ticket card-hierarchy)
pub const TMUX_SERVER: &str = env!("SUPERLITE_TMUX_SERVER");

/// 내장 tmux 기본 설정 (tmux-base.conf) — 데몬이 프로필 없이 뜰 때의 설정이자, relay 가 편집기 탭에
/// 읽기 전용 `default` 프로필로 보이고 새 프로필의 템플릿으로 복사하는 원문 (ticket config-editors)
pub const TMUX_BASE_CONF: &str = include_str!("tmux-base.conf");

/// `--version` 한 줄 — 데몬·백엔드가 같은 표기를 쓴다 (헬퍼 업로드 로그·버그 리포트용).
/// 예: `superlite-daemon 0.1.0 (8700a11f2, built 2026-09-06T05:00:00Z)`,
/// dev 채널은 `superlite-daemon 0.1.0 dev (…)`
pub fn version_line(bin: &str) -> String {
    let ch = if CHANNEL.is_empty() { String::new() } else { format!(" {CHANNEL}") };
    format!("{bin} {VERSION}{ch} ({COMMIT}, built {BUILT_AT})")
}

/// 0700 전용 IPC 디렉터리 `<runtime>/<SLUG>-<user>` — 데몬 소켓·락·pid 파일이 산다. SUPERLITE_SOCK 우회 시 그 파일의 디렉터리
#[cfg(unix)]
pub fn ipc_dir() -> PathBuf {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    if let Ok(p) = std::env::var("SUPERLITE_SOCK") {
        return PathBuf::from(p).parent().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("/tmp"));
    }
    let base = std::env::var("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir());
    let user = std::env::var("USER").unwrap_or_else(|_| "default".into());
    let dir = base.join(format!("{SLUG}-{user}"));
    let mut b = std::fs::DirBuilder::new();
    b.mode(0o700);
    let _ = b.create(&dir); // 이미 있으면 무시 — 아래 권한 검사가 방어한다
    // WHY: /tmp fallback 은 world-writable — 남이 선점했거나 열린 디렉터리면 소켓 하이재킹
    //      (가짜 데몬에 파일·터미널 전부 노출)이 가능하다. 조용히 넘어가지 않고 죽는다.
    let mode = std::fs::metadata(&dir).map(|m| m.permissions().mode()).unwrap_or(0);
    assert!(mode & 0o077 == 0, "IPC 디렉터리 권한 이상 (0700 이어야 한다): {}", dir.display());
    dir
}

/// 소켓 파일은 IPC 디렉터리 밑 `daemon-<build>.sock`. 파일명 줄기 "daemon" 은 daemon
/// clean.rs(clean_other_builds)가 다른 빌드의 락 파일을 고르는 접두이기도 하다 — 바꾸면 그쪽도 같이.
#[cfg(unix)]
fn ipc_path(build: &str) -> PathBuf {
    ipc_dir().join(format!("daemon-{build}.sock"))
}

/// named pipe 는 파일시스템 밖 네임스페이스 — 디렉터리·권한 준비가 없다.
/// ponytail: 파이프 이름 네임스페이스는 머신 전역이라, 다른 로컬 사용자가 이 이름을 먼저
///           만들어 두는 선점(가짜 데몬)은 못 막는다 — unix 의 0700 디렉터리와 등가가 아니고,
///           단일 사용자 PC 전제로 수용한다. 공유 머신 대응 시 relay 접속부에 서버 프로세스
///           SID 검증(GetNamedPipeServerProcessId)을 추가한다.
#[cfg(windows)]
fn ipc_path(build: &str) -> PathBuf {
    let user = std::env::var("USERNAME").unwrap_or_else(|_| "default".into());
    PathBuf::from(format!(r"\\.\pipe\{SLUG}-{user}-{build}"))
}

/// 상태 보관소(statestore) IPC 주소 — 본 데몬과 달리 빌드로 갈리지 않는 채널별 고정 주소다 (ticket card-ledger-daemon,
/// 사용자 결정 2026-09-30). 옛·새 빌드의 본 데몬이 모두 이 하나에 붙는다. 이름은 SLUG 가 아니라 TMUX_SERVER 에서 파생한다 —
/// 채널 미지정 빌드(워커 데모·테스트)의 SLUG 는 stable 과 같아 데모가 사용자의 보관소에 붙기 때문이다. unix 는 ipc_dir 밑
/// `statestore-<TMUX_SERVER>.sock` (SUPERLITE_SOCK 우회면 beside_sock — 격리 인스턴스는 보관소도 격리된다), Windows 는 named pipe
pub fn statestore_path() -> PathBuf {
    #[cfg(unix)]
    {
        if let Ok(p) = std::env::var("SUPERLITE_SOCK") {
            return beside_sock(&p, "sock");
        }
        ipc_dir().join(format!("statestore-{TMUX_SERVER}.sock"))
    }
    #[cfg(windows)]
    {
        // 우회는 파이프 이름이다 — 그 이름에 접미를 붙여 격리한다
        if let Ok(p) = std::env::var("SUPERLITE_SOCK") {
            return PathBuf::from(format!("{p}-statestore"));
        }
        let user = std::env::var("USERNAME").unwrap_or_else(|_| "default".into());
        PathBuf::from(format!(r"\\.\pipe\{TMUX_SERVER}-{user}-statestore"))
    }
}

/// 상태 보관소의 저장 파일 — unix `$XDG_STATE_HOME|~/.local/state`/<TMUX_SERVER>/statestore.json, Windows
/// `%LOCALAPPDATA%`/<TMUX_SERVER>/statestore.json. 캐시 폴더가 아닌 이유: 지워도 되는 자료가 아니다. SUPERLITE_SOCK 우회면
/// beside_sock — 주소가 격리된 인스턴스가 공용 파일을 함께 쓰면 쓰는 쪽이 둘이 된다
pub fn statestore_file() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("SUPERLITE_SOCK") {
        // Windows 의 우회는 파이프 이름이라 폴더가 없다 — lock_path 처럼 평탄화해 %TEMP% 밑에 둔다
        #[cfg(windows)]
        return Some(std::env::temp_dir().join(format!("superlite-{}-statestore.json", p.replace(['\\', '/', ':'], "_"))));
        #[cfg(unix)]
        return Some(beside_sock(&p, "json"));
    }
    #[cfg(windows)]
    let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    #[cfg(not(windows))]
    let base = std::env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local").join("state")));
    Some(base?.join(TMUX_SERVER).join("statestore.json"))
}

/// SUPERLITE_SOCK 우회의 보관소 소켓·파일 — 그 소켓 옆 `statestore-<소켓 이름 줄기>.<ext>` (데모는 `statestore-daemon.sock`).
/// WHY: 폴더 이름이 든 TMUX_SERVER 를 넣으면 긴 워크트리의 데모 경로가 unix 소켓 한도(107자)를 넘어 보관소가 뜨지 않았다
///      (ticket demo-statestore-long-socket-path). 소켓 이름에서 따면 경로가 우회 소켓보다 11자만 길고, 같은 폴더(/tmp 등)의
///      우회 인스턴스끼리도 갈린다. 접두를 statestore 로 둔다 — daemon 으로 시작하면 clean_other_builds 가 락을 남의 빌드로 본다
#[cfg(unix)]
fn beside_sock(sock: &str, ext: &str) -> PathBuf {
    let p = Path::new(sock);
    let stem = p.file_stem().map(|s| s.to_string_lossy()).unwrap_or_default();
    p.with_file_name(format!("statestore-{stem}.{ext}"))
}

/// 데몬 단독 보장용 락 파일 경로 — IPC 주소에서 파생해 SUPERLITE_SOCK 우회가 락에도
/// 전파된다 (우회가 격리 인스턴스를 만드는 계약 — check 하니스가 기댄다).
pub fn lock_path(sock: &Path) -> PathBuf {
    #[cfg(unix)]
    return sock.with_extension("lock");
    #[cfg(windows)]
    {
        // pipe 이름은 파일 경로가 아니다 — 평탄화해 %TEMP% 밑 락 파일로.
        // %TEMP% 는 대화형 사용자별 디렉터리다 (서비스 컨텍스트는 MVP 밖)
        let key = sock.to_string_lossy().replace(['\\', '/', ':'], "_");
        std::env::temp_dir().join(format!("superlite-{key}.lock"))
    }
}

/// 락 파일 열기 — 데몬 기동(acquire_lock)과 `--clean` 의 보유자 탐지(try_lock)가 같은 규칙.
/// truncate(false) 가 계약: 락을 쥐지 못한 쪽이 열기만으로 내용을 비우면 안 된다
pub fn open_lock_file(path: &Path) -> std::io::Result<std::fs::File> {
    std::fs::OpenOptions::new().write(true).create(true).truncate(false).open(path)
}

/// 이 머신의 superlite 설정 디렉터리 — unix `$XDG_CONFIG_HOME|~/.config`/<SLUG>, Windows
/// `%APPDATA%`/<SLUG>. relay 의 remote.json 과 클라이언트 tmux.conf 가 산다 (채널별 분리)
pub fn config_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    let base = std::env::var_os("APPDATA").map(PathBuf::from);
    #[cfg(not(windows))]
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")));
    Some(base?.join(SLUG))
}

/// 이 머신의 superlite 캐시 디렉터리 `$HOME/.cache/<SLUG>` (stable 은 superlite) — 헬퍼
/// 배치(bin/)와 데몬 로그가 산다. 원격 셸이 해석하는 같은 경로 문자열은 relay ssh.rs 가 따로 든다
pub fn cache_dir() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
    Some(PathBuf::from(home).join(".cache").join(SLUG))
}

/// 회전 상한 — 여는 시점에 daemon.log 가 이보다 크면 daemon.log.1 로 돌린다 (ticket daemon-log-growth)
pub const DAEMON_LOG_MAX: u64 = 10 * 1024 * 1024;

/// 데몬 로그 파일 `$HOME/.cache/<SLUG>/daemon.log` (append) — 데몬을 띄우는 두 곳(relay
/// spawn_daemon, 원격 헬퍼 spawn_self_daemon)이 stderr 로 물린다. 실패면 None (호출측이 null 로).
///
/// 여는 시점에만 크기를 보고 DAEMON_LOG_MAX 초과면 `daemon.log.1` 로 돌린다 — 회전 파일은 하나다
/// (이전 .1 은 덮인다). 상주 중에는 돌리지 않는다: 이미 stderr 로 물린 fd 는 rename 뒤에도 옛 파일을
/// 가리키므로, 기동 때 한 번이 fd 와 파일이 어긋나지 않는 유일한 시점이다. rename 실패(Windows 에서
/// 다른 데몬이 그 파일을 쥐고 있는 경우)는 무시하고 그대로 append 로 이어간다.
pub fn daemon_log_file() -> Option<std::fs::File> {
    log_file("daemon.log")
}

/// 캐시 디렉터리의 로그 파일 `name` 을 append 로 연다 — 회전 규칙은 daemon_log_file 과 같다 (`<name>.1`
/// 하나, 여는 시점에만). Windows 앱의 stderr 기록(app.log, ticket remote-new-session-drops-all)도 쓴다
pub fn log_file(name: &str) -> Option<std::fs::File> {
    let dir = cache_dir()?;
    std::fs::create_dir_all(&dir).ok()?;
    let path = dir.join(name);
    if std::fs::metadata(&path).is_ok_and(|m| m.len() > DAEMON_LOG_MAX) {
        let _ = std::fs::rename(&path, dir.join(format!("{name}.1")));
    }
    std::fs::OpenOptions::new().append(true).create(true).open(&path).ok()
}

/// 데모 폴더 (ticket demo-tmux-server-lifecycle) — `superlite-backend --demo` 하나의 데몬 소켓·tmux 소켓·락이 모이는
/// `/tmp/superlite-demo/<tag>`. 원격 헬퍼(`--tunnel --demo <tag>`)도 같은 규칙으로 원격 머신 안에 만든다.
/// tag 는 폴더 이름 한 칸 — 원격 명령줄로 오는 값이라 경로 구분자·`..` 가 든 값은 None.
/// WHY /tmp 고정: 정리가 tmux 서버를 내리고 폴더를 지운다 — env(XDG_RUNTIME_DIR·TMPDIR)를 따르면 그 대상이 env 값에 따라
///      어디로든 갈 수 있다 (사용자 지시 2026-10-25). Windows 는 데모 모드가 없어 쓰이지 않는다
pub fn demo_dir(tag: &str) -> Option<PathBuf> {
    let ok = !tag.is_empty()
        && !tag.starts_with('.')
        && tag.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
    if !ok {
        return None;
    }
    #[cfg(unix)]
    let base = PathBuf::from("/tmp");
    #[cfg(windows)]
    let base = std::env::temp_dir();
    Some(base.join("superlite-demo").join(tag))
}

/// 데모 폴더 안의 파일 이름 — relay(만드는 쪽)와 데몬 `--demo-guard`·`--demo-clean`(지우는 쪽)이 함께 쓴다.
/// 데몬 소켓(SUPERLITE_SOCK — 락·pid·상태 보관소가 그 옆에 붙는다), tmux 서버 소켓(SUPERLITE_TMUX_SOCK, -S),
/// relay 가 수명 내내 쥐는 락, relay pid(`--demo-stop` 이 읽는다), 접속한 원격 머신 목록(한 줄에 JSON 하나)
pub const DEMO_DAEMON_SOCK: &str = "daemon.sock";
pub const DEMO_TMUX_SOCK: &str = "tmux.sock";
pub const DEMO_OWNER_LOCK: &str = "owner.lock";
pub const DEMO_RELAY_PID: &str = "relay.pid";
pub const DEMO_REMOTES: &str = "remotes";

/// 데모 폴더 만들기 — 상위 `superlite-demo` 와 폴더 모두 0700. exclusive 면 이미 있을 때 AlreadyExists (relay 가 빈 자리를
/// 고르는 판정), 아니면 있어도 된다 (원격 헬퍼는 같은 데모의 접속마다 부른다). 만든 뒤(이미 있던 것 포함) demo_verify 를
/// 통과해야 한다 — ipc_dir 과 같은 소켓 하이재킹 방지
#[cfg(unix)]
pub fn demo_create(dir: &Path, exclusive: bool) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    let base = dir.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    let mut b = std::fs::DirBuilder::new();
    b.mode(0o700);
    match b.create(base) {
        Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => return Err(e),
        _ => {}
    }
    match b.create(dir) {
        Err(e) if !exclusive && e.kind() == std::io::ErrorKind::AlreadyExists => {}
        r => r?,
    }
    demo_verify(dir)
}

/// 데모 폴더가 이 사용자만 바꿀 수 있는 자리인지 — 정리(tmux kill-server·폴더 삭제) 직전과 만든 직후에 본다.
/// `/tmp` 는 sticky 라 남이 우리 `superlite-demo` 를 바꿔치지 못하고, `superlite-demo`·폴더는 심볼릭 링크가 아닌 우리 소유
/// 0700 디렉터리라 그 안의 이름(tmux.sock 등)을 남이 바꾸지 못한다. 이 검사가 통과하면 검사와 사용 사이(TOCTOU)에 경로를
/// 바꿀 수 있는 쪽은 같은 사용자뿐이다
#[cfg(unix)]
pub fn demo_verify(dir: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::MetadataExt;
    let bad = |p: &Path, why: &str| std::io::Error::other(format!("데모 폴더 검사 실패 {}: {why}", p.display()));
    let base = dir.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    let root = base.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    let m = std::fs::symlink_metadata(root)?;
    if !m.file_type().is_dir() || (m.mode() & 0o002 != 0 && m.mode() & 0o1000 == 0) {
        return Err(bad(root, "남이 쓸 수 있는데 sticky 가 아니다"));
    }
    let uid = unsafe { libc::geteuid() };
    for p in [base, dir] {
        let m = std::fs::symlink_metadata(p)?;
        if !m.file_type().is_dir() {
            return Err(bad(p, "디렉터리가 아니다 (심볼릭 링크 포함)"));
        }
        if m.uid() != uid {
            return Err(bad(p, "소유자가 이 사용자가 아니다"));
        }
        if m.mode() & 0o077 != 0 {
            return Err(bad(p, "권한이 0700 이 아니다"));
        }
    }
    Ok(())
}

/// 락 보유자를 pidfd 로 고정한다 (Linux) — pid 파일에서 읽은 pid 를 먼저 pidfd 로 잡고, 그 뒤 /proc/locks 에서 그 pid 가
/// `lock` 의 flock 을 정말 쥐었는지 본다. 잡은 뒤 확인하므로, pid 를 읽은 사이 보유자가 끝나 번호가 재사용됐다면 확인에서
/// 걸러지고, 확인 뒤 끝났다면 pidfd 가 죽은 프로세스를 가리켜 신호가 남에게 가지 않는다. 보유자가 아니면 None
#[cfg(target_os = "linux")]
pub fn pidfd_lock_holder(lock: &Path, pid: i32) -> Option<std::os::fd::OwnedFd> {
    use std::os::fd::FromRawFd;
    use std::os::unix::fs::MetadataExt;
    if pid <= 1 {
        return None;
    }
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
    if fd < 0 {
        return None;
    }
    let fd = unsafe { std::os::fd::OwnedFd::from_raw_fd(fd as i32) };
    let m = std::fs::symlink_metadata(lock).ok()?;
    let id = format!("{:02x}:{:02x}:{}", libc::major(m.dev()), libc::minor(m.dev()), m.ino());
    let pid = pid.to_string();
    // `N: FLOCK  ADVISORY  WRITE <pid> <maj>:<min>:<ino> 0 EOF` — 기다리는 쪽은 `N: -> FLOCK ...` 라 FLOCK 자리에서 걸러진다
    let text = std::fs::read_to_string("/proc/locks").ok()?;
    let held = text.lines().any(|l| {
        let f: Vec<&str> = l.split_whitespace().collect();
        f.len() > 5 && f[1] == "FLOCK" && f[4] == pid && f[5] == id
    });
    held.then_some(fd)
}

/// pidfd_lock_holder 로 잡은 프로세스에 신호 — 이미 끝났으면 false
#[cfg(target_os = "linux")]
pub fn pidfd_signal(fd: &std::os::fd::OwnedFd, sig: i32) -> bool {
    use std::os::fd::AsRawFd;
    unsafe { libc::syscall(libc::SYS_pidfd_send_signal, fd.as_raw_fd(), sig, std::ptr::null::<libc::siginfo_t>(), 0) == 0 }
}

/// 락 보유 데몬의 pid 파일 — 락 파일과 나란히 (`daemon-<build>.pid`). 락을 쥔 쪽만 쓴다.
/// WHY: 락 파일 자체에 pid 를 적지 않는다 — Windows 의 배타 락(LockFileEx)은 다른 프로세스의
///      읽기까지 막아 `--clean` 이 보유자를 알 수 없고, unix 는 락 없이 열어도 되지만 두
///      플랫폼이 한 규칙을 쓰는 쪽이 낫다. 락 없이 열리는 별도 파일이면 어느 쪽에서든 읽힌다
pub fn pid_path(sock: &Path) -> PathBuf {
    lock_path(sock).with_extension("pid")
}

/// Windows 의 canonicalize 는 verbatim(`\\?\C:\...`) 경로를 준다 — verbatim 은 Win32 경로
/// 파싱('/'→'\' 변환 포함)을 통째로 꺼서, '/' 구분 와이어 상대경로와 join 하면
/// ERROR_INVALID_NAME 이 되고 자식 프로세스 cwd 로도 못 쓴다. 드라이브 경로만 벗긴다.
/// ponytail: UNC(`\\?\UNC\...`) 루트는 형태가 달라 그대로 둔다 — MVP 범위 밖.
pub fn plain(p: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let s = p.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            if rest.as_bytes().get(1) == Some(&b':') {
                return PathBuf::from(rest.to_string());
            }
        }
    }
    p
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn demo_dir_rejects_path_tags() {
        for bad in ["", ".", "..", ".x", "a/b", "../a", "a b", "a\\b"] {
            assert!(demo_dir(bad).is_none(), "{bad:?}");
        }
        #[cfg(unix)]
        assert_eq!(demo_dir("feat-x_1.2-r0a").unwrap(), PathBuf::from("/tmp/superlite-demo/feat-x_1.2-r0a"));
    }

    /// 테스트 전용 뿌리 (`<temp>/superlite-common-test-<pid>-<name>`) — 실제 /tmp/superlite-demo 는 건드리지 않는다
    #[cfg(unix)]
    fn scratch(name: &str) -> PathBuf {
        let t = std::env::temp_dir().join(format!("superlite-common-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&t);
        std::fs::create_dir(&t).unwrap();
        t
    }

    #[cfg(unix)]
    #[test]
    fn demo_verify_rejects_symlink_and_open_perms() {
        use std::os::unix::fs::PermissionsExt;
        let t = scratch("verify");
        let dir = t.join("superlite-demo").join("d");
        demo_create(&dir, true).unwrap();
        assert_eq!(demo_create(&dir, true).unwrap_err().kind(), std::io::ErrorKind::AlreadyExists);
        demo_create(&dir, false).unwrap();
        // 폴더 자리가 심볼릭 링크
        let link = t.join("superlite-demo").join("l");
        std::os::unix::fs::symlink(&dir, &link).unwrap();
        assert!(demo_verify(&link).is_err());
        assert!(demo_create(&link, false).is_err());
        // 권한이 열린 폴더
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(demo_verify(&dir).is_err());
        std::fs::remove_dir_all(&t).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn statestore_beside_sock_fits_demo() {
        // 데모 폴더 이름은 relay 가 `<20자>-<번호>` 로 자른다 — 폴더 이름이 아무리 길어도 이 길이를 넘지 않는다
        let sock = format!("/tmp/superlite-demo/{}-999/{DEMO_DAEMON_SOCK}", "x".repeat(20));
        let s = beside_sock(&sock, "sock");
        assert_eq!(s.file_name().unwrap(), "statestore-daemon.sock");
        assert_eq!(s.parent(), Path::new(&sock).parent());
        assert!(s.as_os_str().len() < 107, "{}", s.display());
        assert_eq!(lock_path(&s).file_name().unwrap(), "statestore-daemon.lock", "clean_other_builds 의 daemon* 락과 겹치지 않는다");
        assert_eq!(beside_sock("/tmp/a.sock", "json"), Path::new("/tmp/statestore-a.json"), "같은 폴더의 우회 인스턴스끼리 갈린다");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn pidfd_lock_holder_only_for_holder() {
        let t = scratch("pidfd");
        let lock = t.join("x.lock");
        let f = open_lock_file(&lock).unwrap();
        let me = std::process::id() as i32;
        assert!(pidfd_lock_holder(&lock, me).is_none(), "락을 쥐기 전");
        f.try_lock().unwrap();
        assert!(pidfd_lock_holder(&lock, me).is_some());
        let mut other = std::process::Command::new("sleep").arg("5").spawn().unwrap();
        assert!(pidfd_lock_holder(&lock, other.id() as i32).is_none(), "다른 프로세스");
        let _ = other.kill();
        let _ = other.wait();
        f.unlock().unwrap();
        assert!(pidfd_lock_holder(&lock, me).is_none(), "푼 뒤");
        std::fs::remove_dir_all(&t).unwrap();
    }
}
