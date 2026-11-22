/**
 * 본 창↔알림 창 공용 정의 (ticket topmost-notify-window) — 항목 형식과 Tauri 이벤트 이름.
 * 항목은 본 창이 ITEM_EVENT 로 알림 창(label 'notify')에 보내고, "가기" 는 알림 창이 GO_EVENT 로 출처 창 label 에 돌려보낸다.
 * 지우기는 DROP_EVENT(그 알림이 비활성이 되었다), 모양은 LOOK_EVENT — 알림 창 페이지가 뜨면 READY_EVENT 로 모양을 청한다
 * (ticket topmost-notify-window-usage). 숨긴 창을 다시 보이면 앱이 CLEAR_EVENT 를 보내 상자를 비운다 (ticket notify-options).
 */

/** 점 색 — 뜻 없는 이름이다. 무엇에 어느 색을 쓸지는 보내는 쪽이 정한다 (`sl notify --color`, 사용자 결정 2026-11-21) */
export const NOTIFY_COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'gray'] as const;
export type NotifyColor = (typeof NOTIFY_COLORS)[number];
export const COLOR_HEX: Record<NotifyColor, string> = {
  red: '#f85149', orange: '#f0883e', yellow: '#f2c14e', green: '#3fb950', blue: '#58a6ff', purple: '#bc8cff', gray: '#8b949e',
};
/** 그리는 점 색 — 색 없음(보낸 쪽이 색을 주지 않음)은 회색으로 그릴 뿐 gray 와 다른 값이다 (사용자 결정 2026-11-21) */
export function dotHex(c: NotifyColor | 'none' | undefined): string {
  return COLOR_HEX[c === undefined || c === 'none' ? 'gray' : c];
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
  /** 같은 key 의 줄은 새 줄을 만들지 않고 덮어쓴다 — 보낸 쪽 + 알림 id 라 여러 창이 같은 알림을 보내도 한 줄이다. 지우기도 이것으로 */
  key: string;
  /** 이 시간(ms)이 지나면 저절로 사라진다. 없으면 카드를 보거나 지울 때까지 */
  ttl?: number;
}

/** 지우기 — 그 key 의 줄 */
export type NotifyDrop = { key: string };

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
export const CLEAR_EVENT = 'notify-window-clear';

// ---- 알림 옵션 (ticket notify-options) — 보내는 쪽이 정하는 세부 옵션. 받는 쪽(model/notifyFeed)의 거르기와 동그라미가 쓴다

/** 높은 것부터. idle 은 low 보다 낮다. 그 자체로는 동작이 없다 */
export const NOTIFY_PRIORITIES = ['high', 'default', 'low', 'idle'] as const;
export type NotifyPriority = (typeof NOTIFY_PRIORITIES)[number];
/** 동그라미의 시각 효과 — 다른 후보(docs/design/notify-dot-effects.html)는 폐기했다 */
export const NOTIFY_EFFECTS = ['none', 'breathe'] as const;
export type NotifyEffect = (typeof NOTIFY_EFFECTS)[number];
/** 우선순위의 높이 — 클수록 높다 */
export function priorityRank(p: NotifyPriority): number {
  return NOTIFY_PRIORITIES.length - NOTIFY_PRIORITIES.indexOf(p);
}

/** 카드·탭·세션 탭의 동그라미 — colors 가 둘 이상이면 나눠 그린다(effect 는 none). 'none' 은 색 없음(회색으로 그린다).
 *  label 은 마우스를 올리면 보이는 글 */
export type DotColor = NotifyColor | 'none';
export interface DotSpec {
  colors: DotColor[];
  effect: NotifyEffect;
  label: string;
}
