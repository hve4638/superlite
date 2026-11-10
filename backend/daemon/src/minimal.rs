//! Minimal 데몬 (와이어 v54, ticket remote-mode-shell) — 원격 머신에 아무것도 올리지 않는 접속 모드. relay 가 이 PC 에서
//! `superlite-daemon --minimal` 을 자식으로 띄우고 stdio 로 데몬 와이어를 말한다. 연결 하나에 프로세스 하나이고 stdin 이 닫히면 끝난다.
//!
//! 원격 작업은 작업 연결 하나(`ssh -T <원격> exec bash --noprofile --norc`, Rsh)에 요청마다 셸 스크립트 하나를 보내 처리한다 — 요청 하나에
//! 왕복 하나. 결과 해석·응답 꼴(git 출력, 검색 결과, 빠른 열기 거르기, readFile 응답)은 req 모듈과 함께 쓰고, 파일 조작의 규칙(저장 충돌
//! 검사, 배타적 생성, 루트 이탈 검사)은 여기 스크립트에 다시 적는다. Full 의 요청 처리를 공유하지 않는 이유: 원격 경로는 POSIX 문자열이라
//! Windows 인 이 PC 의 Path 로 다룰 수 없고, 원시 동작을 잘게 나누면 요청 하나가 왕복 여러 번이 된다 (2026-11-09).
//!
//! 터미널은 탭마다 이 PC 의 PTY 안에서 ssh 를 하나씩 띄운다 (term::spawn_cmd). 이 PC 의 ssh 프로그램을 그대로 써서 ~/.ssh/config·agent·
//! ProxyJump 가 Full 과 같고, 2FA 서버는 탭마다 승인한다 (사용자 확정 2026-11-09). 원격 상주 프로세스·파일이 필요한 기능(서비스·플러그인
//! main·메모·이미지 붙여넣기·에이전트 훅·원격 자원 표시)과 상태 보관소는 오류로 답한다 — 프런트는 attach 의 mode 로 그 메뉴를 끈다.
//! 파일 감시는 없다 (프런트가 포커스·새로고침 때 다시 읽는다).

use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc::unbounded_channel;

use crate::req::{self, ReadOut};
use crate::term::{self, Sink, SinkState, Terms};

/// attach params.ssh — relay 가 만든 ssh 호출 골격 (relay ssh_cmd 와 같은 옵션·askpass 환경). 원격 이름은 args 에 넣지 않고 host 로 따로 받는다
struct SshSpec {
    program: String,
    args: Vec<String>,
    host: String,
    env: Vec<(String, String)>,
}

impl SshSpec {
    fn parse(v: &Value) -> Result<SshSpec, String> {
        let program = v["program"].as_str().filter(|s| !s.is_empty()).ok_or("ssh.program 필요")?.to_string();
        // '-' 로 시작하면 ssh 옵션으로 읽힌다 (relay host_ok 와 같은 규칙)
        let host = v["host"]
            .as_str()
            .filter(|h| !h.is_empty() && !h.starts_with('-') && !h.contains(['\n', '\r']))
            .ok_or("ssh.host 가 올바르지 않다")?
            .to_string();
        let args = v["args"]
            .as_array()
            .ok_or("ssh.args 필요")?
            .iter()
            .map(|a| a.as_str().map(str::to_string).ok_or_else(|| "ssh.args: 문자열 필요".to_string()))
            .collect::<Result<Vec<_>, _>>()?;
        let env = v["env"]
            .as_object()
            .map(|m| m.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect())
            .unwrap_or_default();
        Ok(SshSpec { program, args, host, env })
    }

    /// ssh 인자 — 옵션, -t(터미널)/-T, 원격 이름, 원격 명령
    fn argv(&self, tty: bool, remote: &str) -> Vec<String> {
        let mut v = self.args.clone();
        v.push(if tty { "-t" } else { "-T" }.into());
        v.push(self.host.clone());
        v.push(remote.into());
        v
    }

    /// ssh 환경 — askpass 통로(SUPERLITE_ASKPASS)의 nonce 는 ssh 마다 새로 (relay 가 같은 ssh 의 재질문을 nonce 로 가른다)
    fn env(&self) -> Vec<(String, String)> {
        self.env
            .iter()
            .map(|(k, v)| {
                if k != "SUPERLITE_ASKPASS" {
                    return (k.clone(), v.clone());
                }
                let mut j: Value = serde_json::from_str(v).unwrap_or_default();
                if j.is_object() {
                    j["nonce"] = json!(nonce());
                }
                (k.clone(), j.to_string())
            })
            .collect()
    }
}

fn nonce() -> String {
    use sha2::Digest as _;
    static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let h = sha2::Sha256::digest(format!("{}-{t}-{n}", std::process::id()));
    format!("{:x}", h)[..32].to_string()
}

/// 셸 인용 — 작은따옴표로 감싸고 안의 작은따옴표는 '\'' 로
fn q(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// 원격 스크립트 하나의 결과
struct Out {
    stdout: Vec<u8>,
    code: i32,
    stderr: String,
}

impl Out {
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }

    /// 실패면 stderr(비었으면 stdout) 를 에러로 — req::run_cmd 와 같은 규칙
    fn ok(self) -> Result<Out, String> {
        if self.code == 0 {
            return Ok(self);
        }
        let e = self.stderr.trim().to_string();
        Err(if e.is_empty() { self.text().trim().to_string() } else { e })
    }
}

/// 작업 연결 — 원격 bash 하나. 요청은 한 번에 하나씩 (락) 보내고 응답 한 줄 `<stdout b64> <code> <stderr b64>` 을 읽는다
struct Rsh {
    io: tokio::sync::Mutex<(tokio::process::ChildStdin, BufReader<tokio::process::ChildStdout>)>,
}

/// 원격 셸의 준비 표식 — 로그인 셸이 rc 에서 stdout 에 무언가를 써도 이 줄 전까지는 버린다
const READY: &str = "__superlite_minimal_ready__";

/// 모든 요청 앞에 한 번 정의하는 셸 함수 — __sl_in: 경로(실존하지 않는 꼬리 포함)를 해소해 루트 안인지 (req::safe_join 대응),
/// __sl_etag: req::etag_of 와 같은 꼴 "<mtime ms>-<size>"
const PRELUDE: &str = r#"export LC_ALL=C
__sl_in() { local r; r=$(realpath -m -- "$1") || return 1; [ "$__sl_root" = / ] && return 0; case "$r" in "$__sl_root"|"$__sl_root"/*) return 0;; esac; printf '경로 이탈: %s\n' "$2" >&2; return 1; }
__sl_etag() { local t; t=$(stat -L -c '%.3Y-%s' -- "$1") || return 1; printf '%s\n' "${t/./}"; }
"#;

impl Rsh {
    /// 작업 연결을 열고 루트를 원격에서 해소한다 — 경로는 relay 가 받은 그대로("" 와 "/~" 는 홈, "/~/x" 는 홈 아래). 인증은 askpass
    /// 통로로 창에 묻는다. ssh 가 끝나면 gone 이 깨어난다
    async fn connect(spec: &SshSpec, path: &str, gone: Arc<tokio::sync::Notify>) -> Result<(Rsh, String), String> {
        let mut c = tokio::process::Command::new(&spec.program);
        c.args(spec.argv(false, "exec bash --noprofile --norc"))
            .envs(spec.env())
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW — relay ssh_cmd 와 같은 이유
        let mut child = c.spawn().map_err(|e| format!("ssh 실행 실패: {e}"))?;
        let mut w = child.stdin.take().ok_or("ssh stdin 없음")?;
        let r = BufReader::new(child.stdout.take().ok_or("ssh stdout 없음")?);
        let mut err = child.stderr.take().ok_or("ssh stderr 없음")?;
        // ssh 의 stderr — 로그로 흘리고 마지막 줄을 접속 실패 사유로 둔다
        let last = Arc::new(Mutex::new(String::new()));
        {
            let last = last.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(&mut err).lines();
                while let Ok(Some(l)) = lines.next_line().await {
                    eprintln!("superlite-daemon --minimal: ssh: {l}");
                    if !l.trim().is_empty() {
                        *last.lock().unwrap() = l;
                    }
                }
            });
        }
        tokio::spawn(async move {
            let st = child.wait().await;
            eprintln!("superlite-daemon --minimal: 작업 연결 ssh 종료 {st:?}");
            gone.notify_one();
        });
        let boot = format!(
            "{PRELUDE}__sl_p={p}\ncase \"$__sl_p\" in \"\"|\"/~\") __sl_p=$HOME;; \"/~/\"*) __sl_p=$HOME${{__sl_p:2}};; esac\n\
             __sl_root=$(cd -- \"$__sl_p\" 2>/dev/null && pwd -P) || __sl_root=\n\
             printf '\\n%s %s\\n' {READY} \"$(printf %s \"$__sl_root\" | base64 -w0)\"\n",
            p = q(path)
        );
        w.write_all(boot.as_bytes()).await.map_err(|e| format!("원격 셸에 쓰지 못함: {e}"))?;
        let mut r = r;
        let root = loop {
            let mut line = String::new();
            match r.read_line(&mut line).await {
                Ok(0) | Err(_) => {
                    let why = last.lock().unwrap().clone();
                    return Err(if why.is_empty() { "ssh 가 원격 셸을 열기 전에 끝났다".into() } else { why });
                }
                Ok(_) => {}
            }
            if let Some(b) = line.trim_end().strip_prefix(READY) {
                use base64::Engine as _;
                let root = base64::engine::general_purpose::STANDARD.decode(b.trim()).map_err(crate::err)?;
                break String::from_utf8_lossy(&root).into_owned();
            }
        };
        if root.is_empty() {
            return Err(format!("원격 폴더를 열 수 없다: {path}"));
        }
        Ok((Rsh { io: tokio::sync::Mutex::new((w, r)) }, root))
    }

    /// 스크립트 하나 — stdin 은 /dev/null (bash 의 stdin 이 이 통로라 읽으면 다음 요청을 먹는다). stdout·stderr 는 base64 로 한 줄에
    async fn run(&self, script: &str) -> Result<Out, String> {
        let wrapped = format!(
            "{{ __sl_e=$( {{ ( {script}\n) </dev/null 2>&4 | base64 -w0; printf ' %s' \"${{PIPESTATUS[0]}}\"; }} 4>&1 >&3 | base64 -w0 ); }} 3>&1; printf ' %s\\n' \"$__sl_e\"\n"
        );
        let mut io = self.io.lock().await;
        let (w, r) = &mut *io;
        w.write_all(wrapped.as_bytes()).await.map_err(|_| "원격 셸 연결이 끊겼다".to_string())?;
        let mut line = String::new();
        match r.read_line(&mut line).await {
            Ok(0) | Err(_) => return Err("원격 셸 연결이 끊겼다".into()),
            Ok(_) => {}
        }
        drop(io);
        let mut f = line.trim_end_matches(['\n', '\r']).split(' ');
        use base64::Engine as _;
        let b64 = base64::engine::general_purpose::STANDARD;
        let stdout = b64.decode(f.next().unwrap_or("")).map_err(|_| "원격 응답을 읽지 못함".to_string())?;
        let code = f.next().and_then(|c| c.parse().ok()).ok_or("원격 응답을 읽지 못함")?;
        let stderr = b64.decode(f.next().unwrap_or("")).map(|e| String::from_utf8_lossy(&e).into_owned()).unwrap_or_default();
        Ok(Out { stdout, code, stderr })
    }
}

/// 연결 하나의 상태 — 루트는 원격에서 해소한 절대 경로
struct Conn {
    rsh: Rsh,
    root: String,
    spec: SshSpec,
    quick: req::QuickCache,
}

/// 루트 상대 경로 — 절대·'..' 는 거부 (req::safe_join 의 렉시컬 반쪽, 나머지는 원격 __sl_in)
fn rel_join(root: &str, rel: &str) -> Result<String, String> {
    if rel.starts_with('/') || rel.split('/').any(|c| c == "..") {
        return Err(format!("경로 이탈: {rel}"));
    }
    let rel = rel.trim_matches('/');
    if rel.is_empty() {
        return Ok(root.to_string());
    }
    Ok(format!("{}/{rel}", root.trim_end_matches('/')))
}

/// 루트 안 경로와 그 검사 줄
fn inside(c: &Conn, rel: &str) -> Result<(String, String), String> {
    let p = rel_join(&c.root, rel)?;
    let check = format!("__sl_in {} {} || exit 1\n", q(&p), q(rel));
    Ok((p, check))
}

/// 파일 단건 경로 — 절대 경로도 받는다 (req::file_path 대응, 절대는 '..' 만 거부하고 루트 검사 없음)
fn file_path(c: &Conn, wire: &str) -> Result<(String, String), String> {
    if wire.starts_with('/') {
        if wire.split('/').any(|s| s == "..") {
            return Err(format!("경로 이탈: {wire}"));
        }
        return Ok((wire.to_string(), String::new()));
    }
    inside(c, wire)
}

fn req_path(p: &Value) -> Result<&str, String> {
    p["path"].as_str().ok_or_else(|| "path 필요".into())
}

/// "<ms>-<size>" etag 의 앞 절반
fn etag_mtime(etag: &str) -> u64 {
    etag.split('-').next().and_then(|m| m.parse().ok()).unwrap_or(0)
}

/// find -printf '%T@' (초.소수) → ms
fn secs_ms(s: &str) -> u64 {
    let (a, b) = s.split_once('.').unwrap_or((s, ""));
    let ms: String = b.chars().chain("000".chars()).take(3).collect();
    a.parse::<u64>().unwrap_or(0) * 1000 + ms.parse::<u64>().unwrap_or(0)
}

fn b64(bytes: &[u8]) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// git 실행 — dir 은 git_dir 이 정한 것. 성공이면 stdout, 실패면 req::run_cmd 와 같은 에러
async fn git(c: &Conn, dir: &(String, String), env: &str, args: &[&str]) -> Result<String, String> {
    let argv: Vec<String> = args.iter().map(|a| q(a)).collect();
    let script = format!("{}cd -- {} || exit 1\n{env}git {}", dir.1, q(&dir.0), argv.join(" "));
    Ok(c.rsh.run(&script).await?.ok()?.text())
}

/// git 계열의 작업 디렉토리 — repo 파라미터(루트 상대, 없거나 '' 면 루트)
fn git_dir(c: &Conn, p: &Value) -> Result<(String, String), String> {
    match p["repo"].as_str() {
        None | Some("") => Ok((c.root.clone(), String::new())),
        Some(rel) => inside(c, rel),
    }
}

/// 경로 배열 파라미터 — 렉시컬 검사만 하고 git 에는 그대로 (git 이 저장소 밖을 거부한다)
fn req_paths<'a>(p: &'a Value, key: &str) -> Result<Vec<&'a str>, String> {
    let arr = p[key].as_array().ok_or_else(|| format!("{key} 필요"))?;
    arr.iter()
        .map(|v| {
            let s = v.as_str().ok_or_else(|| format!("{key}: 문자열 필요"))?;
            rel_join("/", s)?;
            Ok(s)
        })
        .collect()
}

async fn git_paths(c: &Conn, p: &Value, prefix: &[&str]) -> Result<Value, String> {
    let paths = req_paths(p, "paths")?;
    if paths.is_empty() {
        return Ok(Value::Null);
    }
    let mut args = prefix.to_vec();
    args.extend(paths);
    git(c, &git_dir(c, p)?, "", &args).await?;
    Ok(Value::Null)
}

/// 원격 목록 출력(\0 구분)
fn nul_fields(out: &[u8]) -> Vec<String> {
    out.split(|b| *b == 0).filter(|f| !f.is_empty()).map(|f| String::from_utf8_lossy(f).into_owned()).collect()
}

async fn read_file(c: &Conn, p: &Value) -> Result<ReadOut, String> {
    let (path, check) = file_path(c, req_path(p)?)?;
    let max = p["maxBytes"].as_u64().unwrap_or(req::READ_MAX_BYTES);
    let b64req = match p["encoding"].as_str() {
        Some("base64") => true,
        Some(other) => return Err(format!("지원하지 않는 encoding: {other}")),
        None => false,
    };
    let offset = p["offset"].as_u64();
    if offset.is_some() && !b64req {
        return Err("offset 은 encoding=base64 전용".into());
    }
    // stat 을 먼저 — req::read_file 의 WHY 와 같다 (etag 가 내용보다 새것이면 최신 내용을 덮는다)
    let body = match offset {
        Some(off) => format!("tail -c +{} -- \"$p\" | head -c {max}", off + 1),
        None => format!("s=$(stat -L -c %s -- \"$p\") || exit 1\n[ \"$s\" -gt {max} ] || cat -- \"$p\""),
    };
    let script = format!(
        "p={}\n{check}[ -d \"$p\" ] && {{ echo 'Is a directory (os error 21)' >&2; exit 1; }}\n\
         [ -e \"$p\" ] || {{ echo 'No such file or directory (os error 2)' >&2; exit 2; }}\n\
         __sl_etag \"$p\" || exit 1\n{body}",
        q(&path)
    );
    let out = c.rsh.run(&script).await?.ok()?;
    let nl = out.stdout.iter().position(|b| *b == b'\n').ok_or("원격 응답을 읽지 못함")?;
    let etag = String::from_utf8_lossy(&out.stdout[..nl]).into_owned();
    let bytes = out.stdout[nl + 1..].to_vec();
    if offset.is_some() {
        return Ok(req::base64_out_etag(bytes, etag));
    }
    let size: u64 = etag.rsplit('-').next().and_then(|s| s.parse().ok()).unwrap_or(0);
    if size > max {
        return Ok(ReadOut::Json(json!({"unopenable": {"kind": "large", "size": size}, "etag": etag})));
    }
    if b64req {
        return Ok(req::base64_out_etag(bytes, etag));
    }
    req::text_out(bytes, etag)
}

async fn handle(c: &Conn, method: &str, p: &Value) -> Result<Value, String> {
    match method {
        "workspace" => Ok(json!({
            "name": c.root.rsplit('/').find(|s| !s.is_empty()).unwrap_or("/"),
            "rootPath": c.root,
        })),
        "readDir" => {
            let rel = p["path"].as_str().unwrap_or("");
            let abs = rel.starts_with('/');
            let (dir, check) = if abs { file_path(c, rel)? } else { inside(c, rel)? };
            // 항목마다 이름·종류(링크는 따라간다 — readDir 의 metadata 와 같다)·크기·mtime, 그 뒤 \1 칸 다음에 자식 .git 을 가진 디렉토리
            let repos = if abs {
                ""
            } else {
                "printf '\\1\\0'\nfor x in */.git .*/.git; do d=${x%/.git}; case \"$d\" in .|..) continue;; esac; [ -e \"$x\" ] && printf '%s\\0' \"$d\"; done\nexit 0"
            };
            let script = format!(
                "{check}cd -- {} || exit 1\nfind -L . -mindepth 1 -maxdepth 1 -printf '%f\\0%y\\0%s\\0%T@\\0'\n{repos}",
                q(&dir)
            );
            let out = c.rsh.run(&script).await?.ok()?;
            let fields = nul_fields(&out.stdout);
            let split = fields.iter().position(|f| f == "\u{1}").unwrap_or(fields.len());
            let repo_set: std::collections::HashSet<&str> = fields[(split + 1).min(fields.len())..].iter().map(String::as_str).collect();
            let rel = rel.trim_end_matches(['/', '\\']);
            let mut items = Vec::new();
            for e in fields[..split].chunks(4) {
                let [name, kind, size, mtime] = e else { continue };
                if req::FILES_EXCLUDED.contains(&name.as_str()) {
                    continue;
                }
                let path = if rel.is_empty() && !abs { name.clone() } else { format!("{rel}/{name}") };
                let is_dir = kind == "d";
                let mut item = json!({"name": name, "path": path, "kind": if is_dir { "directory" } else { "file" }, "mtime": secs_ms(mtime)});
                if !is_dir {
                    item["size"] = json!(size.parse::<u64>().unwrap_or(0));
                }
                if is_dir && repo_set.contains(name.as_str()) {
                    item["repo"] = json!(true);
                }
                items.push(item);
            }
            Ok(Value::Array(items))
        }
        "stat" => {
            let (path, check) = file_path(c, req_path(p)?)?;
            let hash = if p["hash"].as_bool() == Some(true) { "[ -f \"$p\" ] && sha256sum < \"$p\" | cut -d' ' -f1" } else { "" };
            let script = format!(
                "p={}\n{check}[ -e \"$p\" ] || {{ echo 'No such file or directory (os error 2)' >&2; exit 2; }}\n\
                 if [ -d \"$p\" ]; then echo D; elif [ -f \"$p\" ]; then echo F; else echo O; fi\n__sl_etag \"$p\" || exit 1\n{hash}",
                q(&path)
            );
            let out = c.rsh.run(&script).await?.ok()?.text();
            let mut lines = out.lines();
            let (kind, etag) = (lines.next().unwrap_or(""), lines.next().unwrap_or("").to_string());
            if p["dir"].as_bool() == Some(true) && kind == "D" {
                return Ok(json!({"etag": etag, "size": 0, "kind": "directory"}));
            }
            if kind != "F" {
                return Err("정규 파일이 아니다".into());
            }
            let size: u64 = etag.rsplit('-').next().and_then(|s| s.parse().ok()).unwrap_or(0);
            let mut out_v = json!({"etag": etag, "size": size, "kind": "file"});
            if let Some(h) = lines.next().filter(|_| !hash.is_empty()) {
                out_v["mtime"] = json!(etag_mtime(&etag));
                out_v["hash"] = json!(h);
            }
            Ok(out_v)
        }
        "writeFile" => {
            let content = p["content"].as_str().ok_or("content 필요")?;
            let bytes: Vec<u8> = match p["encoding"].as_str() {
                Some("base64") => {
                    use base64::Engine as _;
                    base64::engine::general_purpose::STANDARD.decode(content).map_err(crate::err)?
                }
                Some(other) => return Err(format!("지원하지 않는 encoding: {other}")),
                None => content.as_bytes().to_vec(),
            };
            let (path, check) = file_path(c, req_path(p)?)?;
            let head = format!("p={}\n{check}d={}\n", q(&path), q(&b64(&bytes)));
            let script = if p["append"].as_bool() == Some(true) {
                format!("{head}printf %s \"$d\" | base64 -d >> \"$p\" || exit 1\n__sl_etag \"$p\"")
            } else {
                // 낙관적 충돌 검사 — etag 가 달라도 디스크가 이미 쓰려는 내용이면 충돌이 아니다 (req writeFile 과 같다)
                let conflict = match p["etag"].as_str() {
                    Some(e) => format!(
                        "if [ -e \"$p\" ]; then t=$(__sl_etag \"$p\") || exit 1; if [ \"$t\" != {} ] && ! printf %s \"$d\" | base64 -d | cmp -s - \"$p\"; then echo CONFLICT; exit 0; fi; fi\n",
                        q(e)
                    ),
                    None => String::new(),
                };
                format!("{head}{conflict}printf %s \"$d\" | base64 -d > \"$p\" || exit 1\n__sl_etag \"$p\"")
            };
            let out = c.rsh.run(&script).await?.ok()?.text();
            let out = out.trim();
            if out == "CONFLICT" {
                return Ok(json!({"conflict": true}));
            }
            Ok(json!({"etag": out}))
        }
        "createFile" => {
            let (path, check) = inside(c, req_path(p)?)?;
            // 배타적 생성 — set -C(noclobber) 의 > 는 이미 있으면 실패한다 (req 와 같은 이유: 새 파일이 기존 파일을 비우지 않게)
            let script = format!("p={}\n{check}mkdir -p -- \"$(dirname -- \"$p\")\" || exit 1\n( set -C; : > \"$p\" )", q(&path));
            c.rsh.run(&script).await?.ok()?;
            Ok(Value::Null)
        }
        "createDir" => {
            let (path, check) = inside(c, req_path(p)?)?;
            let script = format!("p={}\n{check}mkdir -p -- \"$(dirname -- \"$p\")\" || exit 1\nmkdir -- \"$p\"", q(&path));
            c.rsh.run(&script).await?.ok()?;
            Ok(Value::Null)
        }
        "rename" => {
            let from_rel = p["from"].as_str().ok_or("from 필요")?;
            let to_rel = p["to"].as_str().ok_or("to 필요")?;
            if from_rel.is_empty() || to_rel.is_empty() {
                return Err("빈 경로 — 루트는 rename 대상이 아니다".into());
            }
            if p["overwrite"].as_bool() == Some(true) {
                // 임시 파일(from)로 대상을 교체 (와이어 v38) — 규칙은 req rename overwrite 와 같다. 교체하지 않고 끝나면 from 을 지운다
                let (from, c1) = file_path(c, from_rel)?;
                let (to, c2) = file_path(c, to_rel)?;
                let tq = q(to_rel);
                let etag_check = match p["etag"].as_str() {
                    Some(e) => (format!("[ \"$(__sl_etag \"$t\")\" = {} ] || {{ rm -f -- \"$f\"; echo CONFLICT; exit 0; }}\n", q(e)), "rm -f -- \"$f\"; echo CONFLICT; exit 0\n".to_string()),
                    None => (String::new(), String::new()),
                };
                let script = format!(
                    "f={}\nt={}\n{c1}{c2}\
                     if [ -L \"$t\" ]; then rm -f -- \"$f\"; printf '심볼릭 링크는 교체하지 않는다: %s\\n' {tq} >&2; exit 1; fi\n\
                     if [ -e \"$t\" ]; then\n\
                     [ -f \"$t\" ] || {{ rm -f -- \"$f\"; printf '정규 파일이 아니다: %s\\n' {tq} >&2; exit 1; }}\n\
                     [ -w \"$t\" ] || {{ rm -f -- \"$f\"; printf '읽기 전용 파일은 교체하지 않는다: %s\\n' {tq} >&2; exit 1; }}\n\
                     {}chmod --reference=\"$t\" -- \"$f\" || {{ rm -f -- \"$f\"; exit 1; }}\n\
                     else\n{}:\nfi\n\
                     mv -fT -- \"$f\" \"$t\" || {{ rm -f -- \"$f\"; exit 1; }}\n__sl_etag \"$t\"",
                    q(&from),
                    q(&to),
                    etag_check.0,
                    etag_check.1
                );
                let out = c.rsh.run(&script).await?.ok()?.text();
                let out = out.trim();
                if out == "CONFLICT" {
                    return Ok(json!({"conflict": true}));
                }
                return Ok(json!({"etag": out, "mtime": etag_mtime(out)}));
            }
            let (from, c1) = inside(c, from_rel)?;
            let (to, c2) = inside(c, to_rel)?;
            // 대상 존재는 명시적 에러 (깨진 심링크도 존재 — req 와 같다). -T: 대상이 폴더여도 그 안으로 옮기지 않는다
            let script = format!(
                "f={}\nt={}\n{c1}{c2}if [ -e \"$t\" ] || [ -L \"$t\" ]; then printf '이미 존재: %s\\n' {} >&2; exit 1; fi\nmv -T -- \"$f\" \"$t\"",
                q(&from),
                q(&to),
                q(to_rel)
            );
            c.rsh.run(&script).await?.ok()?;
            Ok(Value::Null)
        }
        "copy" => {
            let from_rel = p["from"].as_str().ok_or("from 필요")?;
            let to_rel = p["to"].as_str().ok_or("to 필요")?;
            if from_rel.is_empty() || to_rel.is_empty() {
                return Err("빈 경로 — 루트는 copy 대상이 아니다".into());
            }
            let (from, c1) = inside(c, from_rel)?;
            let (to, c2) = inside(c, to_rel)?;
            if to == from || to.starts_with(&format!("{from}/")) {
                return Err(format!("자기 자신 안으로는 복사할 수 없다: {to_rel}"));
            }
            // 심링크는 링크 자체를 다시 만든다(-P), 권한은 유지 — req copy_recursive 와 같다
            let script = format!(
                "f={}\nt={}\n{c1}{c2}if [ -e \"$t\" ] || [ -L \"$t\" ]; then printf '이미 존재: %s\\n' {} >&2; exit 1; fi\ncp -RPT --preserve=mode -- \"$f\" \"$t\"",
                q(&from),
                q(&to),
                q(to_rel)
            );
            c.rsh.run(&script).await?.ok()?;
            Ok(Value::Null)
        }
        "delete" => {
            let rel = req_path(p)?;
            if rel.is_empty() {
                return Err("빈 경로 — 루트는 지울 수 없다".into());
            }
            let (path, check) = inside(c, rel)?;
            let script = format!(
                "p={}\n{check}[ -e \"$p\" ] || [ -L \"$p\" ] || {{ echo 'No such file or directory (os error 2)' >&2; exit 2; }}\nrm -rf -- \"$p\"",
                q(&path)
            );
            c.rsh.run(&script).await?.ok()?;
            Ok(Value::Null)
        }
        "browseDir" => {
            let wire = req_path(p)?;
            if !wire.starts_with('/') || wire.split('/').any(|s| s == "..") {
                return Err(format!("절대 경로 필요: {wire}"));
            }
            let script = format!("cd -- {} || exit 1\nfind -L . -mindepth 1 -maxdepth 1 -type d -printf '%f\\0'", q(wire));
            let out = c.rsh.run(&script).await?.ok()?;
            let mut names = nul_fields(&out.stdout);
            names.sort();
            Ok(json!(names))
        }
        "search" => search(c, p).await,
        "gitRepos" => {
            // 루트 포함 깊이 2 까지 .git 을 가진 디렉토리 (req scan_repos 와 같은 규칙 — 점 폴더·node_modules·bower_components 는 내려가지 않고
            // 심링크 디렉토리는 따라가지 않는다)
            let script = format!(
                "cd -- {} || exit 1\n[ -e .git ] && printf '\\0\\0'\n\
                 find . -mindepth 1 -maxdepth 2 \\( -name '.*' -o -name node_modules -o -name bower_components \\) -prune -o -type d -print0 | \
                 while IFS= read -r -d '' d; do [ -e \"$d/.git\" ] && printf '%s\\0' \"${{d#./}}\"; done\nexit 0",
                q(&c.root)
            );
            let out = c.rsh.run(&script).await?.ok()?;
            // 루트 저장소는 맨 앞의 빈 칸 둘(\0\0)로 알린다
            let root_repo = out.stdout.starts_with(&[0, 0]);
            let mut repos = nul_fields(&out.stdout);
            if root_repo {
                repos.push(String::new());
            }
            repos.sort();
            repos.truncate(20);
            Ok(json!(repos))
        }
        "gitStatus" => {
            let dir = git_dir(c, p)?;
            // 읽기 전용 git 은 .git/index 를 고치지 않게 (설계 메모 remote-lite-mode 실측)
            Ok(match git(c, &dir, "GIT_OPTIONAL_LOCKS=0 ", &req::STATUS_ARGS).await {
                Ok(out) => req::parse_git_status(&out),
                Err(_) => json!({"branch": "", "head": "", "dirty": false, "changes": []}),
            })
        }
        "gitOriginalContent" => {
            let dir = git_dir(c, p)?;
            let path = req_path(p)?;
            rel_join("/", path)?;
            let rev = match p["rev"].as_str() {
                None | Some("") => "HEAD",
                Some(r) if r.chars().all(|ch| ch.is_ascii_hexdigit() || ch == '^') => r,
                Some(_) => return Err("rev 는 커밋 해시(+^)만".into()),
            };
            match git(c, &dir, "GIT_OPTIONAL_LOCKS=0 ", &["show", &format!("{rev}:{path}")]).await {
                Ok(s) => Ok(json!(s)),
                Err(_) => Ok(json!("")),
            }
        }
        "gitCommitFiles" => {
            let hash = p["hash"].as_str().ok_or("hash 필요")?;
            if hash.is_empty() || !hash.chars().all(|ch| ch.is_ascii_hexdigit()) {
                return Err("hash 는 커밋 해시만".into());
            }
            let out = git(c, &git_dir(c, p)?, "GIT_OPTIONAL_LOCKS=0 ", &req::commit_files_args(hash)).await?;
            Ok(req::parse_commit_files(&out))
        }
        "gitCommit" => {
            git(c, &git_dir(c, p)?, "", &["commit", "-m", p["message"].as_str().unwrap_or("")]).await?;
            Ok(Value::Null)
        }
        "gitStage" => git_paths(c, p, &["add", "-A", "--"]).await,
        "gitUnstage" => match git_paths(c, p, &["reset", "-q", "HEAD", "--"]).await {
            Ok(v) => Ok(v),
            Err(_) => git_paths(c, p, &["rm", "--cached", "-r", "-q", "--"]).await,
        },
        "gitDiscard" => {
            let dir = git_dir(c, p)?;
            let tr = req_paths(p, "paths")?;
            let ut = req_paths(p, "untracked")?;
            if !tr.is_empty() {
                let mut args = vec!["checkout", "-q", "--"];
                args.extend(tr);
                git(c, &dir, "", &args).await?;
            }
            if !ut.is_empty() {
                let mut args = vec!["clean", "-f", "-q", "--"];
                args.extend(ut);
                git(c, &dir, "", &args).await?;
            }
            Ok(Value::Null)
        }
        "gitLog" => {
            let n = p["limit"].as_u64().unwrap_or(50).to_string();
            let out = git(c, &git_dir(c, p)?, "GIT_OPTIONAL_LOCKS=0 ", &req::log_args(&n)).await;
            Ok(req::parse_git_log(&out.unwrap_or_default()))
        }
        "gitBranches" => {
            let out = git(c, &git_dir(c, p)?, "GIT_OPTIONAL_LOCKS=0 ", &["for-each-ref", "refs/heads", "--format=%(refname:short)"]).await?;
            Ok(json!(out.lines().collect::<Vec<_>>()))
        }
        "gitCheckout" => {
            let name = p["branch"].as_str().ok_or("branch 필요")?;
            git(c, &git_dir(c, p)?, "", &["checkout", "-q", name]).await?;
            Ok(Value::Null)
        }
        // 인증은 그 원격 머신의 helper·agent 몫이다 — 앱 대화상자로 이어 줄 helper 를 원격에 둘 수 없다 (올리는 것 없음)
        "gitFetch" | "gitPull" | "gitPush" => {
            let args: &[&str] = match method {
                "gitFetch" => &["fetch"],
                "gitPull" => &["pull"],
                _ => &["-c", "push.autoSetupRemote=true", "push"],
            };
            git(c, &git_dir(c, p)?, "GIT_TERMINAL_PROMPT=0 ", args).await?;
            Ok(Value::Null)
        }
        // 한 번 실행하고 끝나는 명령 (proc 모듈 대응) — 원격 로그인 셸 -lc, 출력은 proc::OUT_MAX 와 같은 1MiB 에서 자른다
        "procRun" => {
            let command = p["command"].as_str().filter(|s| !s.is_empty()).ok_or("command 없음")?;
            let cwd = match p["cwd"].as_str().filter(|s| !s.is_empty()) {
                Some(d) if d.starts_with('/') => d.to_string(),
                Some(d) => format!("{}/{d}", c.root.trim_end_matches('/')),
                None => c.root.clone(),
            };
            let script = format!("cd -- {} 2>/dev/null || {{ echo 0; exit 0; }}\necho 1\n\"${{SHELL:-sh}}\" -lc {}", q(&cwd), q(command));
            let out = c.rsh.run(&script).await?;
            let Some(rest) = out.stdout.strip_prefix(b"1\n") else {
                return Err(format!("cwd 없음: {cwd}"));
            };
            const OUT_MAX: usize = 1 << 20;
            let cut = |b: &[u8]| -> (String, bool) { (String::from_utf8_lossy(&b[..b.len().min(OUT_MAX)]).into_owned(), b.len() > OUT_MAX) };
            let (stdout, t1) = cut(rest);
            let (stderr, t2) = cut(out.stderr.as_bytes());
            Ok(json!({"code": out.code, "stdout": stdout, "stderr": stderr, "truncated": t1 || t2}))
        }
        // 터미널은 보존하지 않는다 — 목록은 늘 비어 있다
        "listTerminals" => Ok(json!([])),
        "watchPaths" => Ok(json!({"ok": true})),
        m if m.starts_with("store") => Err("Minimal 세션에는 상태 보관소가 없다".into()),
        _ => Err(format!("Minimal 세션에서는 쓸 수 없다: {method}")),
    }
}

async fn search(c: &Conn, p: &Value) -> Result<Value, String> {
    let query = p["query"].as_str().unwrap_or("");
    if query.is_empty() {
        return Ok(json!([]));
    }
    let cs = p["opts"]["caseSensitive"].as_bool().unwrap_or(false);
    let rg: Vec<String> = req::search_args(query, cs).iter().map(|a| q(a)).collect();
    // rg 가 없으면 grep — gitignore 는 보지 않고 제외 목록만 (Full 의 rg 와 다를 수 있다). 결과 줄 상한을 둔다
    let grep = format!(
        "grep -rnIZF{} --exclude-dir=.git --exclude-dir=.svn --exclude-dir=.hg --exclude-dir=node_modules --exclude-dir=bower_components \
         --exclude=.DS_Store --exclude=Thumbs.db --exclude='*.code-search' -e {} . | head -n 20000",
        if cs { "" } else { "i" },
        q(query)
    );
    let script = format!(
        "cd -- {} || exit 1\nif command -v rg >/dev/null 2>&1; then echo R; rg {}; r=$?; [ $r -le 1 ] && exit 0; exit $r; else echo G; {grep}; exit 0; fi",
        q(&c.root),
        rg.join(" ")
    );
    let out = c.rsh.run(&script).await?.ok()?.text();
    let (kind, body) = out.split_once('\n').unwrap_or((&out, ""));
    if kind == "R" {
        return Ok(req::parse_rg(body));
    }
    Ok(parse_grep(body, query, cs))
}

/// grep -rnZ 출력(`./경로\0줄번호:내용`) → parse_rg 와 같은 꼴. 범위는 질의의 모든 출현 (UTF-16 열)
fn parse_grep(out: &str, query: &str, cs: bool) -> Value {
    let needle: String = if cs { query.to_string() } else { query.to_lowercase() };
    let mut files: Vec<(String, Vec<Value>)> = Vec::new();
    for line in out.lines() {
        let Some((path, rest)) = line.split_once('\0') else { continue };
        let Some((n, text)) = rest.split_once(':') else { continue };
        let path = path.strip_prefix("./").unwrap_or(path).to_string();
        let hay: String = if cs { text.to_string() } else { text.to_lowercase() };
        let mut ranges = Vec::new();
        // 소문자 변환이 길이를 바꾸는 문자가 있으면 범위가 어긋날 수 있다 — 그런 줄은 범위 없이 둔다
        if hay.len() == text.len() {
            let mut from = 0;
            while let Some(i) = hay[from..].find(&needle) {
                let s = from + i;
                let e = s + needle.len();
                let col = |b: usize| text.get(..b).map_or(0, |t| t.encode_utf16().count());
                ranges.push(json!([col(s), col(e)]));
                from = e.max(s + 1);
                if needle.is_empty() || from >= hay.len() {
                    break;
                }
            }
        }
        let m = json!({"line": n.parse::<u64>().unwrap_or(1).saturating_sub(1), "lineText": text, "ranges": ranges});
        match files.last_mut() {
            Some((last, ms)) if *last == path => ms.push(m),
            _ => files.push((path, vec![m])),
        }
    }
    Value::Array(files.into_iter().map(|(path, ms)| json!({"path": path, "matches": ms})).collect())
}

/// 빠른 열기 파일 목록 — rg 가 있으면 rg --files(Full 의 ignore 걷기와 같은 규칙), 없으면 루트가 git 저장소면 git ls-files, 아니면 find
async fn list_files(c: &Conn) -> Result<Vec<String>, String> {
    let rg: Vec<String> = req::rg_exclude_args().iter().map(|a| q(a)).collect();
    let max = req::WALK_MAX;
    let script = format!(
        "cd -- {} || exit 1\n\
         if command -v rg >/dev/null 2>&1; then rg --files --null {} | head -z -n {max}\n\
         elif [ \"$(git rev-parse --show-toplevel 2>/dev/null)\" = \"$PWD\" ]; then git ls-files -co --exclude-standard -z | head -z -n {max}\n\
         else find . \\( -name .git -o -name .svn -o -name .hg -o -name node_modules -o -name bower_components \\) -prune -o -type f \
         ! -name .DS_Store ! -name Thumbs.db ! -name '*.code-search' -printf '%P\\0' | head -z -n {max}; fi\nexit 0",
        q(&c.root),
        rg.join(" ")
    );
    let out = c.rsh.run(&script).await?.ok()?;
    let mut files = nul_fields(&out.stdout);
    files.iter_mut().for_each(|f| {
        if let Some(s) = f.strip_prefix("./") {
            *f = s.to_string();
        }
    });
    files.sort();
    Ok(files)
}

async fn quick_open(c: &Conn, p: &Value) -> Result<Value, String> {
    let pattern: Vec<char> = p["pattern"].as_str().unwrap_or("").chars().flat_map(char::to_lowercase).collect();
    let fresh = p["fresh"].as_bool().unwrap_or(false);
    let files = {
        let mut slot = c.quick.lock().await;
        if fresh || slot.is_none() {
            *slot = Some(Arc::new(list_files(c).await?));
        }
        Arc::clone(slot.as_ref().unwrap())
    };
    Ok(req::quick_filter(&files, &pattern))
}

/// 터미널 — 이 PC 의 PTY 에서 ssh -t. 원격에서는 sh 로 폴더에 들어간 뒤 로그인 셸 (로그인 셸 문법이 sh 계열이 아니어도 sh -c 한 줄이면 된다).
/// 폴더가 없으면 홈에서 시작한다
fn create_terminal(c: &Conn, p: &Value, terms: &Terms, sink: &Sink) {
    let id = p["term"].as_u64().unwrap_or(0);
    let fail = |msg: String| {
        term::sink_send(sink, json!({"event": "termData", "term": id, "data": format!("{msg}\r\n")}).to_string(), true);
        // code 없는 termExit = 비정상 — 탭을 남겨 사유를 보인다
        term::sink_send(sink, json!({"event": "termExit", "term": id}).to_string(), false);
    };
    if terms.lock().unwrap().contains_key(&id) {
        return fail("[superlite: 터미널 id 충돌 — 이 세션에 같은 번호의 터미널이 이미 있다]".into());
    }
    let dir = match p["cwd"].as_str().filter(|d| !d.is_empty()) {
        Some(d) if d.starts_with('/') => d.to_string(),
        Some(d) => format!("{}/{d}", c.root.trim_end_matches('/')),
        None => c.root.clone(),
    };
    let remote = format!("exec sh -c 'cd -- \"$1\" 2>/dev/null; exec \"${{SHELL:-sh}}\" -l' sh {}", q(&dir));
    let mut cmd = portable_pty::CommandBuilder::new(&c.spec.program);
    cmd.args(c.spec.argv(true, &remote));
    for (k, v) in c.spec.env() {
        cmd.env(k, v);
    }
    // 원격 셸이 받는 TERM — 프런트 xterm.js 와 같은 값 (ssh 가 이 값을 원격에 넘긴다)
    cmd.env("TERM", "xterm-256color");
    for k in crate::HARNESS_MARKERS {
        cmd.env_remove(k);
    }
    let cols = p["cols"].as_u64().unwrap_or(80) as u16;
    let rows = p["rows"].as_u64().unwrap_or(24) as u16;
    if let Err(e) = term::spawn_cmd(id, cols, rows, cmd, terms.clone(), sink.clone()) {
        fail(format!("pty 생성 실패: {e}"));
    }
}

/// `--minimal` 본체 — stdin 이 relay 의 요청, stdout 이 응답·이벤트 (데몬 IPC 와 같은 프레이밍)
pub(crate) async fn main_mode() {
    crate::tmux::force_plain();
    let (tx, rx) = unbounded_channel::<String>();
    let (btx, brx) = unbounded_channel::<Vec<u8>>();
    let writer = tokio::spawn(crate::conn_writer(tokio::io::stdout(), rx, brx, crate::WRITE_QUEUE_MAX));
    let terms = Terms::default();
    let sink: Sink = Arc::new(Mutex::new(SinkState::Attached(tx.clone())));
    let gone = Arc::new(tokio::sync::Notify::new());
    let mut conn: Option<Arc<Conn>> = None;
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    loop {
        let line = tokio::select! {
            l = lines.next_line() => match l {
                Ok(Some(l)) => l,
                _ => break,
            },
            // 작업 연결이 끝났다 — 세션을 끝내 relay·프런트가 지금의 재접속 경로를 타게 한다
            _ = gone.notified() => break,
            _ = tx.closed() => break,
        };
        let Ok(req) = serde_json::from_str::<Value>(&line) else { continue };
        let method = req["method"].as_str().unwrap_or("").to_string();
        let (id, params) = (req["id"].clone(), req["params"].clone());
        let reply = |tx: &tokio::sync::mpsc::UnboundedSender<String>, out: Result<Value, String>| {
            if id.is_null() {
                return;
            }
            let msg = match out {
                Ok(v) => json!({"id": id, "result": v}),
                Err(e) => json!({"id": id, "error": e}),
            };
            let _ = tx.send(msg.to_string());
        };
        match method.as_str() {
            "ping" | "requestReply" | "tmuxConf" => {}
            "attach" => {
                if conn.is_some() {
                    reply(&tx, Err("이미 attach 된 연결".into()));
                    continue;
                }
                let spec = match SshSpec::parse(&params["ssh"]) {
                    Ok(s) => s,
                    Err(e) => {
                        reply(&tx, Err(format!("attach 실패: {e}")));
                        break;
                    }
                };
                // 접속·인증은 사용자 입력을 기다릴 수 있다 — 그동안 들어오는 요청은 attach 뒤에 처리되도록 이 자리에서 기다린다
                match Rsh::connect(&spec, params["root"].as_str().unwrap_or(""), gone.clone()).await {
                    Ok((rsh, root)) => {
                        let _ = tx.send(
                            json!({"id": id, "result": {"rootPath": root, "resumed": false, "terminal": {"mode": "plain"}, "terms": [], "mode": "minimal"}})
                                .to_string(),
                        );
                        conn = Some(Arc::new(Conn { rsh, root, spec, quick: req::QuickCache::default() }));
                    }
                    Err(e) => {
                        reply(&tx, Err(format!("attach 실패: {e}")));
                        break;
                    }
                }
            }
            "createTerminal" | "termWrite" | "termResize" | "termAck" | "disposeTerminal" => {
                let Some(c) = &conn else { continue };
                if method == "createTerminal" {
                    create_terminal(c, &params, &terms, &sink);
                } else {
                    term::handle_term(&method, &params, &terms, &sink, std::path::Path::new("/"), None);
                }
            }
            "winBind" | "winFocus" | "winAfk" | "winPin" | "winIfaces" => reply(&tx, Ok(json!({"ok": true}))),
            "readFile" => {
                let Some(c) = conn.clone() else {
                    reply(&tx, Err("attach 전 요청".into()));
                    continue;
                };
                let (tx, btx) = (tx.clone(), btx.clone());
                tokio::spawn(async move {
                    match read_file(&c, &params).await {
                        Ok(ReadOut::Json(v)) => {
                            let _ = tx.send(json!({"id": id, "result": v}).to_string());
                        }
                        Ok(ReadOut::Payload { mut meta, body, enc, typ }) => {
                            meta["payload"] = json!({"enc": enc, "type": typ});
                            let _ = btx.send(crate::payload_frame(&json!({"id": id, "result": meta}), &body));
                        }
                        Err(e) => {
                            let _ = tx.send(json!({"id": id, "error": e}).to_string());
                        }
                    }
                });
            }
            _ => {
                let Some(c) = conn.clone() else {
                    reply(&tx, Err("attach 전 요청".into()));
                    continue;
                };
                let tx = tx.clone();
                tokio::spawn(async move {
                    let out = if method == "quickOpen" { quick_open(&c, &params).await } else { handle(&c, &method, &params).await };
                    if id.is_null() {
                        return;
                    }
                    let msg = match out {
                        Ok(v) => json!({"id": id, "result": v}),
                        Err(e) => json!({"id": id, "error": e}),
                    };
                    let _ = tx.send(msg.to_string());
                });
            }
        }
    }
    // 끝 — 터미널 ssh 를 내리고(PTY 를 닫으면 ssh 도 끝난다) 남은 응답을 다 쓴 뒤 나간다
    for (_, t) in terms.lock().unwrap().drain() {
        term::kill_term(t);
    }
    drop(sink);
    drop(tx);
    drop(btx);
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), writer).await;
    std::process::exit(0);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rel_join_rules() {
        assert_eq!(rel_join("/r", "").unwrap(), "/r");
        assert_eq!(rel_join("/r", "a/b").unwrap(), "/r/a/b");
        assert_eq!(rel_join("/", "a").unwrap(), "/a");
        assert!(rel_join("/r", "/etc").is_err());
        assert!(rel_join("/r", "a/../..").is_err());
    }

    #[test]
    fn quoting() {
        assert_eq!(q("a b"), "'a b'");
        assert_eq!(q("it's"), "'it'\\''s'");
    }

    #[test]
    fn secs_to_ms() {
        assert_eq!(secs_ms("1794226125.0983419660"), 1794226125098);
        assert_eq!(secs_ms("12"), 12000);
        assert_eq!(secs_ms("12.5"), 12500);
    }

    #[test]
    fn grep_parse() {
        let v = parse_grep("./a.txt\x003:Hello hello\n./a.txt\x005:x\n./b/c\x001:HELLO", "hello", false);
        assert_eq!(v[0]["path"], "a.txt");
        assert_eq!(v[0]["matches"][0]["line"], 2);
        assert_eq!(v[0]["matches"][0]["ranges"], json!([[0, 5], [6, 11]]));
        assert_eq!(v[0]["matches"][1]["ranges"], json!([]));
        assert_eq!(v[1]["path"], "b/c");
    }

    #[test]
    fn spec_env_fresh_nonce() {
        let s = SshSpec::parse(&json!({"program": "ssh", "host": "h", "args": ["-o", "X=1"], "env": {"SUPERLITE_ASKPASS": "{\"nonce\":\"a\"}", "K": "v"}}))
            .unwrap();
        assert_eq!(s.argv(true, "cmd"), ["-o", "X=1", "-t", "h", "cmd"]);
        let e1 = s.env();
        let e2 = s.env();
        let n = |e: &Vec<(String, String)>| e.iter().find(|(k, _)| k == "SUPERLITE_ASKPASS").map(|(_, v)| v.clone()).unwrap();
        assert_ne!(n(&e1), n(&e2), "ssh 마다 새 nonce");
        assert!(SshSpec::parse(&json!({"program": "ssh", "host": "-oProxyCommand=x", "args": []})).is_err());
    }
}
