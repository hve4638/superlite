<script setup lang="ts">
import { computed, markRaw, ref, shallowRef, toRaw, watch } from 'vue';
import { cardLabel, cardsOf, type Card, type Tab } from '../../model/editors';
import type { GitAuthMode } from '../../backend/types';
import { openContextMenu } from '../../model/workbench';
import { pinMenuItems } from '../../model/mainWindow';
import { useSessionScope } from './sessionScope';
import { confirm } from '../../model/dialog';
import { errText, notify } from '../../model/notifications';
import FileIcon from '../widgets/FileIcon.vue';
import InlineNameInput from '../widgets/InlineNameInput.vue';
import TerminalBadge from './TerminalBadge.vue';
import LinkMark from './LinkMark.vue';
import { backToParentItems } from '../../model/cardDrawer';
import { cardDot } from '../../model/notifyFeed';
import { pinnedFirst } from '../../model/decks';
import { DND_CARD, cardDrag, editorDrag, endEditorDrag, hasCard, tabDragCard } from './tabDnd';

// 덱의 오른쪽 세로 목록 = card 바 (ticket terminal-tab-panes·deck-unify-all-tabs) — 한 탭 = 덱 하나, 행은 덱의 card 이고 전부 동등하다
// (끌기·그룹·종료). single card(그룹에 바로 선 card)도 사용자가 card 바를 켜면 자기 한 행이 선다. 카드 추가는 빈 곳 우클릭·탭 우클릭·
// 팔레트(Tab: New Terminal Card)·끌어 넣기(탭 바의 탭·탐색기 파일·폴더) — single 에 더하면 덱 탭으로 감싸져 multi 가 된다. 행 더블클릭·Rename 은 card 표시 이름 (사용자 결정
// 2026-10-02 — tmux 세션 이름은 그대로, 바꾸는 곳은 Sessions 뷰의 Rename tmux Session)
const props = defineProps<{ tab: Tab; groupId: number }>();
// 자기 세션의 editors·terminals (ticket session-tab-editor-persist)
const scope = useSessionScope();
const { editors, addCard, moveCards, pathCard, setActiveCard } = scope.ctx.editors;
const decks = scope.ctx.decks;
const {
  terminals, state: terminalState, groupListed: groupListedTerminal, groupListedMany: groupListedTerminals, killDeck: killDeckListed,
  requestKill: requestKillTerminal, gitAuthListed: gitAuthListedTerminal,
} = scope.ctx.terminals;
const rowDot = (t: Tab) => cardDot(scope.ctx, t);

/** 표시 행 (ticket card-hierarchy) — 그룹 없는 것(탭 자신 포함)들, 그 뒤 그룹마다 헤더 + 그 그룹의 터미널 카드(탭 자신 포함). 그룹은
 *  tmux 세션의 group(와이어 v28, `superlite group`)으로만 정해지고 터미널 아닌 카드는 늘 그룹 없음. 부모·자식 관계는 없다 */
type Row =
  | { kind: 'card'; item: Tab; self: boolean; group: string | null; pinned: boolean; term?: number; last?: boolean; placeholder?: boolean; lifted?: boolean }
  | { kind: 'group'; name: string; lifted?: boolean };
/** 카드의 tmux 세션 id — 터미널 카드만 (그룹·이름 변경·종료의 단위) */
function tmuxOf(c: Tab): string | null {
  if (c.kind !== 'terminal') return null;
  return terminals.list.find((i) => i.id === c.term)?.tmux?.id ?? null;
}
/** 그룹 단위 id — 보관소의 보존 card(터미널·플러그인)는 그 id, 보관소가 없으면 tmux 세션 id */
function gidOf(c: Tab): string | null {
  const sid = c.kind === 'terminal' || c.kind === 'plugin' ? decks.sidOf(c) : undefined;
  return sid !== undefined && decks.store.cards.has(sid) ? sid : tmuxOf(c);
}
/** 그룹에 들 수 있는 card 인가 — 그룹은 보관소(없으면 tmux 세션)의 card 속성이라 그룹 단위 id 가 있는 것만 (터미널·보존 플러그인).
 *  다른 card 는 놓는 자리 미리보기부터 그룹 밖이다 (ticket deck-card-drag-add, 사용자 결정 2026-10-15) */
function groupable(c: Tab): boolean {
  return gidOf(c) !== null;
}
/** 고정된 card 인가 (ticket card-group-demo-review, 와이어 v59) — 보관소 card 의 pinned. 자기 구역(그룹·그룹 밖)의 맨 위에 모이고,
 *  끌어서는 같은 구역의 고정된 card 사이에서만 자리를 바꾼다 (다른 그룹·다른 덱으로 가지 못한다, 사용자 결정 2026-11-23) */
function isPinned(c: Tab): boolean {
  return (c.kind === 'terminal' || c.kind === 'plugin') && decks.pinned(c);
}
function groupOf(c: Tab): string | null {
  const id = gidOf(c);
  if (id === null) return null;
  const sc = decks.store.cards.get(id);
  return sc ? sc.group : (terminalState.list.find((t) => t.id === id)?.group ?? null);
}

const rows = computed<Row[]>(() => {
  const card = (item: Tab, group: string | null): Row => ({ kind: 'card', item, self: item === props.tab, group, pinned: isPinned(item), term: item.kind === 'terminal' ? item.term : undefined });
  const all = incoming.value ? [...allRows(), ...incoming.value.cards] : allRows();
  // 드래그 중엔 시뮬레이션(놓으면 될 순서·그룹)을 그린다 — 자리표시자가 목록 안을 실제로 옮겨 다닌다 (사용자 결정 2026-09-22 C안)
  const src = sim.value;
  const ordered = src ? src.order.flatMap((id) => all.filter((c) => c.id === id)) : all;
  const groupFn = (c: Tab): string | null => (src ? (src.group.get(c.id) ?? null) : pendingGroup.value?.id === c.id ? pendingGroup.value.group : groupOf(c));
  // 구역마다 고정된 card 가 앞 — 덱의 card 순서는 그대로 두고 여기서 가른다 (끄는 중의 자리표시자도 고정 구역 아래에 선다)
  const free: Tab[] = [];
  const groups = new Map<string, Tab[]>();
  for (const c of ordered) {
    const g = groupFn(c);
    if (g === null) free.push(c);
    else groups.set(g, [...(groups.get(g) ?? []), c]);
  }
  const out: Row[] = pinnedFirst(free, isPinned).map((c) => card(c, null));
  for (const [name, cards] of groups) {
    out.push({ kind: 'group', name });
    for (const c of pinnedFirst(cards, isPinned)) out.push(card(c, name));
    out[out.length - 1] = { ...(out[out.length - 1] as Extract<Row, { kind: 'card' }>), last: true };
  }
  const d = drag.value;
  const inc = incoming.value;
  const placed = d?.kind === 'card' ? [d.id] : inc !== null && inc.group === null ? inc.ids : [];
  for (const r of out) if (r.kind === 'card' && placed.includes(r.item.id)) r.placeholder = true;
  if (d?.kind === 'group') for (const r of out) if ((r.kind === 'group' && r.name === d.name) || (r.kind === 'card' && r.group === d.name)) r.lifted = true;
  // 다른 card 바에서 오는 그룹은 옮겨 오는 card 와 그 헤더만 (같은 이름의 그룹이 이미 있으면 그리로 합쳐진다)
  if (inc !== null && inc.group !== null) for (const r of out) if ((r.kind === 'group' && r.name === inc.group) || (r.kind === 'card' && inc.ids.includes(r.item.id))) r.lifted = true;
  return out;
});

function iconName(t: Tab): string {
  return t.path.slice(t.path.lastIndexOf('/') + 1);
}
// 드래그 이동 (ticket card-hierarchy, 사용자 결정 2026-09-22 — 프로토타입 C "실시간 재배열") — 끄는 동안 자리표시자가 목록 안을
// 실제로 옮겨 다녀 놓기 전에 결과(순서·그룹)가 그대로 보인다. 카드는 카드 사이·그룹 헤더(그 그룹 맨 앞)·탭 행(그룹 밖 맨 앞)·
// 빈 아래쪽(마지막 절 끝)으로, 그룹 헤더를 끌면 그룹 통째로 다른 그룹 앞뒤로 간다 (그룹은 늘 그룹 밖 카드들 뒤). 놓을 때 그룹
// 소속이 바뀌면 확인창(Group/Ungroup — Move/Remove 는 삭제와 헷갈린다, 사용자 지적 2026-09-23)을 띄운다 — 순서만 바뀌는 건 묻지 않는다. 확인 뒤 목록 갱신이 올 때까지 새 그룹을 pendingGroup 으로 그린다.
// 드래그 상태는 이 목록 안에서만 쓰여 모듈 공용 editorDrag 를 건드리지 않는다 (탭 드롭 존과 무관). 덱의 card 하나는 같은 세션의 다른
// card 바로 끌어 그 덱으로 옮길 수 있다 (ticket deck-card-membership-events, 사용자 결정 2026-10-10 — 혼자인 card 도, 2026-10-11) — 출처는 tabDnd.cardDrag 로 나누고,
// 받는 목록이 같은 자리표시자 시뮬레이션을 그린다. 덱 간 이동은 그룹 확인을 묻지 않고 놓인 자리의 그룹을 따른다. 보관소 소속·순서는 덱
// 모델이 card.moved 를 듣고 맞춘다. 탭 바의 탭(card 가 한 장인 것)·탐색기 파일·폴더·다른 card 바의 그룹 묶음도 같은 시뮬레이션으로
// 받는다 (ticket deck-card-drag-add, 사용자 결정 2026-10-15)
type Sim = { order: string[]; group: Map<string, string | null> };
const drag = ref<{ kind: 'card'; id: string } | { kind: 'group'; name: string } | null>(null);
const sim = ref<Sim | null>(null);
/** 목록 밖에서 끌려 와 이 목록 위에 있는 것 — 다른 card 바의 card·그룹 묶음, 탭 바의 탭, 탐색기 파일·폴더. ids 는 놓일 card, cards 는
 *  새로 그릴 행(이 덱에 이미 있는 파일·폴더면 비고 그 card 를 옮긴다), from 은 옮겨 올 출처 덱(null 이면 새 card), group 은 그룹 묶음의
 *  이름, path 는 탐색기 경로. shallowRef — 새 card 객체를 반응형으로 감싸지 않는다 */
type Incoming = { ids: string[]; cards: Tab[]; from: { groupId: number; hostTabId: string } | null; group: string | null; path?: string };
const incoming = shallowRef<Incoming | null>(null);
const pendingGroup = ref<{ id: string; group: string | null } | null>(null);

/** 행이 되는 것들 — 덱의 card (single card 는 자기 하나) */
function allRows(): Tab[] {
  return cardsOf(props.tab);
}
/** 보이는 card 인가 — single card 는 늘 */
function isActive(c: Tab): boolean {
  return props.tab.kind === 'deck' ? c.id === props.tab.cards.activeTabId : true;
}
function simFromProps(): Sim {
  const all = allRows();
  return { order: all.map((c) => c.id), group: new Map(all.map((c) => [c.id, groupOf(c)])) };
}
function onDragStart(e: DragEvent, d: NonNullable<typeof drag.value>): void {
  drag.value = d;
  sim.value = simFromProps();
  // single card(그룹 탭 자신)도 — 다른 card 바에 놓으면 그 덱의 card 가 되고, 탭 바에 놓으면 탭이 옮겨진다
  const card = d.kind === 'card' ? cardsOf(props.tab).find((c) => c.id === d.id) : undefined;
  // markRaw — reactive 안에 넣으면 ctx 가 프록시로 돌아와 받는 쪽의 같은 세션 비교가 어긋난다
  // 고정된 card 는 출처를 나누지 않는다 — 다른 card 바·탭 바가 받지 못한다
  if (card && !isPinned(card)) cardDrag.src = markRaw({ ctx: scope.ctx, groupId: props.groupId, hostTabId: props.tab.id, card });
  if (d.kind === 'group') cardDrag.group = markRaw({ ctx: scope.ctx, groupId: props.groupId, hostTabId: props.tab.id, name: d.name, cards: cardsOf(props.tab).filter((c) => groupOf(c) === d.name) });
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData(DND_CARD, d.kind === 'card' ? d.id : `group:${d.name}`); // 데이터가 없으면 일부 브라우저가 드래그를 시작하지 않는다
  }
}
function onDragEnd(): void {
  drag.value = null;
  sim.value = null;
  incoming.value = null;
  cardDrag.src = null;
  cardDrag.group = null;
}
// 다른 card 바가 받아 끌기가 끝났다 — dragend 가 오지 않아도 출처 목록의 상태를 걷는다
watch(() => [cardDrag.src, cardDrag.group] as const, ([src, group]) => {
  if ((drag.value?.kind === 'card' && src === null) || (drag.value?.kind === 'group' && group === null)) onDragEnd();
});
// 끄는 중 이 목록이 그리는 탭이 바뀌었다 (탭 위에 머물러 다른 덱을 열었다 — TabBar, 그룹의 card 바는 같은 인스턴스가 이어 그린다).
// 이 목록의 끌기는 이제 다른 덱에서 온 끌기다 — 지역 상태만 걷고 cardDrag 는 남겨 받는 쪽 규칙(incomingOf)으로 받는다
watch(() => props.tab, () => {
  drag.value = null;
  sim.value = null;
  incoming.value = null;
});
/** 목록을 벗어남 — 목록 밖에서 온 것은 자리표시자를 걷고, 이 목록의 card 는 제자리로 (다른 card 바로 가는 중) */
function onDragLeave(e: DragEvent): void {
  if ((e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) return;
  if (incoming.value) {
    incoming.value = null;
    sim.value = null;
  } else if (drag.value) {
    sim.value = simFromProps();
  }
}
/** 포인터 아래 행 — 카드(id·그룹)·그룹 헤더·없음(빈 아래쪽). 위·아래 절반은 카드 행에서만 뜻이 있다 */
function hit(e: DragEvent): { card?: string; head?: string; top?: true; after: boolean } | null {
  const el = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-card],[data-head]');
  if (!el) {
    // 행 밖 — 첫 행보다 위(목록 위 여백)면 맨 앞, 아니면 빈 아래쪽
    const first = (e.currentTarget as HTMLElement).querySelector('[data-card],[data-head]');
    return first && e.clientY < first.getBoundingClientRect().top ? { top: true, after: false } : null;
  }
  const r = el.getBoundingClientRect();
  const after = e.clientY > r.top + r.height / 2;
  return el.dataset.head !== undefined ? { head: el.dataset.head, after } : { card: el.dataset.card, after };
}
function onDragOver(e: DragEvent): void {
  const d = drag.value;
  const cur = sim.value;
  if (!d) return onIncomingOver(e);
  if (!cur) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
  const h = hit(e);
  const card = d.kind === 'card' ? allRows().find((c) => c.id === d.id) : undefined;
  if (card && isPinned(card)) {
    // 고정된 card — 같은 구역의 고정된 card 위에서만 자리를 바꾼다
    const over = h?.card !== undefined ? allRows().find((c) => c.id === h.card) : undefined;
    if (!over || !isPinned(over) || groupOf(over) !== groupOf(card)) return;
  }
  const next = d.kind === 'card' ? simCard(cur, d.id, h, card !== undefined && groupable(card)) : simGroup(cur, d.name, h);
  if (next && !sameSim(cur, next)) sim.value = next;
}
/** 다른 덱의 card 를 받는가 — 이 목록에 같은 card(탭 id 또는 보관소 id)가 없고, 보존 card 는 보관소 거울을 받은 뒤에만 (그 전의 이동은
 *  보관소에 닿지 못해 다음 맞추기가 되돌린다) */
function accepts(c: Card): boolean {
  return !hasCard(scope.ctx, props.tab, c) && (decks.store.live || !decks.preserved(c));
}
/** 지나가는 목록 밖 끌기를 받으면 그 내용 — 같은 세션의 다른 card 바의 card·그룹 묶음, 탭 바의 탭(card 가 한 장인 것 — tabDragCard),
 *  탐색기 파일·폴더(같은 것이 이 덱에 있으면 그 card 를 옮긴다, single 의 자기 자신은 받지 않는다) */
function incomingOf(e: DragEvent): Incoming | null {
  const dndCard = e.dataTransfer?.types.includes(DND_CARD) === true;
  const src = cardDrag.src;
  if (src && dndCard) {
    if (src.ctx !== scope.ctx || src.hostTabId === props.tab.id || !accepts(src.card)) return null;
    return { ids: [src.card.id], cards: [src.card], from: { groupId: src.groupId, hostTabId: src.hostTabId }, group: null };
  }
  const g = cardDrag.group;
  if (g && dndCard) {
    if (g.ctx !== scope.ctx || g.hostTabId === props.tab.id || g.cards.length === 0 || !g.cards.every(accepts)) return null;
    return { ids: g.cards.map((c) => c.id), cards: g.cards, from: { groupId: g.groupId, hostTabId: g.hostTabId }, group: g.name };
  }
  const t = tabDragCard(scope.ctx, props.groupId, props.tab);
  if (t && isPinned(t.card)) return null;
  if (t) return { ids: [t.card.id], cards: [t.card], from: { groupId: t.groupId, hostTabId: t.hostTabId }, group: null };
  if (editorDrag.kind !== 'file' && editorDrag.kind !== 'folder') return null;
  if (incoming.value?.path === editorDrag.path) return incoming.value;
  const card = pathCard(editorDrag.kind, editorDrag.path);
  const has = allRows().some((c) => c.id === card.id);
  if (has && props.tab.kind !== 'deck') return null;
  return { ids: [card.id], cards: has ? [] : [card], from: null, group: null, path: editorDrag.path };
}
/** 목록 밖의 끌기가 지나간다 — 받으면 놓일 자리를 그린다. 그룹 묶음은 그룹 통째 규칙(simGroup — 처음엔 맨 끝), 그 밖은 card 하나 규칙 */
function onIncomingOver(e: DragEvent): void {
  const inc = incomingOf(e);
  if (!inc) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
  if (incoming.value?.ids.join('\0') !== inc.ids.join('\0')) incoming.value = inc;
  const h = hit(e);
  let next: Sim | null;
  if (inc.group !== null) {
    const cur = sim.value ?? simFromProps();
    const base = cur.order.includes(inc.ids[0]!) ? cur : { order: [...cur.order, ...inc.ids], group: new Map([...cur.group, ...inc.ids.map((id) => [id, inc.group] as const)]) };
    next = simGroup(base, inc.group, h) ?? (sim.value === null ? base : null);
  } else {
    const id = inc.ids[0]!;
    const base = sim.value ?? simFromProps();
    const g = inc.cards.length > 0 && groupable(inc.cards[0]!);
    // 이 덱에 이미 있는 파일·폴더는 처음엔 제자리
    next = simCard(base, id, h, g) ?? (sim.value === null ? (inc.cards.length === 0 ? base : simCard(base, id, null, g)) : null);
  }
  if (next && !(sim.value && sameSim(sim.value, next))) sim.value = next;
}
function sameSim(a: Sim, b: Sim): boolean {
  return a.order.join('\0') === b.order.join('\0') && a.order.every((id) => a.group.get(id) === b.group.get(id));
}
/** 카드 하나를 놓일 자리로 — 그룹에 들 수 없는 card(groupable 아님)는 그 자리의 그룹과 무관하게 그룹 밖 */
function simCard(cur: Sim, id: string, h: ReturnType<typeof hit>, groupable: boolean): Sim | null {
  if (h?.card === id) return null;
  const order = cur.order.filter((x) => x !== id);
  const group = new Map(cur.group);
  let at: number;
  let g: string | null;
  if (h?.card !== undefined) {
    const i = order.indexOf(h.card);
    if (i < 0) return null;
    g = group.get(h.card) ?? null;
    at = i + (h.after ? 1 : 0);
  } else if (h?.head !== undefined) {
    // 헤더 아래 절반은 그 그룹 맨 앞, 위 절반은 헤더 윗선 너머 — 앞 구역의 끝(첫 그룹이면 그룹 밖). 그룹 밖 카드가 없을 때
    // 드래그로 그룹을 빠져나오는 길이다 (사용자 결정 2026-09-23: 별도 놓을 자리 없이 위로 끌어 뺀다)
    const i = order.findIndex((x) => group.get(x) === h.head);
    at = i < 0 ? order.length : i;
    g = h.after ? h.head : at > 0 ? (group.get(order[at - 1]!) ?? null) : null;
  } else if (h?.top) {
    g = null;
    at = 0;
  } else {
    // 빈 아래쪽 — 마지막 절(마지막 카드의 그룹) 끝
    g = order.length > 0 ? (group.get(order[order.length - 1]!) ?? null) : null;
    at = order.length;
  }
  order.splice(at, 0, id);
  group.set(id, groupable ? g : null);
  return { order, group };
}
/** 그룹 통째를 다른 그룹 앞뒤로 — 헤더에 놓으면 그 그룹 앞, 그 그룹의 카드에 놓으면 뒤. 그룹 밖 행에는 놓을 수 없다 */
function simGroup(cur: Sim, name: string, h: ReturnType<typeof hit>): Sim | null {
  if (h?.top) return null;
  const targetGroup = h?.head ?? (h?.card !== undefined ? (cur.group.get(h.card) ?? null) : null);
  if (targetGroup === null || targetGroup === name) return null;
  const members = cur.order.filter((x) => cur.group.get(x) === name);
  const rest = cur.order.filter((x) => cur.group.get(x) !== name);
  const idx = h?.head !== undefined ? rest.findIndex((x) => cur.group.get(x) === targetGroup) : rest.length - [...rest].reverse().findIndex((x) => cur.group.get(x) === targetGroup);
  rest.splice(idx, 0, ...members);
  return { order: rest, group: cur.group };
}
/** 시뮬레이션 순서에서 카드(들)의 자리를 editors.moveCards 의 target 으로 — 같은 그룹의 바로 앞 카드 뒤, 없으면 바로 뒤 카드 앞, 그것도 없으면 맨 앞 */
function targetFor(next: Sim, ids: string[]): { id: string; after: boolean } | null {
  const g = next.group.get(ids[0]!) ?? null;
  const i = next.order.indexOf(ids[0]!);
  for (let k = i - 1; k >= 0; k--) {
    const x = next.order[k]!;
    if (ids.includes(x)) continue;
    if ((next.group.get(x) ?? null) === g) return { id: x, after: true };
  }
  for (let k = i + ids.length; k < next.order.length; k++) {
    const x = next.order[k]!;
    if ((next.group.get(x) ?? null) === g) return { id: x, after: false };
  }
  return null;
}
/** 그룹 묶음의 자리 — 묶음 바로 앞 card 뒤, 없으면 바로 뒤 card 앞, 그것도 없으면 맨 앞. 그룹 순서는 첫 구성원의 자리로 정해져 그룹 밖
 *  card 도 기준이 된다 (같은 그룹 이웃만 보는 targetFor 로는 늘 맨 앞 — 그룹 순서가 바뀌지 않았다) */
function groupTarget(next: Sim, ids: string[]): { id: string; after: boolean } | null {
  const i = next.order.indexOf(ids[0]!);
  const before = next.order.slice(0, i).filter((x) => !ids.includes(x)).at(-1);
  if (before !== undefined) return { id: before, after: true };
  const after = next.order.slice(i).find((x) => !ids.includes(x));
  return after !== undefined ? { id: after, after: false } : null;
}
/** card 목록의 target 을 그 덱 card 목록의 index 로 (addCard 용) */
function indexFor(target: { id: string; after: boolean } | null): number {
  const all = allRows();
  if (target === null) return 0;
  const i = all.findIndex((c) => c.id === target.id);
  return i < 0 ? all.length : i + (target.after ? 1 : 0);
}
async function onDrop(): Promise<void> {
  const d = drag.value;
  const next = sim.value;
  const inc = incoming.value;
  onDragEnd();
  if (inc && next) {
    // 탭·탐색기 끌기는 출처가 dragend 를 내지 못할 수 있다 (탭이 옮겨져 사라진다) — 본문 드롭 존과 같이 여기서 걷는다
    endEditorDrag();
    return dropIncoming(inc, next);
  }
  if (!d || !next) return;
  if (d.kind === 'group') {
    const ids = next.order.filter((x) => next.group.get(x) === d.name);
    moveCards(props.groupId, props.tab.id, ids, groupTarget(next, ids));
    return;
  }
  const card = allRows().find((c) => c.id === d.id);
  if (!card) return;
  const from = groupOf(card);
  const to = next.group.get(d.id) ?? null;
  const tmuxId = gidOf(card);
  if (to !== from && tmuxId !== null) {
    const choice = await confirm({
      message: to === null ? `Ungroup "${labelOf(card)}" from "${from}"?` : `Group "${labelOf(card)}" into "${to}"?`,
      detail: 'The terminal keeps running. Only its group changes.',
      confirmLabel: to === null ? 'Ungroup' : 'Group',
    });
    if (choice !== 'confirm') return;
  }
  moveCards(props.groupId, props.tab.id, [d.id], targetFor(next, [d.id]));
  if (to !== from && tmuxId !== null) {
    pendingGroup.value = { id: d.id, group: to };
    await groupListedTerminal(tmuxId, to).catch(onGroupError);
    pendingGroup.value = null;
  }
}
/** 목록 밖의 것을 이 덱으로 — 탐색기 경로는 새 card(이 덱에 이미 있으면 그 card 를 놓인 자리로 옮겨 보인다), 그룹 묶음은 자기 그룹
 *  그대로, card 하나(다른 card 바·탭 바)는 놓인 자리의 그룹을 따른다 (확인 없음: 터미널은 그대로 돌고 덱만 바뀐다) */
async function dropIncoming(inc: Incoming, next: Sim): Promise<void> {
  const target = inc.group !== null ? groupTarget(next, inc.ids) : targetFor(next, inc.ids);
  if (inc.from === null) {
    if (inc.cards.length > 0) {
      addCard(props.tab.id, toRaw(inc.cards[0]!) as Card, { groupId: props.groupId, index: indexFor(target) });
    } else {
      moveCards(props.groupId, props.tab.id, inc.ids, target);
      setActiveCard(props.groupId, props.tab.id, inc.ids[0]!);
    }
    return;
  }
  const card = inc.cards[0]!;
  const from = groupOf(card);
  const to = next.group.get(card.id) ?? null;
  const id = gidOf(card);
  moveCards(inc.from.groupId, inc.from.hostTabId, inc.ids, target, { groupId: props.groupId, hostTabId: props.tab.id });
  if (inc.group === null && to !== from && id !== null) {
    pendingGroup.value = { id: card.id, group: to };
    await groupListedTerminal(id, to).catch(onGroupError);
    pendingGroup.value = null;
  }
}

// 우클릭 메뉴 (ticket card-hierarchy) — 이름 변경·고정과 종료. 그룹 넣기·빼기는 드래그가 맡는다 (사용자 결정 2026-09-21).
// Rename 은 card 표시 이름이라 모든 card 가 받는다. 터미널 아닌 카드는 tmux 세션이 없어 git 인증·종료가 비활성. 메뉴를 빠뜨리면 웹에서
// 브라우저 기본 메뉴가 뜬다 (앱은 전역 억제, 사용자 지적 2026-09-21). Kill Terminal 은 그 세션 하나, Kill Deck 은 덱 통째 (카드가 둘 이상일 때만)
const renaming = ref<string | null>(null);
function onCardMenu(e: MouseEvent, card: Tab): void {
  e.preventDefault();
  const term = card.kind === 'terminal' ? card.term : null;
  const deck = deckOf();
  // 터미널 git 인증 모드 (ticket git-auth-link-toggle) — 세션 환경변수, 표시는 상태바 (배지 없음 — 사용자 결정 2026-09-24)
  const tmux = tmuxOf(card);
  const cur = tmux === null ? null : (terminalState.list.find((t) => t.id === tmux)?.gitAuth ?? 'allow');
  const gitAuthItem = (mode: GitAuthMode, label: string) => ({
    label: `Git Auth: ${label}`,
    enabled: tmux !== null,
    checked: cur === mode,
    run: () => tmux !== null && void gitAuthListedTerminal(tmux, mode).catch(onGroupError),
  });
  // 고정 — 보관소의 보존 card 만 (파일·폴더·비보존 card 는 보관소에 없어 값이 남지 않는다)
  const sid = card.kind === 'terminal' || card.kind === 'plugin' ? decks.sidOf(card) : undefined;
  const canPin = sid !== undefined && decks.store.cards.has(sid);
  const pinned = isPinned(card);
  openContextMenu(e.clientX, e.clientY, [
    ...backToParentItems(scope.ctx, card),
    { label: 'Rename', run: () => { renaming.value = card.id; } },
    { label: pinned ? 'Unpin' : 'Pin to Top', enabled: canPin, run: () => canPin && void decks.setPinned(sid, !pinned).catch((err: unknown) => notify('error', `Pin card: ${errText(err)}`)) },
    { separator: true },
    gitAuthItem('allow', 'Allow'), gitAuthItem('deny', 'Deny'), gitAuthItem('ask', 'Ask'),
    { separator: true },
    // 메인 창 고정 (ticket plugin-main-renderer) — 표시는 상태 표시줄. 서비스 카드도 그 서비스의 tmux 세션으로 (와이어 v48)
    ...pinMenuItems(scope.ctx.mainWindow, scope.ctx.mainWindow.unitOf(card)),
    { separator: true },
    { label: 'Kill Terminal', enabled: term !== null, run: () => term !== null && requestKillTerminal(term) },
    { label: 'Kill Deck', enabled: deck !== null && deckSize() > 1, run: () => deck !== null && void killDeckListed(deck).catch(onGroupError) },
  ]);
}
/** 이 탭의 덱 id — 보관소 덱 열쇠, 없으면 탭 자신이나 카드 중 tmux 세션이 있는 첫 것으로 (목록이 모르면 null) */
function deckOf(): string | null {
  if (props.tab.kind === 'deck' && props.tab.key !== undefined) return props.tab.key;
  for (const c of allRows()) {
    const id = tmuxOf(c);
    const info = id === null ? undefined : terminalState.list.find((t) => t.id === id);
    if (info) return info.deck;
  }
  return null;
}
function deckSize(): number {
  const deck = deckOf();
  const sd = deck === null ? undefined : decks.store.decks.get(deck);
  if (sd) return sd.cards.length;
  return deck === null ? 0 : terminalState.list.filter((t) => t.deck === deck).length;
}

// 목록 빈 곳 우클릭 (사용자 결정 2026-10-01) — 이 탭에 새 터미널 card. 행·그룹 헤더 위는 각자의 메뉴
function onListMenu(e: MouseEvent): void {
  if ((e.target as HTMLElement).closest('[data-card],[data-head]')) return;
  e.preventDefault();
  openContextMenu(e.clientX, e.clientY, [
    { label: 'New Terminal Card', keybinding: 'Alt+N', run: () => void scope.ctx.terminals.createTerminal({ groupId: props.groupId, host: props.tab.id }) },
  ]);
}

// 그룹 헤더의 메뉴 — 그룹 자체를 다룬다 (이름 변경·통째 해제). 구성원은 tmux 세션이라 한 번에 고쳐 목록 갱신은 한 번
const renamingGroup = ref<string | null>(null);
function membersOf(group: string): string[] {
  return allRows().filter((c) => groupOf(c) === group).map(gidOf).filter((id): id is string => id !== null);
}
function onGroupMenu(e: MouseEvent, group: string): void {
  e.preventDefault();
  openContextMenu(e.clientX, e.clientY, [
    { label: 'Rename Group…', run: () => { renamingGroup.value = group; } },
    { separator: true },
    { label: 'Ungroup All', run: () => void groupListedTerminals(membersOf(group), null).catch(onGroupError) },
  ]);
}
function commitGroupRename(group: string, name: string): void {
  renamingGroup.value = null;
  const next = name.trim();
  if (next !== group) void groupListedTerminals(membersOf(group), next).catch(onGroupError);
}
function onGroupError(e: unknown): void {
  notify('error', `Group card: ${errText(e)}`);
}
/** 이름 입력 시작 — 행 클릭이 세운 편집기 포커스 요청을 거둔다 (안 거두면 편집기가 입력창의 포커스를 가져가 blur 로 닫힌다) */
function startRename(card: Tab): void {
  editors.pendingFocus = false;
  renaming.value = card.id;
}
/** card 이름 변경 (행 더블클릭·Rename) — 표시 이름만, 빈 값은 기본 이름으로. single 에서 고치면 덱 이름과의 연동이 깨진다 (model/decks) */
function commitRename(card: Tab, name: string): void {
  renaming.value = null;
  if (name === cardLabel(card)) return; // 그대로 확정은 무동작 — 기본 이름이 표시 이름으로 굳지 않게
  void decks.renameCard(props.groupId, props.tab.id, card.id, name);
}
/** 행에 보이는 이름 — card 표시 이름 (없으면 기본 이름: 터미널은 tmux 세션 이름) */
function labelOf(c: Tab): string {
  return cardLabel(c);
}

// 카드 목록의 × (ticket card-hierarchy, 사용자 결정 2026-09-22) — 보존 card 는 확인창 뒤 보관소에서 제거(모든 자리에서 빠진다, 터미널은
// tmux 세션 종료), 비보존은 이 자리에서 바로 닫기 (ticket deck-card-model). single card 의 한 행은 그 탭 닫기
function onClose(card: Tab) {
  void decks.removeCard(props.groupId, props.tab.id, card.id);
}
</script>

<template>
  <div class="card-list" :class="{ dragging: drag !== null || incoming !== null }" @dragover="onDragOver" @dragleave="onDragLeave" @drop.prevent="void onDrop()" @contextmenu="onListMenu">
    <template v-for="row in rows" :key="row.kind === 'group' ? `g:${row.name}` : row.self ? '' : row.item.id">
      <div
        v-if="row.kind === 'group'"
        class="group-head"
        :class="{ lifted: row.lifted === true }"
        :title="row.name"
        :data-head="row.name"
        :draggable="renamingGroup !== row.name"
        @contextmenu="onGroupMenu($event, row.name)"
        @dragstart="onDragStart($event, { kind: 'group', name: row.name })"
        @dragend="onDragEnd"
      >
        <span class="codicon codicon-folder-library card-icon" />
        <InlineNameInput
          v-if="renamingGroup === row.name"
          :initial="row.name"
          :validate="(v: string) => (v.trim() === '' ? 'A group name must be provided.' : null)"
          @commit="(v: string) => commitGroupRename(row.name, v)"
          @cancel="renamingGroup = null"
        />
        <span v-else class="card-label">{{ row.name }}</span>
      </div>
      <div
        v-else
        class="card"
        :class="{ active: isActive(row.item), dirty: row.item.dirty, orphaned: editors.orphaned.has(row.item.path), grouped: row.group !== null, last: row.last === true, placeholder: row.placeholder === true, lifted: row.lifted === true }"
        :title="row.item.path || row.item.name"
        :data-card="row.item.id"
        :draggable="renaming !== row.item.id"
        @click="setActiveCard(groupId, tab.id, row.item.id)"
        @dblclick="startRename(row.item)"
        @mousedown.middle.prevent="onClose(row.item)"
        @contextmenu="onCardMenu($event, row.item)"
        @dragstart="onDragStart($event, { kind: 'card', id: row.item.id })"
        @dragend="onDragEnd"
      >
        <!-- 연결된 card 면 아이콘 오른쪽 아래에 사슬 (ticket card-link-drawer) -->
        <span class="icon-slot">
          <span v-if="row.item.kind === 'terminal'" class="codicon codicon-terminal card-icon" />
          <span v-else-if="row.item.kind === 'folder'" class="codicon codicon-folder card-icon" />
          <span v-else-if="row.item.kind === 'plugin'" class="codicon card-icon" :class="`codicon-${row.item.icon ?? 'package'}`" />
          <FileIcon v-else :name="iconName(row.item)" />
          <LinkMark :card="row.item" />
        </span>
        <InlineNameInput
          v-if="renaming === row.item.id"
          :initial="labelOf(row.item)"
          :validate="() => null"
          @commit="(v: string) => commitRename(row.item, v)"
          @cancel="renaming = null"
        />
        <span v-else class="card-label" :class="{ 'close-requested': row.item.closeRequested === true }">{{ labelOf(row.item) }}</span>
        <span v-if="row.pinned" class="codicon codicon-pinned card-pin" title="Pinned" />
        <span v-if="row.item.kind === 'plugin' && row.item.badge" class="card-badge">{{ row.item.badge }}</span>
        <TerminalBadge :inst="row.term !== undefined ? terminals.list.find((t) => t.id === row.term) : undefined" :dot="rowDot(row.item)" />
        <span class="card-close" :title="row.item.kind === 'terminal' ? 'Kill Terminal' : 'Close'" @click.stop="onClose(row.item)">
          <span class="codicon" :class="row.item.dirty ? 'codicon-circle-filled' : 'codicon-close'" />
        </span>
      </div>
    </template>
  </div>
</template>

<style scoped>
/* VS Code 터미널 패널의 오른쪽 탭 목록을 닮는다 — 고정 폭, 22px 행 */
.card-list {
  width: 160px;
  flex-shrink: 0;
  overflow-y: auto;
  border-left: 1px solid var(--vscode-editorGroup-border);
  background: var(--vscode-sideBar-background);
  color: var(--vscode-sideBar-foreground, var(--vscode-foreground));
  padding: 4px 0;
}
.card {
  display: flex;
  align-items: center;
  height: 22px;
  padding: 0 4px 0 8px;
  font-size: 13px;
  cursor: pointer;
  white-space: nowrap;
}
.card:hover {
  background: var(--vscode-list-hoverBackground);
}
/* 드래그 이동 (ticket card-hierarchy) — 끌리는 카드는 점선 자리표시자로 목록 안을 옮겨 다니고, 끌리는 그룹은 통째로 흐려진 채 옮겨 다닌다 */
.card-list.dragging .card:hover {
  background: inherit;
}
.card.placeholder {
  box-shadow: inset 0 0 0 1px var(--vscode-focusBorder, #007fd4);
  background: var(--vscode-list-dropBackground, rgba(0, 120, 212, 0.12));
}
.card.placeholder > * {
  visibility: hidden;
}
.card.lifted,
.group-head.lifted {
  opacity: 0.45;
}
.group-head {
  cursor: grab;
}
/* 그룹 (ticket card-hierarchy) — 헤더와 카드를 목록 폭 전체의 띠 하나로 묶는다: 위·아래 1px 선과 옅은 배경.
   들여쓰기는 없다 (행은 평평한 목록이라 띠 요소가 따로 없다 — 헤더가 윗선, 마지막 카드가 아랫선을 그린다). */
.group-head {
  display: flex;
  align-items: center;
  height: 20px;
  padding: 0 4px 0 8px;
  margin-top: 6px;
  border-top: 1px solid var(--vscode-editorGroup-border);
  background: rgba(128, 128, 128, 0.06);
  font-size: 11px;
  text-transform: uppercase;
  color: var(--vscode-descriptionForeground);
  white-space: nowrap;
}
.card.grouped {
  background: rgba(128, 128, 128, 0.06);
}
.card.grouped:hover {
  background: var(--vscode-list-hoverBackground);
}
.card.grouped.last {
  border-bottom: 1px solid var(--vscode-editorGroup-border);
  margin-bottom: 2px;
}
.card.active {
  background: var(--vscode-list-activeSelectionBackground);
  color: var(--vscode-list-activeSelectionForeground);
}
.card.orphaned .card-label {
  text-decoration: line-through;
}
.card-icon {
  margin-right: 6px;
  font-size: 14px;
}
.card :deep(.file-icon) {
  margin-right: 6px;
}
/* 플러그인 카드의 상태 배지 (ctx.setBadge, ticket plugin-views) */
.card-badge {
  margin-left: 4px;
  padding: 0 5px;
  border-radius: 8px;
  font-size: 10px;
  line-height: 15px;
  background: var(--vscode-badge-background);
  color: var(--vscode-badge-foreground);
}
/* 아이콘과 겹치는 연결 표시(LinkMark)의 자리 — 표시의 테두리는 행 바탕색 */
.icon-slot {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  --link-halo: var(--vscode-sideBar-background);
}
.card.active .icon-slot {
  --link-halo: var(--vscode-list-activeSelectionBackground);
}
.card-label {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* 고정 표시 (ticket card-group-demo-review) */
.card-pin {
  margin-left: 4px;
  font-size: 12px;
  opacity: 0.6;
}
/* 상태 점(7px)이 오른쪽 가장자리에 붙지 않게 — 행 높이 22px 에서 위·아래 여백(7.5px)과 같은 느낌 (사용자 지적 2026-09-23). × 가 보이면 그 앞으로 밀린다 */
.card :deep(.term-badge) {
  margin-right: 4px;
}
.card-close {
  display: none;
  width: 20px;
  height: 20px;
  align-items: center;
  justify-content: center;
  border-radius: 3px;
  font-size: 16px;
}
.card:hover .card-close,
.card.dirty .card-close {
  display: inline-flex;
}
.card-close:hover {
  background: var(--vscode-toolbar-hoverBackground);
}
</style>
