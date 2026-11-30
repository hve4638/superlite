//! URL 탭의 자식 웹뷰 미리보기 (ticket browser-tab-full) — 실험 설정을 켠 데스크톱 앱의 URL 탭이 iframe 대신 앱 창에 붙인
//! 별도 웹뷰(label `preview-<n>`)로 페이지를 띄운다. 최상위 문서라 SameSite 쿠키·프레임 차단·실제 주소·DevTools 가
//! 일반 브라우저처럼 동작한다. 수명·위치·숨김은 front URL 탭(ui/editor/UrlView + nativePreview)이 정한다.
//!
//! 앱 → 미리보기: 아래 `preview_*` 앱 커맨드. 앱 웹뷰만 부른다 (원격 출처는 앱 커맨드를 부를 수 없다).
//! 미리보기 → 앱: 인라인 플러그인 `sl-preview` 의 `key`·`signal` (build.rs). capabilities/preview.json 이 `preview-*` 웹뷰의
//! http(s) 페이지에만 연다. 페이지가 앱에 줄 수 있는 것은 키 이벤트와 "주소가 바뀌었다·눌렸다" 알림뿐이다 — 알림에는
//! 내용을 싣지 않고 Rust 가 웹뷰의 현재 주소를 직접 읽는다.
//! 창 쪽 이벤트는 `preview` 하나다 ({label, kind, ...}) — front 의 각 URL 탭이 자기 label 만 골라 듣는다.
//!
//! WHY: 주입 스크립트에는 비밀이 없다 — Windows(WebView2)는 초기화 스크립트를 하위 프레임에도 넣는다. 판정은 Tauri ACL 의
//!      요청 출처 검사에 맡긴다 (docs/report/browser-proposal-review.md §5).

use serde::Serialize;
use tauri::{Emitter, Manager};

/// 미리보기 웹뷰 label 접두사 — capabilities/preview.json 의 `webviews` 와 같아야 한다
const PREFIX: &str = "preview-";

/// 창으로 보내는 이벤트 이름
const EVENT: &str = "preview";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
enum Event {
    /// 현재 주소 (이동·SPA history 변화). 표시용 변환(포워드 주소 → 원래 주소)은 front 몫
    Url { label: String, url: String },
    /// 문서 로드 시작·끝 — 도구 막대의 새로고침 ↔ 멈춤
    Load { label: String, loading: bool, url: String },
    Title { label: String, title: String },
    /// target=_blank·window.open — 같은 그룹의 새 URL 탭으로 연다 (사용자 결정 2026-11-21)
    NewTab { label: String, url: String },
    /// 페이지가 넘긴 앱 단축키
    Key { label: String, key: KeyMsg },
    /// 페이지가 눌렸다 — 그 URL 탭의 그룹을 활성으로
    Focus { label: String },
}

#[derive(Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyMsg {
    key: String,
    code: String,
    ctrl_key: bool,
    shift_key: bool,
    alt_key: bool,
    meta_key: bool,
}

fn emit(app: &tauri::AppHandle, window: &str, e: Event) {
    let _ = app.emit_to(window, EVENT, e);
}

/// 미리보기가 갈 수 있는 주소 — http(s) 만, 앱 자신의 출처(`*.localhost` 사용자 지정 프로토콜, Windows 는 http://tauri.localhost)는
/// 거부한다. 가면 local 출처가 되어 기본 capability(windows "*")의 앱 커맨드 전부(boot_info 의 relay 토큰 포함)에 닿는다.
/// `localhost` 자체는 개발 서버라 허용한다. about:blank 는 새 문서의 첫 단계라 둔다
fn allowed(u: &tauri::Url) -> bool {
    match u.scheme() {
        "http" | "https" => !u.host_str().is_some_and(|h| h.ends_with(".localhost")),
        "about" => u.as_str() == "about:blank",
        _ => false,
    }
}

fn parse(url: &str) -> Result<tauri::Url, String> {
    let u: tauri::Url = url.parse().map_err(|e| format!("bad url: {e}"))?;
    if !allowed(&u) {
        return Err(format!("refused: {u}"));
    }
    Ok(u)
}

/// 키 전달·주소 알림 스크립트. 판정 규칙(chord 문자열)은 front model/commands 의 chordOf 와 같다.
/// - 우선 키(priority)는 페이지보다 먼저 가로채 앱으로 넘긴다.
/// - 나머지 앱 키(chords)는 페이지가 처리하지 않았을 때만(defaultPrevented 아님) 넘긴다 (사용자 결정 2026-11-21). 판정은 이벤트가
///   window 의 bubble 단계 끝까지 간 뒤에 한다 — capture 단계에서 window 에 bubble 리스너를 붙이면 그 단계의 리스너 목록이 그때
///   복제되므로 페이지가 먼저 붙인 리스너들 뒤에 돈다. 페이지가 전파를 멈췄으면 처리한 것으로 보고 넘기지 않는다
///   (남은 리스너는 다음 keydown 에서 자기 이벤트가 아님을 보고 지운다).
/// - 주소 알림은 최상위 문서만: SPA 의 pushState·replaceState·popstate·hashchange 는 on_navigation 에 걸리지 않는다.
fn init_script(priority: &[String], chords: &[String], code_keys: &serde_json::Value) -> String {
    let set = |v: &[String]| {
        let m: serde_json::Map<String, serde_json::Value> = v.iter().map(|c| (c.clone(), serde_json::Value::from(1))).collect();
        serde_json::Value::Object(m).to_string()
    };
    format!(
        r#"(function(){{if(window.__slPreview)return;window.__slPreview=1;var P={p},C={c},K={k};
function send(cmd,a){{var I=window.__TAURI_INTERNALS__;if(I)I.invoke('plugin:sl-preview|'+cmd,a).catch(function(){{}})}}
function chord(e){{var p=[];if(e.ctrlKey)p.push('ctrl');if(e.shiftKey)p.push('shift');if(e.altKey)p.push('alt');if(e.metaKey)p.push('meta');var n=K[e.code]||String(e.key).toLowerCase();if(['control','shift','alt','meta'].indexOf(n)<0)p.push(n);return p.join('+')}}
function fwd(e){{send('key',{{key:{{key:e.key,code:e.code,ctrlKey:e.ctrlKey,shiftKey:e.shiftKey,altKey:e.altKey,metaKey:e.metaKey}}}})}}
addEventListener('keydown',function(e){{if(!e.isTrusted)return;var c=chord(e);if(P[c]){{e.preventDefault();e.stopImmediatePropagation();fwd(e);return}}
if(!C[c])return;addEventListener('keydown',function late(x){{removeEventListener('keydown',late);if(x!==e||e.defaultPrevented)return;e.preventDefault();fwd(e)}})}},true);
if(window.top!==window)return;
var u=function(){{send('signal',{{kind:'url'}})}};['pushState','replaceState'].forEach(function(m){{var o=history[m];history[m]=function(){{var r=o.apply(this,arguments);u();return r}}}});
addEventListener('popstate',u);addEventListener('hashchange',u);
addEventListener('pointerdown',function(){{send('signal',{{kind:'focus'}})}},true)}})()"#,
        p = set(priority),
        c = set(chords),
        k = code_keys
    )
}

/// 창 줌 배율 — front 의 좌표는 CSS px 라 논리 좌표로 바꾸려면 곱한다
fn zoom(app: &tauri::AppHandle, window: &str) -> f64 {
    let state = app.state::<crate::AppState>();
    crate::zoom_factor(crate::zoom_of(&state, window))
}

fn webview(app: &tauri::AppHandle, label: &str) -> Result<tauri::Webview, String> {
    if !label.starts_with(PREFIX) {
        return Err(format!("not a preview: {label}"));
    }
    app.get_webview(label).ok_or_else(|| format!("no such preview: {label}"))
}

/// 미리보기 생성. 좌표는 앱 화면의 CSS px. label 은 front 가 마운트마다 새로 만든다 (탭이 다른 창으로 옮겨 가면 옛 창의 것이 닫히기
/// 전에 새 창이 만들 수 있다). WHY: async — 창 생성과 같은 이유 (동기 커맨드 안의 웹뷰 생성은 Windows 에서 이벤트 루프와 교착한다)
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn preview_open(
    app: tauri::AppHandle,
    window: tauri::Window,
    label: String,
    url: String,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    priority: Vec<String>,
    chords: Vec<String>,
    code_keys: serde_json::Value,
) -> Result<(), String> {
    let url = parse(&url)?;
    if !label.starts_with(PREFIX) || app.get_webview(&label).is_some() {
        return Err(format!("bad preview label: {label}"));
    }
    // 모든 미리보기가 앱 웹뷰와 다른 프로필 하나를 함께 쓴다 — 로그인이 탭·재시작을 넘어 남는다
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?.join("preview-profile");
    let win = window.label().to_string();
    let (a1, w1, l1) = (app.clone(), win.clone(), label.clone());
    let (a2, w2, l2) = (app.clone(), win.clone(), label.clone());
    let (a3, w3, l3) = (app.clone(), win.clone(), label.clone());
    let (a4, w4, l4) = (app.clone(), win.clone(), label.clone());
    let b = tauri::webview::WebviewBuilder::new(&label, tauri::WebviewUrl::External(url))
        .data_directory(dir)
        .devtools(true)
        // WHY: Tauri 드롭 처리를 끄면 OS 파일 드롭이 페이지에 그대로 간다 (일반 브라우저 동작, 사용자 결정 2026-11-21)
        .disable_drag_drop_handler()
        .additional_browser_args(&crate::browser_args())
        // 바깥 페이지의 기본 스크롤바를 본 창 URL 탭과 같게 (main.rs build_window 참고)
        .scroll_bar_style(tauri::webview::ScrollBarStyle::FluentOverlay)
        .initialization_script(init_script(&priority, &chords, &code_keys))
        .on_navigation(move |u| {
            let ok = allowed(u);
            if ok {
                emit(&a1, &w1, Event::Url { label: l1.clone(), url: u.to_string() });
            }
            ok
        })
        .on_page_load(move |_, p| {
            let loading = matches!(p.event(), tauri::webview::PageLoadEvent::Started);
            emit(&a2, &w2, Event::Load { label: l2.clone(), loading, url: p.url().to_string() });
        })
        .on_document_title_changed(move |_, title| emit(&a3, &w3, Event::Title { label: l3.clone(), title }))
        .on_new_window(move |u, _| {
            if allowed(&u) {
                emit(&a4, &w4, Event::NewTab { label: l4.clone(), url: u.to_string() });
            }
            tauri::webview::NewWindowResponse::Deny
        });
    let z = zoom(&app, &win);
    window
        .add_child(b, tauri::LogicalPosition::new(x * z, y * z), tauri::LogicalSize::new(w * z, h * z))
        .map_err(|e| format!("add_child: {e}"))?;
    Ok(())
}

/// 위치·크기·보임. 숨김은 hide — 페이지는 그대로 살아 있다
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn preview_bounds(
    app: tauri::AppHandle,
    window: tauri::Window,
    label: String,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    visible: bool,
) -> Result<(), String> {
    let wv = webview(&app, &label)?;
    if !visible {
        return wv.hide().map_err(|e| e.to_string());
    }
    let z = zoom(&app, window.label());
    wv.set_position(tauri::LogicalPosition::new(x * z, y * z)).map_err(|e| e.to_string())?;
    wv.set_size(tauri::LogicalSize::new(w * z, h * z)).map_err(|e| e.to_string())?;
    wv.show().map_err(|e| e.to_string())
}

/// 도구 막대 동작. back·forward 는 Tauri 에 API 가 없어 history 스크립트로. hardReload 는 미리보기 프로필의 디스크 캐시를 비운 뒤
/// 다시 읽는다 (Windows 만 비우기가 동작한다 — 다른 OS 는 그냥 다시 읽기)
#[tauri::command]
pub async fn preview_nav(app: tauri::AppHandle, label: String, action: String, url: Option<String>) -> Result<(), String> {
    let wv = webview(&app, &label)?;
    match action.as_str() {
        "back" => wv.eval("history.back()").map_err(|e| e.to_string()),
        "forward" => wv.eval("history.forward()").map_err(|e| e.to_string()),
        "reload" => wv.reload().map_err(|e| e.to_string()),
        "hardReload" => {
            #[cfg(windows)]
            crate::win_cache::clear(wv.clone())?;
            wv.reload().map_err(|e| e.to_string())
        }
        "stop" => stop(&wv),
        "go" => wv.navigate(parse(&url.unwrap_or_default())?).map_err(|e| e.to_string()),
        "devtools" => {
            wv.open_devtools();
            Ok(())
        }
        "focus" => wv.set_focus().map_err(|e| e.to_string()),
        _ => Err(format!("unknown action {action}")),
    }
}

/// 읽기 멈춤 — WebView2 는 Stop(). 다른 OS 는 문서 안 window.stop() (이동 중에는 옛 문서에서 돌아 효과가 없을 수 있다)
fn stop(wv: &tauri::Webview) -> Result<(), String> {
    #[cfg(windows)]
    return wv
        .with_webview(|p| {
            if let Ok(core) = unsafe { p.controller().CoreWebView2() } {
                let _ = unsafe { core.Stop() };
            }
        })
        .map_err(|e| e.to_string());
    #[cfg(not(windows))]
    wv.eval("window.stop()").map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn preview_close(app: tauri::AppHandle, label: String) -> Result<(), String> {
    match webview(&app, &label) {
        Ok(wv) => wv.close().map_err(|e| e.to_string()),
        Err(_) => Ok(()),
    }
}

/// 웹뷰에 구멍을 낸다 — holes 는 웹뷰 왼쪽 위 기준 CSS px 사각형 [x, y, w, h]. 구멍 자리는 그리지도 입력을 받지도 않아 그 밑의
/// 앱 화면(토스트 등)이 보이고 눌린다. 빈 목록이면 구멍을 없앤다. 웹뷰 전체를 덮는 구멍은 hide 대신 쓰는 가림이다.
/// WHY: hide(SetIsVisible false)는 다시 보일 때 검은 화면이 한 번 비치고, 토스트처럼 오래 떠 있는 작은 요소 때문에 페이지 전체를
/// 그림으로 바꾸면 그동안 페이지를 못 쓴다 (2026-11-22 사용자 보고). Windows 만 — 다른 OS 는 무동작
#[tauri::command]
pub async fn preview_clip(app: tauri::AppHandle, window: tauri::Window, label: String, holes: Vec<[f64; 4]>) -> Result<(), String> {
    let wv = webview(&app, &label)?;
    #[cfg(windows)]
    {
        let k = zoom(&app, window.label()) * window.scale_factor().map_err(|e| e.to_string())?;
        let px: Vec<[i32; 4]> = holes
            .iter()
            .map(|h| {
                let (l, t) = ((h[0] * k).floor() as i32, (h[1] * k).floor() as i32);
                [l, t, ((h[0] + h[2]) * k).ceil() as i32, ((h[1] + h[3]) * k).ceil() as i32]
            })
            .collect();
        return win::clip(&wv, px);
    }
    #[cfg(not(windows))]
    {
        let _ = (wv, window, holes);
        Ok(())
    }
}

/// 지금 화면을 JPEG 로 — 오버레이가 미리보기와 겹치는 동안 그 자리에 둘 그림 (사용자 결정 2026-11-21). Windows 만, 다른 OS 는 오류
/// (front 는 빈 바탕으로 둔다). WHY: 커맨드가 async 라 이 스레드에서 완료를 기다려도 창 스레드와 교착하지 않는다 (win_cache 와 같은 구조)
#[tauri::command]
pub async fn preview_capture(app: tauri::AppHandle, label: String) -> Result<tauri::ipc::Response, String> {
    let wv = webview(&app, &label)?;
    #[cfg(windows)]
    return win::capture(&wv).map(tauri::ipc::Response::new);
    #[cfg(not(windows))]
    {
        let _ = wv;
        Err("capture is Windows only".into())
    }
}

#[cfg(windows)]
mod win {
    use std::sync::mpsc;
    use std::time::Duration;
    use webview2_com::CapturePreviewCompletedHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG;
    use windows::Win32::System::Com::{IStream, STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET};
    use windows::Win32::UI::Shell::SHCreateMemStream;

    /// 응답이 없으면 2초에 포기한다 — 오버레이가 늦게 뜨는 시간의 상한
    pub fn capture(wv: &tauri::Webview) -> Result<Vec<u8>, String> {
        let (tx, rx) = mpsc::channel::<Result<Vec<u8>, String>>();
        let fail = tx.clone();
        wv.with_webview(move |p| {
            let started = (|| -> Result<(), String> {
                let core = unsafe { p.controller().CoreWebView2() }.map_err(|e| e.to_string())?;
                let stream: IStream = unsafe { SHCreateMemStream(None) }.ok_or("SHCreateMemStream")?;
                let s2 = stream.clone();
                let done = CapturePreviewCompletedHandler::create(Box::new(move |r: windows_core::Result<()>| {
                    let _ = tx.send(r.map_err(|e| e.to_string()).and_then(|_| read_all(&s2)));
                    Ok(())
                }));
                unsafe { core.CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG, &stream, &done) }
                    .map_err(|e| e.to_string())
            })();
            if let Err(e) = started {
                let _ = fail.send(Err(e));
            }
        })
        .map_err(|e| e.to_string())?;
        rx.recv_timeout(Duration::from_secs(2)).unwrap_or_else(|_| Err("capture timed out".into()))
    }

    /// 컨트롤러가 붙은 창(wry 의 WRY_WEBVIEW 자식 창)에 창 영역을 건다. 자식 창 영역은 그 안의 WebView2 창까지 자른다.
    /// 영역은 큰 사각형에서 구멍을 뺀 것이다 — 웹뷰 크기에 맞추면 커질 때 새로 생긴 자리가 잘린다
    pub fn clip(wv: &tauri::Webview, holes: Vec<[i32; 4]>) -> Result<(), String> {
        use windows::Win32::Graphics::Gdi::{CombineRgn, CreateRectRgn, DeleteObject, SetWindowRgn, HGDIOBJ, RGN_DIFF};
        wv.with_webview(move |p| unsafe {
            let mut hwnd = windows::Win32::Foundation::HWND::default();
            if p.controller().ParentWindow(&mut hwnd).is_err() {
                return;
            }
            if holes.is_empty() {
                SetWindowRgn(hwnd, None, true);
                return;
            }
            let rgn = CreateRectRgn(-32000, -32000, 32000, 32000);
            for [l, t, r, b] in holes {
                let h = CreateRectRgn(l, t, r, b);
                CombineRgn(Some(rgn), Some(rgn), Some(h), RGN_DIFF);
                let _ = DeleteObject(HGDIOBJ(h.0));
            }
            // 성공하면 영역은 시스템 것이 된다 (지우지 않는다)
            if SetWindowRgn(hwnd, Some(rgn), true) == 0 {
                let _ = DeleteObject(HGDIOBJ(rgn.0));
            }
        })
        .map_err(|e| e.to_string())
    }

    fn read_all(s: &IStream) -> Result<Vec<u8>, String> {
        unsafe {
            let mut st = STATSTG::default();
            s.Stat(&mut st, STATFLAG_NONAME).map_err(|e| e.to_string())?;
            s.Seek(0, STREAM_SEEK_SET, None).map_err(|e| e.to_string())?;
            let mut buf = vec![0u8; st.cbSize as usize];
            let mut read = 0u32;
            s.Read(buf.as_mut_ptr().cast(), buf.len() as u32, Some(&mut read)).ok().map_err(|e| e.to_string())?;
            buf.truncate(read as usize);
            Ok(buf)
        }
    }
}

// ---- 미리보기 → 앱 (인라인 플러그인 sl-preview, ACL 대상)

/// 호출 웹뷰가 미리보기인가 (capability 와 이중) — 부모 창 label
fn caller(webview: &tauri::Webview) -> Result<String, String> {
    if !webview.label().starts_with(PREFIX) {
        return Err("not a preview webview".into());
    }
    Ok(webview.window().label().to_string())
}

/// 앱 단축키 — 앱 웹뷰에 포커스를 돌려준 뒤 창에 알린다 (팔레트 입력칸 등이 다음 키를 받게)
#[tauri::command]
async fn key(app: tauri::AppHandle, webview: tauri::Webview, key: KeyMsg) -> Result<(), String> {
    let win = caller(&webview)?;
    if let Some(main) = app.get_webview(&win) {
        let _ = main.set_focus();
    }
    emit(&app, &win, Event::Key { label: webview.label().into(), key });
    Ok(())
}

/// 페이지 알림 — url: SPA 주소 변화 (내용은 받지 않고 웹뷰의 현재 주소를 읽는다), focus: 페이지가 눌렸다
#[tauri::command]
async fn signal(app: tauri::AppHandle, webview: tauri::Webview, kind: String) -> Result<(), String> {
    let win = caller(&webview)?;
    let label = webview.label().to_string();
    match kind.as_str() {
        "url" => emit(&app, &win, Event::Url { label, url: webview.url().map_err(|e| e.to_string())?.to_string() }),
        "focus" => emit(&app, &win, Event::Focus { label }),
        _ => return Err(format!("unknown signal {kind}")),
    }
    Ok(())
}

pub fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("sl-preview").invoke_handler(tauri::generate_handler![key, signal]).build()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allowed_rejects_app_origin_and_other_schemes() {
        let ok = |s: &str| allowed(&s.parse().unwrap());
        assert!(ok("http://localhost:5173/"));
        assert!(ok("http://127.0.0.1:8795/?ws=1"));
        assert!(ok("https://github.com/"));
        assert!(ok("about:blank"));
        assert!(!ok("http://tauri.localhost/"));
        assert!(!ok("https://foo.localhost/"));
        assert!(!ok("tauri://localhost/"));
        assert!(!ok("file:///etc/passwd"));
        assert!(!ok("javascript:alert(1)"));
        assert!(!ok("about:srcdoc"));
    }
}
