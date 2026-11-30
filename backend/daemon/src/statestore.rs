//! 상태 보관소 (statestore, ticket card-ledger-daemon — 사용자 결정 2026-09-30). 본 데몬과 별개의 프로세스(`--statestore`
//! 모드)로, 본 데몬이 교체되어도 남아야 하는 상태를 파일에 보관한다. 본 데몬은 빌드마다 주소가 갈려(build_id) 자주 교체되므로
//! 그 메모리에 둔 것은 이어지지 않는다. 주소는 채널별 고정(common statestore_path)이라 옛·새 빌드의 본 데몬이 모두 이 하나에
//! 요청한다 — 쓰는 쪽이 하나라 동시 쓰기 충돌이 없다.
//!
//! 넣는 기준: 이 호스트에서, 본 데몬 교체 뒤에도 남아야 하고, 다른 곳에 원본이 없는 상태만. 터미널·서비스의 실행 상태(tmux 가
//! 원본)는 넣지 않는다. 지금은 `cards` 구획(보존 card·deck)뿐이다. 보관소는 kind 를 해석하지 않고 tmux·서비스 모듈을 모른다 —
//! 부작용(tmux 세션 종료, 종속 서비스 release)은 본 데몬(store 모듈)이 한다.
//!
//! 저장: JSON 파일 + `schema`. 쓰기는 임시 파일 + fsync + rename. 요청은 메모리에만 적용하고 바로 응답·알림한다 — 파일은
//! 쓰기 작업 하나가 따로 쓴다 (모아 쓰기: 쓰는 동안 온 변경은 끝난 뒤 최신 상태로 한 번 더). 디스크가 요청 경로에 없어 프런트가
//! 기다리지 않는다 (사용자 결정 2026-10-01). 위험 구간은 쓰기 한 번의 시간이다 — 보관소가 그 사이에 죽으면 그 변경을 잃는다.
//! 인계·유휴 종료는 쓰기를 마친 뒤 주소를 놓는다. 쓰기 실패는 로그를 남기고 1초 뒤 다시 쓴다 (메모리가 원본이다).
//! 파일 전체를 Value 로 들고 고치므로 이 버전이 모르는 필드·구획은
//! 그대로 보존된다 (필드 추가 위주의 하위 호환). schema 가 이 버전보다 크면 뜨지 않는다 (옛 버전이 새 파일을 망치지 않게).
//!
//! 프로토콜: 줄 단위 JSON. 요청 `{id, method, params}` → `{id, result}` | `{id, error}`, 알림 `{event, root, …}`. 계약은
//! ws docs/ticket/card-ledger-daemon/PROTOCOL.md. 하위 호환을 지킨다 — 아직 살아 있는 옛 본 데몬의 요청도 받는다.
//!
//! 인계: 새 버전이 뜨면 고정 주소의 옛 보관소에 hello 로 버전을 묻고, 자기가 더 새것이면 handoff 를 보낸다. 옛것은 쓰기를
//! 멈추고(파일은 요청마다 이미 확정돼 있다) 응답 뒤 주소·락을 놓고 끝난다. 새것이 락을 쥐고 파일을 읽어 migration 한다.
//! 자기가 같거나 더 옛것이면 물러난다 (옛 빌드 재실행이 새 보관소를 밀어내지 않는다).
//!
//! 수명: 연결이 0 인 채 IDLE 이 지나면 끝난다. 상태는 파일에 있고 메모리에만 둔 것(각 프런트가 연 deck)은 연결과 함께
//! 사라지는 값이라 잃는 것이 없다 — 워크트리별 데모 보관소가 쌓이지 않는다.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Map, Value};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};

use crate::{err, log_line};

/// 프로토콜 번호 — 하위 호환이 깨질 때만 올린다 (지금까지 없다)
pub(crate) const PROTO: u64 = 1;
/// 보관소 구현 버전 — 인계 판정. 보관소의 동작·스키마를 바꾸면 올린다 (2: card name·deckUpdate — ticket deck-unify-all-tabs,
/// 3: card closeRequested — ticket card-close-request-style, 4: card pinned — ticket card-group-demo-review,
/// 5: card owner·group 경로 — ticket card-group-anonymous-nested)
pub(crate) const VERSION: u64 = 5;
/// 파일 스키마 버전
const SCHEMA: u64 = 1;
/// 연결 0 으로 버티는 시간 — 본 데몬 교체 사이의 틈은 파일이 잇는다
const IDLE: Duration = Duration::from_secs(10);

#[cfg(unix)]
pub(crate) type Stream = tokio::net::UnixStream;
#[cfg(windows)]
pub(crate) type Stream = tokio::net::windows::named_pipe::NamedPipeClient;

pub(crate) async fn connect(sock: &Path) -> std::io::Result<Stream> {
    #[cfg(unix)]
    return Stream::connect(sock).await;
    #[cfg(windows)]
    return tokio::net::windows::named_pipe::ClientOptions::new().open(sock.as_os_str());
}

// ---------------------------------------------------------------- 모델

/// 파일 내용 한 벌 — `{schema, cards: {nextId, roots: {<root>: {rev, decks: [{key, name, cards: [id], multi?, unlinked?}], cards: {id:
/// {kind, desc, deck, group, name?, closeRequested?, pinned?, owner?}}, state: {id: {key: value}}}}}}`. deck 의 multi·unlinked 와 card 의 name 은 VERSION 2,
/// card 의 closeRequested 는 VERSION 3, pinned 는 VERSION 4, owner 는 VERSION 5 에서 더한 칸이라 없으면 false·null 이다 (스키마는 그대로 — 옛 파일을 그대로 읽는다). deck 열쇠(`d<n>`)와 card id(`c<n>`)는 nextId 하나에서 나와 파일
/// 전체에서 유일하다 (card id 는 서비스 owner 라 root 가 달라도 겹치면 안 된다)
pub(crate) struct Store {
    path: PathBuf,
    file: Value,
}

/// 임시 파일에 쓰고 fsync 한 뒤 rename, 그다음 폴더를 fsync — 프로세스가 죽든 전원이 나가든 파일은 옛것이거나 새것이다.
/// 블로킹 IO 라 쓰기 작업(writer)이 spawn_blocking 으로 부른다. Windows 는 폴더를 열 수 없어 폴더 fsync 를 건너뛴다
fn write_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let dir = path.parent().filter(|d| !d.as_os_str().is_empty());
    if let Some(dir) = dir {
        std::fs::create_dir_all(dir).map_err(err)?;
    }
    let tmp = path.with_extension("json.tmp");
    let mut f = std::fs::File::create(&tmp).map_err(err)?;
    f.write_all(bytes).map_err(err)?;
    f.sync_all().map_err(err)?;
    drop(f);
    std::fs::rename(&tmp, path).map_err(err)?;
    #[cfg(unix)]
    if let Some(dir) = dir {
        std::fs::File::open(dir).and_then(|d| d.sync_all()).map_err(err)?;
    }
    Ok(())
}

/// 옛 스키마를 지금 것으로 올린다. 스키마 1 이 첫 버전이라 아직 단계가 없다 — 올릴 때 `1 => { …; 2 }` 꼴로 단계를 더한다
fn migrate(mut file: Value) -> Result<Value, String> {
    let schema = file["schema"].as_u64().unwrap_or(SCHEMA);
    if schema > SCHEMA {
        return Err(format!("파일 스키마 {schema} 가 이 버전({SCHEMA})보다 새것이다 — 더 새 빌드의 보관소가 쓴 파일"));
    }
    file["schema"] = json!(SCHEMA);
    if !file["cards"].is_object() {
        file["cards"] = json!({});
    }
    if !file["cards"]["roots"].is_object() {
        file["cards"]["roots"] = json!({});
    }
    Ok(file)
}

/// root 한 벌의 모양을 바로잡는다 — 손으로 고친 파일·다른 버전이 쓴 파일에서 칸의 형이 어긋나도 아래 코드의 unwrap 이
/// panic 하지 않게 (panic 은 보관소를 주소를 쥔 채 멈춰 세운다). 형이 틀린 칸은 비운다
fn fix_root(r: &mut Value) {
    if !r.is_object() {
        *r = json!({});
    }
    if !r["rev"].is_u64() {
        r["rev"] = json!(0);
    }
    if !r["decks"].is_array() {
        r["decks"] = json!([]);
    }
    for k in ["cards", "state"] {
        if !r[k].is_object() {
            r[k] = json!({});
        }
    }
    r["decks"].as_array_mut().unwrap().retain(|d| d["key"].is_string());
    for d in r["decks"].as_array_mut().unwrap() {
        if !d["cards"].is_array() {
            d["cards"] = json!([]);
        }
    }
}

fn card_json(id: &str, c: &Value) -> Value {
    json!({"id": id, "kind": c["kind"], "desc": c["desc"], "deck": c["deck"], "group": c["group"], "name": c["name"], "closeRequested": c["closeRequested"] == true, "pinned": c["pinned"] == true, "owner": c["owner"]})
}

// ---- 주인 (와이어 v62, ticket card-group-anonymous-nested, 사용자 결정 2026-11-30) — card 의 owner 는 "이 card 가 그 아래에 묶인 card" 의 id.
//      묶음이라는 객체는 없다: 아래 card 가 없으면 아무것도 아니고, 있으면 창이 주인을 맨 위로 한 묶음으로 그린다. 아래 card 는 늘 주인과
//      같은 그룹이다 — 주인의 group 을 고치면 아래로 내려 적고(regroup), 아래 card 하나의 group 만 고치면 주인에게서 떨어진다.
//      주인이 사라지면 아래 card 는 한 단계 위(주인의 주인, 없으면 맨 바깥)로 풀린다

/// id 의 바로 아래 card 들
fn kids(r: &Value, id: &str) -> Vec<String> {
    r["cards"].as_object().map(|m| m.iter().filter(|(_, c)| c["owner"] == id).map(|(k, _)| k.clone()).collect()).unwrap_or_default()
}

/// id 의 group 을 적고 아래 card 전부에 내려 적는다 — 고친 id 들 (id 자신 포함, 값이 같았어도). 순환은 owner 를 걸 때 막아 여기엔 없다
fn regroup(r: &mut Value, id: &str, group: &Value) -> Vec<String> {
    let mut done = Vec::new();
    let mut todo = vec![id.to_string()];
    while let Some(x) = todo.pop() {
        r["cards"][&x]["group"] = group.clone();
        todo.extend(kids(r, &x));
        done.push(x);
    }
    done
}

/// owner 로 쓸 수 있는가 — 있는 card 이고 id 자신이나 id 의 아래가 아니다 (순환)
fn check_owner(r: &Value, id: &str, owner: &str) -> Result<(), String> {
    if !r["cards"][owner].is_object() {
        return Err(format!("없는 card: {owner}"));
    }
    let mut up = Some(owner.to_string());
    while let Some(x) = up {
        if x == id {
            return Err("card 를 자기 자신이나 자기 아래의 card 아래에 넣을 수 없다".into());
        }
        up = r["cards"][&x]["owner"].as_str().map(str::to_string);
    }
    Ok(())
}

/// 고친 card 들의 알림 + 결과에 실을 {id: group} (본 데몬이 tmux 세션 환경변수에 거울로 적는다)
fn regrouped(root: &str, r: &mut Value, ids: &[String], evs: &mut Vec<Value>) -> Value {
    let mut groups = Map::new();
    for id in ids {
        let card = card_json(id, &r["cards"][id]);
        groups.insert(id.clone(), card["group"].clone());
        evs.push(ev(root, r, json!({"event": "card", "card": card})));
    }
    Value::Object(groups)
}

fn deck_pos(r: &Value, key: &str) -> Option<usize> {
    r["decks"].as_array()?.iter().position(|d| d["key"] == key)
}

/// rev 를 올리고 알림 한 건을 만든다 — rev 가 붙는 알림은 하나마다 +1 이다 (프런트가 건너뜀을 알아챈다)
fn ev(root: &str, r: &mut Value, mut body: Value) -> Value {
    let rev = r["rev"].as_u64().unwrap_or(0) + 1;
    r["rev"] = json!(rev);
    body["root"] = json!(root);
    body["rev"] = json!(rev);
    body
}

/// deck 의 지금 모습 알림 — 비었으면 deck 을 지우고 removed 로 알린다
fn deck_ev(root: &str, r: &mut Value, key: &str) -> Value {
    let Some(i) = deck_pos(r, key) else {
        return ev(root, r, json!({"event": "deck", "deck": {"key": key, "removed": true}}));
    };
    if r["decks"][i]["cards"].as_array().is_none_or(Vec::is_empty) {
        r["decks"].as_array_mut().unwrap().remove(i);
        return ev(root, r, json!({"event": "deck", "deck": {"key": key, "removed": true}}));
    }
    let deck = r["decks"][i].clone();
    ev(root, r, json!({"event": "deck", "deck": deck}))
}

/// card 를 deck 의 index 자리에 둔다 (없는 deck 은 만든다 — 옛 터미널 deck id 도 그대로 열쇠로 들어온다). 다른 deck 에 있었으면
/// 거기서 뺀다. 돌려주는 것은 떠난 deck 의 열쇠
fn place(r: &mut Value, id: &str, deck: &str, index: Option<u64>) -> Option<String> {
    let from = r["cards"][id]["deck"].as_str().map(str::to_string);
    if let Some(i) = from.as_deref().and_then(|f| deck_pos(r, f)) {
        r["decks"][i]["cards"].as_array_mut().unwrap().retain(|c| c != id);
    }
    let i = deck_pos(r, deck).unwrap_or_else(|| {
        let decks = r["decks"].as_array_mut().unwrap();
        decks.push(json!({"key": deck, "name": null, "cards": []}));
        decks.len() - 1
    });
    let cards = r["decks"][i]["cards"].as_array_mut().unwrap();
    let at = index.map_or(cards.len(), |n| (n as usize).min(cards.len()));
    cards.insert(at, json!(id));
    r["cards"][id]["deck"] = json!(deck);
    from.filter(|f| f != deck)
}

/// card 한 장을 지운다 (deck 목록·card·state). 없던 card 면 None
/// card 를 뺀다 — 그 아래 card 들은 한 단계 위(뺀 card 의 주인, 없으면 맨 바깥)로 풀린다. 뺀 card 와 풀린 id 들
fn remove_card(r: &mut Value, id: &str) -> Option<(Value, Vec<String>)> {
    let c = r["cards"].as_object_mut()?.remove(id)?;
    let freed = kids(r, id);
    for k in &freed {
        r["cards"][k]["owner"] = c["owner"].clone();
    }
    if let Some(i) = c["deck"].as_str().and_then(|d| deck_pos(r, d)) {
        r["decks"][i]["cards"].as_array_mut().unwrap().retain(|x| x != id);
    }
    if let Some(s) = r["state"].as_object_mut() {
        s.remove(id);
    }
    Some((card_json(id, &c), freed))
}

fn removed_ev(root: &str, r: &mut Value, card: &Value, reason: &str) -> Value {
    let mut body = json!({"event": "cardRemoved", "card": card["id"], "deck": card["deck"], "cardKind": card["kind"], "reason": reason});
    if let Some(p) = card["desc"]["pluginId"].as_str() {
        body["pluginId"] = json!(p);
    }
    ev(root, r, body)
}

impl Store {
    /// 파일을 읽어 migration 한다. 없으면 빈 보관소. 깨진 파일은 `.corrupt` 로 옮기고 빈 보관소로 시작한다 (자료는 남긴다).
    /// 끝까지 채워지지 않은 빈 deck(deckNew 뒤 card 가 오지 않은 것)은 여기서 걷는다
    pub(crate) fn load(path: &Path) -> Result<Store, String> {
        let file = match std::fs::read(path) {
            Ok(bytes) => match serde_json::from_slice::<Value>(&bytes) {
                Ok(v) if v.is_object() => v,
                _ => {
                    let aside = path.with_extension("json.corrupt");
                    log_line(&format!("statestore: 파일을 해석할 수 없어 {} 로 옮긴다", aside.display()));
                    let _ = std::fs::rename(path, aside);
                    json!({})
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({}),
            Err(e) => return Err(format!("{}: {e}", path.display())),
        };
        let mut file = migrate(file)?;
        for r in file["cards"]["roots"].as_object_mut().unwrap().values_mut() {
            fix_root(r);
            // 끝까지 채워지지 않은 빈 deck 은 걷는다
            r["decks"].as_array_mut().unwrap().retain(|d| d["cards"].as_array().is_some_and(|c| !c.is_empty()));
        }
        Ok(Store { path: path.to_path_buf(), file })
    }


    fn next_id(&mut self, prefix: &str) -> String {
        let n = self.file["cards"]["nextId"].as_u64().unwrap_or(1);
        self.file["cards"]["nextId"] = json!(n + 1);
        format!("{prefix}{n}")
    }

    fn rev(&self, root: &str) -> u64 {
        self.file["cards"]["roots"][root]["rev"].as_u64().unwrap_or(0)
    }

    /// 요청 하나를 적용한다 — (result, 알림들, 파일을 다시 써야 하는가)
    fn apply(&mut self, method: &str, p: &Value) -> Result<(Value, Vec<Value>, bool), String> {
        let root = p["root"].as_str().ok_or("root 없음")?.to_string();
        // root 를 꺼내 고치고 도로 넣는다 (next_id 가 self 를 빌린다)
        let mut r = self.file["cards"]["roots"][&root].take();
        fix_root(&mut r);
        let out = self.apply_root(method, p, &root, &mut r);
        self.file["cards"]["roots"][&root] = r;
        out
    }

    fn apply_root(&mut self, method: &str, p: &Value, root: &str, r: &mut Value) -> Result<(Value, Vec<Value>, bool), String> {
        let mut evs = Vec::new();
        let result = match method {
            "snapshot" => {
                let decks: Vec<&Value> = r["decks"].as_array().unwrap().iter().filter(|d| d["cards"].as_array().is_some_and(|c| !c.is_empty())).collect();
                let cards: Vec<Value> = r["cards"].as_object().unwrap().iter().map(|(id, c)| card_json(id, c)).collect();
                return Ok((json!({"rev": r["rev"], "decks": decks, "cards": cards}), evs, false));
            }
            // 열쇠만 발급하고 빈 deck 을 적어 둔다 (이름을 들고 있어야 한다). 알림은 첫 card 가 올 때 나간다
            "deckNew" => {
                if let Some(key) = p["key"].as_str().filter(|k| deck_pos(r, k).is_some()) {
                    return Ok((json!({"key": key}), evs, false)); // 같은 열쇠의 재시도 — 멱등
                }
                let key = p["key"].as_str().map_or_else(|| self.next_id("d"), str::to_string);
                r["decks"].as_array_mut().unwrap().push(json!({"key": key, "name": p["name"].as_str(), "cards": []}));
                return Ok((json!({"key": key}), evs, true));
            }
            "deckRename" => {
                let key = p["deck"].as_str().ok_or("deck 없음")?;
                let i = deck_pos(r, key).ok_or_else(|| format!("없는 deck: {key}"))?;
                r["decks"][i]["name"] = json!(p["name"].as_str().filter(|n| !n.is_empty()));
                if r["decks"][i]["cards"].as_array().is_some_and(|c| !c.is_empty()) {
                    evs.push(deck_ev(root, r, key));
                }
                json!({})
            }
            // deck 의 표시 상태 — multi(card 를 명시적으로 더한 적이 있다)·unlinked(single 에서 card 이름을 따로 고쳤다). 켜기만 한다 (일방향)
            "deckUpdate" => {
                let key = p["deck"].as_str().ok_or("deck 없음")?;
                let i = deck_pos(r, key).ok_or_else(|| format!("없는 deck: {key}"))?;
                for k in ["multi", "unlinked"] {
                    if p[k] == true {
                        r["decks"][i][k] = json!(true);
                    }
                }
                if r["decks"][i]["cards"].as_array().is_some_and(|c| !c.is_empty()) {
                    evs.push(deck_ev(root, r, key));
                }
                json!({})
            }
            // 등록 (보존 켜기도 이것). 이미 있는 id 면 고쳐 쓴다 — desc·group 은 준 것만, 자리는 deck 이 다르거나 index 를 줬을 때만
            "cardAdd" => {
                let deck = p["deck"].as_str().ok_or("deck 없음")?;
                let c = &p["card"];
                let kind = c["kind"].as_str().ok_or("card.kind 없음")?;
                let (id, known) = match c["id"].as_str() {
                    Some(id) => (id.to_string(), r["cards"][id].is_object()),
                    None => (self.next_id("c"), false),
                };
                let mut left = None;
                let mut touched = vec![id.clone()];
                if known {
                    if !c["desc"].is_null() {
                        r["cards"][&id]["desc"] = c["desc"].clone();
                    }
                    if c.get("group").is_some() {
                        touched = regroup(r, &id, &json!(c["group"].as_str()));
                    }
                    if r["cards"][&id]["deck"] != deck || p["index"].is_u64() {
                        left = place(r, &id, deck, p["index"].as_u64());
                    }
                } else {
                    // 새 card 는 주인과 함께 올 수 있다 (와이어 v62) — 그룹은 주인의 것을 따른다 (준 group 은 무시)
                    let owner = c["owner"].as_str();
                    if let Some(o) = owner {
                        check_owner(r, &id, o)?;
                    }
                    let group = match owner {
                        Some(o) => r["cards"][o]["group"].clone(),
                        None => json!(c["group"].as_str().filter(|g| !g.is_empty())),
                    };
                    let desc = if c["desc"].is_null() { json!({}) } else { c["desc"].clone() };
                    r["cards"][&id] = json!({"kind": kind, "desc": desc, "deck": null, "group": group, "owner": owner});
                    place(r, &id, deck, p["index"].as_u64());
                }
                let groups = regrouped(root, r, &touched, &mut evs);
                if let Some(l) = left {
                    evs.push(deck_ev(root, r, &l));
                }
                evs.push(deck_ev(root, r, deck));
                json!({"id": id, "groups": groups})
            }
            "cardMove" => {
                let id = p["card"].as_str().ok_or("card 없음")?;
                let deck = p["deck"].as_str().ok_or("deck 없음")?;
                if !r["cards"][id].is_object() {
                    return Err(format!("없는 card: {id}"));
                }
                let left = place(r, id, deck, p["index"].as_u64());
                if let Some(l) = left {
                    let card = card_json(id, &r["cards"][id]);
                    evs.push(ev(root, r, json!({"event": "card", "card": card})));
                    evs.push(deck_ev(root, r, &l));
                }
                evs.push(deck_ev(root, r, deck));
                json!({})
            }
            "cardUpdate" => {
                let id = p["card"].as_str().ok_or("card 없음")?;
                if !r["cards"][id].is_object() {
                    return Err(format!("없는 card: {id}"));
                }
                if !p["desc"].is_null() {
                    r["cards"][id]["desc"] = p["desc"].clone();
                }
                // 주인 (와이어 v62) — id 면 그 card 아래로 (그룹도 주인의 것으로), null 이면 떼어 낸다 (그룹은 그대로)
                let mut touched = vec![id.to_string()];
                if let Some(o) = p.get("owner") {
                    match o.as_str() {
                        Some(o) => {
                            check_owner(r, id, o)?;
                            r["cards"][id]["owner"] = json!(o);
                            let group = r["cards"][o]["group"].clone();
                            touched = regroup(r, id, &group);
                        }
                        None => r["cards"][id]["owner"] = Value::Null,
                    }
                } else if p.get("group").is_some() {
                    // 아래 card 는 주인과 같은 그룹이다 — 다른 그룹으로 보내면 주인에게서 떨어진다. 자기 아래 card 는 데리고 간다
                    let group = json!(p["group"].as_str().filter(|g| !g.is_empty()));
                    if r["cards"][id]["group"] != group {
                        r["cards"][id]["owner"] = Value::Null;
                    }
                    touched = regroup(r, id, &group);
                }
                // 표시 이름 — null·빈 값은 해제 (기본 이름을 따른다)
                if p.get("name").is_some() {
                    r["cards"][id]["name"] = json!(p["name"].as_str().filter(|n| !n.is_empty()));
                }
                // 닫기 요청 표시 (와이어 v53, ticket card-close-request-style) — 켜기만 한다. 거부해도 남는다 (사용자 결정 2026-09-13·10-15)
                if p["closeRequested"] == true {
                    r["cards"][id]["closeRequested"] = json!(true);
                }
                // 고정 (와이어 v59, ticket card-group-demo-review) — 자기 그룹의 맨 위에 모인다 (자리 규칙은 창). 켜고 끈다
                if let Some(pinned) = p["pinned"].as_bool() {
                    r["cards"][id]["pinned"] = json!(pinned);
                }
                let groups = regrouped(root, r, &touched, &mut evs);
                json!({"groups": groups})
            }
            // 멱등 — 없던 card 면 removed null 이고 알림도 없다. unpreserve(보존 끄기)는 cardRemoved 를 내지 않는다
            "cardRemove" => {
                let id = p["card"].as_str().ok_or("card 없음")?;
                let reason = p["reason"].as_str().unwrap_or("close");
                let Some((card, freed)) = remove_card(r, id) else {
                    return Ok((json!({"removed": null}), evs, false));
                };
                if reason != "unpreserve" {
                    evs.push(removed_ev(root, r, &card, reason));
                }
                regrouped(root, r, &freed, &mut evs);
                if let Some(d) = card["deck"].as_str() {
                    evs.push(deck_ev(root, r, d));
                }
                json!({"removed": card})
            }
            "deckRemove" => {
                let key = p["deck"].as_str().ok_or("deck 없음")?;
                let ids: Vec<String> = deck_pos(r, key)
                    .and_then(|i| r["decks"][i]["cards"].as_array().cloned())
                    .unwrap_or_default()
                    .iter()
                    .filter_map(|c| c.as_str().map(str::to_string))
                    .collect();
                let mut removed = Vec::new();
                for id in ids {
                    if let Some((card, freed)) = remove_card(r, &id) {
                        evs.push(removed_ev(root, r, &card, "deck-close"));
                        removed.push(card);
                        // 다른 deck 에 있던 아래 card 만 남는다 (같은 deck 의 것은 이어서 빠진다) — 알림은 남은 것에만
                        let left: Vec<String> = freed.into_iter().filter(|k| r["cards"][k]["deck"] != key).collect();
                        regrouped(root, r, &left, &mut evs);
                    }
                }
                if deck_pos(r, key).is_some() {
                    evs.push(deck_ev(root, r, key));
                }
                json!({"removed": removed})
            }
            "stateGet" => {
                let s = &r["state"][p["card"].as_str().ok_or("card 없음")?];
                let out = match p["key"].as_str() {
                    Some(k) => json!({"value": s[k]}),
                    None => json!({"values": if s.is_object() { s.clone() } else { json!({}) }}),
                };
                return Ok((out, evs, false));
            }
            // value null = 삭제. 알림에는 rev 가 없다 (card 목록의 변경이 아니다)
            "stateSet" => {
                let id = p["card"].as_str().ok_or("card 없음")?;
                let key = p["key"].as_str().ok_or("key 없음")?;
                if !r["cards"][id].is_object() {
                    return Err(format!("없는 card: {id}"));
                }
                if !r["state"][id].is_object() {
                    r["state"][id] = Value::Object(Map::new());
                }
                let s = r["state"][id].as_object_mut().unwrap();
                if p["value"].is_null() {
                    s.remove(key);
                } else {
                    s.insert(key.to_string(), p["value"].clone());
                }
                evs.push(json!({"event": "state", "root": root, "card": id, "key": key, "value": p["value"]}));
                json!({})
            }
            _ => return Err(format!("unknown method: {method}")),
        };
        Ok((result, evs, true))
    }
}

// ---------------------------------------------------------------- 프로세스

struct Shared {
    store: Store,
    version: u64,
    /// 구독 — 연결 → (그 연결로 가는 채널, 구독한 root 들)
    subs: HashMap<u64, (UnboundedSender<String>, HashSet<String>)>,
    /// 각 프런트가 연 deck — (연결, 프런트 id) → (root, 열쇠들). 메모리만, 연결이 끊기면 버린다
    open: HashMap<(u64, String), (String, BTreeSet<String>)>,
    /// 인계 중 — 쓰기를 멈췄다. 이후 요청은 "handoff" 에러 (본 데몬이 새 보관소에 다시 보낸다)
    stopping: bool,
    /// 파일에 아직 쓰지 않은 변경이 있다 — 쓰기 작업이 지운다
    dirty: bool,
    /// 쓰기 작업 깨우기
    wake: Arc<tokio::sync::Notify>,
    /// 인계·유휴로 끝낼 때 run 을 깨운다
    quit: UnboundedSender<()>,
}

impl Shared {
    /// 그 root 에서 어느 연결이든 연 열쇠
    fn open_of(&self, root: &str) -> Vec<&String> {
        let all: BTreeSet<&String> = self.open.values().filter(|(r, _)| r == root).flat_map(|(_, k)| k).collect();
        all.into_iter().collect()
    }

    fn notify(&self, root: &str, msg: &Value) {
        let line = msg.to_string();
        for (tx, roots) in self.subs.values() {
            if roots.contains(root) {
                let _ = tx.send(line.clone());
            }
        }
    }

    /// open 이 바뀌었을 수 있는 변경 뒤 — 합집합이 달라졌으면 알린다 (rev 는 올리지 않고 지금 값을 싣는다)
    fn open_changed(&self, root: &str, before: Vec<String>) {
        let after = self.open_of(root);
        if after.iter().map(|s| s.as_str()).ne(before.iter().map(String::as_str)) {
            self.notify(root, &json!({"event": "open", "root": root, "rev": self.store.rev(root), "open": after}));
        }
    }

    fn request(&mut self, conn: u64, tx: &UnboundedSender<String>, method: &str, p: &Value) -> Result<Value, String> {
        match method {
            "hello" => return Ok(json!({"proto": PROTO, "version": self.version})),
            "handoff" => {
                if p["version"].as_u64().unwrap_or(0) <= self.version {
                    return Err("더 새 버전만 인계받는다".into());
                }
                self.stopping = true;
                let _ = self.quit.send(());
                return Ok(json!({"ok": true}));
            }
            _ => {}
        }
        if self.stopping {
            return Err("handoff".into());
        }
        let root = p["root"].as_str().ok_or("root 없음")?;
        match method {
            "subscribe" => {
                self.subs.entry(conn).or_insert_with(|| (tx.clone(), HashSet::new())).1.insert(root.to_string());
                Ok(json!({"rev": self.store.rev(root)}))
            }
            "openDecks" => {
                let front = p["front"].as_str().ok_or("front 없음")?.to_string();
                let before: Vec<String> = self.open_of(root).into_iter().cloned().collect();
                let keys: BTreeSet<String> = p["decks"].as_array().into_iter().flatten().filter_map(|k| k.as_str().map(str::to_string)).collect();
                if keys.is_empty() {
                    self.open.remove(&(conn, front));
                } else {
                    self.open.insert((conn, front), (root.to_string(), keys));
                }
                self.open_changed(root, before);
                Ok(json!({}))
            }
            _ => {
                let (mut result, evs, dirty) = self.store.apply(method, p)?;
                if dirty {
                    self.dirty = true;
                    self.wake.notify_one(); // 쓰는 중이면 허가가 남아 끝난 뒤 한 번 더 돈다 — 모아 쓰기
                }
                if method == "snapshot" {
                    result["open"] = json!(self.open_of(root));
                }
                for e in &evs {
                    self.notify(root, e);
                }
                Ok(result)
            }
        }
    }

    fn drop_conn(&mut self, conn: u64) {
        self.subs.remove(&conn);
        let roots: BTreeSet<String> = self.open.iter().filter(|((c, _), _)| *c == conn).map(|(_, (r, _))| r.clone()).collect();
        let before: Vec<(String, Vec<String>)> = roots.into_iter().map(|r| (r.clone(), self.open_of(&r).into_iter().cloned().collect())).collect();
        self.open.retain(|(c, _), _| *c != conn);
        for (r, b) in before {
            self.open_changed(&r, b);
        }
    }
}

/// 쌓인 변경을 파일에 쓴다 — gate 가 쓰기를 하나로 줄 세운다 (쓰기 작업과 종료 직전의 마지막 쓰기가 겹치지 않게).
/// 실패하면 dirty 를 되살린다
async fn flush(shared: &Arc<Mutex<Shared>>, gate: &tokio::sync::Mutex<()>) -> Result<(), String> {
    let _one = gate.lock().await;
    let (path, bytes) = {
        let mut sh = shared.lock().unwrap_or_else(|e| e.into_inner());
        if !sh.dirty {
            return Ok(());
        }
        sh.dirty = false;
        (sh.store.path.clone(), serde_json::to_vec(&sh.store.file).map_err(err)?)
    };
    let out = tokio::task::spawn_blocking(move || write_file(&path, &bytes)).await.unwrap_or_else(|e| Err(e.to_string()));
    if out.is_err() {
        shared.lock().unwrap_or_else(|e| e.into_inner()).dirty = true;
    }
    out
}

async fn serve_conn(stream: impl AsyncRead + AsyncWrite + Send + 'static, conn: u64, shared: Arc<Mutex<Shared>>) {
    let (rd, mut wr) = tokio::io::split(stream);
    let (tx, mut rx) = unbounded_channel::<String>();
    tokio::spawn(async move {
        while let Some(mut s) = rx.recv().await {
            s.push('\n');
            if wr.write_all(s.as_bytes()).await.is_err() {
                break;
            }
        }
    });
    let mut lines = BufReader::new(rd).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let Ok(req) = serde_json::from_str::<Value>(&line) else { continue };
        let out = shared.lock().unwrap_or_else(|e| e.into_inner()).request(conn, &tx, req["method"].as_str().unwrap_or(""), &req["params"]);
        let msg = match out {
            Ok(v) => json!({"id": req["id"], "result": v}),
            Err(e) => json!({"id": req["id"], "error": e}),
        };
        let _ = tx.send(msg.to_string());
    }
    shared.lock().unwrap_or_else(|e| e.into_inner()).drop_conn(conn);
}

/// 고정 주소의 옛 보관소와 교섭한다 — true 면 이 프로세스가 주소를 맡는다 (없었거나 인계받았다), false 면 물러난다
async fn negotiate(sock: &Path, version: u64) -> bool {
    let Ok(stream) = connect(sock).await else { return true };
    let (rd, mut wr) = tokio::io::split(stream);
    let mut lines = BufReader::new(rd).lines();
    let mut ask = async |msg: Value| -> Option<Value> {
        wr.write_all(format!("{msg}\n").as_bytes()).await.ok()?;
        serde_json::from_str::<Value>(&lines.next_line().await.ok()??).ok()
    };
    let Some(hello) = ask(json!({"id": 1, "method": "hello", "params": {"proto": PROTO, "build": superlite_common::COMMIT}})).await else {
        return true; // 응답 없이 닫혔다 — 끝나 가는 보관소다
    };
    // 프로토콜이 다르면 인계하지 않는다 — 서로의 요청을 모른다. 주소는 옛것이 쥔 채 두고 물러난다 (본 데몬 쪽이 에러로 드러낸다)
    if hello["result"]["proto"].as_u64() != Some(PROTO) {
        log_line(&format!("statestore: 주소의 보관소와 프로토콜이 다르다 ({} ≠ {PROTO}) — 물러난다", hello["result"]["proto"]));
        return false;
    }
    let theirs = hello["result"]["version"].as_u64().unwrap_or(0);
    if theirs >= version {
        return false;
    }
    log_line(&format!("statestore: 버전 {theirs} 에게서 인계받는다 (이쪽 {version})"));
    ask(json!({"id": 2, "method": "handoff", "params": {"version": version}})).await.is_some_and(|r| r["result"]["ok"] == true)
}

/// 보관소 본체. 주소를 맡지 못하면(이미 같거나 더 새 보관소가 있다) 바로 돌아오고, 맡았으면 인계를 내주거나 유휴로 끝날 때
/// 돌아온다. sock·file·version·idle 을 인자로 받는다 — 테스트가 한 프로세스에서 두 버전을 띄운다
pub(crate) async fn run(sock: PathBuf, file: PathBuf, version: u64, idle: Duration) {
    if !negotiate(&sock, version).await {
        return;
    }
    // 인계를 내준 옛 보관소가 락을 놓을 때까지 잠깐 기다린다. 끝내 못 쥐면 다른 후보가 먼저 떴다 — 물러난다
    let mut lock = None;
    for _ in 0..30 {
        lock = crate::acquire_lock(&sock);
        if lock.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let Some(_lock) = lock else { return };
    let store = match Store::load(&file) {
        Ok(s) => s,
        Err(e) => {
            log_line(&format!("statestore: {e} — 뜨지 않는다"));
            return;
        }
    };
    #[cfg(unix)]
    let listener = {
        let _ = std::fs::remove_file(&sock); // 락을 쥐었으니 남은 소켓은 잔재다
        match tokio::net::UnixListener::bind(&sock) {
            Ok(l) => l,
            Err(e) => return log_line(&format!("statestore: bind 실패 {}: {e}", sock.display())),
        }
    };
    // 인계를 내준 옛 보관소는 락을 놓은 뒤 프로세스가 끝나야 파이프 인스턴스가 사라진다 — 그 틈을 다시 시도로 넘긴다
    #[cfg(windows)]
    let mut listener = {
        let mut made = tokio::net::windows::named_pipe::ServerOptions::new().first_pipe_instance(true).create(&sock);
        for _ in 0..30 {
            if made.is_ok() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
            made = tokio::net::windows::named_pipe::ServerOptions::new().first_pipe_instance(true).create(&sock);
        }
        match made {
            Ok(l) => l,
            Err(e) => return log_line(&format!("statestore: named pipe 생성 실패 {}: {e}", sock.display())),
        }
    };
    log_line(&format!("statestore: 버전 {version} {} ({})", sock.display(), file.display()));

    let (quit, mut quit_rx) = unbounded_channel::<()>();
    let wake = Arc::new(tokio::sync::Notify::new());
    let shared = Arc::new(Mutex::new(Shared { store, version, subs: HashMap::new(), open: HashMap::new(), stopping: false, dirty: false, wake: wake.clone(), quit }));
    let gate = Arc::new(tokio::sync::Mutex::new(()));
    let writer = {
        let (shared, gate) = (shared.clone(), gate.clone());
        tokio::spawn(async move {
            loop {
                wake.notified().await;
                while let Err(e) = flush(&shared, &gate).await {
                    log_line(&format!("statestore: 저장 실패 — 1초 뒤 다시 쓴다: {e}"));
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
            }
        })
    };
    let conns = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let accept = {
        let (shared, conns) = (shared.clone(), conns.clone());
        #[cfg(windows)]
        let sock = sock.clone();
        tokio::spawn(async move {
            let mut next = 0u64;
            loop {
                #[cfg(unix)]
                let stream = match listener.accept().await {
                    Ok((s, _)) => s,
                    Err(_) => {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        continue;
                    }
                };
                // named pipe 는 인스턴스 단위 — 접속된 인스턴스를 연결에 넘기고 다음 것을 만든다 (main 의 accept 루프와 같다)
                #[cfg(windows)]
                let stream = {
                    if listener.connect().await.is_err() {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        continue;
                    }
                    let Ok(n) = tokio::net::windows::named_pipe::ServerOptions::new().create(&sock) else {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        continue;
                    };
                    std::mem::replace(&mut listener, n)
                };
                next += 1;
                let (shared, conns, conn) = (shared.clone(), conns.clone(), next);
                conns.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                tokio::spawn(async move {
                    // 감소는 drop guard 로 — serve_conn 이 panic 해도 유휴 판정이 막히지 않는다
                    struct Count(Arc<std::sync::atomic::AtomicUsize>);
                    impl Drop for Count {
                        fn drop(&mut self) {
                            self.0.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                        }
                    }
                    let _count = Count(conns);
                    serve_conn(stream, conn, shared).await;
                });
            }
        })
    };
    // 인계 요청 또는 유휴까지
    let mut quiet = Duration::ZERO;
    let why = loop {
        tokio::select! {
            _ = quit_rx.recv() => break "인계",
            _ = tokio::time::sleep(Duration::from_millis(200)) => {
                quiet = if conns.load(std::sync::atomic::Ordering::SeqCst) == 0 { quiet + Duration::from_millis(200) } else { Duration::ZERO };
                if quiet >= idle {
                    break "유휴";
                }
            }
        }
    };
    tokio::time::sleep(Duration::from_millis(100)).await; // handoff 응답이 나갈 틈
    accept.abort();
    // 남은 변경을 쓰고 나서 주소·락을 놓는다 — 인계받는 쪽은 락을 쥔 뒤 파일을 읽는다. 끝내 못 쓰면 로그만 남긴다
    writer.abort();
    for _ in 0..3 {
        match flush(&shared, &gate).await {
            Ok(()) => break,
            Err(e) => log_line(&format!("statestore: 종료 전 저장 실패: {e}")),
        }
    }
    // unix 소켓 파일은 락을 쥔 동안 지운다 — named pipe 는 listener 와 함께 사라진다
    if cfg!(unix) {
        let _ = std::fs::remove_file(&sock);
    }
    log_line(&format!("statestore: {why} — 종료"));
}

/// `--statestore` 모드
pub(crate) async fn main_mode() {
    let Some(file) = superlite_common::statestore_file() else {
        return log_line("statestore: 저장 폴더를 정할 수 없다 (HOME 없음)");
    };
    run(superlite_common::statestore_path(), file, VERSION, IDLE).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> Store {
        Store { path: PathBuf::new(), file: migrate(json!({})).unwrap() }
    }

    fn call(s: &mut Store, method: &str, p: Value) -> (Value, Vec<Value>) {
        let mut p = p;
        p["root"] = json!("/ws");
        let (r, e, _) = s.apply(method, &p).unwrap();
        (r, e)
    }

    #[test]
    fn cards_decks_order_and_rev() {
        let mut s = store();
        let key = call(&mut s, "deckNew", json!({"name": "일"})).0["key"].as_str().unwrap().to_string();
        assert!(call(&mut s, "snapshot", json!({})).0["decks"].as_array().unwrap().is_empty(), "빈 deck 은 보이지 않는다");
        let (r, e) = call(&mut s, "cardAdd", json!({"deck": key, "card": {"id": "$1", "kind": "terminal", "desc": {}}}));
        assert_eq!(r["id"], "$1");
        assert_eq!(e.iter().map(|x| x["rev"].as_u64().unwrap()).collect::<Vec<_>>(), [1, 2], "알림마다 rev +1");
        let c = call(&mut s, "cardAdd", json!({"deck": key, "index": 0, "card": {"kind": "plugin", "desc": {"pluginId": "p", "viewId": "v"}}})).0["id"].as_str().unwrap().to_string();
        assert_ne!(c, key, "열쇠와 card id 는 같은 번호를 쓰지 않는다");
        let snap = call(&mut s, "snapshot", json!({})).0;
        assert_eq!(snap["decks"][0]["cards"], json!([c, "$1"]));
        assert_eq!(snap["decks"][0]["name"], "일");
        // 다른 deck 으로 옮기면 옛 열쇠(터미널 deck id)도 그대로 deck 이 된다
        let (_, e) = call(&mut s, "cardMove", json!({"card": "$1", "deck": "$1", "index": 0}));
        assert_eq!(e.iter().map(|x| x["event"].as_str().unwrap()).collect::<Vec<_>>(), ["card", "deck", "deck"]);
        // 마지막 card 가 빠진 deck 은 사라진다
        let (r, e) = call(&mut s, "cardRemove", json!({"card": c, "reason": "close"}));
        assert_eq!(r["removed"]["kind"], "plugin");
        assert_eq!(e[0]["event"], "cardRemoved");
        assert_eq!(e[0]["pluginId"], "p");
        assert_eq!(e[1]["deck"], json!({"key": key, "removed": true}));
        // 멱등
        let (r, e) = call(&mut s, "cardRemove", json!({"card": c, "reason": "exited"}));
        assert!(r["removed"].is_null() && e.is_empty());
    }

    #[test]
    fn card_name_and_deck_flags() {
        let mut s = store();
        call(&mut s, "cardAdd", json!({"deck": "d1", "card": {"id": "$1", "kind": "terminal"}}));
        let snap = call(&mut s, "snapshot", json!({})).0;
        assert!(snap["cards"][0]["name"].is_null(), "이름은 기본 null");
        let (_, e) = call(&mut s, "cardUpdate", json!({"card": "$1", "name": "빌드"}));
        assert_eq!(e[0]["card"]["name"], "빌드");
        // name 을 주지 않은 갱신은 이름을 건드리지 않는다, 빈 값은 해제
        call(&mut s, "cardUpdate", json!({"card": "$1", "group": "g"}));
        assert_eq!(call(&mut s, "snapshot", json!({})).0["cards"][0]["name"], "빌드");
        call(&mut s, "cardUpdate", json!({"card": "$1", "name": ""}));
        assert!(call(&mut s, "snapshot", json!({})).0["cards"][0]["name"].is_null());
        // deck 표시 상태는 켜기만 한다
        let (_, e) = call(&mut s, "deckUpdate", json!({"deck": "d1", "multi": true}));
        assert_eq!((e[0]["deck"]["multi"].as_bool(), e[0]["deck"]["unlinked"].as_bool()), (Some(true), None));
        call(&mut s, "deckUpdate", json!({"deck": "d1", "multi": false, "unlinked": true}));
        let d = &call(&mut s, "snapshot", json!({})).0["decks"][0];
        assert_eq!((d["multi"].as_bool(), d["unlinked"].as_bool()), (Some(true), Some(true)));
        assert!(s.apply("deckUpdate", &json!({"root": "/ws", "deck": "없음", "multi": true})).is_err());
    }

    #[test]
    fn card_pinned_toggles() {
        let mut s = store();
        call(&mut s, "cardAdd", json!({"deck": "d1", "card": {"id": "$1", "kind": "terminal"}}));
        assert_eq!(call(&mut s, "snapshot", json!({})).0["cards"][0]["pinned"], false, "기본 false");
        let (_, e) = call(&mut s, "cardUpdate", json!({"card": "$1", "pinned": true}));
        assert_eq!(e[0]["card"]["pinned"], true);
        // 다른 칸만 고친 갱신은 건드리지 않고, false 는 푼다
        call(&mut s, "cardUpdate", json!({"card": "$1", "name": "빌드"}));
        assert_eq!(call(&mut s, "snapshot", json!({})).0["cards"][0]["pinned"], true);
        call(&mut s, "cardUpdate", json!({"card": "$1", "pinned": false}));
        assert_eq!(call(&mut s, "snapshot", json!({})).0["cards"][0]["pinned"], false);
    }

    #[test]
    fn card_owner_rules() {
        let mut s = store();
        call(&mut s, "cardAdd", json!({"deck": "d1", "card": {"id": "$1", "kind": "terminal", "group": "A"}}));
        // 새 card 가 주인과 함께 오면 그룹은 주인의 것 (준 group 은 무시)
        let (out, _) = call(&mut s, "cardAdd", json!({"deck": "d1", "card": {"id": "$2", "kind": "terminal", "owner": "$1", "group": "X"}}));
        assert_eq!(out["groups"]["$2"], "A");
        call(&mut s, "cardAdd", json!({"deck": "d1", "card": {"id": "$3", "kind": "terminal"}}));
        call(&mut s, "cardUpdate", json!({"card": "$3", "owner": "$2"}));
        let card = |s: &mut Store, id: &str| call(s, "snapshot", json!({})).0["cards"].as_array().unwrap().iter().find(|c| c["id"] == id).unwrap().clone();
        assert_eq!((card(&mut s, "$3")["owner"].as_str(), card(&mut s, "$3")["group"].as_str()), (Some("$2"), Some("A")));
        // 순환·없는 주인은 거절
        assert!(s.apply("cardUpdate", &json!({"root": "/ws", "card": "$1", "owner": "$3"})).is_err());
        assert!(s.apply("cardUpdate", &json!({"root": "/ws", "card": "$1", "owner": "$1"})).is_err());
        assert!(s.apply("cardUpdate", &json!({"root": "/ws", "card": "$1", "owner": "$9"})).is_err());
        // 주인의 그룹을 고치면 아래 card 전부가 따라간다 — 주인 관계는 그대로
        let (out, e) = call(&mut s, "cardUpdate", json!({"card": "$1", "group": "B/C"}));
        assert_eq!(e[0]["card"]["id"], "$1");
        assert_eq!(out["groups"], json!({"$1": "B/C", "$2": "B/C", "$3": "B/C"}));
        assert_eq!(card(&mut s, "$3")["owner"], "$2");
        // 아래 card 하나만 다른 그룹으로 보내면 주인에게서 떨어지고, 자기 아래 card 는 데리고 간다. 같은 그룹을 다시 적는 것은 떼지 않는다
        call(&mut s, "cardUpdate", json!({"card": "$3", "group": "B/C"}));
        assert_eq!(card(&mut s, "$3")["owner"], "$2");
        call(&mut s, "cardUpdate", json!({"card": "$2", "group": null}));
        assert_eq!((card(&mut s, "$2")["owner"].is_null(), card(&mut s, "$2")["group"].is_null(), card(&mut s, "$3")["group"].is_null()), (true, true, true));
        assert_eq!(card(&mut s, "$3")["owner"], "$2");
        // 주인이 사라지면 아래 card 는 한 단계 위로 — $2 를 다시 $1 아래에 넣고 $2 를 빼면 $3 은 $1 아래
        call(&mut s, "cardUpdate", json!({"card": "$2", "owner": "$1"}));
        let (_, e) = call(&mut s, "cardRemove", json!({"card": "$2"}));
        assert!(e.iter().any(|x| x["event"] == "card" && x["card"]["id"] == "$3" && x["card"]["owner"] == "$1"));
        call(&mut s, "cardRemove", json!({"card": "$1"}));
        assert_eq!((card(&mut s, "$3")["owner"].is_null(), card(&mut s, "$3")["group"].as_str()), (true, Some("B/C")));
        // 떼어 내기 — 그룹은 그대로
        call(&mut s, "cardAdd", json!({"deck": "d1", "card": {"id": "$4", "kind": "terminal", "owner": "$3"}}));
        call(&mut s, "cardUpdate", json!({"card": "$4", "owner": null}));
        assert_eq!((card(&mut s, "$4")["owner"].is_null(), card(&mut s, "$4")["group"].as_str()), (true, Some("B/C")));
    }

    #[test]
    fn card_close_requested_set_only() {
        let mut s = store();
        call(&mut s, "cardAdd", json!({"deck": "d1", "card": {"id": "$1", "kind": "terminal"}}));
        assert_eq!(call(&mut s, "snapshot", json!({})).0["cards"][0]["closeRequested"], false, "기본 false");
        let (_, e) = call(&mut s, "cardUpdate", json!({"card": "$1", "closeRequested": true}));
        assert_eq!(e[0]["card"]["closeRequested"], true);
        // 다른 칸만 고친 갱신·false 는 지우지 않는다
        call(&mut s, "cardUpdate", json!({"card": "$1", "name": "빌드"}));
        call(&mut s, "cardUpdate", json!({"card": "$1", "closeRequested": false}));
        assert_eq!(call(&mut s, "snapshot", json!({})).0["cards"][0]["closeRequested"], true);
    }

    #[test]
    fn upsert_state_and_deck_remove() {
        let mut s = store();
        call(&mut s, "cardAdd", json!({"deck": "$1", "card": {"id": "$1", "kind": "terminal", "desc": {"created": 5}, "group": "g"}}));
        call(&mut s, "cardAdd", json!({"deck": "$1", "card": {"id": "$2", "kind": "terminal"}}));
        // 같은 id 를 다시 등록 — desc·group 을 주지 않으면 그대로, deck 이 같고 index 가 없으면 자리도 그대로
        call(&mut s, "cardAdd", json!({"deck": "$1", "card": {"id": "$1", "kind": "terminal"}}));
        let snap = call(&mut s, "snapshot", json!({})).0;
        assert_eq!(snap["decks"][0]["cards"], json!(["$1", "$2"]));
        let one = snap["cards"].as_array().unwrap().iter().find(|c| c["id"] == "$1").unwrap();
        assert_eq!((one["desc"]["created"].as_u64(), one["group"].as_str()), (Some(5), Some("g")));
        call(&mut s, "stateSet", json!({"card": "$1", "key": "k", "value": {"a": 1}}));
        assert_eq!(call(&mut s, "stateGet", json!({"card": "$1", "key": "k"})).0["value"]["a"], 1);
        assert_eq!(call(&mut s, "stateGet", json!({"card": "$1"})).0["values"]["k"]["a"], 1);
        call(&mut s, "stateSet", json!({"card": "$1", "key": "k", "value": null}));
        assert_eq!(call(&mut s, "stateGet", json!({"card": "$1"})).0["values"], json!({}));
        // unpreserve 는 cardRemoved 를 내지 않는다
        let (_, e) = call(&mut s, "cardRemove", json!({"card": "$2", "reason": "unpreserve"}));
        assert_eq!(e.iter().map(|x| x["event"].as_str().unwrap()).collect::<Vec<_>>(), ["deck"]);
        let (r, e) = call(&mut s, "deckRemove", json!({"deck": "$1"}));
        assert_eq!(r["removed"].as_array().unwrap().len(), 1);
        assert_eq!((e[0]["event"].as_str(), e[0]["reason"].as_str()), (Some("cardRemoved"), Some("deck-close")));
        assert_eq!(e[1]["deck"]["removed"], true);
        assert!(s.apply("stateSet", &json!({"root": "/ws", "card": "$1", "key": "k", "value": 1})).is_err());
    }

    #[test]
    fn malformed_root_and_idempotent_keys() {
        let mut s = store();
        s.file["cards"]["roots"]["/ws"] = json!({"decks": {}, "cards": 3});
        assert!(call(&mut s, "snapshot", json!({})).0["decks"].as_array().unwrap().is_empty(), "형이 틀린 root 에서 panic 하지 않는다");
        let k = call(&mut s, "deckNew", json!({"key": "dX", "name": "a"})).0["key"].clone();
        assert_eq!(k, "dX");
        assert_eq!(call(&mut s, "deckNew", json!({"key": "dX"})).0["key"], "dX");
        assert_eq!(s.file["cards"]["roots"]["/ws"]["decks"].as_array().unwrap().len(), 1, "같은 열쇠의 재시도는 deck 을 늘리지 않는다");
    }

    /// 쓰기 실패는 요청을 막지 않고, 다시 쓸 수 있게 dirty 를 되살린다
    #[tokio::test]
    async fn failed_write_keeps_memory_and_retries() {
        let (quit, _q) = unbounded_channel();
        let (tx, _rx) = unbounded_channel();
        // 디렉터리 자리에 파일이 있어 쓰기가 실패한다
        let blocker = std::env::temp_dir().join(format!("statestore-block-{}", std::process::id()));
        std::fs::write(&blocker, "x").unwrap();
        let store = Store { path: blocker.join("s.json"), file: migrate(json!({})).unwrap() };
        let sh = Shared { store, version: 1, subs: HashMap::new(), open: HashMap::new(), stopping: false, dirty: false, wake: Arc::default(), quit };
        let shared = Arc::new(Mutex::new(sh));
        let p = json!({"root": "/ws", "deck": "d", "card": {"kind": "file"}});
        assert!(shared.lock().unwrap().request(1, &tx, "cardAdd", &p).is_ok(), "요청은 디스크를 기다리지 않는다");
        assert!(flush(&shared, &tokio::sync::Mutex::new(())).await.is_err());
        assert!(shared.lock().unwrap().dirty, "실패하면 다시 쓸 거리로 남는다");
        let _ = std::fs::remove_file(&blocker);
    }

    #[test]
    fn newer_schema_is_refused_and_unknown_fields_survive() {
        assert!(migrate(json!({"schema": SCHEMA + 1})).is_err());
        let dir = std::env::temp_dir().join(format!("statestore-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("s.json");
        std::fs::write(&path, json!({"schema": 1, "later": {"x": 1}, "cards": {"nextId": 7, "extra": true, "roots": {}}}).to_string()).unwrap();
        let mut s = Store::load(&path).unwrap();
        let key = call(&mut s, "deckNew", json!({})).0["key"].clone();
        assert_eq!(key, "d7");
        write_file(&s.path, &serde_json::to_vec(&s.file).unwrap()).unwrap();
        let back: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!((&back["later"]["x"], &back["cards"]["extra"]), (&json!(1), &json!(true)), "모르는 필드는 그대로 남는다");
        // 채워지지 않은 빈 deck 은 다음 load 에서 걷힌다
        assert!(Store::load(&path).unwrap().file["cards"]["roots"]["/ws"]["decks"].as_array().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 줄 하나 보내고 그 id 의 응답까지 읽는다 (사이의 알림은 notes 에 모은다)
    #[cfg(unix)]
    struct Client {
        lines: tokio::io::Lines<BufReader<tokio::io::ReadHalf<Stream>>>,
        wr: tokio::io::WriteHalf<Stream>,
        notes: Vec<Value>,
    }

    #[cfg(unix)]
    impl Client {
        async fn new(sock: &Path) -> Client {
            for _ in 0..50 {
                if let Ok(s) = connect(sock).await {
                    let (rd, wr) = tokio::io::split(s);
                    return Client { lines: BufReader::new(rd).lines(), wr, notes: Vec::new() };
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            panic!("보관소에 붙지 못했다");
        }

        async fn call(&mut self, method: &str, p: Value) -> Value {
            self.wr.write_all(format!("{}\n", json!({"id": 9, "method": method, "params": p})).as_bytes()).await.unwrap();
            loop {
                let v: Value = serde_json::from_str(&self.lines.next_line().await.unwrap().unwrap()).unwrap();
                if v["id"] == 9 {
                    return v;
                }
                self.notes.push(v);
            }
        }
    }

    /// 인계: 새 버전이 옛 버전을 밀어내고 자료를 잇는다. 옛 버전 재실행은 새 보관소를 밀어내지 않는다. open 은 연결과 함께 사라진다
    #[cfg(unix)]
    #[tokio::test]
    async fn handoff_keeps_data_and_old_version_yields() {
        let dir = std::env::temp_dir().join(format!("statestore-handoff-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (sock, file) = (dir.join("s.sock"), dir.join("s.json"));
        let long = Duration::from_secs(60);
        let v1 = tokio::spawn(run(sock.clone(), file.clone(), 1, long));
        let mut a = Client::new(&sock).await;
        assert_eq!(a.call("hello", json!({"proto": 1})).await["result"]["version"], 1);
        a.call("subscribe", json!({"root": "/ws"})).await;
        a.call("cardAdd", json!({"root": "/ws", "deck": "$1", "card": {"id": "$1", "kind": "terminal"}})).await;
        a.call("openDecks", json!({"root": "/ws", "front": "f", "decks": ["$1"]})).await;
        assert_eq!(a.call("snapshot", json!({"root": "/ws"})).await["result"]["open"], json!(["$1"]));
        assert_eq!(a.notes.iter().map(|n| n["event"].as_str().unwrap()).collect::<Vec<_>>(), ["card", "deck", "open"]);

        let v2 = tokio::spawn(run(sock.clone(), file.clone(), 2, long));
        tokio::time::timeout(Duration::from_secs(5), v1).await.expect("옛 보관소가 인계 뒤 끝나야 한다").unwrap();
        let mut b = Client::new(&sock).await;
        let mut hello = b.call("hello", json!({"proto": 1})).await;
        for _ in 0..50 {
            if hello["result"]["version"] == 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
            b = Client::new(&sock).await;
            hello = b.call("hello", json!({"proto": 1})).await;
        }
        assert_eq!(hello["result"]["version"], 2);
        let snap = b.call("snapshot", json!({"root": "/ws"})).await;
        assert_eq!(snap["result"]["decks"][0]["cards"], json!(["$1"]));
        assert_eq!(snap["result"]["open"], json!([]), "open 은 메모리만이다");

        // 옛 버전 재실행 — 물러난다
        tokio::time::timeout(Duration::from_secs(5), run(sock.clone(), file.clone(), 1, long)).await.expect("옛 버전은 바로 물러나야 한다");
        assert_eq!(b.call("hello", json!({"proto": 1})).await["result"]["version"], 2);
        v2.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 유휴 종료 뒤에도 파일이 자료를 잇는다
    #[cfg(unix)]
    #[tokio::test]
    async fn idle_exit_then_restart_reads_file() {
        let dir = std::env::temp_dir().join(format!("statestore-idle-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (sock, file) = (dir.join("s.sock"), dir.join("s.json"));
        let first = tokio::spawn(run(sock.clone(), file.clone(), 1, Duration::from_millis(400)));
        {
            let mut a = Client::new(&sock).await;
            a.call("cardAdd", json!({"root": "/ws", "deck": "d", "card": {"kind": "file", "desc": {"path": "a.txt"}}})).await;
        }
        tokio::time::timeout(Duration::from_secs(5), first).await.expect("유휴 종료").unwrap();
        tokio::spawn(run(sock.clone(), file.clone(), 1, Duration::from_secs(60)));
        let mut b = Client::new(&sock).await;
        assert_eq!(b.call("snapshot", json!({"root": "/ws"})).await["result"]["cards"][0]["desc"]["path"], "a.txt");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
