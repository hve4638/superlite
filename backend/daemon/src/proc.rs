//! 한 번 실행하고 끝나는 명령 (와이어 v31, ticket orchestration-plugin, ws decision/plugin-architecture "후속 후보" 의 `api.proc`).
//!
//! 프론트(플러그인 api.proc)가 `procRun{command, cwd}` 로 셸 명령 한 줄을 요청하면 데몬 머신에서 실행해 {code, stdout, stderr}
//! 를 통째로 돌려준다. 앱 백엔드(app 모듈)와 갈리는 점: 상주 프로세스도 stdio 통로도 없다 — `wtree new`·`git status` 처럼
//! 몇 초 안에 끝나는 명령이 대상이다. 셸은 앱 헬퍼와 같은 로그인 셸(`$SHELL -lc`, Windows 는 `cmd /C`) — 터미널과 같은
//! PATH 를 얻는다. TMUX·TMUX_PANE 은 빼고 넘긴다 — 데몬이 tmux 안에서 떴어도 자식이 tmux 안이라고 착각하지 않게 (wtree
//! 훅 같은 "tmux 안이면" 분기가 데몬 뒤에서 창을 열지 않는다). cwd 는 절대 경로 또는 워크스페이스 root 상대. 출력은 각각
//! OUT_MAX 바이트에서 자른다 (잘리면 truncated: true). ponytail: 타임아웃·stdin·스트리밍은 없다 — 필요해지면 그때.

use std::path::Path;

use serde_json::{json, Value};

use crate::err;

/// stdout·stderr 각각의 상한 — 넘치면 자르고 truncated 표식
const OUT_MAX: usize = 1 << 20;

/// procRun{command, cwd?} → {code, stdout, stderr, truncated}. code 는 종료 코드, 시그널 종료면 null
pub(crate) async fn run(p: &Value, root: &Path) -> Result<Value, String> {
    let command = p["command"].as_str().filter(|c| !c.is_empty()).ok_or("command 없음")?;
    let cwd = match p["cwd"].as_str().filter(|c| !c.is_empty()) {
        Some(c) => root.join(c),
        None => root.to_path_buf(),
    };
    if !cwd.is_dir() {
        return Err(format!("cwd 없음: {}", cwd.display()));
    }
    #[cfg(unix)]
    let mut c = {
        let sh = std::env::var("SHELL").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "sh".into());
        let mut c = tokio::process::Command::new(sh);
        c.arg("-lc").arg(command);
        c
    };
    #[cfg(windows)]
    let mut c = {
        let mut c = tokio::process::Command::new("cmd");
        c.arg("/C").arg(command);
        c
    };
    c.current_dir(&cwd).stdin(std::process::Stdio::null()).env_remove("TMUX").env_remove("TMUX_PANE");
    for k in crate::HARNESS_MARKERS {
        c.env_remove(k);
    }
    let out = c.output().await.map_err(err)?;
    let (stdout, t1) = cut(out.stdout);
    let (stderr, t2) = cut(out.stderr);
    Ok(json!({"code": out.status.code(), "stdout": stdout, "stderr": stderr, "truncated": t1 || t2}))
}

fn cut(mut bytes: Vec<u8>) -> (String, bool) {
    let truncated = bytes.len() > OUT_MAX;
    if truncated {
        bytes.truncate(OUT_MAX);
    }
    (String::from_utf8_lossy(&bytes).into_owned(), truncated)
}
