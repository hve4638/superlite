//! 원격 포트 포워드 레지스트리 (ticket remote-port-forward) — URL 탭의 "데몬 위치 기준 접속" 토글.
//!
//! relay 가 `ssh -N -L 127.0.0.1:<빈 포트>:<host>:<port> <ssh host>` 를 띄워 사용자 PC 의 loopback 포트를
//! 원격 sshd 가 닿는 대상에 잇는다 (ssh::forward_cmd). 데몬 와이어에는 아무것도 더하지 않는다 — 포워드는
//! relay 안에서 끝나고 데몬은 모른다. 키는 (세션, host, port), 값은 ssh child + 참조 수 — 같은 세션의 두
//! 탭이 같은 대상을 켜면 하나를 공유한다.
//!
//! 수명: 탭이 쥔다. 탭 닫힘·토글 끔은 프론트가 close 를 부르고, 못 부르고 죽어도 그 세션의 마지막 /ws 연결이
//! 끝나면(Conn 가드 drop) 세션의 포워드를 전부 거둔다. child 는 kill_on_drop 이라 relay 종료에도 묶인다.
//! 같은 세션 id 로 /ws 가 둘 이상 열릴 수 있어(서브 창의 미러 세션) 연결 수를 세어 0 이 될 때만 거둔다.
//!
//! ssh 는 탭보다 먼저 죽을 수 있다 (연결 reset·sshd 재시작·유휴 만료, ticket url-tab-forward-unreliable). 죽음을
//! 알리는 통로는 따로 없고 open 이 확인한다 — 같은 키의 child 가 끝났으면 새로 띄워 그 항목의 포트를 바꾼다. 참조 수는
//! 그대로 이어 가므로 죽은 포트를 쥔 다른 탭의 close 도 맞는다. 프론트는 새로고침 때 open 을 다시 불러 새 포트를 받는다.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::AsyncBufReadExt;
use tokio::process::Child;

use crate::ssh;

/// 준비 대기 상한 — 포워드는 ControlMaster 없는 자기 연결이라 열 때마다 핸드셰이크·키 인증(수백 ms~1초 안팎)
const READY_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Hash, Eq, PartialEq, Clone)]
struct Key {
    session: String,
    host: String,
    port: u16,
}

struct Entry {
    local_port: u16,
    refs: usize,
    /// kill_on_drop — 항목 제거가 곧 프로세스 종료. open 이 try_wait 로 생존을 본다
    child: Child,
}

#[derive(Default)]
pub struct Forwards {
    map: Mutex<HashMap<Key, Entry>>,
    /// 세션 id → 열린 /ws 연결 수
    conns: Mutex<HashMap<String, usize>>,
}

impl Forwards {
    /// 포워드 열기 — 같은 키가 있고 그 ssh 가 살아 있으면 참조 수만 올리고 그 로컬 포트를, 없거나 ssh 가 끝났으면
    /// 빈 포트를 얻어 ssh 를 띄우고 로컬 포트에 접속이 될 때까지(= 인증 끝나고 리스너가 섰다) 기다린 뒤 등록한다.
    /// 끝난 항목은 이때 child·포트만 갈아 끼운다 — 띄우기가 실패하면 끝난 항목이 그대로 남아 참조 수가 맞고 다음
    /// open 이 다시 시도한다. 준비 전에 child 가 죽으면 stderr 마지막 줄이 사유. 대상 자체의 접속 실패는 여기서 안
    /// 보인다 — 연결마다 ssh 가 판정하고 브라우저가 오류를 본다. 반환은 로컬 포트
    pub async fn open(&self, session: &str, ssh_host: &str, host: &str, port: u16) -> Result<u16, String> {
        let key = Key { session: session.to_string(), host: host.to_string(), port };
        if let Some(e) = self.map.lock().unwrap().get_mut(&key) {
            match e.child.try_wait() {
                Ok(None) => {
                    e.refs += 1;
                    return Ok(e.local_port);
                }
                Ok(Some(st)) => eprintln!("backend: forward {ssh_host} {host}:{port}: ssh 가 끝나 있다 ({st}) — 다시 연다"),
                Err(err) => eprintln!("backend: forward {ssh_host} {host}:{port}: ssh 상태 확인 실패 ({err}) — 다시 연다"),
            }
        }
        let local_port = free_port().await?;
        let opts = ssh::ssh_opts(ssh_host);
        let mut child = ssh::forward_cmd(ssh_host, &opts, local_port, host, port)?;
        // stderr 는 백엔드 로그로 흘리며 마지막 줄을 남긴다 — 접속·인증 실패 사유. 파이프를 안 읽으면
        // 오래 산 포워드의 경고가 쌓여 ssh 가 막힌다
        let last = Arc::new(Mutex::new(String::new()));
        if let Some(stderr) = child.stderr.take() {
            let last = last.clone();
            let tag = format!("{ssh_host} {host}:{port}");
            tokio::spawn(async move {
                let mut lines = tokio::io::BufReader::new(stderr).lines();
                while let Ok(Some(l)) = lines.next_line().await {
                    eprintln!("backend: forward {tag}: {l}");
                    if !l.trim().is_empty() {
                        *last.lock().unwrap() = l;
                    }
                }
            });
        }
        let deadline = tokio::time::Instant::now() + READY_TIMEOUT;
        loop {
            if let Ok(Some(status)) = child.try_wait() {
                tokio::time::sleep(Duration::from_millis(100)).await; // stderr 꼬리
                let l = last.lock().unwrap().clone();
                return Err(if l.is_empty() { format!("ssh 종료 (exit {:?})", status.code()) } else { l });
            }
            if tokio::net::TcpStream::connect(("127.0.0.1", local_port)).await.is_ok() {
                break;
            }
            if tokio::time::Instant::now() >= deadline {
                let l = last.lock().unwrap().clone();
                return Err(if l.is_empty() { "ssh 포워드 준비 시간 초과".into() } else { l });
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let mut map = self.map.lock().unwrap();
        match map.get_mut(&key) {
            Some(e) => {
                // 끝난 항목이면 갈아 끼운다. 기다리는 사이 다른 open 이 먼저 넣었거나 되살렸으면 그쪽을 쓴다 — 우리 child 는
                // drop 으로 죽는다
                if !matches!(e.child.try_wait(), Ok(None)) {
                    e.local_port = local_port;
                    e.child = child;
                }
                e.refs += 1;
                Ok(e.local_port)
            }
            None => {
                map.insert(key, Entry { local_port, refs: 1, child });
                Ok(local_port)
            }
        }
    }

    /// 참조 하나 반납 — 0 이 되면 항목 제거(= ssh 종료). 모르는 키는 무동작 (이미 /ws 종료로 거둔 뒤의 close)
    pub fn close(&self, session: &str, host: &str, port: u16) {
        let key = Key { session: session.to_string(), host: host.to_string(), port };
        let mut map = self.map.lock().unwrap();
        if let Some(e) = map.get_mut(&key) {
            e.refs -= 1;
            if e.refs == 0 {
                map.remove(&key);
            }
        }
    }

    /// 세션의 /ws 연결 시작 표시 — 가드 drop 이 곧 종료 표시. 그 세션의 연결이 0 이 되면 포워드를 전부 거둔다
    pub fn enter(self: &Arc<Self>, session: &str) -> Conn {
        *self.conns.lock().unwrap().entry(session.to_string()).or_insert(0) += 1;
        Conn { fw: self.clone(), session: session.to_string() }
    }

    fn leave(&self, session: &str) {
        let mut conns = self.conns.lock().unwrap();
        let n = conns.get_mut(session).map(|n| {
            *n -= 1;
            *n
        });
        if n == Some(0) {
            conns.remove(session);
            self.map.lock().unwrap().retain(|k, _| k.session != session);
        }
    }
}

/// Forwards::enter 의 가드 — drop 이 곧 leave. relay 의 어느 반환 경로든 놓치지 않는다
pub struct Conn {
    fw: Arc<Forwards>,
    session: String,
}

impl Drop for Conn {
    fn drop(&mut self) {
        self.fw.leave(&self.session);
    }
}

/// 빈 loopback 포트 — 0 으로 bind 해 얻고 바로 놓는다 (ssh 가 다시 bind). 그 사이 뺏기면 ssh 가 실패해 사유가 돌아온다
async fn free_port() -> Result<u16, String> {
    let l = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.map_err(|e| format!("빈 포트 확보 실패: {e}"))?;
    Ok(l.local_addr().map_err(|e| e.to_string())?.port())
}
