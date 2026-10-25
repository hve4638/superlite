//! 클라이언트(이 백엔드 머신) 설정 파일 — tmux 프로필과 ~/.ssh/config (ticket config-editors).
//! 프론트 편집기 탭이 HTTP 로 읽고 쓴다 (데몬 와이어 밖). tmux 는 프로필 여럿 중 하나(active)를
//! 접속 중인 데몬에 적용하는 구조 — `config_dir()/tmux/profiles/<이름>.conf` + `tmux/active`.
//! `default` 는 내장 기본 설정(common TMUX_BASE_CONF) 그 자체 — 읽기 전용이고 디스크에 두지 않는다.
//! 프로필은 default 를 복사해 파생한 완전한 설정이다 (데몬은 프로필이 있으면 내장값 대신 그것을 -f 로 쓴다).
//! 종전 단일 `config_dir()/tmux.conf`(내장값 뒤에 덧붙던 사용자 설정)는 첫 사용 때 내장값 + 그 내용을
//! 이어 붙인 `migrated` 프로필로 옮기고 active 로 삼는다 — 동작이 그대로 보존된다.

use std::path::PathBuf;

use serde::Serialize;

pub const DEFAULT: &str = "default";
const MIGRATED: &str = "migrated";

fn tmux_dir() -> Option<PathBuf> {
    superlite_common::config_dir().map(|d| d.join("tmux"))
}

/// 프로필 폴더 보장 + 옛 tmux.conf 이관(폴더가 없을 때 한 번)
fn profiles_dir() -> Result<PathBuf, String> {
    let tmux = tmux_dir().ok_or("설정 폴더 없음")?;
    let dir = tmux.join("profiles");
    if !dir.is_dir() {
        std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        let old = tmux.parent().unwrap().join("tmux.conf");
        if let Ok(user) = std::fs::read_to_string(&old) {
            if !user.trim().is_empty() {
                let to = dir.join(format!("{MIGRATED}.conf"));
                let content = format!("{}\n# ---- migrated from tmux.conf ({}) ----\n{user}", superlite_common::TMUX_BASE_CONF, old.display());
                std::fs::write(&to, content).map_err(|e| format!("{}: {e}", to.display()))?;
                set_active(MIGRATED)?;
            }
            let _ = std::fs::remove_file(&old);
        }
    }
    Ok(dir)
}

/// 프로필 이름 = 파일 stem — 경로 조작이 안 되게 영숫자·-·_·. 만, 선두 . 금지
pub fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && !name.starts_with('.')
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// 디스크 프로필 경로 — default 는 디스크에 없으므로 오류 (호출측이 먼저 가른다)
pub fn profile_path(name: &str) -> Result<PathBuf, String> {
    if !valid_name(name) {
        return Err(format!("프로필 이름이 올바르지 않음: {name:?}"));
    }
    if name == DEFAULT {
        return Err("default 프로필은 내장 기본값이라 파일이 없음".into());
    }
    Ok(profiles_dir()?.join(format!("{name}.conf")))
}

/// 현재 적용 프로필 — active 파일이 없거나 가리키는 프로필이 사라졌으면 default
pub fn active_name() -> String {
    let named = tmux_dir()
        .and_then(|d| std::fs::read_to_string(d.join("active")).ok())
        .map(|s| s.trim().to_string())
        .filter(|n| n == DEFAULT || profile_path(n).is_ok_and(|p| p.is_file()));
    named.unwrap_or_else(|| DEFAULT.to_string())
}

/// 접속 직후 데몬에 밀어 넣을 내용 — default 와 읽기 실패는 빈 내용 (데몬이 내장 기본값으로 뜬다)
pub fn active_content() -> String {
    let name = active_name();
    if name == DEFAULT {
        return String::new();
    }
    profile_path(&name).ok().and_then(|p| std::fs::read_to_string(p).ok()).unwrap_or_default()
}

/// default 는 내장 기본값 원문
pub fn read_profile(name: &str) -> Result<String, String> {
    if name == DEFAULT {
        return Ok(superlite_common::TMUX_BASE_CONF.to_string());
    }
    let p = profile_path(name)?;
    std::fs::read_to_string(&p).map_err(|e| format!("{}: {e}", p.display()))
}

pub fn write_profile(name: &str, content: &str) -> Result<(), String> {
    if name == DEFAULT {
        return Err("default 프로필은 읽기 전용 — 새 프로필을 만들어 편집".into());
    }
    let p = profile_path(name)?;
    std::fs::write(&p, content).map_err(|e| format!("{}: {e}", p.display()))
}

/// GET /tmux-conf/profiles 응답 — 프론트 폼(select)과 탭 툴팁(실제 경로)의 재료
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Profiles {
    pub active: String,
    /// default 가 먼저, 나머지는 이름순
    pub names: Vec<String>,
    /// 프로필 폴더 절대 경로 — 툴팁용
    pub dir: String,
    /// ~/.ssh/config 절대 경로 — 툴팁용 (홈을 모르면 빈 문자열)
    pub ssh_config: String,
    /// 사용자 설정 settings.json 절대 경로 — 툴팁용 (ticket user-settings)
    pub settings: String,
}

pub fn list() -> Result<Profiles, String> {
    let dir = profiles_dir()?;
    let mut names: Vec<String> = std::fs::read_dir(&dir)
        .map_err(|e| format!("{}: {e}", dir.display()))?
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            let stem = p.file_stem()?.to_str()?.to_string();
            (p.extension().is_some_and(|x| x == "conf") && valid_name(&stem) && stem != DEFAULT).then_some(stem)
        })
        .collect();
    names.sort();
    names.insert(0, DEFAULT.to_string());
    Ok(Profiles {
        active: active_name(),
        names,
        dir: dir.display().to_string(),
        ssh_config: ssh_config_path().map(|p| p.display().to_string()).unwrap_or_default(),
        settings: settings_path().map(|p| p.display().to_string()).unwrap_or_default(),
    })
}

/// POST /tmux-conf/profiles?op=&name=&from= — create(default 복사 = 내장 기본값 템플릿)·clone(from 복사)·
/// delete(default 불가, active 였으면 default 로)·select. 응답은 갱신된 목록. 적용은 프론트 몫
/// (relay 는 연결을 모아 두지 않는다)
pub fn update(op: &str, name: &str, from: &str) -> Result<Profiles, String> {
    match op {
        "create" | "clone" => {
            let path = profile_path(name)?;
            if path.exists() {
                return Err(format!("이미 있는 프로필: {name}"));
            }
            let content = read_profile(if op == "clone" { from } else { DEFAULT })?;
            std::fs::write(&path, content).map_err(|e| format!("{}: {e}", path.display()))?;
        }
        "delete" => {
            let path = profile_path(name)?;
            std::fs::remove_file(&path).map_err(|e| format!("{}: {e}", path.display()))?;
            if active_name() == name {
                set_active(DEFAULT)?;
            }
        }
        "select" => {
            if name != DEFAULT && !profile_path(name)?.is_file() {
                return Err(format!("없는 프로필: {name}"));
            }
            set_active(name)?;
        }
        _ => return Err(format!("알 수 없는 op: {op}")),
    }
    list()
}

fn set_active(name: &str) -> Result<(), String> {
    let p = tmux_dir().ok_or("설정 폴더 없음")?.join("active");
    std::fs::write(&p, name).map_err(|e| format!("{}: {e}", p.display()))
}

// ---- ~/.ssh/config — 원격 탐색기 호스트 목록의 원본 (ssh.rs 가 읽는다). 편집기 탭이 통째로 읽고 쓴다

pub fn ssh_config_path() -> Option<PathBuf> {
    crate::ssh::home_dir().map(|h| h.join(".ssh").join("config"))
}

/// 없으면 빈 내용 (첫 편집으로 만든다), 그 외 읽기 실패는 오류
pub fn read_ssh_config() -> Result<String, String> {
    let p = ssh_config_path().ok_or("홈 폴더 없음")?;
    match std::fs::read_to_string(&p) {
        Ok(s) => Ok(s),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(format!("{}: {e}", p.display())),
    }
}

/// ~/.ssh 가 없으면 만들고(unix 0700), 새로 만드는 config 는 0600 — ssh 가 권한을 따지는 파일
pub fn write_ssh_config(content: &str) -> Result<(), String> {
    let p = ssh_config_path().ok_or("홈 폴더 없음")?;
    let dir = p.parent().unwrap();
    #[cfg(unix)]
    let fresh = !p.exists();
    if !dir.is_dir() {
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
        }
    }
    std::fs::write(&p, content).map_err(|e| format!("{}: {e}", p.display()))?;
    #[cfg(unix)]
    if fresh {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

// ---- 사용자 설정 (ticket user-settings) — `config_dir()/settings.json`. 프론트 model/settings 가 원장이고
// relay 는 파일 IO 만 (스키마·기본값은 프론트, 여기서는 내용을 해석하지 않는다). 앱·웹이 같은 relay 를 타므로
// 같은 파일을 본다. 편집기 JSON 탭(superlite:/settings.json)도 같은 끝점

pub fn settings_path() -> Option<PathBuf> {
    superlite_common::config_dir().map(|d| d.join("settings.json"))
}

/// 없으면 빈 객체 `{}` (기본값 = 프론트 코드), 그 외 읽기 실패는 오류
pub fn read_settings() -> Result<String, String> {
    let p = settings_path().ok_or("설정 폴더 없음")?;
    match std::fs::read_to_string(&p) {
        Ok(s) => Ok(s),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok("{}".to_string()),
        Err(e) => Err(format!("{}: {e}", p.display())),
    }
}

/// 통째 교체 — 설정 폴더가 없으면 만든다
pub fn write_settings(content: &str) -> Result<(), String> {
    let p = settings_path().ok_or("설정 폴더 없음")?;
    let dir = p.parent().unwrap();
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    std::fs::write(&p, content).map_err(|e| format!("{}: {e}", p.display()))
}

// ---- 플러그인 (ticket plugin-core) — `config_dir()/plugins/<폴더>/` 마다 plugin.json + main.js. relay 는 목록(매니페스트
// 원문·mtime)과 파일 서빙, 플러그인별 storage 파일 IO 만 하고 내용은 해석하지 않는다 (로더·매니페스트 검증은 프론트
// model/plugin). 개발 폴더는 프론트가 settings 에서 읽어 절대 경로로 넘긴다 — 폴더 하나가 플러그인 하나(plugin.json 보유)
// 이거나 플러그인 폴더들의 부모다. 앱·웹·원격 모두 사용자 PC 의 relay 를 거치므로 플러그인 코드는 늘 사용자 PC 프론트에서
// 돈다 (decision/plugin-architecture B)

pub fn plugins_dir() -> Option<PathBuf> {
    superlite_common::config_dir().map(|d| d.join("plugins"))
}

/// 외부 출처(GitHub 등)에서 받은 설치본 안의 출처 기록 파일 — JSON 객체, source 칸이 출처 이름 ("github" 는 github.rs). 이것이 있으면
/// 제거할 수 있는 설치본이다 (ticket plugin-github-install)
pub const SOURCE_RECORD: &str = ".superlite-source.json";

/// GET /plugins 응답 항목 — dir 은 절대 경로(파일 끝점의 키), manifest 는 plugin.json 원문, mtime 은 폴더 안 파일들의 최신
/// 수정 시각(ms, 개발 폴더 폴링용 — 한 단계 하위까지), source 는 출처 기록 원문 객체(설치 폴더만, 해석은 출처별 — 프론트 pluginSources)
#[derive(Serialize)]
pub struct PluginEntry {
    pub dir: String,
    pub manifest: String,
    pub mtime: u64,
    pub dev: bool,
    pub source: Option<serde_json::Value>,
}

fn mtime_ms(p: &std::path::Path) -> u64 {
    std::fs::metadata(p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 폴더 안 파일들의 최신 mtime — 직계 + 한 단계 하위 (번들 산출물이 dist/ 에 놓이는 경우). `.fetch` 는 받기(fetch.rs)의
/// 임시 폴더라 건너뛴다 — 받는 동안 바뀌는 mtime 으로 개발 폴더 플러그인이 거듭 재로드되지 않게
fn newest_mtime(dir: &std::path::Path) -> u64 {
    let mut best = mtime_ms(dir);
    let Ok(rd) = std::fs::read_dir(dir) else { return best };
    for e in rd.flatten() {
        if e.file_name() == ".fetch" {
            continue;
        }
        let p = e.path();
        best = best.max(mtime_ms(&p));
        if p.is_dir() && p.file_name().is_some_and(|n| n != "node_modules") {
            if let Ok(sub) = std::fs::read_dir(&p) {
                for s in sub.flatten() {
                    best = best.max(mtime_ms(&s.path()));
                }
            }
        }
    }
    best
}

fn plugin_entry(dir: &std::path::Path, dev: bool) -> Option<PluginEntry> {
    let manifest = std::fs::read_to_string(dir.join("plugin.json")).ok()?;
    let source = if dev { None } else { std::fs::read_to_string(dir.join(SOURCE_RECORD)).ok().and_then(|s| serde_json::from_str(&s).ok()) };
    Some(PluginEntry { dir: dir.to_string_lossy().into_owned(), manifest, mtime: newest_mtime(dir), dev, source })
}

/// 설치 폴더의 하위 폴더 전부 + 개발 폴더(plugin.json 이 있으면 그 자체, 없으면 하위 폴더들). plugin.json 이 없는
/// 폴더는 조용히 건너뛴다. 설치 폴더가 없으면 빈 목록 (오류 아님)
pub fn list_plugins(dev_dirs: &[String]) -> Vec<PluginEntry> {
    let mut out = Vec::new();
    let scan = |root: &std::path::Path, dev: bool, out: &mut Vec<PluginEntry>| {
        let Ok(rd) = std::fs::read_dir(root) else { return };
        let mut dirs: Vec<PathBuf> = rd.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
        dirs.sort();
        for d in dirs {
            if let Some(e) = plugin_entry(&d, dev) {
                out.push(e);
            }
        }
    };
    if let Some(root) = plugins_dir() {
        scan(&root, false, &mut out);
    }
    for d in dev_dirs {
        let p = PathBuf::from(d);
        if p.join("plugin.json").is_file() {
            if let Some(e) = plugin_entry(&p, true) {
                out.push(e);
            }
        } else {
            scan(&p, true, &mut out);
        }
    }
    out
}

// ---- 내장 플러그인 (ticket orchestration-plugin) — 앱 옆 `plugins/<폴더>/` (build.sh 가 repo plugins/ 를 번들 리소스로 둔다,
// 개발은 SUPERLITE_PLUGINS_DIR 우회). 로더는 이 폴더를 직접 읽지 않는다 — 사용자가 Plugins 뷰에서 설치하면 그 폴더를
// `config_dir()/plugins/<같은 이름>/` 으로 복사하고, 그 뒤로는 사용자 플러그인과 구분 없이 로드·켜고 끄기 (사용자 결정
// 2026-09-25: 설치본을 직접 고쳐 쓸 수 있고 로더가 한 곳만 본다). 제거는 그 복사본 삭제

fn bundled_plugins_dir() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("SUPERLITE_PLUGINS_DIR") {
        return Some(PathBuf::from(p));
    }
    std::env::current_exe().ok().map(|e| e.with_file_name("plugins"))
}

/// GET /plugins/bundled 항목 — name 은 폴더 이름(설치·제거의 키이자 설치본 폴더 이름), installed 는 설치 폴더에 같은 이름이
/// 있는지, modified 는 그 설치본이 고친 설치본인지 (bundled_modified, ticket bundled-plugin-update — 설치되지 않았으면 false)
#[derive(Serialize)]
pub struct BundledEntry {
    pub name: String,
    pub dir: String,
    pub manifest: String,
    pub installed: bool,
    pub modified: bool,
}

pub fn list_bundled() -> Vec<BundledEntry> {
    let mut out = Vec::new();
    let (Some(root), Some(inst)) = (bundled_plugins_dir(), plugins_dir()) else { return out };
    let Ok(rd) = std::fs::read_dir(&root) else { return out };
    let mut dirs: Vec<PathBuf> = rd.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
    dirs.sort();
    for d in dirs {
        let Ok(manifest) = std::fs::read_to_string(d.join("plugin.json")) else { continue };
        let name = d.file_name().unwrap().to_string_lossy().into_owned();
        let installed = inst.join(&name).is_dir();
        let modified = installed && bundled_modified(&inst.join(&name));
        out.push(BundledEntry { name, dir: d.to_string_lossy().into_owned(), manifest, installed, modified });
    }
    out
}

/// 설치·제거 대상 두 경로 (동봉 원본, 설치본). name 은 폴더 이름 하나 — 구분자·`..` 거부
fn bundled_paths(name: &str) -> Result<(PathBuf, PathBuf), String> {
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')) || name.starts_with('.') {
        return Err(format!("잘못된 플러그인 폴더 이름: {name}"));
    }
    let src = bundled_plugins_dir().ok_or("내장 플러그인 폴더 없음")?.join(name);
    let dst = plugins_dir().ok_or("설정 폴더 없음")?.join(name);
    Ok((src, dst))
}

fn copy_dir(src: &std::path::Path, dst: &std::path::Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for e in std::fs::read_dir(src)? {
        let e = e?;
        let to = dst.join(e.file_name());
        if e.file_type()?.is_dir() {
            copy_dir(&e.path(), &to)?;
        } else {
            std::fs::copy(e.path(), &to)?;
        }
    }
    Ok(())
}

/// 동봉 설치본 안의 고침 판정 기록 (ticket bundled-plugin-update) — 설치·갱신 때 복사한 파일마다 `<sha256>  <상대 경로>` 한 줄. sha256sum
/// 꼴이라 원격 설치본은 원격에서 `sha256sum -c` 로 잰다 (rplugins::bundled_modified). Install on <원격> 은 설치본을 통째로 보내므로 기록도 간다
pub const BUNDLED_RECORD: &str = ".superlite-bundled.sha256";

/// 받는 동안의 임시 자리 (plugins/ 아래 — 놓기가 같은 파일 시스템 안의 rename 이 되게. 그 아래 <이름>/ 이라 로더 목록에 안 든다)
const BUNDLED_STAGE: &str = ".bundled-install";

/// root 아래 파일 전부의 상대 경로(`/` 구분). 최상위 기록 파일은 뺀다
fn tree_files(root: &std::path::Path, rel: &str, out: &mut Vec<String>) -> std::io::Result<()> {
    for e in std::fs::read_dir(root.join(rel))? {
        let e = e?;
        let n = e.file_name().to_string_lossy().into_owned();
        let r = if rel.is_empty() { n } else { format!("{rel}/{n}") };
        if r == BUNDLED_RECORD || r == SOURCE_RECORD {
            continue;
        }
        if e.file_type()?.is_dir() {
            tree_files(root, &r, out)?;
        } else {
            out.push(r);
        }
    }
    Ok(())
}

fn sha256_file(p: &std::path::Path) -> std::io::Result<String> {
    use sha2::Digest;
    Ok(format!("{:x}", sha2::Sha256::digest(std::fs::read(p)?)))
}

/// 설치본에 적을 기록 — dir(동봉 원본을 복사한 폴더)의 파일마다 한 줄
fn bundled_record(dir: &std::path::Path) -> std::io::Result<String> {
    let mut files = Vec::new();
    tree_files(dir, "", &mut files)?;
    files.sort();
    let mut out = String::new();
    for f in files {
        out.push_str(&format!("{}  {f}\n", sha256_file(&dir.join(&f))?));
    }
    Ok(out)
}

/// 고친 설치본인가 — 기록된 파일 중 하나라도 내용이 다르거나 없으면 고친 것. 기록이 없으면(이 판정 전에 설치한 설치본) 고친 것으로 본다
/// (사용자 결정 2026-10-25 — 첫 갱신은 사용자가 Update 를 누른다). 기록에 없는 새 파일(플러그인이 만든 bin/ 등)은 보지 않는다
pub fn bundled_modified(dst: &std::path::Path) -> bool {
    let Ok(rec) = std::fs::read_to_string(dst.join(BUNDLED_RECORD)) else { return true };
    !rec.lines().filter(|l| !l.is_empty()).all(|l| l.split_once("  ").is_some_and(|(h, f)| sha256_file(&dst.join(f)).is_ok_and(|x| x == h)))
}

/// 동봉 원본을 stage 에 복사하고 기록을 적는다 (stage 에 있던 것은 지운다). 원격 갱신도 이것을 보낸다
pub fn stage_bundled(src: &std::path::Path, stage: &std::path::Path) -> Result<(), String> {
    let _ = std::fs::remove_dir_all(stage);
    copy_dir(src, stage)
        .and_then(|_| bundled_record(stage))
        .and_then(|rec| std::fs::write(stage.join(BUNDLED_RECORD), rec))
        .map_err(|e| {
            let _ = std::fs::remove_dir_all(stage);
            format!("{}: {e}", stage.display())
        })
}

/// stage 를 지우고, 비었으면 그 위의 임시 자리 폴더(<tag>/ 와 BUNDLED_STAGE)도 지운다
pub fn drop_stage(stage: &std::path::Path) {
    let _ = std::fs::remove_dir_all(stage);
    for d in stage.ancestors().skip(1).take(2) {
        let _ = std::fs::remove_dir(d);
    }
}

/// 동봉 원본 폴더와 받을 임시 자리 — 원격 갱신(lib.rs)용. 자리는 받는 쪽마다 다르게 tag 로 가른다
pub fn bundled_stage(name: &str, tag: &str) -> Result<(PathBuf, PathBuf), String> {
    let (src, dst) = bundled_paths(name)?;
    if !src.join("plugin.json").is_file() {
        return Err(format!("내장 플러그인 없음: {name}"));
    }
    Ok((src, dst.with_file_name(BUNDLED_STAGE).join(tag).join(name)))
}

/// POST /plugins/install — 동봉 폴더를 설치 폴더로 복사하고 기록(BUNDLED_RECORD)을 적는다. update 가 아니면 이미 있을 때 거부한다.
/// update 면 기존 설치본을 동봉판으로 갈아 끼운다 (ticket bundled-plugin-update) — 지난 기록에 있던 최상위 항목만 바꾸고 그 밖(플러그인이
/// 만든 bin/ 등)은 source::place 처럼 새 설치본으로 옮겨 남긴다. 출처 기록이 있는 설치본(GitHub 등에서 받은 같은 이름)은 거부한다.
/// 고쳤는지·판이 새것인지는 호출측(프론트)이 본다
pub fn install_bundled(name: &str, update: bool) -> Result<(), String> {
    let (src, stage) = bundled_stage(name, "here")?;
    let dst = bundled_paths(name)?.1;
    if !update {
        if dst.exists() {
            return Err(format!("이미 설치됨: {}", dst.display()));
        }
        stage_bundled(&src, &stage)?;
        let r = std::fs::rename(&stage, &dst).map_err(|e| format!("{}: {e}", dst.display()));
        drop_stage(&stage);
        return r;
    }
    replace_bundled(&src, &stage, &dst)
}

/// install_bundled 의 update — 경로를 받는 본체 (테스트가 부른다)
fn replace_bundled(src: &std::path::Path, stage: &std::path::Path, dst: &std::path::Path) -> Result<(), String> {
    let name = dst.file_name().unwrap_or_default().to_string_lossy();
    if !dst.is_dir() {
        return Err(format!("설치되지 않음: {name}"));
    }
    if dst.join(SOURCE_RECORD).is_file() {
        return Err(format!("{name} 은 외부 출처 설치본이라 동봉판으로 갈아 끼우지 않는다"));
    }
    let _claim = crate::fetch::claim(dst).ok_or_else(|| format!("{name} 폴더를 다른 작업(받기·업데이트)이 쓰는 중입니다. 끝난 뒤 다시 시도하세요"))?;
    let prev: Vec<String> = std::fs::read_to_string(dst.join(BUNDLED_RECORD))
        .unwrap_or_default()
        .lines()
        .filter_map(|l| l.split_once("  ").map(|(_, f)| f.split('/').next().unwrap_or(f).to_string()))
        .chain(std::iter::once(BUNDLED_RECORD.to_string()))
        .collect();
    stage_bundled(src, stage)?;
    let old = stage.with_extension("old");
    let _ = std::fs::remove_dir_all(&old);
    let r = crate::source::place(stage, dst, &prev, &old);
    drop_stage(stage);
    r
}

/// POST /plugins/uninstall — 설치본 폴더 삭제. 동봉 원본에 같은 이름이 있거나 외부 출처 설치본(SOURCE_RECORD 가 있는 폴더, ticket
/// plugin-github-install)일 때만 — 사용자가 직접 둔 플러그인은 이 끝점으로 못 지운다. 받기·업데이트 중인 폴더는 거부
pub fn uninstall_plugin(name: &str) -> Result<(), String> {
    let (src, dst) = bundled_paths(name)?;
    if !dst.is_dir() {
        return Err(format!("설치되지 않음: {name}"));
    }
    if !src.is_dir() && !dst.join(SOURCE_RECORD).is_file() {
        return Err(format!("내장·외부 출처 설치본이 아니라 지우지 않는다: {name}"));
    }
    let _claim = crate::fetch::claim(&dst).ok_or_else(|| format!("{name} 폴더를 다른 작업(받기·업데이트)이 쓰는 중입니다. 끝난 뒤 다시 시도하세요"))?;
    std::fs::remove_dir_all(&dst).map_err(|e| format!("{}: {e}", dst.display()))
}

/// GET /plugins/file — dir(절대 경로) 아래의 상대 path. `..` 와 절대 상대경로·빈 값(dir 자신)은 거부. /plugins/fetch·deploy 의
/// sub 도 같은 규칙
pub fn plugin_file_path(dir: &str, rel: &str) -> Result<PathBuf, String> {
    let rel_p = std::path::Path::new(rel);
    if rel.is_empty() || rel_p.is_absolute() || rel_p.components().any(|c| !matches!(c, std::path::Component::Normal(_))) {
        return Err(format!("잘못된 경로: {rel}"));
    }
    Ok(PathBuf::from(dir).join(rel_p))
}

// ---- 플러그인 storage — `config_dir()/plugin-storage/<id>.json`. api.storage.get/set 의 원장 (창·브라우저 무관)

fn storage_path(id: &str) -> Result<PathBuf, String> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')) {
        return Err(format!("잘못된 플러그인 id: {id}"));
    }
    let dir = superlite_common::config_dir().ok_or("설정 폴더 없음")?.join("plugin-storage");
    Ok(dir.join(format!("{id}.json")))
}

/// 없으면 빈 객체 `{}`
pub fn read_plugin_storage(id: &str) -> Result<String, String> {
    let p = storage_path(id)?;
    match std::fs::read_to_string(&p) {
        Ok(s) => Ok(s),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok("{}".to_string()),
        Err(e) => Err(format!("{}: {e}", p.display())),
    }
}

pub fn write_plugin_storage(id: &str, content: &str) -> Result<(), String> {
    let p = storage_path(id)?;
    let dir = p.parent().unwrap();
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    std::fs::write(&p, content).map_err(|e| format!("{}: {e}", p.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn put(p: &std::path::Path, s: &str) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, s).unwrap();
    }

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("superlite-bundled-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    /// 동봉판 → 설치(기록) → 고침 판정 → 갱신. 갱신은 플러그인이 만든 항목을 남기고 지난 판의 파일을 바꾼다
    #[test]
    fn bundled_record_modified_replace() {
        let t = tmp("cycle");
        let (src, stage, dst) = (t.join("src/p"), t.join("plugins/.bundled-install/here/p"), t.join("plugins/p"));
        put(&src.join("plugin.json"), r#"{"id":"p","version":"0.1.0"}"#);
        put(&src.join("main.js"), "v1");
        put(&src.join("lib/a.js"), "a1");
        stage_bundled(&src, &stage).unwrap();
        std::fs::rename(&stage, &dst).unwrap();
        let rec = std::fs::read_to_string(dst.join(BUNDLED_RECORD)).unwrap();
        assert_eq!(rec.lines().count(), 3, "파일마다 한 줄: {rec}");
        assert!(rec.contains("  lib/a.js\n"), "하위 폴더는 / 경로");
        assert!(!bundled_modified(&dst), "갓 설치한 설치본은 고치지 않은 것");
        put(&dst.join("bin/tool"), "made by plugin");
        assert!(!bundled_modified(&dst), "새로 생긴 파일은 고침이 아니다");
        put(&dst.join("lib/a.js"), "edited");
        assert!(bundled_modified(&dst), "기록된 파일 내용이 다르면 고친 것");
        put(&dst.join("lib/a.js"), "a1");
        std::fs::remove_file(dst.join("main.js")).unwrap();
        assert!(bundled_modified(&dst), "기록된 파일이 없으면 고친 것");

        put(&src.join("plugin.json"), r#"{"id":"p","version":"0.2.0"}"#);
        put(&src.join("main.js"), "v2");
        std::fs::remove_dir_all(src.join("lib")).unwrap();
        replace_bundled(&src, &stage, &dst).unwrap();
        assert_eq!(std::fs::read_to_string(dst.join("main.js")).unwrap(), "v2");
        assert!(!dst.join("lib").exists(), "지난 기록에 있던 항목은 새 판에 없으면 사라진다");
        assert_eq!(std::fs::read_to_string(dst.join("bin/tool")).unwrap(), "made by plugin", "플러그인이 만든 항목은 남는다");
        assert!(!bundled_modified(&dst), "갱신 뒤 기록은 새 판의 것");
        assert!(!stage.exists() && !stage.with_extension("old").exists(), "임시 자리는 치운다");
        assert!(!t.join("plugins/.bundled-install").exists(), "빈 임시 자리 폴더도 치운다");
        let _ = std::fs::remove_dir_all(&t);
    }

    /// 기록 없는 옛 설치본은 고친 것으로 보고(사용자 결정 2026-10-25), 갱신하면 기록이 생긴다. 외부 출처 설치본은 거부
    #[test]
    fn bundled_legacy_and_source_installs() {
        let t = tmp("legacy");
        let (src, stage, dst) = (t.join("src/p"), t.join("plugins/.bundled-install/here/p"), t.join("plugins/p"));
        put(&src.join("plugin.json"), r#"{"id":"p","version":"0.2.0"}"#);
        put(&src.join("main.js"), "v2");
        put(&dst.join("plugin.json"), r#"{"id":"p","version":"0.1.0"}"#);
        put(&dst.join("main.js"), "v1");
        assert!(bundled_modified(&dst), "기록이 없으면 고친 것");
        replace_bundled(&src, &stage, &dst).unwrap();
        assert_eq!(std::fs::read_to_string(dst.join("main.js")).unwrap(), "v2");
        assert!(!bundled_modified(&dst));

        put(&dst.join(SOURCE_RECORD), "{}");
        assert!(replace_bundled(&src, &stage, &dst).unwrap_err().contains("외부 출처"));
        assert!(replace_bundled(&src, &stage, &t.join("plugins/none")).unwrap_err().contains("설치되지 않음"));
        let _ = std::fs::remove_dir_all(&t);
    }
}
