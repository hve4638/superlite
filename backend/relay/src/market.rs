//! 마켓플레이스 출처 (source::Kind::Market, ticket plugin-marketplace-source) — git 저장소 최상위의 목록 파일(marketplace.json)이 플러그인마다
//! id·version·path·depends·description·minSuperlite 를 적는다. 저장소는 github 또는 local 출처와 같은 꼴로 적고(`github:owner/repo[@ref]`,
//! `local:/절대경로[@ref]`), ref 를 적지 않았을 때의 규칙도 그 출처와 같다. 받기는 그 출처의 archive 를 그대로 쓴다.
//!
//! 설치 인자는 `<마켓플레이스>#<id>` 다. Src 의 repo 는 `github:owner/repo`·`local:/저장소 최상위`, path 는 플러그인 id 다 — 폴더(목록의 path)는
//! 받을 때 그 커밋의 목록에서 찾으므로, 저장소 안에서 폴더를 옮겨도 설치본이 따라간다. resolve 의 받은 이름은 목록의 version 이고, 업데이트
//! 판정도 커밋이 아니라 이 version 으로 한다 (한 플러그인만 올려도 같은 저장소의 다른 플러그인에 Update 가 뜨지 않게).
//!
//! 줄은 path(같은 저장소의 폴더) 대신 source(다른 저장소, `github:owner/repo[/폴더]@ref`·`local:/절대경로@ref`)를 적을 수 있다 (사용자 결정
//! 2026-11-07 — slcode 처럼 다른 저장소에 사는 의존을 목록에 올리려고). ref 는 필수다: 목록의 version 과 받는 내용이 같은 커밋에 묶여야
//! version 판정이 맞고, 그 저장소가 커밋해도 목록을 고치기 전에는 사용자에게 가지 않는다.
//!
//! 줄의 previous 는 이전 판들이다 (사용자 결정 2026-11-08). 판마다 version·ref·minSuperlite(·depends, 빼면 그 줄의 것)를 적고, ref 는 그 줄이
//! 가리키는 저장소(path 줄은 목록 저장소, source 줄은 그 저장소)의 태그나 커밋이다. 최신 줄이 이 superlite 보다 높은 판을 요구하면 previous 중
//! 맞는 가장 높은 판을 그 줄 대신 쓴다 (pick) — 목록·설치·업데이트 확인이 모두 같은 판을 고른다.

use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::mpsc::Sender;

use crate::fetch;
use crate::source::{manifest_id, Src};

/// 저장소 최상위의 목록 파일
const LIST_FILE: &str = "marketplace.json";

/// 목록의 플러그인 한 줄
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    pub version: String,
    /// 저장소 안 플러그인 폴더 — source 와 둘 중 하나만
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub path: String,
    /// 다른 저장소의 플러그인 (`github:owner/repo[/폴더]@ref`·`local:/절대경로@ref`) — path 와 둘 중 하나만
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub source: String,
    #[serde(default)]
    pub depends: Vec<String>,
    #[serde(default)]
    pub description: String,
    /// 이 플러그인이 필요로 하는 superlite 최소 판 (빈 값 = 제한 없음)
    #[serde(default)]
    pub min_superlite: String,
    /// 이전 판들 — 최신 줄의 minSuperlite 가 맞지 않을 때 고른다 (pick)
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub previous: Vec<Previous>,
    /// pick 이 고른 이전 판의 ref — 빈 값이면 최신 줄. 목록 파일·응답에 없다
    #[serde(skip)]
    at: String,
}

/// 목록 줄의 이전 판 하나
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Previous {
    pub version: String,
    /// 그 줄이 가리키는 저장소의 태그나 커밋 (github 은 40자 커밋)
    #[serde(rename = "ref")]
    pub r#ref: String,
    #[serde(default)]
    pub min_superlite: String,
    /// 그 판의 depends — 빼면 최신 줄의 것
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub depends: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct List {
    #[serde(default)]
    name: String,
    plugins: Vec<Entry>,
}

/// 목록 한 줄의 응답 — plugin.json 원문과, 설치할 수 없는 사유 (빈 값 = 설치할 수 있다)
#[derive(Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Listed {
    #[serde(flatten)]
    pub entry: Entry,
    /// 그 플러그인의 저장소 페이지 (source 가 github 일 때만, 아니면 빈 값 — 프론트는 목록 저장소의 url 을 쓴다)
    pub url: String,
    pub manifest: String,
    pub error: String,
    /// 이전 판을 골랐을 때 최신 판을 못 쓰는 사유 (빈 값 = 최신 판)
    #[serde(default)]
    pub newer: String,
}

/// GET /plugins/market/list 응답
#[derive(Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Market {
    pub name: String,
    pub repo: String,
    pub resolved: String,
    pub commit: String,
    pub url: String,
    pub plugins: Vec<Listed>,
    /// 저장소에서 읽은 시각 (ms)
    #[serde(default)]
    pub checked_at: u64,
    /// 캐시에서 준 목록이 다시 읽을 때가 지났는지 (list_cached) — 프론트는 이것을 보이고 있다가 새로 읽는다
    #[serde(default)]
    pub stale: bool,
}

/// 목록 캐시 파일 — config_dir()/plugin-list-cache.json. 마지막에 읽은 목록 하나를 그 주소·superlite 판과 함께 둔다
/// (판이 바뀌면 minSuperlite 판정이 달라지므로 버린다)
const CACHE_FILE: &str = "plugin-list-cache.json";

#[derive(Serialize, Deserialize)]
struct Cached {
    spec: String,
    superlite: String,
    market: Market,
}

/// 마켓플레이스 표기 → Src (path 는 빈 값). github·local 출처의 parse 를 그대로 쓰고, 저장소 하위 폴더는 받지 않는다 (목록은 최상위에 있다)
async fn parse_spec(spec: &str) -> Result<Src, String> {
    let t = spec.trim();
    let scheme = |p: &str| t.len() >= p.len() && t[..p.len()].eq_ignore_ascii_case(p);
    let (prefix, src) = if scheme("github:") {
        ("github", crate::github::parse_src(t)?)
    } else if scheme("local:") {
        ("local", crate::local::parse(t).await?)
    } else {
        return Err(format!("마켓플레이스를 읽지 못했다: {t} (github:owner/repo[@ref] 또는 local:/절대경로[@ref] 꼴)"));
    };
    if !src.path.is_empty() {
        return Err(format!("마켓플레이스는 저장소 최상위여야 한다: {t}"));
    }
    Ok(Src { repo: format!("{prefix}:{}", src.repo), r#ref: src.r#ref, path: String::new() })
}

/// 설치 인자 `<마켓플레이스>#<id>` → Src
pub async fn parse(q: &str) -> Result<Src, String> {
    let bad = || format!("마켓플레이스 출처를 읽지 못했다: {q} (<마켓플레이스>#<id> 꼴)");
    let (spec, id) = q.trim().rsplit_once('#').ok_or_else(bad)?;
    if !id_ok(id) {
        return Err(bad());
    }
    Ok(Src { path: id.to_string(), ..parse_spec(spec).await? })
}

/// 플러그인 id 글자 — 로더·설치 폴더와 같은 규칙 (source::manifest_id)
fn id_ok(id: &str) -> bool {
    manifest_id(&serde_json::json!({ "id": id }).to_string()).is_ok()
}

/// repo 칸 → (github 인지, 그 출처 안의 저장소 이름)
fn inner(repo: &str) -> Result<(bool, &str), String> {
    match repo.split_once(':') {
        Some(("github", r)) => Ok((true, r)),
        Some(("local", r)) => Ok((false, r)),
        _ => Err(format!("모르는 마켓플레이스: {repo}")),
    }
}

/// 자동 확인을 github 처럼 간격을 둘지 — local 은 git 한 번이라 매번 묻는다 (source::Kind::check_every_ms)
pub fn is_github(repo: &str) -> bool {
    matches!(inner(repo), Ok((true, _)))
}

/// 저장소의 ref → (받을 ref 이름, 커밋). 없는 저장소·ref 는 None
async fn repo_commit(src: &Src) -> Result<Option<(String, String)>, String> {
    let (github, repo) = inner(&src.repo)?;
    if github {
        crate::github::resolve(&fetch::client()?, repo, &src.r#ref).await
    } else {
        crate::local::resolve(&Src { repo: repo.to_string(), r#ref: src.r#ref.clone(), path: String::new() }).await
    }
}

/// 그 커밋의 파일 내용 — 없으면 None
async fn read_file(src: &Src, commit: &str, file: &str) -> Result<Option<String>, String> {
    let (github, repo) = inner(&src.repo)?;
    if github {
        crate::github::raw(&fetch::client()?, repo, commit, file).await
    } else {
        Ok(crate::local::show(repo, commit, file).await)
    }
}

/// 저장소 안 폴더 — 빈 조각·`.`·`..`·역슬래시·절대 경로 거부 (설치가 이 경로로 내려간다)
fn path_ok(p: &str) -> bool {
    !p.is_empty() && p.split('/').all(|c| !c.is_empty() && c != "." && c != ".." && !c.contains('\\'))
}

/// 목록 원문 → 줄들. 칸이 빠졌거나 id·path 가 쓸 수 없으면 목록 전체를 거부한다 (목록을 만든 사람이 바로 알게)
fn parse_list(text: &str) -> Result<List, String> {
    let list: List = serde_json::from_str(text).map_err(|e| format!("{LIST_FILE} 를 읽지 못했다: {e}"))?;
    for e in &list.plugins {
        if !id_ok(&e.id) {
            return Err(format!("{LIST_FILE} 의 id 를 쓸 수 없다: {}", e.id));
        }
        if e.source.is_empty() && !path_ok(&e.path) {
            return Err(format!("{LIST_FILE} 의 path 를 쓸 수 없다: {} ({})", e.path, e.id));
        }
        if !e.source.is_empty() && !e.path.is_empty() {
            return Err(format!("{LIST_FILE} 의 {} 에 path 와 source 가 함께 있다 (둘 중 하나만)", e.id));
        }
        if e.previous.iter().any(|p| p.version.trim().is_empty() || p.r#ref.trim().is_empty()) {
            return Err(format!("{LIST_FILE} 의 {} previous 에 version 이나 ref 가 빈 판이 있다", e.id));
        }
    }
    Ok(list)
}

async fn read_list(src: &Src, commit: &str) -> Result<List, String> {
    let text = read_file(src, commit, LIST_FILE).await?.ok_or_else(|| format!("{} 에 {LIST_FILE} 이 없다", src.repo))?;
    parse_list(&text)
}

/// 줄의 source → Src (repo 는 `github:owner/repo`·`local:/저장소 최상위`, path 는 그 안의 폴더). ref 가 없으면 거부
async fn parse_source(e: &Entry) -> Result<Src, String> {
    let t = e.source.trim();
    let scheme = |p: &str| t.len() >= p.len() && t[..p.len()].eq_ignore_ascii_case(p);
    let (prefix, src) = if scheme("github:") {
        ("github", crate::github::parse_src(t)?)
    } else if scheme("local:") {
        ("local", crate::local::parse(t).await?)
    } else {
        return Err(format!("{}: source 를 읽지 못했다: {t} (github:owner/repo[/폴더]@ref 또는 local:/절대경로@ref 꼴)", e.id));
    };
    if src.r#ref.is_empty() {
        return Err(format!("{}: source 에 @ref(태그나 커밋)가 없다: {t}", e.id));
    }
    Ok(Src { repo: format!("{prefix}:{}", src.repo), ..src })
}

/// 줄의 플러그인이 사는 곳과 그 커밋 — path 줄은 목록 저장소의 그 커밋, source 줄은 그 저장소의 ref 를 푼 커밋. pick 이 이전 판을 골랐으면
/// 같은 저장소의 그 판 ref 를 푼 커밋
async fn origin(market: &Src, commit: &str, e: &Entry) -> Result<(Src, String), String> {
    let o = if e.source.is_empty() {
        let o = Src { repo: market.repo.clone(), r#ref: market.r#ref.clone(), path: e.path.clone() };
        if e.at.is_empty() {
            return Ok((o, commit.to_string()));
        }
        o
    } else {
        parse_source(e).await?
    };
    let o = if e.at.is_empty() { o } else { Src { r#ref: e.at.clone(), ..o } };
    let (_, c) = repo_commit(&o).await?.ok_or_else(|| format!("{}: {}@{} 를 찾지 못했다 (없거나 비공개 저장소, 또는 없는 ref)", e.id, o.repo, o.r#ref))?;
    Ok((o, c))
}

/// 그 커밋의 목록에서 id 의 줄과, 받은 archive 안에서 내려갈 폴더 (source::work)
pub async fn folder(src: &Src, commit: &str) -> Result<(Entry, String), String> {
    let e = entry(src, commit).await?;
    let path = if e.source.is_empty() { e.path.clone() } else { parse_source(&e).await?.path };
    Ok((e, path))
}

/// major.minor.patch — 꼴이 아니면 None
fn numbers(v: &str) -> Option<[u64; 3]> {
    let mut it = v.trim().splitn(3, '.');
    let (a, b, c) = (it.next()?, it.next()?, it.next()?);
    let end = c.find(|ch: char| !ch.is_ascii_digit()).unwrap_or(c.len());
    Some([a.parse().ok()?, b.parse().ok()?, c[..end].parse().ok()?])
}

/// superlite 판이 최소 판보다 낮을 때의 사유 — 사용자에게 그대로 보인다. 판을 읽지 못하면 막지 않는다
fn too_old(min_superlite: &str, superlite: &str) -> Option<String> {
    let (min, cur) = (numbers(min_superlite)?, numbers(superlite)?);
    (cur < min).then(|| format!("Requires superlite {min_superlite} (this is {superlite})"))
}

/// 이 superlite 에 맞는 판 — 최신 줄이 맞으면 그대로, 아니면 previous 중 맞는 가장 높은 판으로 바꾼 줄. 맞는 판이 없으면 최신 줄의 사유
fn pick(e: Entry, superlite: &str) -> Result<Entry, String> {
    let Some(why) = too_old(&e.min_superlite, superlite) else { return Ok(e) };
    let best = e.previous.iter().filter(|p| too_old(&p.min_superlite, superlite).is_none()).max_by_key(|p| numbers(&p.version).unwrap_or_default());
    let Some(p) = best.cloned() else { return Err(why) };
    Ok(Entry { version: p.version, min_superlite: p.min_superlite, depends: p.depends.unwrap_or_else(|| e.depends.clone()), at: p.r#ref, ..e })
}

/// 목록 줄과 plugin.json 이 어긋난 사유 — id·version·depends. 어긋난 채 설치하면 Update 가 영영 사라지지 않거나 다른 플러그인이 놓인다
pub fn mismatch(e: &Entry, manifest: &str) -> Option<String> {
    let Ok(m) = serde_json::from_str::<Value>(manifest) else {
        return Some(format!("{}: plugin.json 을 읽지 못했다", e.id));
    };
    let text = |k: &str| m.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    if text("id") != e.id {
        return Some(format!("목록의 id({}) 와 plugin.json 의 id({}) 가 다르다", e.id, text("id")));
    }
    if text("version") != e.version {
        return Some(format!("{}: 목록의 version({}) 과 plugin.json 의 version({}) 이 다르다", e.id, e.version, text("version")));
    }
    // depends 항목은 "id" 또는 "id>=1.2.3" — 목록은 plugin.json 의 것을 그대로 옮겨 적는다 (공백만 무시)
    let norm = |s: &str| s.split_whitespace().collect::<String>();
    let mut had: Vec<String> = m.get("depends").and_then(Value::as_array).map_or(Vec::new(), |a| a.iter().filter_map(|v| v.as_str().map(norm)).collect());
    let mut want: Vec<String> = e.depends.iter().map(|d| norm(d)).collect();
    had.sort();
    want.sort();
    (had != want).then(|| format!("{}: 목록의 depends({}) 와 plugin.json 의 depends({}) 가 다르다", e.id, want.join(", "), had.join(", ")))
}

/// 그 커밋의 목록에서 id 의 줄 (pick 이 고른 판) — 없거나 맞는 판이 없으면 사유
async fn entry(src: &Src, commit: &str) -> Result<Entry, String> {
    let list = read_list(src, commit).await?;
    let e = list.plugins.into_iter().find(|e| e.id == src.path).ok_or_else(|| format!("{} 의 {LIST_FILE} 에 {} 이 없다", src.repo, src.path))?;
    pick(e, superlite_common::VERSION)
}

/// id → (목록의 version, 커밋). 저장소·ref 가 없으면 None, 목록에 없거나 superlite 가 낮으면 사유 — 확인은 이 사유를 checkError 로 남겨 Update 를 띄우지 않는다
pub async fn resolve(src: &Src) -> Result<Option<(String, String)>, String> {
    let Some((_, commit)) = repo_commit(src).await? else { return Ok(None) };
    let e = entry(src, &commit).await?;
    Ok(Some((e.version, commit)))
}

/// 그 줄의 플러그인이 사는 저장소 전체를 zip 으로 — 최상위 폴더 하나 아래에 저장소 내용 (source::work 가 folder 로 내려간다).
/// commit 은 목록 저장소의 커밋이다 — source 줄이면 그 커밋의 목록이 적은 ref 를 받는다
pub async fn archive(src: &Src, commit: &str, zip: &Path, tx: &Sender<String>) -> Result<(), String> {
    let e = entry(src, commit).await?;
    let (o, c) = origin(src, commit, &e).await?;
    let (github, repo) = inner(&o.repo)?;
    if github {
        fetch::download(&fetch::client()?, &crate::github::archive_url(repo, &c), zip, tx).await.map(|_| ())
    } else {
        crate::local::archive(&Src { repo: repo.to_string(), r#ref: o.r#ref.clone(), path: String::new() }, &c, zip, tx).await
    }
}

/// github 저장소 페이지 — local 은 빈 값
fn page(repo: &str) -> String {
    match inner(repo) {
        Ok((true, r)) => format!("https://github.com/{r}"),
        _ => String::new(),
    }
}

/// 마켓플레이스의 플러그인 목록 — 줄마다 그 커밋의 plugin.json 을 읽어 함께 준다. 어긋남·superlite 판 미달은 그 줄의 error 로
async fn list(spec: &str) -> Result<Market, String> {
    let src = parse_spec(spec).await?;
    let (resolved, commit) = repo_commit(&src).await?.ok_or_else(|| format!("{} 를 찾지 못했다 (없거나 비공개 저장소, 또는 없는 ref)", spec.trim()))?;
    let list = read_list(&src, &commit).await?;
    let mut plugins = Vec::with_capacity(list.plugins.len());
    for raw in list.plugins {
        // 맞는 판이 없으면 최신 줄을 보이고 사유를 남긴다. 이전 판을 골랐으면 최신 판을 못 쓰는 사유를 newer 로
        let (entry, blocked) = match pick(raw.clone(), superlite_common::VERSION) {
            Ok(e) => (e, None),
            Err(why) => (raw.clone(), Some(why)),
        };
        let newer = if entry.at.is_empty() { String::new() } else { format!("Latest {} requires superlite {}", raw.version, raw.min_superlite) };
        // source 줄의 저장소를 못 찾으면 그 줄만 사유로 남긴다 (목록 전체는 보인다)
        let (manifest, error, url) = match origin(&src, &commit, &entry).await {
            Err(why) => (None, why, String::new()),
            Ok((o, c)) => {
                let file = if o.path.is_empty() { "plugin.json".to_string() } else { format!("{}/plugin.json", o.path) };
                let manifest = read_file(&o, &c, &file).await?;
                let error = match &manifest {
                    None => format!("{}: plugin.json 이 없다 ({file})", entry.id),
                    Some(m) => mismatch(&entry, m).or(blocked).unwrap_or_default(),
                };
                (manifest, error, if entry.source.is_empty() { String::new() } else { page(&o.repo) })
            }
        };
        plugins.push(Listed { entry, url, manifest: manifest.unwrap_or_default(), error, newer });
    }
    let url = page(&src.repo);
    Ok(Market { name: list.name, repo: src.repo, resolved, commit, url, plugins, checked_at: 0, stale: false })
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

fn cache_path() -> Option<std::path::PathBuf> {
    superlite_common::config_dir().map(|d| d.join(CACHE_FILE))
}

/// 목록 — cached 면 캐시에 같은 주소·같은 superlite 판의 목록이 있을 때 그것을 바로 주고 stale 에 다시 읽을 때인지를 적는다. 다시 읽는 간격은
/// 설치본 업데이트 확인과 같다 (source::Kind::check_every_ms — github 6시간, local 매번). 캐시가 없거나 cached 가 아니면 저장소에서 읽고 캐시를
/// 갈아 끼운다 (사용자 지시 2026-11-07 — 한 번 받아 두고 주기적으로 갱신, 받는 동안에도 지난 목록을 보인다)
pub async fn list_cached(spec: &str, cached: bool) -> Result<Market, String> {
    let spec = spec.trim();
    let path = cache_path();
    if cached {
        let hit = path.as_ref().and_then(|p| std::fs::read_to_string(p).ok()).and_then(|t| serde_json::from_str::<Cached>(&t).ok());
        if let Some(c) = hit.filter(|c| c.spec == spec && c.superlite == superlite_common::VERSION) {
            let mut m = c.market;
            m.stale = now_ms().saturating_sub(m.checked_at) >= crate::source::Kind::Market.check_every_ms(&m.repo);
            return Ok(m);
        }
    }
    let mut m = list(spec).await?;
    m.checked_at = now_ms();
    if let Some(p) = path {
        let c = Cached { spec: spec.to_string(), superlite: superlite_common::VERSION.to_string(), market: m };
        if let Ok(t) = serde_json::to_string(&c) {
            if let Some(d) = p.parent() {
                let _ = std::fs::create_dir_all(d);
            }
            let _ = std::fs::write(&p, t); // 캐시는 못 써도 목록은 준다
        }
        m = c.market;
    }
    Ok(m)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(min: &str) -> Entry {
        Entry { id: "p".into(), version: "1.0.0".into(), path: "p".into(), source: String::new(), depends: vec!["a".into(), "b".into()], description: String::new(), min_superlite: min.into(), previous: Vec::new(), at: String::new() }
    }

    #[test]
    fn list_rejects_paths_that_leave_the_repo() {
        let with = |path: &str| format!(r#"{{"plugins":[{{"id":"p","version":"1.0.0","path":"{path}"}}]}}"#);
        assert_eq!(parse_list(&with("plugins/p")).unwrap().plugins[0].path, "plugins/p");
        for bad in ["", ".", "..", "../x", "a/../b", "/abs", "a//b", "a\\\\b"] {
            assert!(parse_list(&with(bad)).is_err(), "{bad:?} 는 거부");
        }
        assert!(parse_list(r#"{"plugins":[{"id":"../p","version":"1","path":"p"}]}"#).is_err());
        assert!(parse_list(r#"{"plugins":[{"id":"p","path":"p"}]}"#).is_err(), "version 은 필수");
    }

    #[test]
    fn mismatch_compares_id_version_and_depends() {
        let e = line("");
        assert_eq!(mismatch(&e, r#"{"id":"p","version":"1.0.0","depends":["b","a"]}"#), None, "depends 순서는 보지 않는다");
        assert!(mismatch(&e, r#"{"id":"q","version":"1.0.0","depends":["a","b"]}"#).is_some());
        assert!(mismatch(&e, r#"{"id":"p","version":"1.0.1","depends":["a","b"]}"#).is_some());
        assert!(mismatch(&e, r#"{"id":"p","version":"1.0.0","depends":["a"]}"#).is_some());
        let v = Entry { depends: vec!["a >= 1.2.0".into()], ..line("") };
        assert_eq!(mismatch(&v, r#"{"id":"p","version":"1.0.0","depends":["a>=1.2.0"]}"#), None, "공백은 보지 않는다");
        assert!(mismatch(&v, r#"{"id":"p","version":"1.0.0","depends":["a"]}"#).is_some(), "최소 버전도 같아야 한다");
        assert!(mismatch(&e, "nope").is_some());
    }

    #[test]
    fn too_old_compares_numbers() {
        assert_eq!(too_old("0.21.0", "0.20.2").as_deref(), Some("Requires superlite 0.21.0 (this is 0.20.2)"));
        assert_eq!(too_old("0.9.0", "0.20.2"), None, "문자열이 아니라 숫자로 비교한다");
        assert_eq!(too_old("0.20.2", "0.20.2"), None);
        assert_eq!(too_old("", "0.20.2"), None, "적지 않으면 막지 않는다");
        assert_eq!(too_old("next", "0.20.2"), None, "읽지 못하면 막지 않는다");
    }

    #[test]
    fn pick_falls_back_to_the_highest_previous_that_fits() {
        let prev = |v: &str, r: &str, min: &str, dep: Option<&[&str]>| Previous { version: v.into(), r#ref: r.into(), min_superlite: min.into(), depends: dep.map(|d| d.iter().map(|s| s.to_string()).collect()) };
        let e = Entry { previous: vec![prev("0.8.0", "v0.8.0", "0.19.0", None), prev("0.9.0", "v0.9.0", "0.20.0", Some(&["a"])), prev("0.9.5", "v0.9.5", "0.21.0", None)], ..line("0.21.0") };
        let p = pick(e.clone(), "0.20.2").unwrap();
        assert_eq!((p.version.as_str(), p.at.as_str(), p.depends.clone()), ("0.9.0", "v0.9.0", vec!["a".to_string()]), "맞는 것 중 가장 높은 판, depends 는 그 판의 것");
        assert_eq!(pick(e.clone(), "0.19.5").unwrap().depends, vec!["a".to_string(), "b".to_string()], "depends 를 빼면 최신 줄의 것");
        assert_eq!(pick(e.clone(), "0.21.0").unwrap().at, "", "최신 줄이 맞으면 그대로");
        assert_eq!(pick(e, "0.18.0").unwrap_err(), "Requires superlite 0.21.0 (this is 0.18.0)", "맞는 판이 없으면 최신 줄의 사유");
        assert!(parse_list(r#"{"plugins":[{"id":"p","version":"1","path":"p","previous":[{"version":"0.9","ref":""}]}]}"#).is_err(), "ref 없는 이전 판");
    }

    /// 플러그인 둘이 든 임시 저장소 — p 의 version 만 올려도 q 의 resolve 는 그대로다
    #[tokio::test]
    async fn local_marketplace_versions_are_per_plugin() {
        let b = std::env::temp_dir().join(format!("superlite-market-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&b);
        std::fs::create_dir_all(&b).unwrap();
        let run = |args: &[&str]| {
            let ok = std::process::Command::new("git").arg("-C").arg(&b).args(args).output().unwrap().status.success();
            assert!(ok, "git {args:?}");
        };
        let write = |pv: &str| {
            for (id, v) in [("p", pv), ("q", "1.0.0")] {
                std::fs::create_dir_all(b.join(id)).unwrap();
                std::fs::write(b.join(id).join("plugin.json"), format!(r#"{{"id":"{id}","version":"{v}","main":"main.js"}}"#)).unwrap();
            }
            std::fs::write(b.join(LIST_FILE), format!(r#"{{"name":"t","plugins":[{{"id":"p","version":"{pv}","path":"p"}},{{"id":"q","version":"1.0.0","path":"q"}}]}}"#)).unwrap();
            run(&["add", "."]);
            run(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", pv]);
        };
        run(&["init", "-q", "-b", "main"]);
        write("1.0.0");
        let spec = format!("local:{}", b.display());
        let (p, q) = (parse(&format!("{spec}#p")).await.unwrap(), parse(&format!("{spec}#q")).await.unwrap());
        assert_eq!(resolve(&p).await.unwrap().unwrap().0, "1.0.0");
        write("1.1.0");
        assert_eq!(resolve(&p).await.unwrap().unwrap().0, "1.1.0");
        assert_eq!(resolve(&q).await.unwrap().unwrap().0, "1.0.0", "다른 플러그인의 판은 그대로");
        let m = list(&spec).await.unwrap();
        assert_eq!(m.plugins.len(), 2);
        assert!(m.plugins.iter().all(|l| l.error.is_empty() && !l.manifest.is_empty()));
        assert!(resolve(&Src { path: "none".into(), ..parse(&format!("{spec}#p")).await.unwrap() }).await.is_err(), "목록에 없는 id");
        assert!(parse_spec("remote:/x").await.is_err(), "github·local 만");
        std::fs::remove_dir_all(&b).ok();
    }

    /// 다른 저장소를 가리키는 줄 — 목록은 그 저장소의 ref 에서 plugin.json 을 읽고, 받기는 그 저장소 전체를 받아 폴더로 내려간다
    #[tokio::test]
    async fn source_line_points_to_another_repo() {
        let root = std::env::temp_dir().join(format!("superlite-market-src-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (m, x) = (root.join("m"), root.join("x"));
        let git = |dir: &Path, args: &[&str]| {
            let ok = std::process::Command::new("git").arg("-C").arg(dir).args(args).output().unwrap().status.success();
            assert!(ok, "git {args:?}");
        };
        let commit = |dir: &Path, msg: &str| {
            git(dir, &["add", "."]);
            git(dir, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", msg]);
        };
        std::fs::create_dir_all(x.join("plugin")).unwrap();
        git(&x, &["init", "-q", "-b", "main"]);
        std::fs::write(x.join("plugin/plugin.json"), r#"{"id":"x","version":"2.0.0","main":"main.js"}"#).unwrap();
        commit(&x, "2.0.0");
        git(&x, &["tag", "v2.0.0"]);
        std::fs::write(x.join("plugin/plugin.json"), r#"{"id":"x","version":"3.0.0","main":"main.js"}"#).unwrap();
        commit(&x, "3.0.0"); // 태그 뒤 커밋 — 목록이 ref 를 고치기 전에는 받지 않는다
        std::fs::create_dir_all(&m).unwrap();
        git(&m, &["init", "-q", "-b", "main"]);
        let xs = format!("local:{}", x.join("plugin").display());
        std::fs::write(
            m.join(LIST_FILE),
            format!(r#"{{"plugins":[{{"id":"x","version":"2.0.0","source":"{xs}@v2.0.0"}},{{"id":"y","version":"1.0.0","source":"{xs}"}},{{"id":"z","version":"1.0.0","source":"{xs}@nope"}}]}}"#),
        )
        .unwrap();
        commit(&m, "list");
        let spec = format!("local:{}", m.display());
        let l = list(&spec).await.unwrap();
        let row = |id: &str| l.plugins.iter().find(|p| p.entry.id == id).unwrap();
        assert_eq!(row("x").error, "", "태그의 plugin.json 과 맞는다");
        assert!(row("x").manifest.contains("2.0.0"));
        assert!(row("y").error.contains("@ref"), "ref 없는 source 는 그 줄만 막는다: {}", row("y").error);
        assert!(row("z").error.contains("찾지 못했다"), "없는 ref: {}", row("z").error);
        let src = parse(&format!("{spec}#x")).await.unwrap();
        let (v, c) = resolve(&src).await.unwrap().unwrap();
        assert_eq!(v, "2.0.0");
        let (_, sub) = folder(&src, &c).await.unwrap();
        assert_eq!(sub, "plugin", "그 저장소 안의 폴더로 내려간다");
        assert!(parse_list(r#"{"plugins":[{"id":"p","version":"1","path":"p","source":"github:a/b@v1"}]}"#).is_err(), "path 와 source 는 둘 중 하나");
        assert!(parse_list(r#"{"plugins":[{"id":"p","version":"1"}]}"#).is_err(), "둘 다 없으면 거부");

        // 최신 판이 더 높은 superlite 를 요구하면 이전 판 — path 줄은 목록 저장소의 그 ref, source 줄은 그 저장소의 그 ref
        std::fs::create_dir_all(m.join("q")).unwrap();
        std::fs::write(m.join("q/plugin.json"), r#"{"id":"q","version":"1.0.0","main":"main.js"}"#).unwrap();
        commit(&m, "q 1.0.0");
        git(&m, &["tag", "q-1.0.0"]);
        std::fs::write(m.join("q/plugin.json"), r#"{"id":"q","version":"2.0.0","main":"main.js"}"#).unwrap();
        std::fs::create_dir_all(m.join("n")).unwrap();
        std::fs::write(m.join("n/plugin.json"), r#"{"id":"n","version":"1.0.0","main":"main.js"}"#).unwrap();
        std::fs::write(
            m.join(LIST_FILE),
            format!(
                r#"{{"plugins":[{{"id":"q","version":"2.0.0","path":"q","minSuperlite":"999.0.0","previous":[{{"version":"1.0.0","ref":"q-1.0.0"}}]}},{{"id":"x","version":"3.0.0","source":"{xs}@main","minSuperlite":"999.0.0","previous":[{{"version":"2.0.0","ref":"v2.0.0"}}]}},{{"id":"n","version":"1.0.0","path":"n","minSuperlite":"999.0.0"}}]}}"#
            ),
        )
        .unwrap();
        commit(&m, "need newer superlite");
        let l = list(&spec).await.unwrap();
        let row = |id: &str| l.plugins.iter().find(|p| p.entry.id == id).unwrap();
        for (id, v) in [("q", "1.0.0"), ("x", "2.0.0")] {
            assert_eq!((row(id).entry.version.as_str(), row(id).error.as_str()), (v, ""), "{id} 는 이전 판");
            assert!(row(id).manifest.contains(v) && row(id).newer.contains("999.0.0"), "{id}: {} / {}", row(id).manifest, row(id).newer);
        }
        assert!(row("n").error.starts_with("Requires superlite 999.0.0"), "이전 판이 없으면 막는다: {}", row("n").error);
        for (id, v, sub) in [("q", "1.0.0", "q"), ("x", "2.0.0", "plugin")] {
            let src = parse(&format!("{spec}#{id}")).await.unwrap();
            let (got, c) = resolve(&src).await.unwrap().unwrap();
            assert_eq!(got, v, "{id}: 업데이트 확인도 같은 판");
            let (e, s) = folder(&src, &c).await.unwrap();
            assert_eq!((e.version.as_str(), s.as_str()), (v, sub));
            let (o, oc) = origin(&src, &c, &e).await.unwrap();
            assert_eq!(read_file(&o, &oc, &format!("{sub}/plugin.json")).await.unwrap().is_some_and(|t| t.contains(v)), true, "{id}: 받는 커밋이 그 판");
        }
        assert!(resolve(&parse(&format!("{spec}#n")).await.unwrap()).await.unwrap_err().starts_with("Requires superlite"));
        std::fs::remove_dir_all(&root).ok();
    }
}
