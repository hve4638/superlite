//! 항상 위 알림 창 (ticket topmost-notify-window, 조사는 docs/report/topmost-notify-window-research.md).
//! 창 하나(label "notify", front 의 notify.html)를 머리줄 없이·투명하게·항상 위로·작업 표시줄 밖에 띄운다.
//! 보이기·숨기기는 활성화 없이(SW_SHOWNOACTIVATE·SW_HIDE) 한다.
//! 항목은 본 창 front 가 Tauri 이벤트로 보내고, "가기" 는 알림 창 페이지가 출처 창에 이벤트를 돌려보낸 뒤 notify_window_go 로 그 창을 앞으로 가져온다.
//! 자리·크기·형태·글자 크기는 모니터마다 한 벌을 state.json 의 notifyWindow 에 남긴다 (ticket notify-box-per-monitor-layouts, 사용자 결정
//! 2026-11-30) — 상자는 하나이고, 놓인 모니터에 따라 그 모니터에서 쓰던 모양으로 바뀐다. 창 크기가 곧 상자 크기다: 가장자리를 끌어 바꾸고
//! (notify_window_resize_*), 내용에 맞춤(fit)이면 높이만 페이지가 잰 값을 따른다(notify_window_fit).
//! 같은 것을 설정 탭 Notifications 에서도 고친다(notify_window_set, 사용자 지시 2026-12-03) — 지금 상자는 LAYOUT_EVENT 로 모든 창에 알린다.
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use tauri::{Emitter, Manager};

pub const LABEL: &str = "notify";
/// 상자 비우기 — front/src/notify/shared.ts CLEAR_EVENT 와 같은 이름
const CLEAR_EVENT: &str = "notify-window-clear";
/// 우클릭 "숨기기" 를 본 창들에 — front/src/notify/shared.ts HIDDEN_EVENT 와 같은 이름
const HIDDEN_EVENT: &str = "notify-window-hidden";
/// 지금 상자(LayoutMsg)를 모든 창에 — front/src/notify/shared.ts LAYOUT_EVENT 와 같은 이름
const LAYOUT_EVENT: &str = "notify-window-layout";
/// 처음 가는 모니터에서의 논리 크기 — 페이지의 A2 상자 폭과 빈 상태(W1) 높이. 높이는 페이지가 그린 뒤 notify_window_fit 이 맞춘다
const WIDTH: u32 = 280;
const HEIGHT: u32 = 32;
const MARGIN: f64 = 12.0;
/// 끌어서 줄일 수 있는 가장 작은 논리 크기 — front/src/notify/shared.ts NOTIFY_MIN_WIDTH·NOTIFY_MIN_HEIGHT 와 같다
const MIN_WIDTH: f64 = 200.0;
const MIN_HEIGHT: f64 = 32.0;
/// 직접 고르는 글자 크기(px) — front/src/notify/shared.ts NOTIFY_FONTS 와 같다
const FONTS: [u32; 10] = [12, 14, 16, 18, 20, 24, 28, 32, 40, 48];

/// 상자 형태 — 한 줄(메시지 · 카드 이름)·두 줄(메시지 / 카드 이름 · 지난 시간). front/src/notify/shared.ts NotifyForm
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NotifyForm {
    #[default]
    Line,
    TwoLine,
}

/// 한 모니터에서의 상자. x·y 는 그 모니터 왼쪽 위에서의 거리(물리 px), width·height 는 상자 크기(논리 px).
/// fit 이면 높이를 내용(알림 수)에 맞춘다 — height 는 마지막으로 잰 높이로, 다시 띄울 때 고정 모서리(아래 끝)가 지난번 자리에 남게 한다.
/// font 는 글자 크기(px)이고 0 이면 폭을 따른다
#[derive(Clone, Copy, PartialEq, Debug, serde::Serialize, serde::Deserialize)]
pub struct NotifyLayout {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub fit: bool,
    #[serde(default)]
    pub form: NotifyForm,
    #[serde(default)]
    pub font: u32,
}

/// state.json 의 notifyWindow. monitors 는 모니터 키 → 그 모니터에서의 상자, last 는 모니터 조합 키 → 그 조합에서 상자가 마지막으로 있던
/// 모니터. setups 는 "이 모니터 조합에서 따로 기억" 을 켠 조합의 기록이다(조합 키 → 모니터 키 → 상자) — 그 조합에서는 monitors 보다 앞서고,
/// 거기서 바꾼 것은 다른 조합에 닿지 않는다 (사용자 결정 2026-11-30: 같은 모니터가 직장에서는 보조, 밖에서는 주 화면)
#[derive(Clone, PartialEq, Debug, Default, serde::Serialize, serde::Deserialize)]
pub struct NotifyState {
    #[serde(default)]
    pub monitors: BTreeMap<String, NotifyLayout>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub setups: BTreeMap<String, BTreeMap<String, NotifyLayout>>,
    #[serde(default)]
    pub last: BTreeMap<String, String>,
}

impl NotifyState {
    pub fn is_empty(&self) -> bool {
        self.monitors.is_empty() && self.setups.is_empty() && self.last.is_empty()
    }
    /// 그 조합의 그 모니터에서 쓰던 상자 — 따로 기억하는 조합이면 그 기록이 먼저다
    fn get(&self, setup: &str, monitor: &str) -> Option<NotifyLayout> {
        self.setups.get(setup).and_then(|m| m.get(monitor)).or_else(|| self.monitors.get(monitor)).copied()
    }
    /// 상자를 그 모니터의 기록으로 — 따로 기억하는 조합이면 그 조합의 기록에만 쓴다. 바뀌었으면 true
    fn put(&mut self, setup: &str, monitor: &str, layout: NotifyLayout) -> bool {
        let map = self.setups.get_mut(setup).unwrap_or(&mut self.monitors);
        let a = map.insert(monitor.to_owned(), layout) != Some(layout);
        let b = self.last.insert(setup.to_owned(), monitor.to_owned()).as_deref() != Some(monitor);
        a || b
    }
}

/// LAYOUT_EVENT·notify_window_layout 의 내용 — front/src/notify/shared.ts NotifyWindowLayout. 알림 창 페이지는 fit·form·font 를 따르고
/// (크기는 창 크기가 곧 상자 크기다), 본 창의 설정 탭은 전부를 보여 준다. width·height 는 논리 px, monitor 는 상자가 놓인 모니터의 키,
/// separate 는 지금 모니터 조합을 따로 기억하는지
#[derive(Clone, serde::Serialize)]
pub struct LayoutMsg {
    fit: bool,
    form: NotifyForm,
    font: u32,
    width: u32,
    height: u32,
    monitor: String,
    separate: bool,
}

/// notify_window_set 이 받는 것 — 있는 항목만 고친다. front/src/notify/shared.ts NotifyLayoutPatch
#[derive(serde::Deserialize)]
pub struct LayoutPatch {
    form: Option<NotifyForm>,
    font: Option<u32>,
    fit: Option<bool>,
    width: Option<u32>,
    height: Option<u32>,
    separate: Option<bool>,
}

/// 연결된 모니터 하나와 그 키
struct Mon {
    key: String,
    m: tauri::Monitor,
}

impl Mon {
    fn contains(&self, x: f64, y: f64) -> bool {
        let (p, s) = (self.m.position(), self.m.size());
        x >= p.x as f64 && y >= p.y as f64 && x < p.x as f64 + s.width as f64 && y < p.y as f64 + s.height as f64
    }
}

/// 모니터 키 — 모델 식별값 그대로, 같은 모델이 여러 대면 화면 배치에서 왼쪽(같으면 위)부터 둘째 것에 "#1", 셋째 것에 "#2" 를 붙인다.
/// ids 는 (모델 식별값, 모니터 왼쪽 위 x, y) 이고 같은 순서로 돌려준다. 꽂은 단자가 아니라 놓인 자리로 구별하므로 케이블을 바꿔 꽂아도 같다
fn number_keys(ids: &[(String, i32, i32)]) -> Vec<String> {
    ids.iter()
        .map(|(id, x, y)| match ids.iter().filter(|(i, ox, oy)| i == id && (ox, oy) < (x, y)).count() {
            0 => id.clone(),
            n => format!("{id}#{n}"),
        })
        .collect()
}

fn monitors(app: &tauri::AppHandle) -> Vec<Mon> {
    let ms = app.available_monitors().unwrap_or_default();
    let ids: Vec<_> = ms.iter().map(|m| (win::model(m), m.position().x, m.position().y)).collect();
    number_keys(&ids).into_iter().zip(ms).map(|(key, m)| Mon { key, m }).collect()
}

/// 모니터 조합 키 — 연결된 모니터 키를 정렬해 "+" 로 이은 것
fn setup_key(ms: &[Mon]) -> String {
    let mut keys: Vec<&str> = ms.iter().map(|m| m.key.as_str()).collect();
    keys.sort_unstable();
    keys.join("+")
}

/// 지금 상자가 놓인 곳 — 모니터 조합·모니터와 그 상자. 창을 놓을 때(apply) 정해지고 끌기·크기 바꾸기·메뉴가 고친다
struct Active {
    setup: String,
    monitor: String,
    layout: NotifyLayout,
}
static ACTIVE: Mutex<Option<Active>> = Mutex::new(None);
/// 창 사각형을 읽고 고쳐 쓰는 동안 — 크기 바꾸기(resize_move·resize_to)와 높이 맞춤(fit)이 서로의 값을 덮지 않게 한다
static GEOM: Mutex<()> = Mutex::new(());

/// 지금 상자 — 창이 아직 없으면 None
fn current(app: &tauri::AppHandle) -> Option<LayoutMsg> {
    let (setup, monitor, l) = ACTIVE.lock().unwrap().as_ref().map(|a| (a.setup.clone(), a.monitor.clone(), a.layout))?;
    let separate = app.state::<crate::AppState>().persisted.lock().unwrap().notify_window.setups.contains_key(&setup);
    Some(LayoutMsg { fit: l.fit, form: l.form, font: l.font, width: l.width, height: l.height, monitor, separate })
}

/// 지금 상자를 모든 창에 알린다 — 알림 창 페이지는 형태를 따르고 본 창의 설정 탭은 값을 보여 준다. ACTIVE·persisted 를 쥔 채 부르지 않는다
fn announce(app: &tauri::AppHandle) {
    let Some(msg) = current(app) else { return };
    for label in app.windows().into_keys() {
        let _ = app.emit_to(label.as_str(), LAYOUT_EVENT, msg.clone());
    }
}

/// 창 왼쪽 위(물리 px)를 그 모니터의 작업 영역 안으로 옮긴 자리. 작업 표시줄도 항상 위 창이라 겹친 부분은 작업 표시줄이 앞으로 올 때
/// 가려진다 — 겹치지 않게 둔다 (ticket notify-box-taskbar-hide-sync). 작업 영역보다 크면 왼쪽 위 끝을 맞춘다
fn clamp_into(x: i32, y: i32, width: u32, height: u32, m: &tauri::Monitor) -> (i32, i32) {
    let a = m.work_area();
    let (ax, ay) = (a.position.x, a.position.y);
    let x = x.min(ax + a.size.width as i32 - width as i32).max(ax);
    let y = y.min(ay + a.size.height as i32 - height as i32).max(ay);
    (x, y)
}

/// 처음 가는 모니터에서의 상자 — 작업 영역의 오른쪽 아래, 한 줄 형태, 내용에 맞춤
fn default_layout(m: &tauri::Monitor) -> NotifyLayout {
    let (a, s, p) = (m.work_area(), m.scale_factor(), m.position());
    let px = |v: f64| (v * s).round() as i32;
    NotifyLayout {
        x: a.position.x + a.size.width as i32 - px(WIDTH as f64) - px(MARGIN) - p.x,
        y: a.position.y + a.size.height as i32 - px(HEIGHT as f64) - px(MARGIN) - p.y,
        width: WIDTH,
        height: HEIGHT,
        fit: true,
        form: NotifyForm::Line,
        font: 0,
    }
}

/// 그 모니터에서의 창 사각형(물리 px x·y·폭·높이) — 작업 영역 안으로 옮긴 것
fn rect(m: &tauri::Monitor, l: &NotifyLayout) -> (i32, i32, u32, u32) {
    let s = m.scale_factor();
    let (w, h) = ((l.width as f64 * s).round() as u32, (l.height as f64 * s).round() as u32);
    let (x, y) = clamp_into(m.position().x + l.x, m.position().y + l.y, w, h, m);
    (x, y, w, h)
}

/// 상자를 둘 모니터(ms 의 순번)와 거기서의 상자. 이 모니터 조합에서 마지막으로 있던 모니터, 처음 보는 조합이면 at(지금 창 가운데)이 있는
/// 모니터, 그것도 없으면 주 모니터다. 그 모니터의 기록이 없으면 default_layout
fn target(app: &tauri::AppHandle, ms: &[Mon], at: Option<(f64, f64)>) -> Option<(usize, NotifyLayout)> {
    if ms.is_empty() {
        return None;
    }
    let setup = setup_key(ms);
    let st = app.state::<crate::AppState>().persisted.lock().unwrap().notify_window.clone();
    let i = (st.last.get(&setup).and_then(|k| ms.iter().position(|m| m.key == *k)))
        .or_else(|| at.and_then(|(x, y)| ms.iter().position(|m| m.contains(x, y))))
        .or_else(|| {
            let p = app.primary_monitor().ok().flatten()?;
            ms.iter().position(|m| m.m.position() == p.position())
        })
        .unwrap_or(0);
    Some((i, st.get(&setup, &ms[i].key).unwrap_or_else(|| default_layout(&ms[i].m))))
}

/// 창을 그 모니터의 상자대로 놓고 알린다
fn apply(w: &tauri::WebviewWindow, setup: String, mon: &Mon, layout: NotifyLayout) {
    let (x, y, width, height) = rect(&mon.m, &layout);
    // 자리 먼저 — 배율이 다른 모니터로 넘어가면 Windows 가 창 크기를 바꾸므로 크기는 옮긴 뒤에 준다
    let _ = w.set_position(tauri::PhysicalPosition::new(x, y));
    let _ = w.set_size(tauri::PhysicalSize::new(width, height));
    *ACTIVE.lock().unwrap() = Some(Active { setup, monitor: mon.key.clone(), layout });
    announce(w.app_handle());
}

fn center(w: &tauri::WebviewWindow) -> Option<(f64, f64)> {
    let (p, s) = (w.outer_position().ok()?, w.outer_size().ok()?);
    Some((p.x as f64 + s.width as f64 / 2.0, p.y as f64 + s.height as f64 / 2.0))
}

/// 지금 모니터 조합에 맞는 자리로 — 모니터 조합이 바뀌었을 때
fn place(w: &tauri::WebviewWindow) {
    let ms = monitors(w.app_handle());
    if let Some((i, layout)) = target(w.app_handle(), &ms, center(w)) {
        apply(w, setup_key(&ms), &ms[i], layout);
    }
}

/// 지금 창 사각형을 상자가 놓인 모니터의 기록으로 state.json 에 남기고 알린다 — 끌기·크기 바꾸기를 마쳤을 때, 높이 맞춤으로 자리가
/// 바뀌었을 때, 메뉴·설정 탭으로 형태를 바꿨을 때 부른다(끄는 동안은 쓰지 않는다). 모니터 조합이 그사이 바뀌었으면 Windows 가 옮겨 놓은
/// 자리를 남기지 않고 그 조합의 자리로 간다 — 다른 조합의 기록이 흐트러지지 않게
fn remember(w: &tauri::WebviewWindow) {
    let app = w.app_handle();
    let ms = monitors(app);
    let setup = setup_key(&ms);
    let (Ok(p), Ok(size), Ok(s), Some((cx, cy))) = (w.outer_position(), w.inner_size(), w.scale_factor(), center(w)) else { return };
    let mut guard = ACTIVE.lock().unwrap();
    let Some(a) = guard.as_mut() else { return };
    if a.setup != setup {
        drop(guard);
        place(w);
        return;
    }
    let Some(mon) = ms.iter().find(|m| m.contains(cx, cy)).or_else(|| ms.iter().find(|m| m.key == a.monitor)) else { return };
    a.monitor = mon.key.clone();
    a.layout.x = p.x - mon.m.position().x;
    a.layout.y = p.y - mon.m.position().y;
    a.layout.width = (size.width as f64 / s).round() as u32;
    a.layout.height = (size.height as f64 / s).round() as u32;
    let layout = a.layout;
    drop(guard);
    {
        let state = app.state::<crate::AppState>();
        let mut ps = state.persisted.lock().unwrap();
        if ps.notify_window.put(&setup, &mon.key, layout) {
            crate::save_state(state.state_file.as_deref(), &ps);
        }
    }
    announce(app);
}

/// 모니터 조합 감시 — 2초마다 연결된 모니터를 보고, 조합이 바뀌었으면(도킹·분리) 상자를 그 조합의 자리로 옮긴다
static SETUP_WATCH: AtomicBool = AtomicBool::new(false);
fn watch_setup(app: tauri::AppHandle) {
    if SETUP_WATCH.swap(true, Ordering::Relaxed) {
        return;
    }
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_secs(2));
        let Some(w) = app.get_webview_window(LABEL) else { continue };
        if RESIZE.lock().unwrap().is_some() {
            continue;
        }
        let setup = setup_key(&monitors(&app));
        let changed = ACTIVE.lock().unwrap().as_ref().is_some_and(|a| a.setup != setup);
        if changed {
            place(&w);
        }
    });
}

/// 알림 창 열기 — 없으면 만든다(활성화하지 않는다). 이미 있으면 reveal(기본 true)일 때 활성화 없이 다시 보인다 — 본 창 부팅은 false 로
/// 불러 다른 창이 띄웠거나 사용자가 숨긴 창을 그대로 둔다. 전체 화면이라 숨긴 동안은 다시 보이지 않는다(끝나면 감시가 되살린다)
#[tauri::command]
pub async fn notify_window_open(app: tauri::AppHandle, reveal: Option<bool>) -> Result<(), String> {
    if let Some(w) = app.get_webview_window(LABEL) {
        if reveal != Some(false) && !FS_HIDDEN.load(Ordering::Relaxed) {
            // 숨겼던 상자는 빈 채로 다시 보인다 — 그 뒤의 알림만 담는다 (ticket notify-options)
            if !w.is_visible().unwrap_or(true) {
                let _ = w.emit_to(LABEL, CLEAR_EVENT, ());
            }
            win::show_no_activate(&w);
        }
        return Ok(());
    }
    let ms = monitors(&app);
    let (x, y, width, height, s) = match target(&app, &ms, None) {
        Some((i, layout)) => {
            // 페이지가 뜨자마자 notify_window_layout 으로 묻는다 — 창을 만들기 전에 정해 둔다
            *ACTIVE.lock().unwrap() = Some(Active { setup: setup_key(&ms), monitor: ms[i].key.clone(), layout });
            let (x, y, w, h) = rect(&ms[i].m, &layout);
            (x, y, w, h, ms[i].m.scale_factor())
        }
        None => (100, 100, WIDTH, HEIGHT, 1.0),
    };
    let w = tauri::WebviewWindowBuilder::new(&app, LABEL, tauri::WebviewUrl::App("notify.html".into()))
        .title("Superlite Notifications")
        // devtools feature(미리보기용, ticket browser-tab-full)가 켜도 종전대로 디버그 빌드에서만
        .devtools(cfg!(debug_assertions))
        .inner_size(width as f64 / s, height as f64 / s)
        .position(x as f64 / s, y as f64 / s)
        .decorations(false)
        .transparent(true)
        // WHY: 그림자를 켜면 장식 없는 창에 보이지 않는 테두리가 붙어 내용 밖에 흰 띠·점이 드러났다(실기 2026-11-18). 상자의 테두리·
        //      둥근 모서리는 CSS 가 그린다. 창 효과(Acrylic)도 활성화되지 않는 창에서는 단색으로 떨어져 쓰지 않는다
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .focused(false)
        .focusable(false)
        .disable_drag_drop_handler()
        // WHY: 한 프로세스의 WebView2 는 같은 사용자 데이터 폴더를 쓰려면 브라우저 인자가 같아야 한다 — 본 창과 다르면
        //      환경 생성이 실패해 창이 생기지 않는다. 생성은 메인 스레드로 넘겨져 build() 는 Ok 를 돌려주고 label 만 남는다
        //      (2026-11-18 실기: 위치·크기가 전부 null, 다시 만들기는 "label already exists")
        .additional_browser_args(&crate::browser_args())
        // 환경 옵션이라 본 창과 같아야 한다 (main.rs build_window 참고)
        .scroll_bar_style(crate::SCROLL_BAR_STYLE)
        .build()
        .map_err(|e| {
            eprintln!("superlite: notify window build failed: {e}");
            e.to_string()
        })?;
    // 논리 좌표는 배율이 다른 모니터에서 어느 배율로 바뀔지 모호하다 — 물리 사각형을 그대로 다시 준다
    let _ = w.set_position(tauri::PhysicalPosition::new(x, y));
    let _ = w.set_size(tauri::PhysicalSize::new(width, height));
    win::watch_foreground(&w);
    // 본 창의 설정 탭에 — 창이 생기기 전에는 보여 줄 상자가 없었다
    announce(&app);
    watch_setup(app);
    Ok(())
}

/// 지금 상자(LayoutMsg) — 알림 창 페이지와 본 창이 뜰 때 묻는다. 그 뒤의 변화는 LAYOUT_EVENT 로 간다
#[tauri::command]
pub async fn notify_window_layout(app: tauri::AppHandle) -> Option<LayoutMsg> {
    current(&app)
}

/// 설정 탭 Notifications 에서 고치기 — 우클릭 메뉴·가장자리 끌기와 같은 것을 상자가 놓인 모니터에 한다. 높이를 주면 그 크기로 정해지고
/// (fit 을 끈다), fit 을 켜면 높이는 페이지가 내용을 재서 notify_window_fit 으로 맞춘다. 창이 없으면 아무 일도 없다
#[tauri::command]
pub async fn notify_window_set(app: tauri::AppHandle, patch: LayoutPatch) {
    let Some(w) = app.get_webview_window(LABEL) else { return };
    if patch.separate.is_some_and(|on| current(&app).is_some_and(|c| c.separate != on)) {
        toggle_separate(&w);
    }
    // fit 을 먼저 고친다 — 높이를 정하는 사이에 페이지의 높이 맞춤이 되돌리지 않게
    if let Some(a) = ACTIVE.lock().unwrap().as_mut() {
        let l = &mut a.layout;
        l.form = patch.form.unwrap_or(l.form);
        l.font = patch.font.filter(|f| *f == 0 || FONTS.contains(f)).unwrap_or(l.font);
        l.fit = if patch.height.is_some() { false } else { patch.fit.unwrap_or(l.fit) };
    }
    if patch.width.is_some() || patch.height.is_some() {
        resize_to(&w, patch.width, patch.height);
    }
    remember(&w);
}

/// 창을 그 크기(논리 px)로 — 가장 작은 크기와 작업 영역 사이로 맞춘다. 상자가 작업 영역의 오른쪽·아래쪽 절반에 있으면 그쪽 끝이
/// 제자리에 남는다(높이 맞춤과 같다)
fn resize_to(w: &tauri::WebviewWindow, width: Option<u32>, height: Option<u32>) {
    let _geom = GEOM.lock().unwrap();
    let (Ok(s), Ok(pos), Ok(size), Ok(Some(m))) = (w.scale_factor(), w.outer_position(), w.inner_size(), w.current_monitor()) else { return };
    let a = m.work_area();
    let nw = width.map_or(size.width, |v| ((v as f64).max(MIN_WIDTH) * s).round() as u32).min(a.size.width);
    let nh = height.map_or(size.height, |v| ((v as f64).max(MIN_HEIGHT) * s).round() as u32).min(a.size.height);
    let right = pos.x + size.width as i32 / 2 > a.position.x + a.size.width as i32 / 2;
    let bottom = pos.y + size.height as i32 / 2 > a.position.y + a.size.height as i32 / 2;
    let x = if right { pos.x + size.width as i32 - nw as i32 } else { pos.x };
    let y = if bottom { pos.y + size.height as i32 - nh as i32 } else { pos.y };
    let (x, y) = clamp_into(x, y, nw, nh, &m);
    let _ = w.set_size(tauri::PhysicalSize::new(nw, nh));
    let _ = w.set_position(tauri::PhysicalPosition::new(x, y));
}

/// 끌기 시작 때 커서가 창 안 어디를 잡았는지(창 크기에 대한 비율). 배율이 다른 모니터로 넘어가면 창 크기가 바뀌므로
/// 픽셀 대신 비율로 둔다 (2026-11-18 실기: 다른 화면으로 끌면 잡은 자리가 어긋났다)
static GRAB: Mutex<(f64, f64)> = Mutex::new((0.0, 0.0));

/// 끌기 시작 — OS 끌기(startDragging)는 끄는 동안 wry 가 웹뷰에 포커스를 줘(WM_ENTERSIZEMOVE → MoveFocus) 창이 앞으로 오므로
/// 직접 옮긴다 (2026-11-18 실기)
#[tauri::command]
pub async fn notify_window_drag_start(window: tauri::WebviewWindow) -> Result<(), String> {
    let c = window.cursor_position().map_err(|e| e.to_string())?;
    let p = window.outer_position().map_err(|e| e.to_string())?;
    let s = window.outer_size().map_err(|e| e.to_string())?;
    *GRAB.lock().unwrap() = ((c.x - p.x as f64) / s.width as f64, (c.y - p.y as f64) / s.height as f64);
    Ok(())
}

/// 끌기 중 — 지금 커서 자리(물리 px)에서 잡은 비율만큼 뺀 곳으로. 브라우저 좌표 × 배율로 계산하면 배율이 바뀌는 순간 틀어진다.
/// 끄는 동안은 작업 영역에 붙잡지 않는다 — 위아래로 놓인 모니터 사이를 넘을 때 작업 표시줄에서 걸렸다 (사용자 2026-11-22)
#[tauri::command]
pub async fn notify_window_drag_move(window: tauri::WebviewWindow) -> Result<(), String> {
    let c = window.cursor_position().map_err(|e| e.to_string())?;
    let s = window.outer_size().map_err(|e| e.to_string())?;
    let (rx, ry) = *GRAB.lock().unwrap();
    let (x, y) = ((c.x - rx * s.width as f64).round() as i32, (c.y - ry * s.height as f64).round() as i32);
    window.set_position(tauri::PhysicalPosition::new(x, y)).map_err(|e| e.to_string())
}

/// 끌기 끝 — 상자 가운데가 있는 모니터(가운데가 화면 밖이면 커서가 있는 모니터)의 작업 영역 안으로 옮기고 자리를 남긴다.
/// 다른 모니터에 놓았으면 크기·형태·글자 크기를 그 모니터에서 쓰던 것으로 바꾼다 — 자리는 놓은 곳이고 잡은 자리가 커서 아래에 남는다.
/// 처음 온 모니터면 지금 모양 그대로다
#[tauri::command]
pub async fn notify_window_drag_end(window: tauri::WebviewWindow) {
    let app = window.app_handle();
    let ms = monitors(app);
    let setup = setup_key(&ms);
    if let (Ok(p), Ok(s), Some((cx, cy))) = (window.outer_position(), window.outer_size(), center(&window)) {
        let cursor = window.cursor_position().ok();
        let mon = (ms.iter().find(|m| m.contains(cx, cy))).or_else(|| cursor.and_then(|c| ms.iter().find(|m| m.contains(c.x, c.y))));
        if let Some(mon) = mon {
            let crossed = ACTIVE.lock().unwrap().as_ref().is_some_and(|a| a.setup == setup && a.monitor != mon.key);
            let saved = if crossed { app.state::<crate::AppState>().persisted.lock().unwrap().notify_window.get(&setup, &mon.key) } else { None };
            if let Some(saved) = saved {
                let (rx, ry) = *GRAB.lock().unwrap();
                let (c, sc) = (cursor.unwrap_or(tauri::PhysicalPosition::new(cx, cy)), mon.m.scale_factor());
                let x = (c.x - rx * saved.width as f64 * sc).round() as i32 - mon.m.position().x;
                let y = (c.y - ry * saved.height as f64 * sc).round() as i32 - mon.m.position().y;
                apply(&window, setup, mon, NotifyLayout { x, y, ..saved });
            } else {
                let (x, y) = clamp_into(p.x, p.y, s.width, s.height, &mon.m);
                if (x, y) != (p.x, p.y) {
                    let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
                }
            }
        }
    }
    remember(&window);
}

/// 크기를 바꾸는 중 — 잡은 가장자리(h: 왼쪽 -1·오른쪽 1, v: 위 -1·아래 1, 잡지 않은 축은 0)와 시작 때의 창 사각형·커서(물리 px)
#[derive(Clone, Copy)]
struct Resize {
    h: i32,
    v: i32,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    cx: f64,
    cy: f64,
}
static RESIZE: Mutex<Option<Resize>> = Mutex::new(None);

/// 크기 바꾸기 시작 — edge 는 잡은 가장자리(n·s·w·e, 모서리는 둘을 붙인다). OS 크기 바꾸기도 끌기처럼 창을 앞으로 가져오므로 직접 한다.
/// 위·아래를 잡으면 높이가 정해진다(fit 을 끈다 — 비어도 그 크기). 왼쪽·오른쪽만 잡으면 폭만 바뀌고 높이는 그대로 내용을 따른다
#[tauri::command]
pub async fn notify_window_resize_start(window: tauri::WebviewWindow, edge: String) -> Result<(), String> {
    let c = window.cursor_position().map_err(|e| e.to_string())?;
    let p = window.outer_position().map_err(|e| e.to_string())?;
    let s = window.inner_size().map_err(|e| e.to_string())?;
    let h = if edge.contains('w') { -1 } else if edge.contains('e') { 1 } else { 0 };
    let v = if edge.contains('n') { -1 } else if edge.contains('s') { 1 } else { 0 };
    if v != 0 {
        let fixed = ACTIVE.lock().unwrap().as_mut().filter(|a| a.layout.fit).map(|a| a.layout.fit = false).is_some();
        if fixed {
            announce(window.app_handle());
        }
    }
    *RESIZE.lock().unwrap() = Some(Resize { h, v, x: p.x, y: p.y, width: s.width as i32, height: s.height as i32, cx: c.x, cy: c.y });
    Ok(())
}

/// 크기 바꾸는 중 — 시작 때의 사각형에 커서가 움직인 만큼을 더한다. 잡은 가장자리의 반대쪽은 움직이지 않는다.
/// 잡지 않은 축은 지금 값을 둔다 — 내용에 맞춤이면 높이는 그사이 페이지가 바꾼다
#[tauri::command]
pub async fn notify_window_resize_move(window: tauri::WebviewWindow) -> Result<(), String> {
    let _geom = GEOM.lock().unwrap();
    let Some(r) = *RESIZE.lock().unwrap() else { return Ok(()) };
    let c = window.cursor_position().map_err(|e| e.to_string())?;
    let s = window.scale_factor().map_err(|e| e.to_string())?;
    let pos = window.outer_position().map_err(|e| e.to_string())?;
    let size = window.inner_size().map_err(|e| e.to_string())?;
    let (dx, dy) = ((c.x - r.cx).round() as i32, (c.y - r.cy).round() as i32);
    let (mut x, mut y, mut w, mut h) = (pos.x, pos.y, size.width as i32, size.height as i32);
    if r.h != 0 {
        w = (r.width + r.h * dx).max((MIN_WIDTH * s).round() as i32);
        x = if r.h < 0 { r.x + r.width - w } else { r.x };
    }
    if r.v != 0 {
        h = (r.height + r.v * dy).max((MIN_HEIGHT * s).round() as i32);
        y = if r.v < 0 { r.y + r.height - h } else { r.y };
    }
    window.set_size(tauri::PhysicalSize::new(w as u32, h as u32)).map_err(|e| e.to_string())?;
    window.set_position(tauri::PhysicalPosition::new(x, y)).map_err(|e| e.to_string())
}

/// 크기 바꾸기 끝 — 작업 영역보다 크면 줄이고 그 안으로 옮긴 뒤 남긴다
#[tauri::command]
pub async fn notify_window_resize_end(window: tauri::WebviewWindow) {
    *RESIZE.lock().unwrap() = None;
    if let (Ok(p), Ok(s), Ok(Some(m))) = (window.outer_position(), window.inner_size(), window.current_monitor()) {
        let a = m.work_area();
        let (w, h) = (s.width.min(a.size.width), s.height.min(a.size.height));
        let (x, y) = clamp_into(p.x, p.y, w, h, &m);
        if (w, h) != (s.width, s.height) {
            let _ = window.set_size(tauri::PhysicalSize::new(w, h));
        }
        if (x, y) != (p.x, p.y) {
            let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
        }
    }
    remember(&window);
}

/// 메뉴가 떠 있는 동안 — 앞 창 되돌리기(win::watch_foreground)가 끼어들지 않는다. 메뉴는 창을 잠시 앞으로 가져와야 제대로 닫힌다
static IN_MENU: AtomicBool = AtomicBool::new(false);

/// 우클릭 메뉴의 항목 번호 — 글자 크기는 MENU_FONT + px (0 은 폭을 따라)
const MENU_HIDE: u32 = 1;
const MENU_LINE: u32 = 2;
const MENU_TWO_LINE: u32 = 3;
const MENU_FIT: u32 = 4;
const MENU_SEPARATE: u32 = 5;
const MENU_FONT: u32 = 100;

/// 우클릭 메뉴 — 숨기기, 형태(한 줄·두 줄), 글자 크기(폭을 따라 또는 FONTS 가운데 하나), 내용에 맞춤, 이 모니터 조합에서 따로 기억.
/// Windows 기본 팝업 메뉴라 창 밖까지 그려진다. 메뉴가 닫히면 앞 창을 되돌린다. 형태·글자 크기는 상자가 놓인 모니터의 것이다.
/// 숨기기는 종 뷰 "Show the notification box" 끄기와 같다 — 본 창들에 HIDDEN_EVENT 를 보내 설정을 끄게 한다 (ticket notify-box-taskbar-hide-sync)
#[tauri::command]
pub async fn notify_window_menu(window: tauri::WebviewWindow) {
    let Some((setup, layout)) = ACTIVE.lock().unwrap().as_ref().map(|a| (a.setup.clone(), a.layout)) else { return };
    let separate = window.state::<crate::AppState>().persisted.lock().unwrap().notify_window.setups.contains_key(&setup);
    let w = window.clone();
    let _ = window.run_on_main_thread(move || {
        IN_MENU.store(true, Ordering::Relaxed);
        let cmd = win::context_menu(&w, &layout, separate);
        std::thread::spawn(move || {
            // 고른 것은 메인 스레드 밖에서 한다 — 창 자리·크기를 묻는 호출이 메인 스레드의 답을 기다린다
            menu_command(&w, cmd);
            std::thread::sleep(std::time::Duration::from_millis(300));
            IN_MENU.store(false, Ordering::Relaxed);
        });
    });
}

fn menu_command(w: &tauri::WebviewWindow, cmd: u32) {
    match cmd {
        MENU_HIDE => {
            win::hide(w);
            for label in w.app_handle().windows().into_keys().filter(|l| l != LABEL) {
                let _ = w.emit_to(label.as_str(), HIDDEN_EVENT, ());
            }
        }
        MENU_LINE => set_layout(w, |l| l.form = NotifyForm::Line),
        MENU_TWO_LINE => set_layout(w, |l| l.form = NotifyForm::TwoLine),
        // 높이는 페이지가 내용을 재서 notify_window_fit 으로 맞춘다
        MENU_FIT => set_layout(w, |l| l.fit = true),
        MENU_SEPARATE => toggle_separate(w),
        n if n >= MENU_FONT => set_layout(w, |l| l.font = n - MENU_FONT),
        _ => {}
    }
}

/// 상자가 놓인 모니터의 형태·글자 크기·fit 을 고치고 남긴다(remember 가 알린다)
fn set_layout(w: &tauri::WebviewWindow, f: impl FnOnce(&mut NotifyLayout)) {
    if let Some(a) = ACTIVE.lock().unwrap().as_mut() {
        f(&mut a.layout);
    }
    remember(w);
}

/// "이 모니터 조합에서 따로 기억" 켜고 끄기. 켜면 지금 상자가 그 조합만의 기록이 되고, 끄면 그 기록을 버리고 모니터 단위 기록으로 돌아간다
fn toggle_separate(w: &tauri::WebviewWindow) {
    let app = w.app_handle();
    let Some((setup, monitor, layout)) = ACTIVE.lock().unwrap().as_ref().map(|a| (a.setup.clone(), a.monitor.clone(), a.layout)) else { return };
    let state = app.state::<crate::AppState>();
    let back = {
        let mut ps = state.persisted.lock().unwrap();
        let nw = &mut ps.notify_window;
        let back = if nw.setups.remove(&setup).is_some() {
            nw.monitors.get(&monitor).copied()
        } else {
            nw.setups.insert(setup.clone(), BTreeMap::from([(monitor.clone(), layout)]));
            None
        };
        crate::save_state(state.state_file.as_deref(), &ps);
        back
    };
    if let (Some(l), Some(mon)) = (back, monitors(app).iter().find(|m| m.key == monitor)) {
        apply(w, setup, mon, l);
    }
    remember(w);
}

/// 알림 창 감추기 — 종 뷰에서 끌 때. 닫지 않으므로 줄과 자리가 남는다
#[tauri::command]
pub async fn notify_window_hide(app: tauri::AppHandle) {
    if let Some(w) = app.get_webview_window(LABEL) {
        win::hide(&w);
    }
}

/// 종 뷰 설정 "전체 화면일 때 숨김" — 켜져 있으면 1초마다 전체 화면 판정(SHQueryUserNotificationState)을 보고, 보이던 창을 숨겼다가
/// 끝나면 되살린다. 사용자가 숨긴 창은 건드리지 않는다. 숨긴 창에서는 페이지 타이머가 느려지므로 Rust 스레드가 본다
static FS_HIDE: AtomicBool = AtomicBool::new(false);
static FS_HIDDEN: AtomicBool = AtomicBool::new(false);
static FS_WATCH: AtomicBool = AtomicBool::new(false);

#[tauri::command]
pub async fn notify_window_fullscreen_hide(app: tauri::AppHandle, on: bool) {
    FS_HIDE.store(on, Ordering::Relaxed);
    if !on || FS_WATCH.swap(true, Ordering::Relaxed) {
        return;
    }
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_secs(1));
        let Some(w) = app.get_webview_window(LABEL) else { continue };
        let full = win::fullscreen();
        if FS_HIDDEN.load(Ordering::Relaxed) {
            if !full || !FS_HIDE.load(Ordering::Relaxed) {
                FS_HIDDEN.store(false, Ordering::Relaxed);
                win::show_no_activate(&w);
            }
        } else if full && FS_HIDE.load(Ordering::Relaxed) && w.is_visible().unwrap_or(false) {
            FS_HIDDEN.store(true, Ordering::Relaxed);
            win::hide(&w);
        }
    });
}

/// 내용 높이(논리 px)에 창 높이를 맞춘다 — 내용에 맞춤(fit)일 때만. 폭은 건드리지 않는다(가장자리 끌기가 정한다). 화면 아래쪽 절반에
/// 있으면 아래 끝을 고정한다(목록이 화면 가장자리에서 자라고 줄어든다). 자란 창은 작업 영역 안으로 옮긴다. 투명한 빈 곳을 만들지 않는 것도
/// 목적이다 — WebView2 창의 투명한 곳은 클릭이 뒤로 넘어가지 않는다
#[tauri::command]
pub async fn notify_window_fit(window: tauri::WebviewWindow, height: f64) -> Result<(), String> {
    // 아직 그려지기 전의 0 크기 측정이 창을 보이지 않게 줄이지 않도록
    if height < 16.0 || !ACTIVE.lock().unwrap().as_ref().is_some_and(|a| a.layout.fit) {
        return Ok(());
    }
    {
        let _geom = GEOM.lock().unwrap();
        let s = window.scale_factor().map_err(|e| e.to_string())?;
        let pos = window.outer_position().map_err(|e| e.to_string())?;
        let size = window.inner_size().map_err(|e| e.to_string())?;
        let nh = (height * s).round() as i32;
        if nh == size.height as i32 {
            return Ok(());
        }
        let (mut x, mut y) = (pos.x, pos.y);
        if let Ok(Some(m)) = window.current_monitor() {
            let r = m.work_area();
            if pos.y + size.height as i32 / 2 > r.position.y + r.size.height as i32 / 2 {
                y = pos.y + size.height as i32 - nh;
            }
            (x, y) = clamp_into(x, y, size.width, nh as u32, &m);
        }
        window.set_size(tauri::PhysicalSize::new(size.width, nh as u32)).map_err(|e| e.to_string())?;
        window.set_position(tauri::PhysicalPosition::new(x, y)).map_err(|e| e.to_string())?;
    }
    // 크기를 바꾸는 중에는 남기지 않는다 — 놓을 때(resize_end) 남긴다
    if RESIZE.lock().unwrap().is_none() {
        remember(&window);
    }
    Ok(())
}

/// "가기" — 출처 창을 앞으로 (사용자가 누른 것이라 포커스를 옮긴다). 그 항목의 동작은 페이지가 출처 창에 보낸 이벤트로 돈다
#[tauri::command]
pub async fn notify_window_go(app: tauri::AppHandle, label: String) {
    if let Some(w) = app.get_window(&label) {
        if w.is_minimized().unwrap_or(false) {
            let _ = w.unminimize();
        }
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// 본 창이 모두 닫히면 알림 창도 닫는다 — 남겨 두면 프로세스가 끝나지 않는다
pub fn close_if_alone(app: &tauri::AppHandle, closing: &str) {
    let rest = app.windows().into_keys().filter(|l| l != LABEL && l != closing).count();
    if rest == 0 {
        if let Some(w) = app.get_webview_window(LABEL) {
            let _ = w.destroy();
        }
    }
}

#[cfg(windows)]
mod win {
    use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};

    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, SetForegroundWindow, SetWindowPos, ShowWindow, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
        SWP_SHOWWINDOW, SW_HIDE, SW_SHOWNOACTIVATE,
    };

    fn hwnd(w: &tauri::WebviewWindow) -> Option<HWND> {
        w.hwnd().ok().map(|h| HWND(h.0 as *mut _))
    }

    pub fn show_no_activate(w: &tauri::WebviewWindow) {
        let Some(h) = hwnd(w) else { return };
        unsafe {
            let _ = ShowWindow(h, SW_SHOWNOACTIVATE);
            let _ = SetWindowPos(h, Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
        }
    }

    pub fn hide(w: &tauri::WebviewWindow) {
        let Some(h) = hwnd(w) else { return };
        unsafe {
            let _ = ShowWindow(h, SW_HIDE);
        }
    }

    /// 모니터의 모델 식별값 — 제조사 세 글자 + 제품 번호(예: DELA0EC). Windows 가 붙이는 번호(\\.\DISPLAY1)는 도킹·재부팅 때 바뀌므로
    /// 그 이름으로 장치 경로(\\?\DISPLAY#DELA0EC#5&…#{…})를 물어 둘째 마디를 쓴다. 못 얻으면 이름 그대로
    pub fn model(m: &tauri::Monitor) -> String {
        use windows::core::PCWSTR;
        use windows::Win32::Graphics::Gdi::{EnumDisplayDevicesW, DISPLAY_DEVICEW};
        use windows::Win32::UI::WindowsAndMessaging::EDD_GET_DEVICE_INTERFACE_NAME;
        let name = m.name().cloned().unwrap_or_default();
        let wide: Vec<u16> = name.encode_utf16().chain([0]).collect();
        let mut dd = DISPLAY_DEVICEW { cb: std::mem::size_of::<DISPLAY_DEVICEW>() as u32, ..Default::default() };
        if unsafe { EnumDisplayDevicesW(PCWSTR(wide.as_ptr()), 0, &mut dd, EDD_GET_DEVICE_INTERFACE_NAME) }.as_bool() {
            let len = dd.DeviceID.iter().position(|&c| c == 0).unwrap_or(dd.DeviceID.len());
            if let Some(model) = String::from_utf16_lossy(&dd.DeviceID[..len]).split('#').nth(1).filter(|s| !s.is_empty()) {
                return model.to_owned();
            }
        }
        name
    }

    /// 커서 자리에 메뉴 — 고른 항목 번호(super::MENU_*)를, 고르지 않았으면 0 을 돌려준다. layout 은 지금 형태·글자 크기·fit(체크 표시),
    /// separate 는 이 모니터 조합을 따로 기억하는지. 메뉴는 소유 창이 앞에 있어야 바깥 클릭으로 닫히므로(Win32 TrackPopupMenu 규칙)
    /// 잠시 앞으로 가져오고, 닫힌 뒤 원래 앞 창으로 되돌린다
    pub fn context_menu(w: &tauri::WebviewWindow, layout: &super::NotifyLayout, separate: bool) -> u32 {
        use super::{NotifyForm, FONTS, MENU_FIT, MENU_FONT, MENU_HIDE, MENU_LINE, MENU_SEPARATE, MENU_TWO_LINE};
        use windows::core::{w, HSTRING, PCWSTR};
        use windows::Win32::Foundation::{LPARAM, POINT, WPARAM};
        use windows::Win32::UI::WindowsAndMessaging::{
            AppendMenuW, CreatePopupMenu, DestroyMenu, GetCursorPos, PostMessageW, TrackPopupMenu, MF_CHECKED, MF_GRAYED, MF_POPUP,
            MF_SEPARATOR, MF_STRING, TPM_RETURNCMD, TPM_RIGHTBUTTON, WM_NULL,
        };
        let Some(h) = hwnd(w) else { return 0 };
        let check = |on: bool| if on { MF_STRING | MF_CHECKED } else { MF_STRING };
        unsafe {
            let (Ok(menu), Ok(fonts)) = (CreatePopupMenu(), CreatePopupMenu()) else { return 0 };
            let _ = AppendMenuW(menu, MF_STRING, MENU_HIDE as usize, w!("숨기기"));
            let _ = AppendMenuW(menu, MF_SEPARATOR, 0, PCWSTR::null());
            let _ = AppendMenuW(menu, check(layout.form == NotifyForm::Line), MENU_LINE as usize, w!("한 줄"));
            let _ = AppendMenuW(menu, check(layout.form == NotifyForm::TwoLine), MENU_TWO_LINE as usize, w!("두 줄"));
            let _ = AppendMenuW(menu, MF_SEPARATOR, 0, PCWSTR::null());
            let _ = AppendMenuW(fonts, check(layout.font == 0), MENU_FONT as usize, w!("폭을 따라"));
            for f in FONTS {
                let _ = AppendMenuW(fonts, check(layout.font == f), (MENU_FONT + f) as usize, &HSTRING::from(f.to_string()));
            }
            // 하위 메뉴는 DestroyMenu(menu) 가 함께 없앤다
            let _ = AppendMenuW(menu, MF_POPUP, fonts.0 as usize, w!("글자 크기"));
            let _ = AppendMenuW(menu, if layout.fit { MF_STRING | MF_GRAYED } else { MF_STRING }, MENU_FIT as usize, w!("내용에 맞춤"));
            let _ = AppendMenuW(menu, MF_SEPARATOR, 0, PCWSTR::null());
            let _ = AppendMenuW(menu, check(separate), MENU_SEPARATE as usize, w!("이 모니터 조합에서 따로 기억"));
            // 클릭으로 알림 창이 이미 앞 창이 됐으면 그 전의 앞 창을 되돌릴 대상으로
            let fg = GetForegroundWindow();
            let prev = if fg == h { HWND(LAST_FG.load(Ordering::Relaxed) as *mut _) } else { fg };
            let mut pt = POINT::default();
            let _ = GetCursorPos(&mut pt);
            let _ = SetForegroundWindow(h);
            let cmd = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON, pt.x, pt.y, None, h, None);
            let _ = PostMessageW(Some(h), WM_NULL, WPARAM(0), LPARAM(0));
            let _ = DestroyMenu(menu);
            if !prev.is_invalid() && prev != h {
                let _ = SetForegroundWindow(prev);
            }
            cmd.0 as u32
        }
    }

    /// 전체 화면 앱·프레젠테이션이 앞에 있는가 — Windows 가 자기 알림을 숨길 때 쓰는 판정. 2 전체 화면 앱(busy) 3 D3D 전체 화면
    /// 4 프레젠테이션 7 스토어 앱 전체 화면
    pub fn fullscreen() -> bool {
        use windows::Win32::UI::Shell::SHQueryUserNotificationState;
        matches!(unsafe { SHQueryUserNotificationState() }.map(|q| q.0).unwrap_or(0), 2 | 3 | 4 | 7)
    }

    static NOTIFY_HWND: AtomicIsize = AtomicIsize::new(0);
    static LAST_FG: AtomicIsize = AtomicIsize::new(0);
    static HOOKED: AtomicBool = AtomicBool::new(false);
    static RESTORING: AtomicBool = AtomicBool::new(false);

    /// 알림 창이 앞 창이 되면(클릭 때 WebView2 가 포커스를 가져간다 — 앱이 막을 수 없다) 마우스 단추를 모두 뗀 뒤 원래 앞 창으로
    /// 되돌린다. 앞 창 변경은 SetWinEventHook(EVENT_SYSTEM_FOREGROUND) 로 본다. 메뉴를 띄운 동안(IN_MENU)은 두고, 메뉴 쪽이 되돌린다
    pub fn watch_foreground(w: &tauri::WebviewWindow) {
        use windows::Win32::UI::Accessibility::{SetWinEventHook, HWINEVENTHOOK};
        use windows::Win32::UI::WindowsAndMessaging::{EVENT_SYSTEM_FOREGROUND, WINEVENT_OUTOFCONTEXT};
        let Some(h) = hwnd(w) else { return };
        NOTIFY_HWND.store(h.0 as isize, Ordering::Relaxed);
        let fg = unsafe { GetForegroundWindow() };
        if fg != h {
            LAST_FG.store(fg.0 as isize, Ordering::Relaxed);
        }
        if HOOKED.swap(true, Ordering::Relaxed) {
            return;
        }
        unsafe extern "system" fn on_fg(_: HWINEVENTHOOK, _: u32, fg: HWND, _: i32, _: i32, _: u32, _: u32) {
            if fg.is_invalid() {
                return;
            }
            if fg.0 as isize != NOTIFY_HWND.load(Ordering::Relaxed) {
                LAST_FG.store(fg.0 as isize, Ordering::Relaxed);
                return;
            }
            if super::IN_MENU.load(Ordering::Relaxed) || RESTORING.swap(true, Ordering::Relaxed) {
                return;
            }
            // 끄는 중·휠 클릭 중에 되돌리면 포인터 잡기가 풀리거나 클릭이 끝나기 전에 창이 바뀌므로 단추를 모두 뗄 때까지 기다린다
            std::thread::spawn(|| {
                use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_MBUTTON, VK_RBUTTON};
                use windows::Win32::UI::WindowsAndMessaging::IsWindow;
                let down = |vk: u16| unsafe { GetAsyncKeyState(vk as i32) } as u16 & 0x8000 != 0;
                while down(VK_LBUTTON.0) || down(VK_MBUTTON.0) || down(VK_RBUTTON.0) {
                    std::thread::sleep(std::time::Duration::from_millis(30));
                }
                let prev = HWND(LAST_FG.load(Ordering::Relaxed) as *mut _);
                let still = unsafe { GetForegroundWindow() }.0 as isize == NOTIFY_HWND.load(Ordering::Relaxed);
                if still && !super::IN_MENU.load(Ordering::Relaxed) && !prev.is_invalid() && unsafe { IsWindow(Some(prev)) }.as_bool() {
                    let _ = unsafe { SetForegroundWindow(prev) };
                }
                RESTORING.store(false, Ordering::Relaxed);
            });
        }
        let _ = w.run_on_main_thread(|| unsafe {
            let hook = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, None, Some(on_fg), 0, 0, WINEVENT_OUTOFCONTEXT);
            if hook.is_invalid() {
                eprintln!("superlite: notify window foreground hook failed");
            }
        });
    }
}

#[cfg(not(windows))]
mod win {
    pub fn fullscreen() -> bool {
        false
    }
    pub fn watch_foreground(_: &tauri::WebviewWindow) {}
    pub fn model(m: &tauri::Monitor) -> String {
        m.name().cloned().unwrap_or_default()
    }
    pub fn context_menu(_: &tauri::WebviewWindow, _: &super::NotifyLayout, _: bool) -> u32 {
        super::MENU_HIDE
    }
    pub fn show_no_activate(w: &tauri::WebviewWindow) {
        let _ = w.show();
    }
    pub fn hide(w: &tauri::WebviewWindow) {
        let _ = w.hide();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn layout(x: i32, width: u32) -> NotifyLayout {
        NotifyLayout { x, y: 0, width, height: 32, fit: true, form: NotifyForm::Line, font: 0 }
    }

    #[test]
    fn same_model_monitors_are_numbered_by_position() {
        let ids = [("AAA1400".to_owned(), 2560, 0), ("DELA0EC".to_owned(), 0, 0), ("AAA1400".to_owned(), -1920, 0)];
        assert_eq!(number_keys(&ids), ["AAA1400#1", "DELA0EC", "AAA1400"]);
    }

    #[test]
    fn separate_setup_keeps_its_own_record() {
        let mut st = NotifyState::default();
        assert!(st.put("work", "AAA", layout(10, 640)));
        assert!(!st.put("work", "AAA", layout(10, 640)));
        // 따로 기억하지 않는 조합은 모니터 단위 기록을 함께 쓴다
        assert_eq!(st.get("out", "AAA"), Some(layout(10, 640)));
        // 따로 기억하는 조합에서 바꾼 것은 다른 조합에 닿지 않고, 거기 없는 모니터는 모니터 단위 기록을 쓴다
        st.setups.insert("out".into(), BTreeMap::new());
        assert!(st.put("out", "AAA", layout(5, 280)));
        assert_eq!(st.get("out", "AAA"), Some(layout(5, 280)));
        assert_eq!(st.get("work", "AAA"), Some(layout(10, 640)));
        assert_eq!(st.last.get("out").map(String::as_str), Some("AAA"));
    }

    #[test]
    fn old_rect_state_is_ignored() {
        let st: NotifyState = serde_json::from_str(r#"{"x":-1650,"y":900,"width":420,"height":48}"#).unwrap();
        assert!(st.is_empty());
        let json = r#"{"monitors":{"AAA":{"x":1,"y":2,"width":640,"height":940,"fit":false,"form":"twoLine","font":24}},"last":{"AAA":"AAA"}}"#;
        let st: NotifyState = serde_json::from_str(json).unwrap();
        assert_eq!(st.monitors["AAA"].form, NotifyForm::TwoLine);
        assert_eq!(serde_json::to_string(&st).unwrap(), json);
    }
}
