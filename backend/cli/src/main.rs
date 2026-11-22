//! `superlite <동사> [인자…]` — superlite 터미널 안에서 에디터를 조작하는 셸 심 (ticket
//! cli-control-discussion). 동사를 해석하지 않는다: argv 를 그대로 데몬의 frontRequest 에 실어
//! 그 터미널을 보는 프론트 세션으로 보내고, 응답 한 줄을 기다린다 (와이어 v9 통로 —
//! `{"id","method":"frontRequest","params":{"session","tty","method":<동사>,"params":{args,cwd}}}`).
//! 동사 목록과 의미는 프론트(front/src/model/host.ts handleRequest → verbs 레지스트리)가 정한다 — 새 동사는 심을
//! 고치지 않고 프론트에만 더한다. 동사 없음·--help 는 method "help" 로 보내 레지스트리가 만든 사용법을 받는다. 좌표는 데몬이 PTY 환경에 심은 SUPERLITE_SOCK(이 터미널의
//! 데몬 — 원격이면 원격 데몬)·SUPERLITE_SESSION(폴백)과 자기 tty (데몬 resolve_requester 가
//! "지금 이 터미널을 보는 세션" 을 고른다). 데몬 바이너리와 별개의 소형 바이너리 — 데몬 옆
//! `cli/` 폴더에 `superlite` 와 `sl` 링크로 놓이고 데몬이 그 폴더를 PATH 앞에 넣는다.
//! 종료 코드: 0 성공(result 가 문자열이면 stdout 에), 1 에러(stderr), 2 사용법, 3 연결 불가 — SUPERLITE_SOCK 없음·소켓 접속
//! 실패·데몬이 code "unreachable" 로 답한 경우(세션 없음·프론트 미접속·요청 중 프론트 이탈). 훅·스크립트가 "superlite 안인가"
//! 를 동사 실패와 구분하기 위한 것이고 `superlite ping` 이 그 판정용 동사다 (사용자 결정 2026-09-24).
//!
//! 예외 동사 `agent-event` (ticket agent-hooks-status): 에이전트 훅(Claude Code hooks 등)이 부른다.
//! frontRequest 가 아니라 데몬 직접 요청 `agentEvent` 로 간다 — 상태는 응답이 필요 없고 그 tmux 세션을
//! 보는 모든 프론트에 방송돼야 하며, 프론트가 없어도 데몬이 세션 id 별 마지막 상태를 캐시해야 한다
//! (사용자 결정 2026-09-13). stdin JSON 을 그대로 싣고 `--agent <이름>` 만 읽는다. 에이전트를 붙잡지
//! 않도록 0.5초 타임아웃, 어떤 실패도 조용히 exit 0 (훅 실패가 에이전트 화면에 오류로 뜨지 않게).
//!
//! 예외 동사 `agents.md` (ticket superlite-agent-skills): 에이전트용 글을 심이 조합해 stdout 으로 낸다 — `agents.md --brief` 는
//! 플러그인 superlite-for-agents 가 Claude·Codex 에 설치한 SessionStart 훅이 부르는 초기 안내로, 심 혼자 낸다(데몬에 묻지
//! 않는다 — 훅이 느려지거나 실패하지 않게). `agents.md` 는 그 안내가 가리키는 가이드 뒤에 광고(advertise) 동사 절을 붙인다 —
//! 목록은 데몬 직접 요청 `verbList`(와이어 v46, 내장 표 + 그 머신의 main 동사)로 받고 조합은 심이 한다 (사용자 결정 2026-10-16).
//! 글은 include_str! 로 내장해 심과 함께 갱신된다 (원격 musl 심 포함). 데몬에 닿지 못하면 가이드만 내고 exit 3.

use std::io::{BufRead, BufReader, Read, Write};
use std::time::Duration;

/// 프론트에 닿지 못할 때(앱 터미널 밖)의 사용법 — 동사 목록은 프론트만 안다
const USAGE: &str = "Usage: superlite <verb> [args...]  (superlite --help inside a superlite terminal lists the verbs)";
/// 동사에 넘기는 표준 입력의 상한 — 요청 한 줄에 실려 데몬·창을 지난다 (relay 의 요청 본문 상한 2 MiB 아래)
const STDIN_MAX: u64 = 1 << 20;
/// 연결 불가 종료 코드 — 1(동사 에러)·2(사용법)와 구분
const UNREACHABLE: i32 = 3;

fn main() {
    let mut args = std::env::args().skip(1);
    // 동사 없음·--help·-h·help 는 프론트의 동사 레지스트리에 사용법을 묻는다 (method "help" — 심은 동사 목록을 모른다,
    // ticket plugin-verbs). 그 밖의 `-…` 첫 인자는 사용법 exit 2
    let (verb, rest): (String, Vec<String>) = match args.next() {
        None => ("help".into(), Vec::new()),
        Some(v) if v == "--help" || v == "-h" || v == "help" => ("help".into(), Vec::new()),
        Some(v) if v.starts_with('-') => {
            eprintln!("{USAGE}");
            std::process::exit(2);
        }
        Some(v) => (v, args.collect()),
    };
    if verb == "agent-event" {
        agent_event(&rest);
        return;
    }
    if verb == "agents.md" {
        agents_md(&rest);
        return;
    }
    let Ok(sock) = std::env::var("SUPERLITE_SOCK") else {
        if verb == "help" {
            eprintln!("{USAGE}");
            std::process::exit(2);
        }
        eprintln!("superlite: SUPERLITE_SOCK 없음 — superlite 앱의 터미널 안에서만 쓸 수 있다");
        std::process::exit(UNREACHABLE);
    };
    let session = std::env::var("SUPERLITE_SESSION").ok();
    let tty = ctty_name();
    if session.is_none() && tty.is_none() {
        eprintln!("superlite: 세션 좌표 없음 (SUPERLITE_SESSION·tty 둘 다 없음)");
        std::process::exit(1);
    }
    let cwd = std::env::current_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    // 셸 env 는 params 밖에 싣는다 — 데몬이 main 동사의 플러그인이 선언한 이름만 골라 넘기고, 창으로 가는 요청에는 싣지 않는다
    // (와이어 v49, ticket plugin-verb-env). 심은 동사가 어느 플러그인 것인지 모른다
    let env: serde_json::Map<String, serde_json::Value> =
        if verb == "help" { Default::default() } else { std::env::vars().map(|(k, v)| (k, v.into())).collect() };
    // 표준 입력 (와이어 v55, ticket superlite-only-viewer, 사용자 결정 2026-11-16) — 심은 동사를 모르므로 먼저 `stdin: null` 로 묻고, 동사가
    // 표준 입력을 원해 창이 result `{"$stdin": true}` 를 돌려주면 그때 끝까지 읽어 같은 요청에 실어 다시 보낸다.
    // WHY: 처음부터 읽으면 표준 입력을 쓰지 않는 동사까지 EOF 를 기다린다 — 훅·에이전트가 닫지 않는 파이프를 물려준 채
    //      `superlite open` 을 부르면 멈춘다. stdinTty 는 동사가 "사람이 치는 터미널이면 묻지 않는다" 를 정하게 한다
    let stdin_tty = std::io::IsTerminal::is_terminal(&std::io::stdin());
    let ask = |stdin: serde_json::Value| -> serde_json::Value {
        let req = serde_json::json!({
            "id": 1, "method": "frontRequest",
            "params": {
                "session": session, "tty": tty, "method": verb,
                "params": {"args": rest, "cwd": cwd, "stdin": stdin, "stdinTty": stdin_tty},
                "env": env,
            },
        });
        let line = match roundtrip(&sock, &format!("{req}\n")) {
            Ok(l) => l,
            Err(e) => {
                eprintln!("superlite: 데몬 접속 실패 {sock}: {e}");
                std::process::exit(UNREACHABLE);
            }
        };
        match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(_) => {
                eprintln!("superlite: 응답 해석 실패");
                std::process::exit(1);
            }
        }
    };
    let mut resp = ask(serde_json::Value::Null);
    if resp["result"]["$stdin"].as_bool() == Some(true) {
        let mut raw = Vec::new();
        if let Err(e) = std::io::stdin().take(STDIN_MAX + 1).read_to_end(&mut raw) {
            eprintln!("superlite: 표준 입력 읽기 실패: {e}");
            std::process::exit(1);
        }
        if raw.len() as u64 > STDIN_MAX {
            eprintln!("superlite: 표준 입력이 너무 크다 (상한 {} MiB)", STDIN_MAX >> 20);
            std::process::exit(1);
        }
        resp = ask(String::from_utf8_lossy(&raw).into_owned().into());
    }
    if let Some(e) = resp["error"].as_str() {
        eprintln!("superlite: {e}");
        std::process::exit(if resp["code"].as_str() == Some("unreachable") { UNREACHABLE } else { 1 });
    }
    if let Some(s) = resp["result"].as_str() {
        println!("{s}");
    }
}

/// 에이전트 훅 → 데몬 `agentEvent` (ticket agent-hooks-status). stdin 의 훅 JSON(hook_event_name 등)을
/// 그대로 event 에 싣는다. 좌표는 일반 동사와 같은 tty·SUPERLITE_SESSION — 훅 프로세스는 stdin·stdout·
/// stderr 가 전부 파이프라 ttyname 이 실패하므로 ctty_name 이 /proc/self/stat 의 제어 tty 로 폴백한다.
/// 어떤 경우에도 exit 0·무출력: 훅 명령의 실패는 에이전트 화면에 오류로 뜬다
fn agent_event(rest: &[String]) {
    let Ok(sock) = std::env::var("SUPERLITE_SOCK") else { return };
    let agent = rest
        .iter()
        .position(|a| a == "--agent")
        .and_then(|i| rest.get(i + 1))
        .cloned()
        .unwrap_or_else(|| "unknown".into());
    let mut raw = String::new();
    let _ = std::io::stdin().read_to_string(&mut raw);
    let event: serde_json::Value = serde_json::from_str(&raw).unwrap_or(serde_json::Value::Null);
    let req = serde_json::json!({
        "id": 1, "method": "agentEvent",
        "params": {
            "session": std::env::var("SUPERLITE_SESSION").ok(), "tty": ctty_name(),
            "agent": agent, "event": event,
        },
    });
    let _ = roundtrip_timeout(&sock, &format!("{req}\n"), Some(Duration::from_millis(500)));
}

/// 요청 한 줄 쓰고 응답 한 줄 읽기 — 데몬은 요청자 연결을 attach 없이 받아 응답 후 끊는다
fn roundtrip(sock: &str, req: &str) -> std::io::Result<String> {
    roundtrip_timeout(sock, req, None)
}

/// `agents.md [--brief]` — --brief 는 내장 초기 안내 그대로(판정 — superlite 안인가 — 은 훅 명령이 SUPERLITE_SOCK 으로 한다).
/// 인자 없으면 가이드 + 데몬 verbList 의 광고 동사 절. 목록을 못 받으면 가이드와 그 사유 한 줄을 내고 exit 3
fn agents_md(rest: &[String]) {
    match rest {
        [b] if b == "--brief" => {
            print!("{}", include_str!("agents/brief.md"));
            return;
        }
        [] => {}
        _ => {
            eprintln!("Usage: superlite agents.md [--brief]");
            std::process::exit(2);
        }
    }
    print!("{}", include_str!("agents/guide.md"));
    let verbs = std::env::var("SUPERLITE_SOCK").ok().and_then(|sock| {
        let req = serde_json::json!({"id": 1, "method": "verbList"});
        let line = roundtrip_timeout(&sock, &format!("{req}\n"), Some(Duration::from_secs(3))).ok()?;
        let resp: serde_json::Value = serde_json::from_str(&line).ok()?;
        resp["result"]["verbs"].as_array().cloned()
    });
    match verbs {
        Some(v) => print!("{}", verbs_section(&v)),
        None => {
            print!("\n## Verbs\n\nThe verb list is not available: superlite is not reachable from this terminal.\n");
            std::process::exit(UNREACHABLE);
        }
    }
}

/// 광고 동사 절 — 동사마다 한 줄: 사용법(백틱)·출처·description(없으면 help). 읽는 쪽은 에이전트라 빈 줄·제목 없이, 표기 규칙은 머리에 한 번
fn verbs_section(verbs: &[serde_json::Value]) -> String {
    let mut out = String::from(
        "\n## Verbs\n\nThese verbs are available now, one per line: usage, then what it does. In usage, `<x>` is a value you give, \
`a|b` is one of the listed values, `[...]` is optional, `<x...>` takes one or more values, \
and the text after `--` passes as is. \
`superlite <verb> --help` explains each argument.\n\n",
    );
    for v in verbs.iter().filter(|v| v["visibility"].as_str() == Some("advertise")) {
        let name = v["name"].as_str().unwrap_or("");
        let args = v["args"].as_array().map(|a| a.iter().map(arg_syntax).collect::<Vec<_>>()).unwrap_or_default();
        let usage = std::iter::once(format!("superlite {}", name.replace('.', " "))).chain(args).collect::<Vec<_>>().join(" ");
        let from = v["plugin"].as_str().map(|p| format!(" (plugin: {p})")).unwrap_or_default();
        let what = v["description"].as_str().or(v["help"].as_str()).unwrap_or("");
        out.push_str(&format!("- `{usage}`{from}: {what}\n"));
    }
    out
}

/// 인자 하나의 사용법 표기 — 창 front/src/model/verbs.ts argSyntax 와 같은 규칙
fn arg_syntax(a: &serde_json::Value) -> String {
    let name = a["name"].as_str().unwrap_or("");
    // 한 글자 이름은 대시 하나 (`-o`)
    let dashes = if name.chars().count() == 1 { "-" } else { "--" };
    let inner = match a["kind"].as_str().unwrap_or("") {
        "positional" => format!("<{name}{}>", if a["variadic"].as_bool() == Some(true) { "..." } else { "" }),
        "option" => format!("{dashes}{name} <{}>", a["value"].as_str().unwrap_or(name)),
        "flag" => format!("{dashes}{name}"),
        _ => format!("-- <{name}...>"),
    };
    if a["required"].as_bool() == Some(true) { inner } else { format!("[{inner}]") }
}

/// roundtrip 본체 — timeout 이 있으면 읽기·쓰기 상한 (unix 소켓만, Windows 파일 핸들은 상한 없음)
fn roundtrip_timeout(sock: &str, req: &str, timeout: Option<Duration>) -> std::io::Result<String> {
    #[cfg(unix)]
    let mut stream = std::os::unix::net::UnixStream::connect(sock)?;
    #[cfg(unix)]
    {
        stream.set_read_timeout(timeout)?;
        stream.set_write_timeout(timeout)?;
    }
    #[cfg(windows)]
    let _ = timeout;
    // Windows named pipe 는 CreateFile 로 열린다 — 바이트 모드 양방향 파일 핸들
    #[cfg(windows)]
    let mut stream = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(sock)?;
    stream.write_all(req.as_bytes())?;
    stream.flush()?;
    let mut line = String::new();
    BufReader::new(stream).read_line(&mut line)?;
    if line.is_empty() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::UnexpectedEof,
            "응답 없음",
        ));
    }
    Ok(line)
}

/// 이 프로세스의 제어 터미널 경로 (stderr→stdin→stdout — 파이프에 물려도 보통 하나는 tty 다).
/// 셋 다 파이프면(에이전트 훅) Linux 의 /proc/self/stat tty_nr 로 제어 tty 를 찾는다 — cmux 가 proc_bsdinfo
/// e_tdev 로 하는 것과 같은 대응. Windows 는 tty 개념이 없어 None — 세션 id 환경변수만으로 찾는다
fn ctty_name() -> Option<String> {
    #[cfg(unix)]
    {
        for fd in [2, 0, 1] {
            // SAFETY: ttyname 은 정적 버퍼를 돌려준다 — 단일 스레드 시점에 즉시 복사한다
            let p = unsafe { libc::ttyname(fd) };
            if !p.is_null() {
                return Some(
                    unsafe { std::ffi::CStr::from_ptr(p) }
                        .to_string_lossy()
                        .into_owned(),
                );
            }
        }
        return proc_ctty();
    }
    #[allow(unreachable_code)]
    None
}

/// /proc/<pid>/stat 의 tty_nr → /dev/pts/N (pts major 136~143). 자기 프로세스에 제어 tty 가 없으면(Claude Code 는
/// 훅을 detached — setsid — 로 띄워 tty_nr 이 0 이다, 실측 2026-09-13) 부모를 따라 올라가며 처음 만나는 제어 tty 를
/// 쓴다 — 훅 sh 의 부모가 pane 안의 에이전트 프로세스라 그 tty 가 곧 pane tty 다. Linux 밖·pts 아님·없음은 None
#[cfg(unix)]
fn proc_ctty() -> Option<String> {
    let mut pid = std::process::id();
    for _ in 0..32 {
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        // comm 필드는 괄호 안에 공백이 올 수 있다 — 마지막 ')' 뒤부터 나눈다
        let rest = &stat[stat.rfind(')')? + 1..];
        let mut it = rest.split_whitespace();
        let ppid: u32 = it.nth(1)?.parse().ok()?;
        let tty_nr: u64 = it.nth(2)?.parse().ok()?;
        if tty_nr != 0 {
            let major = (tty_nr >> 8) & 0xfff;
            let minor = (tty_nr & 0xff) | ((tty_nr >> 12) & 0xfff00);
            if !(136..=143).contains(&major) {
                return None;
            }
            let path = format!("/dev/pts/{}", (major - 136) * 256 + minor);
            return std::path::Path::new(&path).exists().then_some(path);
        }
        if ppid <= 1 {
            return None;
        }
        pid = ppid;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn section_lists_advertised_verbs_only() {
        let verbs = [
            json!({"name": "card.send", "help": "h", "visibility": "advertise", "description": "Type text.",
                "args": [{"name": "target", "kind": "positional", "required": true}, {"name": "no-enter", "kind": "flag"}, {"name": "text", "kind": "rest"}]}),
            json!({"name": "group", "help": "g", "visibility": "normal", "args": []}),
            json!({"name": "credential", "help": "c", "visibility": "hidden", "args": []}),
            json!({"name": "orchestrate", "help": "Create a worktree", "visibility": "advertise", "plugin": "orchestration",
                "args": [{"name": "branch", "kind": "positional", "required": true}, {"name": "n", "kind": "option", "value": "N"}]}),
        ];
        let s = verbs_section(&verbs);
        assert!(s.contains("\n- `superlite card send <target> [--no-enter] [-- <text...>]`: Type text.\n"), "{s}");
        assert!(s.contains("\n- `superlite orchestrate <branch> [--n <N>]` (plugin: orchestration): Create a worktree\n"), "description 이 없으면 help: {s}");
        assert!(!s.contains("group") && !s.contains("credential"), "보통·숨김은 없다: {s}");
    }
}
