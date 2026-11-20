//! 요청자 조사 (와이어 v56, ticket front-request-gate) — frontRequest 를 보낸 프로세스가 어느 터미널에서 왔는지를
//! 심이 적어 보낸 tty 가 아니라 접속 프로세스의 pid(SO_PEERCRED — main 의 accept)에서 직접 찾는다.
//! WHY: 창이 허용 판정(allow·ask·deny)의 위치로 쓴다 — 소켓에 직접 붙는 프로그램이 다른 터미널의 tty 를 적어 보낼 수
//!      있어 params.tty 는 판정에 쓸 수 없다. /proc 을 읽는 Linux 만 구현한다 (사용자 결정 2026-11-17) — 다른 OS 와
//!      pid 를 얻지 못한 연결은 None 이고 창은 "알 수 없는 터미널" 로 다룬다. 원격 머신의 데몬은 믿는다
use serde_json::{json, Value};

#[cfg(any(target_os = "linux", test))]
const MAX_PROCS: usize = 16;
#[cfg(any(target_os = "linux", test))]
const MAX_CMDLINE: usize = 512;

#[cfg(any(target_os = "linux", test))]
struct Proc {
    ppid: i32,
    /// 시작 시각 (/proc stat 의 starttime) — 같은 pid 가 다른 프로세스에 다시 쓰였는지 가린다
    start: u64,
    tty: Option<String>,
    name: String,
    cmdline: String,
}

pub(crate) struct Found {
    /// 요청자의 제어 터미널 (/dev/pts/N)
    pub(crate) tty: String,
    /// 부모 사슬 — 심을 실행한 프로세스부터 그 터미널의 첫 프로세스까지 {pid, name, cmdline}
    processes: Vec<Value>,
}

/// 접속 시점의 요청자 — pid 와 그 프로세스의 시작 시각. Linux 가 아니거나 읽지 못하면 None (조사하지 않는다)
/// WHY: pid 만 기억하면, 접속한 프로세스가 소켓을 자식에게 넘기고 끝난 뒤 그 pid 가 허용된 자리의 프로세스에 다시 쓰이기를
///      기다려 요청을 보낼 수 있다. 조사할 때 시작 시각이 같은지 본다
pub(crate) fn stamp(pid: i32) -> Option<(i32, u64)> {
    #[cfg(target_os = "linux")]
    {
        read_proc(pid).map(|p| (pid, p.start))
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = pid;
        None
    }
}

/// 접속 프로세스(셸 심)의 부모 사슬을 /proc 에서 따라 올라간다. Linux 가 아니면 None
pub(crate) fn inspect(peer: (i32, u64)) -> Option<Found> {
    #[cfg(target_os = "linux")]
    {
        walk(peer, std::process::id() as i32, read_proc)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = peer;
        None
    }
}

/// 사슬 본체. 심 자신은 싣지 않는다. 제어 터미널은 심의 것, 없으면(에이전트 훅처럼 setsid 한 프로세스) 사슬에서 처음
/// 만나는 것. 터미널이 정해진 뒤 제어 터미널이 다른 조상(tmux 서버·데몬)을 만나면 멈춘다. 데몬 자신(own)에 닿아도 멈춘다 —
/// 데몬을 띄운 터미널은 요청자의 자리가 아니다 (터미널 없이 데몬이 띄운 서비스 프로세스의 요청)
#[cfg(any(target_os = "linux", test))]
fn walk(peer: (i32, u64), own: i32, read: impl Fn(i32) -> Option<Proc>) -> Option<Found> {
    let me = read(peer.0).filter(|p| p.start == peer.1)?;
    let mut tty = me.tty;
    let mut processes = Vec::new();
    let mut pid = me.ppid;
    // 64: 부모 고리가 꼬인 경우의 상한 — 실제 사슬은 열 단계를 넘지 않는다
    for _ in 0..64 {
        if pid <= 1 || pid == own {
            break;
        }
        let Some(p) = read(pid) else { break };
        match (&tty, &p.tty) {
            (Some(t), pt) if pt.as_ref() != Some(t) => break,
            (None, Some(pt)) => tty = Some(pt.clone()),
            _ => {}
        }
        if processes.len() < MAX_PROCS {
            processes.push(json!({"pid": pid, "name": p.name, "cmdline": p.cmdline}));
        }
        pid = p.ppid;
    }
    tty.map(|tty| Found { tty, processes })
}

/// /proc/<pid>/stat 원문 → (이름, 부모 pid, 제어 터미널). comm 에 공백·괄호가 올 수 있어 첫 '(' 와 마지막 ')' 로 가른다
#[cfg(any(target_os = "linux", test))]
fn parse_stat(stat: &str) -> Option<(String, i32, Option<String>, u64)> {
    let (open, close) = (stat.find('(')?, stat.rfind(')')?);
    let name = stat.get(open + 1..close)?.to_string();
    // ')' 뒤 필드 순서: state ppid pgrp session tty_nr …
    let mut rest = stat.get(close + 1..)?.split_whitespace();
    let ppid: i32 = rest.nth(1)?.parse().ok()?;
    let tty_nr: u64 = rest.nth(2)?.parse().ok()?;
    let major = (tty_nr >> 8) & 0xfff;
    let minor = (tty_nr & 0xff) | ((tty_nr >> 12) & 0xfff00);
    // major 136~143 = pts (main 의 ctty_from_proc_stat 과 같은 규칙)
    let tty = (tty_nr != 0 && major == 136).then(|| format!("/dev/pts/{minor}"));
    // tty_nr 뒤로 15번째가 starttime (stat 의 22번째 칸)
    let start: u64 = rest.nth(14)?.parse().ok()?;
    Some((name, ppid, tty, start))
}

#[cfg(target_os = "linux")]
fn read_proc(pid: i32) -> Option<Proc> {
    let (name, ppid, tty, start) = parse_stat(&std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?)?;
    let raw = std::fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
    let text = String::from_utf8_lossy(&raw).replace('\0', " ");
    let cmdline: String = text.trim_end().chars().take(MAX_CMDLINE).collect();
    Some(Proc { ppid, start, tty, name, cmdline })
}

/// request params 의 caller — {term, tmux, processes}. 조사에 실패했거나 그 터미널이 이 세션의 plain 터미널도 tmux
/// 세션도 아니면 null (창은 위치를 모르는 요청으로 다룬다)
pub(crate) fn json(found: Option<Found>, term: Option<u64>, tmux: Option<String>) -> Value {
    match found {
        Some(f) if term.is_some() || tmux.is_some() => json!({"term": term, "tmux": tmux, "processes": f.processes}),
        _ => Value::Null,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn table(rows: &[(i32, i32, Option<&str>, &str)]) -> impl Fn(i32) -> Option<Proc> {
        let m: HashMap<i32, (i32, Option<String>, String)> =
            rows.iter().map(|(pid, ppid, tty, name)| (*pid, (*ppid, tty.map(str::to_string), name.to_string()))).collect();
        move |pid| m.get(&pid).map(|(ppid, tty, name)| Proc { ppid: *ppid, start: 7, tty: tty.clone(), name: name.clone(), cmdline: name.clone() })
    }
    fn names(f: &Found) -> Vec<String> {
        f.processes.iter().map(|p| p["name"].as_str().unwrap().to_string()).collect()
    }

    #[test]
    fn chain_stops_at_the_terminal_boundary() {
        // sl(50) ← python(40) ← sh(30) ← bash(20, 터미널의 첫 프로세스) ← daemon(10, 터미널 없음)
        let read = table(&[
            (50, 40, Some("/dev/pts/3"), "sl"),
            (40, 30, Some("/dev/pts/3"), "python3"),
            (30, 20, Some("/dev/pts/3"), "sh"),
            (20, 10, Some("/dev/pts/3"), "bash"),
            (10, 1, None, "superlite-daemon"),
        ]);
        let f = walk((50, 7), 10, read).unwrap();
        assert_eq!(f.tty, "/dev/pts/3");
        assert_eq!(names(&f), ["python3", "sh", "bash"]);
    }

    #[test]
    fn chain_stops_when_an_ancestor_sits_on_another_terminal() {
        // 터미널 안에서 띄운 tmux 서버처럼 조상이 다른 터미널에 있다
        let read = table(&[(50, 40, Some("/dev/pts/3"), "sl"), (40, 30, Some("/dev/pts/3"), "bash"), (30, 1, Some("/dev/pts/9"), "tmux")]);
        assert_eq!(names(&walk((50, 7), 0, read).unwrap()), ["bash"]);
    }

    #[test]
    fn hook_without_a_terminal_takes_the_first_ancestor_terminal() {
        // 에이전트 훅 — sl 과 그 부모는 setsid 로 제어 터미널이 없다
        let read = table(&[(50, 40, None, "sl"), (40, 30, None, "hook.sh"), (30, 20, Some("/dev/pts/5"), "claude"), (20, 1, Some("/dev/pts/5"), "bash")]);
        let f = walk((50, 7), 0, read).unwrap();
        assert_eq!(f.tty, "/dev/pts/5");
        assert_eq!(names(&f), ["hook.sh", "claude", "bash"]);
    }

    #[test]
    fn no_terminal_anywhere_is_none() {
        let read = table(&[(50, 40, None, "sl"), (40, 1, None, "cron")]);
        assert!(walk((50, 7), 0, read).is_none());
        assert!(walk((99, 7), 0, table(&[])).is_none());
    }

    #[test]
    fn keeps_the_nearest_processes_when_the_chain_is_long() {
        let rows: Vec<(i32, i32, Option<&str>, &str)> = (2..40).rev().map(|pid| (pid, pid - 1, Some("/dev/pts/1"), "x")).collect();
        let f = walk((39, 7), 0, table(&rows)).unwrap();
        assert_eq!(f.processes.len(), MAX_PROCS);
        assert_eq!(f.processes[0]["pid"], 38);
    }

    #[test]
    fn stat_with_parens_and_spaces_in_the_name() {
        let tail = "4312 4194304 1 2 3 4 5 6 7 8 20 0 1 0 987654 100 200";
        let (name, ppid, tty, start) = parse_stat(&format!("4312 (my (odd) name) S 4300 4312 4200 34819 {tail}")).unwrap();
        assert_eq!((name.as_str(), ppid, start), ("my (odd) name", 4300, 987654));
        assert_eq!(tty.as_deref(), Some("/dev/pts/3")); // 34819 = major 136, minor 3
        assert_eq!(parse_stat(&format!("7 (kthreadd) S 2 0 0 0 {tail}")).unwrap().2, None);
        assert!(parse_stat("7 (short) S 2 0 0 0").is_none());
    }

    #[test]
    fn reused_pid_is_not_the_requester() {
        // 접속 때와 시작 시각이 다르다 — 그 pid 는 다른 프로세스다
        let read = table(&[(50, 40, Some("/dev/pts/3"), "sl"), (40, 1, Some("/dev/pts/3"), "bash")]);
        assert!(walk((50, 8), 0, read).is_none());
    }

    #[test]
    fn chain_does_not_climb_past_the_daemon() {
        // 터미널 없이 데몬(10)이 띄운 서비스의 요청 — 데몬을 띄운 터미널(/dev/pts/9)을 요청자의 자리로 삼지 않는다
        let read = table(&[(50, 40, None, "sl"), (40, 10, None, "service"), (10, 5, Some("/dev/pts/9"), "superlite-daemon"), (5, 1, Some("/dev/pts/9"), "bash")]);
        assert!(walk((50, 7), 10, read).is_none());
    }

    #[test]
    fn caller_is_null_without_a_place() {
        let found = || Some(Found { tty: "/dev/pts/3".into(), processes: vec![] });
        assert!(json(found(), None, None).is_null());
        assert!(json(None, Some(1), None).is_null());
        assert_eq!(json(found(), Some(12), None), json!({"term": 12, "tmux": null, "processes": []}));
        assert_eq!(json(found(), None, Some("$3".into())), json!({"term": null, "tmux": "$3", "processes": []}));
    }
}
