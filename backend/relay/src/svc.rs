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
//! 종료 뒤 LINGER 동안 다시 붙지 않음. 폐기된 토큰은 다시 발급되지 않는다 (매번 새 무작위). 응답에는 Referrer-Policy: no-referrer,
//! 로그에 토큰을 찍지 않는다
//!
//! 짧은 끊김 (ticket app-ws-reconnect-blip, 사용자 결정 2026-10-18): 앱 화면의 loopback /ws 가 몇 시간에 한 번 1초쯤 끊기는데, 그때
//! 토큰을 바로 거두면 카드가 새 주소로 iframe 을 다시 열어 화면이 새로고침됐다. 세션의 마지막 /ws 가 끊겨도 LINGER 동안은 토큰을
//! 남기고, 다시 붙은 프론트가 /svc/open 의 reuse 로 그 토큰을 넘기면 같은 세션·같은 좌표일 때만 그대로 돌려준다
//!
//! 키 전달 (ticket plugin-focus-shortcuts-lost, 사용자 결정 2026-10-16): iframe 안의 키는 앱 창에 오지 않는다. 토큰에 우선 키
//! 목록(/svc/open 의 keys)이 있으면 문서 항해의 HTML 응답에 전달 스크립트를 넣는다 (inject_keys). 형식은 ws
//! docs/decision/key-forwarding.md
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::http::header::{CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_SECURITY_POLICY, CONTENT_TYPE, TRANSFER_ENCODING};
use axum::http::{HeaderValue, Method, Request, Response, StatusCode, Uri};
use base64::Engine;
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot};

/// 세션의 마지막 /ws 가 끊긴 뒤 토큰을 남겨 두는 시간 — 프론트 services.ts 의 LINGER_MS 와 같다
const LINGER: Duration = Duration::from_secs(30);

/// relay 요청의 응답 대기 상한 — serviceConnect 의 준비 대기(10초)보다 조금 길게
const CALL_TIMEOUT: Duration = Duration::from_secs(15);

static NEXT: AtomicU64 = AtomicU64::new(1);

/// 토큰 하나 — 어느 세션의 어느 서비스 웹인가
struct Tok {
    session: String,
    /// serviceConnect 좌표 {plugin, service, unit?, owner?}
    svc: Value,
    /// 전달 스크립트에 넘길 우선 키 {chords, codeKeys} (JSON) — 없으면 넣지 않는다
    keys: Option<String>,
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
    /// Link 가 하나도 없는 세션 → 그때의 번호. LINGER 뒤에도 같은 번호면(그사이 다시 붙지 않았다) 토큰을 거둔다
    orphans: Mutex<HashMap<String, u64>>,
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
            let n = NEXT.fetch_add(1, Ordering::Relaxed);
            self.svc.orphans.lock().unwrap().insert(self.session.clone(), n);
            let (svc, session) = (self.svc.clone(), self.session.clone());
            match tokio::runtime::Handle::try_current() {
                Ok(rt) => drop(rt.spawn(async move {
                    tokio::time::sleep(LINGER).await;
                    svc.reap(&session, n);
                })),
                Err(_) => self.svc.reap(&self.session, n),
            }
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
        self.orphans.lock().unwrap().remove(session);
        (Enter { svc: self.clone(), session: session.to_string(), link: link.clone() }, link, rx)
    }

    /// 끊긴 세션의 토큰 거두기 — n 이 끊긴 때의 번호 그대로일 때만 (다시 붙었거나 다시 끊겼으면 그쪽 몫)
    fn reap(&self, session: &str, n: u64) {
        let mut orphans = self.orphans.lock().unwrap();
        if orphans.get(session) != Some(&n) {
            return;
        }
        orphans.remove(session);
        self.tokens.lock().unwrap().retain(|_, t| t.session != session);
    }

    /// 토큰 발급 — 매번 새 무작위. reuse 가 살아 있는 같은 세션·같은 좌표의 토큰이면 그것을 돌려준다 (짧은 끊김 뒤 같은 iframe 주소)
    pub(crate) fn open(&self, session: &str, svc: Value, keys: Option<String>, reuse: Option<&str>) -> Result<String, String> {
        if let Some(r) = reuse {
            if let Some(t) = self.tokens.lock().unwrap().get_mut(r).filter(|t| t.session == session && t.svc == svc) {
                t.keys = keys;
                return Ok(r.to_string());
            }
        }
        let mut b = [0u8; 24];
        getrandom::fill(&mut b).map_err(|e| e.to_string())?;
        let t: String = b.iter().map(|x| format!("{x:02x}")).collect();
        self.tokens.lock().unwrap().insert(t.clone(), Tok { session: session.to_string(), svc, keys });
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

    fn link_of(&self, token: &str) -> Option<(Arc<Link>, Value, Option<String>)> {
        let tokens = self.tokens.lock().unwrap();
        let t = tokens.get(token)?;
        let link = self.links.lock().unwrap().get(&t.session)?.last()?.clone();
        Some((link, t.svc.clone(), t.keys.clone()))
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
    let (link, coords, keys) = match svc.link_of(token) {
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
    let keys = keys.filter(|_| is_navigation(req));
    let mut out = Request::builder().method(req.method().clone()).uri(path.parse::<Uri>().map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))?);
    for (k, v) in req.headers() {
        // 쿠키·인증은 서비스에 넘기지 않는다 — superlite 의 자격이다
        if k != "cookie" && k != "authorization" && !(keys.is_some() && k == "accept-encoding") {
            out = out.header(k, v);
        }
    }
    if keys.is_some() {
        // 넣을 문서는 압축 없이 받는다 — 풀 코덱(br·zstd)을 relay 에 두지 않는다. 그래도 압축해 오면 inject_keys 가 넣지 않는다
        out = out.header("accept-encoding", "identity");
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
    let res = res.map(Body::new);
    Ok(match keys {
        Some(k) => inject_keys(res, &k).await,
        None => res,
    })
}

/// 전달 스크립트를 넣을 요청인가 — GET 의 문서 항해(iframe·최상위 문서). fetch 로 받는 HTML 조각에는 넣지 않는다. Sec-Fetch-Dest 가
/// 없는 브라우저는 Accept 의 text/html 로 가린다 (fetch 기본 Accept 는 */*)
fn is_navigation(req: &Request<Body>) -> bool {
    if req.method() != Method::GET {
        return false;
    }
    let h = |k: &str| req.headers().get(k).and_then(|v| v.to_str().ok());
    match h("sec-fetch-dest") {
        Some(d) => matches!(d, "document" | "iframe" | "frame"),
        None => h("accept").is_some_and(|a| a.contains("text/html")),
    }
}

/// 서비스 웹 문서에 넣는 키 전달 스크립트. 우선 키(태그의 data-superlite-keys — {chords, codeKeys}, 앱의 commands.ts 와 같은 chord
/// 꼴)를 capture 단계에서 막고 parent 로 {t:'key', …} 를 보낸다. 최상위로 열렸으면(parent 가 자기) 아무것도 하지 않는다. 내용이
/// 고정이라 CSP 해시(script_hash)도 고정이다 — 목록은 내용이 아니라 속성으로 받는다
const KEYS_SCRIPT: &str = r#"(function(){var s=document.currentScript,o=null;try{o=JSON.parse(s.getAttribute('data-superlite-keys'))}catch(e){}s.remove();if(!o||!Array.isArray(o.chords)||parent===window)return;var c={},k=o.codeKeys||{},i;for(i=0;i<o.chords.length;i++)c[o.chords[i]]=1;addEventListener('keydown',function(e){var p=[];if(e.ctrlKey)p.push('ctrl');if(e.shiftKey)p.push('shift');if(e.altKey)p.push('alt');if(e.metaKey)p.push('meta');var n=k[e.code]||String(e.key).toLowerCase();if(['control','shift','alt','meta'].indexOf(n)<0)p.push(n);if(!c[p.join('+')])return;e.preventDefault();e.stopImmediatePropagation();parent.postMessage({t:'key',key:e.key,code:e.code,ctrlKey:e.ctrlKey,shiftKey:e.shiftKey,altKey:e.altKey,metaKey:e.metaKey},'*')},true)})()"#;

/// 넣을 문서의 크기 상한 — 문서를 통째로 받아 고친다 (서비스 웹의 HTML 은 작다)
const HTML_MAX: usize = 16 << 20;

fn script_hash() -> String {
    base64::engine::general_purpose::STANDARD.encode(Sha256::digest(KEYS_SCRIPT.as_bytes()))
}

/// 문서 항해 응답에 키 전달 스크립트를 넣는다 — 몸체와 거기 딸린 헤더(Content-Length·Transfer-Encoding·CSP)를 함께 고친다. 200 의
/// 비압축 HTML 만 고치고 나머지(압축을 따르지 않은 서버 포함)는 그대로 둔다
async fn inject_keys(res: Response<Body>, keys: &str) -> Response<Body> {
    let html = |v: Option<&HeaderValue>| v.and_then(|v| v.to_str().ok()).is_some_and(|t| t.trim_start().to_ascii_lowercase().starts_with("text/html"));
    let plain = |v: Option<&HeaderValue>| v.is_none_or(|e| e.as_bytes().eq_ignore_ascii_case(b"identity"));
    if res.status() != StatusCode::OK || !html(res.headers().get(CONTENT_TYPE)) || !plain(res.headers().get(CONTENT_ENCODING)) {
        return res;
    }
    let (mut parts, body) = res.into_parts();
    let doc = match axum::body::to_bytes(body, HTML_MAX).await {
        Ok(b) => b,
        Err(e) => return status(StatusCode::BAD_GATEWAY, &e.to_string()),
    };
    let keys = keys.replace('&', "&amp;").replace('"', "&quot;").replace('<', "&lt;");
    let tag = format!("<script data-superlite-keys=\"{keys}\">{KEYS_SCRIPT}</script>");
    let at = inject_at(&doc);
    let mut out = Vec::with_capacity(doc.len() + tag.len());
    out.extend_from_slice(&doc[..at]);
    out.extend_from_slice(tag.as_bytes());
    out.extend_from_slice(&doc[at..]);
    parts.headers.remove(CONTENT_LENGTH);
    parts.headers.remove(TRANSFER_ENCODING);
    let hash = script_hash();
    let csp: Vec<HeaderValue> = parts
        .headers
        .get_all(CONTENT_SECURITY_POLICY)
        .iter()
        .map(|v| v.to_str().ok().and_then(|p| HeaderValue::from_str(&allow_script(p, &hash)).ok()).unwrap_or_else(|| v.clone()))
        .collect();
    parts.headers.remove(CONTENT_SECURITY_POLICY);
    for v in csp {
        parts.headers.append(CONTENT_SECURITY_POLICY, v);
    }
    Response::from_parts(parts, Body::from(out))
}

/// 스크립트를 넣을 자리 — <head> 여는 태그 뒤, 없으면 <html> 뒤, 그것도 없으면 doctype 뒤(doctype 앞에 넣으면 quirks 모드가 된다),
/// 아니면 맨 앞(BOM 뒤). 페이지 스크립트·<base>·meta CSP 보다 먼저 오게 한다. ponytail: 주석 안의 "<head" 는 가리지 않는다
fn inject_at(doc: &[u8]) -> usize {
    let lower = doc.to_ascii_lowercase();
    for name in [&b"<head"[..], b"<html", b"<!doctype"] {
        let mut from = 0;
        while let Some(i) = lower[from..].windows(name.len()).position(|w| w == name).map(|i| i + from) {
            // <header> 를 <head 로 잡지 않게 이름 뒤 글자를 본다
            if matches!(lower.get(i + name.len()), Some(b'>' | b' ' | b'\t' | b'\n' | b'\r' | b'/')) {
                if let Some(end) = lower[i..].iter().position(|&b| b == b'>') {
                    return i + end + 1;
                }
            }
            from = i + 1;
        }
    }
    if doc.starts_with(b"\xEF\xBB\xBF") { 3 } else { 0 }
}

/// CSP 가 넣은 인라인 스크립트를 막지 않게 — 정책(쉼표로 여럿)마다 스크립트 요소에 걸리는 지시어(script-src-elem → script-src →
/// default-src 중 처음 있는 것)에 스크립트 해시를 더한다. 'unsafe-inline' 이 살아 있으면(nonce·해시·'strict-dynamic' 이 없으면)
/// 이미 허용이라 그대로 둔다 — 해시를 더하면 'unsafe-inline' 이 꺼져 페이지 자신의 인라인 스크립트가 막힌다
fn allow_script(csp: &str, hash: &str) -> String {
    let name = |d: &str| d.split_ascii_whitespace().next().unwrap_or("").to_ascii_lowercase();
    csp.split(',')
        .map(|p| {
            let mut dirs: Vec<String> = p.split(';').map(str::to_string).collect();
            let Some(i) = ["script-src-elem", "script-src", "default-src"].iter().find_map(|n| dirs.iter().position(|d| name(d) == *n)) else {
                return p.to_string();
            };
            let srcs: Vec<String> = dirs[i].split_ascii_whitespace().skip(1).map(str::to_ascii_lowercase).collect();
            let keyed = srcs.iter().any(|t| t.starts_with("'nonce-") || t.starts_with("'sha") || t == "'strict-dynamic'");
            if srcs.iter().any(|t| t == "'unsafe-inline'") && !keyed {
                return p.to_string();
            }
            // 'none' 은 다른 출처와 같이 쓸 수 없다
            let kept: Vec<&str> = dirs[i].split_ascii_whitespace().filter(|t| !t.eq_ignore_ascii_case("'none'")).collect();
            dirs[i] = format!(" {} 'sha256-{hash}'", kept.join(" "));
            dirs.join(";")
        })
        .collect::<Vec<_>>()
        .join(",")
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

    #[tokio::test(start_paused = true)]
    async fn tokens_linger_after_last_link() {
        let svc = Arc::new(Svc::default());
        let at = json!({"plugin": "p", "service": "s"});
        let (g, _, _) = svc.enter("a");
        let t = svc.open("a", at.clone(), None, None).unwrap();
        // 같은 세션·같은 좌표만 다시 내준다
        assert_eq!(svc.open("a", at.clone(), None, Some(&t)).unwrap(), t);
        assert_ne!(svc.open("b", at.clone(), None, Some(&t)).unwrap(), t);
        assert_ne!(svc.open("a", json!({"plugin": "p", "service": "x"}), None, Some(&t)).unwrap(), t);
        // 끊긴 뒤 LINGER 안에 다시 붙으면 남는다
        drop(g);
        tokio::time::sleep(LINGER / 2).await;
        let (g, _, _) = svc.enter("a");
        tokio::time::sleep(LINGER).await;
        assert_eq!(svc.open("a", at.clone(), None, Some(&t)).unwrap(), t);
        // 다시 붙지 않으면 거둔다
        drop(g);
        tokio::time::sleep(LINGER + Duration::from_secs(1)).await;
        assert_ne!(svc.open("a", at, None, Some(&t)).unwrap(), t);
    }

    #[test]
    fn inject_at_head_html_doctype() {
        assert_eq!(inject_at(b"<!DOCTYPE html><html><HEAD><title>"), "<!DOCTYPE html><html><HEAD>".len());
        assert_eq!(inject_at(b"<html lang=ko><header>"), "<html lang=ko>".len());
        assert_eq!(inject_at(b"<!doctype html>\n<p>hi"), "<!doctype html>".len());
        assert_eq!(inject_at(b"\xEF\xBB\xBF<p>hi"), 3);
        assert_eq!(inject_at(b"<p>hi"), 0);
    }

    #[test]
    fn allow_script_adds_hash_only_when_needed() {
        let h = "H";
        // 지시어 없음·unsafe-inline 만 → 그대로
        assert_eq!(allow_script("img-src 'self'", h), "img-src 'self'");
        assert_eq!(allow_script("script-src 'self' 'unsafe-inline'", h), "script-src 'self' 'unsafe-inline'");
        // 'self' 만 → 해시
        assert_eq!(allow_script("default-src 'self'; img-src *", h), " default-src 'self' 'sha256-H'; img-src *");
        // nonce 가 있으면 unsafe-inline 이 이미 꺼져 있다 → 해시
        assert!(allow_script("script-src 'unsafe-inline' 'nonce-x'", h).ends_with("'nonce-x' 'sha256-H'"));
        // script-src-elem 이 우선, 'none' 은 뺀다, 정책 여럿
        assert_eq!(allow_script("script-src 'self'; script-src-elem 'none', default-src 'none'", h), "script-src 'self'; script-src-elem 'sha256-H', default-src 'sha256-H'");
    }

    #[tokio::test]
    async fn inject_keys_rewrites_html_only() {
        let html = Response::builder()
            .header("content-type", "text/html; charset=utf-8")
            .header("content-length", "26")
            .header("content-security-policy", "script-src 'self'")
            .body(Body::from("<html><head></head></html>"))
            .unwrap();
        let res = inject_keys(html, r#"{"chords":["alt+c"]}"#).await;
        assert!(res.headers().get("content-length").is_none());
        assert_eq!(res.headers()["content-security-policy"], format!(" script-src 'self' 'sha256-{}'", script_hash()));
        let body = String::from_utf8(axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap().to_vec()).unwrap();
        assert!(body.starts_with(r#"<html><head><script data-superlite-keys="{&quot;chords&quot;:[&quot;alt+c&quot;]}">(function(){"#));
        assert!(body.ends_with("</script></head></html>"));
        // 압축·HTML 아님은 그대로
        for (k, v) in [("content-encoding", "gzip"), ("content-type", "text/javascript")] {
            let mut r = Response::builder().header("content-type", "text/html").body(Body::from("<head>")).unwrap();
            r.headers_mut().insert(k, HeaderValue::from_static(v));
            let r = inject_keys(r, "{}").await;
            assert_eq!(axum::body::to_bytes(r.into_body(), usize::MAX).await.unwrap(), "<head>");
        }
    }
}
