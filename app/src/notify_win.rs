//! 항상 위 알림 창 (ticket topmost-notify-window, 조사는 docs/report/topmost-notify-window-research.md).
//! 창 하나(label "notify", front 의 notify.html)를 머리줄 없이·투명하게·항상 위로·작업 표시줄 밖에 띄운다.
//! 보이기·숨기기는 활성화 없이(SW_SHOWNOACTIVATE·SW_HIDE) 하고, 창 자리는 state.json 의 notifyWindow(물리 px 사각형)에 남긴다.
//! 항목은 본 창 front 가 Tauri 이벤트로 보내고, "가기" 는 알림 창 페이지가 출처 창에 이벤트를 돌려보낸 뒤 notify_window_go 로 그 창을 앞으로 가져온다.
use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{Emitter, Manager};

pub const LABEL: &str = "notify";
/// 상자 비우기 — front/src/notify/shared.ts CLEAR_EVENT 와 같은 이름
const CLEAR_EVENT: &str = "notify-window-clear";
/// 우클릭 "숨기기" 를 본 창들에 — front/src/notify/shared.ts HIDDEN_EVENT 와 같은 이름
const HIDDEN_EVENT: &str = "notify-window-hidden";
/// 처음 띄울 때의 논리 크기 — 페이지의 A2 상자 폭과 빈 상태(W1) 높이. 페이지가 그린 뒤 notify_window_fit 이 맞춘다
const WIDTH: f64 = 280.0;
const HEIGHT: f64 = 32.0;
const MARGIN: f64 = 12.0;

/// state.json 의 notifyWindow — 마지막 창 사각형(물리 px). 크기까지 남겨야 다시 켤 때 고정 모서리(아래·오른쪽 끝)가 지난번 자리에 남는다
#[derive(Clone, Copy, PartialEq, Debug, serde::Serialize, serde::Deserialize)]
pub struct NotifyRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

/// 지금 창 사각형을 state.json 에 — 끌기를 마쳤을 때와 크기 맞춤으로 자리가 바뀌었을 때만 부른다(끄는 동안은 쓰지 않는다)
fn remember(w: &tauri::WebviewWindow) {
    let (Ok(p), Ok(s)) = (w.outer_position(), w.inner_size()) else { return };
    let rect = NotifyRect { x: p.x, y: p.y, width: s.width, height: s.height };
    let state = w.app_handle().state::<crate::AppState>();
    let mut ps = state.persisted.lock().unwrap();
    if ps.notify_window != Some(rect) {
        ps.notify_window = Some(rect);
        crate::save_state(state.state_file.as_deref(), &ps);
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

/// 처음 띄울 사각형(물리 px)과 그 모니터의 배율. 저장된 사각형의 가운데가 지금 모니터 어딘가의 작업 영역 안이면 그 작업 영역 안으로
/// 옮겨서, 아니면 주 모니터 작업 영역의 오른쪽 아래
fn initial_rect(app: &tauri::AppHandle) -> Option<(NotifyRect, f64)> {
    let saved = app.state::<crate::AppState>().persisted.lock().unwrap().notify_window;
    if let Some(r) = saved {
        let (cx, cy) = (r.x + r.width as i32 / 2, r.y + r.height as i32 / 2);
        for m in app.available_monitors().unwrap_or_default() {
            let a = m.work_area();
            let inside = cx >= a.position.x
                && cy >= a.position.y
                && cx < a.position.x + a.size.width as i32
                && cy < a.position.y + a.size.height as i32;
            if inside {
                let (x, y) = clamp_into(r.x, r.y, r.width, r.height, &m);
                return Some((NotifyRect { x, y, ..r }, m.scale_factor()));
            }
        }
    }
    let m = app.primary_monitor().ok().flatten()?;
    let (a, s) = (m.work_area(), m.scale_factor());
    let (w, h, margin) = ((WIDTH * s).round() as i32, (HEIGHT * s).round() as i32, (MARGIN * s).round() as i32);
    let rect = NotifyRect {
        x: a.position.x + a.size.width as i32 - w - margin,
        y: a.position.y + a.size.height as i32 - h - margin,
        width: w as u32,
        height: h as u32,
    };
    Some((rect, s))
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
    let (rect, s) = initial_rect(&app).unwrap_or((NotifyRect { x: 100, y: 100, width: WIDTH as u32, height: HEIGHT as u32 }, 1.0));
    let w = tauri::WebviewWindowBuilder::new(&app, LABEL, tauri::WebviewUrl::App("notify.html".into()))
        .title("Superlite Notifications")
        // devtools feature(미리보기용, ticket browser-tab-full)가 켜도 종전대로 디버그 빌드에서만
        .devtools(cfg!(debug_assertions))
        .inner_size(rect.width as f64 / s, rect.height as f64 / s)
        .position(rect.x as f64 / s, rect.y as f64 / s)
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
        .scroll_bar_style(tauri::webview::ScrollBarStyle::FluentOverlay)
        .build()
        .map_err(|e| {
            eprintln!("superlite: notify window build failed: {e}");
            e.to_string()
        })?;
    // 논리 좌표는 배율이 다른 모니터에서 어느 배율로 바뀔지 모호하다 — 저장한 물리 사각형을 그대로 다시 준다
    let _ = w.set_position(tauri::PhysicalPosition::new(rect.x, rect.y));
    let _ = w.set_size(tauri::PhysicalSize::new(rect.width, rect.height));
    win::watch_foreground(&w);
    Ok(())
}

/// 끌기 시작 때 커서가 창 안 어디를 잡았는지(창 크기에 대한 비율). 배율이 다른 모니터로 넘어가면 창 크기가 바뀌므로
/// 픽셀 대신 비율로 둔다 (2026-11-18 실기: 다른 화면으로 끌면 잡은 자리가 어긋났다)
static GRAB: std::sync::Mutex<(f64, f64)> = std::sync::Mutex::new((0.0, 0.0));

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

/// 끌기 끝 — 상자 가운데가 있는 모니터(가운데가 화면 밖이면 커서가 있는 모니터)의 작업 영역 안으로 옮기고 자리를 남긴다
#[tauri::command]
pub async fn notify_window_drag_end(window: tauri::WebviewWindow) {
    if let (Ok(p), Ok(s)) = (window.outer_position(), window.outer_size()) {
        let (cx, cy) = (p.x as f64 + s.width as f64 / 2.0, p.y as f64 + s.height as f64 / 2.0);
        let m = window.monitor_from_point(cx, cy).ok().flatten().or_else(|| {
            let c = window.cursor_position().ok()?;
            window.monitor_from_point(c.x, c.y).ok().flatten()
        });
        if let Some(m) = m {
            let (x, y) = clamp_into(p.x, p.y, s.width, s.height, &m);
            if (x, y) != (p.x, p.y) {
                let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
            }
        }
    }
    remember(&window);
}

/// 메뉴가 떠 있는 동안 — 앞 창 되돌리기(win::watch_foreground)가 끼어들지 않는다. 메뉴는 창을 잠시 앞으로 가져와야 제대로 닫힌다
static IN_MENU: AtomicBool = AtomicBool::new(false);

/// 우클릭 메뉴 — "숨기기" 하나. Windows 기본 팝업 메뉴라 창 밖까지 그려진다. 메뉴가 닫히면 앞 창을 되돌린다.
/// 숨기기는 종 뷰 "Show the notification box" 끄기와 같다 — 본 창들에 HIDDEN_EVENT 를 보내 설정을 끄게 한다 (ticket notify-box-taskbar-hide-sync)
#[tauri::command]
pub async fn notify_window_menu(window: tauri::WebviewWindow) {
    let w = window.clone();
    let _ = window.run_on_main_thread(move || {
        IN_MENU.store(true, Ordering::Relaxed);
        if win::context_menu(&w) {
            win::hide(&w);
            for label in w.app_handle().windows().into_keys().filter(|l| l != LABEL) {
                let _ = w.emit_to(label.as_str(), HIDDEN_EVENT, ());
            }
        }
        std::thread::spawn(|| {
            std::thread::sleep(std::time::Duration::from_millis(300));
            IN_MENU.store(false, Ordering::Relaxed);
        });
    });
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

/// 내용 크기(논리 px)에 창을 맞춘다 — 화면 아래쪽 절반에 있으면 아래 끝을, 오른쪽 절반에 있으면 오른쪽 끝을 고정한다
/// (목록이 화면 가장자리에서 자라고 줄어든다). 자란 창은 작업 영역 안으로 옮긴다. 투명한 빈 곳을 만들지 않는 것도 목적이다 — WebView2 창의 투명한 곳은 클릭이 뒤로 넘어가지 않는다
#[tauri::command]
pub async fn notify_window_fit(window: tauri::WebviewWindow, width: f64, height: f64) -> Result<(), String> {
    // 아직 그려지기 전의 0 크기 측정이 창을 보이지 않게 줄이지 않도록
    if width < 16.0 || height < 16.0 {
        return Ok(());
    }
    let s = window.scale_factor().map_err(|e| e.to_string())?;
    let pos = window.outer_position().map_err(|e| e.to_string())?;
    let size = window.inner_size().map_err(|e| e.to_string())?;
    let (nw, nh) = ((width * s).round() as i32, (height * s).round() as i32);
    if nw == size.width as i32 && nh == size.height as i32 {
        return Ok(());
    }
    let (mut x, mut y) = (pos.x, pos.y);
    if let Ok(Some(m)) = window.current_monitor() {
        let r = m.work_area();
        if pos.y + size.height as i32 / 2 > r.position.y + r.size.height as i32 / 2 {
            y = pos.y + size.height as i32 - nh;
        }
        if pos.x + size.width as i32 / 2 > r.position.x + r.size.width as i32 / 2 {
            x = pos.x + size.width as i32 - nw;
        }
        (x, y) = clamp_into(x, y, nw as u32, nh as u32, &m);
    }
    window.set_size(tauri::PhysicalSize::new(nw as u32, nh as u32)).map_err(|e| e.to_string())?;
    window.set_position(tauri::PhysicalPosition::new(x, y)).map_err(|e| e.to_string())?;
    remember(&window);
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

    /// 커서 자리에 "숨기기" 메뉴. 고르면 true. 메뉴는 소유 창이 앞에 있어야 바깥 클릭으로 닫히므로(Win32 TrackPopupMenu 규칙)
    /// 잠시 앞으로 가져오고, 닫힌 뒤 원래 앞 창으로 되돌린다
    pub fn context_menu(w: &tauri::WebviewWindow) -> bool {
        use windows::core::w;
        use windows::Win32::Foundation::{LPARAM, POINT, WPARAM};
        use windows::Win32::UI::WindowsAndMessaging::{
            AppendMenuW, CreatePopupMenu, DestroyMenu, GetCursorPos, PostMessageW, TrackPopupMenu, MF_STRING, TPM_RETURNCMD,
            TPM_RIGHTBUTTON, WM_NULL,
        };
        let Some(h) = hwnd(w) else { return false };
        unsafe {
            let Ok(menu) = CreatePopupMenu() else { return false };
            let _ = AppendMenuW(menu, MF_STRING, 1, w!("숨기기"));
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
            cmd.0 == 1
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
    pub fn context_menu(_: &tauri::WebviewWindow) -> bool {
        true
    }
    pub fn show_no_activate(w: &tauri::WebviewWindow) {
        let _ = w.show();
    }
    pub fn hide(w: &tauri::WebviewWindow) {
        let _ = w.hide();
    }
}
