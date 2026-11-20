/**
 * 알림 상자의 본 창 쪽 (ticket topmost-notify-window). 다른 모듈은 forwardToNotifyWindow 하나로 항목을 보낸다.
 * 데스크톱 앱은 항상 위 알림 창(label 'notify')에 Tauri 이벤트로 보내고, 그 창의 "가기" 를 GO_EVENT 로 받아 보낼 때 맡긴 동작을 돌린다.
 * 웹은 따로 창을 띄울 수 없으므로 같은 상자를 본 창 안의 겹침 층(ui/NotifyOverlay)에 그린다 — notifyOverlay 가 그 상태다.
 * 무엇을 보낼지는 이 모듈이 정하지 않는다 (ticket topmost-notify-window-usage).
 */
import { reactive } from '@vue/reactivity';
import { tauri } from './tauri';
import { GO_EVENT, ITEM_EVENT, NOTIFY_LABEL, type NotifyItem, type NotifyKind } from '../notify/shared';

const actions = new Map<string, () => void>();
let seq = 0;

/** 웹의 겹침 층 — shown 은 보이는지, add 는 층이 상자를 그린 뒤 채운다 (그 전의 항목은 버린다, 앱도 창이 없으면 버린다) */
export const notifyOverlay = reactive({ shown: false });
let overlayAdd: ((it: NotifyItem) => void) | null = null;

/** 겹침 층이 상자를 그린 뒤 부른다 — 이후 항목은 그 상자로 */
export function attachNotifyOverlay(add: ((it: NotifyItem) => void) | null): void {
  overlayAdd = add;
}

/** 알림 상자에 항목 하나 — 앱은 알림 창이 아직 없으면 아무 일도 없다(띄우는 것은 showNotifyWindow). 웹은 숨긴 동안에도 쌓는다.
 *  go 가 있으면 줄 끝에 "가기" 체크가 붙는다 */
export function forwardToNotifyWindow(kind: NotifyKind, title: string, message: string, go?: () => void): void {
  const src = tauri ? tauri.window.getCurrentWindow().label : '';
  const id = `${src}:${++seq}`;
  if (go) {
    actions.set(id, go);
    // 상자에서 지우거나 넘쳐 버린 항목은 알려 오지 않는다 — 상자가 쌓는 줄 수보다 넉넉히 남기고 오래된 것부터 버린다
    if (actions.size > 64) actions.delete(actions.keys().next().value!);
  }
  const item: NotifyItem = { id, src, kind, title, message, go: go !== undefined };
  if (tauri) void tauri.event.emitTo(NOTIFY_LABEL, ITEM_EVENT, item);
  else overlayAdd?.(item);
}

/** 알림 상자를 띄운다 — 앱은 알림 창을 없으면 만들고 숨겼으면 다시 보인다(포커스는 옮기지 않는다), 웹은 겹침 층을 보인다 */
export function showNotifyWindow(): void {
  if (tauri) void tauri.core.invoke('notify_window_open');
  else notifyOverlay.shown = true;
}

/** 가기 — 보낼 때 맡긴 동작을 돌린다 (앱은 GO_EVENT, 웹은 겹침 층이 부른다) */
export function runNotifyGo(id: string): void {
  const run = actions.get(id);
  actions.delete(id);
  run?.();
}

/** 앱에서 "가기" 받기 — 창마다 부팅 때 한 번 */
export function setupNotifyWindow(): void {
  if (!tauri) return;
  void tauri.event.listen(GO_EVENT, (e) => runNotifyGo(String(e.payload)), { target: tauri.window.getCurrentWindow().label });
}
