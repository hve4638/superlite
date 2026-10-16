//! 플러그인 main 런타임의 node 설치 (POST /runtime/node, ticket plugin-main-renderer 2단계, 사용자 결정 2026-10-16). 세션 머신의
//! 데몬이 쓸 node 를 찾지 못하면 그 데몬의 메인 창에 `$node` 를 보내고, 창이 이 끝점을 부른다. 받는 곳은 데몬이 알려 준 그 머신의
//! `<cache>/node/<배포 이름>/` 이다. 주소는 nodejs.org 공식 배포본으로 고정한다 — 판·OS·아키텍처로 만들고 임의 주소는 받지 않는다.
//!
//! 원격(host)이면 원격이 curl·tar 로 직접 받는다. 도구가 없거나 원격이 인터넷에 닿지 않거나 via=local("이 PC 를 거쳐 받기")이면 이 PC 가
//! 받아 압축 파일째 넘기고 원격 tar 가 푼다 (플러그인 받기 rplugins::run_fetch 와 같은 갈래, 직접 받기 실패 기록 NO_DIRECT 도 같이 쓴다).
//! 이 PC(로컬 세션)면 이 PC 가 받아 푼다 — tar.gz 는 tar 명령, zip(Windows)은 fetch::extract. 이미 있고 `node -v` 가 돌면 받지 않고,
//! 있는데 돌지 않으면(덜 풀린 폴더 등) 지우고 다시 받는다 — 다시 받아도 돌지 않는 머신(musl 등)은 데몬이 한 번 설치한 뒤 멈춘다.
//! 다른 창이 같은 때 받아 먼저 놓았으면 그것을 쓴다. 진행은 플러그인 받기와 같은 NDJSON 줄(download·upload), 마지막 줄은 {"ok":true} 또는 {"error"}
//! 받은 압축 파일은 풀기 전에 sha256 을 이 빌드에 적어 둔 값과 비교한다(ticket 4단계, 사용자 결정 2026-10-16) — 원격 직접 받기는 원격의
//! sha256sum·shasum 으로, 둘 다 없으면 이 PC 경유로 넘어가 이 PC 가 비교한다. 값을 모르는 판·플랫폼은 받지 않는다

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::json;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc::Sender;

use crate::fetch::{self, send};
use crate::rplugins::{self, sq, NO_NET, NO_TOOLS};

/// 받을 배포본 하나 — 데몬이 준 판·OS·아키텍처를 검사해 이름과 주소를 만든다
pub struct Dist {
    /// 배포 이름 (`node-v22.22.0-linux-x64`) — 압축 파일의 최상위 폴더 이름이자 설치 폴더 이름
    pub name: String,
    pub url: String,
    zip: bool,
    /// 압축 파일의 sha256 (소문자 hex) — SHA256SUMS 에서
    sha256: &'static str,
}

/// 받을 수 있는 압축 파일과 sha256 — nodejs.org/dist/v22.22.0/SHASUMS256.txt.asc (릴리스 키 서명 확인, 2026-10-16). 데몬의
/// NODE_VERSION 을 올리면 여기도 함께 바꾼다
const SHA256SUMS: &[(&str, &str)] = &[
    ("node-v22.22.0-linux-x64.tar.gz", "c33c39ed9c80deddde77c960d00119918b9e352426fd604ba41638d6526a4744"),
    ("node-v22.22.0-linux-arm64.tar.gz", "25ba95dfb96871fa2ef977f11f95ea90818c8fa15c0f2110771db08d4ba423be"),
    ("node-v22.22.0-darwin-x64.tar.gz", "5ea50c9d6dea3dfa3abb66b2656f7a4e1c8cef23432b558d45fb538c7b5dedce"),
    ("node-v22.22.0-darwin-arm64.tar.gz", "5ed4db0fcf1eaf84d91ad12462631d73bf4576c1377e192d222e48026a902640"),
    ("node-v22.22.0-win-x64.zip", "c97fa376d2becdc8863fcd3ca2dd9a83a9f3468ee7ccf7a6d076ec66a645c77a"),
    ("node-v22.22.0-win-arm64.zip", "5b44fd410df7b4cd0a1891a05a7b606f8fb7d8786a94997b996a372e82478d7a"),
];

impl Dist {
    pub fn new(version: &str, os: &str, arch: &str) -> Result<Dist, String> {
        if version.split('.').count() != 3 || !version.split('.').all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())) {
            return Err(format!("잘못된 node 판: {version}"));
        }
        let plat = match os {
            "linux" => "linux",
            "macos" => "darwin",
            "windows" => "win",
            _ => return Err(format!("node 를 받을 수 없는 OS: {os}")),
        };
        let arch = match arch {
            "x86_64" => "x64",
            "aarch64" => "arm64",
            _ => return Err(format!("node 를 받을 수 없는 아키텍처: {arch}")),
        };
        let name = format!("node-v{version}-{plat}-{arch}");
        let zip = plat == "win";
        let file = format!("{name}.{}", if zip { "zip" } else { "tar.gz" });
        let sha256 = SHA256SUMS.iter().find(|(f, _)| *f == file).map(|(_, h)| *h).ok_or_else(|| format!("{file} 의 sha256 을 이 빌드가 모른다"))?;
        let url = format!("https://nodejs.org/dist/v{version}/{file}");
        Ok(Dist { name, url, zip, sha256 })
    }
}

/// 이 PC 에 받은 압축 파일의 sha256 이 맞는가 — 다르면 오류(파일은 부른 쪽이 지운다). 수십 MB 를 읽으므로 async 문맥에서는 verify_off
fn verify(path: &Path, want: &str) -> Result<(), String> {
    use sha2::Digest;
    let mut f = std::fs::File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut h = sha2::Sha256::new();
    std::io::copy(&mut f, &mut h).map_err(|e| format!("{}: {e}", path.display()))?;
    let got: String = h.finalize().iter().map(|b| format!("{b:02x}")).collect();
    if got == want { Ok(()) } else { Err(format!("node 압축 파일의 sha256 이 다르다 (받은 값 {got})")) }
}

/// verify 를 blocking 스레드에서 — relay 의 /ws 중계가 같은 런타임에서 돈다
async fn verify_off(path: &Path, want: &'static str) -> Result<(), String> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || verify(&path, want)).await.map_err(|e| e.to_string())?
}

/// 데몬이 준 설치 자리 검사 — 절대 경로이고 마지막 조각이 `node` (캐시의 node 폴더). 다른 자리에 풀지 않는다
pub fn check_dir(dir: &str, remote: bool) -> Result<(), String> {
    let last = dir.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or("");
    let abs = if remote { dir.starts_with('/') } else { Path::new(dir).is_absolute() };
    if !abs || last != "node" || dir.contains("..") {
        return Err(format!("node 를 놓을 자리가 아니다: {dir}"));
    }
    Ok(())
}

// ---------------------------------------------------------------- 원격

/// 원격 직접 받기 (sh -s) — 이미 있으면 바로 끝, curl·tar·sha256 도구(sha256sum 또는 shasum)가 없으면 NO_TOOLS, 접속 실패면 NO_NET.
/// 진행은 `T <전체>`·`P <받은 바이트>`. 받은 파일의 sha256 이 다르면 지우고 실패 (이 PC 경유로 넘기지 않는다 — 받은 내용이 틀린 것)
fn direct_script(dir: &str, name: &str, url: &str, sha256: &str) -> String {
    format!(
        r#"D={dir}; N={name}; U={url}; S={sha256}
"$D/$N/bin/node" -v >/dev/null 2>&1 && exit 0
rm -rf "$D/$N"
command -v curl >/dev/null 2>&1 && command -v tar >/dev/null 2>&1 || exit {NO_TOOLS}
if command -v sha256sum >/dev/null 2>&1; then H=sha256sum; elif command -v shasum >/dev/null 2>&1; then H="shasum -a 256"; else exit {NO_TOOLS}; fi
mkdir -p "$D" || exit 1
A="$D/.$N.tgz.$$"; X="$D/.$N.d.$$"
h=$(curl -sIL --connect-timeout 10 --max-time 30 "$U" 2>/dev/null) || {{ echo "원격에서 $U 에 닿지 못했다" >&2; exit {NO_NET}; }}
echo "T $(printf '%s\n' "$h" | tr -d '\r' | awk 'tolower($1)=="content-length:" {{n=$2}} END {{print n}}')"
curl -fsSL --connect-timeout 10 --speed-time 60 --speed-limit 1024 -o "$A" "$U" &
c=$!
while kill -0 $c 2>/dev/null; do echo "P $(wc -c < "$A" 2>/dev/null | tr -d ' ')"; sleep 1; done
wait $c; r=$?
if [ $r -ne 0 ]; then rm -f "$A"; [ $r -eq 22 ] && {{ echo "받기 실패: HTTP 오류" >&2; exit 1; }}; echo "원격 curl 실패 (exit $r)" >&2; exit {NO_NET}; fi
echo "P $(wc -c < "$A" | tr -d ' ')"
set -- $($H < "$A"); [ "$1" = "$S" ] || {{ rm -f "$A"; echo "node 압축 파일의 sha256 이 다르다 (받은 값 $1)" >&2; exit 1; }}
{place}
"#,
        dir = sq(dir),
        name = sq(name),
        url = sq(url),
        sha256 = sq(sha256),
        place = place_lines(),
    )
}

/// 압축 파일 A 를 X 에 풀어 $D/$N 에 놓는 끝부분 (직접 받기·이 PC 경유 공용). 다른 창이 먼저 놓았으면 그것을 쓴다
fn place_lines() -> &'static str {
    r#"mkdir "$X" && tar -xzf "$A" -C "$X" || { rm -rf "$A" "$X"; echo "node 압축 파일을 풀지 못했다" >&2; exit 1; }
rm -f "$A"
[ -d "$X/$N" ] || { rm -rf "$X"; echo "node 배포본의 모양이 다르다 ($N 폴더 없음)" >&2; exit 1; }
if [ -e "$D/$N" ]; then rm -rf "$X"; else mv "$X/$N" "$D/$N" || { rm -rf "$X"; echo "$D/$N 에 놓지 못했다" >&2; exit 1; }; rm -rf "$X"; fi
[ -e "$D/$N/$N" ] && rm -rf "$D/$N/$N"
exit 0"#
}

/// 이 PC 경유 (sh -c, stdin 은 압축 파일) — 받은 파일을 원격의 임시 파일에 쓰고 푼다. tar 를 받는 스크립트라 역슬래시를 쓰지 않는다
fn upload_script(dir: &str, name: &str) -> String {
    format!(
        "D={dir}; N={name}\n\"$D/$N/bin/node\" -v >/dev/null 2>&1 || rm -rf \"$D/$N\"\nmkdir -p \"$D\" || exit 1\nA=\"$D/.$N.up.$$\"; X=\"$D/.$N.d.$$\"\ncat > \"$A\" || {{ rm -f \"$A\"; exit 1; }}\n{place}\n",
        dir = sq(dir),
        name = sq(name),
        place = place_lines(),
    )
}

enum Direct {
    Done,
    Fallback(String, bool),
    Fail(String),
}

async fn direct(host: &str, dir: &str, dist: &Dist, tx: &Sender<String>) -> Direct {
    let mut child = match rplugins::remote(host, None).and_then(|mut c| c.spawn().map_err(|e| format!("ssh 실행 실패: {e}"))) {
        Ok(c) => c,
        Err(e) => return Direct::Fail(e),
    };
    let mut si = child.stdin.take().unwrap();
    let _ = si.write_all(direct_script(dir, &dist.name, &dist.url, dist.sha256).as_bytes()).await;
    let _ = si.shutdown().await;
    drop(si);
    let mut err = child.stderr.take().unwrap();
    let err_task = tokio::spawn(async move {
        let mut b = Vec::new();
        let _ = err.read_to_end(&mut b).await;
        b
    });
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut total = serde_json::Value::Null;
    while let Ok(Some(l)) = lines.next_line().await {
        let num = |s: &str| s.trim().parse::<u64>().ok();
        if let Some(t) = l.strip_prefix("T ") {
            total = num(t).map_or(serde_json::Value::Null, serde_json::Value::from);
        } else if let Some(p) = l.strip_prefix("P ") {
            if send(tx, json!({ "phase": "download", "done": num(p).unwrap_or(0), "total": total })).await.is_err() {
                let _ = child.kill().await;
                return Direct::Fail("요청이 끊겨 중단했다".into());
            }
        }
    }
    let status = match child.wait().await {
        Ok(s) => s,
        Err(e) => return Direct::Fail(e.to_string()),
    };
    let stderr = err_task.await.unwrap_or_default();
    match status.code() {
        Some(0) => Direct::Done,
        Some(NO_TOOLS) => Direct::Fallback(format!("{host} 에 curl·tar·sha256sum(또는 shasum) 가운데 없는 것이 있다"), false),
        Some(NO_NET) => Direct::Fallback(rplugins::last_line(&stderr), true),
        Some(255) => Direct::Fail(format!("{host} 에 접속하지 못했다: {}", rplugins::last_line(&stderr))),
        c => Direct::Fail({
            let l = rplugins::last_line(&stderr);
            if l.is_empty() { format!("원격 node 설치 실패 (exit {c:?})") } else { l }
        }),
    }
}

/// 이 PC 의 임시 파일 — 받은 압축 파일을 둔다. 이름에 난수를 넣는다 (공용 temp 에서 미리 놓인 심링크를 따라 덮어쓰지 않게)
fn temp_file(ext: &str) -> PathBuf {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let mut r = [0u8; 8];
    let _ = getrandom::fill(&mut r);
    let tag: String = r.iter().map(|b| format!("{b:02x}")).collect();
    std::env::temp_dir().join(format!("superlite-node-{}-{}-{tag}.{ext}", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed)))
}

/// 이 PC 의 node 설치본이 도는가
async fn runs(node: &Path) -> bool {
    tokio::process::Command::new(node).arg("-v").output().await.is_ok_and(|o| o.status.success())
}

/// 이 PC 가 받아 원격에 넘긴다 — 진행은 download 뒤 upload
async fn forward(host: &str, dir: &str, dist: &Dist, tx: &Sender<String>) -> Result<(), String> {
    let a = temp_file("tgz");
    let res = async {
        fetch::download(&fetch::client()?, &dist.url, &a, tx).await?;
        verify_off(&a, dist.sha256).await?;
        let total = std::fs::metadata(&a).map_err(|e| e.to_string())?.len();
        let mut child = rplugins::remote(host, Some(&upload_script(dir, &dist.name)))?.spawn().map_err(|e| format!("ssh 실행 실패: {e}"))?;
        let mut si = child.stdin.take().unwrap();
        let mut f = tokio::fs::File::open(&a).await.map_err(|e| e.to_string())?;
        let (mut buf, mut done, mut sent) = (vec![0u8; 1 << 16], 0u64, 0u64);
        send(tx, json!({ "phase": "upload", "done": 0, "total": total })).await?;
        loop {
            let n = f.read(&mut buf).await.map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            if si.write_all(&buf[..n]).await.is_err() {
                break; // 원격이 먼저 끝났다 — 사유는 종료 코드·stderr 가 말한다
            }
            done += n as u64;
            if done - sent >= 1 << 20 {
                sent = done;
                send(tx, json!({ "phase": "upload", "done": done, "total": total })).await?;
            }
        }
        let _ = si.shutdown().await;
        drop(si);
        let out = rplugins::conn(host, child.wait_with_output().await.map_err(|e| e.to_string())?)?;
        if !out.status.success() {
            return Err(format!("원격 node 설치 실패: {}", rplugins::failed(&out)));
        }
        send(tx, json!({ "phase": "upload", "done": total, "total": total })).await
    }
    .await;
    let _ = std::fs::remove_file(&a);
    res
}

async fn remote_install(host: &str, dir: &str, dist: &Dist, this_pc: bool, tx: &Sender<String>) -> Result<(), String> {
    let skip = this_pc || rplugins::NO_DIRECT.lock().unwrap().get_or_insert_with(Default::default).contains(host);
    if !skip {
        match direct(host, dir, dist, tx).await {
            Direct::Done => return Ok(()),
            Direct::Fail(e) => return Err(e),
            Direct::Fallback(why, net) => {
                eprintln!("backend: ssh {host} — node 를 원격이 직접 받지 못해 이 PC 를 거친다: {why}");
                if net {
                    rplugins::NO_DIRECT.lock().unwrap().get_or_insert_with(Default::default).insert(host.to_string());
                }
            }
        }
    }
    forward(host, dir, dist, tx).await
}

// ---------------------------------------------------------------- 이 PC

async fn local_install(dir: &str, dist: &Dist, tx: &Sender<String>) -> Result<(), String> {
    let (dir, target) = (PathBuf::from(dir), PathBuf::from(dir).join(&dist.name));
    let bin = if dist.zip { target.join("node.exe") } else { target.join("bin").join("node") };
    if runs(&bin).await {
        return Ok(());
    }
    let _ = std::fs::remove_dir_all(&target); // 덜 풀린 폴더 — 다시 받는다
    std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let a = temp_file(if dist.zip { "zip" } else { "tgz" });
    let x = dir.join(format!(".{}.d.{}", dist.name, std::process::id()));
    let res = async {
        fetch::download(&fetch::client()?, &dist.url, &a, tx).await?;
        verify_off(&a, dist.sha256).await?;
        let _ = std::fs::remove_dir_all(&x);
        std::fs::create_dir_all(&x).map_err(|e| format!("{}: {e}", x.display()))?;
        if dist.zip {
            tokio::task::spawn_blocking({
                let (a, x, tx) = (a.clone(), x.clone(), tx.clone());
                move || fetch::extract(&a, &x, &tx)
            })
            .await
            .map_err(|e| e.to_string())??;
        } else {
            let out = tokio::process::Command::new("tar").arg("-xzf").arg(&a).arg("-C").arg(&x).output().await.map_err(|e| format!("tar 실행 실패: {e}"))?;
            if !out.status.success() {
                return Err(format!("node 압축 파일을 풀지 못했다: {}", rplugins::last_line(&out.stderr)));
            }
        }
        let got = x.join(&dist.name);
        if !got.is_dir() {
            return Err(format!("node 배포본의 모양이 다르다 ({} 폴더 없음)", dist.name));
        }
        // 다른 창이 같은 때 받아 먼저 놓았으면 그것을 쓴다
        if !target.exists() && std::fs::rename(&got, &target).is_err() && !target.is_dir() {
            return Err(format!("{} 에 놓지 못했다", target.display()));
        }
        Ok(())
    }
    .await;
    let _ = std::fs::remove_file(&a);
    let _ = std::fs::remove_dir_all(&x);
    res
}

/// POST /runtime/node 의 본체 — host 가 있으면 그 원격, 없으면 이 PC. 마지막 줄 {"ok":true} 또는 {"error"}
pub async fn run(host: Option<String>, dir: String, dist: Dist, this_pc: bool, tx: Sender<String>) {
    let res = match &host {
        Some(h) => remote_install(h, &dir, &dist, this_pc, &tx).await,
        None => local_install(&dir, &dist, &tx).await,
    };
    let at = host.as_deref().map_or("이 PC".to_string(), |h| format!("ssh {h}"));
    let last = match res {
        Ok(()) => {
            eprintln!("backend: {at} — node 설치 완료 {dir}/{}", dist.name);
            json!({ "ok": true })
        }
        Err(e) => {
            eprintln!("backend: {at} — node 설치 실패 {dir}/{}: {e}", dist.name);
            json!({ "error": e })
        }
    };
    let _ = tx.send(format!("{last}\n")).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dist_and_dir() {
        let d = Dist::new("22.22.0", "linux", "x86_64").unwrap();
        assert_eq!(d.name, "node-v22.22.0-linux-x64");
        assert_eq!(d.url, "https://nodejs.org/dist/v22.22.0/node-v22.22.0-linux-x64.tar.gz");
        assert!(Dist::new("22.22.0", "windows", "aarch64").unwrap().url.ends_with("node-v22.22.0-win-arm64.zip"));
        assert!(Dist::new("22.22", "linux", "x86_64").is_err());
        assert!(Dist::new("22.22.0;rm", "linux", "x86_64").is_err());
        assert!(Dist::new("22.22.0", "plan9", "x86_64").is_err());
        // sha256 을 아는 판·플랫폼만
        for (os, arch) in [("linux", "x86_64"), ("linux", "aarch64"), ("macos", "x86_64"), ("macos", "aarch64"), ("windows", "x86_64"), ("windows", "aarch64")] {
            assert_eq!(Dist::new("22.22.0", os, arch).unwrap().sha256.len(), 64, "{os} {arch}");
        }
        assert!(Dist::new("22.22.1", "linux", "x86_64").err().is_some_and(|e| e.contains("sha256")));
        assert!(check_dir("/home/u/.cache/superlite/node", true).is_ok());
        assert!(check_dir("/home/u/.cache/superlite/bin", true).is_err());
        assert!(check_dir("relative/node", true).is_err());
        assert!(check_dir("/a/../node", true).is_err());
    }

    /// 원격 직접 받기 — 가짜 원격(이 머신의 sh)이 file:// 주소의 tar.gz 를 받아 풀고, 두 번째는 이미 있어 바로 끝난다
    #[tokio::test]
    async fn direct_install_from_file_url() {
        let host = "nodeinst";
        let base = std::env::temp_dir().join(format!("superlite-noderun-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let src = base.join("src/node-v1.2.3-linux-x64/bin");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("node"), "#!/bin/sh\necho v1.2.3\n").unwrap();
        let tgz = base.join("n.tgz");
        let ok = std::process::Command::new("tar")
            .arg("-czf")
            .arg(&tgz)
            .arg("-C")
            .arg(base.join("src"))
            .arg("node-v1.2.3-linux-x64")
            .status()
            .unwrap()
            .success();
        assert!(ok);
        let _ = std::process::Command::new("chmod").arg("+x").arg(src.join("node")).status();
        let dir = base.join("cache/node");
        let sha: String = {
            use sha2::Digest;
            sha2::Sha256::digest(std::fs::read(&tgz).unwrap()).iter().map(|b| format!("{b:02x}")).collect()
        };
        assert!(verify(&tgz, &sha).is_ok());
        assert!(verify(&tgz, &"0".repeat(64)).unwrap_err().contains("sha256"));
        let url = format!("file://{}", tgz.display());
        // sha256 이 다르면 풀지 않고 실패한다 (이 PC 경유로 넘기지 않는다)
        let bad = Dist { name: "node-v1.2.3-linux-x64".into(), url: url.clone(), zip: false, sha256: Box::leak("0".repeat(64).into_boxed_str()) };
        let (tx, _rx) = tokio::sync::mpsc::channel(256);
        assert!(matches!(direct(host, dir.to_str().unwrap(), &bad, &tx).await, Direct::Fail(e) if e.contains("sha256")));
        assert!(!dir.join("node-v1.2.3-linux-x64").exists());
        let dist = Dist { name: "node-v1.2.3-linux-x64".into(), url, zip: false, sha256: Box::leak(sha.into_boxed_str()) };
        let (tx, mut rx) = tokio::sync::mpsc::channel(256);
        assert!(matches!(direct(host, dir.to_str().unwrap(), &dist, &tx).await, Direct::Done));
        assert!(dir.join("node-v1.2.3-linux-x64/bin/node").is_file());
        // 임시 파일·폴더는 남지 않는다
        let left: Vec<_> = std::fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(left.len(), 1, "{left:?}");
        drop(tx);
        let mut saw = false;
        while let Some(l) = rx.recv().await {
            saw |= l.contains("download");
        }
        assert!(saw, "진행 줄");
        let (tx, _rx) = tokio::sync::mpsc::channel(256);
        assert!(matches!(direct(host, dir.to_str().unwrap(), &dist, &tx).await, Direct::Done), "이미 있으면 바로 끝");
        let _ = std::fs::remove_dir_all(&base);
    }
}
