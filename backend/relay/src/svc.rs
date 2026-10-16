//! 서비스 웹 입구 /svc (ticket plugin-service-web, 와이어 v37 — 사용자 결정 2026-10-04). 플러그인 서비스가 연 웹(데몬이 정한
//! 웹 소켓, serviceStart{web})을 iframe 이 superlite 연결 하나로 연다 — 웹 모드는 superlite 포트 하나, 원격은 ssh 하나만 닿는
//! 환경이 전제다. 추가 포트·ssh -L 이 없다.
//!
//! 별도 데몬 연결을 만들지 않는다: 그 세션의 /ws 데몬 연결(Link)에 relay 요청(serviceConnect{web}·serviceWrite·
//! serviceDisconnect)을 끼워 보내고, 응답(id 가 "svc:" 로 시작)과 relay 가 연 conn 의 serviceData·serviceClosed 는 가로채
//! 프론트로 보내지 않는다. 원격 세션도 이미 열린 ssh 파이프를 그대로 탄다. 세션의 /ws 가 없으면 503.
//!
//! 토큰: POST /svc/open(authed)이 서비스+owner 좌표에 무작위 토큰을 발급하고 iframe 은 /svc/<토큰>/… 로 연다. 경로의 토큰이
//! 자격이다 (Bearer·?tkn= 과 같은 명시 자격 — 앱 모드는 iframe(127.0.0.1)과 webview 가 다른 사이트라 SameSite 쿠키가 실리지
//! 않는다, master 승인 2026-10-04). 폐기: 프론트 연결 close(/svc/close — card 제거·detach), 서비스 stopped, 세션의 마지막 /ws
//! 종료. 폐기된 토큰은 다시 발급되지 않는다 (매번 새 무작위). 응답에는 Referrer-Policy: no-referrer, 로그에 토큰을 찍지 않는다
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::http::{HeaderValue, Request, Response, StatusCode, Uri};
use base64::Engine;
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot};

/// relay 요청의 응답 대기 상한 — serviceConnect 의 준비 대기(10초)보다 조금 길게
const CALL_TIMEOUT: Duration = Duration::from_secs(15);

static NEXT: AtomicU64 = AtomicU64::new(1);

/// 토큰 하나 — 어느 세션의 어느 서비스 웹인가
struct Tok {
    session: String,
    /// serviceConnect 좌표 {plugin, service, unit?, owner?}
    svc: Value,
}

/// /ws 연결 하나 (relay() 한 번) — 데몬 쪽 쓰기 반쪽에 줄을 끼워 넣는 채널과 가로챌 응답·conn
pub(crate) struct Link {
    inject: mpsc::UnboundedSender<String>,
    pending: Mutex<HashMap<String, oneshot::Sender<Value>>>,
    conns: Mutex<HashMap<u64, mpsc::UnboundedSender<Vec<u8>>>>,
}

#[derive(Default)]
pub(crate) struct Svc {
    links: Mutex<HashMap<String, Vec<Arc<Link>>>>,
    tokens: Mutex<HashMap<String, Tok>>,
}

/// Svc::enter 의 가드 — drop 이 이 Link 를 빼고, 세션의 마지막 Link 면 그 세션의 토큰을 전부 폐기한다
pub(crate) struct Enter {
    svc: Arc<Svc>,
    session: String,
    link: Arc<Link>,
}

impl Drop for Enter {
    fn drop(&mut self) {
        let mut links = self.svc.links.lock().unwrap();
        let last = match links.get_mut(&self.session) {
            Some(v) => {
                v.retain(|l| !Arc::ptr_eq(l, &self.link));
                v.is_empty()
            }
            None => true,
        };
        if last {
            links.remove(&self.session);
            self.svc.tokens.lock().unwrap().retain(|_, t| t.session != self.session);
        }
        // 이 연결로 연 conn 은 데몬 쪽 연결과 함께 끝났다 — 기다리는 쪽을 깨운다 (송신자 drop = EOF)
        self.link.conns.lock().unwrap().clear();
        self.link.pending.lock().unwrap().clear();
    }
}

impl Svc {
    /// relay() 시작(attach 성공 뒤) — 이 /ws 연결을 세션의 Link 로 등록. 반환은 (가드, 끼워 넣을 줄 수신기)
    pub(crate) fn enter(self: &Arc<Self>, session: &str) -> (Enter, Arc<Link>, mpsc::UnboundedReceiver<String>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let link = Arc::new(Link { inject: tx, pending: Mutex::default(), conns: Mutex::default() });
        self.links.lock().unwrap().entry(session.to_string()).or_default().push(link.clone());
        (Enter { svc: self.clone(), session: session.to_string(), link: link.clone() }, link, rx)
    }

    /// 토큰 발급 — 매번 새 무작위 (재사용 없음)
    pub(crate) fn open(&self, session: &str, svc: Value) -> Result<String, String> {
        let mut b = [0u8; 24];
        getrandom::fill(&mut b).map_err(|e| e.to_string())?;
        let t: String = b.iter().map(|x| format!("{x:02x}")).collect();
        self.tokens.lock().unwrap().insert(t.clone(), Tok { session: session.to_string(), svc });
        Ok(t)
    }

    pub(crate) fn close(&self, token: &str) {
        self.tokens.lock().unwrap().remove(token);
    }

    /// 데몬 → 프론트 줄 관찰 (Link 와 무관한 것) — serviceState stopped 면 그 서비스의 토큰을 폐기한다 (그 세션 것만이 아니라
    /// 같은 좌표 전부 — machine 단위는 세션을 가리지 않는다)
    pub(crate) fn observe(&self, line: &str) {
        if !(line.contains("\"serviceState\"") && line.contains("\"stopped\"")) {
            return;
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else { return };
        if v["event"] != "serviceState" || v["state"] != "stopped" {
            return;
        }
        self.tokens.lock().unwrap().retain(|_, t| {
            !(t.svc["plugin"] == v["plugin"] && t.svc["service"] == v["service"] && t.svc["unit"].as_str().unwrap_or("workspace") == v["unit"].as_str().unwrap_or("") && (v["unit"] != "card" || t.svc["owner"] == v["owner"]))
        });
    }

    fn link_of(&self, token: &str) -> Option<(Arc<Link>, Value)> {
        let tokens = self.tokens.lock().unwrap();
        let t = tokens.get(token)?;
        let link = self.links.lock().unwrap().get(&t.session)?.last()?.clone();
        Some((link, t.svc.clone()))
    }
}

impl Link {
    /// 데몬 → 프론트 줄 하나를 가로챌지 — relay 요청의 응답이거나 relay 가 연 conn 의 data·closed 면 처리하고 true
    pub(crate) fn intercept(&self, line: &str) -> bool {
        if line.contains("\"svc:") {
            if let Ok(v) = serde_json::from_str::<Value>(line) {
                if let Some(id) = v["id"].as_str().filter(|i| i.starts_with("svc:")) {
                    if let Some(tx) = self.pending.lock().unwrap().remove(id) {
                        let _ = tx.send(v);
                    }
                    return true; // 기다리는 쪽이 없는 relay 요청의 응답(serviceWrite 등)도 프론트에 보내지 않는다
                }
            }
        }
        if line.contains("\"serviceData\"") || line.contains("\"serviceClosed\"") {
            let Ok(v) = serde_json::from_str::<Value>(line) else { return false };
            let Some(conn) = v["conn"].as_u64() else { return false };
            let mut conns = self.conns.lock().unwrap();
            if !conns.contains_key(&conn) {
                return false;
            }
            if v["event"] == "serviceData" {
                let data = base64::engine::general_purpose::STANDARD.decode(v["data"].as_str().unwrap_or("")).unwrap_or_default();
                let _ = conns[&conn].send(data);
            } else {
                conns.remove(&conn);
            }
            return true;
        }
        false
    }

    async fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        let id = format!("svc:{}", NEXT.fetch_add(1, Ordering::Relaxed));
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id.clone(), tx);
        self.inject.send(json!({"id": id, "method": method, "params": params}).to_string()).map_err(|_| "세션 연결이 닫혔다")?;
        let v = match tokio::time::timeout(CALL_TIMEOUT, rx).await {
            Ok(Ok(v)) => v,
            _ => {
                self.pending.lock().unwrap().remove(&id);
                return Err(format!("{method}: 응답 없음"));
            }
        };
        match v["error"].as_str() {
            Some(e) => Err(e.to_string()),
            None => Ok(v["result"].clone()),
        }
    }
}

/// 서비스 웹 소켓에 붙은 바이트 스트림 — 반환한 duplex 끝을 hyper 가 쓴다. 쓰기는 serviceWrite 를 하나씩 기다려 보낸다
/// (데몬은 요청마다 태스크라 기다리지 않으면 조각 순서가 뒤집힐 수 있다). ponytail: 조각마다 왕복 하나 — HTTP 요청·WS 입력은
/// 작아서 충분하고, 무거우면 서비스 쪽 쓰기 순서 보장(데몬 conn 별 큐)으로 바꾼다
async fn open_stream(link: Arc<Link>, svc: &Value) -> Result<tokio::io::DuplexStream, String> {
    let mut p = svc.clone();
    p["web"] = json!(true);
    let r = link.call("serviceConnect", p).await?;
    let conn = r["conn"].as_u64().ok_or("serviceConnect: conn 없음")?;
    let (data_tx, mut data_rx) = mpsc::unbounded_channel::<Vec<u8>>();
    link.conns.lock().unwrap().insert(conn, data_tx);
    let (ours, theirs) = tokio::io::duplex(64 * 1024);
    let (mut rd, mut wr) = tokio::io::split(theirs);
    // 서비스 → hyper
    tokio::spawn(async move {
        while let Some(b) = data_rx.recv().await {
            if wr.write_all(&b).await.is_err() {
                break;
            }
        }
        let _ = wr.shutdown().await;
    });
    // hyper → 서비스. hyper 가 끝나면(duplex 닫힘) 연결을 끊는다
    tokio::spawn(async move {
        let mut buf = vec![0u8; 32 * 1024];
        while let Ok(n) = rd.read(&mut buf).await {
            if n == 0 {
                break;
            }
            let data = base64::engine::general_purpose::STANDARD.encode(&buf[..n]);
            if link.call("serviceWrite", json!({"conn": conn, "data": data})).await.is_err() {
                break;
            }
        }
        link.conns.lock().unwrap().remove(&conn);
        let _ = link.inject.send(json!({"id": "svc:-", "method": "serviceDisconnect", "params": {"conn": conn}}).to_string());
    });
    Ok(ours)
}

/// 오류 응답 — 본문이 한글이라 charset 을 밝힌다 (없으면 iframe 이 UTF-8 로 읽지 않아 글자가 깨진다)
fn status(code: StatusCode, msg: &str) -> Response<Body> {
    let mut r = Response::new(Body::from(msg.to_string()));
    *r.status_mut() = code;
    r.headers_mut().insert("content-type", HeaderValue::from_static("text/plain; charset=utf-8"));
    r
}

/// /svc/<토큰>/<나머지> 프록시 — 토큰을 떼고 서비스 웹으로. Upgrade(WebSocket)는 101 뒤 양쪽 업그레이드를 잇는다.
/// 응답은 모든 출처가 읽을 수 있다(ACAO `*`, 자격 없음) — 새 방식 플러그인의 sandbox iframe 안에 든 서비스 웹은 출처가 null 이라
/// module 스크립트·웹 글꼴이 CORS 요청이 된다 (ticket plugin-main-renderer 4단계, 사용자 결정 2026-10-16). 읽을 수 있는 쪽은 경로의
/// 토큰을 아는 쪽뿐이고, 그쪽은 WebSocket(CORS 밖)으로 이미 서비스에 닿는다. 서비스가 붙인 ACAO 는 덮는다
pub(crate) async fn proxy(svc: Arc<Svc>, token: String, rest: String, mut req: Request<Body>) -> Response<Body> {
    let mut res = proxy_inner(&svc, &token, &rest, &mut req).await.unwrap_or_else(|(c, m)| status(c, &m));
    res.headers_mut().insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    res.headers_mut().insert("access-control-allow-origin", HeaderValue::from_static("*"));
    res
}

async fn proxy_inner(svc: &Svc, token: &str, rest: &str, req: &mut Request<Body>) -> Result<Response<Body>, (StatusCode, String)> {
    let (link, coords) = match svc.link_of(token) {
        Some(x) => x,
        None if svc.tokens.lock().unwrap().contains_key(token) => return Err((StatusCode::SERVICE_UNAVAILABLE, "세션 연결 없음".into())),
        None => return Err((StatusCode::NOT_FOUND, "알 수 없는 /svc 토큰".into())),
    };
    let io = open_stream(link, &coords).await.map_err(|e| (StatusCode::BAD_GATEWAY, e))?;
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(io)).await.map_err(|e| (StatusCode::BAD_GATEWAY, e.to_string()))?;
    tokio::spawn(conn.with_upgrades());
    let path = match req.uri().query() {
        Some(q) => format!("/{rest}?{q}"),
        None => format!("/{rest}"),
    };
    let client_up = req.extensions_mut().remove::<hyper::upgrade::OnUpgrade>();
    let mut out = Request::builder().method(req.method().clone()).uri(path.parse::<Uri>().map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))?);
    for (k, v) in req.headers() {
        // 쿠키·인증은 서비스에 넘기지 않는다 — superlite 의 자격이다
        if k != "cookie" && k != "authorization" {
            out = out.header(k, v);
        }
    }
    let body = std::mem::take(req.body_mut());
    let out = out.body(body).map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))?;
    let mut res = sender.send_request(out).await.map_err(|e| (StatusCode::BAD_GATEWAY, e.to_string()))?;
    if res.status() == StatusCode::SWITCHING_PROTOCOLS {
        let server_up = hyper::upgrade::on(&mut res);
        if let Some(client_up) = client_up {
            tokio::spawn(async move {
                if let (Ok(c), Ok(s)) = (client_up.await, server_up.await) {
                    let _ = tokio::io::copy_bidirectional(&mut TokioIo::new(c), &mut TokioIo::new(s)).await;
                }
            });
        }
    }
    Ok(res.map(Body::new))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn unknown_token_is_utf8_text() {
        let res = proxy(Arc::new(Svc::default()), "nope".into(), String::new(), Request::new(Body::empty())).await;
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        assert_eq!(res.headers()["content-type"], "text/plain; charset=utf-8");
        assert_eq!(res.headers()["access-control-allow-origin"], "*");
    }
}
