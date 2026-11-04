//! ssh 비밀번호 영속 저장 (ticket ssh-password-store, 사용자 결정 2026-11-02) — askpass 의 relay 메모리 기억을 앱 재시작 너머로
//! 잇는다. 값은 OS 자격 증명 저장소(keyring: Windows 자격 증명 관리자·macOS Keychain·Linux Secret Service)에 고정 키 AES-GCM
//! 으로 암호화해 둔다. 고정 키라 superlite 를 노리고 실행 파일을 분석하면 풀린다 — 막으려는 것은 저장소를 통째로 덤프하는 기계적
//! 수집 도구가 평문을 얻는 경우뿐이다. 저장소는 항목 나열을 지원하지 않아 목록(원격, 질문 문구, 저장 시각)은
//! config_dir/ssh-passwords.json 에 따로 둔다 (gitcred 와 같다, 비밀번호는 넣지 않는다).
//!
//! 앱(SessionRoots::Registry)만 enable 한다 — 웹 서빙은 서버에 저장소가 대개 없어 메모리 기억뿐이다. 저장소를 못 쓰면 저장을
//! 건너뛰고 메모리 기억만 남는다 (gitcred 와 달리 파일로 강등하지 않는다).

use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use aes_gcm::aead::Aead;
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

/// AES 키 원문 (사용자 결정: "superlite" + 임의 숫자의 고정 문자열)
const KEY_TEXT: &str = "superlite8361";
const NONCE_LEN: usize = 12;

#[derive(Serialize, Deserialize, Clone)]
struct Item {
    host: String,
    prompt: String,
    #[serde(rename = "savedAt")]
    saved_at: u64,
}

/// 목록 — enable 전에는 비어 있어 모든 함수가 아무 일도 하지 않는다
static INDEX: OnceLock<Mutex<Vec<Item>>> = OnceLock::new();

/// 앱 기동 때 한 번 — 저장소 값은 쓸 때 읽는다 (잠긴 저장소가 기동을 막지 않게)
pub(crate) fn enable() {
    let _ = INDEX.set(Mutex::new(load_index()));
}

fn path() -> Option<PathBuf> {
    superlite_common::config_dir().map(|d| d.join("ssh-passwords.json"))
}

#[cfg(not(test))]
fn load_index() -> Vec<Item> {
    path().and_then(|p| std::fs::read(p).ok()).and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

#[cfg(not(test))]
fn save_index(items: &[Item]) {
    let Some(p) = path() else { return };
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    match serde_json::to_vec_pretty(items) {
        Ok(body) => {
            if let Err(e) = std::fs::write(&p, body) {
                eprintln!("backend: ssh-passwords.json 저장 실패: {e}");
            }
        }
        Err(e) => eprintln!("backend: ssh-passwords.json 직렬화 실패: {e}"),
    }
}

#[cfg(test)]
fn load_index() -> Vec<Item> {
    let _ = path;
    Vec::new()
}

#[cfg(test)]
fn save_index(_: &[Item]) {}

fn account(host: &str, prompt: &str) -> String {
    format!("{host}|{}", prompt.trim())
}

#[cfg(not(test))]
mod store {
    fn entry(account: &str) -> keyring::Result<keyring::Entry> {
        keyring::Entry::new(&format!("{}-ssh", superlite_common::SLUG), account)
    }
    /// Ok(None) = 항목 없음, Err = 저장소를 못 씀
    pub fn get(account: &str) -> Result<Option<String>, String> {
        match entry(account).and_then(|e| e.get_password()) {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }
    pub fn set(account: &str, value: &str) -> Result<(), String> {
        entry(account).and_then(|e| e.set_password(value)).map_err(|e| e.to_string())
    }
    pub fn delete(account: &str) -> Result<(), String> {
        match entry(account).and_then(|e| e.delete_credential()) {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

/// 테스트는 실제 저장소 대신 메모리 — keyring mock 은 Entry 마다 따로라 다시 읽기를 시험할 수 없다
#[cfg(test)]
mod store {
    use std::collections::HashMap;
    use std::sync::Mutex;
    pub static MEM: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);
    pub fn get(account: &str) -> Result<Option<String>, String> {
        Ok(MEM.lock().unwrap().get_or_insert_with(HashMap::new).get(account).cloned())
    }
    pub fn set(account: &str, value: &str) -> Result<(), String> {
        MEM.lock().unwrap().get_or_insert_with(HashMap::new).insert(account.to_string(), value.to_string());
        Ok(())
    }
    pub fn delete(account: &str) -> Result<(), String> {
        MEM.lock().unwrap().get_or_insert_with(HashMap::new).remove(account);
        Ok(())
    }
}

fn cipher() -> Aes256Gcm {
    Aes256Gcm::new(&Sha256::digest(KEY_TEXT))
}

/// base64(nonce + 암호문 + 태그) — 저장소에 든 값
fn seal(plain: &str) -> Option<String> {
    let mut nonce = [0u8; NONCE_LEN];
    getrandom::fill(&mut nonce).ok()?;
    let ct = cipher().encrypt(Nonce::from_slice(&nonce), plain.as_bytes()).ok()?;
    Some(base64::engine::general_purpose::STANDARD.encode([nonce.as_slice(), &ct].concat()))
}

fn open(sealed: &str) -> Option<String> {
    let raw = base64::engine::general_purpose::STANDARD.decode(sealed).ok()?;
    if raw.len() < NONCE_LEN {
        return None;
    }
    let (nonce, ct) = raw.split_at(NONCE_LEN);
    String::from_utf8(cipher().decrypt(Nonce::from_slice(nonce), ct).ok()?).ok()
}

/// 목록에서 뺀다 — 저장소 항목은 건드리지 않는다
fn drop_item(host: &str, prompt: &str) {
    let Some(index) = INDEX.get() else { return };
    let mut items = index.lock().unwrap();
    let before = items.len();
    items.retain(|i| !(i.host == host && i.prompt == prompt));
    if items.len() != before {
        save_index(&items);
    }
}

/// 저장한 비밀번호가 있는 원격인가 — 창 없는 ssh 도 askpass 를 쓸지 가른다 (askpass::configure)
pub(crate) fn has_host(host: &str) -> bool {
    INDEX.get().is_some_and(|index| index.lock().unwrap().iter().any(|i| i.host == host))
}

/// 저장한 값 — 없으면 None. 저장소에서 지워졌거나 풀리지 않는 값은 목록에서도 뺀다. 저장소를 못 읽는 것은 일시적일 수 있어 둔다
pub(crate) async fn load(host: &str, prompt: &str) -> Option<String> {
    let known = INDEX.get()?.lock().unwrap().iter().any(|i| i.host == host && i.prompt == prompt);
    if !known {
        return None;
    }
    let acct = account(host, prompt);
    let got = tokio::task::spawn_blocking(move || store::get(&acct)).await.ok()?;
    match got {
        Ok(Some(sealed)) => {
            let plain = open(&sealed);
            if plain.is_none() {
                eprintln!("backend: 저장한 ssh 비밀번호를 풀지 못했다: {host}");
                forget(host, prompt).await;
            }
            plain
        }
        Ok(None) => {
            drop_item(host, prompt);
            None
        }
        Err(e) => {
            eprintln!("backend: 자격 증명 저장소 읽기 실패: {e}");
            None
        }
    }
}

/// 저장 — 같은 항목은 덮는다. 저장소를 못 쓰면 로그만 남긴다 (메모리 기억은 askpass 에 그대로 있다)
pub(crate) async fn save(host: &str, prompt: &str, secret: &str) {
    if INDEX.get().is_none() {
        return;
    }
    let Some(sealed) = seal(secret) else { return };
    let acct = account(host, prompt);
    let res = tokio::task::spawn_blocking(move || store::set(&acct, &sealed)).await;
    if let Err(e) = res.map_err(|e| e.to_string()).and_then(|r| r) {
        eprintln!("backend: 자격 증명 저장소 쓰기 실패: {e}");
        return;
    }
    let saved_at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let Some(index) = INDEX.get() else { return };
    let mut items = index.lock().unwrap();
    items.retain(|i| !(i.host == host && i.prompt == prompt));
    items.push(Item { host: host.to_string(), prompt: prompt.to_string(), saved_at });
    save_index(&items);
}

/// 저장소·목록에서 지운다 — 저장한 값이 틀렸을 때 (askpass 의 retry)
pub(crate) async fn forget(host: &str, prompt: &str) {
    if INDEX.get().is_none() {
        return;
    }
    let acct = account(host, prompt);
    let res = tokio::task::spawn_blocking(move || store::delete(&acct)).await;
    if let Err(e) = res.map_err(|e| e.to_string()).and_then(|r| r) {
        eprintln!("backend: 자격 증명 저장소 지우기 실패: {e}");
    }
    drop_item(host, prompt);
}

/// `user@host's password:` 의 사용자 이름 — 키 암호 질문에는 없다
fn user_of(prompt: &str) -> Option<&str> {
    Some(prompt.trim().strip_suffix("'s password:")?.split_once('@')?.0)
}

/// GET 목록 — {items:[{host, prompt, user?, savedAt}]} (비밀번호 없음). 자격 증명 관리자에서 직접 지운 항목은 여기서 맞춘다
pub(crate) async fn list() -> Value {
    let Some(index) = INDEX.get() else { return json!({"items": []}) };
    let items = index.lock().unwrap().clone();
    let checks = tokio::task::spawn_blocking(move || {
        items.into_iter().map(|i| { let gone = matches!(store::get(&account(&i.host, &i.prompt)), Ok(None)); (i, gone) }).collect::<Vec<_>>()
    })
    .await
    .unwrap_or_default();
    let mut out = Vec::new();
    for (i, gone) in checks {
        if gone {
            drop_item(&i.host, &i.prompt);
            crate::askpass::forget_cached(&i.host, &i.prompt);
        } else {
            out.push(json!({"host": i.host, "prompt": i.prompt, "user": user_of(&i.prompt), "savedAt": i.saved_at}));
        }
    }
    json!({"items": out})
}

/// 앱에서 지우기 — 저장소·목록·메모리 기억 모두. 다음 접속은 다시 묻는다
pub(crate) async fn delete(host: &str, prompt: &str) {
    forget(host, prompt).await;
    crate::askpass::forget_cached(host, prompt);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seal_round_trip_hides_plain() {
        let s = seal("pässword").unwrap();
        assert!(!s.contains("pässword"));
        assert_ne!(seal("pässword").unwrap(), s, "nonce 가 매번 달라야 한다");
        assert_eq!(open(&s).as_deref(), Some("pässword"));
        assert_eq!(open("not base64!"), None);
        assert_eq!(open("AAAA"), None);
    }

    #[test]
    fn user_from_prompt() {
        assert_eq!(user_of("aicvs@163.152.236.107's password: "), Some("aicvs"));
        assert_eq!(user_of("Enter passphrase for key '/k': "), None);
    }

    #[tokio::test]
    async fn save_load_forget_and_external_delete() {
        enable();
        let (h, p) = ("sp-h1", "u@sp-h1's password: ");
        assert!(!has_host(h));
        assert_eq!(load(h, p).await, None);
        save(h, p, "pw1").await;
        assert!(has_host(h));
        // 저장소에는 평문이 없다
        assert!(!store::get(&account(h, p)).unwrap().unwrap().contains("pw1"));
        assert_eq!(load(h, p).await.as_deref(), Some("pw1"));
        // 덮어쓰기 — 항목은 하나
        save(h, p, "pw2").await;
        assert_eq!(load(h, p).await.as_deref(), Some("pw2"));
        let row = |v: &Value| v["items"].as_array().unwrap().iter().filter(|i| i["host"] == h).cloned().collect::<Vec<_>>();
        let rows = row(&list().await);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["user"], "u");
        assert!(rows[0].get("secret").is_none());
        // 자격 증명 관리자에서 직접 지움 → 목록이 맞춘다
        store::delete(&account(h, p)).unwrap();
        assert!(row(&list().await).is_empty());
        assert!(!has_host(h));
        // 앱에서 지우기
        save(h, p, "pw3").await;
        delete(h, p).await;
        assert!(!has_host(h));
        assert_eq!(load(h, p).await, None);
    }

    /// 풀리지 않는 값은 없는 것으로 치고 치운다
    #[tokio::test]
    async fn corrupt_value_is_dropped() {
        enable();
        let (h, p) = ("sp-h2", "u@sp-h2's password: ");
        save(h, p, "pw").await;
        store::set(&account(h, p), "garbage").unwrap();
        assert_eq!(load(h, p).await, None);
        assert!(!has_host(h));
    }
}
