//! 메인 창 (ticket plugin-main-renderer 1단계, 와이어 v42) — 이 데몬에 붙은 창(프런트 페이지) 가운데 요청을 받을 창을 고른다.
//! 창은 프런트가 접속마다 winBind 로 알리는 창 id 로 묶는다 (한 창의 세션 탭 여럿이 같은 데몬에 붙을 수 있다).
//! 단위는 tmux 세션(터미널 카드, 그리고 창이 연결한 서비스 카드)과 데몬 전체다 (데몬 전체는 2단계 main 이 창을 부를 때 — main_window. 서비스 인스턴스 단위는 쓰는 곳과 함께). 우선순위는 고정 > 그 단위의 마지막 포커스 > 남은 창이고, 남은 창은 이 데몬에서 무엇이든
//! 가장 최근에 포커스한 창, 기록이 없으면 가장 최근에 연결한 창이다. AFK 창은 남은 창 가운데 맨 뒤다 (고정·마지막 포커스의
//! 자리는 풀지 않는다). 셸 동사·git 인증(frontRequest)이 이 규칙으로 간다 (main.rs resolve_requester).
//! 카드의 표시(이 카드를 연 창의 수·이 창이 메인인가·고정인가)는 상태가 바뀔 때 mainWindow 이벤트로 민다.
//! 창 id 를 보내지 않는 프런트(옛 빌드)의 연결은 그 세션 혼자 창 하나로 본다

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::json;
use tokio::sync::Notify;

use crate::term::{self, SinkState};
use crate::{Session, Sessions};

#[derive(Clone, Copy)]
struct Win {
    /// 처음 붙은 순번 — 남은 창의 마지막 기준 (가장 최근에 연결한 창)
    connected: u64,
    /// 이 데몬에서 무엇이든 마지막으로 포커스한 순번
    focus: Option<u64>,
    afk: bool,
}

#[derive(Default)]
struct State {
    seq: u64,
    wins: HashMap<String, Win>,
    /// tmux 세션 id → 그 카드를 마지막으로 포커스한 창
    focus: HashMap<String, String>,
    /// tmux 세션 id → 고정한 창
    pins: HashMap<String, String>,
    /// 세션 → 그 세션에서 마지막으로 포커스한 순번 — 한 창의 여러 세션 탭 가운데 사용자가 쓰던 것 (main_window)
    sfocus: HashMap<usize, u64>,
    /// (세션, tmux 세션 id) → 마지막으로 보낸 표시 (창 수, 메인인가, 고정인가)
    sent: HashMap<(usize, String), (usize, bool, bool)>,
}

fn state() -> std::sync::MutexGuard<'static, State> {
    static S: OnceLock<Mutex<State>> = OnceLock::new();
    S.get_or_init(Mutex::default).lock().unwrap_or_else(|e| e.into_inner())
}

fn notify() -> &'static Notify {
    static N: OnceLock<Notify> = OnceLock::new();
    N.get_or_init(Notify::new)
}

/// 세션 맵의 키 대신 쓰는 세션 식별 — 익명 세션도 구분된다
fn key(s: &Arc<Session>) -> usize {
    Arc::as_ptr(s) as usize
}

/// 창이나 카드 구성이 바뀌었다 — 표시를 다시 계산한다 (연결·터미널·포커스·고정 경로가 부른다, 락 없이 어디서든)
pub(crate) fn poke() {
    notify().notify_one();
}

/// 기동 때 한 번 — 바뀜 신호를 모아(30ms) 표시를 다시 계산해 민다
pub(crate) fn init(sessions: Sessions) {
    tokio::spawn(async move {
        loop {
            notify().notified().await;
            tokio::time::sleep(Duration::from_millis(30)).await;
            push(&sessions);
        }
    });
}

/// attach 된 세션 하나의 모습 — 창 키와 그 세션이 보고 있는 tmux 세션들 (터미널 카드와 서비스 카드의 연결)
struct View {
    s: Arc<Session>,
    win: String,
    tmux: Vec<(String, Instant)>,
}

/// sessions 락은 Arc 목록을 복사하는 동안만 잡는다 — 그 아래에서 sink·terms 락을 잡지 않는다 (main.rs 규칙)
fn views(sessions: &Sessions) -> Vec<View> {
    let all: Vec<Arc<Session>> = sessions.lock().unwrap_or_else(|e| e.into_inner()).values().cloned().collect();
    all.into_iter()
        .filter_map(|s| {
            let tx = match &*s.sink.lock().unwrap_or_else(|e| e.into_inner()) {
                SinkState::Attached(tx) => tx.clone(),
                _ => return None,
            };
            let win = win_key(&s);
            let mut tmux = term::tmux_terms(&s.terms);
            tmux.extend(crate::service::tmux_conns(&tx));
            Some(View { s, win, tmux })
        })
        .collect()
}

/// 세션이 속한 창의 키 — winBind 의 창 id, 창 id 를 보내지 않는 옛 프런트면 그 세션 혼자 창 하나
fn win_key(s: &Arc<Session>) -> String {
    s.window.lock().unwrap_or_else(|e| e.into_inner()).clone().unwrap_or_else(|| format!("~{}", key(s)))
}

/// 창 목록을 붙어 있는 세션에 맞춘다 — 빠진 창은 고정·포커스 기록과 함께 잊고, 창 id 없는 세션은 새 창으로 넣는다
fn sync(st: &mut State, vs: &[View]) {
    let live: HashSet<&str> = vs.iter().map(|v| v.win.as_str()).collect();
    st.wins.retain(|w, _| live.contains(w.as_str()));
    st.focus.retain(|_, w| live.contains(w.as_str()));
    st.pins.retain(|_, w| live.contains(w.as_str()));
    let alive: HashSet<usize> = vs.iter().map(|v| key(&v.s)).collect();
    st.sfocus.retain(|k, _| alive.contains(k));
    for w in live {
        if !st.wins.contains_key(w) {
            st.seq += 1;
            let rec = Win { connected: st.seq, focus: None, afk: false };
            st.wins.insert(w.to_string(), rec);
        }
    }
}

/// 후보 창 가운데 하나 — 고정 > 단위의 마지막 포커스 > 남은 창 (AFK 아닌 쪽, 최근 포커스, 최근 연결 순)
fn choose<'a>(st: &State, pin: Option<&String>, last: Option<&String>, cands: &'a [String]) -> Option<&'a String> {
    if let Some(w) = pin.and_then(|p| cands.iter().find(|c| *c == p)) {
        return Some(w);
    }
    if let Some(w) = last.and_then(|p| cands.iter().find(|c| *c == p)) {
        return Some(w);
    }
    cands.iter().max_by_key(|w| st.wins.get(*w).map(|r| (!r.afk, r.focus, r.connected)))
}

/// 그 tmux 세션 카드를 연 창들 (중복 없이, 처음 나온 순)
fn cands_of(vs: &[View], tmux: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for v in vs.iter().filter(|v| v.tmux.iter().any(|(t, _)| t == tmux)) {
        if !out.contains(&v.win) {
            out.push(v.win.clone());
        }
    }
    out
}

/// tmux 세션 단위의 메인 창 — 그 창에서 그 카드를 가진 세션 (여럿이면 가장 늦게 붙은 쪽). 그 카드를 연 창이 없으면 None
pub(crate) fn main_for_tmux(sessions: &Sessions, tmux: &str) -> Option<Arc<Session>> {
    let vs = views(sessions);
    let cands = cands_of(&vs, tmux);
    let win = {
        let mut st = state();
        sync(&mut st, &vs);
        choose(&st, st.pins.get(tmux), st.focus.get(tmux), &cands)?.clone()
    };
    vs.into_iter()
        .filter(|v| v.win == win)
        .filter_map(|v| v.tmux.iter().find(|(t, _)| t == tmux).map(|(_, at)| (*at, v.s.clone())))
        .max_by_key(|(at, _)| *at)
        .map(|(_, s)| s)
}

/// 메인 창과 그 창의 세션 하나 (ticket plugin-main-renderer 2단계 — main 이 창을 부를 때). tmux 가 있으면 그 터미널 단위
/// (main_for_tmux — 그 카드를 연 창이 없으면 None), 없으면 데몬 전체 단위: 붙은 창 전부 가운데 남은 창 규칙(최근 포커스, 최근 연결,
/// AFK 는 맨 뒤). 세션은 그 창에서 마지막으로 포커스한 세션 탭 (기록이 없으면 아무 것이나 — 어느 세션이든 그 창의 페이지로 간다)
pub(crate) fn main_window(sessions: &Sessions, tmux: Option<&str>) -> Option<(String, Arc<Session>)> {
    if let Some(t) = tmux {
        let s = main_for_tmux(sessions, t)?;
        return Some((win_key(&s), s));
    }
    let vs = views(sessions);
    let mut cands: Vec<String> = vs.iter().map(|v| v.win.clone()).collect();
    cands.sort();
    cands.dedup();
    let (win, s) = {
        let mut st = state();
        sync(&mut st, &vs);
        let win = choose(&st, None, None, &cands)?.clone();
        let s = vs.iter().filter(|v| v.win == win).max_by_key(|v| st.sfocus.get(&key(&v.s)).copied())?.s.clone();
        (win, s)
    };
    Some((win, s))
}

/// pred 를 만족하는 세션이 있는 창마다 (창 키, 그 세션 하나) — 인터페이스를 공개한 창 찾기 (winIfaces)
pub(crate) fn windows_where(sessions: &Sessions, pred: impl Fn(&Session) -> bool) -> Vec<(String, Arc<Session>)> {
    let mut out: Vec<(String, Arc<Session>)> = Vec::new();
    for v in views(sessions) {
        if pred(&v.s) && !out.iter().any(|(w, _)| *w == v.win) {
            out.push((v.win, v.s));
        }
    }
    out
}

/// winBind — 이 연결의 세션이 그 창에 속한다. 같은 세션에 새 페이지가 붙었을 수 있어(새로고침·창 이동) 보낸 표시를 잊고 다시 민다
pub(crate) fn bind(s: &Arc<Session>, window: &str) {
    *s.window.lock().unwrap_or_else(|e| e.into_inner()) = Some(window.to_string());
    {
        let mut st = state();
        let k = key(s);
        st.sent.retain(|(sk, _), _| *sk != k);
        if !st.wins.contains_key(window) {
            st.seq += 1;
            let rec = Win { connected: st.seq, focus: None, afk: false };
            st.wins.insert(window.to_string(), rec);
        }
    }
    poke();
}

fn window_of(s: &Arc<Session>) -> Option<String> {
    s.window.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

/// winFocus — 이 창이 이 세션의 무언가를 포커스했다 (창이 포커스를 되찾음, 또는 포커스 상태에서 카드를 앞으로 꺼냄).
/// tmux 가 있으면 그 카드(터미널, 또는 서비스 카드면 그 서비스)의 tmux 세션
pub(crate) fn focus(s: &Arc<Session>, tmux: Option<&str>) {
    let Some(win) = window_of(s) else { return };
    {
        let mut st = state();
        st.seq += 1;
        let seq = st.seq;
        let Some(rec) = st.wins.get_mut(&win) else { return };
        rec.focus = Some(seq);
        st.sfocus.insert(key(s), seq);
        if let Some(t) = tmux {
            st.focus.insert(t.to_string(), win);
        }
    }
    poke();
}

/// winAfk — 이 창의 입력이 설정 시간 동안 없었다 / 다시 생겼다
pub(crate) fn afk(s: &Arc<Session>, on: bool) {
    let Some(win) = window_of(s) else { return };
    if let Some(rec) = state().wins.get_mut(&win) {
        rec.afk = on;
    }
    poke();
}

/// winPin — 그 카드(tmux 세션)의 고정을 이 창으로 옮긴다(on) / 이 창의 고정을 푼다(off — 다른 창의 고정은 건드리지 않는다)
pub(crate) fn pin(s: &Arc<Session>, tmux: &str, on: bool) {
    let Some(win) = window_of(s) else { return };
    {
        let mut st = state();
        if on {
            st.pins.insert(tmux.to_string(), win);
        } else if st.pins.get(tmux) == Some(&win) {
            st.pins.remove(tmux);
        }
    }
    poke();
}

/// 표시를 다시 계산해 바뀐 것만 민다 — mainWindow{tmux, windows, main, pinned} 를 그 카드를 가진 세션에
fn push(sessions: &Sessions) {
    let vs = views(sessions);
    let mut out: Vec<(Arc<Session>, String)> = Vec::new();
    {
        let mut st = state();
        sync(&mut st, &vs);
        let mut units: Vec<&String> = vs.iter().flat_map(|v| v.tmux.iter().map(|(t, _)| t)).collect();
        units.sort();
        units.dedup();
        let mut sent = HashMap::new();
        for t in units {
            let cands = cands_of(&vs, t);
            let main = choose(&st, st.pins.get(t), st.focus.get(t), &cands).cloned();
            let pinned = st.pins.get(t).cloned();
            for v in vs.iter().filter(|v| v.tmux.iter().any(|(x, _)| x == t)) {
                let val = (cands.len(), main.as_ref() == Some(&v.win), pinned.as_ref() == Some(&v.win));
                let k = (key(&v.s), t.clone());
                if st.sent.get(&k) != Some(&val) {
                    let msg = json!({"event": "mainWindow", "tmux": t, "windows": val.0, "main": val.1, "pinned": val.2});
                    out.push((v.s.clone(), msg.to_string()));
                }
                sent.insert(k, val);
            }
        }
        st.sent = sent;
    }
    for (s, msg) in out {
        term::sink_send(&s.sink, msg, false);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn win(connected: u64, focus: Option<u64>, afk: bool) -> Win {
        Win { connected, focus, afk }
    }

    fn st(wins: &[(&str, Win)]) -> State {
        let mut st = State::default();
        for (k, w) in wins {
            st.wins.insert(k.to_string(), *w);
        }
        st
    }

    fn c(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    /// 고정이 이기고, 다음은 단위의 마지막 포커스 — 둘 다 후보에 있어야 한다
    #[test]
    fn pin_then_unit_focus() {
        let s = st(&[("a", win(1, Some(5), false)), ("b", win(2, Some(9), false))]);
        let cands = c(&["a", "b"]);
        assert_eq!(choose(&s, Some(&"a".into()), Some(&"b".into()), &cands).unwrap(), "a");
        assert_eq!(choose(&s, None, Some(&"a".into()), &cands).unwrap(), "a");
        // 고정한 창이 그 카드를 닫았으면(후보 밖) 다음 규칙
        assert_eq!(choose(&s, Some(&"x".into()), None, &cands).unwrap(), "b");
    }

    /// 남은 창 — 최근 포커스, 기록이 없으면 최근 연결. AFK 는 맨 뒤
    #[test]
    fn remaining_order() {
        let s = st(&[("a", win(1, None, false)), ("b", win(2, None, false)), ("c", win(3, Some(1), false))]);
        assert_eq!(choose(&s, None, None, &c(&["a", "b", "c"])).unwrap(), "c");
        assert_eq!(choose(&s, None, None, &c(&["a", "b"])).unwrap(), "b");
        let s = st(&[("a", win(1, Some(7), true)), ("b", win(2, None, false))]);
        assert_eq!(choose(&s, None, None, &c(&["a", "b"])).unwrap(), "b");
        // AFK 창만 남으면 그 창
        assert_eq!(choose(&s, None, None, &c(&["a"])).unwrap(), "a");
    }

    /// 고정·마지막 포커스인 창은 AFK 여도 자리를 지킨다
    #[test]
    fn afk_keeps_pin_and_focus() {
        let s = st(&[("a", win(1, Some(7), true)), ("b", win(2, Some(3), false))]);
        let cands = c(&["a", "b"]);
        assert_eq!(choose(&s, Some(&"a".into()), None, &cands).unwrap(), "a");
        assert_eq!(choose(&s, None, Some(&"a".into()), &cands).unwrap(), "a");
    }

    #[test]
    fn no_candidates() {
        let s = st(&[]);
        assert!(choose(&s, None, None, &[]).is_none());
    }
}
