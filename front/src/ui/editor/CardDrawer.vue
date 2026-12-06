<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import type { Card, OtherCard, PluginTab, TerminalTab } from '../../model/editors';
import { baseName } from '../../model/editors';
import { cardName, drawerId, drawerUi, linkedElsewhere, linkedTo, linkModeOf, openLinkedFrom, parseRefs, REFS_KEY, requestsOf, showCard, type CardRef, type CardRequest, type DrawerPane } from '../../model/cardDrawer';
import { forwardSupported } from '../../model/forward';
import { useSessionScope } from './sessionScope';
import PluginIcon from './PluginIcon.vue';

// 카드 서랍 (ticket card-link-drawer) — 카드 모서리 칸(CardCorner) 맨 위. 모양은 사용자 선택(2026-11-26): 펼치면 후보 D 의 글자 칩 줄
// ("요청 N · 참조 N · 연결 N" + 접기), 접으면 후보 C 처럼 버튼 하나(대기 요청·안 본 참조 수 배지, 아이콘은 서랍 상자 archive — 사용자 2026-11-28, docs/design/card-drawer-fab-icons.html B). 칩을 누르면 그 목록이 칩 줄의 안쪽
// (칸이 위에 붙으면 아래, 아래에 붙으면 위)으로 열린다. 접힌 버튼, 펼친 때는 접기 버튼을 끌면 모서리 칸 전체가 옮겨 간다 (사용자
// 2026-11-26) — 떠 있는 창을 끄는 것과 같은 자리 기록($corner). 움직이지 않고 떼면 그냥 누름이다. 모델은 model/cardDrawer — 참조는 card 의 상태 보관소 `$refs`, 연결은
// 탭의 linkedFrom, 요청은 이 창 메모리
const props = defineProps<{ tab: TerminalTab | PluginTab; up?: boolean }>();
const emit = defineEmits<{ drag: [x: number, y: number, from?: { x: number; y: number }]; drop: [] }>();
const scope = useSessionScope();
const ctx = scope.ctx;

type Pane = DrawerPane;
const cardId = computed(() => drawerId(ctx, props.tab));
// 펼침·열린 목록은 card 마다 모델에 둔다 — 항목으로 연 card 를 보고 돌아와도 그대로 (cardDrawer.drawerUi)
const ui = computed(() => drawerUi(ctx, cardId.value));
const open = computed({ get: () => ui.value.open, set: (v: boolean) => { ui.value.open = v; } });
const pane = computed({ get: () => ui.value.pane, set: (v: Pane | null) => { ui.value.pane = v; } });

// ---- 참조: 보관소 키 하나를 읽고 바뀌면 따라간다 (CardCorner 의 떠 있는 창과 같은 방식 — 보존 card 는 등록 뒤 id 가 바뀐다)
const refs = ref<CardRef[]>([]);
let off: (() => void) | null = null;
let gen = 0;
watch(() => `${cardId.value}|${ctx.decks.store.live}`, () => {
  off?.();
  refs.value = [];
  const g = ++gen;
  const shared = ctx.decks.sharedFor(props.tab);
  let heard = false;
  off = shared.on((k, v) => {
    if (k !== REFS_KEY) return;
    heard = true;
    refs.value = parseRefs(v);
  });
  void shared.get(REFS_KEY).then((v) => {
    if (g === gen && !heard) refs.value = parseRefs(v);
  }, () => {});
}, { immediate: true });
onBeforeUnmount(() => {
  off?.();
  gen++;
});

// 최근 것이 위
const refList = computed(() => [...refs.value].reverse());
const links = computed(() => linkedTo(ctx, cardId.value));
/** 다른 창에 있는 연결 (ticket card-link-cross-window) — 이 창 것 뒤에 "다른 창" 표시로 */
const linksElsewhere = computed(() => linkedElsewhere(ctx, cardId.value));
/** 요청은 터미널 card 의 tmux 세션 id 로 모인다 (requestGate·자격 증명이 아는 자리) */
const requests = computed<CardRequest[]>(() => {
  if (props.tab.kind !== 'terminal') return [];
  const tmux = ctx.terminals.tmuxIdOf(props.tab.term);
  return tmux === undefined ? [] : requestsOf(ctx, tmux);
});

const count = computed(() => ({
  req: requests.value.filter((r) => r.state === 'pending').length,
  link: links.value.length + linksElsewhere.value.length,
  ref: refs.value.filter((r) => !r.seen).length,
}));
/** 접힌 버튼의 배지 — 사용자가 볼 것(대기 요청·안 본 참조) */
const waiting = computed(() => count.value.req + count.value.ref);

const LABEL: Record<Pane, string> = { req: '요청', link: '연결', ref: '참조' };
const ICON: Record<Pane, string> = { req: 'shield', link: 'link', ref: 'references' };
const PANES: Pane[] = ['req', 'ref', 'link'];

function toggle(): void {
  open.value = !open.value;
  if (!open.value) pane.value = null;
}
function pick(p: Pane): void {
  pane.value = pane.value === p ? null : p;
}
// 목록은 항목을 눌러도 열린 채 두고, 서랍 바깥을 누르면 닫는다 — 칩 줄은 그대로 (사용자 2026-11-27). 이 card 가 가려진 동안의 누름은
// 세지 않는다 (항목으로 연 card 를 보고 탭을 눌러 돌아와도 목록이 남게). 교차 출처 iframe 안을 누르면 이 창에 누름이 오지 않아 닫히지 않는다
const root = ref<HTMLElement | null>(null);
function onOutside(e: PointerEvent): void {
  const el = root.value;
  if (el === null || el.getClientRects().length === 0 || el.contains(e.target as Node)) return;
  pane.value = null;
}
watch(pane, (p) => {
  if (p !== null) window.addEventListener('pointerdown', onOutside, true);
  else window.removeEventListener('pointerdown', onOutside, true);
}, { immediate: true });
onBeforeUnmount(() => window.removeEventListener('pointerdown', onOutside, true));

// ---- 끌어 옮기기 — 누른 채 SLOP px 넘게 움직이면 끌기 (FloatView 와 같은 규칙). 시작하면 CardCorner 가 창을 덮는 막을 올려 나머지
// 움직임과 놓기를 받는다. 끈 누름 뒤의 click 은 버린다

const SLOP = 4;
const dragging = ref(false);
let press: { id: number; x: number; y: number } | null = null;

function pressDown(e: PointerEvent): void {
  if (e.button !== 0 || !e.isPrimary) return;
  pressEnd();
  press = { id: e.pointerId, x: e.clientX, y: e.clientY };
  window.addEventListener('pointermove', pressMove, true);
  window.addEventListener('pointerup', pressUp, true);
  window.addEventListener('pointercancel', pressUp, true);
}
function pressMove(e: PointerEvent): void {
  const p = press;
  if (p === null || e.pointerId !== p.id) return;
  if (dragging.value) {
    emit('drag', e.clientX, e.clientY);
    return;
  }
  if (Math.hypot(e.clientX - p.x, e.clientY - p.y) < SLOP) return;
  dragging.value = true;
  emit('drag', e.clientX, e.clientY, { x: p.x, y: p.y });
}
function pressEnd(): void {
  window.removeEventListener('pointermove', pressMove, true);
  window.removeEventListener('pointerup', pressUp, true);
  window.removeEventListener('pointercancel', pressUp, true);
  press = null;
  dragging.value = false;
}
function pressUp(e: PointerEvent): void {
  const p = press;
  if (p === null || e.pointerId !== p.id) return;
  const moved = dragging.value;
  pressEnd();
  if (!moved) return;
  emit('drop');
  if (e.type === 'pointerup') {
    const eat = (ev: Event): void => {
      ev.preventDefault();
      ev.stopPropagation();
    };
    window.addEventListener('click', eat, { capture: true, once: true });
    setTimeout(() => window.removeEventListener('click', eat, { capture: true }), 0);
  }
}
onBeforeUnmount(() => {
  if (dragging.value) emit('drop');
  pressEnd();
});

// ---- 항목

function refName(r: CardRef): string {
  return r.kind === 'url' ? r.target.replace(/^https?:\/\//i, '') : baseName(r.target);
}
function refSub(r: CardRef): string {
  const dir = r.kind === 'file' ? r.target.slice(0, Math.max(0, r.target.length - baseName(r.target).length)).replace(/\/$/, '') : '';
  return [r.note, dir].filter((x) => x).join(' · ');
}
function refIcon(r: CardRef): string {
  return r.kind === 'url' ? 'globe' : 'file';
}

async function saveRefs(next: CardRef[]): Promise<void> {
  refs.value = next;
  await ctx.decks.sharedFor(props.tab).set(REFS_KEY, next).catch(() => {});
}

/** 누른 방식대로 연다 (linkModeOf) — 그냥 클릭은 보통 열기, Ctrl+클릭은 새 탭, 휠 클릭은 이 카드의 덱 */
function openRef(r: CardRef, e: MouseEvent): void {
  const mode = linkModeOf(e);
  if (mode === null) return;
  if (!r.seen) void saveRefs(refs.value.map((x) => (x.id === r.id ? { ...x, seen: true } : x)));
  void openLinkedFrom(ctx, props.tab, r.kind === 'url'
    ? { url: r.target, proxy: forwardSupported(ctx.root, ctx.watch.connection.mode) }
    : { file: r.target }, mode);
}
function dropRef(r: CardRef): void {
  void saveRefs(refs.value.filter((x) => x.id !== r.id));
}

function goLink(c: Card): void {
  showCard(ctx, c);
}
function linkIcon(c: Card | OtherCard): string {
  if (c.kind === 'url') return 'globe';
  if (c.kind === 'terminal') return 'terminal';
  if (c.kind === 'folder') return 'folder';
  if (c.kind === 'plugin') return c.icon ?? 'package';
  return 'file';
}

function reqIcon(r: CardRequest): string {
  return r.kind === 'git' ? 'key' : 'sparkle';
}
function reqSub(r: CardRequest): string {
  if (r.state === 'pending') return r.answer ? r.detail : `${r.detail ? `${r.detail} · ` : ''}확인 창에서 답하세요`;
  const mins = Math.round((Date.now() - r.at) / 60000);
  const when = mins < 1 ? '방금' : `${mins}분 전`;
  return `${when} ${r.state === 'allowed' ? '허용' : '거부'}${r.detail ? ` · ${r.detail}` : ''}`;
}
</script>

<template>
  <div ref="root" class="card-drawer" :class="{ up }">
    <button v-if="!open" class="drawer-fab" :class="{ dragging }" title="서랍 — 요청·참조·연결 (끌어서 옮기기)" @pointerdown="pressDown" @click="toggle">
      <span class="codicon codicon-archive" />
      <span v-if="waiting > 0" class="drawer-badge" :class="{ warn: count.req > 0 }">{{ waiting }}</span>
    </button>
    <div v-else class="drawer-chips" :class="{ dragging }">
      <button v-for="p in PANES" :key="p" class="drawer-chip" :class="{ sel: pane === p }" @click="pick(p)">
        <span class="codicon" :class="`codicon-${ICON[p]}`" />{{ LABEL[p] }}
        <span class="chip-n" :class="{ warn: p === 'req' && count.req > 0, hot: p === 'ref' && count.ref > 0 }">{{ count[p] }}</span>
      </button>
      <button class="drawer-chip chip-close" title="접기 (끌어서 옮기기)" @pointerdown="pressDown" @click="toggle"><span class="codicon" :class="up ? 'codicon-chevron-down' : 'codicon-chevron-up'" /></button>
    </div>
    <div v-if="open && pane !== null" class="drawer-panel">
      <div class="panel-title">{{ LABEL[pane] }}</div>
      <template v-if="pane === 'ref'">
        <div v-if="refList.length === 0" class="empty">추천받은 파일·URL 이 없습니다 — 에이전트가 <code>sl ref</code> 로 추가합니다</div>
        <div v-for="r in refList" :key="r.id" class="item" :class="r.seen ? 'seen' : 'unseen'" :title="`${r.target}\n클릭: 열기 · Ctrl+클릭: 새 탭 · 휠 클릭: 이 카드 옆`" @click="openRef(r, $event)" @auxclick="$event.button === 1 && openRef(r, $event)" @mousedown.middle.prevent>
          <span class="codicon" :class="`codicon-${refIcon(r)}`" />
          <div class="text">
            <div class="name">{{ refName(r) }}</div>
            <div v-if="refSub(r)" class="sub">{{ refSub(r) }}</div>
          </div>
          <span class="codicon codicon-close item-x" title="목록에서 지우기" @click.stop="dropRef(r)" />
        </div>
      </template>
      <template v-else-if="pane === 'link'">
        <div v-if="links.length + linksElsewhere.length === 0" class="empty">이 카드에서 연 카드가 없습니다</div>
        <div v-for="c in links" :key="c.id" class="item" :title="c.path || c.name" @click="goLink(c)">
          <PluginIcon v-if="c.kind === 'plugin'" :plugin-id="c.pluginId" :icon="c.icon" />
          <span v-else class="codicon" :class="`codicon-${linkIcon(c)}`" />
          <div class="text">
            <div class="name">{{ cardName(c) }}</div>
          </div>
        </div>
        <div v-for="o in linksElsewhere" :key="o.id" class="item" :title="`${o.target ?? o.name} — 다른 창`" @click="ctx.editors.showOther(o)">
          <PluginIcon v-if="o.kind === 'plugin' && o.pluginId !== undefined" :plugin-id="o.pluginId" :icon="o.icon" />
          <span v-else class="codicon" :class="`codicon-${linkIcon(o)}`" />
          <div class="text">
            <div class="name">{{ o.name }}</div>
          </div>
          <span class="codicon codicon-multiple-windows elsewhere" title="다른 창에 있습니다" />
        </div>
      </template>
      <template v-else>
        <div v-if="requests.length === 0" class="empty">확인을 기다리는 요청이 없습니다</div>
        <div v-for="r in requests" :key="r.id" class="item" :class="r.state === 'pending' ? 'unseen' : 'seen'">
          <span class="codicon" :class="`codicon-${reqIcon(r)}`" />
          <div class="text">
            <div class="name">{{ r.title }}</div>
            <div class="sub">{{ reqSub(r) }}</div>
            <div v-if="r.state === 'pending' && r.answer" class="acts">
              <button class="primary" @click="r.answer(true)">Allow</button>
              <button @click="r.answer(false)">Deny</button>
            </div>
          </div>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.card-drawer {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
  font-size: 12px;
  pointer-events: none;
}
/* 칸이 아래 모서리에 붙으면 목록을 칩 줄 위로 — 칩 줄이 제자리에 있고 목록이 위로 자란다 */
.card-drawer.up {
  flex-direction: column-reverse;
}
.card-drawer > * {
  pointer-events: auto;
}
/* 아크릴 — CardNotices 와 같은 값. backdrop-filter 는 접두사 없이 한 줄만 */
.drawer-fab,
.drawer-chips,
.drawer-panel {
  background: color-mix(in srgb, var(--vscode-notifications-background, #252526) 65%, transparent);
  backdrop-filter: blur(32px) saturate(150%);
  box-shadow:
    0 0 0 1px var(--vscode-notifications-border, rgba(128, 128, 128, 0.35)),
    inset 0 1px 0 rgba(255, 255, 255, 0.07),
    0 16px 48px rgba(0, 0, 0, 0.55);
  color: var(--vscode-notifications-foreground, #ccc);
}
button {
  font: inherit;
  color: inherit;
  border: none;
  cursor: pointer;
}
/* 접힌 버튼은 반투명 — 올리거나 배지가 있으면 또렷하게 */
.drawer-fab {
  position: relative;
  width: 30px;
  height: 30px;
  padding: 0;
  border-radius: 8px;
  display: grid;
  place-items: center;
  opacity: 0.45;
  transition: opacity 0.12s;
}
.drawer-fab:hover,
.drawer-fab:has(.drawer-badge) {
  opacity: 1;
}
/* 펼친 칩 줄 (후보 D) */
.drawer-chips {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border-radius: 14px;
  user-select: none;
}
.drawer-chip {
  display: flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 8px;
  border-radius: 11px;
  background: transparent;
  font-size: 11px;
  white-space: nowrap;
}
.drawer-chip:hover,
.drawer-chip.sel {
  background: var(--vscode-toolbar-hoverBackground, rgba(90, 93, 94, 0.45));
}
.chip-n {
  font-weight: 600;
  color: var(--vscode-descriptionForeground, #999);
}
.chip-n.hot {
  color: var(--vscode-textLink-foreground, #75beff);
}
.chip-n.warn {
  color: var(--vscode-editorWarning-foreground, #cca700);
}
.chip-close {
  padding: 0 4px;
  cursor: grab;
}
.drawer-fab {
  cursor: grab;
}
/* 끄는 중 */
.drawer-fab.dragging,
.drawer-chips.dragging {
  opacity: 1;
  cursor: grabbing;
  box-shadow:
    0 0 0 1px var(--vscode-focusBorder, #0078d4),
    0 16px 48px rgba(0, 0, 0, 0.55);
}
.drawer-badge {
  position: absolute;
  right: -5px;
  bottom: -5px;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  box-sizing: border-box;
  border-radius: 8px;
  font-size: 10px;
  line-height: 16px;
  text-align: center;
  background: var(--vscode-activityBarBadge-background, #0078d4);
  color: var(--vscode-activityBarBadge-foreground, #fff);
}
.drawer-badge.warn {
  background: var(--vscode-editorWarning-foreground, #cca700);
  color: #000;
}
.drawer-badge.dim {
  background: var(--vscode-badge-background, #4d4d4d);
  color: var(--vscode-badge-foreground, #fff);
}
.drawer-panel {
  width: 280px;
  max-height: 60vh;
  overflow-y: auto;
  padding: 6px;
  box-sizing: border-box;
  border-radius: 8px;
}
.panel-title {
  padding: 2px 4px 6px;
  font-size: 11px;
  color: var(--vscode-descriptionForeground, #999);
}
.empty {
  padding: 6px;
  color: var(--vscode-descriptionForeground, #999);
}
.item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 5px 6px;
  border-radius: 4px;
  cursor: pointer;
}
.item:hover {
  background: var(--vscode-toolbar-hoverBackground);
}
.item > .codicon {
  flex: none;
  margin-top: 2px;
}
/* 안 본 것 — 앞의 파란 점과 굵은 이름, 본 것은 흐리게 */
.item::before {
  content: '';
  flex: none;
  width: 6px;
  height: 6px;
  margin-top: 6px;
  border-radius: 50%;
}
.item.unseen::before {
  background: var(--vscode-activityBarBadge-background, #0078d4);
}
.item.unseen .name {
  font-weight: 600;
}
.item.seen {
  opacity: 0.65;
}
.text {
  flex: 1;
  min-width: 0;
}
.name,
.sub {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sub {
  font-size: 11px;
  color: var(--vscode-descriptionForeground, #999);
}
.item-x {
  flex: none;
  visibility: hidden;
  padding: 1px;
  border-radius: 3px;
}
.item:hover .item-x {
  visibility: visible;
}
/* 다른 창에 있는 연결 (ticket card-link-cross-window) */
.elsewhere {
  flex: none;
  opacity: 0.7;
}
.item-x:hover {
  background: var(--vscode-toolbar-hoverBackground);
}
.acts {
  display: flex;
  gap: 6px;
  margin-top: 4px;
}
.acts button {
  padding: 1px 10px;
  border-radius: 2px;
  font-size: 11px;
  background: var(--vscode-button-secondaryBackground, #3a3d41);
  color: var(--vscode-button-secondaryForeground, #fff);
}
.acts button.primary {
  background: var(--vscode-button-background, #0e639c);
  color: var(--vscode-button-foreground, #fff);
}
</style>
