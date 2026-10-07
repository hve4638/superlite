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
/// 있는지
#[derive(Serialize)]
pub struct BundledEntry {
    pub name: String,
    pub dir: String,
    pub manifest: String,
    pub installed: bool,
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
        out.push(BundledEntry { name, dir: d.to_string_lossy().into_owned(), manifest, installed });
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

/// POST /plugins/install — 동봉 폴더를 설치 폴더로 복사. 이미 있으면 거부 (사용자가 고친 설치본을 덮지 않는다 — 갱신은
/// 제거 뒤 설치)
pub fn install_bundled(name: &str) -> Result<(), String> {
    let (src, dst) = bundled_paths(name)?;
    if !src.join("plugin.json").is_file() {
        return Err(format!("내장 플러그인 없음: {name}"));
    }
    if dst.exists() {
        return Err(format!("이미 설치됨: {}", dst.display()));
    }
    copy_dir(&src, &dst).map_err(|e| {
        let _ = std::fs::remove_dir_all(&dst);
        format!("{}: {e}", dst.display())
    })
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
