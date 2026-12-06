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
import PluginIcon from './PluginIcon.vue';
import { backToParentItems } from '../../model/cardDrawer';
import { cardDot } from '../../model/notifyFeed';
import { cardTree, groupNameError, inGroup, parentGroup, type Bundle, type GroupNode } from '../../model/cardGroup';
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

/** 표시 행 (ticket card-hierarchy·card-group-anonymous-nested) — 그룹 없는 것(탭 자신 포함)들, 그 뒤 그룹마다 헤더 + 그 그룹의 card + 안쪽
 *  그룹. 그룹은 보관소 card 의 group 경로(와이어 v62, `superlite group`)로만 정해지고 보관소에 없는 카드는 늘 그룹 없음. 아래 card 가 있는
 *  card(보관소 card 의 owner 가 그 card 인 것들)는 자기를 맨 위로 한 묶음으로 선다 — edges 가 그 테두리(바깥부터), fold 가 접는 열쇠다 */
type Edge = { first: boolean; last: boolean; inner: boolean; dest?: boolean };
type CardRow = {
  kind: 'card'; item: Tab; self: boolean; group: string | null; pinned: boolean; term?: number; last?: boolean; placeholder?: boolean; lifted?: boolean;
  /** 이름 있는 그룹의 깊이 (그룹 밖 0) */
  depth: number; edges: Edge[];
  /** 아래 card 가 있는 주인 — 접는 열쇠와 접혀 숨은 card 수 (펼쳐 있으면 0) */
  fold?: string; hidden: number;
};
type GroupRow = { kind: 'group'; path: string; name: string; depth: number; size: number; folded: boolean; last?: boolean; lifted?: boolean; dest?: boolean };
type Row = CardRow | GroupRow;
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

/** 주인 card (이 목록 안의 것) — 보관소 card 의 owner. 다른 덱에 있는 주인은 없는 것으로 */
function ownerOf(c: Tab): Tab | undefined {
  const id = gidOf(c);
  const owner = id === null ? undefined : decks.store.cards.get(id)?.owner;
  return owner ? listed().find((x) => gidOf(x) === owner) : undefined;
}
/** 주인이 될 수 있는 card 인가 — 보관소 card 만 (owner 는 보관소의 칸이다) */
function canOwn(c: Tab): boolean {
  const id = gidOf(c);
  return id !== null && decks.store.cards.has(id);
}
/** 이 목록의 card + 지금 끌려 들어와 있는 card */
function listed(): Tab[] {
  return incoming.value ? [...allRows(), ...incoming.value.cards] : allRows();
}
/** 접는 열쇠 — 이 창의 것이라 보관소에 적지 않는다 (decks.folded) */
const deckKey = (): string => (props.tab.kind === 'deck' && props.tab.key !== undefined ? props.tab.key : props.tab.id);
const foldKey = (kind: 'g' | 'c', id: string): string => `${deckKey()}\0${kind}:${id}`;
/** 묶음 테두리 한 겹의 자리 — 겹마다 3px 씩 안으로. 한 행에서 여러 겹이 함께 시작하거나 끝나면 안쪽 것을 2px 씩 더 들여 선이 겹치지 않게 */
function edgeStyle(row: CardRow, i: number): Record<string, string> {
  const outer = row.edges.slice(0, i);
  const e = row.edges[i]!;
  return {
    left: `${3 + Math.max(0, row.depth - 1) * 8 + i * 3}px`,
    right: `${3 + i * 3}px`,
    top: `${e.first ? 1 + 2 * outer.filter((x) => x.first).length : 0}px`,
    bottom: `${e.last ? 1 + 2 * outer.filter((x) => x.last).length : 0}px`,
  };
}
/** card 행의 들여쓰기 — 안쪽 그룹은 8px 씩, 묶음 안은 접기 화살표 자리 6px + 겹마다 3px. --ph-* 는 끄는 중 자리표시자의 좌우 끝
 *  (자기가 든 묶음의 테두리 안쪽에 그려 어느 단계에 놓이는지 보이게) */
function rowStyle(row: CardRow): Record<string, string> {
  const group = Math.max(0, row.depth - 1) * 8;
  const n = row.edges.length;
  return { paddingLeft: `${8 + group + (n > 0 ? 6 + n * 3 : 0)}px`, '--ph-left': `${2 + group + n * 3}px`, '--ph-right': `${2 + n * 3}px` };
}
function toggleFold(key: string): void {
  if (!decks.folded.delete(key)) decks.folded.add(key);
}

const rows = computed<Row[]>(() => {
  const all = listed();
  // 드래그 중엔 시뮬레이션(놓으면 될 순서·그룹·주인)을 그린다 — 자리표시자가 목록 안을 실제로 옮겨 다닌다 (사용자 결정 2026-09-22 C안)
  const src = sim.value;
  const ordered = src ? src.order.flatMap((id) => all.filter((c) => c.id === id)) : all;
  const pend = pendingSeat.value;
  const groupFn = (c: Tab): string | null => (src ? (src.group.get(c.id) ?? null) : pend?.id === c.id ? pend.group : groupOf(c));
  const byId = (id: string | null | undefined): Tab | undefined => (id ? all.find((c) => c.id === id) : undefined);
  const ownerFn = (c: Tab): Tab | undefined => (src ? byId(src.owner.get(c.id)) : pend?.id === c.id ? byId(pend.owner) : ownerOf(c));
  // 구역마다 고정된 card 가 앞 — 덱의 card 순서는 그대로 두고 여기서 가른다 (끄는 중의 자리표시자도 고정 구역 아래에 선다)
  const tree = cardTree(ordered, groupFn, ownerFn, isPinned);
  // 끄는 card 가 놓일 곳 — 주인 아래면 그 묶음의 테두리를, 그룹에 바로 들면 그 헤더를 강조한다 (겹친 경계에서 어느 단계인지 보이게)
  const moving = drag.value?.kind === 'card' ? byId(drag.value.id) : incoming.value?.group === null ? byId(incoming.value.ids[0]) : undefined;
  const destOwner = src && moving ? ownerFn(moving) : undefined;
  const destGroup = src && moving && destOwner === undefined ? groupFn(moving) : null;
  const out: Row[] = [];
  const bundle = (b: Bundle<Tab>, group: string | null, depth: number, outer: Edge[]): void => {
    const multi = b.size > 1;
    const sid = gidOf(b.card);
    const fold = multi && sid !== null ? foldKey('c', sid) : undefined;
    const folded = fold !== undefined && decks.folded.has(fold);
    const edges = multi ? [...outer, { first: false, last: false, inner: outer.length > 0, dest: b.card === destOwner }] : outer;
    const start = out.length;
    out.push({
      kind: 'card', item: b.card, self: b.card === props.tab, group, pinned: isPinned(b.card), term: b.card.kind === 'terminal' ? b.card.term : undefined,
      depth, edges: edges.map((e) => ({ ...e })), fold, hidden: folded ? b.size - 1 : 0,
    });
    if (!folded) for (const k of b.kids) bundle(k, group, depth, edges);
    if (multi) {
      (out[start] as CardRow).edges[outer.length]!.first = true;
      (out[out.length - 1] as CardRow).edges[outer.length]!.last = true;
    }
  };
  const group = (g: GroupNode<Tab>, depth: number): void => {
    const folded = decks.folded.has(foldKey('g', g.path));
    out.push({ kind: 'group', path: g.path, name: g.name, depth, size: g.size, folded, dest: g.path === destGroup });
    if (folded) return;
    for (const b of g.items) bundle(b, g.path, depth + 1, []);
    for (const sub of g.groups) group(sub, depth + 1);
  };
  for (const b of tree.items) bundle(b, null, 0, []);
  for (const g of tree.groups) {
    group(g, 0);
    out[out.length - 1]!.last = true;
  }
  const d = drag.value;
  const inc = incoming.value;
  const placed = d?.kind === 'card' ? [d.id] : inc !== null && inc.group === null ? inc.ids.slice(0, 1) : [];
  const lift = d?.kind === 'group' ? d.path : null;
  for (const r of out) {
    if (r.kind === 'card' && placed.includes(r.item.id)) r.placeholder = true;
    if (lift !== null && inGroup(r.kind === 'group' ? r.path : r.group, lift)) r.lifted = true;
    // 다른 card 바에서 오는 그룹은 옮겨 오는 card 와 그 헤더만 (같은 이름의 그룹이 이미 있으면 그리로 합쳐진다)
    if (inc !== null && inc.group !== null && ((r.kind === 'group' && inGroup(r.path, inc.group)) || (r.kind === 'card' && inc.ids.includes(r.item.id)))) r.lifted = true;
  }
  return out;
});

function iconName(t: Tab): string {
  return t.path.slice(t.path.lastIndexOf('/') + 1);
}
// 드래그 이동 (ticket card-hierarchy, 사용자 결정 2026-09-22 — 프로토타입 C "실시간 재배열") — 끄는 동안 자리표시자가 목록 안을
// 실제로 옮겨 다녀 놓기 전에 결과(순서·그룹)가 그대로 보인다. 카드는 카드 사이·그룹 헤더(그 그룹 맨 앞)·탭 행(그룹 밖 맨 앞)·
// 빈 아래쪽(마지막 절 끝)으로, 그룹 헤더를 끌면 그룹 통째로 다른 그룹 앞뒤로 간다 (그룹은 늘 그룹 밖 카드들 뒤). 놓을 때 그룹
// 소속이 바뀌면 확인창(Group/Ungroup — Move/Remove 는 삭제와 헷갈린다, 사용자 지적 2026-09-23)을 띄운다 — 순서만 바뀌는 건 묻지 않는다. 확인 뒤 목록 갱신이 올 때까지 새 자리를 pendingSeat 로 그린다.
// 드래그 상태는 이 목록 안에서만 쓰여 모듈 공용 editorDrag 를 건드리지 않는다 (탭 드롭 존과 무관). 덱의 card 하나는 같은 세션의 다른
// card 바로 끌어 그 덱으로 옮길 수 있다 (ticket deck-card-membership-events, 사용자 결정 2026-10-10 — 혼자인 card 도, 2026-10-11) — 출처는 tabDnd.cardDrag 로 나누고,
// 받는 목록이 같은 자리표시자 시뮬레이션을 그린다. 덱 간 이동은 그룹 확인을 묻지 않고 놓인 자리의 그룹을 따른다. 보관소 소속·순서는 덱
// 모델이 card.moved 를 듣고 맞춘다. 탭 바의 탭(card 가 한 장인 것)·탐색기 파일·폴더·다른 card 바의 그룹 묶음도 같은 시뮬레이션으로
// 받는다 (ticket deck-card-drag-add, 사용자 결정 2026-10-15)
//
// 묶음 (ticket card-group-anonymous-nested, 사용자 결정 2026-11-30): 행의 가운데(세로 30~70%)에 놓으면 그 card 의 아래로 들어가고, 위·아래
// 가장자리에 놓으면 그 card 와 같은 단계(같은 주인)에 선다. 아래 card 가 있는 주인의 아래 가장자리는 묶음의 맨 앞이다. 주인은 늘 묶음의 맨
// 위라 끌어서 주인을 바꿀 수 없고, 주인을 옮기면 아래 card 가 따라간다 (다른 덱으로도). 주인이 바뀌는 놓기도 그룹처럼 확인창을 거친다.
// order·group·owner 의 열쇠는 card 의 탭 id
type Sim = { order: string[]; group: Map<string, string | null>; owner: Map<string, string | null> };
const drag = ref<{ kind: 'card'; id: string } | { kind: 'group'; path: string } | null>(null);
const sim = ref<Sim | null>(null);
/** 목록 밖에서 끌려 와 이 목록 위에 있는 것 — 다른 card 바의 card·그룹 묶음, 탭 바의 탭, 탐색기 파일·폴더. ids 는 놓일 card, cards 는
 *  새로 그릴 행(이 덱에 이미 있는 파일·폴더면 비고 그 card 를 옮긴다), from 은 옮겨 올 출처 덱(null 이면 새 card), group 은 그룹 묶음의
 *  이름, path 는 탐색기 경로. shallowRef — 새 card 객체를 반응형으로 감싸지 않는다 */
type Incoming = { ids: string[]; cards: Tab[]; from: { groupId: number; hostTabId: string } | null; group: string | null; path?: string };
const incoming = shallowRef<Incoming | null>(null);
const pendingSeat = ref<{ id: string; group: string | null; owner: string | null } | null>(null);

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
  return { order: all.map((c) => c.id), group: new Map(all.map((c) => [c.id, groupOf(c)])), owner: new Map(all.map((c) => [c.id, ownerOf(c)?.id ?? null])) };
}
/** 시뮬레이션에서 id 의 아래 card 전부 (아래의 아래까지) */
function below(cur: Sim, id: string): string[] {
  const kids = cur.order.filter((x) => cur.owner.get(x) === id);
  return kids.flatMap((k) => [k, ...below(cur, k)]);
}
function onDragStart(e: DragEvent, d: NonNullable<typeof drag.value>): void {
  drag.value = d;
  sim.value = simFromProps();
  // single card(그룹 탭 자신)도 — 다른 card 바에 놓으면 그 덱의 card 가 되고, 탭 바에 놓으면 탭이 옮겨진다
  const card = d.kind === 'card' ? cardsOf(props.tab).find((c) => c.id === d.id) : undefined;
  // markRaw — reactive 안에 넣으면 ctx 가 프록시로 돌아와 받는 쪽의 같은 세션 비교가 어긋난다
  // 고정된 card 는 출처를 나누지 않는다 — 다른 card 바·탭 바가 받지 못한다
  const kids = card ? below(sim.value, card.id).flatMap((id) => cardsOf(props.tab).filter((c) => c.id === id)) : [];
  if (card && !isPinned(card)) cardDrag.src = markRaw({ ctx: scope.ctx, groupId: props.groupId, hostTabId: props.tab.id, card, kids });
  if (d.kind === 'group') cardDrag.group = markRaw({ ctx: scope.ctx, groupId: props.groupId, hostTabId: props.tab.id, name: d.path, cards: cardsOf(props.tab).filter((c) => inGroup(groupOf(c), d.path)) });
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData(DND_CARD, d.kind === 'card' ? d.id : `group:${d.path}`); // 데이터가 없으면 일부 브라우저가 드래그를 시작하지 않는다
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
/** 포인터 아래 행 — 카드(id)·그룹 헤더(경로)·없음(빈 아래쪽). after 는 아래 절반, into 는 카드 행의 가운데(그 card 의 아래로) */
function hit(e: DragEvent): { card?: string; head?: string; top?: true; after: boolean; into?: boolean; x?: number } | null {
  const el = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-card],[data-head]');
  if (!el) {
    // 행 밖 — 첫 행보다 위(목록 위 여백)면 맨 앞, 아니면 빈 아래쪽
    const first = (e.currentTarget as HTMLElement).querySelector('[data-card],[data-head]');
    return first && e.clientY < first.getBoundingClientRect().top ? { top: true, after: false } : null;
  }
  const r = el.getBoundingClientRect();
  const after = e.clientY > r.top + r.height / 2;
  if (el.dataset.head !== undefined) return { head: el.dataset.head, after };
  const y = (e.clientY - r.top) / r.height;
  return { card: el.dataset.card, after, into: y > 0.3 && y < 0.7, x: e.clientX - (e.currentTarget as HTMLElement).getBoundingClientRect().left };
}
function onDragOver(e: DragEvent): void {
  const d = drag.value;
  const cur = sim.value;
  if (!d) return onIncomingOver(e);
  if (!cur) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
  let h = hit(e);
  const card = d.kind === 'card' ? allRows().find((c) => c.id === d.id) : undefined;
  if (card && isPinned(card)) {
    // 고정된 card — 같은 구역(같은 그룹·같은 주인)의 고정된 card 위에서만 자리를 바꾼다
    const overId = h?.card;
    const over = overId !== undefined ? allRows().find((c) => c.id === overId) : undefined;
    if (!h || !over || !isPinned(over) || groupOf(over) !== groupOf(card) || ownerOf(over) !== ownerOf(card)) return;
    h = { card: over.id, after: h.after };
  }
  const next = d.kind === 'card' ? simCard(cur, d.id, h, card !== undefined && groupable(card)) : simGroup(cur, d.path, h);
  if (next && !sameSim(cur, next)) setSim(next, d.kind === 'card' ? d.id : null);
}
/** 시뮬레이션을 바꾼다 — 놓일 card 가 접힌 묶음·그룹 안으로 들어가면 그것을 편다 (자리표시자가 보이게) */
function setSim(next: Sim, id: string | null): void {
  sim.value = next;
  if (id === null) return;
  for (let o = next.owner.get(id); o; o = next.owner.get(o)) {
    const sid = listed().flatMap((c) => (c.id === o ? [gidOf(c)] : []))[0];
    if (sid) decks.folded.delete(foldKey('c', sid));
  }
  for (let g = next.group.get(id) ?? null; g !== null; g = parentGroup(g)) decks.folded.delete(foldKey('g', g));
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
    const cards = [src.card, ...src.kids];
    if (src.ctx !== scope.ctx || src.hostTabId === props.tab.id || !cards.every(accepts)) return null;
    return { ids: cards.map((c) => c.id), cards, from: { groupId: src.groupId, hostTabId: src.hostTabId }, group: null };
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
    next = simGroup(withIncoming(sim.value ?? simFromProps(), inc), inc.group, h) ?? (sim.value === null ? withIncoming(simFromProps(), inc) : null);
  } else {
    const id = inc.ids[0]!;
    // 아래 card 는 주인(ids[0])과 함께 들어와 있다 — 자리는 주인 하나로 정한다
    const base = withIncoming(sim.value ?? simFromProps(), { ...inc, ids: inc.ids.slice(1), cards: inc.cards.slice(1) });
    const g = inc.cards.length > 0 && groupable(inc.cards[0]!);
    // 이 덱에 이미 있는 파일·폴더는 처음엔 제자리
    next = simCard(base, id, h, g) ?? (sim.value === null ? (inc.cards.length === 0 ? base : simCard(base, id, null, g)) : null);
  }
  if (next && !(sim.value && sameSim(sim.value, next))) setSim(next, inc.group === null ? inc.ids[0]! : null);
}
/** 끌려 들어온 card 들을 시뮬레이션 끝에 더한다 (이미 있으면 그대로) — 그룹·주인은 그 card 의 지금 값 */
function withIncoming(cur: Sim, inc: Incoming): Sim {
  const add = inc.cards.filter((c) => !cur.order.includes(c.id));
  if (add.length === 0) return cur;
  return {
    order: [...cur.order, ...add.map((c) => c.id)],
    group: new Map([...cur.group, ...add.map((c) => [c.id, groupOf(c)] as const)]),
    owner: new Map([...cur.owner, ...add.map((c) => [c.id, ownerOf(c)?.id ?? null] as const)]),
  };
}
function sameSim(a: Sim, b: Sim): boolean {
  return a.order.join('\0') === b.order.join('\0') && a.order.every((id) => a.group.get(id) === b.group.get(id) && (a.owner.get(id) ?? null) === (b.owner.get(id) ?? null));
}
/** 겹친 묶음의 끝에서 한 단계 바깥을 고르는 가로 폭 (px) — 목록 왼쪽 끝에서부터 */
const PULL_STEP = 20;
/** 카드 하나를 놓일 자리로 — 놓인 행의 가운데면 그 card 의 아래로, 가장자리면 그 card 와 같은 단계로. 그룹에 들 수 없는 card(groupable
 *  아님)는 그 자리의 그룹·주인과 무관하게 그룹 밖. 자기 아래 card 위에는 놓을 수 없다. 아래 card 들은 그룹만 따라 고친다 */
function simCard(cur: Sim, id: string, h: ReturnType<typeof hit>, groupable: boolean): Sim | null {
  if (h?.card === id) return null;
  const mine = below(cur, id);
  if (h?.card !== undefined && mine.includes(h.card)) return null;
  const order = cur.order.filter((x) => x !== id);
  const group = new Map(cur.group);
  const owner = new Map(cur.owner);
  let at: number;
  let g: string | null;
  let o: string | null = null;
  if (h?.card !== undefined) {
    const x = h.card;
    const i = order.indexOf(x);
    if (i < 0) return null;
    g = group.get(x) ?? null;
    const target = listed().find((c) => c.id === x);
    const hasKids = order.some((k) => owner.get(k) === x);
    const sid = target ? gidOf(target) : null;
    const open = sid === null || !decks.folded.has(foldKey('c', sid));
    if (groupable && target !== undefined && canOwn(target) && (h.into === true || (h.after && hasKids && open))) {
      o = x;
      at = i + 1;
    } else {
      o = owner.get(x) ?? null;
      at = i + (h.after ? 1 : 0);
      if (h.after && groupable) {
        // 여러 묶음이 이 행에서 함께 끝난다 — 아래 가장자리가 어느 단계인지는 포인터의 가로 자리로 고른다: 오른쪽은 가장 안쪽(이 card 와
        // 같은 단계), 왼쪽으로 PULL_STEP 씩 갈수록 한 단계 바깥 (사용자 지적 2026-11-30 — 겹친 경계에서 놓일 곳이 분명하지 않았다)
        const lastKid = (owner_: string): string | undefined => {
          const kids = order.flatMap((k) => (owner.get(k) === owner_ ? listed().filter((c) => c.id === k) : []));
          return [...kids.filter(isPinned), ...kids.filter((c) => !isPinned(c))].at(-1)?.id;
        };
        let ends = 0;
        for (let c = x, up = o; up !== null && lastKid(up) === c; c = up, up = owner.get(up) ?? null) ends++;
        const pull = Math.max(0, ends - Math.floor((h.x ?? Infinity) / PULL_STEP));
        for (let k = 0; k < pull && o !== null; k++) o = owner.get(o) ?? null;
      }
    }
  } else if (h?.head !== undefined) {
    // 헤더 아래 절반은 그 그룹 맨 앞, 위 절반은 헤더 윗선 너머 — 앞 구역의 끝(첫 그룹이면 그룹 밖). 그룹 밖 카드가 없을 때
    // 드래그로 그룹을 빠져나오는 길이다 (사용자 결정 2026-09-23: 별도 놓을 자리 없이 위로 끌어 뺀다). 안쪽 그룹의 헤더 위 절반은 바깥 그룹
    const head = h.head;
    const i = order.findIndex((x) => inGroup(group.get(x) ?? null, head));
    at = i < 0 ? order.length : i;
    g = h.after ? head : (parentGroup(head) ?? (at > 0 ? (group.get(order[at - 1]!) ?? null) : null));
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
  owner.set(id, groupable ? o : null);
  for (const k of mine) group.set(k, groupable ? g : null);
  return { order, group, owner };
}
/** 그룹 통째를 같은 단계의 다른 그룹 앞뒤로 — 그 그룹의 헤더에 놓으면 앞, 그 그룹 안(카드·안쪽 그룹)에 놓으면 뒤. 그룹 밖 행에는 놓을 수 없다.
 *  순서만 바뀐다 (그룹을 다른 그룹 안으로 넣는 것은 이름 변경·`superlite group` 이 한다) */
function simGroup(cur: Sim, path: string, h: ReturnType<typeof hit>): Sim | null {
  if (h?.top) return null;
  const g = (x: string): string | null => cur.group.get(x) ?? null;
  const parent = parentGroup(path);
  let target = h?.head ?? (h?.card !== undefined ? g(h.card) : null);
  while (target !== null && parentGroup(target) !== parent) target = parentGroup(target);
  if (target === null || target === path) return null;
  const t = target;
  const members = cur.order.filter((x) => inGroup(g(x), path));
  const rest = cur.order.filter((x) => !inGroup(g(x), path));
  const idx = h?.head === t ? rest.findIndex((x) => inGroup(g(x), t)) : rest.length - [...rest].reverse().findIndex((x) => inGroup(g(x), t));
  rest.splice(idx, 0, ...members);
  return { order: rest, group: cur.group, owner: cur.owner };
}
/** 시뮬레이션 순서에서 카드(들)의 자리를 editors.moveCards 의 target 으로 — 같은 구역(같은 그룹·같은 주인)의 바로 앞 카드 뒤, 없으면 바로 뒤
 *  카드 앞, 그것도 없으면 주인 바로 뒤(주인이 없으면 맨 앞) */
function targetFor(next: Sim, ids: string[]): { id: string; after: boolean } | null {
  const g = next.group.get(ids[0]!) ?? null;
  const o = next.owner.get(ids[0]!) ?? null;
  const same = (x: string): boolean => (next.group.get(x) ?? null) === g && (next.owner.get(x) ?? null) === o;
  const i = next.order.indexOf(ids[0]!);
  for (let k = i - 1; k >= 0; k--) {
    const x = next.order[k]!;
    if (ids.includes(x)) continue;
    if (same(x)) return { id: x, after: true };
  }
  for (let k = i + 1; k < next.order.length; k++) {
    const x = next.order[k]!;
    if (ids.includes(x)) continue;
    if (same(x)) return { id: x, after: false };
  }
  return o !== null ? { id: o, after: true } : null;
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
    const ids = next.order.filter((x) => inGroup(next.group.get(x) ?? null, d.path));
    moveCards(props.groupId, props.tab.id, ids, groupTarget(next, ids));
    return;
  }
  const card = allRows().find((c) => c.id === d.id);
  if (!card) return;
  const from: Seat = { group: groupOf(card), owner: ownerOf(card)?.id ?? null };
  const to: Seat = { group: next.group.get(d.id) ?? null, owner: next.owner.get(d.id) ?? null };
  const sid = gidOf(card);
  const changed = sid !== null && (to.group !== from.group || to.owner !== from.owner);
  if (changed && (await confirm(seatQuestion(card, from, to))) !== 'confirm') return;
  moveCards(props.groupId, props.tab.id, [d.id], targetFor(next, [d.id]));
  if (changed) await applySeat(card.id, sid, from, to);
}
/** card 의 자리 — 그룹 경로와 주인(탭 id) */
type Seat = { group: string | null; owner: string | null };
/** 자리가 바뀌는 놓기의 확인창 — 주인이 바뀌면 Nest·Unnest, 그룹만 바뀌면 Group·Ungroup (Move/Remove 는 삭제와 헷갈린다) */
function seatQuestion(card: Tab, from: Seat, to: Seat): { message: string; detail: string; confirmLabel: string } {
  const name = (id: string | null): string => labelOf(listed().find((c) => c.id === id) ?? card);
  const detail = 'The card keeps running. Only its place in the list changes.';
  if (to.owner !== null && to.owner !== from.owner) return { message: `Nest "${labelOf(card)}" under "${name(to.owner)}"?`, detail, confirmLabel: 'Nest' };
  if (from.owner !== null && to.group === from.group) return { message: `Take "${labelOf(card)}" out from under "${name(from.owner)}"?`, detail, confirmLabel: 'Unnest' };
  return to.group === null
    ? { message: `Ungroup "${labelOf(card)}" from "${from.group}"?`, detail, confirmLabel: 'Ungroup' }
    : { message: `Group "${labelOf(card)}" into "${to.group}"?`, detail, confirmLabel: 'Group' };
}
/** 놓인 자리를 보관소에 — 주인이 있으면 그 아래로(그룹은 주인의 것이 된다), 없으면 그룹을 고치거나(주인에게서 떨어진다) 떼어 내기만.
 *  목록 갱신이 올 때까지 새 자리를 pendingSeat 로 그린다 */
async function applySeat(tabId: string, sid: string, from: Seat, to: Seat): Promise<void> {
  const ownerSid = to.owner === null ? null : (listed().flatMap((c) => (c.id === to.owner ? [gidOf(c)] : []))[0] ?? null);
  pendingSeat.value = { id: tabId, ...to };
  try {
    if (ownerSid !== null) await decks.setOwner(sid, ownerSid);
    else if (to.group !== from.group) await groupListedTerminal(sid, to.group);
    else await decks.setOwner(sid, null);
  } catch (e) {
    onGroupError(e);
  }
  pendingSeat.value = null;
}
/** 목록 밖의 것을 이 덱으로 — 탐색기 경로는 새 card(이 덱에 이미 있으면 그 card 를 놓인 자리로 옮겨 보인다), 그룹 묶음은 자기 그룹
 *  그대로, card 하나(다른 card 바·탭 바)는 놓인 자리의 그룹·주인을 따르고 자기 아래 card 를 데리고 온다 (확인 없음: 터미널은 그대로 돌고
 *  덱만 바뀐다) */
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
  const sid = gidOf(card);
  // 떠나온 덱의 주인은 이 목록에 없다 — 주인이 있었는지는 보관소 값으로 본다 (있었으면 여기서 떨어지거나 새 주인을 얻는다)
  const had = sid !== null && !!decks.store.cards.get(sid)?.owner;
  const from: Seat = { group: groupOf(card), owner: had ? '' : null };
  const to: Seat = { group: next.group.get(card.id) ?? null, owner: next.owner.get(card.id) ?? null };
  moveCards(inc.from.groupId, inc.from.hostTabId, inc.ids, target, { groupId: props.groupId, hostTabId: props.tab.id });
  if (inc.group === null && sid !== null && (to.group !== from.group || to.owner !== from.owner)) await applySeat(card.id, sid, from, to);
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
  const owner = ownerOf(card);
  openContextMenu(e.clientX, e.clientY, [
    ...backToParentItems(scope.ctx, card),
    { label: 'Rename', icon: 'edit', run: () => { renaming.value = card.id; } },
    { label: pinned ? 'Unpin' : 'Pin to Top', icon: pinned ? 'unpin' : 'pin', enabled: canPin, run: () => canPin && void decks.setPinned(sid, !pinned).catch((err: unknown) => notify('error', `Pin card: ${errText(err)}`)) },
    // 묶음에서 빼기 — 한 단계 위로 (주인의 주인 아래, 없으면 묶음 밖). 넣는 것은 끌기·`superlite nest`
    ...(owner !== undefined && canPin ? [{ label: 'Unnest', icon: 'list-flat', run: () => void decks.setOwner(sid, decks.store.cards.get(gidOf(owner) ?? '')?.owner ?? null).catch(onGroupError) }] : []),
    { separator: true },
    gitAuthItem('allow', 'Allow'), gitAuthItem('deny', 'Deny'), gitAuthItem('ask', 'Ask'),
    { separator: true },
    // 메인 창 고정 (ticket plugin-main-renderer) — 표시는 상태 표시줄. 서비스 카드도 그 서비스의 tmux 세션으로 (와이어 v48)
    ...pinMenuItems(scope.ctx.mainWindow, scope.ctx.mainWindow.unitOf(card)),
    { separator: true },
    { label: 'Kill Terminal', icon: 'close', enabled: term !== null, run: () => term !== null && requestKillTerminal(term) },
    { label: 'Kill Deck', icon: 'close', enabled: deck !== null && deckSize() > 1, run: () => deck !== null && void killDeckListed(deck).catch(onGroupError) },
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
    { label: 'New Terminal Card', icon: 'terminal', keybinding: 'Alt+N', run: () => void scope.ctx.terminals.createTerminal({ groupId: props.groupId, host: props.tab.id }) },
  ]);
}

// 그룹 헤더의 메뉴 — 그룹 자체를 다룬다 (이름 변경·통째 해제). 구성원은 tmux 세션이라 한 번에 고쳐 목록 갱신은 한 번
const renamingGroup = ref<string | null>(null);
/** 그룹(경로)의 구성원을 다른 경로로 옮길 목록 — 안쪽 그룹의 구성원은 남은 경로를 붙여서. 주인이 있는 card 는 뺀다 (주인을 따라간다 —
 *  따로 고치면 그 사이 주인과 그룹이 달라 묶음에서 떨어진다) */
function regroup(path: string, to: string | null): { id: string; group: string | null }[] {
  return allRows().flatMap((c) => {
    const g = groupOf(c);
    const id = gidOf(c);
    if (id === null || !inGroup(g, path) || ownerOf(c) !== undefined) return [];
    const rest = g!.slice(path.length + 1);
    return [{ id, group: to === null ? (rest === '' ? null : rest) : rest === '' ? to : `${to}/${rest}` }];
  });
}
function onGroupMenu(e: MouseEvent, path: string): void {
  e.preventDefault();
  openContextMenu(e.clientX, e.clientY, [
    { label: 'Rename Group…', icon: 'edit', run: () => { renamingGroup.value = path; } },
    { separator: true },
    // 이 단계만 푼다 — 구성원과 안쪽 그룹은 한 단계 위로
    { label: 'Ungroup All', icon: 'list-flat', run: () => void groupListedTerminals(regroup(path, parentGroup(path))).catch(onGroupError) },
  ]);
}
function commitGroupRename(path: string, name: string): void {
  renamingGroup.value = null;
  const next = name.trim();
  const parent = parentGroup(path);
  const to = parent === null ? next : `${parent}/${next}`;
  if (to !== path) void groupListedTerminals(regroup(path, to)).catch(onGroupError);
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
    <template v-for="row in rows" :key="row.kind === 'group' ? `g:${row.path}` : row.self ? '' : row.item.id">
      <div
        v-if="row.kind === 'group'"
        class="group-head"
        :class="{ lifted: row.lifted === true, inner: row.depth > 0, last: row.last === true, dest: row.dest === true }"
        :style="{ paddingLeft: `${4 + row.depth * 8}px` }"
        :title="row.path"
        :data-head="row.path"
        :draggable="renamingGroup !== row.path"
        @contextmenu="onGroupMenu($event, row.path)"
        @dragstart="onDragStart($event, { kind: 'group', path: row.path })"
        @dragend="onDragEnd"
      >
        <span class="codicon fold" :class="row.folded ? 'codicon-chevron-right' : 'codicon-chevron-down'" :title="row.folded ? 'Expand' : 'Collapse'" @click.stop="toggleFold(foldKey('g', row.path))" />
        <InlineNameInput
          v-if="renamingGroup === row.path"
          :initial="row.name"
          :validate="groupNameError"
          @commit="(v: string) => commitGroupRename(row.path, v)"
          @cancel="renamingGroup = null"
        />
        <span v-else class="card-label">{{ row.name }}</span>
        <span v-if="row.folded" class="fold-count">{{ row.size }}</span>
      </div>
      <div
        v-else
        class="card"
        :class="{ active: isActive(row.item), dirty: row.item.dirty, orphaned: editors.orphaned.has(row.item.path), grouped: row.group !== null, last: row.last === true, placeholder: row.placeholder === true, lifted: row.lifted === true }"
        :style="rowStyle(row)"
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
        <!-- 묶음의 테두리 (바깥부터) — 행마다 좌우 선을 잇고 첫 행이 윗선, 끝 행이 아랫선을 그린다. 안쪽 묶음은 점선 -->
        <span
          v-for="(e, i) in row.edges"
          :key="i"
          class="edge"
          :class="{ first: e.first, last: e.last, inner: e.inner, dest: e.dest === true }"
          :style="edgeStyle(row, i)"
        />
        <!-- 아래 card 가 있는 주인 — 묶음 접기 -->
        <span
          v-if="row.fold !== undefined"
          class="codicon fold bundle-fold"
          :class="row.hidden > 0 ? 'codicon-chevron-right' : 'codicon-chevron-down'"
          :style="{ left: `${4 + Math.max(0, row.depth - 1) * 8 + (row.edges.length - 1) * 3}px` }"
          :title="row.hidden > 0 ? 'Expand' : 'Collapse'"
          @click.stop="toggleFold(row.fold)"
          @dblclick.stop
        />
        <!-- 연결된 card 면 아이콘 오른쪽 아래에 사슬 (ticket card-link-drawer) -->
        <span class="icon-slot">
          <span v-if="row.item.kind === 'terminal'" class="codicon codicon-terminal card-icon" />
          <span v-else-if="row.item.kind === 'folder'" class="codicon codicon-folder card-icon" />
          <PluginIcon v-else-if="row.item.kind === 'plugin'" class="card-icon" :plugin-id="row.item.pluginId" :icon="row.item.icon" />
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
        <span v-if="row.hidden > 0" class="fold-count">+{{ row.hidden }}</span>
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
  position: relative;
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
.card.placeholder,
.card.placeholder.active {
  background: none;
}
.card.placeholder::before {
  content: '';
  position: absolute;
  top: 2px;
  bottom: 2px;
  left: var(--ph-left);
  right: var(--ph-right);
  border-radius: 2px;
  box-shadow: inset 0 0 0 1px var(--vscode-focusBorder, #007fd4);
  background: var(--vscode-list-dropBackground, rgba(0, 120, 212, 0.12));
}
/* 자리표시자는 내용만 숨긴다 — 묶음의 테두리는 남아 자기가 든 묶음 안에 서 보인다 */
.card.placeholder > :not(.edge) {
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
.card.grouped.last,
.group-head.last {
  border-bottom: 1px solid var(--vscode-editorGroup-border);
  margin-bottom: 2px;
}
/* 안쪽 그룹의 헤더 — 바깥 그룹의 띠 안에 선다 (윗선·간격 없이 들여쓰기만) */
.group-head.inner {
  margin-top: 0;
  border-top: 0;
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
/* 그룹·묶음 접기 (ticket card-group-anonymous-nested) — 접으면 그룹은 이름과 card 수만, 묶음은 주인 card 와 +N 만 남는다 */
.fold {
  flex-shrink: 0;
  width: 12px;
  font-size: 11px;
  opacity: 0.7;
  cursor: pointer;
}
.fold:hover {
  opacity: 1;
}
.group-head .fold {
  margin-right: 4px;
}
.bundle-fold {
  position: absolute;
  top: 5px;
}
.fold-count {
  margin-left: 4px;
  font-size: 11px;
  opacity: 0.6;
}
/* 묶음의 테두리 (사용자 결정 2026-11-30 — 바깥 실선, 안쪽 점선). 행은 평평한 목록이라 행마다 좌우 선을 긋고 첫·끝 행이 닫는다 */
.edge {
  position: absolute;
  border: 0 solid color-mix(in srgb, var(--vscode-foreground) 24%, transparent);
  border-left-width: 1px;
  border-right-width: 1px;
  pointer-events: none;
}
.edge.inner {
  border-style: dashed;
}
/* 끄는 card 가 놓일 묶음·그룹 */
.edge.dest {
  border-style: solid;
  border-color: var(--vscode-focusBorder, #007fd4);
}
.group-head.dest {
  color: var(--vscode-focusBorder, #007fd4);
  box-shadow: inset 2px 0 0 var(--vscode-focusBorder, #007fd4);
}
.edge.first {
  border-top-width: 1px;
  border-top-left-radius: 3px;
  border-top-right-radius: 3px;
}
.edge.last {
  border-bottom-width: 1px;
  border-bottom-left-radius: 3px;
  border-bottom-right-radius: 3px;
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
