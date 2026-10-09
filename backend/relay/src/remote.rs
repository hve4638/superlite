//! 원격 git 저장소 출처 (source::Kind::Remote, ticket plugin-remote-source-install) — `remote:ssh://<host>/<절대 경로>[@ref]`. local.rs
//! 의 git(rev-parse·archive·show·log)을 ssh 너머에서 실행한다. Windows 데스크톱 앱은 relay 가 Windows 에 있어 local: 이 원격 머신의
//! 개발 체크아웃에 닿지 않는다 — 이 출처로 push·릴리스 없이 원격 체크아웃을 시험한다. 설치·업데이트·확인의 공통 흐름은 source.rs.
//!
//! 검색창 표기는 `remote:/<절대 경로>[@ref]` 이고 호스트는 활성 원격 세션의 것이다 — 프론트(model/pluginSources)가 채워 이 꼴로
//! 보낸다 (사용자 결정 2026-10-09, host 를 적는 표기는 없다). Src·기록의 repo 는 `ssh://<host>/<저장소 최상위>` 라 Update·확인이
//! 설치한 호스트로 간다. 내용 규칙은 local 과 같다 (그 커밋, ref 가 없으면 HEAD). 원격에 git 이 없으면 사유와 함께 거부한다 (사용자
//! 결정 2026-10-09). 원격 명령은 ssh::exec — `sh -s` 의 stdin 스크립트다.

use std::path::Path;
use std::process::Output;

use serde_json::json;
use tokio::sync::mpsc::Sender;

use crate::fetch;
use crate::source::{manifest_id, ref_ok, Found, Src};

/// 원격 스크립트의 약속 종료 코드 — 폴더 없음·git 없음 (git 은 1·128·129 를, ssh 자신의 실패는 255 를 쓴다)
const NO_DIR: i32 = 3;
const NO_GIT: i32 = 4;

/// sh 작은따옴표 인용
fn sq(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

fn cd(dir: &str) -> String {
    format!("cd -- {} 2>/dev/null || exit {NO_DIR}", sq(dir))
}

fn first_line(b: &[u8]) -> String {
    String::from_utf8_lossy(b).lines().next().unwrap_or("git 실패").trim().to_string()
}

/// 원격 셸 — ssh::exec. 테스트는 ssh 없이 이 머신의 sh 로 같은 스크립트를 돌린다 (tests::here)
async fn exec(host: &str, script: &str) -> Result<Output, String> {
    #[cfg(not(test))]
    return crate::ssh::exec(host, script).await;
    #[cfg(test)]
    tests::here(host, script).await
}

/// 원격 셸에서 body 실행 — git 이 있는지 먼저 본다. 접속 실패·git 없음·폴더 없음(body 의 cd)은 사람이 읽는 사유, 그 밖의 종료는
/// 호출자가 본다. dir 는 사유에 적는 경로
async fn sh(host: &str, dir: &str, body: &str) -> Result<Output, String> {
    let out = exec(host, &format!("command -v git >/dev/null 2>&1 || exit {NO_GIT}\n{body}\n")).await?;
    match out.status.code() {
        Some(255) => {
            let err = String::from_utf8_lossy(&out.stderr);
            Err(format!("{host} 에 접속하지 못했다: {}", err.lines().rfind(|l| !l.trim().is_empty()).unwrap_or("ssh 실패").trim()))
        }
        Some(NO_GIT) => Err(format!("{host} 에서 git 을 찾지 못했다. 원격 머신에 git 을 설치한 뒤 다시 시도하세요")),
        Some(NO_DIR) => Err(format!("{host} 에 없는 폴더다: {dir}")),
        _ => Ok(out),
    }
}

/// Src·기록의 repo(`ssh://<host>/<저장소 최상위>`) → (host, 폴더)
fn at(repo: &str) -> Result<(String, String), String> {
    crate::ssh::parse_remote(repo).filter(|(_, d)| d.starts_with('/')).ok_or_else(|| format!("잘못된 원격 저장소: {repo}"))
}

/// 설치 인자(검색어) → Src. `remote:ssh://<host>/<절대 경로>[@ref]` — 경로는 원격 git 저장소 안의 폴더(최상위든 하위든). repo 는
/// `ssh://<host>/<저장소 최상위>`, path 는 그 안의 상대 경로 (git rev-parse --show-toplevel·--show-prefix)
pub async fn parse(q: &str) -> Result<Src, String> {
    let bad = || format!("원격 출처를 읽지 못했다: {q} (remote:ssh://<host>/<절대 경로>[@ref] 꼴)");
    let t = q.trim();
    let rest = t.get(..7).filter(|p| p.eq_ignore_ascii_case("remote:")).map(|_| &t[7..]).ok_or_else(bad)?;
    let (host, rest) = crate::ssh::parse_remote(rest).ok_or_else(bad)?;
    if !rest.starts_with('/') || rest.contains('\0') {
        return Err(bad());
    }
    // local::split 과 같은 규칙 — 통째로 있는 폴더면 ref 없음, 아니면 마지막 `@` 에서 가른다. 폴더 판정은 원격에서
    let body = format!(
        "p={}; r=\nif [ ! -d \"$p\" ]; then case \"$p\" in *@?*) r=${{p##*@}}; p=${{p%@*}};; esac; fi\ncd -- \"$p\" 2>/dev/null || exit {NO_DIR}\nprintf '%s\\n' \"$r\"\ngit rev-parse --show-toplevel --show-prefix",
        sq(&rest)
    );
    let out = sh(&host, &rest, &body).await?;
    if !out.status.success() {
        return Err(format!("git 저장소가 아니다: {rest} ({})", first_line(&out.stderr)));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut lines = text.lines();
    let (r, top, prefix) = (lines.next().unwrap_or(""), lines.next().unwrap_or(""), lines.next().unwrap_or(""));
    if !ref_ok(r) || !top.starts_with('/') {
        return Err(bad());
    }
    Ok(Src { repo: format!("ssh://{host}{top}"), r#ref: r.to_string(), path: prefix.trim_end_matches('/').to_string() })
}

/// ref → (받을 ref 이름, 커밋) — local::resolve 와 같은 규칙을 ssh 한 번에. 없는 ref 는 None, 저장소를 못 읽으면 Err
pub async fn resolve(src: &Src) -> Result<Option<(String, String)>, String> {
    let (host, dir) = at(&src.repo)?;
    let r = if src.r#ref.is_empty() { "HEAD" } else { src.r#ref.as_str() };
    let name = if src.r#ref.is_empty() { "\ngit rev-parse --abbrev-ref HEAD" } else { "" };
    let body = format!("{}\ngit rev-parse --verify --quiet {} || exit $?{name}", cd(&dir), sq(&format!("{r}^{{commit}}")));
    let out = sh(&host, &dir, &body).await?;
    match out.status.code() {
        Some(0) => {}
        Some(1) => return Ok(None), // --verify --quiet: 없는 ref
        _ => return Err(first_line(&out.stderr)),
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut lines = text.lines().map(str::trim);
    let commit = lines.next().unwrap_or("").to_string();
    let name = if src.r#ref.is_empty() { lines.next().unwrap_or("HEAD").to_string() } else { src.r#ref.clone() };
    Ok(Some((name, commit)))
}

/// 그 커밋을 zip 으로 — 원격 git archive 의 stdout 을 받아 쓴다. 최상위 폴더 `src/` 아래에 저장소 내용, path 가 있으면 그 아래만
pub async fn archive(src: &Src, commit: &str, zip: &Path, tx: &Sender<String>) -> Result<(), String> {
    fetch::send(tx, json!({ "phase": "archive", "done": 0, "total": null })).await?;
    let (host, dir) = at(&src.repo)?;
    let path = if src.path.is_empty() { String::new() } else { format!(" -- {}", sq(&src.path)) };
    let out = sh(&host, &dir, &format!("{}\ngit archive --format=zip --prefix=src/ {}{path}", cd(&dir), sq(commit))).await?;
    if !out.status.success() {
        return Err(format!("git archive 실패: {}", first_line(&out.stderr)));
    }
    std::fs::write(zip, &out.stdout).map_err(|e| format!("{}: {e}", zip.display()))
}

/// 검색 — local::lookup 과 같은 결과. 다만 실패(접속·git 없음·없는 폴더·저장소 아님·없는 ref·plugin.json 없음)를 None 이 아니라 사유로
/// 돌려준다 — 사용자가 경로를 적어 묻는 출처라 "결과 없음" 보다 이유가 쓸모 있다 (프론트가 검색 아래에 띄운다). 설명은 그 커밋의 제목
/// 줄, 페이지는 없다
pub async fn lookup(q: &str) -> Result<Option<Found>, String> {
    let src = parse(q).await?;
    let r = if src.r#ref.is_empty() { "HEAD" } else { src.r#ref.as_str() };
    let (resolved, commit) = resolve(&src).await?.ok_or_else(|| format!("ref 를 찾지 못했다: {r}"))?;
    let (host, dir) = at(&src.repo)?;
    let file = if src.path.is_empty() { "plugin.json".to_string() } else { format!("{}/plugin.json", src.path) };
    // 제목 줄과 plugin.json 을 ssh 한 번에 — 첫 줄이 제목, 나머지가 plugin.json
    let body = format!("{}\ngit log -1 --format=%s {} && git show {}", cd(&dir), sq(&commit), sq(&format!("{commit}:{file}")));
    let out = sh(&host, &dir, &body).await?;
    if !out.status.success() {
        return Err(format!("{r} 에 {file} 이 없다"));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let (subject, manifest) = text.split_once('\n').unwrap_or((&text, ""));
    manifest_id(manifest)?;
    let path = if src.path.is_empty() { String::new() } else { format!("/{}", src.path) };
    let at = if src.r#ref.is_empty() { String::new() } else { format!("@{}", src.r#ref) };
    Ok(Some(Found {
        src: format!("remote:{}{path}{at}", src.repo),
        repo: src.repo.clone(),
        path: src.path.clone(),
        resolved,
        commit,
        manifest: manifest.to_string(),
        description: subject.trim().to_string(),
        url: String::new(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 테스트의 원격 — 이 머신의 `sh -s`. host "nogit" 은 PATH 를 비워 git 없는 원격을 흉내 낸다
    pub(super) async fn here(host: &str, script: &str) -> Result<Output, String> {
        use std::process::Stdio;
        use tokio::io::AsyncWriteExt;
        let mut c = tokio::process::Command::new("/bin/sh");
        c.arg("-s").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        if host == "nogit" {
            c.env("PATH", "/nonexistent");
        }
        let mut child = c.spawn().map_err(|e| e.to_string())?;
        let mut si = child.stdin.take().unwrap();
        si.write_all(script.as_bytes()).await.map_err(|e| e.to_string())?;
        drop(si);
        child.wait_with_output().await.map_err(|e| e.to_string())
    }

    /// 플러그인 하나가 든 임시 git 저장소 — 경로에 공백·작은따옴표를 넣어 원격 스크립트의 인용을 같이 본다. plugin.json·main.js 를
    /// 커밋하고, 무시된 bin/ 과 커밋하지 않은 수정을 남긴다
    fn repo(name: &str) -> std::path::PathBuf {
        let b = std::env::temp_dir().join(format!("superlite-remote-{name}-{}", std::process::id())).join("it's here");
        let _ = std::fs::remove_dir_all(b.parent().unwrap());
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
        let src = parse(&format!("remote:ssh://box{dir}")).await.unwrap();
        assert_eq!(src.path, "plugins/p");
        let (host, top) = at(&src.repo).unwrap();
        assert_eq!(host, "box");
        assert_eq!(std::fs::canonicalize(&top).unwrap(), std::fs::canonicalize(&b).unwrap());
        let (name, commit) = resolve(&src).await.unwrap().unwrap();
        assert_eq!(name, "main", "ref 를 안 적으면 HEAD — 이름은 그 브랜치");
        assert_eq!(commit.len(), 40);
        let nope = parse(&format!("remote:ssh://box{dir}@nope")).await.unwrap();
        assert_eq!(nope.r#ref, "nope", "있는 폴더 뒤의 @ 는 ref");
        assert!(resolve(&nope).await.unwrap().is_none());

        let zip = b.join("out.zip");
        let (tx, _rx) = tokio::sync::mpsc::channel(16);
        archive(&src, &commit, &zip, &tx).await.unwrap();
        let out = b.join("out");
        tokio::task::spawn_blocking({
            let (zip, out, tx) = (zip.clone(), out.clone(), tx.clone());
            move || fetch::extract(&zip, &out, &tx)
        })
        .await
        .unwrap()
        .unwrap();
        assert_eq!(std::fs::read_to_string(out.join("src/plugins/p/main.js")).unwrap(), "v1", "커밋한 내용");
        assert!(!out.join("src/plugins/p/bin").exists(), "무시된 bin/ 은 들어가지 않는다");

        let found = lookup(&format!("remote:ssh://box{dir}@main")).await.unwrap().unwrap();
        assert_eq!(found.description, "first");
        assert_eq!(found.path, "plugins/p");
        assert_eq!(manifest_id(&found.manifest).unwrap(), "p");
        assert!(found.src.starts_with("remote:ssh://box/") && found.src.ends_with("/plugins/p@main"), "{}", found.src);
        std::fs::remove_dir_all(b.parent().unwrap()).ok();
    }

    /// 실패는 사람이 읽는 사유로 — 없는 폴더·저장소 아님·git 없음·없는 ref·plugin.json 없음
    #[tokio::test]
    async fn failures_have_reasons() {
        let b = repo("fail");
        let dir = b.join("plugins/p").to_string_lossy().into_owned();
        let e = parse(&format!("remote:ssh://box{dir}/nope")).await.unwrap_err();
        assert!(e.contains("없는 폴더"), "{e}");
        let plain = b.parent().unwrap().to_string_lossy().into_owned();
        let e = parse(&format!("remote:ssh://box{plain}")).await.unwrap_err();
        assert!(e.contains("git 저장소가 아니다"), "{e}");
        let e = parse(&format!("remote:ssh://nogit{dir}")).await.unwrap_err();
        assert!(e.contains("git 을 찾지 못했다"), "{e}");
        let e = lookup(&format!("remote:ssh://box{dir}@nope")).await.unwrap_err();
        assert!(e.contains("ref 를 찾지 못했다: nope"), "{e}");
        let e = lookup(&format!("remote:ssh://box{}", b.display())).await.unwrap_err();
        assert!(e.contains("plugin.json 이 없다"), "{e}");
        assert!(parse(&format!("remote:{dir}")).await.is_err(), "host 없는 꼴은 relay 가 받지 않는다 (프론트가 채운다)");
        assert!(parse("local:/x").await.is_err());
        std::fs::remove_dir_all(b.parent().unwrap()).ok();
    }
}
