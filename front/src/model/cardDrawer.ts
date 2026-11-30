// 카드 서랍 (ticket card-link-drawer, 사용자 결정 2026-11-25) — 터미널·플러그인 card 의 요청·참조·연결 세 목록의 모델. 그리는 것은
// ui/editor/CardDrawer.
// - 참조: 에이전트가 `sl ref` 로 사용자에게 보라고 추천한 파일·URL. 그 card 의 상태 보관소(decks.sharedFor — 보존 card 는 statestore,
//   비보존은 세션 메모리) `$refs` 키에 목록 하나로 둔다 — 같은 card 를 연 모든 자리가 같은 목록을 본다. 항목을 열면 본 것(seen)으로
//   적고, 그 파일·URL 은 이 card 에 연결된 card 로 뜬다 (editors.openLinked).
// - 연결: 이 card 에서 열린 card — 탭의 linkedFrom 이 이 card 의 id 인 것. "출처만 기억하는 관계" 라 그룹·순서·닫기와 무관하다.
//   같은 묶음의 다른 창에 있는 card 도 연결이다 (ticket card-link-cross-window — editors.otherCards, 누르면 그 창이 앞으로 온다).
// - 요청: 이 card 에서 온 확인 요청(requestGate 의 ask, git 자격 증명). 기존 확인 경로(확인 창·카드 알림)는 그대로이고 여기서도 보인다.
//   이 창 메모리 — 대기 중인 것과 최근에 끝난 것 몇 건.
// 모듈 최상위 부작용 없음.
import { reactive } from '@vue/reactivity';
import type { Card, LinkMode, OtherCard, Tab } from './editors';
import type { SessionCtx } from './session';
import type { ContextMenuItem } from './workbench';

/** 보관소 키 — superlite 가 쓰는 키라 플러그인의 ctx.shared 에서 가린다 (pluginFloats.withoutFloats) */
export const REFS_KEY = '$refs';
/** 참조 목록 상한 — 넘으면 본 것부터, 그다음 오래된 것부터 버린다 */
const REFS_CAP = 50;
/** card 마다 남기는 끝난 요청 수 */
const DONE_CAP = 5;

export interface CardRef {
  /** 목록 안 식별자 */
  id: string;
  kind: 'file' | 'url';
  /** 파일은 요청한 셸의 머신 기준 절대 경로, URL 은 주소 */
  target: string;
  note?: string;
  /** 추천한 시각 (ms) */
  at: number;
  seen: boolean;
}

/** 보관소 값 → 목록 (모양이 다른 항목은 버린다) */
export function parseRefs(v: unknown): CardRef[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((x): CardRef[] => {
    const o = x as Partial<CardRef> | null;
    if (o === null || typeof o !== 'object' || typeof o.id !== 'string' || typeof o.target !== 'string' || (o.kind !== 'file' && o.kind !== 'url')) return [];
    return [{ id: o.id, kind: o.kind, target: o.target, ...(typeof o.note === 'string' && o.note !== '' ? { note: o.note } : {}), at: typeof o.at === 'number' ? o.at : 0, seen: o.seen === true }];
  });
}

/** 목록에 더한다 — 같은 대상이 이미 있으면 그 항목을 새것으로 바꿔 맨 뒤로 (다시 추천 = 다시 안 본 것). 상한을 넘으면 본 것·오래된 것부터 */
export function withRefs(list: CardRef[], add: Omit<CardRef, 'id' | 'seen'>[]): CardRef[] {
  let out = list.filter((r) => !add.some((a) => a.kind === r.kind && a.target === r.target));
  out = [...out, ...add.map((a, i) => ({ ...a, id: `${a.at.toString(36)}-${i}-${Math.random().toString(36).slice(2, 6)}`, seen: false }))];
  while (out.length > REFS_CAP) {
    const i = out.findIndex((r) => r.seen);
    out.splice(i === -1 ? 0 : i, 1);
  }
  return out;
}

/** card 의 서랍 id — 보존 card 는 보관소 id(터미널은 tmux 세션 id), 아니면 탭 id. linkedFrom 도 이 값이다 */
export function drawerId(ctx: SessionCtx, c: Card): string {
  return ctx.decks.sidOf(c) ?? c.id;
}

/** card 의 표시 이름 — 카드 목록과 같은 규칙 (editors.cardLabel — 이 모듈은 node 테스트가 import 하도록 editors 를 값으로 끌지 않는다) */
export function cardName(c: Card): string {
  return c.label ?? c.name;
}

/** 연결된 card 의 부모 — 이 창에 열려 있으면 card, 다른 창에 있으면 other, 닫혔으면 둘 다 null. name 은 열려 있으면 지금 이름, 아니면
 *  연결한 때의 이름 */
export function parentOf(ctx: SessionCtx, c: Card): { card: Card | null; other: OtherCard | null; name: string } | null {
  if (c.linkedFrom === undefined) return null;
  const p = findCard(ctx, c.linkedFrom);
  const o = p === null ? findOther(ctx, c.linkedFrom) : null;
  return { card: p, other: o, name: p !== null ? cardName(p) : o !== null ? o.name : c.linkedName ?? c.linkedFrom };
}

/** 다른 창에서 서랍 id 로 card 를 찾는다 */
export function findOther(ctx: SessionCtx, id: string): OtherCard | null {
  return ctx.editors.otherCards().find((o) => o.id === id || o.did === id) ?? null;
}

/** 서랍 id 의 card 가 지금 화면에 보이는가 — 어느 그룹이든 활성 탭(덱이면 그 활성 card)이 그것. 연결 표시의 색 (ticket card-link-drawer,
 *  사용자 2026-11-27 "부모가 열려 있으면 사슬 색이 바뀐다") */
export function isShown(ctx: SessionCtx, id: string): boolean {
  return ctx.editors.editors.groups.some((g) => {
    const t = g.tabs.find((x) => x.id === g.activeTabId);
    if (!t || t.kind === 'settings' || t.kind === 'downloads') return false;
    const c = t.kind === 'deck' ? t.cards.tabs.find((x) => x.id === t.cards.activeTabId) : t;
    return c !== undefined && (c.id === id || drawerId(ctx, c) === id);
  }) || ctx.editors.otherCards().some((o) => o.shown && (o.id === id || o.did === id));
}

/** 이 세션에서 서랍 id 로 card 를 찾는다 (탭 id·보관소 id 둘 다) — 여러 자리에 있으면 첫 것 */
export function findCard(ctx: SessionCtx, id: string): Card | null {
  for (const g of ctx.editors.editors.groups) {
    for (const t of g.tabs) {
      const cards: Card[] = t.kind === 'deck' ? t.cards.tabs : t.kind === 'settings' || t.kind === 'downloads' ? [] : [t as Card];
      for (const c of cards) if (c.id === id || drawerId(ctx, c) === id) return c;
    }
  }
  return null;
}

/** 이 card 에 연결된 card 들 (이 세션의 모든 자리, 중복 없이) */
export function linkedTo(ctx: SessionCtx, id: string): Card[] {
  const out: Card[] = [];
  for (const g of ctx.editors.editors.groups) {
    for (const t of g.tabs) {
      const cards: Card[] = t.kind === 'deck' ? t.cards.tabs : t.kind === 'settings' || t.kind === 'downloads' ? [] : [t as Card];
      for (const c of cards) if (c.linkedFrom === id && !out.some((o) => o.id === c.id)) out.push(c);
    }
  }
  return out;
}

/** 다른 창에서 이 card 에 연결된 card 들 */
export function linkedElsewhere(ctx: SessionCtx, id: string): OtherCard[] {
  return ctx.editors.otherCards().filter((o) => o.linkedFrom === id);
}

/** card 를 보이게 — 덱 안이면 그 덱에서 활성, 아니면 탭 활성 */
export function showCard(ctx: SessionCtx, c: Card): void {
  const loc = ctx.editors.locate(c.id);
  if (loc === null) return;
  ctx.editors.setActiveCard(loc.group.id, loc.deck?.id ?? loc.tab.id, c.id);
}

/** 탭·card 우클릭 메뉴의 부모로 돌아가기 (사용자 2026-11-27, 본문의 출처 칩을 대신한다) — 연결된 card 면 항목과 구분선, 아니면 빈 목록.
 *  덱 탭이면 보이는 card 의 부모. 부모가 다른 창에 있으면 그 창을 앞으로 올려 보인다 (사용자 2026-11-28). 닫혔으면 흐린 항목 */
export function backToParentItems(ctx: SessionCtx, t: Tab): ContextMenuItem[] {
  const c = t.kind === 'deck' ? t.cards.tabs.find((x) => x.id === t.cards.activeTabId) : t.kind === 'settings' || t.kind === 'downloads' ? undefined : t;
  const p = c === undefined ? null : parentOf(ctx, c);
  if (p === null) return [];
  const { card, other } = p;
  const open = card !== null || other !== null;
  return [
    {
      label: open ? `Back to ${p.name}` : `Back to ${p.name} (closed)`,
      icon: 'arrow-left',
      enabled: open,
      run: () => {
        if (card !== null) showCard(ctx, card);
        else if (other !== null) ctx.editors.showOther(other);
      },
    },
    { separator: true },
  ];
}

/** parent 에 연결된 card 로 연다 — file 은 편집기가 쓰는 경로(wire). 자리는 mode (editors.openLinked) */
export function openLinkedFrom(
  ctx: SessionCtx,
  parent: Card,
  what: { file: string; line?: number } | { url: string; proxy?: boolean },
  mode: LinkMode = 'window',
): Promise<void> {
  return ctx.editors.openLinked(parent.id, { id: drawerId(ctx, parent), name: cardName(parent) }, what, mode);
}

/** 누름 → 연결 열기의 자리 (사용자 결정 2026-11-27). 휠 클릭은 같은 덱, Ctrl+클릭은 늘 새 탭, 그냥 클릭은 보통 열기. 터미널 링크는
 *  그냥 클릭이 커서·선택 몫이라 한 단계씩 민다 — Ctrl+클릭이 보통 열기, Ctrl+Shift+클릭이 늘 새 탭, 휠 클릭은 같은 덱. null 은 열지 않음 */
export function linkModeOf(e: MouseEvent, terminal = false): LinkMode | null {
  if (e.button === 1) return 'deck';
  const mod = e.ctrlKey || e.metaKey;
  if (!terminal) return mod ? 'new' : 'window';
  if (!mod) return null;
  return e.shiftKey ? 'new' : 'window';
}

// ---- 서랍 펼침 (이 창 메모리)

export type DrawerPane = 'req' | 'ref' | 'link';
export interface DrawerUi {
  open: boolean;
  pane: DrawerPane | null;
}
const uis = new WeakMap<SessionCtx, Map<string, DrawerUi>>();

/** card 서랍의 펼침·열린 목록 — 탭을 옮겨 서랍이 다시 그려져도 남는다 (사용자 2026-11-27 "누를 때마다 닫히지 않게") */
export function drawerUi(ctx: SessionCtx, id: string): DrawerUi {
  let m = uis.get(ctx);
  if (!m) uis.set(ctx, (m = new Map()));
  let u = m.get(id);
  if (!u) m.set(id, (u = reactive({ open: false, pane: null })));
  return u;
}

// ---- 요청 (이 창 메모리)

export interface CardRequest {
  id: number;
  kind: 'gate' | 'git';
  /** 한 줄 제목 — `sl llm`, `git credentials` */
  title: string;
  detail: string;
  state: 'pending' | 'allowed' | 'denied';
  /** 끝난 시각 (대기 중이면 들어온 시각) */
  at: number;
  /** 서랍에서 바로 답할 수 있는 요청 (git 자격 증명 — 카드 알림과 같은 답) */
  answer?: (ok: boolean) => void;
}

const requests = new WeakMap<SessionCtx, Map<string, CardRequest[]>>();
let nextRequest = 1;

function table(ctx: SessionCtx): Map<string, CardRequest[]> {
  let m = requests.get(ctx);
  if (!m) requests.set(ctx, (m = reactive(new Map<string, CardRequest[]>())));
  return m;
}

/** card 의 요청 — 대기 중인 것 먼저, 그다음 최근에 끝난 것 */
export function requestsOf(ctx: SessionCtx, cardId: string): CardRequest[] {
  return table(ctx).get(cardId) ?? [];
}

/** 요청을 기록하고 끝낼 함수를 돌려준다 — card 를 모르면(null) 기록하지 않는다 */
export function trackRequest(
  ctx: SessionCtx,
  cardId: string | null,
  r: Pick<CardRequest, 'kind' | 'title' | 'detail' | 'answer'>,
): (ok: boolean) => void {
  if (cardId === null) return () => {};
  const m = table(ctx);
  const entry: CardRequest = reactive({ ...r, id: nextRequest++, state: 'pending', at: Date.now() });
  m.set(cardId, [entry, ...(m.get(cardId) ?? [])]);
  return (ok) => {
    if (entry.state !== 'pending') return;
    entry.state = ok ? 'allowed' : 'denied';
    entry.at = Date.now();
    delete entry.answer;
    const list = m.get(cardId) ?? [];
    const pending = list.filter((x) => x.state === 'pending');
    const done = list.filter((x) => x.state !== 'pending').sort((a, b) => b.at - a.at).slice(0, DONE_CAP);
    m.set(cardId, [...pending, ...done]);
  };
}
