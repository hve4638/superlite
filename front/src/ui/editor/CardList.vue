<script setup lang="ts">
import { computed, ref } from 'vue';
import type { Tab } from '../../model/editors';
import type { GitAuthMode } from '../../backend/types';
import { openContextMenu } from '../../model/workbench';
import { useSessionScope } from './sessionScope';
import { confirm } from '../../model/dialog';
import { errText, notify } from '../../model/notifications';
import FileIcon from '../widgets/FileIcon.vue';
import InlineNameInput from '../widgets/InlineNameInput.vue';
import TerminalBadge from './TerminalBadge.vue';

// 카드가 있는 탭의 오른쪽 세로 목록 (ticket terminal-tab-panes) — 덱 탭(사용자 결정 2026-09-23: 한 탭 = 덱 하나)은 카드만 행이고
// 전부 동등하다 (끌기·그룹·종료). 보통 탭(파일·폴더 탭의 카드)은 옛 규칙대로 탭 자신이 첫 행이다. 카드 추가 진입점은 팔레트뿐(Tab: New Terminal Card) — 여기엔 선택·종료만
// 있다. 카드는 덱에 종속돼 (ticket card-hierarchy) 목록에서 빼면 곧 그 tmux 세션 종료다 — detach 로 사이드바에 유령처럼 남지 않는다.
// 탭 자리의 터미널을 죽이면 남은 카드 하나가 탭이 된다 (editors.promoteCard)
const props = defineProps<{ tab: Tab & { cards: NonNullable<Tab['cards']> }; groupId: number }>();
// 자기 세션의 editors·terminals (ticket session-tab-editor-persist)
const scope = useSessionScope();
const { editors, moveCards, setActiveCard } = scope.ctx.editors;
const decks = scope.ctx.decks;
const {
  terminals, state: terminalState, groupListed: groupListedTerminal, groupListedMany: groupListedTerminals, killDeck: killDeckListed,
  renameListed: renameListedTerminal, requestKill: requestKillTerminal, gitAuthListed: gitAuthListedTerminal,
} = scope.ctx.terminals;
const instanceDot = (id: number) => scope.ctx.terminals.agent.dotOfInstance(id);

/** 표시 행 (ticket card-hierarchy) — 그룹 없는 것(탭 자신 포함)들, 그 뒤 그룹마다 헤더 + 그 그룹의 터미널 카드(탭 자신 포함). 그룹은
 *  tmux 세션의 group(와이어 v28, `superlite group`)으로만 정해지고 터미널 아닌 카드는 늘 그룹 없음. 부모·자식 관계는 없다 */
type Row =
  | { kind: 'card'; item: Tab; self: boolean; group: string | null; term?: number; last?: boolean; placeholder?: boolean; lifted?: boolean }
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
function groupOf(c: Tab): string | null {
  const id = gidOf(c);
  if (id === null) return null;
  const sc = decks.store.cards.get(id);
  return sc ? sc.group : (terminalState.list.find((t) => t.id === id)?.group ?? null);
}

const rows = computed<Row[]>(() => {
  const card = (item: Tab, group: string | null): Row => ({ kind: 'card', item, self: item === props.tab, group, term: item.kind === 'terminal' ? item.term : undefined });
  const all = allRows();
  // 드래그 중엔 시뮬레이션(놓으면 될 순서·그룹)을 그린다 — 자리표시자가 목록 안을 실제로 옮겨 다닌다 (사용자 결정 2026-09-22 C안)
  const src = sim.value;
  const ordered = src ? src.order.flatMap((id) => all.filter((c) => c.id === id)) : all;
  const groupFn = (c: Tab): string | null => (src ? (src.group.get(c.id) ?? null) : pendingGroup.value?.id === c.id ? pendingGroup.value.group : groupOf(c));
  const out: Row[] = [];
  const groups = new Map<string, Tab[]>();
  for (const c of ordered) {
    const g = groupFn(c);
    if (g === null) out.push(card(c, null));
    else groups.set(g, [...(groups.get(g) ?? []), c]);
  }
  for (const [name, cards] of groups) {
    out.push({ kind: 'group', name });
    for (const c of cards) out.push(card(c, name));
    out[out.length - 1] = { ...(out[out.length - 1] as Extract<Row, { kind: 'card' }>), last: true };
  }
  const d = drag.value;
  if (d?.kind === 'card') for (const r of out) if (r.kind === 'card' && r.item.id === d.id) r.placeholder = true;
  if (d?.kind === 'group') for (const r of out) if ((r.kind === 'group' && r.name === d.name) || (r.kind === 'card' && r.group === d.name)) r.lifted = true;
  return out;
});

function iconName(t: Tab): string {
  return t.path.slice(t.path.lastIndexOf('/') + 1);
}
// 드래그 이동 (ticket card-hierarchy, 사용자 결정 2026-09-22 — 프로토타입 C "실시간 재배열") — 끄는 동안 자리표시자가 목록 안을
// 실제로 옮겨 다녀 놓기 전에 결과(순서·그룹)가 그대로 보인다. 카드는 카드 사이·그룹 헤더(그 그룹 맨 앞)·탭 행(그룹 밖 맨 앞)·
// 빈 아래쪽(마지막 절 끝)으로, 그룹 헤더를 끌면 그룹 통째로 다른 그룹 앞뒤로 간다 (그룹은 늘 그룹 밖 카드들 뒤). 놓을 때 그룹
// 소속이 바뀌면 확인창(Group/Ungroup — Move/Remove 는 삭제와 헷갈린다, 사용자 지적 2026-09-23)을 띄운다 — 순서만 바뀌는 건 묻지 않는다. 확인 뒤 목록 갱신이 올 때까지 새 그룹을 pendingGroup 으로 그린다.
// 드래그 상태는 이 목록 안에서만 쓰여 모듈 공용 editorDrag 를 건드리지 않는다 (탭 드롭 존과 무관)
type Sim = { order: string[]; group: Map<string, string | null> };
const drag = ref<{ kind: 'card'; id: string } | { kind: 'group'; name: string } | null>(null);
const sim = ref<Sim | null>(null);
const pendingGroup = ref<{ id: string; group: string | null } | null>(null);

/** 행이 되는 것들 — 덱 탭은 카드뿐(탭 자신은 본문이 없다), 보통 탭(파일·폴더 탭의 카드)은 탭 자신이 첫 행 */
function allRows(): Tab[] {
  return props.tab.kind === 'deck' ? props.tab.cards.tabs : [props.tab, ...props.tab.cards.tabs];
}
function simFromProps(): Sim {
  const all = allRows();
  return { order: all.map((c) => c.id), group: new Map(all.map((c) => [c.id, groupOf(c)])) };
}
function onDragStart(e: DragEvent, d: NonNullable<typeof drag.value>): void {
  drag.value = d;
  sim.value = simFromProps();
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', d.kind === 'card' ? d.id : `group:${d.name}`); // 데이터가 없으면 일부 브라우저가 드래그를 시작하지 않는다
  }
}
function onDragEnd(): void {
  drag.value = null;
  sim.value = null;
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
  if (!d || !cur) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
  const h = hit(e);
  const next = d.kind === 'card' ? simCard(cur, d.id, h) : simGroup(cur, d.name, h);
  if (next && !sameSim(cur, next)) sim.value = next;
}
function sameSim(a: Sim, b: Sim): boolean {
  return a.order.join('\0') === b.order.join('\0') && a.order.every((id) => a.group.get(id) === b.group.get(id));
}
/** 카드 하나를 놓일 자리로 — 탭 자신(order[0])은 늘 첫 행이라 그 앞에는 못 간다 */
function simCard(cur: Sim, id: string, h: ReturnType<typeof hit>): Sim | null {
  if (h?.card === id) return null;
  const order = cur.order.filter((x) => x !== id);
  const group = new Map(cur.group);
  const selfId = props.tab.id;
  let at: number;
  let g: string | null;
  if (h?.card !== undefined) {
    const i = order.indexOf(h.card);
    if (i < 0) return null;
    g = group.get(h.card) ?? null;
    at = h.card === selfId ? 1 : i + (h.after ? 1 : 0);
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
  group.set(id, g);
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
    if (x === props.tab.id) break;
    if ((next.group.get(x) ?? null) === g) return { id: x, after: true };
  }
  for (let k = i + ids.length; k < next.order.length; k++) {
    const x = next.order[k]!;
    if ((next.group.get(x) ?? null) === g) return { id: x, after: false };
  }
  return null;
}
async function onDrop(): Promise<void> {
  const d = drag.value;
  const next = sim.value;
  onDragEnd();
  if (!d || !next) return;
  if (d.kind === 'group') {
    moveCards(props.groupId, props.tab.id, next.order.filter((x) => next.group.get(x) === d.name && x !== props.tab.id), targetFor(next, next.order.filter((x) => next.group.get(x) === d.name)));
    void decks.pushOrder(props.groupId, props.tab.id);
    return;
  }
  const card = props.tab.cards.tabs.find((c) => c.id === d.id);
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
  void decks.pushOrder(props.groupId, props.tab.id);
  if (to !== from && tmuxId !== null) {
    pendingGroup.value = { id: d.id, group: to };
    await groupListedTerminal(tmuxId, to).catch(onGroupError);
    pendingGroup.value = null;
  }
}

// 우클릭 메뉴 (ticket card-hierarchy) — 이름 변경과 종료. 그룹 넣기·빼기는 드래그가 맡는다 (사용자 결정 2026-09-21).
// 터미널 아닌 카드는 tmux 세션이 없어 둘 다 비활성. 탭 자신의 행도 같은 메뉴를 받는다 — 빠뜨리면 웹에서 브라우저
// 기본 메뉴가 뜬다 (앱은 전역 억제, 사용자 지적 2026-09-21). Kill Terminal 은 그 세션 하나, Kill Deck 은 덱 통째 (카드가 둘 이상일 때만)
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
  openContextMenu(e.clientX, e.clientY, [
    { label: 'Rename', enabled: tmuxOf(card) !== null, run: () => { renaming.value = card.id; } },
    { separator: true },
    gitAuthItem('allow', 'Allow'), gitAuthItem('deny', 'Deny'), gitAuthItem('ask', 'Ask'),
    { separator: true },
    { label: 'Kill Terminal', enabled: term !== null, run: () => term !== null && requestKillTerminal(term) },
    { label: 'Kill Deck', enabled: deck !== null && deckSize() > 1, run: () => deck !== null && void killDeckListed(deck).catch(onGroupError) },
  ]);
}
/** 이 탭의 덱 id — 보관소 덱 열쇠, 없으면 탭 자신이나 카드 중 tmux 세션이 있는 첫 것으로 (목록이 모르면 null) */
function deckOf(): string | null {
  if (props.tab.kind === 'deck' && props.tab.key !== undefined) return props.tab.key;
  for (const c of [props.tab, ...props.tab.cards.tabs]) {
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
    { label: 'New Terminal Card', run: () => void scope.ctx.terminals.createTerminal({ groupId: props.groupId, host: props.tab.id }) },
  ]);
}

// 그룹 헤더의 메뉴 — 그룹 자체를 다룬다 (이름 변경·통째 해제). 구성원은 tmux 세션이라 한 번에 고쳐 목록 갱신은 한 번
const renamingGroup = ref<string | null>(null);
function membersOf(group: string): string[] {
  return props.tab.cards.tabs.filter((c) => groupOf(c) === group).map(gidOf).filter((id): id is string => id !== null);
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
/** 이름 변경 — 늘 그 터미널의 세션 이름이다. 덱 이름은 별개의 값이라(탭 제목·사이드바 행) 사이드바의 Rename 이 고친다 (사용자 결정 2026-09-22) */
function commitRename(card: Tab, name: string): void {
  renaming.value = null;
  const tmuxId = tmuxOf(card);
  if (tmuxId !== null) void renameListedTerminal(tmuxId, name.trim());
}
/** 행에 보이는 이름 — 터미널 카드는 세션 이름(탭 자신의 행도 — 탭 제목은 덱 이름이지만 어느 카드의 이름도 덱 이름이 아니다,
 *  사용자 결정 2026-09-22). 터미널 아닌 카드는 탭 이름 */
function labelOf(c: Tab): string {
  if (c.kind !== 'terminal') return c.name;
  return terminals.list.find((i) => i.id === c.term)?.tmux?.name ?? c.name;
}

// 카드 목록의 × (ticket card-hierarchy, 사용자 결정 2026-09-22) — 터미널 카드는 tmux 세션 종료다 (확인창은 requestKill 의 규칙:
// "다시 묻지 않기" 를 골랐으면 바로). 탭 자신의 행도 같다 — 죽으면 남은 카드가 탭을 잇는다. 덱에서 뺀 카드가 사이드바에 살아남지
// 않는다. 터미널 아닌 카드(파일 등)는 종전대로 닫기만 (탭 자신인 파일 탭은 × 가 없다 — 탭 × 로)
function onClose(card: Tab) {
  // 보존 card 는 확인창 뒤 보관소에서 제거(모든 자리에서 빠진다), 비보존은 이 자리에서 바로 (ticket deck-card-model). 보통 탭(파일 탭의
  // 카드)은 덱이 아니라 같은 길 — 터미널이면 종료, 그 밖은 닫기
  void decks.removeCard(props.groupId, props.tab.id, card.id);
}
function closable(row: { item: Tab; self: boolean }): boolean {
  return row.item.kind === 'terminal' || !row.self;
}
</script>

<template>
  <div class="card-list" :class="{ dragging: drag !== null }" @dragover="onDragOver" @drop.prevent="void onDrop()" @contextmenu="onListMenu">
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
        :class="{ active: row.self ? tab.cards.activeTabId === null : row.item.id === tab.cards.activeTabId, dirty: row.item.dirty, orphaned: editors.orphaned.has(row.item.path), grouped: row.group !== null, last: row.last === true, placeholder: row.placeholder === true, lifted: row.lifted === true }"
        :title="row.item.path || row.item.name"
        :data-card="row.item.id"
        :draggable="!row.self && renaming !== row.item.id"
        @click="setActiveCard(groupId, tab.id, row.self ? null : row.item.id)"
        @mousedown.middle.prevent="closable(row) && onClose(row.item)"
        @contextmenu="onCardMenu($event, row.item)"
        @dragstart="onDragStart($event, { kind: 'card', id: row.item.id })"
        @dragend="onDragEnd"
      >
        <span v-if="row.item.kind === 'terminal'" class="codicon codicon-terminal card-icon" />
        <span v-else-if="row.item.kind === 'folder'" class="codicon codicon-folder card-icon" />
        <span v-else-if="row.item.kind === 'plugin'" class="codicon card-icon" :class="`codicon-${row.item.icon ?? 'extensions'}`" />
        <FileIcon v-else :name="iconName(row.item)" />
        <InlineNameInput
          v-if="renaming === row.item.id"
          :initial="labelOf(row.item)"
          :validate="(v: string) => (v.trim() === '' ? 'A name must be provided.' : null)"
          @commit="(v: string) => commitRename(row.item, v)"
          @cancel="renaming = null"
        />
        <span v-else class="card-label">{{ labelOf(row.item) }}</span>
        <span v-if="row.item.kind === 'plugin' && row.item.badge" class="card-badge">{{ row.item.badge }}</span>
        <TerminalBadge v-if="row.term !== undefined" :inst="terminals.list.find((t) => t.id === row.term)" :dot="instanceDot(row.term)" />
        <span v-if="closable(row)" class="card-close" :title="row.item.kind === 'terminal' ? 'Kill Terminal' : 'Close'" @click.stop="onClose(row.item)">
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
.card-label {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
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
