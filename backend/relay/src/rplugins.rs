//! 원격 머신의 플러그인 설치 폴더 (ticket plugin-placement-local-remote, ws decision/plugin-architecture "플러그인 유형과 설치 위치").
//! workspace 플러그인은 세션 머신에 설치되고 그 머신의 세션에서만 켜진다. 원격 머신의 설치 폴더는 데몬 설정 폴더와 같은 자리
//! `${XDG_CONFIG_HOME:-$HOME/.config}/<SLUG>/plugins/<id>/` 다 (채널별). 같은 채널의 superlite 는 어느 PC 에서 붙든 같은 폴더를 보므로
//! 그 원격에서는 한 벌만 돈다. relay 가 ssh 로 목록·파일 읽기·놓기·제거·받기를 한다 (와이어 변경 없음).
//!
//! 놓기는 이 PC 의 폴더를 tar 로 흘려 원격의 임시 폴더에 풀고 끝 표식을 확인한 뒤 맞바꾼다. 규칙은 source::place 와 같다 — 대상이
//! 있으면 지난 설치가 놓지 않은 최상위 항목(플러그인이 만든 bin/·.fetch/)을 새 폴더로 옮겨 남긴다. 받기(api.folder.fetch)는 원격이
//! curl·unzip 으로 직접 받고, 둘 중 하나가 없거나 원격이 인터넷에 닿지 않으면 이 PC 가 받아 풀어 넘긴다 (로컬 포워딩). 원격 명령은
//! `sh -s`(스크립트는 stdin) 또는 `sh -c '<스크립트>'`(stdin 은 tar) — 로그인 셸이 sh 계열이 아니어도 같은 문법이다. tar 를 받는
//! 스크립트에는 역슬래시를 쓰지 않는다 (fish 의 작은따옴표는 `\\` 를 바꾼다). 테스트는 ssh 없이 이 머신의 sh 로 같은 스크립트를
//! 돌린다 (host 이름이 XDG_CONFIG_HOME 을 고른다).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Output;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::task::{Context, Poll};

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::mpsc::Sender;

use crate::conf::{PluginEntry, SOURCE_RECORD};
use crate::fetch::{self, send, Claim};
use crate::source::{self, Record};
use crate::ssh::{self, Entry, DONE_MARK};

/// 원격 스크립트의 약속 종료 코드 — 대상 없음, 받기 도구(curl·unzip) 없음, 받기 접속 실패 (ssh 자신의 실패는 255)
const MISSING: i32 = 3;
pub(crate) const NO_TOOLS: i32 = 90;
pub(crate) const NO_NET: i32 = 91;

/// sh 작은따옴표 인용
pub(crate) fn sq(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// 스크립트 첫 줄 — 원격 설치 폴더를 P 에
fn root_line() -> String {
    format!("P=\"${{XDG_CONFIG_HOME:-$HOME/.config}}/{}/plugins\"", superlite_common::SLUG)
}

/// 설치본 폴더 이름(= id) 검사 — source::installed_dir 와 같은 규칙
fn name_check(name: &str) -> Result<(), String> {
    if !source::name_ok(name) || name.starts_with('.') {
        return Err(format!("잘못된 플러그인 폴더 이름: {name}"));
    }
    Ok(())
}

/// 원격 자리의 작업 키 (fetch::claim) — `ssh:<host>/<플러그인 폴더 이름>[/<sub>]`. 설치·제거는 폴더 통째, 받기는 그 안의 sub 를 잡아
/// 서로 막는다 (원격의 $HOME 은 이 PC 가 모르므로 폴더 이름으로 맞춘다)
pub fn spot(host: &str, rel: &str) -> PathBuf {
    PathBuf::from(format!("ssh:{host}")).join(rel)
}

/// 원격 명령 — script 가 None 이면 `sh -s`(스크립트는 호출자가 stdin 으로), Some 이면 `sh -c '<스크립트>'`(stdin 은 호출자 몫). 통로 안에서 돈다
pub(crate) async fn remote(host: &str, script: Option<&str>) -> Result<crate::tunnel::Proc, String> {
    #[cfg(not(test))]
    {
        let cmd = match script {
            None => "sh -s".to_string(),
            Some(s) => format!("sh -c {}", sq(s)),
        };
        crate::tunnel::proc(host, &cmd).await.map_err(|e| format!("{host} 에 접속하지 못했다: {e}"))
    }
    #[cfg(test)]
    tests::local(host, script).and_then(|mut c: tokio::process::Command| c.spawn().map_err(|e| e.to_string())).map(crate::tunnel::Proc::local)
}

pub(crate) fn last_line(b: &[u8]) -> String {
    String::from_utf8_lossy(b).lines().rfind(|l| !l.trim().is_empty()).unwrap_or("").trim().to_string()
}

/// ssh 접속 실패(255)는 사람이 읽는 사유로, 그 밖의 종료는 호출자가 본다
pub(crate) fn conn(host: &str, out: Output) -> Result<Output, String> {
    if out.status.code() == Some(255) {
        eprintln!("backend: ssh {host} 접속 실패 (255): {}", String::from_utf8_lossy(&out.stderr).trim());
        return Err(format!("{host} 에 접속하지 못했다: {}", last_line(&out.stderr)));
    }
    Ok(out)
}

pub(crate) fn failed(out: &Output) -> String {
    let l = last_line(&out.stderr);
    if l.is_empty() {
        format!("원격 명령 실패 (exit {:?})", out.status.code())
    } else {
        l
    }
}

/// 원격 sh 스크립트 1회 — stdin 으로 보내고 끝까지 기다린다
async fn run(host: &str, script: &str) -> Result<Output, String> {
    let mut child = remote(host, None).await?;
    let mut si = child.stdin.take().unwrap();
    let _ = si.write_all(script.as_bytes()).await;
    let _ = si.shutdown().await;
    drop(si);
    conn(host, child.wait_with_output().await?)
}

// ---------------------------------------------------------------- 목록·파일

/// 목록 스크립트 — 설치 폴더의 하위 폴더 중 plugin.json 이 있는 것마다 `D <절대 경로>`·`M <초>`·`J <바이트>` + plugin.json·(기록이
/// 있으면) `S <바이트>` + 기록. 버전 표식(M)은 폴더 자신과 기록 파일 중 늦은 mtime — 놓기·업데이트가 폴더를 맞바꾸고 기록을 쓰므로
/// 바뀐다 (프론트가 main.js 주소의 ?v= 로 쓴다). 점으로 시작하는 폴더(.incoming 등 놓기 임시)는 `*/` 가 거른다
fn list_script() -> String {
    format!(
        r#"{root}
[ -d "$P" ] || exit 0
cd "$P" || exit 0
P=$(pwd -P)
mt() {{ stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || echo 0; }}
for d in */; do
  d=${{d%/}}
  [ -f "$d/plugin.json" ] || continue
  m=$(mt "$d"); r=0
  [ -f "$d/{rec}" ] && r=$(mt "$d/{rec}")
  [ "$r" -gt "$m" ] 2>/dev/null && m=$r
  printf 'D %s/%s\n' "$P" "$d"
  printf 'M %s\n' "$m"
  printf 'J %s\n' "$(wc -c < "$d/plugin.json" | tr -d ' ')"
  cat "$d/plugin.json"
  if [ -f "$d/{rec}" ]; then printf 'S %s\n' "$(wc -c < "$d/{rec}" | tr -d ' ')"; cat "$d/{rec}"; fi
done
"#,
        root = root_line(),
        rec = SOURCE_RECORD
    )
}

fn parse_list(out: &[u8]) -> Result<Vec<PluginEntry>, String> {
    let bad = || "원격 플러그인 목록을 읽지 못했다".to_string();
    let mut i = 0usize;
    let line = |i: &mut usize| -> Option<String> {
        let rest = &out[*i..];
        let n = rest.iter().position(|b| *b == b'\n')?;
        *i += n + 1;
        Some(String::from_utf8_lossy(&rest[..n]).into_owned())
    };
    let block = |i: &mut usize, n: usize| -> Option<String> {
        let s = out.get(*i..*i + n)?;
        *i += n;
        Some(String::from_utf8_lossy(s).into_owned())
    };
    let mut v = Vec::new();
    while let Some(l) = line(&mut i) {
        if l.is_empty() {
            continue; // 줄바꿈 없이 끝난 내용 뒤
        }
        let dir = l.strip_prefix("D ").ok_or_else(bad)?.to_string();
        let mtime: u64 = line(&mut i).and_then(|l| l.strip_prefix("M ")?.trim().parse().ok()).unwrap_or(0);
        let jn: usize = line(&mut i).and_then(|l| l.strip_prefix("J ")?.trim().parse().ok()).ok_or_else(bad)?;
        let manifest = block(&mut i, jn).ok_or_else(bad)?;
        let source = if out[i..].starts_with(b"S ") {
            let sn: usize = line(&mut i).and_then(|l| l.strip_prefix("S ")?.trim().parse().ok()).ok_or_else(bad)?;
            serde_json::from_str(&block(&mut i, sn).ok_or_else(bad)?).ok()
        } else {
            None
        };
        v.push(PluginEntry { dir, manifest, mtime: mtime * 1000, dev: false, source });
    }
    Ok(v)
}

/// GET /plugins?host= — 원격 설치 폴더의 플러그인 목록 (conf::list_plugins 와 같은 항목, dir 은 원격 절대 경로). 폴더가 없으면 빈 목록
pub async fn list(host: &str) -> Result<Vec<PluginEntry>, String> {
    let out = run(host, &list_script()).await?;
    if !out.status.success() {
        return Err(failed(&out));
    }
    parse_list(&out.stdout)
}

/// 파일 캐시 — (host, 경로, 버전 표식) → 내용. main.js 는 로드마다 읽히는데 ssh 왕복이라 같은 판이면 다시 묻지 않는다. 표식이 없는
/// 읽기(api.folder.read — 받은 뒤 manifest.json 처럼 바뀌는 파일)는 담지 않는다
type FileKey = (String, String, String);
static FILES: Mutex<Option<HashMap<FileKey, Vec<u8>>>> = Mutex::new(None);
const FILES_CAP: usize = 32 << 20;

/// GET /plugins/file?host= — 원격 dir(절대 경로) 아래의 rel. 없으면 None
pub async fn read_file(host: &str, dir: &str, rel: &str, v: Option<&str>) -> Result<Option<Vec<u8>>, String> {
    crate::conf::plugin_file_path(dir, rel)?;
    if !dir.starts_with('/') {
        return Err(format!("원격 경로가 절대 경로가 아니다: {dir}"));
    }
    let path = format!("{}/{rel}", dir.trim_end_matches('/'));
    let key = v.map(|v| (host.to_string(), path.clone(), v.to_string()));
    if let Some(k) = &key {
        if let Some(b) = FILES.lock().unwrap().get_or_insert_with(HashMap::new).get(k) {
            return Ok(Some(b.clone()));
        }
    }
    let out = run(host, &format!("f={}\n[ -f \"$f\" ] || exit {MISSING}\ncat \"$f\"\n", sq(&path))).await?;
    if out.status.code() == Some(MISSING) {
        return Ok(None);
    }
    if !out.status.success() {
        return Err(failed(&out));
    }
    if let Some(k) = key {
        let mut g = FILES.lock().unwrap();
        let m = g.get_or_insert_with(HashMap::new);
        if m.values().map(Vec::len).sum::<usize>() + out.stdout.len() > FILES_CAP {
            m.clear();
        }
        m.insert(k, out.stdout.clone());
    }
    Ok(Some(out.stdout))
}

// ---------------------------------------------------------------- 설치본 기록·제거

/// 원격에 같은 이름의 설치본이 있는지 — 없음, 출처 기록 없이 있음(복사한 수동·개발 플러그인), 출처 기록과 함께 있음
pub enum Existing {
    None,
    Plain,
    Recorded(Record),
}

pub async fn existing(host: &str, name: &str) -> Result<Existing, String> {
    name_check(name)?;
    let script = format!("{}\nd=\"$P\"/{}\n[ -d \"$d\" ] || exit {MISSING}\n[ -f \"$d/{SOURCE_RECORD}\" ] && cat \"$d/{SOURCE_RECORD}\"\nexit 0\n", root_line(), sq(name));
    let out = run(host, &script).await?;
    match out.status.code() {
        Some(MISSING) => Ok(Existing::None),
        Some(0) => Ok(source::parse_record(&String::from_utf8_lossy(&out.stdout)).map_or(Existing::Plain, Existing::Recorded)),
        _ => Err(failed(&out)),
    }
}

/// 원격 설치본의 출처 기록 — 출처의 것이 아니면 사유 (업데이트·확인)
pub async fn record_of(host: &str, kind: source::Kind, name: &str) -> Result<Record, String> {
    match existing(host, name).await? {
        Existing::Recorded(r) if r.source == kind.name() => Ok(r),
        _ => Err(format!("{host} 의 {name} 은 {} 설치본이 아니다", kind.name())),
    }
}

/// 원격 설치본의 출처 기록을 쓴다 (업데이트가 받지 않은 경우·새 버전 확인). 임시 파일에 쓰고 옮긴다
pub async fn write_record(host: &str, name: &str, rec: &Record) -> Result<(), String> {
    name_check(name)?;
    let body = serde_json::to_string_pretty(rec).unwrap();
    let script = format!(
        "{}\nd=\"$P\"/{}\n[ -d \"$d\" ] || exit {MISSING}\ncat > \"$d/{SOURCE_RECORD}.tmp\" <<'SUPERLITE_RECORD_EOF'\n{body}\nSUPERLITE_RECORD_EOF\nmv \"$d/{SOURCE_RECORD}.tmp\" \"$d/{SOURCE_RECORD}\"\n",
        root_line(),
        sq(name)
    );
    let out = run(host, &script).await?;
    match out.status.code() {
        Some(0) => Ok(()),
        Some(MISSING) => Err(format!("{host} 에 설치되지 않음: {name}")),
        _ => Err(failed(&out)),
    }
}

/// POST /plugins/uninstall?host= — 원격 설치본 폴더 삭제. 원격 설치 폴더의 것은 출처와 무관하게 지운다 (superlite 가 놓은 자리다).
/// 받기·업데이트 중이면 거부
pub async fn uninstall(host: &str, name: &str) -> Result<(), String> {
    name_check(name)?;
    let _claim = fetch::claim(&spot(host, name)).ok_or_else(|| format!("{name} 폴더를 다른 작업(받기·업데이트)이 쓰는 중입니다. 끝난 뒤 다시 시도하세요"))?;
    let out = run(host, &format!("{}\nd=\"$P\"/{}\n[ -d \"$d\" ] || exit {MISSING}\nrm -rf \"$d\"\n", root_line(), sq(name))).await?;
    match out.status.code() {
        Some(0) => {
            eprintln!("backend: ssh {host} — 플러그인 {name} 제거");
            Ok(())
        }
        Some(MISSING) => Err(format!("{host} 에 설치되지 않음: {name}")),
        _ => Err(failed(&out)),
    }
}

// ---------------------------------------------------------------- 놓기 (tar 업로드)

/// 업로드 진행 — 보낸 바이트를 세어 1MiB 마다 {"phase":"upload","done","total"} 을 흘린다. 받는 쪽이 밀리면 그 줄은 건너뛴다
struct Progress<W> {
    inner: W,
    done: u64,
    last: u64,
    total: u64,
    tx: Sender<String>,
}

impl<W: AsyncWrite + Unpin> AsyncWrite for Progress<W> {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
        let this = &mut *self;
        let r = Pin::new(&mut this.inner).poll_write(cx, buf);
        if let Poll::Ready(Ok(n)) = r {
            this.done += n as u64;
            if this.done - this.last >= 1 << 20 {
                this.last = this.done;
                let _ = this.tx.try_send(format!("{}\n", json!({ "phase": "upload", "done": this.done, "total": this.total })));
            }
        }
        r
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

/// 업로드 끝 표식 내용 — 이번 업로드만의 값 (지난 업로드의 잔재와 섞이지 않게)
fn mark() -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    format!("{}-{t}-{}", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed))
}

/// tar 를 받아 임시 폴더 I 에 풀고 끝 표식을 확인하는 앞부분 (놓기·받기 공용). 실패하면 I 를 지우고 끝낸다
fn untar_into_i(mark: &str) -> String {
    format!(
        "if tar xf - -C \"$I\" && [ \"$(cat \"$I/{DONE_MARK}\" 2>/dev/null)\" = {} ]; then rm -f \"$I/{DONE_MARK}\"; else rm -rf \"$I\"; echo '받은 tar 가 끝까지 오지 않았거나 풀지 못했다' >&2; exit 1; fi",
        sq(mark)
    )
}

/// 놓기 스크립트 (sh -c, stdin 은 tar) — 원격 <설치 폴더>/<name> 자리로. 대상이 있으면 그 안의 최상위 항목 중 출처 기록·prev(지난 설치가
/// 놓은 것)가 아니고 새 내용에도 없는 것을 새 폴더로 옮겨 남긴다 (source::place 와 같은 규칙). 옮긴 이름은 목록 파일 L 에 적어 실패하면
/// 되돌린다. 기존 대상은 O 로 비켰다가 성공하면 지운다
fn place_script(name: &str, prev: &[String], mark: &str) -> String {
    let skip = std::iter::once(SOURCE_RECORD.to_string()).chain(prev.iter().map(|p| sq(p))).collect::<Vec<_>>().join("|");
    format!(
        r#"{root}
N={name}; T="$P/$N"; I="$P/.incoming.$$"; O="$P/.old.$$"; L="$P/.moved.$$"
mkdir -p "$P" && rm -rf "$I" && mkdir "$I" || exit 1
{untar}
: > "$L"
back() {{ while IFS= read -r n; do mv "$I/$n" "$T/$n"; done < "$L"; rm -rf "$I" "$L"; }}
if [ -e "$T" ]; then
  for f in "$T"/* "$T"/.[!.]* "$T"/..?*; do
    [ -e "$f" ] || continue
    n=${{f##*/}}
    case "$n" in {skip}) continue;; esac
    [ -e "$I/$n" ] && continue
    mv "$f" "$I/$n" || {{ back; echo "$f 를 새 설치본으로 옮기지 못했다" >&2; exit 1; }}
    printf '%s\n' "$n" >> "$L"
  done
  mv "$T" "$O" || {{ back; echo "기존 $T 를 비키지 못했다" >&2; exit 1; }}
  if ! mv "$I" "$T"; then mv "$O" "$T"; back; echo "$T 에 놓지 못했다" >&2; exit 1; fi
  rm -rf "$O"
else
  mv "$I" "$T" || {{ rm -rf "$I" "$L"; echo "$T 에 놓지 못했다" >&2; exit 1; }}
fi
rm -f "$L"
"#,
        root = root_line(),
        name = sq(name),
        untar = untar_into_i(mark),
    )
}

/// 받기 놓기 스크립트 (sh -c, stdin 은 tar) — 원격 플러그인 폴더 D 의 하위 S 자리로 (fetch::swap 과 같다). 끝에 S 의 manifest.json 을 찍는다
fn sub_script(dir: &str, sub: &str, stem: &str, mark: &str) -> String {
    format!(
        r#"D={dir}; S={sub}; B={stem}; F="$D/.fetch"; I="$F/$B.in.$$"; O="$F/$B.old.$$"
[ -f "$D/plugin.json" ] || {{ echo "플러그인 폴더가 아니다: $D" >&2; exit 1; }}
mkdir -p "$F" && rm -rf "$I" && mkdir "$I" || exit 1
{untar}
mkdir -p "$(dirname "$D/$S")" || {{ rm -rf "$I"; exit 1; }}
if [ -e "$D/$S" ]; then mv "$D/$S" "$O" || {{ rm -rf "$I"; echo "기존 $S 를 비키지 못했다" >&2; exit 1; }}; fi
if mv "$I" "$D/$S"; then rm -rf "$O"; else [ -e "$O" ] && mv "$O" "$D/$S"; rm -rf "$I"; echo "$S 에 놓지 못했다" >&2; exit 1; fi
cat "$D/$S/manifest.json" 2>/dev/null
exit 0
"#,
        dir = sq(dir),
        sub = sq(sub),
        stem = sq(stem),
        untar = untar_into_i(mark),
    )
}

/// 항목들을 tar 로 원격 명령(script)의 stdin 에 흘린다 — 진행은 tx 로. 반환은 원격 stdout
async fn upload(host: &str, script: &str, entries: &[Entry], mark: &str, tx: &Sender<String>) -> Result<Vec<u8>, String> {
    let total: u64 = entries.iter().map(|e| 512 + if e.md.is_dir() { 0 } else { e.md.len().div_ceil(512) * 512 }).sum::<u64>() + 2048 + 1024;
    send(tx, json!({ "phase": "upload", "done": 0, "total": total })).await?;
    let mut child = remote(host, Some(script)).await?;
    let mut w = Progress { inner: child.stdin.take().unwrap(), done: 0, last: 0, total, tx: tx.clone() };
    let sent = ssh::write_tar(&mut w, entries, mark).await;
    let _ = w.inner.shutdown().await;
    drop(w);
    let out = conn(host, child.wait_with_output().await?)?;
    match (sent, out.status.success()) {
        (Ok(n), true) => {
            send(tx, json!({ "phase": "upload", "done": n, "total": n })).await?;
            Ok(out.stdout)
        }
        (Err(e), true) => Err(format!("원격 업로드 실패: {e}")),
        (Ok(_), false) => Err(format!("원격 업로드 실패: {}", failed(&out))),
        (Err(e), false) => Err(format!("원격 업로드 실패: {e} — {}", failed(&out))),
    }
}

/// 이 PC 의 폴더 root 를 원격 <설치 폴더>/<name> 에 놓는다. only 가 있으면 그 최상위 이름과 출처 기록만 싣는다(출처 설치본의 복사 —
/// 플러그인이 만든 bin/ 은 싣지 않는다). `.fetch` 는 늘 뺀다. prev 는 대상의 지난 설치가 놓은 최상위 항목 (없으면 새 내용에 없는 것을 다
/// 남긴다)
pub async fn place(host: &str, name: &str, root: &Path, only: Option<&[String]>, prev: &[String], tx: &Sender<String>) -> Result<(), String> {
    name_check(name)?;
    let entries = tokio::task::spawn_blocking({
        let root = root.to_path_buf();
        move || ssh::walk_dir(&root)
    })
    .await
    .map_err(|e| e.to_string())??;
    let entries: Vec<Entry> = entries
        .into_iter()
        .filter(|e| {
            let top = e.rel.split('/').next().unwrap_or("");
            top != ".fetch" && only.is_none_or(|o| top == SOURCE_RECORD || o.iter().any(|x| x == top))
        })
        .collect();
    let m = mark();
    upload(host, &place_script(name, prev, &m), &entries, &m, tx).await?;
    eprintln!("backend: ssh {host} — 플러그인 {name} 놓기 완료 ({})", root.display());
    Ok(())
}

/// 같은 플러그인의 다른 판인지 — 출처·repo(대소문자 무시)·path 가 같다 (source::work 와 같은 판정)
fn same_place(a: &Record, b: &Record) -> bool {
    a.source == b.source && a.repo.eq_ignore_ascii_case(&b.repo) && a.path == b.path
}

/// POST /plugins/copy?host=&dir= — 이 PC 의 설치본(또는 개발 폴더)을 원격 설치 폴더에 복사한다 (Install on <원격>). 출처 설치본은 기록의
/// files 와 기록만 싣고(원격 설치본도 같은 출처로 Update 된다), 그 밖은 `.fetch` 를 뺀 폴더 전체다. 원격에 같은 id 가 있으면 같은
/// 자리(출처 기록이 같은 출처·repo·path, 또는 둘 다 기록 없음)일 때만 갈아 끼운다. 마지막 줄의 결과 {"id"}
pub async fn copy(host: &str, dir: &Path, tx: &Sender<String>) -> Result<Value, String> {
    let manifest = std::fs::read_to_string(dir.join("plugin.json")).map_err(|_| format!("플러그인 폴더가 아니다 (plugin.json 없음): {}", dir.display()))?;
    let id = source::manifest_id(&manifest)?;
    let rec = source::read_record(dir);
    let _claim: Claim = fetch::claim(&spot(host, &id)).ok_or_else(|| format!("{host} 의 {id} 폴더를 다른 작업이 쓰는 중입니다. 끝난 뒤 다시 시도하세요"))?;
    let prev = match (existing(host, &id).await?, &rec) {
        (Existing::None, _) => Vec::new(),
        (Existing::Recorded(r), Some(l)) if same_place(&r, l) => r.files,
        (Existing::Plain, None) => Vec::new(),
        (Existing::Recorded(r), _) => return Err(format!("{host} 에는 다른 출처({}:{})의 {id} 가 설치되어 있습니다. 원격에서 제거한 뒤 다시 설치하세요", r.source, r.repo)),
        (Existing::Plain, Some(_)) => return Err(format!("{host} 에는 출처 기록이 없는 {id} 가 설치되어 있습니다. 원격에서 제거한 뒤 다시 설치하세요")),
    };
    let only = rec.as_ref().map(|r| r.files.clone());
    place(host, &id, dir, only.as_deref(), &prev, tx).await?;
    Ok(json!({ "id": id }))
}

// ---------------------------------------------------------------- 동봉 설치본 (ticket bundled-plugin-update)

/// 원격의 동봉 설치본 중 고친 것 — names 중 원격에 설치본이 있는 것마다 (이름, 고쳤는지). 판정은 conf::bundled_modified 와 같다: 기록
/// (conf::BUNDLED_RECORD)을 원격에서 sha256sum -c(없으면 shasum -a 256 -c)로 재고, 기록이 없거나 도구가 없거나 한 파일이라도 다르면 고친 것
pub async fn bundled_modified(host: &str, names: &[String]) -> Result<HashMap<String, bool>, String> {
    for n in names {
        name_check(n)?;
    }
    let list = names.iter().map(|n| sq(n)).collect::<Vec<_>>().join(" ");
    let script = format!(
        r#"{root}
ck() {{ if command -v sha256sum >/dev/null 2>&1; then sha256sum -c "$1"; elif command -v shasum >/dev/null 2>&1; then shasum -a 256 -c "$1"; else return 1; fi; }}
for n in {list}; do
  d="$P/$n"
  [ -d "$d" ] || continue
  if [ -f "$d/{rec}" ] && (cd "$d" && ck {rec}) >/dev/null 2>&1; then echo "S $n"; else echo "M $n"; fi
done
"#,
        root = root_line(),
        rec = crate::conf::BUNDLED_RECORD
    );
    let out = run(host, &script).await?;
    if !out.status.success() {
        return Err(failed(&out));
    }
    Ok(String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| l.split_once(' ').map(|(k, n)| (n.to_string(), k == "M")))
        .collect())
}

/// 원격의 동봉 설치본을 stage(conf::stage_bundled 가 기록과 함께 준비한 동봉판)로 갈아 끼운다. 출처 기록이 있는 설치본은 거부하고, 원격의
/// 지난 파일 목록은 모르므로 새 판에 없는 최상위 항목은 남긴다 (플러그인이 만든 bin/ 등과 함께)
pub async fn update_bundled(host: &str, name: &str, stage: &Path, tx: &Sender<String>) -> Result<(), String> {
    let _claim: Claim = fetch::claim(&spot(host, name)).ok_or_else(|| format!("{host} 의 {name} 폴더를 다른 작업이 쓰는 중입니다. 끝난 뒤 다시 시도하세요"))?;
    match existing(host, name).await? {
        Existing::Recorded(r) => Err(format!("{host} 의 {name} 은 외부 출처({}:{}) 설치본이라 동봉판으로 갈아 끼우지 않는다", r.source, r.repo)),
        // 없는 것은 새 동봉판이 더한 의존 — 프론트 installMissingDepends 가 이 길로 놓는다
        Existing::None | Existing::Plain => place(host, name, stage, None, &[], tx).await,
    }
}

// ---------------------------------------------------------------- 받기 (api.folder.fetch 의 원격 설치본)

/// 직접 받기가 접속에 실패한 원격 — relay 가 도는 동안 다음 받기는 바로 이 PC 를 거친다 (원격 접속 제한 10초를 매번 기다리지 않게)
pub(crate) static NO_DIRECT: Mutex<Option<HashSet<String>>> = Mutex::new(None);

/// 받기 한 건 — 원격 플러그인 폴더(절대 경로)·하위 폴더·작업 자리
pub struct Job {
    host: String,
    dir: String,
    sub: String,
    stem: String,
    _claim: Claim,
}

/// 인자 검사 + 자리 잡기 (fetch::begin 의 원격판). dir 은 원격 절대 경로, sub 는 그 아래 상대 경로
pub fn begin(host: &str, dir: &str, sub: &str) -> Result<Job, fetch::Refuse> {
    crate::conf::plugin_file_path(dir, sub).map_err(fetch::Refuse::Bad)?;
    if !dir.starts_with('/') {
        return Err(fetch::Refuse::Bad(format!("원격 경로가 절대 경로가 아니다: {dir}")));
    }
    let name = dir.trim_end_matches('/').rsplit('/').next().unwrap_or("");
    let _claim = fetch::claim(&spot(host, &format!("{name}/{sub}"))).ok_or(fetch::Refuse::Busy)?;
    Ok(Job { host: host.to_string(), dir: dir.trim_end_matches('/').to_string(), sub: sub.to_string(), stem: sub.replace(['/', '\\'], "_"), _claim })
}

/// 직접 받기 결과 — 끝(manifest), 이 PC 를 거쳐야 함(사유·접속 실패였는지), 실패
enum Direct {
    Done(Value),
    Fallback(String, bool),
    Fail(String),
}

/// 직접 받기 스크립트 (sh -s) — curl·unzip 이 없으면 NO_TOOLS, 접속 실패면 NO_NET. 진행은 `T <전체>`·`P <받은 바이트>`(1초마다)·
/// `X <푼 수> <전체>`, 끝은 `M` 줄 뒤 manifest.json. 받기·풀기는 `.fetch/` 에서 하고 다 푼 뒤 기존 sub 와 맞바꾼다 (fetch.rs 와 같다).
/// unzip 은 zip 의 유닉스 모드(실행 비트)를 살리고 `../` 항목을 건너뛴다. 임시 이름에 프로세스 번호(`$$`)를 붙인다 — 같은 원격의 같은
/// 자리를 두 PC 가 함께 받을 때 서로의 파일을 지우지 않게 (relay 의 claim 은 한 relay 안에서만 막는다, sub_script·node 와 같은 꼴).
/// 그래서 중단된 실행의 잔여물은 다음 실행이 한 시간 넘은 것만 치운다. 두 실행의 맞바꾸기가 겹쳐 새 폴더가 이미 놓인 sub 안으로
/// 들어가면 지운다(먼저 놓은 쪽이 남는다). 1KB/s 미만이 60초 이어지면 받기를 끊는다
fn direct_script(dir: &str, sub: &str, stem: &str, url: &str) -> String {
    format!(
        r#"D={dir}; S={sub}; B={stem}; U={url}
[ -f "$D/plugin.json" ] || {{ echo "플러그인 폴더가 아니다: $D" >&2; exit 1; }}
command -v curl >/dev/null 2>&1 && command -v unzip >/dev/null 2>&1 || exit {NO_TOOLS}
F="$D/.fetch"; Z="$F/$B.$$.zip"; X="$F/$B.d.$$"; O="$F/$B.old.$$"
mkdir -p "$F" && rm -rf "$Z" "$X" "$O" || exit 1
find "$F" -maxdepth 1 -name "$B.*" -mmin +60 -exec rm -rf {{}} + 2>/dev/null
h=$(curl -sIL --connect-timeout 10 --max-time 30 "$U" 2>/dev/null) || {{ echo "원격에서 $U 에 닿지 못했다" >&2; exit {NO_NET}; }}
echo "T $(printf '%s\n' "$h" | tr -d '\r' | awk 'tolower($1)=="content-length:" {{n=$2}} END {{print n}}')"
curl -fsSL --connect-timeout 10 --speed-time 60 --speed-limit 1024 -o "$Z" "$U" &
c=$!
while kill -0 $c 2>/dev/null; do echo "P $(wc -c < "$Z" 2>/dev/null | tr -d ' ')"; sleep 1; done
wait $c; r=$?
if [ $r -ne 0 ]; then rm -f "$Z"; [ $r -eq 22 ] && {{ echo "받기 실패: HTTP 오류" >&2; exit 1; }}; echo "원격 curl 실패 (exit $r)" >&2; exit {NO_NET}; fi
echo "P $(wc -c < "$Z" | tr -d ' ')"
n=$(unzip -Z1 "$Z" 2>/dev/null | wc -l | tr -d ' ')
echo "X 0 $n"
unzip -q -o "$Z" -d "$X" || {{ rm -rf "$Z" "$X"; echo "zip 을 풀지 못했다" >&2; exit 1; }}
rm -f "$Z"
echo "X $n $n"
mkdir -p "$(dirname "$D/$S")" || exit 1
if [ -e "$D/$S" ]; then mv "$D/$S" "$O" || {{ rm -rf "$X"; echo "기존 $S 를 비키지 못했다" >&2; exit 1; }}; fi
if mv "$X" "$D/$S"; then rm -rf "$O"; else [ -e "$O" ] && mv "$O" "$D/$S"; echo "$S 에 놓지 못했다" >&2; exit 1; fi
[ -e "$D/$S/${{X##*/}}" ] && rm -rf "$D/$S/${{X##*/}}"
echo M
cat "$D/$S/manifest.json" 2>/dev/null
exit 0
"#,
        dir = sq(dir),
        sub = sq(sub),
        stem = sq(stem),
        url = sq(url),
    )
}

fn manifest_of(b: &[u8]) -> Value {
    serde_json::from_slice::<Value>(String::from_utf8_lossy(b).trim().as_bytes()).unwrap_or(Value::Null)
}

/// 원격이 직접 받는다 — stdout 을 줄 단위로 읽어 진행을 흘린다
async fn direct(job: &Job, url: &str, tx: &Sender<String>) -> Direct {
    let mut child = match remote(&job.host, None).await {
        Ok(c) => c,
        Err(e) => return Direct::Fail(e),
    };
    let mut si = child.stdin.take().unwrap();
    let _ = si.write_all(direct_script(&job.dir, &job.sub, &job.stem, url).as_bytes()).await;
    let _ = si.shutdown().await;
    drop(si);
    let mut err = child.stderr.take().unwrap();
    let err_task = tokio::spawn(async move {
        let mut b = Vec::new();
        let _ = err.read_to_end(&mut b).await;
        b
    });
    let mut lines = BufReader::new(child.stdout.take().unwrap());
    let (mut total, mut manifest, mut in_manifest) = (Value::Null, Vec::new(), false);
    let mut buf = String::new();
    loop {
        buf.clear();
        match lines.read_line(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        if in_manifest {
            manifest.extend_from_slice(buf.as_bytes());
            continue;
        }
        let l = buf.trim_end();
        let num = |s: &str| s.trim().parse::<u64>().ok();
        let sent = if let Some(t) = l.strip_prefix("T ") {
            total = num(t).map_or(Value::Null, Value::from);
            Ok(())
        } else if let Some(p) = l.strip_prefix("P ") {
            send(tx, json!({ "phase": "download", "done": num(p).unwrap_or(0), "total": total })).await
        } else if let Some(x) = l.strip_prefix("X ") {
            let mut it = x.split(' ');
            let (d, n) = (it.next().and_then(num).unwrap_or(0), it.next().and_then(num).unwrap_or(0));
            send(tx, json!({ "phase": "extract", "done": d, "total": n })).await
        } else {
            in_manifest = l == "M";
            Ok(())
        };
        if sent.is_err() {
            drop(child); // 받는 쪽이 끊겼다 — 원격 받기도 멈춘다
            return Direct::Fail("요청이 끊겨 중단했다".into());
        }
    }
    let status = match child.wait().await {
        Ok(s) => s,
        Err(e) => return Direct::Fail(e),
    };
    let stderr = err_task.await.unwrap_or_default();
    match status.code() {
        Some(0) => Direct::Done(manifest_of(&manifest)),
        Some(NO_TOOLS) => Direct::Fallback(format!("{} 에 curl·unzip 이 없다", job.host), false),
        Some(NO_NET) => Direct::Fallback(last_line(&stderr), true),
        Some(255) => Direct::Fail(format!("{} 에 접속하지 못했다: {}", job.host, last_line(&stderr))),
        c => Direct::Fail({
            let l = last_line(&stderr);
            if l.is_empty() { format!("원격 받기 실패 (exit {c:?})") } else { l }
        }),
    }
}

/// 이 PC 가 받아 풀고 tar 로 원격 sub 자리에 놓는다 (로컬 포워딩). 임시 폴더는 이 PC 의 temp
async fn forward(job: &Job, url: &str, tx: &Sender<String>) -> Result<Value, String> {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let tmp = std::env::temp_dir().join(format!("superlite-forward-{}-{}", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed)));
    let res = async {
        std::fs::create_dir_all(&tmp).map_err(|e| format!("{}: {e}", tmp.display()))?;
        let (zip, out) = (tmp.join("a.zip"), tmp.join("out"));
        fetch::download(&fetch::client()?, url, &zip, tx).await?;
        tokio::task::spawn_blocking({
            let (zip, out, tx) = (zip.clone(), out.clone(), tx.clone());
            move || fetch::extract(&zip, &out, &tx)
        })
        .await
        .map_err(|e| e.to_string())??;
        let _ = std::fs::remove_file(&zip);
        let entries = tokio::task::spawn_blocking({
            let out = out.clone();
            move || ssh::walk_dir(&out)
        })
        .await
        .map_err(|e| e.to_string())??;
        let m = mark();
        let stdout = upload(&job.host, &sub_script(&job.dir, &job.sub, &job.stem, &m), &entries, &m, tx).await?;
        Ok(manifest_of(&stdout))
    }
    .await;
    let _ = std::fs::remove_dir_all(&tmp);
    res
}

/// POST /plugins/fetch?host= — 원격 설치본의 받기. this_pc 가 아니고 그 원격이 직접 받기에 실패한 적이 없으면 원격이 직접 받고, 도구가
/// 없거나 접속에 실패하면 이 PC 를 거친다. 마지막 줄은 fetch::run 과 같다 ({"ok":true,"manifest"} 또는 {"error"})
pub async fn run_fetch(job: Job, url: String, this_pc: bool, tx: Sender<String>) {
    let res = async {
        let skip = this_pc || NO_DIRECT.lock().unwrap().get_or_insert_with(HashSet::new).contains(&job.host);
        if !skip {
            match direct(&job, &url, &tx).await {
                Direct::Done(m) => return Ok(m),
                Direct::Fail(e) => return Err(e),
                Direct::Fallback(why, net) => {
                    eprintln!("backend: ssh {} — 원격 직접 받기 대신 이 PC 를 거친다: {why}", job.host);
                    if net {
                        NO_DIRECT.lock().unwrap().get_or_insert_with(HashSet::new).insert(job.host.clone());
                    }
                }
            }
        }
        forward(&job, &url, &tx).await
    }
    .await;
    let last = match res {
        Ok(manifest) => {
            eprintln!("backend: ssh {} — 플러그인 받기 완료 {}/{} ← {url}", job.host, job.dir, job.sub);
            json!({ "ok": true, "manifest": manifest })
        }
        Err(e) => {
            eprintln!("backend: ssh {} — 플러그인 받기 실패 {}/{} ← {url}: {e}", job.host, job.dir, job.sub);
            json!({ "error": e })
        }
    };
    let _ = tx.send(format!("{last}\n")).await;
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// host 마다의 가짜 원격 — XDG_CONFIG_HOME 이 temp 아래 그 이름의 폴더. `nonet-` 으로 시작하면 PATH 에 curl·unzip 이 없다
    fn home(host: &str) -> PathBuf {
        std::env::temp_dir().join(format!("superlite-rplug-{}-{host}", std::process::id()))
    }

    pub(crate) fn local(host: &str, script: Option<&str>) -> Result<tokio::process::Command, String> {
        use tokio::process::Command;
        let mut c = Command::new("/bin/sh"); // PATH 를 바꾸는 nonet- 원격에서도 찾게
        match script {
            None => c.arg("-s"),
            Some(s) => c.arg("-c").arg(s),
        };
        c.env("XDG_CONFIG_HOME", home(host));
        if host.starts_with("nonet-") {
            let bare = home(host).join("bin");
            std::fs::create_dir_all(&bare).unwrap();
            for tool in ["mkdir", "rm", "cat", "mv", "tar", "dirname", "wc", "tr", "awk", "stat", "pwd", "sleep"] {
                if let Some(found) = std::env::split_paths(&std::env::var_os("PATH").unwrap()).map(|d| d.join(tool)).find(|p| p.is_file()) {
                    let _ = std::os::unix::fs::symlink(found, bare.join(tool));
                }
            }
            c.env("PATH", bare);
        }
        c.stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
        Ok(c)
    }

    fn put(p: &Path, s: &str) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, s).unwrap();
    }

    fn sink() -> (Sender<String>, tokio::sync::mpsc::Receiver<String>) {
        tokio::sync::mpsc::channel(4096)
    }

    fn plugins(host: &str) -> PathBuf {
        home(host).join(superlite_common::SLUG).join("plugins")
    }

    fn rec(files: &[&str]) -> Record {
        Record {
            source: "github".into(),
            repo: "o/r".into(),
            r#ref: String::new(),
            path: String::new(),
            resolved: "v1".into(),
            commit: "a".repeat(40),
            files: files.iter().map(|s| s.to_string()).collect(),
            installed_at: 1,
            checked_at: 1,
            latest: None,
            check_error: None,
        }
    }

    /// 원격 동봉 설치본 — 기록 그대로면 S, 고치거나 기록이 없으면 M, 없는 이름은 빠진다. 갱신은 기록 없는 설치본만 (출처 설치본 거부)
    #[tokio::test]
    async fn bundled_modified_and_update() {
        let host = "bmu";
        let _ = std::fs::remove_dir_all(home(host));
        let src = home(host).join("src");
        put(&src.join("plugin.json"), r#"{"id":"p","version":"0.2.0","main":"main.js"}"#);
        put(&src.join("main.js"), "v2");
        let stage = home(host).join("stage/p");
        crate::conf::stage_bundled(&src, &stage).unwrap();
        let (tx, _rx) = sink();
        place(host, "p", &stage, None, &[], &tx).await.unwrap();
        let names = vec!["p".to_string(), "q".to_string()];
        let m = bundled_modified(host, &names).await.unwrap();
        assert_eq!(m.get("p"), Some(&false), "기록 그대로");
        assert!(!m.contains_key("q"), "설치본이 없는 이름은 빠진다");
        let t = plugins(host).join("p");
        put(&t.join("main.js"), "edited");
        assert_eq!(bundled_modified(host, &names).await.unwrap().get("p"), Some(&true), "고친 파일");
        std::fs::remove_file(t.join(crate::conf::BUNDLED_RECORD)).unwrap();
        assert_eq!(bundled_modified(host, &names).await.unwrap().get("p"), Some(&true), "기록 없음");

        put(&t.join("bin/tool"), "made");
        update_bundled(host, "p", &stage, &tx).await.unwrap();
        assert_eq!(std::fs::read_to_string(t.join("main.js")).unwrap(), "v2");
        assert!(t.join("bin/tool").is_file(), "플러그인이 만든 항목은 남는다");
        assert_eq!(bundled_modified(host, &names).await.unwrap().get("p"), Some(&false), "갱신 뒤 기록은 새 판의 것");

        put(&t.join(SOURCE_RECORD), &serde_json::to_string(&rec(&["main.js"])).unwrap());
        assert!(update_bundled(host, "p", &stage, &tx).await.unwrap_err().contains("외부 출처"));
        update_bundled(host, "q", &stage, &tx).await.unwrap();
        assert!(plugins(host).join("q/main.js").is_file(), "없으면 새로 놓는다 (새 판이 더한 의존)");
        let _ = std::fs::remove_dir_all(home(host));
    }

    #[tokio::test]
    async fn place_list_read_uninstall() {
        let host = "plr";
        let _ = std::fs::remove_dir_all(home(host));
        assert!(list(host).await.unwrap().is_empty(), "설치 폴더가 없으면 빈 목록");
        let src = home(host).join("src");
        put(&src.join("plugin.json"), r#"{"id":"p","version":"1","main":"main.js"}"#);
        put(&src.join("main.js"), "export function activate() {}");
        put(&src.join(".fetch/junk"), "x");
        put(&src.join(SOURCE_RECORD), &serde_json::to_string(&rec(&["main.js", "plugin.json"])).unwrap());
        let (tx, _rx) = sink();
        place(host, "p", &src, None, &[], &tx).await.unwrap();
        let t = plugins(host).join("p");
        assert!(t.join("main.js").is_file());
        assert!(!t.join(".fetch").exists(), ".fetch 는 싣지 않는다");
        assert!(!t.join(DONE_MARK).exists(), "끝 표식은 지운다");
        let l = list(host).await.unwrap();
        assert_eq!(l.len(), 1);
        assert_eq!(std::fs::canonicalize(&l[0].dir).unwrap(), std::fs::canonicalize(&t).unwrap());
        assert!(l[0].manifest.contains(r#""id":"p""#));
        assert!(l[0].mtime > 0);
        assert_eq!(l[0].source.as_ref().unwrap()["repo"], "o/r");
        assert_eq!(read_file(host, &l[0].dir, "main.js", Some("1")).await.unwrap().unwrap(), b"export function activate() {}");
        assert!(read_file(host, &l[0].dir, "nope.js", None).await.unwrap().is_none());
        assert!(read_file(host, &l[0].dir, "../x", None).await.is_err());
        assert!(matches!(existing(host, "p").await.unwrap(), Existing::Recorded(_)));
        assert!(matches!(existing(host, "q").await.unwrap(), Existing::None));
        let mut r = record_of(host, source::Kind::Github, "p").await.unwrap();
        assert!(record_of(host, source::Kind::Local, "p").await.is_err(), "다른 출처의 기록");
        r.checked_at = 99;
        write_record(host, "p", &r).await.unwrap();
        assert_eq!(record_of(host, source::Kind::Github, "p").await.unwrap().checked_at, 99);
        uninstall(host, "p").await.unwrap();
        assert!(!t.exists());
        assert!(uninstall(host, "p").await.is_err(), "없는 것은 사유");
        assert!(uninstall(host, "../x").await.is_err());
        std::fs::remove_dir_all(home(host)).ok();
    }

    /// 다시 놓으면 지난 설치가 놓은 것은 갈아 끼우고(빠진 파일은 사라진다), 플러그인이 만든 것(bin/·.fetch/)은 남는다
    #[tokio::test]
    async fn place_update_keeps_plugin_made_entries() {
        let host = "plu";
        let _ = std::fs::remove_dir_all(home(host));
        let t = plugins(host).join("p");
        put(&t.join("plugin.json"), "v1");
        put(&t.join("gone.js"), "old");
        put(&t.join("bin/slcode"), "binary");
        put(&t.join(".fetch/x.zip"), "partial");
        put(&t.join(SOURCE_RECORD), "{}");
        let src = home(host).join("src");
        put(&src.join("plugin.json"), "v2");
        put(&src.join("lib/b.js"), "new");
        let (tx, _rx) = sink();
        place(host, "p", &src, None, &["gone.js".into(), "plugin.json".into()], &tx).await.unwrap();
        assert_eq!(std::fs::read_to_string(t.join("plugin.json")).unwrap(), "v2");
        assert!(t.join("lib/b.js").is_file());
        assert!(!t.join("gone.js").exists(), "새 소스에서 빠진 파일은 사라진다");
        assert_eq!(std::fs::read_to_string(t.join("bin/slcode")).unwrap(), "binary");
        assert!(t.join(".fetch/x.zip").is_file());
        assert!(!t.join(SOURCE_RECORD).exists(), "기록은 새 내용의 것 (이번엔 없음)");
        let left: Vec<_> = std::fs::read_dir(plugins(host)).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(left, vec![std::ffi::OsString::from("p")], "임시 폴더가 남지 않는다");
        std::fs::remove_dir_all(home(host)).ok();
    }

    /// 100자를 넘는 경로의 폴더·파일도 원격 tar x 로 풀려 놓인다 (ticket relay-tar-long-dirname)
    #[tokio::test]
    async fn place_long_paths() {
        let host = "plg";
        let _ = std::fs::remove_dir_all(home(host));
        let src = home(host).join("src");
        let long = format!("{}/{}", "a".repeat(60), "b".repeat(59));
        put(&src.join("plugin.json"), "v1");
        put(&src.join(&long).join("c.txt"), "c");
        let (tx, _rx) = sink();
        place(host, "p", &src, None, &[], &tx).await.unwrap();
        assert_eq!(std::fs::read_to_string(plugins(host).join("p").join(&long).join("c.txt")).unwrap(), "c");
        std::fs::remove_dir_all(home(host)).ok();
    }

    /// 항목 경계에서 끊긴 tar(끝 표식 없음)는 놓지 않고, 기존 설치본은 그대로다
    #[test]
    fn place_rejects_cut_tar() {
        let host = "plc";
        let _ = std::fs::remove_dir_all(home(host));
        let t = plugins(host).join("p");
        put(&t.join("plugin.json"), "v1");
        let src = home(host).join("src");
        put(&src.join("plugin.json"), "v2");
        put(&src.join("big"), &"x".repeat(5000));
        let entries = ssh::walk_dir(&src).unwrap();
        let mut tar = Vec::new();
        tokio::runtime::Builder::new_current_thread().build().unwrap().block_on(ssh::write_tar(&mut tar, &entries, "m1")).unwrap();
        let sh = |input: &[u8]| {
            let mut c = std::process::Command::new("sh");
            c.arg("-c").arg(place_script("p", &[], "m1")).env("XDG_CONFIG_HOME", home(host));
            c.stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
            let mut ch = c.spawn().unwrap();
            std::io::Write::write_all(ch.stdin.as_mut().unwrap(), input).unwrap();
            drop(ch.stdin.take());
            ch.wait_with_output().unwrap()
        };
        let out = sh(&tar[..tar.len() - 2048]);
        assert!(!out.status.success());
        assert_eq!(std::fs::read_to_string(t.join("plugin.json")).unwrap(), "v1", "기존 설치본 그대로");
        assert_eq!(std::fs::read_dir(plugins(host)).unwrap().count(), 1, "임시 폴더를 지운다");
        assert!(sh(&tar).status.success());
        assert_eq!(std::fs::read_to_string(t.join("plugin.json")).unwrap(), "v2");
        std::fs::remove_dir_all(home(host)).ok();
    }

    /// 출처 설치본의 복사는 기록의 files 와 기록만 — 플러그인이 받은 bin/ 은 싣지 않는다. 원격에 다른 출처의 같은 id 가 있으면 거부
    #[tokio::test]
    async fn copy_sends_source_files_only() {
        let host = "cpy";
        let _ = std::fs::remove_dir_all(home(host));
        let src = home(host).join("here/p");
        put(&src.join("plugin.json"), r#"{"id":"p","version":"1","main":"main.js"}"#);
        put(&src.join("main.js"), "m");
        put(&src.join("bin/win-x64/slcode.exe"), "windows binary");
        put(&src.join(SOURCE_RECORD), &serde_json::to_string(&rec(&["main.js", "plugin.json"])).unwrap());
        let (tx, _rx) = sink();
        assert_eq!(copy(host, &src, &tx).await.unwrap()["id"], "p");
        let t = plugins(host).join("p");
        assert!(t.join("main.js").is_file() && t.join(SOURCE_RECORD).is_file());
        assert!(!t.join("bin").exists(), "플러그인이 받은 것은 싣지 않는다");
        // 원격에서 받은 bin/ 은 다시 복사해도 남는다
        put(&t.join("bin/linux-x64/slcode"), "linux binary");
        copy(host, &src, &tx).await.unwrap();
        assert!(t.join("bin/linux-x64/slcode").is_file());
        let mut other = rec(&["main.js"]);
        other.repo = "x/y".into();
        put(&t.join(SOURCE_RECORD), &serde_json::to_string(&other).unwrap());
        let e = copy(host, &src, &tx).await.unwrap_err();
        assert!(e.contains("다른 출처"), "{e}");
        std::fs::remove_dir_all(home(host)).ok();
    }

    fn make_zip(path: &Path, items: &[(&str, &[u8], u32)]) {
        use std::io::Write;
        let mut w = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
        for (name, data, mode) in items {
            w.start_file(*name, zip::write::SimpleFileOptions::default().unix_permissions(*mode)).unwrap();
            w.write_all(data).unwrap();
        }
        w.finish().unwrap();
    }

    /// 원격이 curl·unzip 으로 직접 받는다 (file:// 주소로 흉내) — 실행 비트가 살고, 기존 sub 와 맞바꾸고, manifest 를 돌려준다
    #[tokio::test]
    async fn direct_fetch_unpacks_into_sub() {
        let host = "dfe";
        let _ = std::fs::remove_dir_all(home(host));
        let d = plugins(host).join("p");
        put(&d.join("plugin.json"), "{}");
        put(&d.join("bin/linux-x64/old"), "old");
        let z = home(host).join("a.zip");
        make_zip(&z, &[("bin/slcode", b"#!/bin/sh\n", 0o755), ("manifest.json", br#"{"version":"0.1.6"}"#, 0o644)]);
        let (tx, mut rx) = sink();
        let job = begin(host, d.to_str().unwrap(), "bin/linux-x64").ok().unwrap();
        assert!(matches!(begin(host, d.to_str().unwrap(), "bin/linux-x64"), Err(fetch::Refuse::Busy)));
        let r = direct(&job, &format!("file://{}", z.display()), &tx).await;
        let m = match r {
            Direct::Done(m) => m,
            Direct::Fail(e) => panic!("직접 받기 실패: {e}"),
            Direct::Fallback(e, n) => panic!("직접 받기 대신 포워딩: {e} ({n})"),
        };
        assert_eq!(m["version"], "0.1.6");
        let bin = d.join("bin/linux-x64/bin/slcode");
        use std::os::unix::fs::PermissionsExt;
        assert_ne!(std::fs::metadata(&bin).unwrap().permissions().mode() & 0o111, 0, "실행 비트");
        assert!(!d.join("bin/linux-x64/old").exists(), "기존 sub 는 맞바꾼다");
        drop(tx);
        let mut phases = HashSet::new();
        while let Some(l) = rx.recv().await {
            phases.insert(serde_json::from_str::<Value>(&l).unwrap()["phase"].as_str().unwrap().to_string());
        }
        assert!(phases.contains("download") && phases.contains("extract"), "{phases:?}");
        std::fs::remove_dir_all(home(host)).ok();
    }

    /// curl·unzip 이 없는 원격은 이 PC 를 거친다는 신호 (Fallback, 접속 실패는 아님)
    #[tokio::test]
    async fn direct_without_tools_falls_back() {
        let host = "nonet-a";
        let _ = std::fs::remove_dir_all(home(host));
        let d = plugins(host).join("p");
        put(&d.join("plugin.json"), "{}");
        let (tx, _rx) = sink();
        let job = begin(host, d.to_str().unwrap(), "bin").ok().unwrap();
        match direct(&job, "https://example.invalid/a.zip", &tx).await {
            Direct::Fallback(_, false) => {}
            Direct::Fallback(e, true) => panic!("접속 실패로 봤다: {e}"),
            Direct::Fail(e) => panic!("실패: {e}"),
            Direct::Done(_) => panic!("받았다"),
        }
        std::fs::remove_dir_all(home(host)).ok();
    }

    /// 이 PC 가 푼 폴더를 원격 sub 자리에 놓는다 (로컬 포워딩의 놓기)
    #[tokio::test]
    async fn sub_upload_replaces_sub() {
        let host = "sub";
        let _ = std::fs::remove_dir_all(home(host));
        let d = plugins(host).join("p");
        put(&d.join("plugin.json"), "{}");
        put(&d.join("bin/old"), "old");
        let out = home(host).join("out");
        put(&out.join("manifest.json"), r#"{"version":"2"}"#);
        put(&out.join("bin/slcode"), "new");
        let (tx, _rx) = sink();
        let m = mark();
        let stdout = upload(host, &sub_script(d.to_str().unwrap(), "bin", "bin", &m), &ssh::walk_dir(&out).unwrap(), &m, &tx).await.unwrap();
        assert_eq!(manifest_of(&stdout)["version"], "2");
        assert!(d.join("bin/bin/slcode").is_file() && !d.join("bin/old").exists());
        std::fs::remove_dir_all(home(host)).ok();
    }

    #[test]
    fn parse_list_frames() {
        let out = b"D /h/p\nM 5\nJ 2\n{}S 3\n{ }D /h/q\nM 6\nJ 3\n{}\n";
        let l = parse_list(out).unwrap();
        assert_eq!(l.len(), 2);
        assert_eq!((l[0].dir.as_str(), l[0].mtime, l[0].manifest.as_str()), ("/h/p", 5000, "{}"));
        assert!(l[0].source.is_some() && l[1].source.is_none());
        assert_eq!(l[1].manifest, "{}\n");
    }
}
