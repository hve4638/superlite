//! 로컬 git 저장소 출처 (source::Kind::Local, ticket plugin-local-source-install) — `local:/abs/path[@ref]`. 플러그인을 시험할 때마다
//! GitHub 에 push·태그를 올리지 않아도 설치·Update 흐름을 탈 수 있게 한다 (사용자 지시 2026-10-06). 설치·업데이트·확인의 공통 흐름은
//! source.rs.
//!
//! 내용은 그 폴더가 든 git 저장소의 커밋 기준이다(git archive) — 작업 폴더의 무시된 bin/·node_modules·dist 와 커밋하지 않은 수정은
//! 들어가지 않아 GitHub archive 와 같은 내용이 된다 (export-ignore 도 같다). ref 를 적지 않으면 HEAD 이고, 그 커밋이 바뀌면(로컬에서
//! 커밋하면) Update 대상이다. github 출처와 달리 relay 가 호스트의 git 을 실행한다 — 호스트에 git 이 있어야 한다.

use std::path::Path;
use std::process::Stdio;

use serde_json::json;
use tokio::sync::mpsc::Sender;

use crate::fetch;
use crate::source::{manifest_id, ref_ok, Found, Src};

/// git 실행 — `git -C <dir> <args>`. 실행 자체가 안 되면(git 없음) 사람이 읽는 사유
async fn git(dir: &str, args: &[&str]) -> Result<std::process::Output, String> {
    let mut c = tokio::process::Command::new("git");
    c.arg("-C").arg(dir).args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    // CREATE_NO_WINDOW — GUI 앱(콘솔 없음)이 콘솔 프로그램을 띄우면 빈 창이 깜빡인다 (ssh.rs 와 같음)
    #[cfg(windows)]
    c.creation_flags(0x0800_0000);
    c.output().await.map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => "git 을 찾지 못했다 (local: 설치는 호스트에 git 이 필요하다)".to_string(),
        _ => format!("git 실행 실패: {e}"),
    })
}

/// 성공하면 stdout 한 줄(앞뒤 공백 제거), 실패하면 stderr 첫 줄
async fn git_line(dir: &str, args: &[&str]) -> Result<String, String> {
    let out = git(dir, args).await?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(err.lines().next().unwrap_or("git 실패").trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// `local:` 뒤를 (폴더, ref) 로 — 통째로 있는 폴더면 ref 없음, 아니면 마지막 `@` 에서 가른다 (경로에 `@` 가 든 폴더도 된다)
fn split(rest: &str) -> Option<(&str, &str)> {
    if Path::new(rest).is_dir() {
        return Some((rest, ""));
    }
    let (dir, r) = rest.rsplit_once('@')?;
    (Path::new(dir).is_dir() && !r.is_empty()).then_some((dir, r))
}

/// 설치 인자(검색어) → Src. `local:<절대 경로>[@ref]` — 경로는 git 저장소 안의 폴더(최상위든 하위든). repo 는 저장소 최상위, path 는 그
/// 안의 상대 경로 (git rev-parse --show-toplevel·--show-prefix)
pub async fn parse(q: &str) -> Result<Src, String> {
    let bad = || format!("로컬 출처를 읽지 못했다: {q} (local:<절대 경로>[@ref] 꼴, 경로는 있는 폴더)");
    let t = q.trim();
    let rest = t.get(..6).filter(|p| p.eq_ignore_ascii_case("local:")).map(|_| &t[6..]).ok_or_else(bad)?;
    let (dir, r) = split(rest).ok_or_else(bad)?;
    if !Path::new(dir).is_absolute() || !ref_ok(r) {
        return Err(bad());
    }
    let repo = git_line(dir, &["rev-parse", "--show-toplevel"]).await.map_err(|e| format!("git 저장소가 아니다: {dir} ({e})"))?;
    let path = git_line(dir, &["rev-parse", "--show-prefix"]).await?.trim_end_matches('/').to_string();
    Ok(Src { repo, r#ref: r.to_string(), path })
}

/// ref → (받을 ref 이름, 커밋). 빈 ref 는 HEAD 이고 이름은 그 브랜치(분리된 HEAD 면 "HEAD"). 없는 ref 는 None, 저장소를 못 읽으면 Err
pub async fn resolve(src: &Src) -> Result<Option<(String, String)>, String> {
    let r = if src.r#ref.is_empty() { "HEAD" } else { src.r#ref.as_str() };
    let out = git(&src.repo, &["rev-parse", "--verify", "--quiet", &format!("{r}^{{commit}}")]).await?;
    if !out.status.success() {
        if out.stderr.is_empty() {
            return Ok(None); // --quiet: 없는 ref
        }
        return Err(String::from_utf8_lossy(&out.stderr).lines().next().unwrap_or("git 실패").trim().to_string());
    }
    let commit = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let name = if src.r#ref.is_empty() { git_line(&src.repo, &["rev-parse", "--abbrev-ref", "HEAD"]).await? } else { src.r#ref.clone() };
    Ok(Some((name, commit)))
}

/// 그 커밋을 zip 으로 (git archive) — 최상위 폴더 `src/` 아래에 저장소 내용, path 가 있으면 그 아래만
pub async fn archive(src: &Src, commit: &str, zip: &Path, tx: &Sender<String>) -> Result<(), String> {
    fetch::send(tx, json!({ "phase": "archive", "done": 0, "total": null })).await?;
    let zip = zip.to_string_lossy();
    let mut args = vec!["archive", "--format=zip", "--prefix=src/", "-o", zip.as_ref(), commit];
    if !src.path.is_empty() {
        args.extend(["--", src.path.as_str()]);
    }
    git_line(&src.repo, &args).await.map(|_| ()).map_err(|e| format!("git archive 실패: {e}"))
}

/// 그 커밋의 파일 하나 (마켓플레이스 목록·plugin.json, market.rs) — 없으면 None
pub async fn show(repo: &str, commit: &str, file: &str) -> Option<String> {
    git_line(repo, &["show", &format!("{commit}:{file}")]).await.ok()
}

/// 검색 — 검색어가 로컬 출처로 읽히고, ref 가 있고, 그 커밋의 (path/)plugin.json 이 있고 id 가 쓸 수 있을 때만 Some. 설명은 그 커밋의
/// 제목 줄, 페이지는 없다
pub async fn lookup(q: &str) -> Result<Option<Found>, String> {
    let Ok(src) = parse(q).await else { return Ok(None) };
    let Some((resolved, commit)) = resolve(&src).await? else { return Ok(None) };
    let file = if src.path.is_empty() { "plugin.json".to_string() } else { format!("{}/plugin.json", src.path) };
    let Ok(manifest) = git_line(&src.repo, &["show", &format!("{commit}:{file}")]).await else { return Ok(None) };
    if manifest_id(&manifest).is_err() {
        return Ok(None);
    }
    let subject = git_line(&src.repo, &["log", "-1", "--format=%s", &commit]).await.unwrap_or_default();
    let path = if src.path.is_empty() { String::new() } else { format!("/{}", src.path) };
    let at = if src.r#ref.is_empty() { String::new() } else { format!("@{}", src.r#ref) };
    Ok(Some(Found {
        src: format!("local:{}{path}{at}", src.repo),
        repo: src.repo.clone(),
        path: src.path.clone(),
        resolved,
        commit,
        manifest,
        description: subject,
        url: String::new(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 플러그인 하나가 든 임시 git 저장소 — plugin.json·main.js 를 커밋하고, 무시된 bin/ 과 커밋하지 않은 수정을 남긴다
    fn repo(name: &str) -> std::path::PathBuf {
        let b = std::env::temp_dir().join(format!("superlite-local-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&b);
        std::fs::create_dir_all(b.join("plugins/p/bin")).unwrap();
        let run = |args: &[&str]| {
            let ok = std::process::Command::new("git").arg("-C").arg(&b).args(args).output().unwrap().status.success();
            assert!(ok, "git {args:?}");
        };
        run(&["init", "-q", "-b", "main"]);
        std::fs::write(b.join("plugins/p/plugin.json"), r#"{"id":"p","version":"1","main":"main.js"}"#).unwrap();
        std::fs::write(b.join("plugins/p/main.js"), "v1").unwrap();
        std::fs::write(b.join(".gitignore"), "bin/\n").unwrap();
        run(&["add", "."]);
        run(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "first"]);
        std::fs::write(b.join("plugins/p/bin/big"), "ignored").unwrap();
        std::fs::write(b.join("plugins/p/main.js"), "uncommitted").unwrap();
        b
    }

    #[tokio::test]
    async fn parse_resolve_archive_follow_the_commit() {
        let b = repo("flow");
        let dir = b.join("plugins/p").to_string_lossy().into_owned();
        let src = parse(&format!("local:{dir}")).await.unwrap();
        assert_eq!(src.path, "plugins/p");
        assert_eq!(std::fs::canonicalize(&src.repo).unwrap(), std::fs::canonicalize(&b).unwrap());
        let (name, commit) = resolve(&src).await.unwrap().unwrap();
        assert_eq!(name, "main", "ref 를 안 적으면 HEAD — 이름은 그 브랜치");
        assert_eq!(commit.len(), 40);
        assert!(resolve(&Src { r#ref: "nope".into(), ..parse(&format!("local:{dir}")).await.unwrap() }).await.unwrap().is_none());

        let zip = b.join("out.zip");
        let (tx, _rx) = tokio::sync::mpsc::channel(16);
        archive(&src, &commit, &zip, &tx).await.unwrap();
        let out = b.join("out");
        tokio::task::spawn_blocking({
            let (zip, out, tx) = (zip.clone(), out.clone(), tx.clone());
            move || fetch::extract(&zip, &out, &tx) // blocking_send 를 쓰므로 런타임 밖에서 (source::work 와 같다)
        })
        .await
        .unwrap()
        .unwrap();
        assert_eq!(std::fs::read_to_string(out.join("src/plugins/p/main.js")).unwrap(), "v1", "커밋한 내용");
        assert!(!out.join("src/plugins/p/bin").exists(), "무시된 bin/ 은 들어가지 않는다");

        let found = lookup(&format!("local:{dir}@main")).await.unwrap().unwrap();
        assert_eq!(found.description, "first");
        assert_eq!(found.path, "plugins/p");
        assert!(found.src.starts_with("local:") && found.src.ends_with("/plugins/p@main"), "{}", found.src);
        std::fs::remove_dir_all(&b).ok();
    }

    #[tokio::test]
    async fn parse_rejects_non_repo_and_relative() {
        let b = std::env::temp_dir().join(format!("superlite-local-norepo-{}", std::process::id()));
        std::fs::create_dir_all(&b).unwrap();
        assert!(parse(&format!("local:{}", b.display())).await.is_err(), "git 저장소가 아니면 거부");
        assert!(parse("local:relative/path").await.is_err());
        assert!(parse("github:o/r").await.is_err());
        assert!(lookup(&format!("local:{}", b.display())).await.unwrap().is_none(), "검색은 결과 없음");
        std::fs::remove_dir_all(&b).ok();
    }
}
