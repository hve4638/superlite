//! 원격 포트 포워드 레지스트리 (ticket remote-port-forward) — URL 탭의 "데몬 위치 기준 접속" 토글.
//!
//! relay 가 사용자 PC 의 loopback 포트를 열고, 받은 연결마다 ssh 통로 안에 tcp 스트림을 열어 원격 머신이 닿는 대상에 잇는다 (ticket remote-ssh-robust —
//! 종전에는 포워드마다 `ssh -L` 이었다). 데몬 와이어에는 아무것도 더하지 않는다 — 포워드는 relay 안에서 끝나고 데몬은 모른다. 키는 (세션, host, port),
//! 값은 리스너 + 참조 수 — 같은 세션의 두 탭이 같은 대상을 켜면 하나를 공유한다.
//!
//! 수명: 탭이 쥔다. 탭 닫힘·토글 끔은 프론트가 close 를 부르고, 못 부르고 죽어도 그 세션의 마지막 /ws 연결이 끝나고 LINGER 안에 다시 붙지 않으면(Conn 가드 drop) 세션의
//! 포워드를 전부 거둔다. 통로가 끊기면 /ws 도 함께 끊기므로 바로 거두면 재접속 뒤 포트가 죽어 있다. 같은 세션 id 로 /ws 가 둘 이상 열릴 수 있어(서브 창의 미러 세션) 연결 수를
//! 세어 0 이 될 때만 거둔다.
//!
//! 통로가 끊겼다 다시 붙어도 포트는 그대로다 (ticket url-tab-forward-unreliable) — 리스너는 relay 에 있고 스트림만 연결마다 새로 연다. 끊긴 순간
//! 진행 중이던 연결은 실패하고 탭을 새로고침하면 이어진다. 프런트 forward.ts 는 바뀌지 않는다.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::{ssh, tunnel};

#[derive(Hash, Eq, PartialEq, Clone)]
struct Key {
    session: String,
    host: String,
    port: u16,
}

struct Entry {
    local_port: u16,
    refs: usize,
    /// 리스너 태스크 — abort 가 리스너와 진행 중인 연결을 모두 닫는다
    accept: tokio::task::AbortHandle,
    /// 포워드가 살아 있는 동안 통로의 유휴 만료를 막는다
    _enter: tunnel::Enter,
}

impl Drop for Entry {
    fn drop(&mut self) {
        self.accept.abort();
    }
}

#[derive(Default)]
pub struct Forwards {
    map: Mutex<HashMap<Key, Entry>>,
    /// 세션 id → 열린 /ws 연결 수
    conns: Mutex<HashMap<String, usize>>,
}

impl Forwards {
    /// 포워드 열기 — 같은 키가 있으면 참조 수만 올리고 그 로컬 포트를, 없으면 통로를 확인하고 리스너를 연다. 통로를 열 수 없으면 Err (사유). 대상 자체의
    /// 접속 실패는 여기서 안 보인다 — 연결마다 판정하고 브라우저가 오류를 본다. 반환은 로컬 포트
    pub async fn open(&self, session: &str, ssh_host: &str, host: &str, port: u16) -> Result<u16, String> {
        if !ssh::forward_target_ok(host) {
            return Err(format!("잘못된 대상 host: {host}"));
        }
        let key = Key { session: session.to_string(), host: host.to_string(), port };
        if let Some(e) = self.map.lock().unwrap().get_mut(&key) {
            e.refs += 1;
            return Ok(e.local_port);
        }
        let enter = tunnel::enter(ssh_host, tunnel::KEEP);
        tunnel::get(ssh_host).await?;
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.map_err(|e| format!("빈 포트 확보 실패: {e}"))?;
        let local_port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let mut map = self.map.lock().unwrap();
        // 기다리는 사이 다른 open 이 먼저 넣었으면 그것을 쓴다 — 이쪽 리스너는 버린다
        if let Some(e) = map.get_mut(&key) {
            e.refs += 1;
            return Ok(e.local_port);
        }
        let (sh, th) = (ssh_host.to_string(), host.to_string());
        let accept = tokio::spawn(accept_loop(listener, sh, th, port)).abort_handle();
        map.insert(key, Entry { local_port, refs: 1, accept, _enter: enter });
        Ok(local_port)
    }

    /// 참조 하나 반납 — 0 이 되면 항목 제거(= 리스너 닫기). 모르는 키는 무동작 (이미 /ws 종료로 거둔 뒤)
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

    /// 세션의 /ws 연결 시작 표시 — 가드 drop 이 곧 종료 표시. 그 세션의 연결이 0 이 되면 포워드를 거둔다
    pub fn enter(self: &Arc<Self>, session: &str) -> Conn {
        *self.conns.lock().unwrap().entry(session.to_string()).or_insert(0) += 1;
        Conn { fw: self.clone(), session: session.to_string() }
    }

    fn leave(self: &Arc<Self>, session: &str) {
        let mut conns = self.conns.lock().unwrap();
        let n = conns.get_mut(session).map(|n| {
            *n -= 1;
            *n
        });
        if n != Some(0) {
            return;
        }
        conns.remove(session);
        drop(conns);
        // 프로세스 종료 중(런타임 없음)이면 거둘 일이 없다
        let Ok(rt) = tokio::runtime::Handle::try_current() else { return };
        let (fw, session) = (self.clone(), session.to_string());
        rt.spawn(async move {
            tokio::time::sleep(linger()).await;
            // 사이에 다시 붙었으면 그 연결이 끝날 때 다시 잰다
            if !fw.conns.lock().unwrap().contains_key(&session) {
                fw.map.lock().unwrap().retain(|k, _| k.session != session);
            }
        });
    }
}

/// 마지막 /ws 가 끊긴 뒤 포워드를 남기는 시간 — 통로 유지 시간과 같은 재접속 약속 창. SUPERLITE_FORWARD_LINGER_SECS 로 바꾼다 (시험용)
fn linger() -> Duration {
    std::env::var("SUPERLITE_FORWARD_LINGER_SECS").ok().and_then(|v| v.parse().ok()).map_or(tunnel::KEEP, Duration::from_secs)
}

/// 통로를 기다리는 상한 — 망이 끊긴 동안의 브라우저 요청을 오래 붙잡지 않는다
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);

/// 받은 연결마다 통로 안에 tcp 스트림을 연다. JoinSet — 리스너 abort 가 진행 중인 연결까지 닫는다.
/// 여는 실패는 같은 사유가 거듭되면 묶는다 (꺼진 서버로 탭이 계속 다시 붙으면 줄마다 쌓여 로그가 넘쳤다). 이은 뒤의 오류는 연결마다 한 줄
async fn accept_loop(listener: tokio::net::TcpListener, ssh_host: String, host: String, port: u16) {
    let mut conns = tokio::task::JoinSet::new();
    let fails = Arc::new(Mutex::new(Coalesce::default()));
    loop {
        tokio::select! {
            a = listener.accept() => {
                let Ok((sock, _)) = a else { return };
                let (sh, th, fails) = (ssh_host.clone(), host.clone(), fails.clone());
                conns.spawn(async move {
                    let opened = tokio::time::timeout(CONNECT_TIMEOUT, async {
                        tunnel::get(&sh).await?.client.tcp(&th, port).await
                    }).await;
                    let failed = match opened {
                        Ok(Ok(s)) => {
                            if let Some(l) = fails.lock().unwrap().ok() {
                                eprintln!("backend: forward {sh} {th}:{port}: {l}");
                            }
                            if let Err(e) = pipe(sock, s).await {
                                eprintln!("backend: forward {sh} {th}:{port}: 연결 오류 {e}");
                            }
                            return;
                        }
                        Ok(Err(e)) => e,
                        Err(_) => "통로 대기 시간 초과".to_string(),
                    };
                    for l in fails.lock().unwrap().fail(&failed, std::time::Instant::now()) {
                        eprintln!("backend: forward {sh} {th}:{port}: {l}");
                    }
                });
            }
            Some(_) = conns.join_next() => {}
        }
    }
}

/// 대상이 먼저 닫은 뒤 브라우저 쪽 연결을 남겨 두는 상한 — 길이 없이 닫힘으로 끝을 알리는 응답은 이만큼 늦게 끝난다
const CLIENT_LINGER: Duration = Duration::from_secs(1);

/// 브라우저 연결과 통로 스트림을 잇는다. 브라우저가 먼저 닫으면 copy_bidirectional 과 같다.
///
/// 대상이 먼저 닫으면 브라우저 쪽은 바로 닫지 않는다 (ticket slcode-start-page-failed-to-fetch) — Windows relay 에서 응답을 넘기자마자 relay 가
/// 브라우저 쪽을 닫으면, 브라우저가 이미 다 받은 응답을 ERR_CONNECTION_RESET 으로 버렸다. 실측 2026-11-20: 바로 닫기 5회 중 3회 실패, 기다렸다 닫기
/// 10회 넘게 0회, 같은 서버를 ssh -L 로 열면 멀쩡. Windows 안에서 어느 경로로 끊기는지는 확정하지 못했다 (Linux 에서는 재현되지 않는다).
/// 통로 스트림은 바로 놓는다 — 스트림 수 상한을 터미널·파일 탭과 나눈다. 브라우저 쪽은 브라우저가 닫거나, 새 바이트를 보내거나(서버가 닫은 연결을
/// 다시 쓴 요청 — 바로 닫아야 브라우저가 곧 다시 보낸다), CLIENT_LINGER 가 지나면 닫는다. 대가: 쓰기만 닫고 계속 읽는 대상은 그 뒤 올림을 잃는다
async fn pipe(mut sock: tokio::net::TcpStream, s: superlite_tunnel::Stream) -> std::io::Result<()> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let (mut br, mut bw) = sock.split();
    let (mut tr, mut tw) = tokio::io::split(s);
    let target_first = {
        let up = async {
            tokio::io::copy(&mut br, &mut tw).await?;
            tw.shutdown().await
        };
        let down = tokio::io::copy(&mut tr, &mut bw);
        tokio::pin!(up, down);
        tokio::select! {
            r = &mut up => {
                r?;
                down.await?;
                false
            }
            r = &mut down => {
                r?;
                true
            }
        }
    };
    if !target_first {
        return bw.shutdown().await;
    }
    let _ = tw.shutdown().await;
    drop((tr, tw));
    let _ = tokio::time::timeout(CLIENT_LINGER, br.read(&mut [0u8; 1])).await;
    let _ = bw.shutdown().await;
    Ok(())
}

/// 같은 여는 실패를 묶는 시간 — 첫 줄은 바로, 그 뒤 같은 사유는 이만큼마다 횟수 한 줄
const COALESCE: Duration = Duration::from_secs(30);

/// 포워드 하나의 여는 실패 묶음
#[derive(Default)]
struct Coalesce {
    run: Option<(String, std::time::Instant, u64)>,
}

impl Coalesce {
    /// 실패 하나 — 찍을 줄들
    fn fail(&mut self, msg: &str, now: std::time::Instant) -> Vec<String> {
        let mut out = Vec::new();
        if let Some((m, at, hidden)) = &mut self.run {
            if m == msg {
                *hidden += 1;
                if now.duration_since(*at) >= COALESCE {
                    out.push(format!("{m} (지난 {}초 동안 {hidden}회)", now.duration_since(*at).as_secs()));
                    (*at, *hidden) = (now, 0);
                }
                return out;
            }
            out.extend(self.ok());
        }
        out.push(msg.to_string());
        self.run = Some((msg.to_string(), now, 0));
        out
    }

    /// 열기 성공 — 묶어 둔 실패가 있으면 그 횟수 한 줄
    fn ok(&mut self) -> Option<String> {
        let (m, _, hidden) = self.run.take()?;
        (hidden > 0).then(|| format!("{m} ({hidden}회 더 실패한 뒤 끝남)"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coalesce_repeated_failures() {
        let mut c = Coalesce::default();
        let t = std::time::Instant::now();
        let s = Duration::from_secs;
        assert_eq!(c.fail("refused", t), vec!["refused"]);
        assert!(c.fail("refused", t + s(1)).is_empty());
        assert!(c.fail("refused", t + s(2)).is_empty());
        assert_eq!(c.fail("refused", t + s(31)), vec!["refused (지난 31초 동안 3회)"]);
        assert!(c.fail("refused", t + s(32)).is_empty());
        // 다른 사유 — 묶어 둔 횟수를 털고 새 사유를 바로 찍는다
        assert_eq!(c.fail("timeout", t + s(33)), vec!["refused (1회 더 실패한 뒤 끝남)", "timeout"]);
        assert_eq!(c.ok(), None, "묶어 둔 것이 없으면 줄 없음");
        assert_eq!(c.fail("timeout", t + s(34)), vec!["timeout"], "성공 뒤 같은 사유는 다시 첫 줄");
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
