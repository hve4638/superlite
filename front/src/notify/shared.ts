/**
 * 본 창↔알림 창 공용 정의 (ticket topmost-notify-window) — 항목 형식과 Tauri 이벤트 이름.
 * 항목은 본 창이 ITEM_EVENT 로 알림 창(label 'notify')에 보내고, "가기" 는 알림 창이 GO_EVENT 로 출처 창 label 에 돌려보낸다.
 * 지우기는 DROP_EVENT(카드를 봤다·에이전트가 다시 돈다), 모양은 LOOK_EVENT — 알림 창 페이지가 뜨면 READY_EVENT 로 모양을 청한다
 * (ticket topmost-notify-window-usage).
 */

/** 점 색 — 뜻 없는 이름이다. 무엇에 어느 색을 쓸지는 보내는 쪽이 정한다 (`sl notify --color`, 사용자 결정 2026-11-21) */
export const NOTIFY_COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'gray'] as const;
export type NotifyColor = (typeof NOTIFY_COLORS)[number];
export const COLOR_HEX: Record<NotifyColor, string> = {
  red: '#f85149', orange: '#f0883e', yellow: '#f2c14e', green: '#3fb950', blue: '#58a6ff', purple: '#bc8cff', gray: '#8b949e',
};
/** 그리는 점 색 — 색 없음(보낸 쪽이 색을 주지 않음)은 회색으로 그릴 뿐 gray 와 다른 값이다 (사용자 결정 2026-11-21) */
export function dotHex(c: NotifyColor | undefined): string {
  return COLOR_HEX[c ?? 'gray'];
}

export interface NotifyItem {
  id: string;
  /** 출처 창 label — "가기" 를 이 창에 돌려보낸다 */
  src: string;
  /** 없으면 색 없음 */
  color?: NotifyColor;
  /** 보낸 카드 이름 (카드가 아니면 세션 이름) */
  title: string;
  message: string;
  /** "가기"(줄 끝 체크)를 보일지 */
  go: boolean;
  /** 보낸 카드의 tmux 세션 id — 그 카드를 보면 DROP_EVENT 로 지워진다 */
  card?: string;
  /** 같은 key 의 줄은 새 줄을 만들지 않고 덮어쓴다 — 같은 카드의 에이전트 상태는 하나만 (여러 창이 같은 카드를 보내도) */
  key?: string;
  /** 이 시간(ms)이 지나면 저절로 사라진다. 없으면 카드를 보거나 지울 때까지 */
  ttl?: number;
}

/** 지우기 — card 면 그 카드의 줄 전부, key 면 그 key 의 줄 */
export type NotifyDrop = { card: string } | { key: string };

/** 상자 모양 (종 뷰의 디자인 설정) */
export interface NotifyLook {
  /** 배경 불투명도 % */
  opacity: number;
  width: number;
  density: 'compact' | 'normal' | 'roomy';
}

export const NOTIFY_LABEL = 'notify';
export const ITEM_EVENT = 'notify-window-item';
export const GO_EVENT = 'notify-window-go';
export const DROP_EVENT = 'notify-window-drop';
export const LOOK_EVENT = 'notify-window-look';
export const READY_EVENT = 'notify-window-ready';
