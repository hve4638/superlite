//! 연결별 파일 감시 — 75ms 집계·경로별 coalesce, 상한 초과 시 overflow 강등.
//! Linux 는 디렉터리마다 비재귀 inotify 감시를 직접 걸어 산출물 폴더 안으로 내려가지 않는다 (상한·부분 감시·watchLimited 알림),
//! 그 밖은 root 재귀 감시 하나 (ReadDirectoryChangesW·FSEvents 는 폴더 수와 무관하게 핸들 하나다).

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};

/// 워처 슬롯 — 연결이 쥔다. 연결 종료로 이 Arc 가 떨어지면 워처(및 집계·등록 태스크)도 함께 정리된다
pub(crate) type WatcherSlot = Arc<Mutex<Option<Watch>>>;

/// 필터(event_allowed)를 건너뛰는 경로 — 루트 상대 와이어 경로. 연결 스코프 (와이어 v38 watchPaths,
/// ticket external-shared-link): Open Externally 연결 파일이 node_modules·dist 깊은 곳에 있어도 바깥 변경을 받는다.
/// 재귀 워처(Linux 밖)는 이미 그 폴더까지 등록돼 있어 버리지 않을 뿐이고, Linux 는 그 파일의 부모 폴더를 따로 건다(extra_changed)
pub(crate) type WatchExtra = Arc<Mutex<HashSet<String>>>;

/// 워처 이벤트 배치 상한 — 넘으면 경로 나열 대신 overflow(전체 리프레시 신호)로 강등.
/// 대량 변경(브랜치 전환 등)은 경로를 다 나르는 것보다 전체 리프레시가 싸다.
const WATCH_BATCH_CAP: usize = 1_000;

/// 연결의 워처. Linux 는 건 디렉터리 목록을 들고 데몬 전체 감시 수(WATCH_COUNT)에 반영한다
pub(crate) struct Watch {
    // Linux 밖에서는 drop 까지 쥐고 있을 뿐이다 (재귀 감시 하나)
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    w: notify::RecommendedWatcher,
    #[cfg(target_os = "linux")]
    lin: linux::Dirs,
}

/// root 감시 시작. 이벤트는 75ms 집계·경로별 coalesce 후 fsChanges 로 tx 에 푸시.
/// 워처를 slot 에 담는다 — slot 이 drop 되면 감시·집계 태스크가 함께 끝난다.
/// 심링크는 따라가지 않는다 (attach root 봉쇄와 일관 — 루트 밖 경로가 이벤트로 새지 않게).
/// ponytail: 워처는 연결(attach) 단위라 같은 폴더를 연 창이 N 개면 등록도 N 배다 — 산출물 폴더를 건너뛴 뒤라
///           폴더 하나의 몫이 작아 연결끼리 공유하지 않는다 (사용자 결정 2026-11-02, ticket daemon-inotify-exhaustion).
///           제외 목록은 하드코딩 (gitignore 미반영 — 같은 결정).
pub(crate) fn start_watcher(root: PathBuf, tx: UnboundedSender<String>, slot: WatcherSlot, extra: WatchExtra) {
    use notify::event::{EventKind, ModifyKind};
    use notify::Watcher as _;

    let (raw_tx, mut raw_rx) = unbounded_channel::<(String, &'static str)>();
    #[cfg(target_os = "linux")]
    let (op_tx, op_rx) = unbounded_channel::<linux::Op>();
    #[cfg(target_os = "linux")]
    let cb_ops = op_tx.clone();
    let cb_root = root.clone();
    // 콜백은 notify 스레드에서 돈다 — 분류·필터만 하고 집계는 tokio 태스크로 넘긴다.
    // 감시 추가·해제도 여기서 하면 안 된다 (watch() 는 이 스레드의 응답을 기다린다) — Linux 는 등록 태스크로 넘긴다
    let cb = move |res: Result<notify::Event, notify::Error>| {
        let Ok(ev) = res else { return };
        #[cfg(target_os = "linux")]
        linux::track(&ev, &cb_ops);
        let kind = match ev.kind {
            EventKind::Access(_) => return,
            EventKind::Create(_) => "create",
            EventKind::Remove(_) => "delete",
            EventKind::Modify(ModifyKind::Name(_)) => "", // rename — 경로별 존재 여부로 판정
            EventKind::Modify(_) => "change",
            _ => "",
        };
        for p in &ev.paths {
            let Ok(rel) = p.strip_prefix(&cb_root) else { continue };
            let rel = crate::wire_rel(&rel.to_string_lossy());
            if rel.is_empty() || !(event_allowed(&rel) || extra.lock().unwrap().contains(&rel)) {
                continue;
            }
            // rename/불명 이벤트는 존재하면 create, 없으면 delete 로 — 프론트는 둘 다 처리한다
            let kind = if kind.is_empty() { if p.exists() { "create" } else { "delete" } } else { kind };
            if raw_tx.send((rel, kind)).is_err() {
                return; // 집계 태스크 종료 — 연결이 끊겼다
            }
        }
    };
    let watcher =
        match notify::RecommendedWatcher::new(cb, notify::Config::default().with_follow_symlinks(false)) {
            Ok(w) => w,
            Err(e) => {
                eprintln!("superlite-daemon: 워처 생성 실패: {e}");
                return;
            }
        };
    #[cfg(target_os = "linux")]
    {
        *slot.lock().unwrap() = Some(Watch { w: watcher, lin: linux::Dirs::new(root.clone(), tx.clone()) });
        let _ = op_tx.send(linux::Op::Add(root.clone()));
        drop(op_tx); // 남는 송신자는 콜백 몫 — 워처가 drop 되면 등록 태스크도 끝난다
        linux::spawn_ops(Arc::downgrade(&slot), op_rx);
    }
    // WHY: 재귀 등록은 트리 전체를 걷는 블로킹 작업 — read 루프에서 하면 attach 직후의
    //      모든 요청(부팅이 기다리는 readDir 등)이 등록 완료까지 멈춘다.
    #[cfg(not(target_os = "linux"))]
    {
        let mut watcher = watcher;
        let root = root.clone();
        tokio::task::spawn_blocking(move || match watcher.watch(&root, notify::RecursiveMode::Recursive) {
            Ok(()) => *slot.lock().unwrap() = Some(Watch { w: watcher }),
            Err(e) => eprintln!("superlite-daemon: 감시 시작 실패 {}: {e}", root.display()),
        });
    }

    tokio::spawn(async move {
        loop {
            let Some((path, kind)) = raw_rx.recv().await else { return };
            // 첫 이벤트부터 75ms 창으로 모은다 (VS Code 의 집계 창과 동일한 감각)
            let deadline = tokio::time::Instant::now() + Duration::from_millis(75);
            let mut batch: HashMap<String, &'static str> = HashMap::new();
            let mut overflow = false;
            coalesce(&mut batch, path, kind);
            loop {
                match tokio::time::timeout_at(deadline, raw_rx.recv()).await {
                    Ok(Some((p, k))) => {
                        if batch.len() >= WATCH_BATCH_CAP {
                            overflow = true; // 창이 끝날 때까지 마저 버린다
                        } else {
                            coalesce(&mut batch, p, k);
                        }
                    }
                    Ok(None) => return,
                    Err(_) => break,
                }
            }
            let msg = if overflow {
                json!({"event": "fsChanges", "overflow": true, "changes": []})
            } else {
                let changes: Vec<Value> = batch
                    .into_iter()
                    .map(|(path, kind)| json!({"path": path, "kind": kind}))
                    .collect();
                if changes.is_empty() {
                    continue; // 전부 상쇄됨 (create+delete)
                }
                json!({"event": "fsChanges", "changes": changes})
            };
            if tx.send(msg.to_string()).is_err() {
                return;
            }
        }
    });
}

/// 같은 창 안의 이벤트를 경로별로 접는다: create 후 delete 는 상쇄, delete 후 create 는
/// change(내용 교체), create 후 change 는 create 유지, 그 외엔 마지막이 이긴다.
fn coalesce(batch: &mut HashMap<String, &'static str>, path: String, kind: &'static str) {
    match (batch.get(path.as_str()).copied(), kind) {
        (Some("create"), "delete") => {
            batch.remove(path.as_str());
        }
        (Some("create"), "change") => {}
        (Some("delete"), "create") => {
            batch.insert(path, "change");
        }
        _ => {
            batch.insert(path, kind);
        }
    }
}

/// 심층 churn 을 버리는 디렉터리 — 직계 자식 이벤트까지만 통과. Linux 는 이 폴더 자체만 감시하고 안으로 내려가지 않는다.
/// VS Code watcherExclude 의 감각인데 설정 시스템이 없으므로 흔한 산출물을 하드코딩한다.
const DEEP_EXCLUDED: [&str; 5] = ["node_modules", "target", "dist", ".venv", "__pycache__"];

/// 감시 이벤트 필터:
/// .git 은 1단계 파일(HEAD·index — SCM 갱신 신호)만, index.lock 은 제외.
fn event_allowed(rel: &str) -> bool {
    let comps: Vec<&str> = rel.split('/').collect();
    for (i, c) in comps.iter().enumerate() {
        if *c == ".git" && (comps.len() > i + 2 || comps.get(i + 1) == Some(&"index.lock")) {
            return false;
        }
        if DEEP_EXCLUDED.contains(c) && comps.len() > i + 2 {
            return false;
        }
    }
    true
}

/// 디렉터리 rel 을 감시하는가 — 마지막을 뺀 경로 성분에 제외 폴더(.git 포함)가 없다.
/// 제외 폴더 자체는 감시해 직계 자식 이벤트(event_allowed 가 통과시키는 범위)를 받는다
#[cfg(any(target_os = "linux", test))]
fn watchable(rel: &str) -> bool {
    let comps: Vec<&str> = rel.split('/').filter(|c| !c.is_empty()).collect();
    comps.len() < 2 || !comps[..comps.len() - 1].iter().any(|c| *c == ".git" || DEEP_EXCLUDED.contains(c))
}

/// 디렉터리 rel 의 하위 폴더까지 감시하는가 — 감시 대상이면서 자신이 제외 폴더가 아니다
#[cfg(any(target_os = "linux", test))]
fn descend(rel: &str) -> bool {
    let last = rel.rsplit('/').next().unwrap_or("");
    watchable(rel) && last != ".git" && !DEEP_EXCLUDED.contains(&last)
}

/// watchPaths(와이어 v38) 갱신 뒤 — Linux 는 연결 파일의 부모 폴더 중 감시 밖인 것을 따로 걸고, 빠진 것은 푼다.
/// 다른 플랫폼은 재귀 감시가 이미 덮고 있어 할 일이 없다
pub(crate) fn extra_changed(slot: &WatcherSlot, extra: &WatchExtra) {
    #[cfg(target_os = "linux")]
    {
        // extra 락을 놓은 뒤 slot 을 잡는다 — 콜백(notify 스레드)이 extra 를 잡는 동안 등록 태스크가 slot 을 쥔 채 watch() 응답을 기다린다
        let paths: Vec<String> = extra.lock().unwrap().iter().cloned().collect();
        if let Some(w) = slot.lock().unwrap().as_mut() {
            w.sync_extra(&paths);
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = (slot, extra);
}

#[cfg(target_os = "linux")]
mod linux {
    use std::collections::{BTreeSet, VecDeque};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{LazyLock, Mutex, Weak};

    use notify::event::{EventKind, ModifyKind, RenameMode};
    use notify::Watcher as _;
    use serde_json::json;
    use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender};

    use super::{descend, watchable, Watch};

    /// 데몬 전체가 건 inotify 감시 수 — 연결 워처들의 합
    static WATCH_COUNT: AtomicUsize = AtomicUsize::new(0);

    /// 데몬 전체 감시 상한 — 사용자 공용 한도(fs.inotify.max_user_watches)의 1/4. 같은 사용자의 다른 프로그램
    /// (에디터·vite·다른 데몬)이 쓸 몫을 남긴다 (사용자 결정 2026-11-02). SUPERLITE_WATCH_CAP 은 시험·데모용 덮어쓰기
    static CAP: LazyLock<usize> = LazyLock::new(|| {
        if let Some(n) = std::env::var("SUPERLITE_WATCH_CAP").ok().and_then(|v| v.parse().ok()) {
            return n;
        }
        std::fs::read_to_string("/proc/sys/fs/inotify/max_user_watches")
            .ok()
            .and_then(|s| s.trim().parse::<usize>().ok())
            .unwrap_or(8192)
            / 4
    });

    /// 등록 태스크가 처리할 일 — 콜백(notify 스레드)은 감시를 직접 못 건다
    pub(super) enum Op {
        /// 이 디렉터리부터 너비 우선으로 감시 (얕은 폴더 먼저 — 상한에 닿아도 트리 위쪽이 남는다)
        Add(PathBuf),
        /// 사라졌거나 옮겨진 디렉터리와 그 아래를 목록에서 뺀다 (inotify 감시는 notify 가 이미 풀었다)
        Forget(PathBuf),
    }

    /// 연결 워처가 건 디렉터리 — tree 는 트리 등록분, extra 는 Open Externally 연결 파일의 부모 폴더 중 트리 밖
    pub(super) struct Dirs {
        root: PathBuf,
        tx: UnboundedSender<String>,
        tree: BTreeSet<PathBuf>,
        extra: BTreeSet<PathBuf>,
        /// watchLimited(와이어 v50)를 이미 보냈다 — 연결마다 한 번
        limited: bool,
    }

    impl Dirs {
        pub(super) fn new(root: PathBuf, tx: UnboundedSender<String>) -> Self {
            Dirs { root, tx, tree: BTreeSet::new(), extra: BTreeSet::new(), limited: false }
        }
    }

    impl Drop for Dirs {
        fn drop(&mut self) {
            // 워처가 함께 drop 되며 inotify fd 가 닫힌다 — 커널이 감시를 전부 푼다
            WATCH_COUNT.fetch_sub(self.tree.len() + self.extra.len(), Ordering::Relaxed);
        }
    }

    enum Added {
        Ok,
        /// 상한·OS 한도 — 더 걸지 않는다
        Full(&'static str),
        /// 권한·사라짐 등 — 이 폴더만 건너뛴다
        Skip,
    }

    impl Watch {
        fn add_dir(&mut self, dir: &Path) -> Added {
            let d = &mut self.lin;
            if d.tree.contains(dir) {
                return Added::Ok;
            }
            if d.extra.remove(dir) {
                d.tree.insert(dir.to_path_buf()); // 이미 걸린 감시 — 트리 몫으로 옮길 뿐 수는 그대로
                return Added::Ok;
            }
            if WATCH_COUNT.load(Ordering::Relaxed) >= *CAP {
                return Added::Full("cap");
            }
            match self.w.watch(dir, notify::RecursiveMode::NonRecursive) {
                Ok(()) => {
                    d.tree.insert(dir.to_path_buf());
                    WATCH_COUNT.fetch_add(1, Ordering::Relaxed);
                    Added::Ok
                }
                Err(e) if matches!(e.kind, notify::ErrorKind::MaxFilesWatch) => Added::Full("os"),
                Err(_) => Added::Skip,
            }
        }

        /// 상한에 처음 닿았을 때 — 건 감시는 그대로 두고(부분 감시) 프론트에 한 번 알린다 (와이어 v50 watchLimited)
        fn limit(&mut self, reason: &'static str) {
            let d = &mut self.lin;
            if d.limited {
                return;
            }
            d.limited = true;
            eprintln!(
                "superlite-daemon: 감시 상한({reason}) — {} 의 폴더 {}개만 감시 (데몬 합계 {}, 상한 {})",
                d.root.display(),
                d.tree.len(),
                WATCH_COUNT.load(Ordering::Relaxed),
                *CAP
            );
            let _ = d.tx.send(json!({"event": "watchLimited", "watched": d.tree.len(), "reason": reason}).to_string());
        }

        fn forget(&mut self, dir: &Path) {
            let d = &mut self.lin;
            for set in [&mut d.tree, &mut d.extra] {
                // PathBuf 순서는 성분 단위라 dir 의 하위는 dir 바로 뒤에 이어진다
                let gone: Vec<PathBuf> = set.range(dir.to_path_buf()..).take_while(|p| p.starts_with(dir)).cloned().collect();
                for p in gone {
                    set.remove(&p);
                    WATCH_COUNT.fetch_sub(1, Ordering::Relaxed);
                }
            }
        }

        /// 연결 파일(루트 상대)의 부모 폴더 중 트리에 없는 것만 따로 건다 — 상한과 무관 (사용자가 연결한 몇 개뿐이다)
        pub(super) fn sync_extra(&mut self, paths: &[String]) {
            let want: BTreeSet<PathBuf> = paths
                .iter()
                .map(|rel| self.lin.root.join(rel.rsplit_once('/').map_or("", |(parent, _)| parent)))
                .filter(|p| !self.lin.tree.contains(p))
                .collect();
            let stale: Vec<PathBuf> = self.lin.extra.difference(&want).cloned().collect();
            for p in stale {
                let _ = self.w.unwatch(&p);
                self.lin.extra.remove(&p);
                WATCH_COUNT.fetch_sub(1, Ordering::Relaxed);
            }
            for p in want {
                if !self.lin.extra.contains(&p) && self.w.watch(&p, notify::RecursiveMode::NonRecursive).is_ok() {
                    self.lin.extra.insert(p);
                    WATCH_COUNT.fetch_add(1, Ordering::Relaxed);
                }
            }
        }
    }

    /// 콜백에서 — 폴더가 생기거나 들어오면 등록, 지워지거나 나가면 목록에서 뺀다.
    /// notify 는 비재귀 감시의 새 하위 폴더를 걸지 않고(재귀일 때만), 지워지거나 옮겨 나간 폴더의 감시는 스스로 푼다
    pub(super) fn track(ev: &notify::Event, ops: &UnboundedSender<Op>) {
        let is_dir = |p: &PathBuf| std::fs::symlink_metadata(p).is_ok_and(|m| m.is_dir());
        match ev.kind {
            EventKind::Create(_) | EventKind::Modify(ModifyKind::Name(RenameMode::To)) => {
                for p in ev.paths.iter().filter(|p| is_dir(p)) {
                    let _ = ops.send(Op::Add(p.clone()));
                }
            }
            EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(RenameMode::From)) => {
                for p in &ev.paths {
                    let _ = ops.send(Op::Forget(p.clone()));
                }
            }
            // Both 는 From·To 와 함께 온다 — 위에서 이미 처리된다
            _ => {}
        }
    }

    /// 등록 태스크 — 일을 순서대로 블로킹 풀에서. slot 은 약한 참조라 연결이 끝나면 워처가 정리되고,
    /// 콜백의 송신자가 함께 사라져 이 태스크도 끝난다
    pub(super) fn spawn_ops(slot: Weak<Mutex<Option<Watch>>>, mut rx: UnboundedReceiver<Op>) {
        tokio::spawn(async move {
            while let Some(op) = rx.recv().await {
                let slot = slot.clone();
                let _ = tokio::task::spawn_blocking(move || match op {
                    Op::Add(dir) => add_tree(&slot, dir),
                    Op::Forget(dir) => {
                        if let Some(s) = slot.upgrade() {
                            if let Some(w) = s.lock().unwrap().as_mut() {
                                w.forget(&dir);
                            }
                        }
                    }
                })
                .await;
            }
        });
    }

    /// dir 부터 너비 우선으로 감시 — 제외 폴더는 그 자체만 걸고 안으로 내려가지 않는다. 심링크 폴더는 따라가지 않는다.
    /// 락은 폴더 하나마다 잡았다 놓는다 — watchPaths 갱신이 긴 등록 내내 기다리지 않게
    fn add_tree(slot: &Weak<Mutex<Option<Watch>>>, start: PathBuf) {
        let mut queue = VecDeque::from([start]);
        while let Some(dir) = queue.pop_front() {
            let Some(s) = slot.upgrade() else { return };
            let rel = {
                let mut g = s.lock().unwrap();
                let Some(w) = g.as_mut() else { return };
                let Ok(rel) = dir.strip_prefix(&w.lin.root) else { continue };
                let rel = crate::wire_rel(&rel.to_string_lossy());
                if !watchable(&rel) {
                    continue;
                }
                match w.add_dir(&dir) {
                    Added::Ok => {}
                    Added::Skip => continue,
                    Added::Full(reason) => {
                        w.limit(reason);
                        return;
                    }
                }
                rel
            };
            if !descend(&rel) {
                continue;
            }
            let Ok(rd) = std::fs::read_dir(&dir) else { continue };
            for ent in rd.flatten() {
                if ent.file_type().is_ok_and(|t| t.is_dir()) {
                    queue.push_back(ent.path());
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn excluded_dirs_are_watched_but_not_entered() {
        // 제외 폴더 자체는 감시(직계 자식 이벤트), 그 아래는 감시하지 않는다 — event_allowed 의 통과 범위와 같다
        for rel in ["", "src", "node_modules", "a/node_modules", ".git", "front/dist"] {
            assert!(watchable(rel), "{rel}");
        }
        for rel in ["node_modules/foo", "a/node_modules/foo/bar", ".git/refs", "target/debug", "x/.venv/lib"] {
            assert!(!watchable(rel), "{rel}");
        }
        assert!(descend("") && descend("src") && descend("src/node_modules_x"));
        assert!(!descend("node_modules") && !descend("a/target") && !descend(".git"));
        // 감시하는 폴더의 직계 자식 이벤트는 필터를 통과한다
        assert!(event_allowed("node_modules/foo") && event_allowed(".git/HEAD"));
        assert!(!event_allowed("node_modules/foo/bar"));
    }
}
