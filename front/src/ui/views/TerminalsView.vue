<script setup lang="ts">
// 사이드바 Sessions 뷰 (ticket sessions-view — 종전 Terminals; 액티비티바 id 는 terminals 그대로, 사용자 확정 2026-09-24). 두 절:
// TERMINALS 는 아래의 덱 목록 그대로, OTHERS 는 백그라운드 서비스(services.servicesState — tmux 뒤에서 도는 프로세스, 살아 있는
// 것만; 와이어 v33, ticket background-service). 플러그인 앱은 서비스의 한 종류(kind app)라 같은 절에 서고 행의 표지로 가른다
// (앱은 `app`, 서비스는 `<unit> · <channel>`). 정의만 된 앱은 팔레트·`superlite app list`. 절 헤더는 접을 수 있고 others 는 비어
// 있으면 접어 두다 항목이 생기면 펼친다. others 항목: 클릭 = 열기(앱은 pluginApps.openApp — 플러그인 뷰·URL 탭·로그, 서비스는
// pane 을 터미널 탭으로 — 로그), 우클릭 = 열기·이름 바꾸기·중지. 기동은 여기서 하지 않는다 — 팔레트·심·API 가 부른다.
//
// 터미널 절 (ticket term-list-reconnect) — 이 워크스페이스의 살아 있는 덱 목록 (ticket card-hierarchy, 사용자 결정 2026-09-22:
// 덱은 일급 객체, 모든 tmux 세션은 어느 덱의 카드). 덱이 한 행이고 카드는 따로 서지 않는다. 카드 하나짜리 덱은 그 세션 이름으로
// 보여 보통 터미널과 구분되지 않는다. 행 클릭 = 탭으로 열기(이미 열려 있으면 그 탭 앞으로, 카드까지 함께), 우클릭 = 새 탭으로·
// 이름 바꾸기·종료(덱 통째).
// 데몬이 tmux 를 못 써 plain 으로 동작 중이면 위에 사유를 보인다. 상단은 클라이언트 tmux.conf 프로필
// 폼(ticket config-editors) — select 로 적용 프로필을 고르면 접속 중인 모든 데몬에 즉시 적용되고,
// 편집은 편집기 탭(openTmuxConf)에서. default 는 내장 기본값(읽기 전용)이고 + 는 그것을 복사해 시작, 복제는 선택된
// 프로필 복사 — 둘 다 인라인 이름 입력. 삭제는 확인 대화상자 (default 불가)
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import type { ServiceInfo, TerminalInfo } from '../../backend/types';
import { appInfoOf, openApp, stopApp } from '../../model/pluginApps';
import { openServiceLog, refreshServices, servicesState, stopService } from '../../model/services';
import {
  terminalState, terminals, refreshTerminals, attachTerminal, killDeckListed, killListedTerminal, renameDeckTerminal, renameListedTerminal, confirmKill,
} from '../../model/terminal';
import { activeCtx } from '../../model/ctx';
import { cardTree, type Bundle, type GroupNode } from '../../model/cardGroup';
import {
  configEnabled, openTmuxConf, refreshTmuxProfiles, selectTmuxProfile, tmuxProfiles, updateTmuxProfiles,
} from '../../model/configfiles';
import { openContextMenu } from '../../model/workbench';
import { agentStateOfListed } from '../../model/agent';
import { listedDot } from '../../model/notifyFeed';
import TerminalBadge from '../editor/TerminalBadge.vue';
import { errText, notify } from '../../model/notifications';
import InlineNameInput from '../widgets/InlineNameInput.vue';
import { confirm } from '../../model/dialog';

// 목록은 tmux 서버가 원장 — 3초 폴링은 model 이 한다 (활동바 배지도 같은 목록을 쓴다). 여기서는 열릴 때 한 번.
// 서비스 목록(others)은 뷰가 열려 있는 동안만 같은 주기로 폴링한다 — serviceState 이벤트가 오지 않는 변화(다른 창의 stop,
// 자연 종료 뒤 데몬 재시작)도 따라잡기 위해
let appPoll: ReturnType<typeof setInterval> | null = null;
onMounted(() => {
  void refreshTerminals();
  void refreshServices();
  appPoll = setInterval(() => void refreshServices(), 3000);
  if (configEnabled()) refreshTmuxProfiles().catch((e) => notify('error', `tmux profiles: ${errText(e)}`));
});
onUnmounted(() => {
  if (appPoll !== null) clearInterval(appPoll);
});

// ---- 절 접기 (ticket sessions-view). others 는 앱이 없으면 접어 두고 앱이 생기면 펼친다 (사용자 확정 2026-09-24) — 그 뒤는 사용자 토글대로
const termsOpen = ref(true);
const othersOpen = ref(servicesState.list.length > 0);
watch(() => servicesState.list.length, (n, prev) => {
  if (n > 0 && prev === 0) othersOpen.value = true;
});

// ---- others 절 항목 (서비스 — 앱 포함)
const svcKey = (a: ServiceInfo): string => `${a.plugin}/${a.service}`;
/** 행의 표지 — 앱은 app, 서비스는 단위·통로 (card 는 owner 까지) */
function svcTag(a: ServiceInfo): string {
  if (a.kind === 'app') return 'app';
  return `${a.unit}${a.unit === 'card' && a.owner ? ` ${a.owner}` : ''} · ${a.channel}${a.lifetime === 'persistent' ? '' : ` · ${a.lifetime}`}`;
}
function appTitle(a: ServiceInfo): string {
  return `${svcKey(a)} (${svcTag(a)}) — ${a.name}${a.connected ? '' : ' · not connected'}${a.address ? ` · ${a.address}` : ''}${a.url ? ` · ${a.url}` : ''}`;
}
function onAppClick(a: ServiceInfo): void {
  try {
    if (a.kind === 'app') openApp(appInfoOf(a));
    else openServiceLog(a);
  } catch (e) {
    notify('error', `${a.kind} ${svcKey(a)}: ${errText(e)}`);
  }
}
function onAppContextMenu(e: MouseEvent, a: ServiceInfo): void {
  e.preventDefault();
  openContextMenu(e.clientX, e.clientY, [
    { label: 'Open', icon: 'arrow-right', run: () => onAppClick(a) },
    { separator: true },
    { label: 'Rename', icon: 'edit', run: () => { appRenaming.value = a.id; appRenameText.value = a.name; } },
    { separator: true },
    { label: a.kind === 'app' ? 'Stop App' : 'Stop Service', icon: 'debug-stop', run: () => void stopAppListed(a) },
  ]);
}
function stopAppListed(a: ServiceInfo): Promise<void> {
  const stop = a.kind === 'app' ? stopApp(a.plugin, a.service) : stopService({ plugin: a.plugin, service: a.service, unit: a.unit, owner: a.owner ?? undefined });
  return stop.then(refreshServices, (e: unknown) => notify('error', `Stop ${a.kind}: ${errText(e)}`));
}
const appRenaming = ref<string | null>(null);
const appRenameText = ref('');
function commitAppRename(a: ServiceInfo): void {
  const name = appRenameText.value.trim();
  appRenaming.value = null;
  if (!name || name === a.name) return;
  // 서비스 세션도 tmux 세션이라 터미널 이름 바꾸기 그대로 (표식은 이름과 무관)
  void renameListedTerminal(a.id, name).then(refreshServices, (e: unknown) => notify('error', `Rename ${a.kind}: ${errText(e)}`));
}

/** 표시 행 = 덱 (사용자 결정 2026-09-22) — 덱 id 가 같은 세션이 한 행. 구성원은 만든 순서(created)로 — 카드 목록이 카드를 뒤에
 *  붙이는 순서와 같아 호버 목록이 카드 목록과 나란하다 (tmux ls 는 이름순이라 그대로 쓰면 어긋난다). rep 은 가장 먼저 만든 카드로
 *  열기·배지·활동 시각의 대표. 카드는 덱에 종속돼 사이드바에 따로 서지 않는다 — tmux 에서 세션은 detach 해도 window 하나만 따로
 *  올릴 수 없는 것과 같다. 카드는 덱 행에 마우스를 올려 두면 뜨는 목록으로만 보인다 */
// 상태 보관소가 있으면(ticket deck-card-model) 행은 보관소의 deck·보존 card 다 — 터미널 아닌 보존 card(플러그인)도 서고, deck 순서·그룹·
// 이름도 보관소 것이다. 터미널의 실행 정보(명령·attach 수·활동 시각·에이전트)는 tmux 목록에서 붙인다. 보관소가 없으면 종전대로 tmux 목록.
// 어느 창·탭에도 열려 있지 않은 deck(숨김)은 흐리게 — 다시 꺼내는 곳은 여기뿐이다 (사용자 확정 2026-09-26)
// closeRequested 는 닫기 요청 꾸밈 (와이어 v53, ticket card-close-request-style) — 보관소 값, 덱은 card 가 모두 받았을 때
type CardRow = { id: string; kind: string; name: string; group: string | null; deck: string; info?: TerminalInfo; closeRequested?: boolean; pinned?: boolean; owner?: string | null };
type DeckRow = { deck: string; label: string; cards: CardRow[]; rep?: TerminalInfo; hidden: boolean; multi: boolean };
const decks = computed(() => activeCtx.value?.decks ?? null);
const rows = computed<DeckRow[]>(() => {
  const st = decks.value?.store;
  if (st?.live) {
    const out: DeckRow[] = [];
    for (const d of st.decks.values()) {
      const cards = d.cards.flatMap((id): CardRow[] => {
        const c = st.cards.get(id);
        if (!c) return [];
        const info = c.kind === 'terminal' ? terminalState.list.find((t) => t.id === id) : undefined;
        // card 표시 이름 (와이어 v36) — 없으면 기본 이름 (터미널은 tmux 세션 이름)
        const name = c.name ?? info?.name ?? (typeof c.desc.title === 'string' ? c.desc.title : c.kind === 'plugin' ? String(c.desc.viewId ?? id) : id);
        return [{ id, kind: c.kind, name, group: c.group, deck: d.key, info, closeRequested: c.closeRequested === true, pinned: c.pinned === true, owner: c.owner }];
      });
      if (cards.length === 0) continue;
      const rep = cards.find((c) => c.info)?.info;
      // 덱 표시 이름 — 없으면 첫 card 이름, card 가 여럿이면 "(+N)" (탭 제목과 같은 규칙, 사용자 결정 2026-10-02)
      const label = d.name ?? `${cards[0]!.name}${cards.length > 1 ? ` (+${cards.length - 1})` : ''}`;
      out.push({ deck: d.key, label, cards, rep, hidden: !st.open.includes(d.key), multi: decks.value!.deckMulti(d.key) });
    }
    // 오래된 deck 이 위 — 대표 터미널의 생성 시각, 터미널이 없는 deck 은 뒤
    return out.sort((a, b) => (a.rep?.created ?? Infinity) - (b.rep?.created ?? Infinity));
  }
  const by = new Map<string, TerminalInfo[]>();
  for (const t of terminalState.list) by.set(t.deck, [...(by.get(t.deck) ?? []), t]);
  return [...by].map(([deck, members]) => {
    const sorted = [...members].sort((a, b) => a.created - b.created);
    const cards = sorted.map((t): CardRow => ({ id: t.id, kind: 'terminal', name: t.name, group: t.group, deck, info: t }));
    return { deck, label: sorted[0]!.deckName ?? sorted[0]!.name, cards, rep: sorted[0], hidden: false, multi: cards.length > 1 };
  });
});
/** 평탄 보기의 행 — 존재하는 보존 card 전부 (deck 순서대로) */
const flatRows = computed<CardRow[]>(() => rows.value.flatMap((r) => r.cards));

// 보기 (ticket deck-card-model, 사용자 확정 2026-09-26) — deck 보기 = deck 한 행(카드는 호버 목록), 평탄 보기 = card 한 행(누르면 그
// deck 을 열고 그 card 로 포커스). 창 단위 기억
const VIEW_KEY = 'superlite.sessionsView';
// 기본은 평탄 보기 (사용자 결정 2026-10-01) — deck 보기를 고른 적이 있을 때만 deck 보기
const flat = ref(localStorage.getItem(VIEW_KEY) !== 'deck');
function toggleFlat(): void {
  flat.value = !flat.value;
  localStorage.setItem(VIEW_KEY, flat.value ? 'flat' : 'deck');
}

/** 덱의 행들 — 카드 목록(CardList)과 같은 순서 (model/cardGroup 의 cardTree): 그룹 없는 카드, 그 뒤 그룹마다 헤더(경로) + 구성원 + 안쪽 그룹.
 *  아래 card 는 주인 바로 밑에 들여서 (depth) */
type Line = { kind: 'card'; name: string; grouped: boolean; depth: number; cardKind: string; closeRequested?: boolean } | { kind: 'group'; name: string };
function linesOf(r: DeckRow): Line[] {
  const tree = cardTree(r.cards, (c) => c.group, (c) => (c.owner ? r.cards.find((x) => x.id === c.owner) : undefined), (c) => c.pinned === true);
  const out: Line[] = [];
  const bundle = (b: Bundle<CardRow>, grouped: boolean, depth: number): void => {
    out.push({ kind: 'card', name: b.card.name, grouped, depth, cardKind: b.card.kind, closeRequested: b.card.closeRequested });
    for (const k of b.kids) bundle(k, grouped, depth + 1);
  };
  const group = (g: GroupNode<CardRow>): void => {
    out.push({ kind: 'group', name: g.path });
    for (const b of g.items) bundle(b, true, 0);
    for (const sub of g.groups) group(sub);
  };
  for (const b of tree.items) bundle(b, false, 0);
  for (const g of tree.groups) group(g);
  return out;
}
/** 행 이름 — 덱 표시 이름, 없으면 첫 card 이름 (+N) */
function labelOf(r: DeckRow): string {
  return r.label;
}
function deckCloseRequested(r: DeckRow): boolean {
  return r.cards.every((c) => c.closeRequested === true);
}
/** multi 덱인가 — card 수가 아니라 상태로 (사용자 결정 2026-10-02: multi 는 card 가 하나로 줄어도 multi). 보관소가 없으면 card 수 */
function isDeck(r: DeckRow): boolean {
  return r.multi;
}
function cardIcon(kind: string): string {
  return kind === 'terminal' ? 'codicon-terminal' : 'codicon-package';
}

/** deck 열기 — 보관소가 있으면 그 deck 의 자리(없으면 새 자리), 없으면 종전 attach. focus 는 보일 card */
function openRow(r: DeckRow, focus?: CardRow, newPlace = false): void {
  const d = decks.value;
  if (d?.store.live) d.openDeck(r.deck, { focus: focus?.id, newPlace });
  else if (focus?.info ?? r.rep) attachTerminal((focus?.info ?? r.rep)!, newPlace ? { newTab: true } : {});
}
function openCard(c: CardRow): void {
  const r = rows.value.find((x) => x.deck === c.deck);
  if (r) openRow(r, c);
}
/** deck 통째 제거 — 확인창 뒤 (보존 card 제거 규칙, 사용자 확정 2026-09-26) */
async function removeDeck(r: DeckRow): Promise<void> {
  if (await confirmKill(isDeck(r) ? '덱과 그 카드를 모두 제거하시겠습니까?' : undefined)) await killDeckListed(r.deck);
}
async function removeCard(c: CardRow): Promise<void> {
  if (!(await confirmKill(c.kind === 'terminal' ? undefined : `'${c.name}' 카드를 정말 제거하시겠습니까?`))) return;
  const be = activeCtx.value?.backend;
  if (decks.value?.store.live && be?.storeCardRemove) await be.storeCardRemove(c.id, 'close').catch((e: unknown) => notify('error', `Remove card: ${errText(e)}`));
  else await killListedTerminal(c.id);
}

/** 덱 행 호버 — tooltip 대신 카드 목록이 뜬다 (사용자 결정 2026-09-22). 표시 전용이라 pointer-events 가 없고(마우스가 목록으로
 *  넘어가 행의 버튼이 막히지 않게) body 로 옮겨 그린다 (목록 영역의 overflow 에 잘리지 않게). 카드 없는 행은 종전 title */
const hover = ref<{ row: DeckRow; x: number; y: number } | null>(null);
let hoverTimer: ReturnType<typeof setTimeout> | null = null;
function onRowEnter(e: MouseEvent, row: DeckRow): void {
  cancelHover();
  if (!isDeck(row)) return;
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  hoverTimer = setTimeout(() => { hover.value = { row, x: r.left + 24, y: r.bottom + 2 }; }, 500);
}
function cancelHover(): void {
  if (hoverTimer !== null) clearTimeout(hoverTimer);
  hoverTimer = null;
  hover.value = null;
}

/** 이 창에서 열려 있는 덱인가 — 보관소가 있으면 그 deck 의 자리, 없으면 카드 하나라도 */
function isOpen(r: DeckRow): boolean {
  const d = decks.value;
  if (d?.store.live) return d.places(r.deck).length > 0;
  return r.cards.some((m) => terminals.list.some((i) => i.tmux?.id === m.id));
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

// 이름 바꾸기 — 행 자리의 인라인 입력 (Enter 확정, Escape 취소, 빈 값은 기본 이름으로). 표시 이름만 바꾼다 (사용자 결정 2026-10-02):
// deck 행 = 탭 더블클릭과 같다(덱 이름 — single 이고 연동 중이면 card 이름도), 평탄 보기 card 행 = card 바 수정과 같다(single 이면 연동이
// 깨진다). tmux 세션 이름 자체는 Rename tmux Session 이 고친다. 보관소가 없는 백엔드는 종전대로 tmux 세션 환경의 덱 이름·세션 이름
const renaming = ref<string | null>(null);
const renameText = ref('');
function startRename(r: DeckRow): void {
  renaming.value = r.deck;
  renameText.value = labelOf(r);
}
function commitRename(r: DeckRow): void {
  const name = renameText.value.trim();
  renaming.value = null;
  if (name === labelOf(r)) return;
  const d = decks.value;
  if (d?.store.live) void d.renameStoreDeck(r.deck, name);
  else if (name) void renameDeckTerminal(r.deck, name).catch((e: unknown) => notify('error', `Rename deck: ${errText(e)}`));
}

// 종료는 덱 통째 (사용자 결정 2026-09-22) — 카드는 사이드바에서 따로 지울 수 없다. 카드 하나짜리 덱도 같은 길 (그 하나가 곧 덱)
function onContextMenu(e: MouseEvent, r: DeckRow): void {
  e.preventDefault();
  cancelHover();
  openContextMenu(e.clientX, e.clientY, [
    { label: 'Open', icon: 'arrow-right', run: () => openRow(r) },
    { label: 'Open to the Side', icon: 'split-horizontal', run: () => openRow(r, undefined, true) },
    { separator: true },
    { label: 'Rename', icon: 'edit', run: () => startRename(r) },
    { label: 'Rename tmux Session', icon: 'terminal', enabled: !isDeck(r) && r.cards[0]?.kind === 'terminal', run: () => startTmuxRename(r.cards[0]!) },
    { separator: true },
    { label: isDeck(r) ? 'Remove Deck' : 'Remove', icon: 'close', run: () => void removeDeck(r) },
  ]);
}
function onCardContextMenu(e: MouseEvent, c: CardRow): void {
  e.preventDefault();
  openContextMenu(e.clientX, e.clientY, [
    { label: 'Open', icon: 'arrow-right', run: () => openCard(c) },
    { separator: true },
    { label: 'Rename', icon: 'edit', run: () => { renamingCard.value = c.id; renameText.value = c.name; } },
    { label: 'Rename tmux Session', icon: 'terminal', enabled: c.kind === 'terminal', run: () => startTmuxRename(c) },
    { separator: true },
    { label: 'Remove Card', icon: 'close', run: () => void removeCard(c) },
  ]);
}
const renamingCard = ref<string | null>(null);
function commitCardRename(c: CardRow): void {
  const name = renameText.value.trim();
  renamingCard.value = null;
  if (name === c.name) return;
  const d = decks.value;
  if (d?.store.live) void d.renameStoreCard(c.id, name);
  else if (name) void renameListedTerminal(c.id, name);
}

// tmux 세션 이름 자체 (사용자 결정 2026-10-03 — 표시 이름과 별개로 남긴다). `tmux ls` 에 보이는 이름이고, card 표시 이름이 없으면 이것이 보인다
const renamingTmux = ref<string | null>(null);
function startTmuxRename(c: CardRow): void {
  renamingTmux.value = c.id;
  renameText.value = c.info?.name ?? c.name;
}
function commitTmuxRename(c: CardRow): void {
  const name = renameText.value.trim();
  renamingTmux.value = null;
  if (name && name !== (c.info?.name ?? c.name)) void renameListedTerminal(c.id, name);
}

// ---- tmux 프로필 폼
/** 진행 중인 이름 입력 — 새 프로필 또는 복제(from = 현재 선택) */
const naming = ref<'create' | 'clone' | null>(null);
function validName(v: string): string | null {
  const name = v.trim();
  if (!name) return 'A profile name must be provided.';
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/.test(name)) return 'Letters, digits, . _ - only.';
  if (tmuxProfiles.names.includes(name)) return `A profile '${name}' already exists.`;
  return null;
}
async function onSelect(e: Event): Promise<void> {
  const name = (e.target as HTMLSelectElement).value;
  try {
    await selectTmuxProfile(name);
    notify('info', `tmux.conf: '${name}' applied`);
  } catch (err) {
    notify('error', `tmux.conf: ${errText(err)}`);
  }
}
async function commitName(name: string): Promise<void> {
  const op = naming.value;
  naming.value = null;
  if (!op) return;
  try {
    await updateTmuxProfiles(op, name, op === 'clone' ? tmuxProfiles.active : undefined);
    await openTmuxConf(name);
  } catch (e) {
    notify('error', `tmux.conf: ${errText(e)}`);
  }
}
async function askDelete(name: string): Promise<void> {
  const choice = await confirm({
    message: `Delete tmux profile '${name}'?`,
    detail: 'The profile file is removed from this machine. If it is the applied profile, the built-in default is applied instead.',
    confirmLabel: 'Delete',
  });
  if (choice !== 'confirm') return;
  try {
    await updateTmuxProfiles('delete', name);
  } catch (e) {
    notify('error', `tmux.conf: ${errText(e)}`);
  }
}
</script>

<template>
  <div class="terminals-view">
    <div v-if="configEnabled()" class="profiles" title="Client tmux.conf profile — applied to every connected daemon">
      <span class="codicon codicon-settings-gear type-icon" />
      <select class="profile-select" :value="tmuxProfiles.active" @change="void onSelect($event)">
        <option v-for="n in tmuxProfiles.names" :key="n" :value="n">{{ n === 'default' ? 'default (built-in)' : n }}</option>
      </select>
      <span class="codicon codicon-edit action" :title="tmuxProfiles.active === 'default' ? 'View Built-in Default (read-only)' : 'Edit Profile'" @click="void openTmuxConf()" />
      <span class="codicon codicon-add action" title="New Profile..." @click="naming = 'create'" />
      <span class="codicon codicon-copy action" title="Duplicate Profile..." @click="naming = 'clone'" />
      <span
        class="codicon codicon-trash action"
        :class="{ disabled: tmuxProfiles.active === 'default' }"
        title="Delete Profile"
        @click="tmuxProfiles.active !== 'default' && void askDelete(tmuxProfiles.active)"
      />
    </div>
    <div v-if="naming" class="profile-name">
      <InlineNameInput
        :initial="naming === 'clone' ? `${tmuxProfiles.active}-copy` : ''"
        :validate="validName"
        @commit="(v) => void commitName(v)"
        @cancel="naming = null"
      />
    </div>
    <div v-if="terminalState.error" class="warn-note">
      <span class="codicon codicon-error" />
      <span>tmux unavailable — terminals will not survive closing the app. {{ terminalState.error }}</span>
    </div>
    <div class="pane-header" @click="termsOpen = !termsOpen">
      <span class="twisty codicon" :class="termsOpen ? 'codicon-chevron-down' : 'codicon-chevron-right'" />
      <span class="pane-title">terminals</span>
      <span v-if="rows.length" class="pane-count">{{ flat ? flatRows.length : rows.length }}</span>
      <span
        class="codicon view-toggle"
        :class="flat ? 'codicon-list-tree' : 'codicon-list-flat'"
        :title="flat ? 'View as Decks' : 'View as Cards'"
        @click.stop="toggleFlat()"
      />
    </div>
    <div v-show="termsOpen && flat" class="list">
      <div v-if="flatRows.length === 0" class="empty-note">
        No live terminals in this workspace. Ctrl+` opens a new one.
      </div>
      <div
        v-for="c in flatRows"
        :key="c.id"
        class="row"
        :class="{ open: isOpen(rows.find((r) => r.deck === c.deck)!), hidden: rows.find((r) => r.deck === c.deck)?.hidden }"
        :title="`${c.name}${c.info ? ` — ${c.info.command}` : ''} · ${labelOf(rows.find((r) => r.deck === c.deck)!)}`"
        @click="openCard(c)"
        @contextmenu="onCardContextMenu($event, c)"
      >
        <span class="codicon type-icon" :class="cardIcon(c.kind)" />
        <input
          v-if="renamingCard === c.id"
          v-model="renameText"
          class="rename"
          @click.stop
          @keydown.enter.prevent="commitCardRename(c)"
          @keydown.escape.prevent="renamingCard = null"
          @blur="commitCardRename(c)"
          @vue:mounted="(vn: { el: HTMLInputElement }) => vn.el.focus()"
        />
        <input
          v-else-if="renamingTmux === c.id"
          v-model="renameText"
          class="rename"
          title="tmux session name"
          @click.stop
          @keydown.enter.prevent="commitTmuxRename(c)"
          @keydown.escape.prevent="renamingTmux = null"
          @blur="commitTmuxRename(c)"
          @vue:mounted="(vn: { el: HTMLInputElement }) => vn.el.focus()"
        />
        <template v-else>
          <span class="row-name" :class="{ 'close-requested': c.closeRequested }">{{ c.name }}</span>
          <span class="row-desc">{{ isDeck(rows.find((r) => r.deck === c.deck)!) ? labelOf(rows.find((r) => r.deck === c.deck)!) : (c.info?.command ?? '') }}</span>
          <span class="row-meta">
            <TerminalBadge v-if="c.info" :inst="terminals.list.find((i) => i.tmux?.id === c.id)" :dot="listedDot(c.id)" />
            <span v-if="c.info" class="ago">{{ ago(c.info.activity) }}</span>
            <span class="codicon codicon-trash kill" title="Remove Card" @click.stop="void removeCard(c)" />
          </span>
        </template>
      </div>
    </div>
    <div v-show="termsOpen && !flat" class="list">
      <div v-if="rows.length === 0" class="empty-note">
        No live terminals in this workspace. Ctrl+` opens a new one.
      </div>
      <div
        v-for="r in rows"
        :key="r.deck"
        class="row"
        :class="{ open: isOpen(r), hidden: r.hidden }"
        :title="isDeck(r) || !r.rep ? undefined : `${r.rep.name} — ${r.rep.command}${r.rep.attached ? ` · ${r.rep.attached} attached` : ' · detached'}${agentStateOfListed(r.rep.id) ? ` · ${r.rep.agent?.agent ?? 'agent'} ${agentStateOfListed(r.rep.id)}` : ''}`"
        @click="cancelHover(); openRow(r)"
        @contextmenu="onContextMenu($event, r)"
        @mouseenter="onRowEnter($event, r)"
        @mouseleave="cancelHover()"
      >
        <span class="codicon type-icon" :class="isDeck(r) ? 'codicon-layers' : cardIcon(r.cards[0]!.kind)" />
        <input
          v-if="renaming === r.deck"
          v-model="renameText"
          class="rename"
          @click.stop
          @keydown.enter.prevent="commitRename(r)"
          @keydown.escape.prevent="renaming = null"
          @blur="commitRename(r)"
          @vue:mounted="(vn: { el: HTMLInputElement }) => vn.el.focus()"
        />
        <input
          v-else-if="renamingTmux !== null && r.cards[0]?.id === renamingTmux"
          v-model="renameText"
          class="rename"
          title="tmux session name"
          @click.stop
          @keydown.enter.prevent="commitTmuxRename(r.cards[0]!)"
          @keydown.escape.prevent="renamingTmux = null"
          @blur="commitTmuxRename(r.cards[0]!)"
          @vue:mounted="(vn: { el: HTMLInputElement }) => vn.el.focus()"
        />
        <template v-else>
          <span class="row-name" :class="{ 'close-requested': deckCloseRequested(r) }">{{ labelOf(r) }}</span>
          <span class="row-desc">{{ isDeck(r) ? `${r.cards.length} cards` : (r.rep?.command ?? '') }}</span>
          <span class="row-meta">
            <TerminalBadge v-if="r.rep" :inst="terminals.list.find((i) => i.tmux?.id === r.rep!.id)" :dot="listedDot(r.rep.id)" />
            <span v-if="r.rep?.attached" class="codicon codicon-eye" :title="`${r.rep.attached} attached`" />
            <span v-if="r.rep" class="ago">{{ ago(r.rep.activity) }}</span>
            <span class="codicon codicon-trash kill" :title="isDeck(r) ? 'Remove Deck' : 'Remove'" @click.stop="cancelHover(); void removeDeck(r)" />
          </span>
        </template>
      </div>
    </div>
    <!-- others: 백그라운드 서비스 — 플러그인 앱 포함 (ticket sessions-view·background-service) — 살아 있는 것만 -->
    <div class="pane-header" @click="othersOpen = !othersOpen">
      <span class="twisty codicon" :class="othersOpen ? 'codicon-chevron-down' : 'codicon-chevron-right'" />
      <span class="pane-title">others</span>
      <span v-if="servicesState.list.length" class="pane-count">{{ servicesState.list.length }}</span>
    </div>
    <div v-show="othersOpen" class="list others">
      <div v-if="servicesState.list.length === 0" class="empty-note">
        No running apps or services. Start an app from the palette (App: Start …) or `superlite app start`.
      </div>
      <div
        v-for="a in servicesState.list"
        :key="a.id"
        class="row"
        :title="appTitle(a)"
        @click="onAppClick(a)"
        @contextmenu="onAppContextMenu($event, a)"
      >
        <span class="codicon type-icon" :class="a.kind === 'app' ? 'codicon-server-process' : 'codicon-server-environment'" />
        <input
          v-if="appRenaming === a.id"
          v-model="appRenameText"
          class="rename"
          @click.stop
          @keydown.enter.prevent="commitAppRename(a)"
          @keydown.escape.prevent="appRenaming = null"
          @blur="commitAppRename(a)"
          @vue:mounted="(vn: { el: HTMLInputElement }) => vn.el.focus()"
        />
        <template v-else>
          <span class="row-name">{{ a.name }}</span>
          <span class="row-desc">{{ a.plugin }}/{{ a.service }}</span>
          <span class="row-tag">{{ svcTag(a) }}</span>
          <span class="row-meta">
            <span class="conn-dot" :class="{ on: a.connected }" :title="a.connected ? 'connected' : 'not connected'" />
            <span class="ago">{{ ago(a.created) }}</span>
            <span class="codicon codicon-trash kill" :title="a.kind === 'app' ? 'Stop App' : 'Stop Service'" @click.stop="void stopAppListed(a)" />
          </span>
        </template>
      </div>
    </div>
    <Teleport to="body">
      <div v-if="hover" class="deck-pop" data-overlay :style="{ left: `${hover.x}px`, top: `${hover.y}px` }">
        <div class="pop-title" :class="{ 'close-requested': deckCloseRequested(hover.row) }">{{ labelOf(hover.row) }}</div>
        <template v-for="(line, i) in linesOf(hover.row)" :key="i">
          <div v-if="line.kind === 'group'" class="pop-group">{{ line.name }}</div>
          <div v-else class="pop-card" :class="{ grouped: line.grouped }" :style="line.depth > 0 ? { marginLeft: `${line.depth * 10}px` } : undefined">
            <span class="codicon" :class="cardIcon(line.cardKind)" />
            <span :class="{ 'close-requested': line.closeRequested }">{{ line.name }}</span>
          </div>
        </template>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.terminals-view {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  font-size: 13px;
}
.warn-note {
  display: flex;
  gap: 6px;
  padding: 6px 12px;
  color: var(--vscode-errorForeground);
  word-break: break-word;
}
.empty-note {
  padding: 8px 12px;
  color: var(--vscode-descriptionForeground);
}
.pane-header {
  flex: none;
  height: 22px;
  display: flex;
  align-items: center;
  padding-left: 2px;
  font-size: 11px;
  font-weight: 700;
  cursor: pointer;
  border-top: 1px solid var(--vscode-sideBarSectionHeader-border);
  background: var(--vscode-sideBarSectionHeader-background);
  color: var(--vscode-sideBarSectionHeader-foreground);
}
.pane-header .twisty {
  font-size: 16px;
  margin: 0 2px;
}
.pane-title {
  margin-left: 2px;
  text-transform: uppercase;
  white-space: nowrap;
}
.pane-count {
  margin-left: 8px;
  padding: 0 6px;
  border-radius: 9px;
  font-size: 11px;
  font-weight: 400;
  background: var(--vscode-badge-background);
  color: var(--vscode-badge-foreground);
}
.view-toggle {
  margin-left: auto;
  margin-right: 6px;
  font-size: 14px;
  font-weight: 400;
  opacity: 0.8;
}
.view-toggle:hover {
  opacity: 1;
}
/* 어느 창·탭에도 열려 있지 않은 deck (숨김) — Sessions 뷰가 유일한 꺼내는 곳 */
.row.hidden .row-name {
  font-style: italic;
  opacity: 0.75;
}
.list.others {
  flex: 0 1 auto;
}
/* 앱 헬퍼 연결 점 — 켜지면 초록 (connected), 아니면 흐린 테두리만 (기동 직후·데몬 재시작 직후·다른 빌드 헬퍼) */
.conn-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  border: 1px solid var(--vscode-descriptionForeground);
  box-sizing: border-box;
}
.conn-dot.on {
  border-color: transparent;
  background: var(--vscode-testing-iconPassed, #73c991);
}
.list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
.row {
  display: flex;
  align-items: center;
  height: 22px;
  padding: 0 8px 0 4px;
  white-space: nowrap;
  cursor: pointer;
}
.row:hover {
  background: var(--vscode-list-hoverBackground);
}
.row.open .row-name {
  font-weight: 600;
}
.type-icon {
  flex: none;
  font-size: 16px;
  margin-right: 6px;
  color: var(--vscode-icon-foreground);
}
.row-name {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* 덱 호버 목록 (ticket card-hierarchy) — 표시 전용: pointer-events 없음, 행 아래에 뜬다 */
.deck-pop {
  position: fixed;
  z-index: 1000;
  pointer-events: none;
  min-width: 140px;
  max-width: 320px;
  padding: 4px 0;
  font-size: 12px;
  background: var(--vscode-editorHoverWidget-background, var(--vscode-editorWidget-background));
  color: var(--vscode-editorHoverWidget-foreground, var(--vscode-foreground));
  border: 1px solid var(--vscode-editorHoverWidget-border, var(--vscode-widget-border));
  box-shadow: 0 2px 8px var(--vscode-widget-shadow);
  white-space: nowrap;
}
.pop-title {
  padding: 2px 8px 4px;
  font-weight: 600;
  border-bottom: 1px solid var(--vscode-editorHoverWidget-border, var(--vscode-widget-border));
  margin-bottom: 2px;
}
.pop-group {
  padding: 2px 8px 0;
  font-size: 10px;
  text-transform: uppercase;
  color: var(--vscode-descriptionForeground);
}
.pop-card {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 1px 8px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.pop-card.grouped {
  padding-left: 20px;
}
.pop-card .codicon {
  font-size: 13px;
  color: var(--vscode-icon-foreground);
}
.row-desc {
  flex: 0 1000 auto;
  min-width: 0;
  margin-left: 6px;
  font-size: 0.9em;
  color: var(--vscode-descriptionForeground);
  overflow: hidden;
  text-overflow: ellipsis;
}
/* others 행의 종류 표지 — 앱은 app, 서비스는 단위·통로 */
.row-tag {
  flex: 0 0 auto;
  margin-left: 6px;
  padding: 0 4px;
  border-radius: 3px;
  font-size: 0.8em;
  color: var(--vscode-badge-foreground);
  background: var(--vscode-badge-background);
  white-space: nowrap;
}
.row-meta {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
  font-size: 0.85em;
  color: var(--vscode-descriptionForeground);
}
.row-meta .codicon {
  font-size: 14px;
}
.row-meta .kill {
  display: none;
  cursor: pointer;
  color: var(--vscode-icon-foreground);
}
.row:hover .kill {
  display: inline-block;
}
.rename {
  flex: 1;
  min-width: 0;
  height: 18px;
  font: inherit;
  background: var(--vscode-input-background);
  color: var(--vscode-input-foreground);
  border: 1px solid var(--vscode-focusBorder);
  outline: none;
  padding: 0 4px;
}
.profiles {
  flex: none;
  display: flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 8px 0 4px;
  border-bottom: 1px solid var(--vscode-sideBarSectionHeader-border);
}
.profile-select {
  flex: 1;
  min-width: 0;
  height: 20px;
  font: inherit;
  font-size: 12px;
  background: var(--vscode-input-background);
  color: var(--vscode-input-foreground);
  border: 1px solid var(--vscode-input-border, transparent);
  outline: none;
}
.profiles .action {
  flex: none;
  font-size: 16px;
  padding: 2px;
  border-radius: 3px;
  cursor: pointer;
  color: var(--vscode-icon-foreground);
}
.profiles .action:hover {
  background: var(--vscode-toolbar-hoverBackground);
}
.profiles .action.disabled {
  opacity: 0.4;
  cursor: default;
}
.profiles .action.disabled:hover {
  background: none;
}
.profile-name {
  padding: 2px 8px 4px;
}
</style>
