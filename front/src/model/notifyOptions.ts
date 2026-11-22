/**
 * 알림 옵션 해석 (ticket notify-options) — `sl notify` 와 플러그인 notify 가 같은 체계를 쓴다. 이름 옵션(preset)은 세부 옵션의 기본값
 * 묶음이고 한 번에 하나만 준다. 겹치면 이름 옵션 < color(CLI 의 --color) < 세부 옵션(-o JSON, 플러그인의 opts) 순서로 뒤의 것이 이긴다.
 * 모르는 키·색·값은 오류. 순수 모듈이라 node 테스트가 바로 import 한다 (front/test/notifyOptions.test.ts).
 */
import {
  NOTIFY_COLORS, NOTIFY_EFFECTS, NOTIFY_PRIORITIES, type NotifyColor, type NotifyEffect, type NotifyPriority,
} from '../notify/shared.ts';

export const NOTIFY_PRESETS = ['idle', 'running'] as const;
export type NotifyPreset = (typeof NOTIFY_PRESETS)[number];

/** 해석이 끝난 옵션 — 받는 쪽(model/notifyFeed)이 그대로 쓴다 */
export interface NotifyOpts {
  /** 없으면 색 없음 */
  color?: NotifyColor;
  /** 상자에 올리지 않고 종 뷰에만 */
  silent: boolean;
  priority: NotifyPriority;
  /** 그 카드를 봐도 비활성이 되지 않는다 */
  keep: boolean;
  /** 이 초가 지나면 비활성. null 은 무제한 */
  duration: number | null;
  /** 같은 카드에서 우선순위가 같거나 높은 알림이 오면 비활성 */
  yield: boolean;
  effect: NotifyEffect;
  /** 보낸 카드 안에서만 고유 — 같은 id 는 덮어쓴다. 없으면 매번 새 줄 */
  id?: string;
}

/** 세부 옵션의 꼴 — color 의 null 은 이름 옵션의 색을 지운다 */
export type NotifyOptsInput = Partial<Omit<NotifyOpts, 'color'>> & { color?: NotifyColor | null };

const DEFAULTS: NotifyOpts = { silent: false, priority: 'default', keep: false, duration: null, yield: false, effect: 'none' };

const PRESETS: Record<NotifyPreset, NotifyOptsInput> = {
  idle: { color: 'gray', priority: 'idle', silent: true, keep: true },
  running: { color: 'blue', priority: 'low', silent: true, keep: true, yield: true, effect: 'breathe' },
};

const KEYS = ['color', 'silent', 'priority', 'keep', 'duration', 'yield', 'effect', 'id'] as const;

function oneOf<T extends string>(what: string, v: unknown, list: readonly T[]): T {
  if (typeof v === 'string' && (list as readonly string[]).includes(v)) return v as T;
  throw new Error(`unknown ${what}: ${JSON.stringify(v)} (${list.join(', ')})`);
}
function bool(key: string, v: unknown): boolean {
  if (typeof v !== 'boolean') throw new Error(`${key} must be true or false`);
  return v;
}

/** 세부 옵션 객체 검사 — 모르는 키·틀린 값이면 throw */
export function checkNotifyOpts(o: unknown): NotifyOptsInput {
  if (o === undefined || o === null) return {};
  if (typeof o !== 'object' || Array.isArray(o)) throw new Error('notify options must be an object');
  const out: NotifyOptsInput = {};
  for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
    switch (k as (typeof KEYS)[number]) {
      case 'color': out.color = v === null ? null : oneOf('color', v, NOTIFY_COLORS); break;
      case 'priority': out.priority = oneOf('priority', v, NOTIFY_PRIORITIES); break;
      case 'effect': out.effect = oneOf('effect', v, NOTIFY_EFFECTS); break;
      case 'silent': case 'keep': case 'yield': out[k as 'silent'] = bool(k, v); break;
      case 'duration':
        if (v !== null && !(typeof v === 'number' && Number.isFinite(v) && v > 0)) throw new Error('duration must be seconds (> 0) or null');
        out.duration = v as number | null;
        break;
      case 'id':
        if (typeof v !== 'string' || v === '') throw new Error('id must be a non-empty string');
        out.id = v;
        break;
      default:
        throw new Error(`unknown notify option: ${k} (${KEYS.join(', ')})`);
    }
  }
  return out;
}

/** 이름 옵션 < color < 세부 옵션 */
export function resolveNotifyOpts(preset: string | undefined, color: string | undefined, opts: unknown): NotifyOpts {
  const base = preset === undefined ? {} : PRESETS[oneOf('preset', preset, NOTIFY_PRESETS)];
  const merged: NotifyOptsInput = { ...DEFAULTS, ...base, ...(color === undefined ? {} : { color: oneOf('color', color, NOTIFY_COLORS) }), ...checkNotifyOpts(opts) };
  const { color: c, ...rest } = merged;
  return { ...(rest as Omit<NotifyOpts, 'color'>), ...(c ? { color: c } : {}) };
}

/** 플러그인 notify 의 opts — preset 을 함께 받는다 (`{ preset: 'running', id: 'running' }`) */
export function resolvePluginNotifyOpts(opts: unknown): NotifyOpts {
  if (opts === undefined || opts === null) return resolveNotifyOpts(undefined, undefined, undefined);
  if (typeof opts !== 'object' || Array.isArray(opts)) throw new Error('notify options must be an object');
  const { preset, ...rest } = opts as Record<string, unknown>;
  if (preset !== undefined && typeof preset !== 'string') throw new Error(`unknown preset: ${JSON.stringify(preset)} (${NOTIFY_PRESETS.join(', ')})`);
  return resolveNotifyOpts(preset as string | undefined, undefined, rest);
}

/** `sl notify -o <JSON>` 의 글 */
export function parseNotifyJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`-o is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
}
