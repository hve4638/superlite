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
  /** 줄을 누르면 "가기" 인지 */
  go: boolean;
  /** 같은 key 의 줄은 새 줄을 만들지 않고 덮어쓴다 — 보낸 쪽 + 알림 id 라 여러 창이 같은 알림을 보내도 한 줄이다. 지우기도 이것으로 */
  key: string;
  /** 이 시간(ms)이 지나면 저절로 사라진다. 없으면 카드를 보거나 지울 때까지 */
  ttl?: number;
  /** 온 시각(ms) — 두 줄 형태가 지난 시간을 그린다 */
  at: number;
}

/** 지우기 — 그 key 의 줄 */
export type NotifyDrop = { key: string };

/** 상자 빛 효과 (ticket notify-box-options-design, 사용자 결정 2026-11-23) — glow 안쪽 빛(E6-35)·breathe 숨쉬기·sheen 훑기. 여러 개를 함께 낸다 */
export const BOX_EFFECTS = ['glow', 'breathe', 'sheen'] as const;
export type BoxEffect = (typeof BOX_EFFECTS)[number];
/** 줄 효과 — 알림 한 줄 단위. tint 줄 물들이기·ripple 점 물결 */
export const ROW_EFFECTS = ['tint', 'ripple'] as const;
export type RowEffect = (typeof ROW_EFFECTS)[number];

export type EffectId = BoxEffect | RowEffect;
/** 효과의 세부 옵션 하나 — 설정 탭의 슬라이더. CSS 는 층·줄의 --fx-<key> 로 받는다 */
export interface EffectParam {
  key: string;
  label: string;
  min: number;
  max: number;
  step: number;
  def: number;
  unit: '%' | 'px' | 's' | '';
}
/** 효과별 세부 옵션 (사용자 결정 2026-11-23, ws docs/design/notify-effect-options.html 의 A). 기본값은 확정한 모양 그대로 */
export const EFFECT_PARAMS: Record<EffectId, EffectParam[]> = {
  glow: [
    { key: 'strength', label: 'Strength', min: 10, max: 60, step: 5, def: 35, unit: '%' },
    { key: 'spread', label: 'Spread', min: 4, max: 24, step: 2, def: 12, unit: 'px' },
    { key: 'duration', label: 'Duration', min: 0.6, max: 4, step: 0.2, def: 1.8, unit: 's' },
  ],
  breathe: [
    { key: 'strength', label: 'Strength', min: 10, max: 50, step: 5, def: 25, unit: '%' },
    { key: 'duration', label: 'Duration', min: 1, max: 5, step: 0.2, def: 2.6, unit: 's' },
  ],
  sheen: [
    { key: 'opacity', label: 'Opacity', min: 10, max: 70, step: 5, def: 30, unit: '%' },
    { key: 'width', label: 'Width', min: 10, max: 40, step: 5, def: 20, unit: '%' },
    { key: 'duration', label: 'Duration', min: 0.6, max: 3, step: 0.2, def: 1.2, unit: 's' },
  ],
  tint: [
    { key: 'strength', label: 'Strength', min: 10, max: 50, step: 2, def: 26, unit: '%' },
    { key: 'duration', label: 'Duration', min: 0.6, max: 4, step: 0.2, def: 1.6, unit: 's' },
  ],
  ripple: [
    { key: 'rings', label: 'Rings', min: 1, max: 4, step: 1, def: 2, unit: '' },
    { key: 'size', label: 'Size', min: 4, max: 14, step: 1, def: 7, unit: 'px' },
  ],
};
/** 효과 → 옵션 키 → 값 */
export type EffectOptions = Record<EffectId, Record<string, number>>;
export function defaultEffectOptions(): EffectOptions {
  return Object.fromEntries(Object.entries(EFFECT_PARAMS).map(([id, ps]) => [id, Object.fromEntries(ps.map((p) => [p.key, p.def]))])) as EffectOptions;
}
/** 효과 한 번의 길이(ms) — 끝나면 층·클래스를 뗀다. 점 물결은 고리 하나가 0.8초 */
export function effectMs(id: EffectId, o: EffectOptions): number {
  return id === 'ripple' ? o.ripple.rings * 800 : o[id].duration * 1000;
}

/** 상자 모양과 빛 효과 (설정 탭 Notifications 분류) — 모니터와 무관하게 한 벌이다. 크기·형태·글자 크기는 NotifyLayout */
export interface NotifyLook {
  /** 배경 불투명도 % */
  opacity: number;
  density: 'compact' | 'normal' | 'roomy';
  /** 새 줄이 올 때 상자 효과 */
  effects: BoxEffect[];
  /** 상자에 줄이 남아 있는 동안 repeatSeconds 마다 낼 상자 효과 — 비면 반복하지 않는다 */
  repeatEffects: BoxEffect[];
  repeatSeconds: number;
  /** 새 줄에, 반복 때는 남은 줄마다 낼 줄 효과 */
  rowEffects: RowEffect[];
  effectOptions: EffectOptions;
}
export const DEFAULT_LOOK: NotifyLook = {
  opacity: 80, density: 'normal', effects: ['glow'], repeatEffects: [], repeatSeconds: 30, rowEffects: [],
  effectOptions: defaultEffectOptions(),
};

/** 상자 형태 (ticket notify-box-per-monitor-layouts, 사용자 결정 2026-11-30) — line 한 줄(메시지 · 카드 이름), twoLine 두 줄(메시지 / 카드 이름 · 지난 시간) */
export const NOTIFY_FORMS = ['line', 'twoLine'] as const;
export type NotifyForm = (typeof NOTIFY_FORMS)[number];
/** 상자의 크기·형태·글자 크기 — 상자를 끌어 늘리고 우클릭 메뉴로 고른다. 앱은 모니터마다 한 벌을 state.json 에 두고(app notify_win),
 *  웹은 겹침 층이 든다. 크기는 CSS px. height null 은 내용에 맞춤(알림 수만큼), 값이 있으면 비어도 그 크기다. font 0 은 폭을 따라(autoFont) */
export interface NotifyLayout {
  width: number;
  height: number | null;
  form: NotifyForm;
  font: number;
}
export const DEFAULT_LAYOUT: NotifyLayout = { width: 280, height: null, form: 'line', font: 0 };
/** 직접 고르는 글자 크기(px) — 우클릭 메뉴의 목록. app notify_win 의 FONTS 와 같다 */
export const NOTIFY_FONTS = [12, 14, 16, 18, 20, 24, 28, 32, 40, 48] as const;
/** 끌어서 줄일 수 있는 가장 작은 크기(CSS px) — app notify_win 의 MIN_WIDTH·MIN_HEIGHT 와 같다 */
export const NOTIFY_MIN_WIDTH = 200;
export const NOTIFY_MIN_HEIGHT = 32;
/** 폭을 따르는 글자 크기 — 폭 280 에서 12px(확정 모양 A2), 넓히면 비례해 커진다. 줄·점·여백은 글자 크기를 따른다(notify.css 의 em) */
export function autoFont(width: number): number {
  return Math.max(12, Math.min(56, (width * 12) / 280));
}

export const NOTIFY_LABEL = 'notify';
export const ITEM_EVENT = 'notify-window-item';
export const GO_EVENT = 'notify-window-go';
export const DROP_EVENT = 'notify-window-drop';
export const LOOK_EVENT = 'notify-window-look';
export const READY_EVENT = 'notify-window-ready';
export const CLEAR_EVENT = 'notify-window-clear';
/** 앱(Rust)이 모든 창에 — 지금 상자(NotifyWindowLayout). 알림 창 페이지는 형태를 따르고, 본 창은 설정 탭 Notifications 에 보여 준다 */
export const LAYOUT_EVENT = 'notify-window-layout';
/** LAYOUT_EVENT·notify_window_layout 의 내용 — 앱에서는 상자가 놓인 모니터의 것이다. fit 이면 높이를 내용에 맞춘다. 알림 창 페이지는
 *  fit·form·font 만 쓴다(크기는 창 크기가 곧 상자 크기다). width·height 는 지금 크기(CSS px), monitor 는 그 모니터의 키(웹은 빈 문자열),
 *  separate 는 지금 모니터 조합을 따로 기억하는지 */
export interface NotifyWindowLayout {
  fit: boolean;
  form: NotifyForm;
  font: number;
  width: number;
  height: number;
  monitor: string;
  separate: boolean;
}
/** 설정 탭에서 고치는 것 — 있는 항목만 바꾼다. 높이를 주면 그 크기로 정해진다(fit 이 꺼진다). app notify_win 의 LayoutPatch */
export type NotifyLayoutPatch = Partial<Pick<NotifyWindowLayout, 'fit' | 'form' | 'font' | 'width' | 'height' | 'separate'>>;
/** 앱 알림 창의 우클릭 "숨기기" — 앱(Rust)이 본 창마다 보내고, 본 창은 "Show the notification box" 설정을 끈다 (ticket notify-box-taskbar-hide-sync) */
export const HIDDEN_EVENT = 'notify-window-hidden';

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
