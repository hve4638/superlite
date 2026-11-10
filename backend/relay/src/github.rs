//! GitHub 출처 (source::Kind::Github, ticket plugin-github-install) — 검색어·설치 인자 해석, ref → 커밋, archive 주소, 검색 결과. 설치·
//! 업데이트·확인의 공통 흐름은 source.rs. 공개 repo 만 (인증 없음).
//!
//! GitHub API(로그인 없이 시간당 60회)는 쓰지 않는다 (사용자 결정 2026-10-06): repo·ref·커밋은 git 의 ref 광고(info/refs), 최신
//! release 는 releases/latest 리다이렉트, plugin.json 은 raw.githubusercontent.com, 받기는 archive — 모두 API 한도 밖이고 relay 는 git
//! 을 실행하지 않는다(HTTP 만). 검색 결과의 repo 설명만 API 로 한 번 묻고, 실패하면 비운다. ref 를 적지 않으면 최신 release 태그,
//! release 가 없으면 기본 브랜치 (사용자 결정 2026-10-05 — slcode 처럼 소스와 바이너리가 release 태그로 짝지어지는 플러그인).

use std::collections::HashMap;
use std::time::Duration;

use serde_json::Value;

use crate::fetch;
use crate::source::{manifest_id, name_ok, ref_ok, Found, Src};

const WEB: &str = "https://github.com";

/// 입력 한 줄 → Src. `[github:]owner/repo[/하위 경로][@ref]`, `https://github.com/owner/repo[.git]`,
/// `https://github.com/owner/repo/tree/<ref>[/하위 경로]` (이 꼴의 ref 는 `/` 없는 것만)
pub fn parse_src(s: &str) -> Result<Src, String> {
    let bad = || format!("GitHub 출처를 읽지 못했다: {s} (github:owner/repo[/하위 경로][@ref] 꼴)");
    let mut t = s.trim();
    for p in ["github:", "https://github.com/", "http://github.com/", "github.com/"] {
        if t.len() >= p.len() && t[..p.len()].eq_ignore_ascii_case(p) {
            t = &t[p.len()..];
            break;
        }
    }
    let (left, at) = match t.split_once('@') {
        Some((l, r)) => (l, Some(r)),
        None => (t, None),
    };
    let mut segs = left.trim_end_matches('/').split('/');
    let owner = segs.next().unwrap_or("");
    let name = segs.next().unwrap_or("");
    let name = name.strip_suffix(".git").unwrap_or(name);
    let rest: Vec<&str> = segs.collect();
    let (r, path) = match (rest.first(), at) {
        (Some(&"tree"), None) if rest.len() >= 2 => (rest[1], rest[2..].join("/")),
        _ => (at.unwrap_or(""), rest.join("/")),
    };
    let path_ok = path.split('/').all(|c| c != "." && c != ".." && !c.is_empty() && !c.contains('\\')) || path.is_empty();
    if !name_ok(owner) || !name_ok(name) || !ref_ok(r) || (at == Some("")) || !path_ok {
        return Err(bad());
    }
    Ok(Src { repo: format!("{owner}/{name}"), r#ref: r.to_string(), path })
}

/// git ref 광고에서 읽은 것 — 기본 브랜치(HEAD 의 symref)와 ref 이름 → 커밋 (주석 태그는 `^{}` 로 벗긴 커밋)
#[derive(Debug, Default)]
struct Refs {
    head: Option<String>,
    map: HashMap<String, String>,
}

/// git smart HTTP 의 ref 광고 — git clone 이 처음 묻는 `<repo>.git/info/refs?service=git-upload-pack` (HTTP GET 하나, API 한도 밖).
/// 없는·비공개 repo 는 401·403·404 → None
async fn refs(c: &reqwest::Client, repo: &str) -> Result<Option<Refs>, String> {
    let r = c
        .get(format!("{WEB}/{repo}.git/info/refs?service=git-upload-pack"))
        .send()
        .await
        .map_err(|e| format!("GitHub 접속 실패: {e}"))?;
    let st = r.status();
    if st == 401 || st == 403 || st == 404 {
        return Ok(None);
    }
    if !st.is_success() {
        return Err(format!("GitHub 응답 HTTP {st}"));
    }
    Ok(Some(parse_refs(&r.bytes().await.map_err(|e| format!("GitHub 응답 읽기 실패: {e}"))?)))
}

/// pkt-line(4자리 16진 길이 + 내용, 0000 은 구분)을 읽는다. 줄은 `<커밋> <ref 이름>`, 첫 ref 줄은 NUL 뒤에 capabilities 가 붙고 그
/// 안의 `symref=HEAD:refs/heads/<기본 브랜치>` 가 기본 브랜치다
fn parse_refs(b: &[u8]) -> Refs {
    let mut out = Refs::default();
    let mut i = 0;
    while i + 4 <= b.len() {
        let Some(n) = std::str::from_utf8(&b[i..i + 4]).ok().and_then(|h| usize::from_str_radix(h, 16).ok()) else { break };
        if n == 0 {
            i += 4;
            continue;
        }
        if n < 4 || i + n > b.len() {
            break;
        }
        let line = String::from_utf8_lossy(&b[i + 4..i + n]).trim_end_matches('\n').to_string();
        i += n;
        let (refpart, caps) = line.split_once('\0').map_or((line.as_str(), None), |(a, c)| (a, Some(c)));
        if let Some(h) = caps.and_then(|c| c.split(' ').find_map(|x| x.strip_prefix("symref=HEAD:refs/heads/"))) {
            out.head = Some(h.to_string());
        }
        let Some((sha, name)) = refpart.split_once(' ') else { continue };
        if sha.len() != 40 || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
            continue; // "# service=…" 머리줄
        }
        match name.strip_suffix("^{}") {
            Some(tag) => {
                out.map.insert(tag.to_string(), sha.to_string()); // 주석 태그 — 태그 객체 대신 그 커밋
            }
            None => {
                out.map.entry(name.to_string()).or_insert_with(|| sha.to_string());
            }
        }
    }
    out
}

/// 최신 release 태그 — `github.com/<repo>/releases/latest` 의 리다이렉트에서 읽는다 (release 가 있으면 `/releases/tag/<태그>`,
/// 없으면 `/releases`). API 한도 밖
async fn latest_release(repo: &str) -> Result<Option<String>, String> {
    let c = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(30))
        .read_timeout(Duration::from_secs(60))
        .user_agent(concat!("superlite/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| e.to_string())?;
    let r = c.get(format!("{WEB}/{repo}/releases/latest")).send().await.map_err(|e| format!("GitHub 접속 실패: {e}"))?;
    if !r.status().is_redirection() {
        return Ok(None);
    }
    Ok(r.headers().get("location").and_then(|v| v.to_str().ok()).and_then(tag_from_location))
}

/// releases/latest 의 리다이렉트 주소 → 태그 (퍼센트 인코딩을 푼다). `/releases/tag/` 가 아니면 None
fn tag_from_location(loc: &str) -> Option<String> {
    let t = loc.split_once("/releases/tag/")?.1.split(['?', '#']).next()?;
    let b = t.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = (b[i] == b'%' && i + 2 < b.len())
            .then(|| std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()))
            .flatten();
        match hex {
            Some(v) => {
                out.push(v);
                i += 3;
            }
            None => {
                out.push(b[i]);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok().filter(|t| !t.is_empty())
}

/// ref → (받을 ref 이름, 커밋). 빈 ref 는 최신 release 태그, release 가 없으면 기본 브랜치. 이름은 브랜치 → 태그 순으로 찾고, 40자
/// 커밋은 그대로 쓴다. repo·ref 가 없으면 None
pub async fn resolve(c: &reqwest::Client, repo: &str, r: &str) -> Result<Option<(String, String)>, String> {
    let Some(refs) = refs(c, repo).await? else { return Ok(None) };
    let name = if !r.is_empty() {
        r.to_string()
    } else {
        match latest_release(repo).await? {
            Some(t) => t,
            None => match refs.head {
                Some(h) => h,
                None => return Ok(None), // 빈 repo
            },
        }
    };
    if name.len() == 40 && name.chars().all(|c| c.is_ascii_hexdigit()) {
        let commit = name.to_ascii_lowercase();
        return Ok(Some((name, commit)));
    }
    let commit = refs.map.get(&format!("refs/heads/{name}")).or_else(|| refs.map.get(&format!("refs/tags/{name}"))).cloned();
    Ok(commit.map(|c| (name, c)))
}

/// 그 커밋의 소스 zip — github.com 의 archive (codeload 로 302, 최상위 폴더 `<repo>-<커밋>/` 하나)
pub fn archive_url(repo: &str, commit: &str) -> String {
    format!("{WEB}/{repo}/archive/{commit}.zip")
}

/// 그 커밋의 파일 하나 (raw.githubusercontent.com, API 한도 밖) — 없으면 None (마켓플레이스 목록·plugin.json, market.rs)
pub async fn raw(c: &reqwest::Client, repo: &str, commit: &str, file: &str) -> Result<Option<String>, String> {
    let r = c.get(format!("https://raw.githubusercontent.com/{repo}/{commit}/{file}")).send().await.map_err(|e| format!("GitHub 접속 실패: {e}"))?;
    if r.status() == 404 {
        return Ok(None);
    }
    if !r.status().is_success() {
        return Err(format!("GitHub 응답 HTTP {}", r.status()));
    }
    r.text().await.map(Some).map_err(|e| format!("GitHub 응답 읽기 실패: {e}"))
}

/// 검색 — 검색어가 GitHub 출처로 읽히고, repo 가 있고, 그 ref 의 (path/)plugin.json 이 있고 id 가 쓸 수 있을 때만 Some. 접속 실패는
/// Err. 확인은 API 를 쓰지 않는다(resolve·raw.githubusercontent.com). repo 설명만 repo_info 로
pub async fn lookup(q: &str) -> Result<Option<Found>, String> {
    let Ok(src) = parse_src(q) else { return Ok(None) };
    let c = fetch::client()?;
    let Some((resolved, commit)) = resolve(&c, &src.repo, &src.r#ref).await? else {
        return Ok(None);
    };
    let sub = if src.path.is_empty() { String::new() } else { format!("{}/", src.path) };
    let r = c
        .get(format!("https://raw.githubusercontent.com/{}/{commit}/{sub}plugin.json", src.repo))
        .send()
        .await
        .map_err(|e| format!("GitHub 접속 실패: {e}"))?;
    if !r.status().is_success() {
        return Ok(None);
    }
    let manifest = r.text().await.map_err(|e| format!("GitHub 응답 읽기 실패: {e}"))?;
    if manifest_id(&manifest).is_err() {
        return Ok(None);
    }
    let info = repo_info(&c, &src.repo).await;
    let field = |k: &str| info.as_ref().and_then(|v| v.get(k)?.as_str()).unwrap_or("").to_string();
    let repo = Some(field("full_name")).filter(|n| !n.is_empty()).unwrap_or(src.repo.clone());
    let url = if src.path.is_empty() && src.r#ref.is_empty() { format!("{WEB}/{repo}") } else { format!("{WEB}/{repo}/tree/{resolved}/{}", src.path) };
    let at = if src.r#ref.is_empty() { String::new() } else { format!("@{}", src.r#ref) };
    let src_text = format!("{repo}{}{at}", if src.path.is_empty() { String::new() } else { format!("/{}", src.path) });
    Ok(Some(Found { src: src_text, repo, path: src.path.clone(), resolved, commit, manifest, description: field("description"), url: url.trim_end_matches('/').to_string() }))
}

/// 검색 결과에 보일 repo 설명·정식 이름 — GitHub API 한 번(GET api.github.com/repos/<repo>). 실패(한도 초과 등)는 None — 없어도 결과는 뜬다
async fn repo_info(c: &reqwest::Client, repo: &str) -> Option<Value> {
    let r = c.get(format!("https://api.github.com/repos/{repo}")).header("accept", "application/vnd.github+json").send().await.ok()?;
    if !r.status().is_success() {
        return None;
    }
    serde_json::from_str(&r.text().await.ok()?).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn src(repo: &str, r: &str, path: &str) -> Src {
        Src { repo: repo.into(), r#ref: r.into(), path: path.into() }
    }

    #[test]
    fn parse_src_forms() {
        assert_eq!(parse_src("hve4638/slcode").unwrap(), src("hve4638/slcode", "", ""));
        assert_eq!(parse_src(" hve4638/slcode@v0.1.0 ").unwrap(), src("hve4638/slcode", "v0.1.0", ""));
        assert_eq!(parse_src("o/r/plugins/x@feature/y").unwrap(), src("o/r", "feature/y", "plugins/x"));
        assert_eq!(parse_src("https://github.com/o/r.git").unwrap(), src("o/r", "", ""));
        assert_eq!(parse_src("https://github.com/o/r/").unwrap(), src("o/r", "", ""));
        assert_eq!(parse_src("https://github.com/o/r/tree/main/plugins/x").unwrap(), src("o/r", "main", "plugins/x"));
        assert_eq!(parse_src("github.com/o/r/tree/dev").unwrap(), src("o/r", "dev", ""));
        assert_eq!(parse_src("github:hve4638/slcode@v0.1.0").unwrap(), src("hve4638/slcode", "v0.1.0", ""));
        assert_eq!(parse_src("GitHub:o/r").unwrap(), src("o/r", "", ""));
        for bad in ["", "github:", "github:slcode", "o", "o/", "/r", "o/r@", "o/r@../x", "o/r@-x", "o/r/../x", "o/r@a b", "o r/x", "../r", "o/r/a\\b", "o/./r"] {
            assert!(parse_src(bad).is_err(), "{bad:?} 는 거부");
        }
    }

    /// pkt-line 한 줄 (길이 4자리 16진 + 내용)
    fn pkt(s: &str) -> String {
        format!("{:04x}{s}", s.len() + 4)
    }

    #[test]
    fn parse_refs_reads_head_branches_and_peeled_tags() {
        let (a, t, p) = ("a".repeat(40), "b".repeat(40), "c".repeat(40));
        let body = format!(
            "{}0000{}{}{}{}0000",
            pkt("# service=git-upload-pack\n"),
            pkt(&format!("{a} HEAD\0multi_ack symref=HEAD:refs/heads/main agent=git/github\n")),
            pkt(&format!("{a} refs/heads/main\n")),
            pkt(&format!("{t} refs/tags/v1\n")),
            pkt(&format!("{p} refs/tags/v1^{{}}\n")),
        );
        let r = parse_refs(body.as_bytes());
        assert_eq!(r.head.as_deref(), Some("main"));
        assert_eq!(r.map["refs/heads/main"], a);
        assert_eq!(r.map["refs/tags/v1"], p, "주석 태그는 벗긴 커밋");
        assert!(parse_refs(b"0000").head.is_none(), "빈 repo");
    }

    #[test]
    fn tag_from_redirect() {
        assert_eq!(tag_from_location("https://github.com/o/r/releases/tag/v0.1.0").as_deref(), Some("v0.1.0"));
        assert_eq!(tag_from_location("https://github.com/o/r/releases/tag/v1.0.0%2Bbuild").as_deref(), Some("v1.0.0+build"));
        assert_eq!(tag_from_location("https://github.com/o/r/releases"), None, "release 가 없으면 /releases 로 간다");
    }
}
