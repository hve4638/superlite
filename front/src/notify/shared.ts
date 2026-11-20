/**
 * 본 창↔알림 창 공용 정의 (ticket topmost-notify-window) — 항목 형식과 Tauri 이벤트 이름.
 * 항목은 본 창이 ITEM_EVENT 로 알림 창(label 'notify')에 보내고, "가기" 는 알림 창이 GO_EVENT 로 출처 창 label 에 돌려보낸다.
 */
export type NotifyKind = 'done' | 'input' | 'error' | 'info';

export interface NotifyItem {
  id: string;
  /** 출처 창 label — "가기" 를 이 창에 돌려보낸다 */
  src: string;
  kind: NotifyKind;
  title: string;
  message: string;
  /** "가기"(줄 끝 체크)를 보일지 */
  go: boolean;
}

export const NOTIFY_LABEL = 'notify';
export const ITEM_EVENT = 'notify-window-item';
export const GO_EVENT = 'notify-window-go';
