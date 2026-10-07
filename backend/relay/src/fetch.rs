//! 플러그인 받기 (POST /plugins/fetch, ticket plugin-fetch-deploy) — 플러그인이 정한 URL 의 zip 을 받아 플러그인 폴더의
//! 하위 폴더 `<dir>/<sub>/` 에 푼다. 플러그인 main.js 는 브라우저에서 돌아 디스크에 못 쓰고, 백그라운드 서비스는 원격에서 돌아
//! 받는 자리가 틀려서 호스트의 relay 가 받는다. 범용이다 — URL·sub 는 플러그인 몫이고 relay 는 내용을 해석하지 않는다
//! (최상위 manifest.json 을 읽어 돌려주는 것만).
//!
//! 받기는 디스크로 스트리밍하고, 진행은 응답 본문에 NDJSON 한 줄씩 흘린다 (Sender). 받는 쪽이 끊기면(send 실패) 중단한다.
//! 임시 파일은 `<dir>/.fetch/` — 다 푼 뒤에 기존 sub 와 맞바꾸므로 중간 실패는 기존 sub 를 건드리지 않는다. `.fetch` 는 지우지
//! 않고 남긴다: 만들고 지울 때마다 플러그인 폴더 mtime 이 바뀌어 개발 폴더 폴링(conf::newest_mtime, 그 이름은 건너뛴다)이
//! 플러그인을 다시 로드한다.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::AsyncWriteExt;
use tokio::sync::mpsc::Sender;

/// 작업 중인 자리 — 받기의 `<dir>/<sub>` 와 GitHub 설치·업데이트·제거의 플러그인 폴더 통째(github.rs). 같은 자리나 그 안팎을
/// 둘이 동시에 건드리지 않게 (다른 브라우저·창, 받는 중인 bin/ 을 업데이트가 옮기는 경우). 같은 페이지 안의 중복은 프론트가 합친다
static BUSY: Mutex<Option<HashSet<PathBuf>>> = Mutex::new(None);

/// 자리 하나 — 놓이면 BUSY 에서 빠진다
pub struct Claim(PathBuf);

impl Drop for Claim {
    fn drop(&mut self) {
        if let Some(s) = BUSY.lock().unwrap().as_mut() {
            s.remove(&self.0);
        }
    }
}

/// p 자리를 잡는다. 이미 잡힌 자리가 p 이거나 p 의 안·밖이면 None
pub fn claim(p: &Path) -> Option<Claim> {
    let mut g = BUSY.lock().unwrap();
    let s = g.get_or_insert_with(HashSet::new);
    if s.iter().any(|b| b.starts_with(p) || p.starts_with(b)) {
        return None;
    }
    s.insert(p.to_path_buf());
    Some(Claim(p.to_path_buf()))
}

pub enum Refuse {
    Bad(String),
    Busy,
}

/// 받기 한 건
pub struct Job {
    dir: PathBuf,
    target: PathBuf,
    /// 임시 이름의 바탕 (sub 의 `/` → `_`)
    stem: String,
    _claim: Claim,
}

/// 인자 검사 + 자리 잡기. dir 은 plugin.json 이 있는 폴더여야 하고 sub 는 그 아래 상대 경로 (conf::plugin_file_path 규칙)
pub fn begin(dir: &str, sub: &str) -> Result<Job, Refuse> {
    let target = crate::conf::plugin_file_path(dir, sub).map_err(Refuse::Bad)?;
    let dir = PathBuf::from(dir);
    if !dir.join("plugin.json").is_file() {
        return Err(Refuse::Bad(format!("플러그인 폴더가 아니다 (plugin.json 없음): {}", dir.display())));
    }
    let _claim = claim(&target).ok_or(Refuse::Busy)?;
    let stem = sub.replace(['/', '\\'], "_");
    Ok(Job { dir, target, stem, _claim })
}

/// 받아서 풀고, 마지막 줄로 {"ok":true,"manifest":…} 또는 {"error":"사유"} 를 보낸다
pub async fn run(job: Job, url: String, tx: Sender<String>) {
    let tmp = job.dir.join(".fetch");
    let zip = tmp.join(format!("{}.zip", job.stem));
    let out = tmp.join(format!("{}.d", job.stem));
    let old = tmp.join(format!("{}.old", job.stem));
    let res = work(&job, &url, &tx, &tmp, &zip, &out, &old).await;
    let _ = std::fs::remove_file(&zip);
    let _ = std::fs::remove_dir_all(&out);
    let _ = std::fs::remove_dir_all(&old);
    let last = match res {
        Ok(manifest) => json!({ "ok": true, "manifest": manifest }),
        Err(e) => {
            eprintln!("backend: 플러그인 받기 실패 {} ← {url}: {e}", job.target.display());
            json!({ "error": e })
        }
    };
    let _ = tx.send(format!("{last}\n")).await;
}

pub async fn send(tx: &Sender<String>, v: Value) -> Result<(), String> {
    tx.send(format!("{v}\n")).await.map_err(|_| "요청이 끊겨 중단했다".to_string())
}

/// 받기용 HTTP 클라이언트 — 접속 30초·읽기 60초 상한, 리다이렉트는 따라간다(교차 호스트 302 포함). GitHub API 가 요구하는
/// User-Agent 를 단다
pub fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(30))
        .read_timeout(Duration::from_secs(60))
        .user_agent(concat!("superlite/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| e.to_string())
}

async fn work(job: &Job, url: &str, tx: &Sender<String>, tmp: &Path, zip: &Path, out: &Path, old: &Path) -> Result<Value, String> {
    std::fs::create_dir_all(tmp).map_err(|e| format!("{}: {e}", tmp.display()))?;
    // 지난번에 죽은 relay 가 남긴 것
    let _ = std::fs::remove_file(zip);
    let _ = std::fs::remove_dir_all(out);
    let _ = std::fs::remove_dir_all(old);

    let done = download(&client()?, url, zip, tx).await?;
    tokio::task::spawn_blocking({
        let (zip, out, tx) = (zip.to_path_buf(), out.to_path_buf(), tx.clone());
        move || extract(&zip, &out, &tx)
    })
    .await
    .map_err(|e| e.to_string())??;

    swap(out, &job.target, old)?;
    let manifest = std::fs::read_to_string(job.target.join("manifest.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .unwrap_or(Value::Null);
    eprintln!("backend: 플러그인 받기 완료 {} ← {url} ({done} bytes)", job.target.display());
    Ok(manifest)
}

/// url 을 zip 파일로 디스크에 스트리밍해 받는다. 진행 {"phase":"download","done","total"} 을 1MiB 마다, 반환은 받은 바이트 수
pub async fn download(client: &reqwest::Client, url: &str, zip: &Path, tx: &Sender<String>) -> Result<u64, String> {
    let mut resp = client.get(url).send().await.map_err(|e| format!("받기 실패: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("받기 실패: HTTP {}", resp.status()));
    }
    let total = resp.content_length();
    let mut f = tokio::fs::File::create(zip).await.map_err(|e| format!("{}: {e}", zip.display()))?;
    let (mut done, mut sent) = (0u64, 0u64);
    send(tx, json!({ "phase": "download", "done": 0, "total": total })).await?;
    while let Some(chunk) = resp.chunk().await.map_err(|e| format!("받기 실패: {e}"))? {
        f.write_all(&chunk).await.map_err(|e| format!("{}: {e}", zip.display()))?;
        done += chunk.len() as u64;
        if done - sent >= 1 << 20 {
            sent = done;
            send(tx, json!({ "phase": "download", "done": done, "total": total })).await?;
        }
    }
    f.flush().await.map_err(|e| format!("{}: {e}", zip.display()))?;
    drop(f);
    send(tx, json!({ "phase": "download", "done": done, "total": total })).await?;
    Ok(done)
}

/// zip 을 out 에 푼다. 항목 경로는 enclosed_name 으로 out 밖(`..`·절대 경로)을 거부하고, 심링크 항목도 거부한다 (풀린 심링크를
/// 거쳐 다음 항목이 밖에 쓰는 길을 막는다). 유닉스 relay 는 항목의 유닉스 모드(실행 비트)를 살린다 — Windows 는 NTFS 에 남길
/// 자리가 없어 원격으로 올릴 때 ssh::tar_dir 가 내용으로 실행 비트를 정한다
pub fn extract(zip: &Path, out: &Path, tx: &Sender<String>) -> Result<(), String> {
    let f = std::fs::File::open(zip).map_err(|e| format!("{}: {e}", zip.display()))?;
    let mut ar = zip::ZipArchive::new(std::io::BufReader::new(f)).map_err(|e| format!("zip 열기 실패: {e}"))?;
    let n = ar.len();
    std::fs::create_dir_all(out).map_err(|e| format!("{}: {e}", out.display()))?;
    for i in 0..n {
        let mut e = ar.by_index(i).map_err(|e| format!("zip 항목 {i}: {e}"))?;
        let Some(rel) = e.enclosed_name() else {
            return Err(format!("zip 항목이 폴더 밖을 가리킨다: {}", e.name()));
        };
        if e.is_symlink() {
            return Err(format!("zip 의 심링크 항목은 풀지 않는다: {}", e.name()));
        }
        let p = out.join(rel);
        if e.is_dir() {
            std::fs::create_dir_all(&p).map_err(|e| format!("{}: {e}", p.display()))?;
        } else {
            if let Some(parent) = p.parent() {
                std::fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
            }
            let mut w = std::fs::File::create(&p).map_err(|e| format!("{}: {e}", p.display()))?;
            std::io::copy(&mut e, &mut w).map_err(|e| format!("{}: {e}", p.display()))?;
            #[cfg(unix)]
            if let Some(mode) = e.unix_mode() {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&p, std::fs::Permissions::from_mode(mode & 0o777))
                    .map_err(|e| format!("{}: {e}", p.display()))?;
            }
        }
        if (i + 1) % 100 == 0 || i + 1 == n {
            tx.blocking_send(format!("{}\n", json!({ "phase": "extract", "done": i + 1, "total": n })))
                .map_err(|_| "요청이 끊겨 중단했다".to_string())?;
        }
    }
    Ok(())
}

/// 다 푼 out 을 target 자리로. 기존 target 은 old 로 비켜 두었다가 성공하면 지우고, 실패하면 되돌린다
fn swap(out: &Path, target: &Path, old: &Path) -> Result<(), String> {
    let had = target.symlink_metadata().is_ok();
    if had {
        std::fs::rename(target, old).map_err(|e| format!("기존 {} 를 비키지 못했다: {e}", target.display()))?;
    } else if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
    }
    if let Err(e) = std::fs::rename(out, target) {
        if had {
            let _ = std::fs::rename(old, target);
        }
        return Err(format!("{} 에 놓지 못했다: {e}", target.display()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base(name: &str) -> PathBuf {
        let b = std::env::temp_dir().join(format!("superlite-fetch-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&b);
        std::fs::create_dir_all(&b).unwrap();
        b
    }

    /// (이름, 내용, 유닉스 모드) 로 zip 을 만든다. 이름이 / 로 끝나면 폴더
    fn make_zip(path: &Path, items: &[(&str, &[u8], u32)]) {
        use std::io::Write;
        let mut w = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
        for (name, data, mode) in items {
            let o = zip::write::SimpleFileOptions::default().unix_permissions(*mode);
            if name.ends_with('/') {
                w.add_directory(*name, o).unwrap();
            } else {
                w.start_file(*name, o).unwrap();
                w.write_all(data).unwrap();
            }
        }
        w.finish().unwrap();
    }

    fn sink() -> (Sender<String>, tokio::sync::mpsc::Receiver<String>) {
        tokio::sync::mpsc::channel(1024)
    }

    #[test]
    fn extract_keeps_unix_mode_and_tree() {
        let b = base("mode");
        let z = b.join("a.zip");
        make_zip(&z, &[("bin/", b"", 0o755), ("bin/slcode", b"#!/bin/sh\n", 0o755), ("manifest.json", b"{}", 0o644)]);
        let (tx, _rx) = sink();
        extract(&z, &b.join("out"), &tx).unwrap();
        assert_eq!(std::fs::read(b.join("out/bin/slcode")).unwrap(), b"#!/bin/sh\n");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let m = |p: &str| std::fs::metadata(b.join(p)).unwrap().permissions().mode() & 0o777;
            assert_eq!(m("out/bin/slcode"), 0o755, "실행 비트를 살린다");
            assert_eq!(m("out/manifest.json"), 0o644);
        }
        std::fs::remove_dir_all(&b).ok();
    }

    #[test]
    fn extract_refuses_escaping_entry() {
        let b = base("slip");
        let z = b.join("a.zip");
        make_zip(&z, &[("../evil", b"x", 0o644)]);
        let (tx, _rx) = sink();
        let e = extract(&z, &b.join("out"), &tx).unwrap_err();
        assert!(e.contains("폴더 밖"), "{e}");
        assert!(!b.join("evil").exists());
        std::fs::remove_dir_all(&b).ok();
    }

    #[test]
    fn begin_checks_sub_and_plugin_dir() {
        let b = base("begin");
        let d = b.to_string_lossy().into_owned();
        assert!(matches!(begin(&d, "bin"), Err(Refuse::Bad(_))), "plugin.json 없는 폴더는 거부");
        std::fs::write(b.join("plugin.json"), "{}").unwrap();
        for bad in ["", "../x", "/abs", "bin/../../x", "."] {
            assert!(matches!(begin(&d, bad), Err(Refuse::Bad(_))), "{bad:?} 는 거부");
        }
        let j = begin(&d, "bin/linux-x64").ok().unwrap();
        assert!(matches!(begin(&d, "bin/linux-x64"), Err(Refuse::Busy)), "같은 자리 동시 받기는 거부");
        drop(j);
        assert!(begin(&d, "bin/linux-x64").is_ok(), "끝나면 다시 받을 수 있다");
        std::fs::remove_dir_all(&b).ok();
    }

    /// 플러그인 폴더 통째(GitHub 업데이트)와 그 안의 sub(받기)는 서로 막는다. 이름만 겹치는 옆 폴더는 별개
    #[test]
    fn claim_blocks_inside_and_outside() {
        let b = base("claim");
        let c = claim(&b.join("p")).unwrap();
        assert!(claim(&b.join("p/bin")).is_none(), "잡힌 폴더 안");
        assert!(claim(&b).is_none(), "잡힌 폴더 밖");
        assert!(claim(&b.join("p2")).is_some(), "옆 폴더");
        drop(c);
        assert!(claim(&b.join("p/bin")).is_some(), "놓이면 다시 잡힌다");
        std::fs::remove_dir_all(&b).ok();
    }

    #[test]
    fn swap_replaces_and_restores() {
        let b = base("swap");
        std::fs::create_dir_all(b.join("t")).unwrap();
        std::fs::write(b.join("t/old.txt"), "old").unwrap();
        std::fs::create_dir_all(b.join("out")).unwrap();
        std::fs::write(b.join("out/new.txt"), "new").unwrap();
        swap(&b.join("out"), &b.join("t"), &b.join("old")).unwrap();
        assert!(b.join("t/new.txt").is_file() && !b.join("t/old.txt").exists());
        // 놓을 것이 없으면 실패하고 기존 것은 제자리
        let e = swap(&b.join("missing"), &b.join("t"), &b.join("old"));
        assert!(e.is_err());
        assert!(b.join("t/new.txt").is_file(), "실패하면 되돌린다");
        std::fs::remove_dir_all(&b).ok();
    }
}
