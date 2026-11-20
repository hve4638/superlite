//! LLM 모델 연결 (ticket llm-model-config, 사용자 확정 2026-10-19) — 사용자가 정한 OpenAI 호환 Chat Completions 끝점
//! 하나에 이 relay 가 요청한다. 주소·모델 이름은 settings.json 의 `llm` 칸(비밀 아님, 프론트 model/settings 스키마), API 키는
//! 이 머신(relay 가 도는 사용자 PC, 웹 모드는 superlite 서버)의 OS 자격 증명 저장소에 둔다. 저장소가 없으면(헤드리스 linux)
//! 파일에 쓰지 않고 이 프로세스 메모리에만 둔다 — relay 가 다시 뜨면 지워진다 (사용자 결정: 평문 파일 금지).
//!
//! 키는 어느 응답에도 실리지 않는다 — 프론트·플러그인은 저장 여부만 본다. 요청 주소도 요청자가 아니라 settings.json 에서
//! 읽는다 (창에서 도는 플러그인이 다른 주소로 키를 보내게 할 수 없다). 원격 세션도 요청은 이 relay 가 보내므로 키가 원격
//! 머신에 가지 않는다. 스트리밍 없음 — 응답이 다 오면 공급자 JSON 을 그대로 돌려준다.

use std::sync::Mutex;
use std::time::Duration;

use serde_json::value::RawValue;
use serde_json::{json, Value};

/// 키체인 service 이름 — 채널별 분리 (gitcred 와 같은 규칙)
fn service() -> String {
    format!("{}-llm", superlite_common::SLUG)
}
const ACCOUNT: &str = "api-key";

/// 키체인이 없을 때의 자리 — 이 프로세스가 끝나면 사라진다
static MEMORY: Mutex<Option<String>> = Mutex::new(None);

fn entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(&service(), ACCOUNT).map_err(|e| e.to_string())
}

/// 키체인 사용 가능 여부 — 조회가 값이나 NoEntry 면 있는 것, 플랫폼 오류면 없는 것 (gitcred 와 같은 판정)
fn keychain_get() -> Result<Option<String>, ()> {
    match entry().map_err(|_| ())?.get_password() {
        Ok(s) => Ok(Some(s)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err(()),
    }
}

fn key() -> Option<String> {
    if let Some(k) = MEMORY.lock().unwrap().clone() {
        return Some(k);
    }
    keychain_get().ok().flatten()
}

/// GET /llm/key — {keychain: 저장소 사용 가능, stored: "keychain"|"memory"|null}. 키 원문은 없다
pub(crate) async fn status() -> Value {
    tokio::task::spawn_blocking(|| {
        let kc = keychain_get();
        let stored = if MEMORY.lock().unwrap().is_some() {
            json!("memory")
        } else if matches!(kc, Ok(Some(_))) {
            json!("keychain")
        } else {
            Value::Null
        };
        json!({"keychain": kc.is_ok(), "stored": stored})
    })
    .await
    .unwrap_or_else(|e| json!({"keychain": false, "stored": null, "error": e.to_string()}))
}

/// 키 저장 — 키체인에 먼저, 실패하면 메모리에. 빈 키는 지우기
pub(crate) async fn set_key(secret: String) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || {
        let secret = secret.trim().to_string();
        if secret.is_empty() {
            return delete_key_blocking().map(|_| json!({"stored": null}));
        }
        let in_keychain = entry().and_then(|e| e.set_password(&secret).map_err(|e| e.to_string())).is_ok();
        *MEMORY.lock().unwrap() = (!in_keychain).then_some(secret);
        Ok(json!({"stored": if in_keychain { "keychain" } else { "memory" }}))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn delete_key_blocking() -> Result<(), String> {
    *MEMORY.lock().unwrap() = None;
    if let Ok(e) = entry() {
        let _ = e.delete_credential();
    }
    Ok(())
}

pub(crate) async fn delete_key() -> Result<(), String> {
    tokio::task::spawn_blocking(delete_key_blocking).await.map_err(|e| e.to_string())?
}

/// settings.json 의 llm.url·llm.model — 주소 끝이 /chat/completions 가 아니면 붙인다 (사용자는 보통 `.../v1` 까지 적는다)
fn target(settings: &str) -> Result<(String, String), String> {
    let v: Value = serde_json::from_str(if settings.trim().is_empty() { "{}" } else { settings }).map_err(|e| format!("settings.json: {e}"))?;
    let url = v.pointer("/llm/url").and_then(Value::as_str).unwrap_or("").trim().trim_end_matches('/');
    let model = v.pointer("/llm/model").and_then(Value::as_str).unwrap_or("").trim();
    if url.is_empty() {
        return Err("LLM URL is not set (Settings › AI Model)".into());
    }
    if model.is_empty() {
        return Err("LLM model is not set (Settings › AI Model)".into());
    }
    let url = if url.ends_with("/chat/completions") { url.to_string() } else { format!("{url}/chat/completions") };
    Ok((url, model.to_string()))
}

/// /llm/chat 본문에서 읽는 칸 — 본문을 그대로 넘기지 않는다: 요청자가 model 을 비싼 모델로 바꾸거나 stream·n 으로 응답 처리와 요금을
/// 바꿀 수 있다 (ticket llm-output-options)
struct Request {
    messages: Value,
    /// JSON Schema 객체의 원문 — 창이 엄격 규칙(additionalProperties·required)을 채워 보낸다. Value 로 풀면 칸 이름이 정렬되는데
    /// 칸 순서는 모델이 답을 쓰는 순서라 그대로 옮긴다
    schema: Option<Box<RawValue>>,
    max_tokens: Option<u64>,
}

/// 본문 {messages, schema?, maxTokens?} 검사 — schema 는 객체, maxTokens 는 양의 정수. null 은 없는 것과 같다
fn parse_request(body: &str) -> Result<Request, String> {
    #[derive(serde::Deserialize)]
    struct Body<'a> {
        messages: Option<Value>,
        #[serde(borrow, default)]
        schema: Option<&'a RawValue>,
        #[serde(rename = "maxTokens", default)]
        max_tokens: Option<Value>,
    }
    let b: Body = serde_json::from_str(body).map_err(|e| format!("body: {e}"))?;
    let messages = b.messages.filter(Value::is_array).ok_or("messages array required")?;
    let schema = match b.schema {
        None => None,
        Some(r) if r.get().trim_start().starts_with('{') => Some(r.to_owned()),
        Some(_) => return Err("schema must be a JSON Schema object".into()),
    };
    let max_tokens = b.max_tokens.map(|v| v.as_u64().filter(|n| *n > 0).ok_or("maxTokens must be a positive integer")).transpose()?;
    Ok(Request { messages, schema, max_tokens })
}

/// 공급자에게 보내는 본문 — token_field 는 max_tokens 또는 (거부된 뒤) max_completion_tokens
fn payload(model: &str, req: &Request, token_field: &str) -> String {
    #[derive(serde::Serialize)]
    struct Named<'a> {
        name: &'static str,
        schema: &'a RawValue,
        strict: bool,
    }
    #[derive(serde::Serialize)]
    struct Format<'a> {
        r#type: &'static str,
        json_schema: Named<'a>,
    }
    #[derive(serde::Serialize)]
    struct Payload<'a> {
        model: &'a str,
        messages: &'a Value,
        #[serde(skip_serializing_if = "Option::is_none")]
        response_format: Option<Format<'a>>,
        #[serde(flatten)]
        tokens: serde_json::Map<String, Value>,
    }
    let response_format = req.schema.as_deref().map(|schema| Format { r#type: "json_schema", json_schema: Named { name: "output", schema, strict: true } });
    let tokens = req.max_tokens.map(|n| (token_field.to_string(), json!(n))).into_iter().collect();
    serde_json::to_string(&Payload { model, messages: &req.messages, response_format, tokens }).expect("payload serializes")
}

/// 처음부터 max_completion_tokens 를 보내는 곳 — 그 칸을 쓰는 것이 명백한 주소만 (사용자 결정 2026-11-20). 나머지는 max_tokens 를 먼저
/// 보낸다: Ollama 등은 max_completion_tokens 를 조용히 무시해서 상한이 말없이 빠진다
const MAX_COMPLETION_TOKENS_HOSTS: &[&str] = &["api.openai.com"];

fn first_token_field(url: &str) -> &'static str {
    let host = reqwest::Url::parse(url).ok().and_then(|u| u.host_str().map(str::to_ascii_lowercase));
    if host.is_some_and(|h| MAX_COMPLETION_TOKENS_HOSTS.contains(&h.as_str())) { "max_completion_tokens" } else { "max_tokens" }
}

/// max_tokens 때문에 거부된 것이 확실한가 — 400 이고 오류 글에 두 이름이 다 있다 (OpenAI: "Unsupported parameter: 'max_tokens' ...
/// Use 'max_completion_tokens' instead."). `max_tokens must be <= 8192` 같은 값 오류는 아니다 — 그때 다시 보내면 max_completion_tokens 를
/// 무시하는 서비스에서 상한이 말없이 빠진다 (사용자 결정 2026-11-20)
fn rejects_max_tokens(status: u16, text: &str) -> bool {
    status == 400 && text.contains("max_tokens") && text.contains("max_completion_tokens")
}

/// POST /llm/chat 본문 {messages, schema?, maxTokens?} → 공급자 응답 JSON. Err 는 (상태 코드, 사람이 읽는 사유)
pub(crate) async fn chat(body: &str) -> Result<Value, (u16, String)> {
    let req = parse_request(body).map_err(|e| (400, e))?;
    let settings = crate::conf::read_settings().map_err(|e| (500, e))?;
    let (url, model) = target(&settings).map_err(|e| (400, e))?;
    let key = tokio::task::spawn_blocking(key).await.map_err(|e| (500, e.to_string()))?;
    send(&url, &model, key.as_deref(), &req).await
}

async fn send(url: &str, model: &str, key: Option<&str>, req: &Request) -> Result<Value, (u16, String)> {
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(30))
        .timeout(Duration::from_secs(300))
        .user_agent(concat!("superlite/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| (500, e.to_string()))?;
    let mut token_field = first_token_field(url);
    loop {
        let mut rb = client.post(url).header("content-type", "application/json").body(payload(model, req, token_field));
        // 키 없이도 보낸다 — 인증 없는 로컬 서버(Ollama 등)
        if let Some(k) = key {
            rb = rb.bearer_auth(k);
        }
        let res = rb.send().await.map_err(|e| (502, format!("{url}: {e}")))?;
        let status = res.status();
        let text = res.text().await.map_err(|e| (502, format!("{url}: {e}")))?;
        if req.max_tokens.is_some() && token_field == "max_tokens" && rejects_max_tokens(status.as_u16(), &text) {
            // 한 번만 — 거부된 요청은 답을 만들지 않으므로 보통 요금이 나가지 않는다
            token_field = "max_completion_tokens";
            continue;
        }
        if !status.is_success() {
            let snippet: String = text.chars().take(500).collect();
            return Err((502, format!("{url}: {status} {snippet}")));
        }
        return serde_json::from_str(&text).map_err(|e| (502, format!("{url}: response is not JSON: {e}")));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn target_appends_path() {
        assert_eq!(
            target(r#"{"llm":{"url":"https://api.openai.com/v1/","model":"m"}}"#).unwrap(),
            ("https://api.openai.com/v1/chat/completions".into(), "m".into())
        );
        assert_eq!(target(r#"{"llm":{"url":"http://x/chat/completions","model":"m"}}"#).unwrap().0, "http://x/chat/completions");
        assert!(target("{}").is_err());
        assert!(target(r#"{"llm":{"url":"http://x"}}"#).is_err());
    }

    #[test]
    fn request_fields() {
        let r = parse_request(r#"{"messages":[],"schema":{"type":"object"},"maxTokens":200,"model":"x","stream":true}"#).unwrap();
        let p: Value = serde_json::from_str(&payload("m", &r, "max_tokens")).unwrap();
        // 본문의 model·stream 은 옮기지 않는다
        assert_eq!(
            p,
            json!({"model":"m","messages":[],"max_tokens":200,
                "response_format":{"type":"json_schema","json_schema":{"name":"output","schema":{"type":"object"},"strict":true}}})
        );
        let p: Value = serde_json::from_str(&payload("m", &r, "max_completion_tokens")).unwrap();
        assert_eq!(p["max_completion_tokens"], 200);
        assert!(p.get("max_tokens").is_none());
        let plain = parse_request(r#"{"messages":[],"schema":null,"maxTokens":null}"#).unwrap();
        assert_eq!(payload("m", &plain, "max_tokens"), r#"{"model":"m","messages":[]}"#);
        // 칸 순서는 보낸 그대로
        let r = parse_request(r#"{"messages":[],"schema":{"type":"object","properties":{"zeta":{},"alpha":{}}}}"#).unwrap();
        let p = payload("m", &r, "max_tokens");
        assert!(p.find("zeta").unwrap() < p.find("alpha").unwrap(), "{p}");
        for bad in [r#"{"messages":[],"schema":"{}"}"#, r#"{"messages":[],"schema":[1]}"#, r#"{"messages":[],"maxTokens":0}"#, r#"{"messages":[],"maxTokens":1.5}"#, r#"{"messages":[],"maxTokens":"9"}"#, r#"{}"#] {
            assert!(parse_request(bad).is_err(), "{bad}");
        }
    }

    /// 가짜 끝점 — 요청마다 (상태, 본문) 을 차례로 답하고, 받은 본문을 돌려준다
    async fn fake(replies: Vec<(u16, &'static str)>) -> (String, tokio::task::JoinHandle<Vec<Value>>) {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/v1/chat/completions", l.local_addr().unwrap());
        let h = tokio::spawn(async move {
            let mut got = vec![];
            for (status, body) in replies {
                let (mut s, _) = l.accept().await.unwrap();
                let mut buf = vec![];
                let mut chunk = [0u8; 4096];
                let req = loop {
                    let n = s.read(&mut chunk).await.unwrap();
                    buf.extend_from_slice(&chunk[..n]);
                    let text = String::from_utf8_lossy(&buf).to_string();
                    if let Some(i) = text.find("\r\n\r\n") {
                        let len: usize = text[..i].lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap())).unwrap_or(0);
                        if buf.len() >= i + 4 + len {
                            break text[i + 4..].to_string();
                        }
                    }
                };
                got.push(serde_json::from_str(&req).unwrap());
                let res = format!("HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
                s.write_all(res.as_bytes()).await.unwrap();
            }
            got
        });
        (url, h)
    }

    const OK: &str = r#"{"choices":[{"message":{"content":"hi"},"finish_reason":"stop"}]}"#;

    #[tokio::test]
    async fn retries_with_max_completion_tokens_once() {
        let rejected = r#"{"error":{"message":"Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead."}}"#;
        let (url, h) = fake(vec![(400, rejected), (200, OK)]).await;
        let req = parse_request(r#"{"messages":[{"role":"user","content":"q"}],"maxTokens":50}"#).unwrap();
        assert_eq!(send(&url, "m", None, &req).await.unwrap()["choices"][0]["message"]["content"], "hi");
        let got = h.await.unwrap();
        assert_eq!(got[0]["max_tokens"], 50);
        assert_eq!(got[1]["max_completion_tokens"], 50);
        assert!(got[1].get("max_tokens").is_none());
    }

    #[tokio::test]
    async fn value_error_is_not_retried() {
        // 상한 값이 틀렸다는 오류 — 다른 이름으로 다시 보내면 상한이 빠질 수 있다
        let (url, h) = fake(vec![(400, r#"{"error":"max_tokens must be <= 8192"}"#)]).await;
        let req = parse_request(r#"{"messages":[],"maxTokens":99999}"#).unwrap();
        let (code, msg) = send(&url, "m", None, &req).await.unwrap_err();
        assert_eq!(code, 502);
        assert!(msg.contains("400") && msg.contains("max_tokens must be <= 8192"), "{msg}");
        assert_eq!(h.await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn second_rejection_is_an_error() {
        let rejected = r#"{"error":"Use max_completion_tokens, not max_tokens"}"#;
        let (url, h) = fake(vec![(400, rejected), (400, rejected)]).await;
        let req = parse_request(r#"{"messages":[],"maxTokens":50}"#).unwrap();
        assert!(send(&url, "m", None, &req).await.is_err());
        assert_eq!(h.await.unwrap().len(), 2);
    }

    #[test]
    fn listed_hosts_start_with_max_completion_tokens() {
        assert_eq!(first_token_field("https://api.openai.com/v1/chat/completions"), "max_completion_tokens");
        assert_eq!(first_token_field("https://API.OpenAI.com/v1/chat/completions"), "max_completion_tokens");
        assert_eq!(first_token_field("https://openrouter.ai/api/v1/chat/completions"), "max_tokens");
        assert_eq!(first_token_field("http://127.0.0.1:11434/v1/chat/completions"), "max_tokens");
        assert_eq!(first_token_field("https://api.openai.com.evil.example/v1/chat/completions"), "max_tokens");
    }

    #[tokio::test]
    async fn no_retry_without_max_tokens_or_other_errors() {
        // maxTokens 를 안 보냈으면 오류 글에 max_tokens 가 있어도 다시 보내지 않는다
        let (url, h) = fake(vec![(400, r#"{"error":"max_tokens"}"#)]).await;
        let req = parse_request(r#"{"messages":[]}"#).unwrap();
        assert!(send(&url, "m", None, &req).await.is_err());
        assert_eq!(h.await.unwrap().len(), 1);
        // 다른 400 은 그대로 오류
        let (url, h) = fake(vec![(400, r#"{"error":"invalid schema"}"#)]).await;
        let req = parse_request(r#"{"messages":[],"maxTokens":5,"schema":{"type":"object"}}"#).unwrap();
        let (_, msg) = send(&url, "m", Some("k"), &req).await.unwrap_err();
        assert!(msg.contains("invalid schema"), "{msg}");
        let got = h.await.unwrap();
        assert_eq!(got[0]["response_format"]["json_schema"]["strict"], true);
    }
}
