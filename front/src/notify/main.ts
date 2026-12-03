/**
 * 항상 위 알림 창 페이지 (ticket topmost-notify-window) — 상자(notify/box)를 창 전체로 쓴다. Vue 없이 DOM 만 쓴다.
 * 항목은 ITEM_EVENT 로 받는다. 끌기 = 포인터를 따라 notify_window_drag_*, 우클릭 = Windows 메뉴의 "숨기기"(notify_window_menu),
 * 가기 = 출처 창에 GO_EVENT + 그 창을 앞으로(notify_window_go).
 * 크기 (ticket notify-box-per-monitor-layouts): 창 크기가 곧 상자 크기다 — 폭은 늘 창 폭이고, 높이는 내용에 맞춤(fit)이면 상자가 잰 높이를
 * notify_window_fit 으로 알려 창을 맞추고, 아니면 창 높이를 그대로 쓴다. 가장자리 끌기는 notify_window_resize_* 가 창을 바꾼다.
 * 형태·글자 크기·fit 은 상자가 놓인 모니터의 것을 앱이 LAYOUT_EVENT 로 보낸다(뜰 때는 notify_window_layout 으로 묻는다).
 * 지우기는 DROP_EVENT, 모양은 LOOK_EVENT 로 받는다 — 뜨자마자 READY_EVENT 를 본 창들에 내 모양을 받는다. 숨긴 창을 다시 보이면 앱이
 * CLEAR_EVENT 를 보낸다 (ticket notify-options).
 */
import { tauri } from '../model/tauri';
import { mountNotifyBox } from './box';
import {
  CLEAR_EVENT, DROP_EVENT, GO_EVENT, ITEM_EVENT, LAYOUT_EVENT, LOOK_EVENT, READY_EVENT,
  type NotifyDrop, type NotifyItem, type NotifyLook, type NotifyWindowLayout,
} from './shared';

const invoke = (cmd: string, args?: Record<string, unknown>): Promise<unknown> =>
  tauri ? tauri.core.invoke(cmd, args) : Promise.resolve(null);

// 창이 투명이라 페이지가 깨지면 화면에 아무것도 안 보인다 — 스크립트 오류는 app.log 로
const log = (line: string): void => void invoke('app_log', { line }).catch(() => {});
window.addEventListener('error', (e) => log(`notify error: ${e.message} @ ${e.filename}:${e.lineno}`));
window.addEventListener('unhandledrejection', (e) => log(`notify rejection: ${String(e.reason)}`));

const root = document.getElementById('root')!;
// 끌기는 직접 한다 — OS 끌기(startDragging)는 끄는 동안 웹뷰에 포커스를 줘 창이 앞으로 온다 (실기 2026-11-18).
// 움직일 때마다 Rust 가 실제 커서 자리로 창을 옮긴다 — 브라우저 좌표 × 배율로 계산하면 배율이 다른 모니터로 넘어갈 때 잡은 자리가 어긋난다
const box = mountNotifyBox(root, {
  dragStart: () => void invoke('notify_window_drag_start'),
  dragMove: () => void invoke('notify_window_drag_move'),
  dragEnd: () => void invoke('notify_window_drag_end'),
  menu: () => void invoke('notify_window_menu'),
  go: (it) => {
    void tauri?.event.emitTo(it.src, GO_EVENT, it.id);
    void invoke('notify_window_go', { label: it.src });
  },
  // 크기도 끌기처럼 Rust 가 실제 커서 자리로 창을 바꾼다
  resize: {
    start: (edge) => void invoke('notify_window_resize_start', { edge }),
    move: () => void invoke('notify_window_resize_move'),
    end: () => void invoke('notify_window_resize_end'),
  },
});

// 상자 크기 = 창 크기. 창 크기가 바뀌면(가장자리 끌기·다른 모니터) 다시 맞춘다
let win: Pick<NotifyWindowLayout, 'fit' | 'form' | 'font'> = { fit: true, form: 'line', font: 0 };
function applyLayout(): void {
  // 아직 그려지기 전의 0 크기 창에 맞추지 않는다
  if (innerWidth < 16) return;
  box.layout({ width: innerWidth, height: win.fit ? null : innerHeight, form: win.form, font: win.font });
}
function setLayout(l: NotifyWindowLayout | null): void {
  if (!l) return;
  win = l;
  applyLayout();
}
window.addEventListener('resize', applyLayout);
applyLayout();

// 내용에 맞춤이면 창 높이를 상자에 맞춘다 — 투명한 빈 곳은 클릭이 뒤로 넘어가지 않는다
let fitTimer = 0;
new ResizeObserver(() => {
  clearTimeout(fitTimer);
  fitTimer = window.setTimeout(() => {
    if (win.fit) void invoke('notify_window_fit', { height: Math.ceil(root.getBoundingClientRect().height) });
  }, 16);
}).observe(root);

if (tauri) {
  const target = { target: tauri.window.getCurrentWindow().label };
  void Promise.all([
    tauri.event.listen(ITEM_EVENT, (e) => box.add(e.payload as NotifyItem), target),
    tauri.event.listen(DROP_EVENT, (e) => box.drop(e.payload as NotifyDrop), target),
    tauri.event.listen(LOOK_EVENT, (e) => box.look(e.payload as NotifyLook), target),
    tauri.event.listen(CLEAR_EVENT, () => box.clear(), target),
    tauri.event.listen(LAYOUT_EVENT, (e) => setLayout(e.payload as NotifyWindowLayout), target),
  ]).then(() => {
    void tauri?.event.emit(READY_EVENT);
    void invoke('notify_window_layout').then((l) => setLayout(l as NotifyWindowLayout | null));
  });
}
