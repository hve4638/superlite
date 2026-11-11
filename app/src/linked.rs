//! "Open Externally" 연결의 native 쪽 (ticket external-shared-link) — 사본 폴더·연결 기록(json)·사본 감시.
//! 원격과의 왕복(받기·올리기·원본 감시)은 front(model/linked)가 세션 연결로 하고, 여기는 이 PC 쪽만 맡는다.
//!
//! 사본은 `<앱 데이터>/remote-copies/<워크스페이스 폴더>/<경로 해시>/<파일 이름>` — 워크스페이스 폴더 이름은 세션
//! root(원격은 ssh://호스트/경로)의 ASCII 슬러그 + 해시라 경로만 보고도 출처를 안다. 워크스페이스 폴더마다
//! links.json 하나: 연결 기록(links — front 가 만든 객체를 그대로 담는다)·마지막으로 연 시각(last_opened)·정리 대기
//! (pending). 기록은 앱 본체만 쓴다 — 메인·보조 창이 따로 고치지 않게 (tmp + rename).
//!
//! 연결이 살아 있다 = 이 프로세스에 그 사본의 감시자가 있다. 세션이 닫히면(prune) 감시자만 내리고 기록은 남는다 —
//! 크래시·앱 종료와 같은 처지가 되어, 다음에 워크스페이스를 열면 front 가 기록을 검사한다 (반영됐으면 정리 대기,
//! 아니면 끊긴 연결). 정리는 앱 시작 때(cleanup): 정리 대기 7일, 워크스페이스를 30일 안 열면 폴더째.
//!
//! 읽기 전용으로 열기(ticket unopenable-actions-buttons)는 연결이 아니다 — `<OS 임시>/superlite-open/<열 때마다 새
//! 폴더>/<파일 이름>` 에 받아 열기만 하고, 기록·감시 없이 다음 앱 시작의 cleanup 이 폴더째 지운다.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::mpsc::RecvTimeoutError;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, UNIX_EPOCH};

use serde_json::{json, Map, Value};
use tauri::{Emitter, Manager};

const DAY_MS: u64 = 24 * 60 * 60 * 1000;
/// 연결 기록에서 빠진 사본(반영 확인·그냥 끊기·무시)을 지우기까지 — 갱신 없음 (사용자 결정 2026-10-07)
const PENDING_KEEP_MS: u64 = 7 * DAY_MS;
/// 워크스페이스를 이만큼 안 열면 그 사본 폴더 통째 삭제 — 연결이 아니라 워크스페이스 기준 (사용자 결정 2026-10-07)
const WS_KEEP_MS: u64 = 30 * DAY_MS;
/// 사본 폴더 이벤트가 이만큼 끊기면 저장이 끝난 것으로 본다 — Office 류는 임시 파일 쓰기·이름 바꾸기·지우기를 연달아 한다
const QUIET: Duration = Duration::from_secs(1);
/// 워크스페이스 폴더 이름의 슬러그 길이 상한 — Windows 경로 길이(260) 여유
const SLUG_MAX: usize = 40;
/// 받기 예약의 유효 시간 — 받던 창이 새로고침·크래시로 사라지면 예약을 풀 쪽이 없다. 예약 시각과 사본에 마지막으로 쓴
/// 시각이 둘 다 이만큼 지났으면 묵은 것으로 본다 (받는 동안은 4MB 조각마다 사본에 쓴다 — 느린 링크의 조각 간격을 넉넉히)
const RECEIVE_HOLD_MS: u64 = 60 * 1000;

/// 연결 기록 한 줄 — front 가 만든 객체 그대로. native 가 읽는 키는 path·name·syncedHash 뿐
type Record = Map<String, Value>;

#[derive(Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct WsFile {
    /// 세션 root 문자열 (폴더 이름만으로는 되돌릴 수 없다)
    root: String,
    #[serde(default)]
    last_opened: u64,
    #[serde(default)]
    links: Vec<Record>,
    #[serde(default)]
    pending: Vec<Pending>,
}

/// 정리 대기 — 기록에서 빠진 사본. hash 는 빠질 때의 사본 해시 (cleanup 의 안전장치)
#[derive(serde::Serialize, serde::Deserialize)]
struct Pending {
    record: Record,
    since: u64,
    #[serde(default)]
    hash: Option<String>,
}

/// 사본 파일 스냅샷 — front 가 동기화 판정(hash)과 비교 대화상자(size·mtime)에 쓴다
#[derive(Clone, PartialEq, serde::Serialize)]
pub struct Snap {
    hash: String,
    size: u64,
    mtime: u64,
}

struct Ws {
    dir: PathBuf,
    file: WsFile,
    /// 경로 → 사본 감시자. drop 되면 감시 스레드도 끝난다
    live: HashMap<String, notify::RecommendedWatcher>,
    /// 받는 중인 경로 → 시작 시각. 창이 달라도(메인·보조) 같은 사본에 두 받기가 섞여 쓰지 않게 linked_begin 이 예약하고
    /// linked_add(성공)·linked_remove(실패 정리)가 푼다
    receiving: HashMap<String, u64>,
}

/// root → 워크스페이스 상태 (처음 닿을 때 links.json 에서 읽는다)
static WS: LazyLock<Mutex<HashMap<String, Ws>>> = LazyLock::new(Mutex::default);

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn sha_hex(bytes: &[u8]) -> String {
    use sha2::Digest as _;
    format!("{:x}", sha2::Sha256::digest(bytes))
}

pub(crate) fn sha256_file(path: &Path) -> std::io::Result<String> {
    use sha2::Digest as _;
    use std::io::Read as _;
    let mut f = std::fs::File::open(path)?;
    let mut h = sha2::Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(format!("{:x}", h.finalize()))
}

fn mtime_ms(m: &std::fs::Metadata) -> u64 {
    m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// 사본 스냅샷 — 없거나 못 읽으면(외부 앱이 저장 중 잠금) None
fn snapshot(path: &Path) -> Option<Snap> {
    let m = std::fs::metadata(path).ok()?;
    Some(Snap { hash: sha256_file(path).ok()?, size: m.len(), mtime: mtime_ms(&m) })
}

fn copies_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("remote-copies"))
}

/// 읽기 전용 사본 폴더 — 연결 기록 없이 받아 열기만 하는 사본
fn readonly_root() -> PathBuf {
    std::env::temp_dir().join("superlite-open")
}

/// 워크스페이스 폴더 이름 — root 의 ASCII 슬러그(영숫자·'-' 외는 '_', 연속 '_' 는 하나로) + sha256 8자리.
/// 슬러그는 사람이 읽으라고, 해시는 슬러그가 겹치는 다른 root 를 가르라고
fn ws_dir_name(root: &str) -> String {
    let mut slug = String::new();
    for c in root.chars() {
        let c = if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' };
        if !(c == '_' && slug.ends_with('_')) {
            slug.push(c);
        }
    }
    let slug: String = slug.trim_matches('_').chars().take(SLUG_MAX).collect();
    format!("{slug}-{}", &sha_hex(root.as_bytes())[..8])
}

/// 원격 경로 → 사본 하위 폴더 이름 (경로는 이름에 쓸 수 없는 문자·길이 문제가 있어 해시로 — 원래 경로는 기록에 있다)
fn path_dir_name(path: &str) -> String {
    sha_hex(path.as_bytes())[..16].to_string()
}

/// 사본 파일 이름 — 원래 이름 그대로(외부 앱 제목·확장자 연결), Windows 가 거부하는 것만 고친다
fn safe_name(name: &str) -> String {
    let mut s: String = name.chars().map(|c| if c < ' ' || r#"<>:"/\|?*"#.contains(c) { '_' } else { c }).collect();
    if s.is_empty() || s == "." || s == ".." {
        return "_".into();
    }
    if s.ends_with(['.', ' ']) {
        s.pop();
        s.push('_');
    }
    let stem = s.split('.').next().unwrap_or("").to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4 && (stem.starts_with("COM") || stem.starts_with("LPT")) && stem.ends_with(|c: char| c.is_ascii_digit()));
    if reserved {
        s.insert(0, '_');
    }
    s
}

/// 기록의 사본 이름이 파일명 한 조각인가 — 빈 이름·구분자·'..' 면 copy_file 의 경로가 사본 폴더를 벗어난다
/// (linked_remove 가 그 부모를 지운다). front 는 linked_begin 이 준 이름만 보내지만 native 가 다시 막는다
fn check_record(r: &Record) -> Result<(), String> {
    let name = rec_str(r, "name");
    if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\']) || rec_str(r, "path").is_empty() {
        return Err(format!("연결 기록이 올바르지 않다: '{name}'"));
    }
    Ok(())
}

fn rec_str<'a>(r: &'a Record, key: &str) -> &'a str {
    r.get(key).and_then(Value::as_str).unwrap_or("")
}

fn copy_file(dir: &Path, r: &Record) -> PathBuf {
    dir.join(path_dir_name(rec_str(r, "path"))).join(rec_str(r, "name"))
}

fn read_file(dir: &Path) -> Option<WsFile> {
    serde_json::from_slice(&std::fs::read(dir.join("links.json")).ok()?).ok()
}

/// links.json 쓰기 — tmp 에 쓴 뒤 rename (state.json 과 같은 방식). 실패는 로그만
fn save(dir: &Path, file: &WsFile) {
    let path = dir.join("links.json");
    let tmp = dir.join("links.json.tmp");
    let json = serde_json::to_vec(file).expect("연결 기록 직렬화는 실패할 수 없다");
    if let Err(e) = std::fs::write(&tmp, json).and_then(|()| std::fs::rename(&tmp, &path)) {
        eprintln!("superlite: 연결 기록 저장 실패 {}: {e}", path.display());
    }
}

/// root 의 워크스페이스 상태 — 맵에 없으면 links.json 에서 읽는다. create 가 아니면 폴더가 없을 때 None
fn ws<'a>(map: &'a mut HashMap<String, Ws>, app: &tauri::AppHandle, root: &str, create: bool) -> Result<Option<&'a mut Ws>, String> {
    if !map.contains_key(root) {
        let dir = copies_root(app)?.join(ws_dir_name(root));
        let file = match read_file(&dir) {
            Some(f) => f,
            None if create => {
                std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
                let f = WsFile { root: root.to_string(), last_opened: now_ms(), ..Default::default() };
                save(&dir, &f);
                f
            }
            None if dir.is_dir() => WsFile { root: root.to_string(), ..Default::default() },
            None => return Ok(None),
        };
        map.insert(root.to_string(), Ws { dir, file, live: HashMap::new(), receiving: HashMap::new() });
    }
    Ok(map.get_mut(root))
}

/// 사본 감시 시작 — 내용이 바뀌면 linked-changed {root, path, local} 를 모든 창에 방송한다 (front 가 root 로 자기 세션을
/// 고른다 — 세션은 창을 옮겨 다닌다)
fn start_watch(app: &tauri::AppHandle, root: &str, file: PathBuf, path: &str, initial: Option<Snap>) -> Option<notify::RecommendedWatcher> {
    let (app, root, path) = (app.clone(), root.to_string(), path.to_string());
    watch_copy(file, initial, move |snap| {
        let _ = app.emit("linked-changed", json!({"root": root, "path": path, "local": snap}));
    })
}

/// 사본 감시 — 파일이 아니라 사본이 든 폴더를 비재귀로 본다 (Office 류는 임시 파일에 쓰고 이름을 바꿔 원본을 교체한다 —
/// 파일을 보면 교체 뒤 옛 inode 에 붙어 있게 된다). 이벤트가 QUIET 동안 끊기면 사본을 다시 재고, 내용(해시)이 마지막으로
/// 알린 것과 다를 때만 on_change. 잠금 파일(~$x.docx)·시각만 바뀐 경우는 여기서 걸러진다. 감시자가 drop 되면 스레드도 끝난다
fn watch_copy(file: PathBuf, initial: Option<Snap>, on_change: impl Fn(Snap) + Send + 'static) -> Option<notify::RecommendedWatcher> {
    use notify::Watcher as _;
    let dir = file.parent()?.to_path_buf();
    let (tx, rx) = std::sync::mpsc::channel::<()>();
    let mut w = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        if res.is_ok_and(|ev| !matches!(ev.kind, notify::EventKind::Access(_))) {
            let _ = tx.send(());
        }
    })
    .map_err(|e| eprintln!("superlite: 사본 감시 생성 실패: {e}"))
    .ok()?;
    w.watch(&dir, notify::RecursiveMode::NonRecursive)
        .map_err(|e| eprintln!("superlite: 사본 감시 시작 실패 {}: {e}", dir.display()))
        .ok()?;
    std::thread::spawn(move || {
        let mut last = initial;
        while rx.recv().is_ok() {
            loop {
                match rx.recv_timeout(QUIET) {
                    Ok(()) => continue,
                    Err(RecvTimeoutError::Timeout) => break,
                    Err(RecvTimeoutError::Disconnected) => return,
                }
            }
            let Ok(m) = std::fs::metadata(&file) else { continue }; // 저장 중 잠깐 없다 — 다음 이벤트가 다시 잰다
            if last.as_ref().is_some_and(|l| l.size == m.len() && l.mtime == mtime_ms(&m)) {
                continue;
            }
            // 저장 직후 외부 앱이 잠그고 있으면 읽기가 실패한다 — 잠시 뒤 다시 (최대 5번)
            let mut snap = None;
            for _ in 0..5 {
                snap = snapshot(&file);
                if snap.is_some() {
                    break;
                }
                std::thread::sleep(QUIET);
            }
            let Some(snap) = snap else { continue };
            let changed = last.as_ref().is_none_or(|l| l.hash != snap.hash);
            last = Some(snap.clone());
            if changed {
                on_change(snap);
            }
        }
    });
    Some(w)
}

/// 세션 목록에 없는 root 의 감시자를 내린다 — 세션 탭 닫기·창 닫기. 기록은 남는다 (다음 열기 때 front 가 검사).
/// sync_open 이 레지스트리 변경마다 부른다
pub fn prune(roots: &HashSet<String>) {
    for (root, ws) in WS.lock().unwrap().iter_mut() {
        if !roots.contains(root) && !ws.live.is_empty() {
            ws.live.clear();
            // 30일 규칙의 기준은 마지막으로 쓴 때 — 오래 켜 둔 워크스페이스가 다음 시작에 지워지지 않게 닫는 때도 적는다
            ws.file.last_opened = now_ms();
            save(&ws.dir, &ws.file);
        }
    }
}

/// 앱 시작 때 정리 — 살아 있는 연결이 없는 시점이다. 워크스페이스를 30일 안 열었으면 폴더째, 정리 대기는 7일 지난
/// 것을 지운다. 안전장치: 정리 대기에 든 뒤 사본이 바뀌었으면(외부 앱에서 계속 저장했다) 지우지 않고 기록으로
/// 되돌린다 — 다음 열기 때 끊긴 연결로 보인다. 읽기 전용 사본 폴더(readonly_root)는 통째로 지운다 — 외부 앱이 아직
/// 쥔 파일은 남고 다음 시작에 다시. 실패는 무시
pub fn cleanup(app: &tauri::AppHandle) {
    let _ = std::fs::remove_dir_all(readonly_root());
    if let Ok(root) = copies_root(app) {
        cleanup_dir(&root, now_ms());
    }
}

fn cleanup_dir(root: &Path, now: u64) {
    let Ok(rd) = std::fs::read_dir(root) else { return };
    for dir in rd.flatten().map(|e| e.path()).filter(|p| p.is_dir()) {
        let Some(mut file) = read_file(&dir) else {
            // 기록 없는 폴더(기록을 쓰기 전 중단) — 폴더 수정 시각으로 30일
            let old = std::fs::metadata(&dir).map(|m| now.saturating_sub(mtime_ms(&m)) > WS_KEEP_MS).unwrap_or(false);
            if old {
                let _ = std::fs::remove_dir_all(&dir);
            }
            continue;
        };
        if now.saturating_sub(file.last_opened) > WS_KEEP_MS {
            let _ = std::fs::remove_dir_all(&dir);
            continue;
        }
        let mut changed = false;
        let mut keep = Vec::new();
        for p in std::mem::take(&mut file.pending) {
            if now.saturating_sub(p.since) <= PENDING_KEEP_MS {
                keep.push(p);
                continue;
            }
            changed = true;
            let path = rec_str(&p.record, "path").to_string();
            let cur = sha256_file(&copy_file(&dir, &p.record)).ok();
            let linked = file.links.iter().any(|r| rec_str(r, "path") == path);
            if cur.is_some() && cur != p.hash && !linked {
                file.links.push(p.record);
                continue;
            }
            let pdir = dir.join(path_dir_name(&path));
            if !linked && std::fs::remove_dir_all(&pdir).is_err() && pdir.exists() {
                keep.push(p); // 잠겨 못 지웠다 — 다음 시작에 다시
            }
        }
        file.pending = keep;
        if changed {
            save(&dir, &file);
        }
    }
}

/// 기록에서 빼 정리 대기로 — 사본이 남는다. 감시자도 내린다
fn retire(ws: &mut Ws, path: &str, hash: Option<String>, since: u64) {
    ws.live.remove(path);
    if let Some(i) = ws.file.links.iter().position(|r| rec_str(r, "path") == path) {
        let record = ws.file.links.remove(i);
        ws.file.pending.push(Pending { record, since, hash });
    }
}

/// 사본 폴더(연결 사본·읽기 전용 사본) 안의 경로인지 — 임의 로컬 파일을 읽거나 실행하는 통로가 되지 않게
/// (open_externally·linked_read 공통)
fn inside(app: &tauri::AppHandle, path: &str) -> Result<PathBuf, String> {
    let p = Path::new(path).canonicalize().map_err(|e| format!("사본이 없다: {e}"))?;
    let roots = [copies_root(app)?, readonly_root()];
    if !roots.iter().any(|r| r.canonicalize().is_ok_and(|r| p.starts_with(r))) {
        return Err(format!("사본 폴더 밖의 경로다: {path}"));
    }
    Ok(p)
}

/// 읽기 전용 사본의 자리 — 열 때마다 새 폴더라 같은 이름 두 파일·외부 앱이 쥔 이전 사본과 부딪히지 않는다
static READONLY_NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// 읽기 전용으로 열 사본 경로 (폴더는 만들어 둔다) — front 가 받아 쓰고 open_externally 로 연다
#[tauri::command]
pub fn readonly_file(name: String) -> Result<String, String> {
    let n = READONLY_NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let dir = readonly_root().join(format!("{}-{}-{n}", now_ms(), std::process::id()));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(safe_name(&name)).to_string_lossy().into_owned())
}

/// 워크스페이스의 연결 기록 — front 가 세션을 열 때(메인 창) 묻는다. 마지막으로 연 시각을 갱신하고(30일 규칙),
/// 기록마다 live(이 프로세스에 감시자가 있다)와 사본의 지금 스냅샷(local, 없으면 null)을 붙인다.
/// 사본 폴더가 아직 없는 워크스페이스는 만들지 않고 빈 목록
#[tauri::command]
pub async fn linked_list(app: tauri::AppHandle, root: String) -> Result<Value, String> {
    let (dir, items) = {
        let mut map = WS.lock().unwrap();
        let Some(ws) = ws(&mut map, &app, &root, false)? else {
            return Ok(json!({"dir": null, "items": []}));
        };
        ws.file.last_opened = now_ms();
        save(&ws.dir, &ws.file);
        let items: Vec<(Record, bool, PathBuf)> =
            ws.file.links.iter().map(|r| (r.clone(), ws.live.contains_key(rec_str(r, "path")), copy_file(&ws.dir, r))).collect();
        (ws.dir.clone(), items)
    };
    // 해시는 락 밖에서 (큰 사본)
    let items = tauri::async_runtime::spawn_blocking(move || {
        items
            .into_iter()
            .map(|(mut r, live, file)| {
                r.insert("live".into(), json!(live));
                // local 이 null 인데 exists 면 외부 앱이 읽기까지 막고 있다 — front 는 반영됨으로 치지 않는다
                r.insert("local".into(), json!(snapshot(&file)));
                r.insert("exists".into(), json!(file.exists()));
                r.insert("file".into(), json!(file.to_string_lossy()));
                Value::Object(r)
            })
            .collect::<Vec<_>>()
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(json!({"dir": dir.to_string_lossy(), "items": items}))
}

/// Open Externally 시작 — 그 경로의 기록이 있으면 status live(감시 중 — 사본을 다시 열기만)·broken(끊긴 연결 —
/// 새로 받으면 미반영 사본을 덮는다)과 그 사본 경로. 없으면 new 와 받을 자리(폴더는 만들어 두고 받기를 예약한다 —
/// 다른 창이 이미 받는 중이면 busy). name 은 front 가 검사한 파일명 한 조각.
/// 같은 경로가 정리 대기에 있으면 cleanup 과 같은 안전장치: 대기에 든 뒤 사본이 바뀌었거나(정리 대기 뒤에도 외부 앱에서
/// 계속 저장했다) 있는데 읽지 못하면 기록으로 되돌려 broken — 그대로면 대기에서 빼고 new (내용이 원본에 이미 있어
/// 새로 받아 덮어도 잃을 것이 없다). 해시는 락 밖에서
#[tauri::command]
pub async fn linked_begin(app: tauri::AppHandle, root: String, path: String, name: String) -> Result<Value, String> {
    let retired = {
        let mut map = WS.lock().unwrap();
        let ws = ws(&mut map, &app, &root, true)?.ok_or("사본 폴더를 만들지 못했다")?;
        if let Some(r) = ws.file.links.iter().find(|r| rec_str(r, "path") == path) {
            let status = if ws.live.contains_key(&path) { "live" } else { "broken" };
            return Ok(json!({"status": status, "file": copy_file(&ws.dir, r).to_string_lossy()}));
        }
        ws.file.pending.iter().find(|p| rec_str(&p.record, "path") == path).map(|p| copy_file(&ws.dir, &p.record))
    };
    // 정리 대기 사본의 지금 — None: 없음, Some(None): 있는데 못 읽음, Some(Some(h)): 해시
    let now = match retired {
        Some(f) => Some(tauri::async_runtime::spawn_blocking(move || f.exists().then(|| sha256_file(&f).ok())).await.map_err(|e| e.to_string())?),
        None => None,
    };
    let mut map = WS.lock().unwrap();
    let ws = ws(&mut map, &app, &root, true)?.ok_or("사본 폴더를 만들지 못했다")?;
    if let Some(i) = ws.file.pending.iter().position(|p| rec_str(&p.record, "path") == path) {
        let p = ws.file.pending.remove(i);
        let edited = matches!(&now, Some(Some(cur)) if cur.as_ref() != p.hash.as_ref()) || matches!(now, Some(Some(None)));
        if edited {
            let file = copy_file(&ws.dir, &p.record);
            ws.file.links.push(p.record);
            save(&ws.dir, &ws.file);
            return Ok(json!({"status": "broken", "file": file.to_string_lossy()}));
        }
        save(&ws.dir, &ws.file);
    }
    let at = now_ms();
    let pdir = ws.dir.join(path_dir_name(&path));
    let file = pdir.join(safe_name(&name));
    if let Some(&since) = ws.receiving.get(&path) {
        let wrote = std::fs::metadata(&file).map(|m| mtime_ms(&m)).unwrap_or(0);
        if at.saturating_sub(since.max(wrote)) < RECEIVE_HOLD_MS {
            return Ok(json!({"status": "busy"}));
        }
    }
    std::fs::create_dir_all(&pdir).map_err(|e| e.to_string())?;
    ws.receiving.insert(path, at);
    Ok(json!({"status": "new", "file": file.to_string_lossy()}))
}

/// 받은 사본을 연결로 등록 — record 는 front 가 만든 기록(path·name(사본 파일 이름)·기준점 등). 사본 해시를
/// syncedHash 로 넣고 감시를 시작한 뒤 스냅샷을 돌려준다. 같은 세션의 다른 창(보조 창에서 열었으면 메인 창)이
/// 목록을 다시 읽도록 linked-list-changed 방송
#[tauri::command]
pub async fn linked_add(app: tauri::AppHandle, root: String, mut record: Record) -> Result<Snap, String> {
    check_record(&record)?;
    let dir = copies_root(&app)?.join(ws_dir_name(&root));
    let file = copy_file(&dir, &record);
    let f2 = file.clone();
    let snap = tauri::async_runtime::spawn_blocking(move || snapshot(&f2)).await.map_err(|e| e.to_string())?.ok_or("사본을 읽지 못했다")?;
    record.insert("syncedHash".into(), json!(snap.hash));
    let path = rec_str(&record, "path").to_string();
    {
        let mut map = WS.lock().unwrap();
        let ws = ws(&mut map, &app, &root, true)?.ok_or("사본 폴더를 만들지 못했다")?;
        // 감시를 못 걸면 등록하지 않는다 — 기록만 남으면 다음 목록 맞추기가 반영된 연결로 보고 조용히 정리 대기로 보낸다
        let w = start_watch(&app, &root, file, &path, Some(snap.clone())).ok_or("사본 감시를 시작하지 못했다")?;
        ws.receiving.remove(&path);
        ws.live.insert(path.clone(), w);
        ws.file.links.retain(|r| rec_str(r, "path") != path);
        ws.file.links.push(record);
        ws.file.last_opened = now_ms();
        save(&ws.dir, &ws.file);
    }
    let _ = app.emit("linked-list-changed", json!({"root": root}));
    Ok(snap)
}

/// 기록 갱신 (기준점·동기화 시각·모드) — 같은 path 의 기록을 통째로 바꾼다. 없으면 무동작 (그 사이 끊겼다)
#[tauri::command]
pub fn linked_put(app: tauri::AppHandle, root: String, record: Record) -> Result<(), String> {
    check_record(&record)?;
    let mut map = WS.lock().unwrap();
    let Some(ws) = ws(&mut map, &app, &root, false)? else { return Ok(()) };
    let path = rec_str(&record, "path").to_string();
    if let Some(r) = ws.file.links.iter_mut().find(|r| rec_str(r, "path") == path) {
        *r = record;
        ws.file.last_opened = now_ms();
        save(&ws.dir, &ws.file);
    }
    Ok(())
}

/// 끊긴 연결 복구 — 감시를 다시 시작한다 (이미 있으면 그대로). 사본의 지금 스냅샷
#[tauri::command]
pub async fn linked_watch(app: tauri::AppHandle, root: String, path: String) -> Result<Option<Snap>, String> {
    let file = {
        let mut map = WS.lock().unwrap();
        let ws = ws(&mut map, &app, &root, false)?.ok_or("연결 기록이 없다")?;
        let r = ws.file.links.iter().find(|r| rec_str(r, "path") == path).ok_or("연결 기록이 없다")?;
        copy_file(&ws.dir, r)
    };
    let f2 = file.clone();
    let snap = tauri::async_runtime::spawn_blocking(move || snapshot(&f2)).await.map_err(|e| e.to_string())?;
    let mut map = WS.lock().unwrap();
    if let Some(ws) = ws(&mut map, &app, &root, false)? {
        if let std::collections::hash_map::Entry::Vacant(e) = ws.live.entry(path) {
            let w = start_watch(&app, &root, file, e.key(), snap.clone()).ok_or("사본 감시를 시작하지 못했다")?;
            e.insert(w);
        }
    }
    Ok(snap)
}

/// 연결 끊기·무시·사본 삭제 — 감시자를 내리고 기록에서 뺀다. delete 면 사본 폴더를 지우고(잠겨 못 지우면 정리 대기로
/// 남겨 다음 시작에 다시), 아니면 정리 대기(7일)로. 다른 창이 목록을 다시 읽도록 방송
#[tauri::command]
pub async fn linked_remove(app: tauri::AppHandle, root: String, path: String, delete: bool) -> Result<(), String> {
    let file = {
        let mut map = WS.lock().unwrap();
        let Some(ws) = ws(&mut map, &app, &root, false)? else { return Ok(()) };
        // 감시자부터 — Windows 는 감시 중인 폴더를 지우지 못한다
        ws.live.remove(&path);
        ws.receiving.remove(&path);
        let Some(r) = ws.file.links.iter().find(|r| rec_str(r, "path") == path) else {
            // 기록이 없다 = 받다 실패한 자리 (front receive) — delete 면 그 폴더를 치운다. linked_begin 이 new 를 줬으니
            // 같은 경로의 정리 대기는 이미 없다 (있던 것은 원본에 반영된 내용이라 지워도 잃을 것이 없었다)
            if delete {
                let _ = std::fs::remove_dir_all(ws.dir.join(path_dir_name(&path)));
            }
            return Ok(());
        };
        copy_file(&ws.dir, r)
    };
    let gone = delete && file.parent().is_some_and(|d| std::fs::remove_dir_all(d).is_ok());
    let f2 = file.clone();
    let hash = tauri::async_runtime::spawn_blocking(move || sha256_file(&f2).ok()).await.map_err(|e| e.to_string())?;
    {
        let mut map = WS.lock().unwrap();
        let Some(ws) = ws(&mut map, &app, &root, false)? else { return Ok(()) };
        if gone {
            ws.file.links.retain(|r| rec_str(r, "path") != path);
        } else {
            // 삭제 요청인데 못 지웠으면 since 0 — 다음 시작의 정리가 바로 지운다
            retire(ws, &path, hash, if delete { 0 } else { now_ms() });
        }
        save(&ws.dir, &ws.file);
    }
    let _ = app.emit("linked-list-changed", json!({"root": root}));
    Ok(())
}

/// 사본 범위 읽기(base64) — front 가 4MB 조각으로 원격에 올린다. 사본 폴더 안만
#[tauri::command]
pub async fn linked_read(app: tauri::AppHandle, path: String, offset: u64, len: u64) -> Result<String, String> {
    use base64::Engine as _;
    use std::io::{Read as _, Seek as _};
    let p = inside(&app, &path)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut f = std::fs::File::open(&p).map_err(|e| e.to_string())?;
        f.seek(std::io::SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
        let mut buf = Vec::new();
        f.take(len).read_to_end(&mut buf).map_err(|e| e.to_string())?;
        Ok(base64::engine::general_purpose::STANDARD.encode(buf))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 사본의 지금 스냅샷 (없거나 잠겨 못 읽으면 null) — 업로드 직전 기준 해시. 사본 폴더 안만
#[tauri::command]
pub async fn linked_snapshot(app: tauri::AppHandle, path: String) -> Result<Option<Snap>, String> {
    let p = inside(&app, &path)?;
    tauri::async_runtime::spawn_blocking(move || snapshot(&p)).await.map_err(|e| e.to_string())
}

/// 사본(연결·읽기 전용)을 OS 기본 앱으로 연다 (open crate — Windows ShellExecute·macOS open·Linux xdg-open). 사본 폴더 안의
/// 경로만 받는다 — 임의 로컬 파일 실행 통로가 되지 않게. 종료는 기다리지 않는다
#[tauri::command]
pub fn open_externally(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let p = inside(&app, &path)?;
    open::that_detached(&p).map_err(|e| format!("외부 앱 실행 실패: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ws_dir_name_is_ascii_slug_plus_hash() {
        let n = ws_dir_name("ssh://devbox/home/hve/프로젝트");
        assert!(n.starts_with("ssh_devbox_home_hve-"), "{n}");
        assert_eq!(n.len(), "ssh_devbox_home_hve-".len() + 8);
        assert_ne!(ws_dir_name("C:\\work\\a"), ws_dir_name("C:/work/a"));
        assert!(ws_dir_name(&"x".repeat(200)).len() <= SLUG_MAX + 9);
    }

    /// 감시 테스트용 — 사본 폴더 하나와 알림 수신 채널
    fn watched(tag: &str) -> (PathBuf, PathBuf, notify::RecommendedWatcher, std::sync::mpsc::Receiver<Snap>) {
        let dir = std::env::temp_dir().join(format!("superlite-linked-test-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("report.docx");
        std::fs::write(&file, b"v1").unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let w = watch_copy(file.clone(), snapshot(&file), move |s| {
            let _ = tx.send(s);
        })
        .unwrap();
        (dir, file, w, rx)
    }

    const WAIT: Duration = Duration::from_millis(2500);

    #[test]
    fn watch_reports_content_change_once() {
        let (dir, file, _w, rx) = watched("plain");
        // 파일 시각은 거친 틱(overlayfs 4ms)이라 준비 직후 같은 틱의 같은 크기 쓰기는 크기·시각 지름길이 못 가른다 —
        // 실제 저장은 받고 수 초 뒤라 틱이 다르다. 한 틱을 넘긴 뒤 쓴다
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(&file, b"v2").unwrap();
        std::fs::write(&file, b"v3").unwrap(); // 저장이 여러 번 쓰기로 와도 조용해진 뒤 한 번
        let s = rx.recv_timeout(WAIT).expect("변경 알림");
        assert_eq!(s.hash, sha_hex(b"v3"));
        assert!(rx.recv_timeout(WAIT).is_err(), "알림은 한 번");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn watch_ignores_touch_and_lock_files() {
        let (dir, file, _w, rx) = watched("touch");
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(&file, b"v1").unwrap(); // 같은 내용 — 시각만 바뀐다
        std::fs::write(dir.join("~$report.docx"), b"lock").unwrap(); // Office 잠금 파일
        assert!(rx.recv_timeout(WAIT).is_err(), "내용이 같으면 알리지 않는다");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn watch_follows_office_style_replace_save() {
        // Word 저장 흉내 — 임시 파일에 쓰고, 원본을 백업 이름으로 옮기고, 임시 파일을 원본 이름으로, 백업 삭제
        let (dir, file, _w, rx) = watched("office");
        let tmp = dir.join("~WRL0001.tmp");
        std::fs::write(&tmp, b"saved by word").unwrap();
        let bak = dir.join("~WRD0000.tmp");
        std::fs::rename(&file, &bak).unwrap();
        std::fs::rename(&tmp, &file).unwrap();
        std::fs::remove_file(&bak).unwrap();
        let s = rx.recv_timeout(WAIT).expect("교체 저장 알림");
        assert_eq!(s.hash, sha_hex(b"saved by word"));
        // 교체 뒤에도 같은 감시가 계속 잡는다
        std::fs::write(&file, b"second save").unwrap();
        assert_eq!(rx.recv_timeout(WAIT).expect("두 번째 저장").hash, sha_hex(b"second save"));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 정리 테스트용 워크스페이스 폴더 — 기록 links.json 과 pending 사본 하나
    fn ws_with_pending(root: &Path, name: &str, last_opened: u64, since: u64, copy: &[u8], hash_at_retire: &[u8]) -> PathBuf {
        let dir = root.join(name);
        let path = format!("docs/{name}.docx");
        let pdir = dir.join(path_dir_name(&path));
        std::fs::create_dir_all(&pdir).unwrap();
        std::fs::write(pdir.join("a.docx"), copy).unwrap();
        let record: Record = serde_json::from_value(json!({"path": path, "name": "a.docx", "syncedHash": "x"})).unwrap();
        let file = WsFile {
            root: name.into(),
            last_opened,
            links: Vec::new(),
            pending: vec![Pending { record, since, hash: Some(sha_hex(hash_at_retire)) }],
        };
        save(&dir, &file);
        pdir
    }

    #[test]
    fn cleanup_rules() {
        let root = std::env::temp_dir().join(format!("superlite-linked-cleanup-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let now = 100 * DAY_MS;
        // 30일 넘게 안 연 워크스페이스 — 폴더째
        let old_ws = ws_with_pending(&root, "old", now - 31 * DAY_MS, now - DAY_MS, b"c", b"c");
        // 정리 대기 8일, 사본 그대로 — 지운다
        let expired = ws_with_pending(&root, "expired", now - DAY_MS, now - 8 * DAY_MS, b"c", b"c");
        // 정리 대기 3일 — 남긴다
        let fresh = ws_with_pending(&root, "fresh", now - DAY_MS, now - 3 * DAY_MS, b"c", b"c");
        // 정리 대기 8일인데 대기에 든 뒤 사본이 바뀌었다 — 지우지 않고 기록으로 되돌린다
        let edited = ws_with_pending(&root, "edited", now - DAY_MS, now - 8 * DAY_MS, b"edited later", b"c");
        cleanup_dir(&root, now);
        assert!(!old_ws.parent().unwrap().exists(), "30일 규칙");
        assert!(!expired.exists(), "7일 규칙");
        assert!(fresh.exists(), "7일 전에는 남긴다");
        assert!(edited.exists(), "바뀐 사본은 지우지 않는다");
        let f = read_file(edited.parent().unwrap()).unwrap();
        assert_eq!(f.links.len(), 1, "끊긴 연결로 되돌린다");
        assert!(f.pending.is_empty());
        assert_eq!(read_file(fresh.parent().unwrap()).unwrap().pending.len(), 1);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn safe_name_keeps_name_and_fixes_windows_rejects() {
        assert_eq!(safe_name("보고서.docx"), "보고서.docx");
        assert_eq!(safe_name("a:b?.pdf"), "a_b_.pdf");
        assert_eq!(safe_name("con.txt"), "_con.txt");
        assert_eq!(safe_name("COM1"), "_COM1");
        assert_eq!(safe_name("report."), "report_");
        assert_eq!(safe_name("COMPANY.docx"), "COMPANY.docx");
    }
}
