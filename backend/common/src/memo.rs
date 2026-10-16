//! 스티커 메모 폴더 (ticket sticky-memo, 와이어 v41) — 메모 한 장 = `<폴더>/<id>.md` 파일 하나, 내용은 본문만.
//! 데몬(작업 공간 `<root>/.superlite/memos`·환경 `~/.superlite/memos`)과 앱 네이티브(로컬 — 이 PC 의
//! `~/.superlite/memos`, 곧 이 PC 의 환경 메모)가 같은 규칙을 쓴다. 폴더는 채널과 무관하다 — dev·stable 이 같은 메모를 본다.

use std::io;
use std::path::{Path, PathBuf};

/// 목록에서 건너뛰는 크기 — 메모가 아닌 큰 파일을 실어 나르지 않는다
const MAX_BYTES: u64 = 1024 * 1024;

pub struct Memo {
    pub id: String,
    pub text: String,
    /// 수정 시각 (unix ms)
    pub mtime: u64,
    /// 바이트 크기 — 수정 시각과 함께 바뀜 판정(check)의 기준
    pub size: u64,
}

/// 파일의 수정 시각(unix ms)·크기 — 내용을 읽지 않고 바뀜을 가리는 기준
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Stamp {
    pub mtime: u64,
    pub size: u64,
}

fn stamp(meta: &std::fs::Metadata) -> Stamp {
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as u64);
    Stamp { mtime, size: meta.len() }
}

/// check 결과
pub enum Check {
    /// 알고 있는 수정 시각·크기와 같다 — 내용을 읽지 않았다
    Same,
    /// 바뀌었다 — 새 내용
    Changed(Memo),
    /// 파일이 없다 (목록에서 건너뛰는 파일 — 크거나 UTF-8 이 아닌 것도)
    Gone,
}

/// 작업 공간 메모 폴더
pub fn workspace_dir(root: &Path) -> PathBuf {
    root.join(".superlite").join("memos")
}

/// 이 머신의 환경 메모 폴더 — 홈은 termCwd 와 같은 규칙(HOME 다음 USERPROFILE)이라 Windows 앱 네이티브와 로컬 데몬이 같은 곳을 본다
pub fn machine_dir() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
    Some(PathBuf::from(home).join(".superlite").join("memos"))
}

/// id 는 파일 이름 한 조각 — 구분자·'..'·숨김 파일을 막아 폴더 밖을 건드리지 못하게 한다
fn check_id(id: &str) -> io::Result<()> {
    if id.is_empty() || id.len() > 128 || id.starts_with('.') || id.contains(['/', '\\']) || id.contains("..") {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, format!("메모 id 가 올바르지 않다: {id}")));
    }
    Ok(())
}

/// 폴더의 메모 전부 (id 순) — 폴더가 없으면 빈 목록. .md 가 아니거나 크거나 UTF-8 이 아닌 파일은 건너뛴다
pub fn list(dir: &Path) -> io::Result<Vec<Memo>> {
    let rd = match std::fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    let mut out = Vec::new();
    for ent in rd {
        let ent = ent?;
        let name = ent.file_name().to_string_lossy().into_owned();
        let Some(id) = name.strip_suffix(".md") else { continue };
        if check_id(id).is_err() {
            continue;
        }
        let Ok(meta) = ent.metadata() else { continue };
        if !meta.is_file() || meta.len() > MAX_BYTES {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(ent.path()) else { continue };
        let s = stamp(&meta);
        out.push(Memo { id: id.to_string(), text, mtime: s.mtime, size: s.size });
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(out)
}

/// 메모 쓰기 — 폴더가 없으면 만들고, 그 위 `.superlite/.gitignore`(`*`)도 없으면 둔다 (git 에 안 보이게 — 사용자 결정 2026-10-12).
/// 임시 파일에 쓰고 rename 해 다른 창이 반쯤 쓴 내용을 읽지 않게 한다. 쓴 뒤의 Stamp 를 돌려준다 (제 쓰기를 바깥 변경으로 보지 않게)
pub fn write(dir: &Path, id: &str, text: &str) -> io::Result<Stamp> {
    check_id(id)?;
    std::fs::create_dir_all(dir)?;
    if let Some(parent) = dir.parent() {
        let ignore = parent.join(".gitignore");
        if !ignore.exists() {
            std::fs::write(&ignore, "*\n")?;
        }
    }
    let path = dir.join(format!("{id}.md"));
    let tmp = dir.join(format!(".{id}.md.tmp"));
    std::fs::write(&tmp, text)?;
    std::fs::rename(&tmp, &path)?;
    Ok(stamp(&std::fs::metadata(&path)?))
}

/// 바깥 변경 확인 (사용자 결정 2026-10-15) — stat 만 보고 known 과 같으면 Same(내용을 읽지 않는다), 다르면 그때만 읽는다.
/// ponytail: 같은 밀리초에 같은 크기로 바뀌면 놓친다 (나이브 — 내용 해시는 매번 읽어야 해서 쓰지 않는다)
pub fn check(dir: &Path, id: &str, known: Stamp) -> io::Result<Check> {
    check_id(id)?;
    let path = dir.join(format!("{id}.md"));
    let meta = match std::fs::metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Check::Gone),
        Err(e) => return Err(e),
    };
    if !meta.is_file() || meta.len() > MAX_BYTES {
        return Ok(Check::Gone);
    }
    let s = stamp(&meta);
    if s == known {
        return Ok(Check::Same);
    }
    match std::fs::read_to_string(&path) {
        Ok(text) => Ok(Check::Changed(Memo { id: id.to_string(), text, mtime: s.mtime, size: s.size })),
        Err(e) if matches!(e.kind(), io::ErrorKind::NotFound | io::ErrorKind::InvalidData) => Ok(Check::Gone),
        Err(e) => Err(e),
    }
}

/// 메모 지우기 — 없으면 무동작
pub fn delete(dir: &Path, id: &str) -> io::Result<()> {
    check_id(id)?;
    match std::fs::remove_file(dir.join(format!("{id}.md"))) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn write_list_delete() {
        let root = std::env::temp_dir().join(format!("superlite-memo-test-{}", std::process::id()));
        let dir = workspace_dir(&root);
        assert!(list(&dir).unwrap().is_empty());
        write(&dir, "a1", "hello\n").unwrap();
        write(&dir, "b2", "둘").unwrap();
        std::fs::write(dir.join("note.txt"), "x").unwrap();
        let ms = list(&dir).unwrap();
        assert_eq!(ms.iter().map(|m| (m.id.as_str(), m.text.as_str())).collect::<Vec<_>>(), [("a1", "hello\n"), ("b2", "둘")]);
        assert_eq!(std::fs::read_to_string(root.join(".superlite/.gitignore")).unwrap(), "*\n");
        delete(&dir, "a1").unwrap();
        delete(&dir, "a1").unwrap();
        assert_eq!(list(&dir).unwrap().len(), 1);
        // 바깥 변경 확인 — 같으면 Same, 크기가 바뀌면 Changed, 지우면 Gone
        let s = write(&dir, "c3", "abc").unwrap();
        assert_eq!(s.size, 3);
        assert!(matches!(check(&dir, "c3", s).unwrap(), Check::Same));
        std::fs::write(dir.join("c3.md"), "abcdef").unwrap();
        match check(&dir, "c3", s).unwrap() {
            Check::Changed(m) => assert_eq!((m.text.as_str(), m.size), ("abcdef", 6)),
            _ => panic!("바뀐 것을 못 봤다"),
        }
        delete(&dir, "c3").unwrap();
        assert!(matches!(check(&dir, "c3", s).unwrap(), Check::Gone));
        assert!(check(&dir, "../x", s).is_err());
        assert!(write(&dir, "../x", "").is_err());
        assert!(delete(&dir, "a/b").is_err());
        std::fs::remove_dir_all(&root).unwrap();
    }
}
