// 카드에 붙는 떠 있는 창 (ticket plugin-card-hover-popup, 사용자 확정 2026-11-09) — api.floats 와 그 기록. 열린 창은 그 card 의 상태
// 보관소(card state — 보존 card 는 statestore, 비보존은 세션 메모리, decks.sharedFor)에 `$float/<pluginId>/<viewId>[:<key>]` 키로 적는다.
// 그리는 것은 ui/editor/CardCorner 가 card 가 그려지는 자리마다 이 키들을 읽어서 한다 — 플러그인에 다시 열라는 알림이 없다 (재실행·다른
// 창도 표만 보고 다시 붙는다, card 가 제거되면 보관소가 표를 지운다). 사용자가 옮긴 칸의 자리와 줄인 창은 같은 보관소의 `$corner` 키에
// 둔다 (ticket card-corner-placement, 사용자 확정 2026-11-10). 플러그인 화면이 알린 위쪽 높이(setTopInset)는 이 창 메모리. 바깥 누름(ctx.onOutside)은 창 전체에서 하나의 window 리스너가
// 가른다. 모듈 최상위 부작용 없음 (plugin ↔ pluginViews 순환 — 리스너는 첫 등록 때 붙인다)

import { reactive } from '@vue/reactivity';
import type { PluginFloats, SharedState } from '../../../plugin-api';
import { REFS_KEY } from './cardDrawer';
import { machineOf, type PluginRecord } from './plugin';
import { locateCard, viewDef } from './pluginViews';

const PREFIX = '$float/';
/** 칸의 자리와 줄인 창 (ticket card-corner-placement) — 같은 보관소의 키 하나 */
export const CORNER_KEY = '$corner';

/** 보관소에 적는 값 — 키로 되짚지 않게 이름을 함께 둔다. at 은 처음 연 시각 (쌓는 순서) */
export interface FloatEntry {
  pluginId: string;
  viewId: string;
  key?: string;
  state: unknown;
  at: number;
}

export function isFloatKey(key: string): boolean {
  return key.startsWith(PREFIX);
}

function floatKey(pluginId: string, viewId: string, key?: string): string {
  return `${PREFIX}${pluginId}/${viewId}${key === undefined ? '' : `:${key}`}`;
}

/** 보관소 값 → 기록 (모양이 다르면 null) */
export function floatEntry(value: unknown): FloatEntry | null {
  const v = value as Partial<FloatEntry> | null;
  if (v === null || typeof v !== 'object' || typeof v.pluginId !== 'string' || typeof v.viewId !== 'string' || typeof v.at !== 'number') return null;
  return { pluginId: v.pluginId, viewId: v.viewId, ...(typeof v.key === 'string' ? { key: v.key } : {}), state: v.state ?? null, at: v.at };
}

/** 칸의 자리 — corner 는 기준 모서리(t·b 위아래, l·r 좌우), dx·dy 는 그 모서리의 세로·가로 가장자리에서 칸까지 (위쪽은 화면이 알린 위쪽
 *  높이 아래에서 잰다). min 은 줄인 창의 보관소 키 */
export interface CornerPlace {
  corner: 'tr' | 'tl' | 'br' | 'bl';
  dx: number;
  dy: number;
  min: string[];
}

/** 기록이 없을 때 — 오른쪽 위 */
export const DEFAULT_PLACE: CornerPlace = { corner: 'tr', dx: 16, dy: 12, min: [] };

/** 보관소 값 → 자리 (모양이 다르면 null) */
export function cornerPlace(value: unknown): CornerPlace | null {
  const v = value as Partial<CornerPlace> | null;
  if (v === null || typeof v !== 'object' || !['tr', 'tl', 'br', 'bl'].includes(v.corner as string)) return null;
  if (typeof v.dx !== 'number' || !Number.isFinite(v.dx) || typeof v.dy !== 'number' || !Number.isFinite(v.dy)) return null;
  const min = Array.isArray(v.min) ? v.min.filter((k): k is string => typeof k === 'string') : [];
  return { corner: v.corner as CornerPlace['corner'], dx: v.dx, dy: v.dy, min };
}

/** superlite 가 쓰는 키 — 떠 있는 창 기록, 칸의 자리, 서랍의 참조 목록 (ticket card-link-drawer) */
function reserved(key: string): boolean {
  return isFloatKey(key) || key === CORNER_KEY || key === REFS_KEY;
}

/** 플러그인 화면의 ctx.shared — superlite 의 키(떠 있는 창·칸 자리)를 보이지 않게 (같은 표를 쓴다) */
export function withoutFloats(shared: SharedState): SharedState {
  return {
    get: (key) => (reserved(key) ? Promise.resolve(null) : shared.get(key)),
    all: async () => Object.fromEntries(Object.entries(await shared.all()).filter(([k]) => !reserved(k))),
    set: (key, value) => {
      if (reserved(key)) return Promise.reject(new Error(`"${PREFIX}", "${CORNER_KEY}" and "${REFS_KEY}" keys are reserved`));
      return shared.set(key, value);
    },
    on: (cb) => shared.on((key, value) => {
      if (!reserved(key)) cb(key, value);
    }),
  };
}

/** 창 하나를 지운다 — 줄여 둔 창이었으면 줄임 기록도 (다시 열면 펼친 채로) */
async function removeFloat(shared: SharedState, k: string): Promise<void> {
  await shared.set(k, null);
  const p = cornerPlace(await shared.get(CORNER_KEY));
  if (p !== null && p.min.includes(k)) await shared.set(CORNER_KEY, { ...p, min: p.min.filter((x) => x !== k) });
}

/** 떠 있는 창 하나를 닫는다 — 화면의 ctx.close (CardCorner 가 그 자리의 shared 로 부른다) */
export function closeFloat(shared: SharedState, e: FloatEntry): Promise<void> {
  return removeFloat(shared, floatKey(e.pluginId, e.viewId, e.key));
}

// ---- 위쪽 높이 (PluginViewCtx.setTopInset) — 탭 id → px. 화면이 있는 동안만 (PluginView 가 지운다), 이 창 메모리

const insets = reactive(new Map<string, number>());

/** 화면이 알린 위쪽 높이 — 0 이나 잘못된 값이면 지운다 */
export function setTopInset(tabId: string, px: number): void {
  const v = typeof px === 'number' && Number.isFinite(px) ? Math.max(0, Math.round(px)) : 0;
  if (v === 0) insets.delete(tabId);
  else insets.set(tabId, v);
}

export function topInset(tabId: string): number {
  return insets.get(tabId) ?? 0;
}

export function createFloatsApi(rec: PluginRecord): PluginFloats {
  const target = (card: string, id: string): SharedState => {
    const hit = locateCard(card);
    if (hit === null) throw new Error(`no terminal or plugin card "${card}" is open in this window`);
    if (viewDef(rec.id, id, machineOf(hit.at)) === undefined) throw new Error(`plugin "${rec.id}" has no view "${id}"`);
    return hit.at.decks.sharedFor(hit.card);
  };
  return {
    async open(card, id, state, opts) {
      const shared = target(card, id);
      const k = floatKey(rec.id, id, opts?.key);
      const was = floatEntry(await shared.get(k));
      // JSON 값이 계약이다 — 같은 값이면 쓰지 않는다 (쓰면 그 창이 다시 mount 된다)
      const next = JSON.parse(JSON.stringify(state ?? null)) as unknown;
      if (was !== null && JSON.stringify(was.state) === JSON.stringify(next)) return;
      const e: FloatEntry = { pluginId: rec.id, viewId: id, ...(opts?.key !== undefined ? { key: opts.key } : {}), state: next, at: was?.at ?? Date.now() };
      await shared.set(k, e);
    },
    async close(card, id, opts) {
      const hit = locateCard(card);
      if (hit === null) return;
      await removeFloat(hit.at.decks.sharedFor(hit.card), floatKey(rec.id, id, opts?.key));
    },
  };
}

// ---- 바깥 누름 (ctx.onOutside) — 떠 있는 창은 포커스를 받지 않아 문서의 blur 로 알 수 없다. 창(superlite) 문서의 누름, 떠 있는 창 안의
//      누름(부트의 down), 창이 포커스를 잃음(다른 iframe·다른 앱) 셋을 본다

interface Outside {
  el: HTMLElement;
  fire(): void;
}
const outsides = new Set<Outside>();
let hooked = false;

function fireExcept(el: Element | null): void {
  for (const o of outsides) if (el === null || !o.el.contains(el)) o.fire();
}

/** 떠 있는 창 하나를 바깥 누름 대상에 — el 은 그 창의 요소. 반환은 해제 */
export function watchOutside(el: HTMLElement, fire: () => void): () => void {
  if (!hooked) {
    hooked = true;
    window.addEventListener('pointerdown', (e) => fireExcept(e.target instanceof Element ? e.target : null), true);
    window.addEventListener('blur', () => fireExcept(null));
  }
  const o: Outside = { el, fire };
  outsides.add(o);
  return () => outsides.delete(o);
}

/** 떠 있는 창 안을 눌렀다 (출처 없는 iframe 안의 누름은 창에 pointerdown 이 오지 않는다) — 나머지 창에 바깥 누름 */
export function floatPressed(el: HTMLElement): void {
  fireExcept(el);
}
