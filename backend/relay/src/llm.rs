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

/// POST /llm/chat 본문 {messages} → 공급자 응답 JSON. Err 는 (상태 코드, 사람이 읽는 사유)
pub(crate) async fn chat(body: &str) -> Result<Value, (u16, String)> {
    let req: Value = serde_json::from_str(body).map_err(|e| (400, format!("body: {e}")))?;
    let messages = req.get("messages").filter(|m| m.is_array()).ok_or((400, "messages array required".to_string()))?;
    let settings = crate::conf::read_settings().map_err(|e| (500, e))?;
    let (url, model) = target(&settings).map_err(|e| (400, e))?;
    let key = tokio::task::spawn_blocking(key).await.map_err(|e| (500, e.to_string()))?;
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(30))
        .timeout(Duration::from_secs(300))
        .user_agent(concat!("superlite/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| (500, e.to_string()))?;
    let payload = json!({"model": model, "messages": messages}).to_string();
    let mut rb = client.post(&url).header("content-type", "application/json").body(payload);
    // 키 없이도 보낸다 — 인증 없는 로컬 서버(Ollama 등)
    if let Some(k) = key {
        rb = rb.bearer_auth(k);
    }
    let res = rb.send().await.map_err(|e| (502, format!("{url}: {e}")))?;
    let status = res.status();
    let text = res.text().await.map_err(|e| (502, format!("{url}: {e}")))?;
    if !status.is_success() {
        let snippet: String = text.chars().take(500).collect();
        return Err((502, format!("{url}: {status} {snippet}")));
    }
    serde_json::from_str(&text).map_err(|e| (502, format!("{url}: response is not JSON: {e}")))
}

#[cfg(test)]
mod tests {
    use super::target;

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
}
