//! 외부 출처 플러그인 설치 공통 (ticket plugin-github-install, plugin-local-source-install, plugin-remote-source-install) — 출처의 소스
//! 폴더를 zip 으로 받아 `config_dir()/plugins/<id>/` 에 둔다. id 는 받은 plugin.json 의 id 다. 빌드·의존성 설치는 없다 — node_modules
//! 없이 도는 플러그인만 대상이다. 출처는 Kind 하나씩이다: github(github.rs — HTTP 만, git 을 실행하지 않는다), local(local.rs — 호스트
//! git 저장소의 커밋, relay 가 git 을 실행한다), remote(remote.rs — ssh 원격 git 저장소의 커밋, 원격에서 git 을 실행한다). 다른
//! 출처는 Kind 와 모듈 하나를 더한다 (프론트 model/pluginSources 와 짝, relay 경로 `/plugins/<출처>/lookup·install·update·check`). market(market.rs —
//! 저장소의 목록 파일, ticket plugin-marketplace-source)도 그렇게 더했다.
//!
//! 받은 출처(source·repo·ref·path·받은 ref·커밋·설치한 최상위 항목)는 설치본 안 출처 기록(conf::SOURCE_RECORD)에 적는다. 업데이트는
//! 같은 ref 를 다시 해석해 커밋이 바뀌었을 때만 받고, 지난 설치가 놓지 않은 최상위 항목(플러그인이 만든 bin/·.fetch/ 등)은 새
//! 설치본으로 옮겨 남긴다. 새 버전 확인은 출처마다의 간격 안이면 기록을 그대로 돌려준다 — 사용자가 요청한 확인(force)만 예외 (사용자
//! 결정 2026-10-05).

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::mpsc::Sender;

use crate::conf::SOURCE_RECORD;
use crate::fetch;

/// 받는 동안의 임시 폴더 (plugins/ 아래 — 놓을 때 같은 파일 시스템 안의 rename 이 되게. plugin.json 이 없어 로더 목록에 안 든다)
const TMP: &str = ".source-install";

/// 출처 종류 — 기록의 source 값이자 relay 경로 `/plugins/<이름>/…`
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    Github,
    Local,
    Remote,
    /// 저장소의 목록 파일(marketplace.json) — market.rs. 업데이트 판정이 커밋이 아니라 목록의 version 이다 (ticket plugin-marketplace-source)
    Market,
}

impl Kind {
    pub fn from_name(s: &str) -> Option<Kind> {
        match s {
            "github" => Some(Kind::Github),
            "local" => Some(Kind::Local),
            "remote" => Some(Kind::Remote),
            "market" => Some(Kind::Market),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Kind::Github => "github",
            Kind::Local => "local",
            Kind::Remote => "remote",
            Kind::Market => "market",
        }
    }

    /// 자동 확인 간격 — github 는 6시간(과도한 확인을 막는다, 사용자 결정 2026-10-05), local 은 호스트 git 한 번이라 매번, remote 는
    /// ssh 왕복이지만 원격 체크아웃의 커밋을 바로 보려고 매번 (사용자 결정 2026-10-09). market 은 그 저장소의 출처를 따른다
    pub(crate) fn check_every_ms(self, repo: &str) -> u64 {
        match self {
            Kind::Github => 6 * 3600 * 1000,
            Kind::Local | Kind::Remote => 0,
            Kind::Market if crate::market::is_github(repo) => 6 * 3600 * 1000,
            Kind::Market => 0,
        }
    }

    /// 설치 인자(검색어) → Src
    pub async fn parse(self, q: &str) -> Result<Src, String> {
        match self {
            Kind::Github => crate::github::parse_src(q),
            Kind::Local => crate::local::parse(q).await,
            Kind::Remote => crate::remote::parse(q).await,
            Kind::Market => crate::market::parse(q).await,
        }
    }

    /// ref → (받을 ref 이름, 커밋). 없는 repo·ref 는 None
    async fn resolve(self, src: &Src) -> Result<Option<(String, String)>, String> {
        match self {
            Kind::Github => crate::github::resolve(&fetch::client()?, &src.repo, &src.r#ref).await,
            Kind::Local => crate::local::resolve(src).await,
            Kind::Remote => crate::remote::resolve(src).await,
            Kind::Market => crate::market::resolve(src).await,
        }
    }

    /// 그 커밋의 소스를 zip 파일로 — 최상위 폴더 하나 아래에 저장소 내용 (path 는 그 안에서 내려간다)
    async fn archive(self, src: &Src, commit: &str, zip: &Path, tx: &Sender<String>) -> Result<(), String> {
        match self {
            Kind::Github => fetch::download(&fetch::client()?, &crate::github::archive_url(&src.repo, commit), zip, tx).await.map(|_| ()),
            Kind::Local => crate::local::archive(src, commit, zip, tx).await,
            Kind::Remote => crate::remote::archive(src, commit, zip, tx).await,
            Kind::Market => crate::market::archive(src, commit, zip, tx).await,
        }
    }

    pub async fn lookup(self, q: &str) -> Result<Option<Found>, String> {
        match self {
            Kind::Github => crate::github::lookup(q).await,
            Kind::Local => crate::local::lookup(q).await,
            Kind::Remote => crate::remote::lookup(q).await,
            Kind::Market => Ok(None), // 검색어로 조회하지 않는다 — 프론트가 목록(market::list)을 통째로 받아 거른다
        }
    }
}

/// 출처 — repo(출처 안 저장소: github 는 owner/name, local 은 git 저장소 최상위 절대 경로, remote 는 `ssh://<host>/<저장소 최상위>`),
/// ref(빈 값 = 출처의 기본 규칙), path(저장소 안 플러그인 폴더, 빈 값 = 최상위)
#[derive(Debug, PartialEq)]
pub struct Src {
    pub repo: String,
    pub r#ref: String,
    pub path: String,
}

/// 사람이 읽는 출처 — repo[/path][@ref]
fn show(src: &Src) -> String {
    let path = if src.path.is_empty() { String::new() } else { format!("/{}", src.path) };
    let at = if src.r#ref.is_empty() { String::new() } else { format!("@{}", src.r#ref) };
    format!("{}{path}{at}", src.repo)
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Latest {
    pub resolved: String,
    pub commit: String,
}

/// 출처 기록(conf::SOURCE_RECORD)의 내용 — GET /plugins 항목의 source 로 프론트에 그대로 간다. 출처 공통 칸은 source·resolved·
/// checkedAt·checkError (프론트 SourceRecord). repo 는 출처 안 저장소 — github 는 owner/name, local 은 git 저장소 최상위 절대 경로,
/// remote 는 `ssh://<host>/<저장소 최상위>` (Update·확인이 설치한 호스트로 간다)
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub source: String,
    pub repo: String,
    /// 사용자가 적은 ref — 업데이트·확인이 다시 해석한다
    #[serde(rename = "ref", default)]
    pub r#ref: String,
    #[serde(default)]
    pub path: String,
    /// 받은 ref 이름 (태그·브랜치, local 의 HEAD 는 그 브랜치 이름)
    pub resolved: String,
    pub commit: String,
    /// 이 설치가 놓은 최상위 항목 — 다음 업데이트가 이것만 갈아 끼운다
    #[serde(default)]
    pub files: Vec<String>,
    #[serde(default)]
    pub installed_at: u64,
    #[serde(default)]
    pub checked_at: u64,
    /// 마지막 확인에서 본 최신 — commit 과 다르면 업데이트가 있다
    #[serde(default)]
    pub latest: Option<Latest>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check_error: Option<String>,
}

/// 설치본의 출처 기록 — 없거나 깨졌거나 모르는 출처면 None
pub fn read_record(dir: &Path) -> Option<Record> {
    parse_record(&std::fs::read_to_string(dir.join(SOURCE_RECORD)).ok()?)
}

/// 출처 기록 원문 → 기록. 깨졌거나 모르는 출처면 None (원격 설치본의 기록은 rplugins 가 ssh 로 읽어 넘긴다)
pub fn parse_record(text: &str) -> Option<Record> {
    let r: Record = serde_json::from_str(text).ok()?;
    Kind::from_name(&r.source).map(|_| r)
}

fn write_record(dir: &Path, rec: &Record) -> Result<(), String> {
    let p = dir.join(SOURCE_RECORD);
    std::fs::write(&p, serde_json::to_string_pretty(rec).unwrap()).map_err(|e| format!("{}: {e}", p.display()))
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

pub(crate) fn name_ok(s: &str) -> bool {
    !s.is_empty() && s != "." && s != ".." && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// ref(브랜치·태그·커밋) 글자 — 영숫자·-·_·.·/·+, `..`·선행 `/`·`-`·끝 `/` 거부 (git 인자·URL 경로로 그대로 쓴다)
pub(crate) fn ref_ok(r: &str) -> bool {
    r.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/' | '+'))
        && !r.contains("..")
        && !r.starts_with(['/', '-'])
        && !r.ends_with('/')
}

/// resolve 의 None 을 사람이 읽는 사유로 (설치·업데이트·확인)
async fn resolve_or_err(kind: Kind, src: &Src) -> Result<(String, String), String> {
    kind.resolve(src).await?.ok_or_else(|| match kind {
        Kind::Github => format!("{} 를 찾지 못했다 (없거나 비공개 repo, 또는 없는 ref)", show(src)),
        Kind::Local | Kind::Remote => format!("{} 를 찾지 못했다 (없는 ref)", show(src)),
        Kind::Market => format!("{} 를 찾지 못했다 (없거나 비공개 저장소, 또는 없는 ref)", show(src)),
    })
}

/// 검색 결과 하나 (GET /plugins/<출처>/lookup) — 그대로 install 의 src 로 돌려줄 수 있는 출처와 plugin.json 원문·설명·페이지 주소
/// (페이지가 없는 출처는 빈 문자열)
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Found {
    /// install 에 넘길 출처 — 그 출처의 parse 가 읽는 꼴
    pub src: String,
    pub repo: String,
    /// 저장소 안 플러그인 폴더 — 설치본 기록의 repo·path 와 같으면 같은 플러그인의 다른 버전이다 (install 이 플러그인이 만든 파일을 남긴다)
    pub path: String,
    pub resolved: String,
    pub commit: String,
    pub manifest: String,
    pub description: String,
    pub url: String,
}

/// 설치·업데이트는 한 번에 하나 (임시 폴더가 하나다)
static RUNNING: AtomicBool = AtomicBool::new(false);

pub struct Op;

impl Drop for Op {
    fn drop(&mut self) {
        RUNNING.store(false, Ordering::SeqCst);
    }
}

pub fn begin_op() -> Option<Op> {
    RUNNING.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).ok().map(|_| Op)
}

/// 설치본 폴더 이름(= id) → 경로. 구분자·`..`·선행 `.` 거부
pub fn installed_dir(name: &str) -> Result<PathBuf, String> {
    if !name_ok(name) || name.starts_with('.') {
        return Err(format!("잘못된 플러그인 폴더 이름: {name}"));
    }
    Ok(crate::conf::plugins_dir().ok_or("설정 폴더 없음")?.join(name))
}

/// 설치 자리 — 이 PC 의 설치 폴더 또는 원격 머신의 설치 폴더 (ticket plugin-placement-local-remote — workspace 플러그인은 세션
/// 머신에 설치된다). 원격이어도 받기·풀기는 이 PC 의 relay 가 하고 rplugins::place 가 tar 로 넘긴다 (소스는 작고, local 출처는 이 PC 에만 있다)
#[derive(Clone, Debug, PartialEq)]
pub enum Target {
    Here,
    Remote(String),
}

pub enum Job {
    Install(Kind, Src, Target),
    /// 설치본 폴더 이름·그 기록·폴더 자리 (핸들러가 시작 전에 잡는다)
    Update(Kind, String, Record, fetch::Claim, Target),
}

/// 그 출처의 설치본 기록 — 없거나 다른 출처면 사유
fn record_of(kind: Kind, dir: &Path, name: &str) -> Result<Record, String> {
    read_record(dir).filter(|r| r.source == kind.name()).ok_or_else(|| format!("{} 설치본이 아니다: {name}", kind.name()))
}

/// 업데이트 시작 전 검사 — 그 출처의 기록이 있어야 하고 폴더 자리를 잡는다(받기 중이면 거부)
pub async fn begin_update(kind: Kind, name: &str, target: Target) -> Result<Job, String> {
    let busy = || format!("{name} 폴더를 다른 작업(받기·제거)이 쓰는 중입니다. 끝난 뒤 다시 시도하세요");
    let (rec, claim) = match &target {
        Target::Here => {
            let dir = installed_dir(name)?;
            (record_of(kind, &dir, name)?, fetch::claim(&dir).ok_or_else(busy)?)
        }
        Target::Remote(host) => {
            let rec = crate::rplugins::record_of(host, kind, name).await?;
            (rec, fetch::claim(&crate::rplugins::spot(host, name)).ok_or_else(busy)?)
        }
    };
    Ok(Job::Update(kind, name.to_string(), rec, claim, target))
}

/// 같은 id 의 설치본 r 이 이 출처·repo·path 의 것인지 — 아니면 덮지 않는다 (동봉·수동 설치본·다른 출처)
fn same_place(kind: Kind, src: &Src, id: &str, r: &Record) -> Result<(), String> {
    if r.source != kind.name() || !r.repo.eq_ignore_ascii_case(&src.repo) || r.path != src.path {
        return Err(format!("{id} 는 이미 다른 출처({}:{})에서 설치되었습니다. 제거한 뒤 다시 설치하세요", r.source, r.repo));
    }
    Ok(())
}

/// 설치·업데이트 한 건 — 진행 줄 뒤 마지막 줄 {"ok":true,"id","resolved","commit"(,"unchanged":true)} 또는 {"error"}
pub async fn run(_op: Op, job: Job, tx: Sender<String>) {
    let tmp = crate::conf::plugins_dir().map(|d| d.join(TMP));
    let res = match tmp.as_deref() {
        Some(tmp) => work(job, tmp, &tx).await,
        None => Err("설정 폴더 없음".to_string()),
    };
    if let Some(tmp) = &tmp {
        let _ = std::fs::remove_dir_all(tmp);
    }
    let last = match res {
        Ok(mut v) => {
            v["ok"] = json!(true);
            v
        }
        Err(e) => {
            eprintln!("backend: 플러그인 설치 실패: {e}");
            json!({ "error": e })
        }
    };
    let _ = tx.send(format!("{last}\n")).await;
}

async fn work(job: Job, tmp: &Path, tx: &Sender<String>) -> Result<Value, String> {
    let (kind, src, prev, mut claim, at) = match job {
        Job::Install(kind, src, at) => (kind, src, None, None, at),
        Job::Update(kind, name, rec, claim, at) => {
            let src = Src { repo: rec.repo.clone(), r#ref: rec.r#ref.clone(), path: rec.path.clone() };
            (kind, src, Some((name, rec)), Some(claim), at)
        }
    };
    let plugins = crate::conf::plugins_dir().ok_or("설정 폴더 없음")?;
    let _ = std::fs::remove_dir_all(tmp); // 지난번에 죽은 relay 가 남긴 것
    std::fs::create_dir_all(tmp).map_err(|e| format!("{}: {e}", tmp.display()))?;
    fetch::send(tx, json!({ "phase": "resolve", "done": 0, "total": null })).await?;
    let (resolved, commit) = resolve_or_err(kind, &src).await?;
    if let Some((name, rec)) = &prev {
        // 마켓플레이스는 목록의 version 으로 판정한다 — 같은 저장소의 다른 플러그인이 커밋을 올려도 받지 않는다
        if if kind == Kind::Market { rec.resolved == resolved } else { rec.commit == commit } {
            let mut rec = rec.clone();
            rec.resolved = resolved.clone();
            rec.checked_at = now_ms();
            rec.latest = Some(Latest { resolved: resolved.clone(), commit: commit.clone() });
            rec.check_error = None;
            match &at {
                Target::Here => write_record(&plugins.join(name), &rec)?,
                Target::Remote(host) => crate::rplugins::write_record(host, name, &rec).await?,
            }
            return Ok(json!({ "id": name, "resolved": resolved, "commit": commit, "unchanged": true }));
        }
    }

    let (zip, out, old) = (tmp.join("src.zip"), tmp.join("out"), tmp.join("old"));
    kind.archive(&src, &commit, &zip, tx).await?;
    tokio::task::spawn_blocking({
        let (zip, out, tx) = (zip.clone(), out.clone(), tx.clone());
        move || fetch::extract(&zip, &out, &tx)
    })
    .await
    .map_err(|e| e.to_string())??;
    // archive 의 최상위 폴더 하나를 벗기고 path 로 내려간다
    let top = single_dir(&out)?;
    // 마켓플레이스의 path 칸은 id 다 — 폴더는 그 커밋의 목록이 말한다 (다른 저장소를 가리키는 줄이면 그 저장소 안의 폴더)
    let (listed, sub) = if kind == Kind::Market {
        let (e, sub) = crate::market::folder(&src, &commit).await?;
        (Some(e), sub)
    } else {
        (None, src.path.clone())
    };
    let root = if sub.is_empty() { top } else { top.join(sub) };
    let manifest = std::fs::read_to_string(root.join("plugin.json")).map_err(|_| format!("{} 에 plugin.json 이 없다", show(&src)))?;
    if let Some(why) = listed.as_ref().and_then(|e| crate::market::mismatch(e, &manifest)) {
        return Err(why);
    }
    let id = manifest_id(&manifest)?;
    if let Some((name, _)) = &prev {
        if *name != id {
            return Err(format!("새 소스의 플러그인 id 가 바뀌었다 ({name} → {id}). 제거한 뒤 다시 설치하세요"));
        }
    }
    let busy = || format!("{id} 폴더를 다른 작업(받기·제거)이 쓰는 중입니다. 끝난 뒤 다시 시도하세요");
    let files = top_names(&root)?;
    let now = now_ms();
    let latest = Some(Latest { resolved: resolved.clone(), commit: commit.clone() });
    let rec = Record { source: kind.name().to_string(), repo: src.repo.clone(), r#ref: src.r#ref.clone(), path: src.path.clone(), resolved: resolved.clone(), commit: commit.clone(), files, installed_at: now, checked_at: now, latest, check_error: None };
    let shown = match &at {
        Target::Here => {
            let target = plugins.join(&id);
            let _claim = match claim.take() {
                Some(c) => c,
                None => fetch::claim(&target).ok_or_else(busy)?,
            };
            let prev_files = if target.symlink_metadata().is_ok() {
                let r = read_record(&target).ok_or_else(|| format!("같은 id 의 플러그인이 이미 있다 (외부 출처 설치본이 아니다): {}", target.display()))?;
                same_place(kind, &src, &id, &r)?;
                r.files
            } else {
                Vec::new()
            };
            tokio::task::spawn_blocking({
                let (root, target) = (root.clone(), target.clone());
                move || place(&root, &target, &prev_files, &old)
            })
            .await
            .map_err(|e| e.to_string())??;
            write_record(&target, &rec)?;
            target.display().to_string()
        }
        Target::Remote(host) => {
            let _claim = match claim.take() {
                Some(c) => c,
                None => fetch::claim(&crate::rplugins::spot(host, &id)).ok_or_else(busy)?,
            };
            let prev_files = match crate::rplugins::existing(host, &id).await? {
                crate::rplugins::Existing::None => Vec::new(),
                crate::rplugins::Existing::Plain => return Err(format!("같은 id 의 플러그인이 {host} 에 이미 있다 (외부 출처 설치본이 아니다): {id}")),
                crate::rplugins::Existing::Recorded(r) => {
                    same_place(kind, &src, &id, &r)?;
                    r.files
                }
            };
            // 기록은 새 내용과 함께 싣는다 — 놓기가 끝나면 원격에도 기록이 있다
            write_record(&root, &rec)?;
            crate::rplugins::place(host, &id, &root, None, &prev_files, tx).await?;
            format!("ssh {host} {id}")
        }
    };
    eprintln!("backend: 플러그인 설치 완료 {shown} ← {}:{}@{resolved} ({commit})", rec.source, rec.repo);
    Ok(json!({ "id": id, "resolved": resolved, "commit": commit }))
}

/// 풀린 폴더의 유일한 최상위 폴더 (GitHub archive 는 `<repo>-<커밋>/`, local·remote 의 git archive 는 `src/` 하나)
fn single_dir(out: &Path) -> Result<PathBuf, String> {
    let items: Vec<PathBuf> = std::fs::read_dir(out).map_err(|e| format!("{}: {e}", out.display()))?.flatten().map(|e| e.path()).collect();
    match items.as_slice() {
        [one] if one.is_dir() => Ok(one.clone()),
        _ => Err("받은 zip 의 최상위가 폴더 하나가 아니다".into()),
    }
}

/// plugin.json 의 id — 폴더 이름이 된다. 로더(front model/plugin parseManifest)와 같은 규칙
pub(crate) fn manifest_id(text: &str) -> Result<String, String> {
    let id = serde_json::from_str::<Value>(text)
        .map_err(|e| format!("plugin.json 을 읽지 못했다: {e}"))?
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or("plugin.json 에 id 가 없다")?;
    let mut cs = id.chars();
    if !cs.next().is_some_and(|c| c.is_ascii_alphanumeric()) || !cs.all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')) {
        return Err(format!("plugin.json 의 id 가 폴더 이름으로 쓸 수 없다: {id}"));
    }
    Ok(id)
}

fn top_names(dir: &Path) -> Result<Vec<String>, String> {
    let mut v: Vec<String> = std::fs::read_dir(dir)
        .map_err(|e| format!("{}: {e}", dir.display()))?
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n != SOURCE_RECORD)
        .collect();
    v.sort();
    Ok(v)
}

/// 새로 푼 root 를 target 자리로 놓는다. 기존 target(같은 출처의 지난 설치)이 있으면 그 안에서 지난 설치가 놓은 최상위 항목
/// (prev_files)·기록 파일이 아니고 새 소스에도 없는 것(플러그인이 만든 bin/·.fetch/ 등)을 새 폴더로 옮겨 남긴다. 기존 target 은
/// old 로 비켰다가 성공하면 지운다. 중간에 실패하면 옮긴 항목과 기존 target 을 되돌린다
pub(crate) fn place(root: &Path, target: &Path, prev_files: &[String], old: &Path) -> Result<(), String> {
    if target.symlink_metadata().is_err() {
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
        }
        return std::fs::rename(root, target).map_err(|e| format!("{} 에 놓지 못했다: {e}", target.display()));
    }
    let mut keep = Vec::new();
    for e in std::fs::read_dir(target).map_err(|e| format!("{}: {e}", target.display()))?.flatten() {
        let n = e.file_name().to_string_lossy().into_owned();
        if n != SOURCE_RECORD && !prev_files.contains(&n) && root.join(&n).symlink_metadata().is_err() {
            keep.push(n);
        }
    }
    let back = |moved: &[String]| {
        for n in moved {
            let _ = std::fs::rename(root.join(n), target.join(n));
        }
    };
    let mut moved = Vec::new();
    for n in keep {
        if let Err(e) = std::fs::rename(target.join(&n), root.join(&n)) {
            back(&moved);
            return Err(format!("{} 를 새 설치본으로 옮기지 못했다: {e}", target.join(&n).display()));
        }
        moved.push(n);
    }
    if let Err(e) = std::fs::rename(target, old) {
        back(&moved);
        return Err(format!("기존 {} 를 비키지 못했다 (안의 파일을 쓰는 프로세스가 있으면 멈춘 뒤 다시 시도하세요): {e}", target.display()));
    }
    if let Err(e) = std::fs::rename(root, target) {
        let _ = std::fs::rename(old, target);
        back(&moved);
        return Err(format!("{} 에 놓지 못했다: {e}", target.display()));
    }
    let _ = std::fs::remove_dir_all(old);
    Ok(())
}

/// 새 버전 확인 — force 가 아니면 마지막 확인에서 출처의 간격(Kind::check_every_ms) 안일 때 기록 그대로. 설치·업데이트 중이면
/// 확인하지 않는다. 반환 (기록, 이번에 출처에 물었는지). 출처 실패는 기록의 checkError 로 (확인 시각은 남겨 거듭 묻지 않는다)
pub async fn check(kind: Kind, name: &str, force: bool, at: Target) -> Result<(Record, bool), String> {
    static CHECKING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    // 원격 설치본의 기록은 ssh 로 읽고 쓴다 (ticket plugin-placement-local-remote)
    let read = || async {
        match &at {
            Target::Here => record_of(kind, &installed_dir(name)?, name),
            Target::Remote(host) => crate::rplugins::record_of(host, kind, name).await,
        }
    };
    let _g = CHECKING.lock().await; // 창 여럿이 동시에 켜져도 한 번만 묻는다 — 뒤 호출은 앞 호출이 적은 시각을 본다
    let rec = read().await?;
    let now = now_ms();
    if (!force && now.saturating_sub(rec.checked_at) < kind.check_every_ms(&rec.repo)) || RUNNING.load(Ordering::SeqCst) {
        return Ok((rec, false));
    }
    let res = resolve_or_err(kind, &Src { repo: rec.repo.clone(), r#ref: rec.r#ref.clone(), path: rec.path.clone() }).await;
    // 묻는 동안 업데이트가 기록을 새로 썼을 수 있다 — 도는 중이면 쓰지 않고, 끝났으면 새 기록에 확인 칸만 얹는다
    if RUNNING.load(Ordering::SeqCst) {
        return Ok((rec, false));
    }
    let mut rec = read().await?;
    match res {
        Ok((resolved, commit)) => {
            rec.latest = Some(Latest { resolved, commit });
            rec.check_error = None;
        }
        Err(e) => rec.check_error = Some(e),
    }
    rec.checked_at = now;
    match &at {
        Target::Here => write_record(&installed_dir(name)?, &rec)?,
        Target::Remote(host) => crate::rplugins::write_record(host, name, &rec).await?,
    }
    Ok((rec, true))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_id_rules() {
        assert_eq!(manifest_id(r#"{"id":"slcode","version":"0.1.0"}"#).unwrap(), "slcode");
        for bad in [r#"{"version":"1"}"#, r#"{"id":".x"}"#, r#"{"id":"a/b"}"#, r#"{"id":""}"#, "nope"] {
            assert!(manifest_id(bad).is_err(), "{bad} 는 거부");
        }
    }

    fn base(name: &str) -> PathBuf {
        let b = std::env::temp_dir().join(format!("superlite-github-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&b);
        std::fs::create_dir_all(&b).unwrap();
        b
    }

    fn put(p: &Path, s: &str) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, s).unwrap();
    }

    #[test]
    fn single_dir_strips_archive_top() {
        let b = base("top");
        put(&b.join("out/slcode-abc/plugin.json"), "{}");
        assert_eq!(single_dir(&b.join("out")).unwrap(), b.join("out/slcode-abc"));
        put(&b.join("out/stray.txt"), "x");
        assert!(single_dir(&b.join("out")).is_err(), "최상위가 둘이면 거부");
        std::fs::remove_dir_all(&b).ok();
    }

    #[test]
    fn place_fresh_install() {
        let b = base("fresh");
        put(&b.join("new/plugin.json"), "v1");
        place(&b.join("new"), &b.join("plugins/p"), &[], &b.join("old")).unwrap();
        assert_eq!(std::fs::read_to_string(b.join("plugins/p/plugin.json")).unwrap(), "v1");
        std::fs::remove_dir_all(&b).ok();
    }

    /// 지난 설치가 놓은 것은 새 소스로 갈아 끼우고(지워진 파일은 사라진다), 플러그인이 만든 것(bin/·.fetch/)은 남긴다
    #[test]
    fn place_update_keeps_plugin_made_entries() {
        let b = base("update");
        let t = b.join("plugins/p");
        put(&t.join("plugin.json"), "v1");
        put(&t.join("gone.js"), "old");
        put(&t.join("lib/a.js"), "old");
        put(&t.join("bin/slcode"), "binary");
        put(&t.join(".fetch/x.zip"), "partial");
        put(&t.join(SOURCE_RECORD), "{}");
        put(&b.join("new/plugin.json"), "v2");
        put(&b.join("new/lib/b.js"), "new");
        let prev: Vec<String> = ["gone.js", "lib", "plugin.json"].map(String::from).to_vec();
        place(&b.join("new"), &t, &prev, &b.join("old")).unwrap();
        assert_eq!(std::fs::read_to_string(t.join("plugin.json")).unwrap(), "v2");
        assert!(t.join("lib/b.js").is_file() && !t.join("lib/a.js").exists(), "소스 폴더는 통째로 새것");
        assert!(!t.join("gone.js").exists(), "새 소스에서 빠진 파일은 사라진다");
        assert_eq!(std::fs::read_to_string(t.join("bin/slcode")).unwrap(), "binary", "bin/ 은 남는다");
        assert!(t.join(".fetch/x.zip").is_file(), ".fetch/ 는 남는다");
        assert!(!t.join(SOURCE_RECORD).exists(), "기록은 호출측이 새로 쓴다");
        assert!(!b.join("old").exists());
        std::fs::remove_dir_all(&b).ok();
    }

    /// 놓기가 실패하면 기존 설치본이 그대로 (옮긴 bin/ 도 제자리)
    #[test]
    fn place_failure_restores() {
        let b = base("restore");
        let t = b.join("plugins/p");
        put(&t.join("plugin.json"), "v1");
        put(&t.join("bin/slcode"), "binary");
        put(&b.join("new/plugin.json"), "v2");
        // old 자리에 비어 있지 않은 폴더 — rename(target, old) 가 실패한다
        put(&b.join("old/blocker"), "x");
        let e = place(&b.join("new"), &t, &["plugin.json".to_string()], &b.join("old"));
        assert!(e.is_err());
        assert_eq!(std::fs::read_to_string(t.join("plugin.json")).unwrap(), "v1");
        assert_eq!(std::fs::read_to_string(t.join("bin/slcode")).unwrap(), "binary", "옮겼던 bin/ 이 돌아온다");
        assert!(!b.join("new/bin").exists());
        std::fs::remove_dir_all(&b).ok();
    }

    #[test]
    fn record_roundtrip_uses_ref_key() {
        let r = Record {
            source: "github".into(),
            repo: "o/r".into(),
            r#ref: "main".into(),
            path: String::new(),
            resolved: "main".into(),
            commit: "a".repeat(40),
            files: vec!["plugin.json".into()],
            installed_at: 1,
            checked_at: 2,
            latest: None,
            check_error: None,
        };
        let s = serde_json::to_string(&r).unwrap();
        assert!(s.contains(r#""ref":"main""#) && s.contains(r#""checkedAt":2"#), "{s}");
        let back: Record = serde_json::from_str(&s).unwrap();
        assert_eq!(back.r#ref, "main");
        // 다른 출처의 기록은 GitHub 설치본으로 읽지 않는다
        let b = base("record");
        std::fs::write(b.join(SOURCE_RECORD), s.replace(r#""source":"github""#, r#""source":"other""#)).unwrap();
        assert!(read_record(&b).is_none());
        std::fs::write(b.join(SOURCE_RECORD), &s).unwrap();
        assert_eq!(read_record(&b).unwrap().repo, "o/r");
        std::fs::remove_dir_all(&b).ok();
    }
}
