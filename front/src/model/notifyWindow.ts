/**
 * 알림 상자의 본 창 쪽 (ticket topmost-notify-window) — 상자에 항목을 보내고 지우고 모양을 바꾸는 길. 무엇을 보낼지는 model/notifyFeed 가 정한다.
 * 데스크톱 앱은 항상 위 알림 창(label 'notify')에 Tauri 이벤트로 보내고, 그 창의 "가기" 를 GO_EVENT 로 받아 보낼 때 맡긴 동작을 돌린다.
 * 웹은 따로 창을 띄울 수 없으므로 같은 상자를 본 창 안의 겹침 층(ui/NotifyOverlay)에 그린다 — notifyOverlay 가 그 상태다.
 */
import { reactive } from '@vue/reactivity';
import { tauri } from './tauri';
import type { NotifyBox } from '../notify/box';
import {
  DEFAULT_LOOK, DROP_EVENT, GO_EVENT, ITEM_EVENT, LAYOUT_EVENT, LOOK_EVENT, NOTIFY_LABEL, READY_EVENT,
  type NotifyDrop, type NotifyItem, type NotifyLayoutPatch, type NotifyLook, type NotifyWindowLayout,
} from '../notify/shared';

const actions = new Map<string, () => void>();
let seq = 0;
let look: NotifyLook = DEFAULT_LOOK;

/** 웹의 겹침 층 — shown 은 보이는지. 상자는 층이 그린 뒤 붙는다 (그 전의 항목은 버린다, 앱도 창이 없으면 버린다) */
export const notifyOverlay = reactive({ shown: false });
let overlay: NotifyBox | null = null;
let overlayPatch: ((p: NotifyLayoutPatch) => void) | null = null;

/** 지금 상자의 크기·형태·글자 크기 (ticket notify-box-per-monitor-layouts) — 설정 탭 Notifications 가 보여 주고 setNotifyLayout 으로 고친다.
 *  앱은 상자가 놓인 모니터의 것을 Rust 가 알려 오고(LAYOUT_EVENT), 웹은 겹침 층이 적는다. 상자가 아직 없으면 null */
export const notifyBox = reactive<{ layout: NotifyWindowLayout | null }>({ layout: null });

/** 겹침 층이 상자를 그린 뒤 부른다 — 이후 항목은 그 상자로. patch 는 설정 탭에서 고친 것을 층이 받는 길 */
export function attachNotifyOverlay(box: NotifyBox | null, patch: ((p: NotifyLayoutPatch) => void) | null = null): void {
  overlay = box;
  overlayPatch = patch;
  box?.look(look);
}

/** 상자의 크기·형태·글자 크기를 고친다 — 우클릭 메뉴·가장자리 끌기와 같은 것. 앱은 notify_window_set, 웹은 겹침 층 */
export function setNotifyLayout(p: NotifyLayoutPatch): void {
  if (tauri) void tauri.core.invoke('notify_window_set', { patch: p });
  else overlayPatch?.(p);
}

export type NotifySend = Omit<NotifyItem, 'id' | 'src' | 'go'> & { go?: () => void };

/** 알림 상자에 항목 하나 — 앱은 알림 창이 아직 없으면 아무 일도 없다(띄우는 것은 showNotifyWindow). 숨긴 동안 쌓인 줄은 다시 보일 때 비운다.
 *  go 가 있으면 그 줄을 누르면 가기다 */
export function forwardToNotifyWindow(send: NotifySend): void {
  const { go, ...rest } = send;
  const src = tauri ? tauri.window.getCurrentWindow().label : '';
  const id = `${src}:${++seq}`;
  if (go) {
    actions.set(id, go);
    // 상자에서 지우거나 넘쳐 버린 항목은 알려 오지 않는다 — 상자가 쌓는 줄 수보다 넉넉히 남기고 오래된 것부터 버린다
    if (actions.size > 64) actions.delete(actions.keys().next().value!);
  }
  const item: NotifyItem = { ...rest, id, src, go: go !== undefined };
  if (tauri) void tauri.event.emitTo(NOTIFY_LABEL, ITEM_EVENT, item);
  else overlay?.add(item);
}

/** 상자에서 지운다 — 그 key 의 줄 */
export function dropFromNotifyWindow(d: NotifyDrop): void {
  if (tauri) void tauri.event.emitTo(NOTIFY_LABEL, DROP_EVENT, d);
  else overlay?.drop(d);
}

/** 상자 모양·빛 효과 — 앱의 알림 창이 나중에 뜨면 READY_EVENT 에 다시 보낸다 */
export function setNotifyLook(l: NotifyLook): void {
  look = l;
  if (tauri) void tauri.event.emitTo(NOTIFY_LABEL, LOOK_EVENT, l);
  else overlay?.look(l);
}

/** 알림 상자를 띄운다 — 앱은 알림 창을 없으면 만들고 숨겼으면 다시 보인다(포커스는 옮기지 않는다), 웹은 겹침 층을 보인다.
 *  숨겼던 상자는 빈 채로 다시 보인다 (ticket notify-options — 앱은 notify_window_open 이 CLEAR_EVENT 를 보낸다) */
export function showNotifyWindow(): void {
  if (tauri) {
    void tauri.core.invoke('notify_window_open');
    return;
  }
  if (!notifyOverlay.shown) overlay?.clear();
  notifyOverlay.shown = true;
}

/** 알림 상자를 감춘다 — 앱은 창을 닫지 않고 숨긴다(줄과 자리가 남는다) */
export function hideNotifyWindow(): void {
  if (tauri) void tauri.core.invoke('notify_window_hide');
  else notifyOverlay.shown = false;
}

/** 전체 화면 앱(동영상·발표·게임)이 앞에 있는 동안 숨기기 — Windows 앱만 (웹은 판정할 길이 없다) */
export function setNotifyFullscreenHide(on: boolean): void {
  if (tauri) void tauri.core.invoke('notify_window_fullscreen_hide', { on });
}

/** 가기 — 보낼 때 맡긴 동작을 돌린다 (앱은 GO_EVENT, 웹은 겹침 층이 부른다) */
export function runNotifyGo(id: string): void {
  const run = actions.get(id);
  actions.delete(id);
  run?.();
}

/** 앱에서 "가기" 받기, 알림 창이 뜰 때 모양 보내기, 지금 상자(notifyBox) 따라가기 — 창마다 부팅 때 한 번 */
export function setupNotifyWindow(): void {
  if (!tauri) return;
  const target = { target: tauri.window.getCurrentWindow().label };
  void tauri.event.listen(GO_EVENT, (e) => runNotifyGo(String(e.payload)), target);
  void tauri.event.listen(READY_EVENT, () => void tauri?.event.emitTo(NOTIFY_LABEL, LOOK_EVENT, look));
  void tauri.event.listen(LAYOUT_EVENT, (e) => { notifyBox.layout = e.payload as NotifyWindowLayout; }, target);
  // 이 창이 나중에 떴으면 알림 창은 이미 있다
  void tauri.core.invoke('notify_window_layout').then((l) => { notifyBox.layout = l as NotifyWindowLayout | null; });
}
