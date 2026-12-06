<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import type { EditorGroup, OpenPriority, Tab } from '../../model/editors';
import { cardBarShown, cardsOf, isHtml, isMarkdown, isPdf, isSlview, reloadPreview, tabCloseRequested, tabTitle } from '../../model/editors';
import { openContextMenu, type ContextMenuItem } from '../../model/workbench';
import TerminalBadge from './TerminalBadge.vue';
import { tabDot } from '../../model/notifyFeed';
import { DND_EDITOR, deferOpenUntilMirror, detachEditorTab, multiWindow, requestTabsMove, sessionRoot } from '../../model/sessions';
import { useSessionScope } from './sessionScope';
import { windowLabel } from '../../model/window';
import { DETACH_DX, DETACH_DY, insertIndexAt, pointerOutside } from '../dndUtil';
import { DND_CARD, cardDrag, editorDrag, endEditorDrag, isForeignDrag, readForeignDrop, startTabDrag } from './tabDnd';
import FileIcon from '../widgets/FileIcon.vue';
import InlineNameInput from '../widgets/InlineNameInput.vue';
import { configTooltip, isConfigPath } from '../../model/configfiles';
import { forwardMarked } from '../../model/forwardMark';
import ProgressBar from '../widgets/ProgressBar.vue';
import StripScroll from '../widgets/StripScroll.vue';
import LinkMark from './LinkMark.vue';
import PluginIcon from './PluginIcon.vue';
import { backToParentItems } from '../../model/cardDrawer';

const props = defineProps<{ group: EditorGroup }>();
// 자기 세션의 editors·terminals (ticket session-tab-editor-persist)
const scope = useSessionScope();
const { editors, toggleCardBar, closeEmptyGroup, hostOf, moveCards, moveTabToGroup, openFile, openFolderTab, pinTab, setGroupOpenPriority, toggleGroupLock, toggleHtmlPreview, swapCompare, setActiveTab } = scope.ctx.editors;
const { terminals, createTerminal, requestKill: requestKillTerminal } = scope.ctx.terminals;
const { closeDeck, renameDeck } = scope.ctx.decks;
const dotOfTab = (tab: Tab) => tabDot(scope.ctx, tab);

// 열기 우선순위 (ticket editor-group-open-priority) — 아이콘 클릭은 보통 → high → low → 보통 순환, 빈 영역 우클릭 메뉴는 직접 선택
const PRIORITY_ICON: Record<'high' | 'low' | 'normal', string> = { high: 'codicon-arrow-up', low: 'codicon-arrow-down', normal: 'codicon-remove' };
const PRIORITY_TITLE: Record<'high' | 'low' | 'normal', string> = {
  high: 'Open Priority: High (files open here first)', low: 'Open Priority: Low (files open here last)', normal: 'Open Priority: Normal',
};
const priority = computed(() => props.group.openPriority ?? 'normal');
function cyclePriority(): void {
  const next: Record<'high' | 'low' | 'normal', OpenPriority | undefined> = { normal: 'high', high: 'low', low: undefined };
  setGroupOpenPriority(props.group.id, next[priority.value]);
}
function onBarContextMenu(e: MouseEvent): void {
  // 탭·액션 아이콘 위는 제외 — 빈 영역(스트립 바깥·탭 사이 여백) 우클릭만 그룹 메뉴
  if ((e.target as HTMLElement).closest('.tab, .group-action')) return;
  e.preventDefault();
  const item = (label: string, p: OpenPriority | undefined): ContextMenuItem =>
    ({ label, checked: (props.group.openPriority ?? undefined) === p, run: () => setGroupOpenPriority(props.group.id, p) });
  openContextMenu(e.clientX, e.clientY, [
    item('Open Priority: High', 'high'),
    item('Open Priority: Normal', undefined),
    item('Open Priority: Low', 'low'),
    { separator: true },
    { label: 'Lock Group', checked: !!props.group.locked, enabled: props.group.tabs.length > 0, run: () => toggleGroupLock(props.group.id) },
  ]);
}

// 활성 탭(덱이면 보이는 card)이 HTML·마크다운 편집기면 그룹 액션에 프리뷰 전환 아이콘, 프리뷰면 소스 복귀·수동 갱신 아이콘
const activeOf = () => {
  const t = props.group.tabs.find((x) => x.id === props.group.activeTabId);
  return t?.kind === 'deck' ? t.cards.tabs.find((c) => c.id === t.cards.activeTabId) : t;
};
const htmlActive = computed(() => {
  const t = activeOf();
  return t && t.kind === 'file' && (isHtml(t.path) || isMarkdown(t.path)) ? t.id : null;
});
// .slview (ticket superlite-only-viewer) — 뷰 탭이면 구성 파일 원문 열기, 구성 파일 편집기면 뷰 열기. 제자리 전환이 아니라 탭을 따로
// 연다 — 뷰를 닫으면 그 안의 터미널이 끝나기 때문
const slviewActive = computed(() => {
  const t = props.group.tabs.find((x) => x.id === props.group.activeTabId);
  if (t?.kind === 'deck' && t.slview !== undefined) return { path: t.slview, source: true };
  return t?.kind === 'file' && isSlview(t.path) ? { path: t.path, source: false } : null;
});
const previewActive = computed(() => {
  const t = activeOf();
  return t && t.kind === 'preview' ? t : null;
});
// PDF 뷰어 탭이면 수동 Reload (ticket viewer-pdf — 자동 갱신이 기본 off 라 반드시 함께 둔다)
const pdfActive = computed(() => {
  const t = activeOf();
  return t && t.kind === 'file' && isPdf(t.path) ? t : null;
});
// 비교 탭(두 파일 diff)이면 좌우 바꾸기 아이콘 (ticket explorer-compare-selected)
const compareActive = computed(() => {
  const t = activeOf();
  return t && t.kind === 'diff' && t.against !== undefined ? t.id : null;
});

// 탭이 넘치면 활성 탭이 보이도록 스크롤 (ticket tab-strip-overflow) — 렌더 뒤에
const strip = ref<InstanceType<typeof StripScroll> | null>(null);
watch(() => props.group.activeTabId, () => void nextTick(() => strip.value?.reveal('.tab.active')), { immediate: true });

/** URL 탭 툴팁 — 라벨 아래 전체 주소. 라벨은 쿼리·해시가 없고 탭 폭 상한에서 잘린다 (ticket editor-tab-max-width) */
function urlTooltip(tab: Extract<Tab, { kind: 'url' }>): string {
  return tab.url === '' ? tabTitle(tab) : `${tabTitle(tab)}\n${tab.url}`;
}
function iconName(tab: Tab): string {
  // diff 탭 이름은 "x (Working Tree)" 라서 아이콘은 실제 파일명으로 찾는다
  return tab.path.slice(tab.path.lastIndexOf('/') + 1);
}
/** 아이콘을 정하는 탭 — 덱은 첫 card (제목이 첫 card 이름을 따르는 것과 같다) */
function iconTab(tab: Tab): Tab {
  return tab.kind === 'deck' ? tab.cards.tabs[0] ?? tab : tab;
}
/** 탭의 미저장 점 — 덱은 card 중 하나라도 */
function dirtyOf(tab: Tab): boolean {
  return tab.kind === 'deck' ? tab.cards.tabs.some((c) => c.dirty) : tab.dirty;
}
/** 플러그인 뷰 배지 (ctx.setBadge) — 덱이면 활성 card, 없으면 배지를 든 아무 card (single 덱으로 감싼 플러그인 카드도 보이게, ticket agent-plugin-card) */
function badgeOf(tab: Tab): string | undefined {
  if (tab.kind === 'plugin') return tab.badge;
  if (tab.kind !== 'deck') return undefined;
  const badge = (c: Tab | undefined) => (c?.kind === 'plugin' ? c.badge : undefined);
  const active = tab.cards.tabs.find((c) => c.id === tab.cards.activeTabId);
  return badge(active) ?? tab.cards.tabs.map(badge).find((b) => b);
}

// 같은 이름의 탭이 그룹에 여럿이면 구분용 디렉토리 힌트를 붙인다 (VS Code 동일). 덱(multi)·이름을 붙인 탭은 경로가 없어 대상 밖
const descriptions = computed(() => {
  const byName = new Map<string, Tab[]>();
  for (const t of props.group.tabs) {
    if (t.kind === 'deck' || (t.deckName ?? t.label ?? null) !== null) continue;
    byName.set(t.name, [...(byName.get(t.name) ?? []), t]);
  }
  const out = new Map<string, string>();
  for (const tabs of byName.values()) {
    if (tabs.length < 2) continue;
    for (const t of tabs) out.set(t.id, dirHint(t.path));
  }
  return out;
});

/** 경로의 디렉토리 부분을 짧게 — 루트 상대는 그대로, 절대 경로는 "D:\…\마지막폴더" 로 축약 */
function dirHint(path: string): string {
  const dir = path.slice(0, Math.max(path.lastIndexOf('/'), 0));
  if (dir === '') return '';
  const segs = dir.split('/');
  const winAbs = /^[a-zA-Z]:$/.test(segs[0]);
  if (!winAbs && segs[0] !== '') return dir;
  const sep = winAbs ? '\\' : '/';
  if (segs.length <= 2) return segs.join(sep);
  return `${segs[0]}${sep}…${sep}${segs[segs.length - 1]}`;
}

// 터미널 탭 (ticket term-list-reconnect): 닫기·휠 클릭·Ctrl+W 는 detach — tmux 세션은 백그라운드에
// 남는다. Ctrl+닫기·Ctrl+휠 클릭은 강제 종료 (확인 후 tmux 세션 kill). Ctrl 을 누른 동안 닫기 버튼이
// 붉게 바뀌어 둘을 구분한다 — 단 마우스가 탭바 위에 있을 때만 (사용자 지시 2026-09-10: 터미널에서
// Ctrl+C 류를 칠 때마다 × 가 붉어지는 것이 거슬린다). tmux 세션이 없는 탭(plain)은 Ctrl 이어도 그냥 닫는다
const ctrlHeld = ref(false);
const hovering = ref(false);
const onKey = (e: KeyboardEvent) => { ctrlHeld.value = e.ctrlKey; };
const onBlur = () => { ctrlHeld.value = false; };
onMounted(() => {
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('keyup', onKey, true);
  window.addEventListener('blur', onBlur);
});
onUnmounted(() => {
  window.removeEventListener('keydown', onKey, true);
  window.removeEventListener('keyup', onKey, true);
  window.removeEventListener('blur', onBlur);
});
function killable(tab: Tab): boolean {
  if (tab.kind === 'deck') return true;
  return tab.kind === 'terminal' && terminals.list.some((t) => t.id === tab.term && t.tmux !== undefined);
}
/** 닫기 (ticket deck-card-model) — 덱의 × 는 숨김(보존 card 는 남고 터미널은 detach, 비보존 card 는 제거), Ctrl+× 는 deck 과 card
 *  전부 제거 (보존 card 가 있으면 확인창). single card 의 탭도 같은 길 (card 하나짜리 덱, ticket deck-unify-all-tabs). 옛 저장본의 터미널 탭은 종전대로 */
function onClose(tab: Tab, e?: MouseEvent) {
  if (tab.kind === 'terminal' && e?.ctrlKey && killable(tab)) {
    requestKillTerminal(tab.term);
    return;
  }
  void closeDeck(props.group.id, tab.id, e?.ctrlKey ? 'remove' : 'hide');
}

// 탭 더블클릭 (사용자 결정 2026-10-02) — 임시(preview) 탭은 고정, 그 밖은 덱 이름 변경 (single 이고 연동 중이면 card 이름도). 빈 값은 기본 이름으로
const renaming = ref<string | null>(null);
function onTabDblClick(tab: Tab): void {
  if (tab.preview) pinTab(props.group.id, tab.id);
  else if (tab.kind !== 'settings' && tab.kind !== 'downloads') {
    editors.pendingFocus = false; // 탭 클릭이 세운 편집기 포커스 요청 — 남기면 편집기가 입력창의 포커스를 가져간다
    renaming.value = tab.id;
  }
}
function commitRename(tab: Tab, name: string): void {
  renaming.value = null;
  // 그대로 확정(blur 포함)은 무동작 — 보이던 제목("a.txt (+1)")이 덱 이름으로 굳지 않게
  if (name === tabTitle(tab)) return;
  void renameDeck(props.group.id, tab.id, name);
}
/** 탭 우클릭 (ticket deck-card-model, 사용자 결정 2026-10-01) — 새 창으로 분리(앱의 다중 창에서만), 새 터미널 card, card 바 숨기기·보이기 */
function onTabContextMenu(e: MouseEvent, tab: Tab): void {
  e.preventDefault();
  e.stopPropagation();
  const x = e.screenX - DETACH_DX;
  const y = e.screenY - DETACH_DY;
  openContextMenu(e.clientX, e.clientY, [
    ...backToParentItems(scope.ctx, tab),
    { label: 'Move into New Window', icon: 'window', enabled: multiWindow() && tab.kind !== 'downloads', run: () => detachEditorTab(props.group.id, tab.id, x, y) },
    { separator: true },
    { label: 'Rename', icon: 'edit', enabled: fixed(tab) === false, run: () => { renaming.value = tab.id; } },
    { separator: true },
    { label: 'New Terminal Card', icon: 'terminal', keybinding: 'Alt+N', enabled: fixed(tab) === false, run: () => void createTerminal({ groupId: props.group.id, host: tab.id }) },
    { label: cardBarShown(tab) ? 'Hide Card Bar' : 'Show Card Bar', icon: cardBarShown(tab) ? 'eye-closed' : 'eye', keybinding: 'Alt+C', enabled: fixed(tab) === false, run: () => toggleCardBar(props.group.id, tab.id) },
  ]);
}
/** 고정 탭 (설정·다운로드) — 덱이 아니라 이름 변경·card 가 없다 */
function fixed(tab: Tab): boolean {
  return tab.kind === 'settings' || tab.kind === 'downloads';
}
/** 덱 탭의 활성 터미널 카드 인스턴스 — 배지의 바닥 신호(벨·활동) */
function deckInst(tab: Tab) {
  if (tab.kind !== 'deck') return undefined;
  const c = tab.cards.tabs.find((c) => c.id === tab.cards.activeTabId);
  return c?.kind === 'terminal' ? terminals.list.find((t) => t.id === c.term) : undefined;
}

function onDragStart(e: DragEvent, tab: Tab) {
  // setData 는 Firefox 의 드래그 시작 요건 — 실제 식별은 tabDrag 모듈 상태로 한다
  e.dataTransfer?.setData('text/plain', tab.id);
  // 다른 창의 탭바가 출처(창·세션·root)를 알 수 있게 — root 가 같은 세션에만 붙일 수 있다
  if (multiWindow()) {
    e.dataTransfer?.setData(
      DND_EDITOR,
      JSON.stringify({ window: windowLabel, session: scope.id, root: sessionRoot(scope.id), groupId: props.group.id, tabId: tab.id }),
    );
  }
  if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
  startTabDrag(props.group.id, tab.id);
}

// 출처 창의 dragend — 아무 존도 받지 않았고 포인터가 창 밖이면 새 창으로 분리 (세션 탭과 같은 판정)
function onDragEnd(e: DragEvent) {
  if (editorDrag.kind === 'tab' && multiWindow() && e.dataTransfer?.dropEffect === 'none' && pointerOutside(e)) {
    detachEditorTab(editorDrag.groupId, editorDrag.tabId, e.screenX - DETACH_DX, e.screenY - DETACH_DY);
  }
  dropIndex.value = null;
  foreign.value = 'none';
  cancelHoverOpen();
  endEditorDrag();
}

// 탭 드래그의 삽입 지점 (탭 인덱스 기준) — 삽입선 표시와 드롭 위치에 쓴다.
// foreign = 다른 창에서 끌고 온 에디터 탭·탐색기 경로 (dragover 중엔 타입만 읽힌다 — 탭이면 삽입선)
const dropIndex = ref<number | null>(null);
const foreign = ref<'none' | 'tab' | 'file'>('none');
// cardOver = card 바에서 끌고 온 card — 놓으면 그 card 하나로 새 덱 탭, 혼자인 card 면 그 탭을 옮긴다 (ticket deck-card-membership-events, 사용자 요청 2026-10-11)
const cardOver = ref(false);
// 삽입선을 보이는 드래그 — 탭 이동과 타이틀바 새 탭 아이콘, card (파일·폴더 드롭은 끝에 붙는다)
const tabDragging = computed(() => editorDrag.kind === 'tab' || editorDrag.kind === 'new-folder' || editorDrag.kind === 'new-terminal' || foreign.value === 'tab' || cardOver.value);

function markForeign(e: DragEvent): void {
  if (isForeignDrag(e)) foreign.value = e.dataTransfer?.types.includes(DND_EDITOR) ? 'tab' : 'file';
  markCard(e);
}
/** 끌고 온 card 가 탭에 혼자인가 — 그러면 새 덱 대신 그 탭을 옮긴다 (결과가 같다) */
function loneCard(src: NonNullable<typeof cardDrag.src>): boolean {
  const host = hostOf(src.hostTabId, src.groupId)?.tab;
  return host !== undefined && cardsOf(host).length === 1;
}
/** 같은 세션의 card 바에서 온 card 만 받는다. 보존 card 를 새 덱으로 옮기는 것은 보관소 거울을 받은 뒤에만 (CardList 와 같은 이유 — 그 전의
 *  이동은 보관소에 닿지 못한다) */
function markCard(e: DragEvent): void {
  const src = cardDrag.src;
  cardOver.value = src !== null && src.ctx === scope.ctx && hostOf(src.hostTabId, src.groupId) !== null && e.dataTransfer?.types.includes(DND_CARD) === true
    && (loneCard(src) || scope.ctx.decks.store.live || !scope.ctx.decks.preserved(src.card));
}

// 끄는 중 탭 위에 머물면 그 탭을 연다 (ticket deck-card-drag-add, 사용자 요청 2026-10-15) — 탭·탐색기·card·그룹을 끈 채 다른 탭에 잠시
// 올려 두면 그 탭(덱)이 보여 그 card 바에 놓을 수 있다. 이 창의 끌기만. 순서를 바꾸려 탭을 끌 때도 머문 탭이 잠깐 보이지만, 놓으면 끈 탭이
// 활성이라 결과는 같다
const HOVER_OPEN_MS = 700;
let hoverOpen: { tabId: string; timer: number } | null = null;
function armHoverOpen(tab: Tab): void {
  if (editorDrag.kind === 'none' && cardDrag.src === null && cardDrag.group === null) return;
  if (hoverOpen?.tabId === tab.id) return;
  cancelHoverOpen();
  const tabId = tab.id;
  const timer = tabId === props.group.activeTabId ? 0 : window.setTimeout(() => {
    hoverOpen = null;
    if (props.group.tabs.some((t) => t.id === tabId)) setActiveTab(props.group.id, tabId);
  }, HOVER_OPEN_MS);
  hoverOpen = { tabId, timer };
}
function cancelHoverOpen(): void {
  if (hoverOpen) clearTimeout(hoverOpen.timer);
  hoverOpen = null;
}
onUnmounted(cancelHoverOpen);

// 탭 위 드래그 — 좌/우 절반 기준으로 삽입 지점 결정 (VS Code 동일)
function onTabDragOver(e: DragEvent, i: number) {
  armHoverOpen(props.group.tabs[i]!);
  markForeign(e);
  if (editorDrag.kind === 'none' && foreign.value === 'none' && !cardOver.value) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
  // 파일 드롭은 끝에 붙인다 — 삽입선 없이 드롭만 받는다
  if (!tabDragging.value) return;
  dropIndex.value = insertIndexAt(e, i);
}

// 탭 밖 빈 영역 — 끝에 삽입. 다른 그룹의 탭, 같은 그룹의 순서 변경, 탐색기 파일, 다른 창의 탭 모두 받는다
function onTabsDragOver(e: DragEvent) {
  // 탭 위에서 받지 않는 끌기(그룹 묶음)는 탭이 막지 않아 여기로 올라온다 — 탭 밖일 때만 머묾을 걷는다
  if (!(e.target as HTMLElement).closest('.tab')) cancelHoverOpen();
  markForeign(e);
  if (editorDrag.kind === 'none' && foreign.value === 'none' && !cardOver.value) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
  if (tabDragging.value) dropIndex.value = props.group.tabs.length;
}

function onTabsDrop(e: DragEvent) {
  cancelHoverOpen();
  if (editorDrag.kind === 'none' && foreign.value === 'none' && !cardOver.value) return;
  e.preventDefault();
  if (cardOver.value && cardDrag.src) {
    const src = cardDrag.src;
    // null 로 되돌려 출처 card 바도 끌기 상태를 걷는다 (CardList 의 watch)
    cardDrag.src = null;
    const index = dropIndex.value ?? props.group.tabs.length;
    if (loneCard(src)) moveTabToGroup(src.groupId, src.hostTabId, props.group.id, index);
    else moveCards(src.groupId, src.hostTabId, [src.card.id], null, { groupId: props.group.id, index });
  } else if (foreign.value !== 'none') {
    onForeignDrop(e);
  } else if (editorDrag.kind === 'tab') {
    moveTabToGroup(editorDrag.groupId, editorDrag.tabId, props.group.id, dropIndex.value ?? undefined);
  } else if (editorDrag.kind === 'folder') {
    openFolderTab(editorDrag.path, { groupId: props.group.id });
  } else if (editorDrag.kind === 'new-folder') {
    openFolderTab('', { groupId: props.group.id, index: dropIndex.value ?? undefined });
  } else if (editorDrag.kind === 'new-terminal') {
    createTerminal({ groupId: props.group.id, index: dropIndex.value ?? undefined });
  } else {
    void openFile(editorDrag.path, { groupId: props.group.id });
  }
  dropIndex.value = null;
  foreign.value = 'none';
  cardOver.value = false;
  endEditorDrag();
}

// 자식 요소 사이 이동은 leave 가 아니다 — 삽입선·foreign 이 깜빡이지 않게
function onTabsDragLeave(e: DragEvent) {
  if ((e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) return;
  cancelHoverOpen();
  dropIndex.value = null;
  foreign.value = 'none';
  cardOver.value = false;
}

// 다른 창의 에디터 탭 병합·탐색기 경로 열기 — 같은 root 의 세션에만 (readForeignDrop 이 검사). 탭 상태는
// 출처 창에 있으니 이동을 요청한다 (출처가 탭을 떼어 핸드오프를 보내온다), 경로는 여기서 연다
function onForeignDrop(e: DragEvent) {
  const d = readForeignDrop(e);
  if (!d) return;
  if (d.kind === 'tab') {
    requestTabsMove(d.window, { fromSession: d.session, editorTab: { groupId: d.groupId, tabId: d.tabId } }, {
      toGroupId: props.group.id,
      toIndex: dropIndex.value ?? undefined,
    });
  } else if (deferOpenUntilMirror({ kind: d.kind, path: d.path })) {
    // 이 창의 활성 세션이 자리표시(연결 없음)다 — 미러가 붙는 대로 열린다
  } else if (d.kind === 'folder') {
    openFolderTab(d.path, { groupId: props.group.id });
  } else {
    void openFile(d.path, { groupId: props.group.id });
  }
}
</script>

<template>
  <div class="tabbar" @mouseenter="hovering = true" @mouseleave="hovering = false" @contextmenu="onBarContextMenu">
    <!-- 탭 목록만 스크롤 영역 — 그룹 액션은 밖에 고정. 빈 영역 드롭(끝에 삽입)은 스트립 루트가 받는다 -->
    <StripScroll ref="strip" class="tabs" @dragover="onTabsDragOver" @dragleave="onTabsDragLeave($event)" @drop="onTabsDrop">
      <div
        v-for="(tab, i) in group.tabs"
        :key="tab.id"
        class="tab"
        :class="{
          active: tab.id === group.activeTabId,
          dirty: dirtyOf(tab),
          preview: tab.preview,
          orphaned: editors.orphaned.has(tab.path),
          'drop-before': tabDragging && dropIndex === i,
          'drop-after': tabDragging && dropIndex === i + 1 && i === group.tabs.length - 1,
        }"
        :title="tab.kind === 'url' ? urlTooltip(tab) : tab.kind === 'terminal' || tab.kind === 'deck' || tab.kind === 'settings' || tab.kind === 'downloads' || tab.kind === 'plugin' ? tabTitle(tab) : isConfigPath(tab.path) ? configTooltip(tab.path) : tab.path"
        :draggable="renaming !== tab.id"
        @dragstart="onDragStart($event, tab)"
        @dragend="onDragEnd($event)"
        @dragover="onTabDragOver($event, i)"
        @click="setActiveTab(group.id, tab.id)"
        @dblclick="onTabDblClick(tab)"
        @mousedown.middle.prevent="onClose(tab, $event)"
        @contextmenu="onTabContextMenu($event, tab)"
      >
        <!-- 워크스페이스 복원으로 문서를 읽는 중 — 탭 아래쪽 진행선 (탐색기 로딩과 같은 위젯) -->
        <ProgressBar v-if="editors.loadingTabs.has(tab.id)" class="tab-progress" />
        <!-- 아이콘 — 덱은 첫 card 의 것 (iconTab) -->
        <!-- 연결된 card 면 아이콘 오른쪽 아래에 사슬 (ticket card-link-drawer) -->
        <span class="icon-slot">
          <span v-if="iconTab(tab).kind === 'terminal'" class="codicon codicon-terminal tab-icon" />
          <span v-else-if="iconTab(tab).kind === 'deck'" class="codicon codicon-layers tab-icon" />
          <span v-else-if="iconTab(tab).kind === 'folder'" class="codicon codicon-folder tab-icon" />
          <span v-else-if="iconTab(tab).kind === 'url'" class="codicon codicon-globe tab-icon" :class="{ 'fwd-external': forwardMarked(iconTab(tab).id) }" />
          <span v-else-if="iconTab(tab).kind === 'settings' || isConfigPath(iconTab(tab).path)" class="codicon codicon-settings-gear tab-icon" />
          <span v-else-if="iconTab(tab).kind === 'downloads'" class="codicon codicon-cloud-download tab-icon" />
          <PluginIcon v-else-if="iconTab(tab).kind === 'plugin'" class="tab-icon" :plugin-id="(iconTab(tab) as Extract<Tab, { kind: 'plugin' }>).pluginId" :icon="(iconTab(tab) as Extract<Tab, { kind: 'plugin' }>).icon" />
          <FileIcon v-else :name="iconName(iconTab(tab))" />
          <LinkMark :card="iconTab(tab)" />
        </span>
        <InlineNameInput
          v-if="renaming === tab.id"
          class="tab-rename"
          :initial="tabTitle(tab)"
          :validate="() => null"
          @commit="(v: string) => commitRename(tab, v)"
          @cancel="renaming = null"
          @click.stop
          @dblclick.stop
        />
        <span v-else class="tab-label" :class="{ 'close-requested': tabCloseRequested(tab) }">{{ tabTitle(tab) }}</span>
        <!-- 플러그인 뷰의 상태 배지 (ctx.setBadge, ticket plugin-views) — 덱은 card 의 것을 모아 (ticket agent-plugin-card) -->
        <span v-if="badgeOf(tab)" class="tab-badge">{{ badgeOf(tab) }}</span>
        <!-- 상태 점 요약 (ticket agent-hooks-status): 탭 자신 + 카드들의 노랑/초록, 바닥 신호(벨·활동)는 터미널 탭 자신 것만 -->
        <TerminalBadge :inst="tab.kind === 'terminal' ? terminals.list.find((t) => t.id === tab.term) : deckInst(tab)" :dot="dotOfTab(tab)" />
        <span v-if="descriptions.get(tab.id)" class="tab-description">{{ descriptions.get(tab.id) }}</span>
        <span class="tab-actions">
          <span
            class="tab-action"
            :class="{ kill: ctrlHeld && hovering && killable(tab) }"
            :title="killable(tab) ? (ctrlHeld ? 'Kill Terminal' : 'Close (Ctrl+click: Kill Terminal)') : undefined"
            @click.stop="onClose(tab, $event)"
          >
            <span class="codicon codicon-close" />
            <span v-if="dirtyOf(tab)" class="codicon codicon-circle-filled" />
          </span>
        </span>
      </div>
    </StripScroll>
    <div class="group-actions">
      <span v-if="compareActive" class="group-action" title="Swap Left and Right Side" @click="swapCompare(group.id, compareActive)">
        <span class="codicon codicon-arrow-swap" />
      </span>
      <span v-if="htmlActive" class="group-action" title="Open Preview (Ctrl+Shift+V)" @click="toggleHtmlPreview(group.id, htmlActive)">
        <span class="codicon codicon-open-preview" />
      </span>
      <span v-if="slviewActive" class="group-action" :title="slviewActive.source ? 'Show Source (Ctrl+Shift+V)' : 'Open View (Ctrl+Shift+V)'" @click="openFile(slviewActive.path, { source: slviewActive.source })">
        <span class="codicon" :class="slviewActive.source ? 'codicon-code' : 'codicon-open-preview'" />
      </span>
      <span v-if="pdfActive" class="group-action" title="Reload" @click="reloadPreview(pdfActive.path)">
        <span class="codicon codicon-refresh" />
      </span>
      <template v-if="previewActive">
        <span class="group-action" title="Reload Preview" @click="reloadPreview(previewActive.path)">
          <span class="codicon codicon-refresh" />
        </span>
        <span class="group-action" title="Show Source (Ctrl+Shift+V)" @click="toggleHtmlPreview(group.id, previewActive.id)">
          <span class="codicon codicon-code" />
        </span>
      </template>
      <!-- 열기 우선순위 (editor-group-open-priority): high/low 는 화살표가 항상, 보통은 hover 시에만. 클릭은 순환, 설정은 빈 영역 우클릭 메뉴로도 -->
      <span
        class="group-action priority"
        :class="{ set: priority !== 'normal' }"
        :title="PRIORITY_TITLE[priority] + ' — click to cycle'"
        @click="cyclePriority"
      >
        <span class="codicon" :class="PRIORITY_ICON[priority]" />
      </span>
      <!-- 그룹 잠금 (editor-group-empty-lock): 잠기면 채워진 자물쇠가 항상, 아니면 hover 시에만 열린 자물쇠. 빈 그룹은 잠글 수 없다 -->
      <span
        v-if="group.tabs.length"
        class="group-action lock"
        :class="{ locked: group.locked }"
        :title="group.locked ? 'Unlock Group' : 'Lock Group (keeps layout when a neighbor empties)'"
        @click="toggleGroupLock(group.id)"
      >
        <span class="codicon" :class="group.locked ? 'codicon-lock' : 'codicon-unlock'" />
      </span>
      <!-- 빈 그룹 닫기 — 잠금과 무관한 직접 닫기. 하나뿐인 그룹은 닫을 수 없다 -->
      <span v-if="!group.tabs.length && editors.groups.length > 1" class="group-action" title="Close Group" @click="closeEmptyGroup(group.id)">
        <span class="codicon codicon-close" />
      </span>
      <!-- 새 터미널·폴더 탭 버튼은 타이틀바 오른쪽 (전역 동작 — 탭이 없는 그룹에서도 보여야 한다). 분할은 팔레트 View: Split Editor -->
    </div>
  </div>
</template>

<style scoped>
.tabbar {
  position: relative;
  display: flex;
  height: 35px;
  flex-shrink: 0;
  background: var(--vscode-editorGroupHeader-tabsBackground);
}
/* WHY: VS Code 는 탭바 하단 1px 라인을 overlay(z9)로 깔고 active 탭이 z10 으로 덮는다 */
.tabbar::after {
  content: '';
  position: absolute;
  left: 0;
  bottom: 0;
  width: 100%;
  height: 1px;
  background: var(--vscode-editorGroupHeader-tabsBorder);
  z-index: 9;
  pointer-events: none;
}
.tabs {
  flex: 1;
}
.tab {
  position: relative;
  display: flex;
  align-items: center;
  height: 35px;
  /* 이름이 긴 탭(쿼리가 긴 URL 등)이 탭 줄을 차지하지 않게 — 넘치는 이름은 라벨에서 말줄임 (ticket editor-tab-max-width) */
  max-width: 200px;
  padding-left: 10px;
  flex-shrink: 0;
  border-right: 1px solid var(--vscode-tab-border);
  background: var(--vscode-tab-inactiveBackground);
  color: var(--vscode-tab-inactiveForeground);
  cursor: pointer;
}
.tab :deep(.tab-progress) {
  top: auto;
  bottom: 0;
}
.tab.active {
  background: var(--vscode-tab-activeBackground);
  color: var(--vscode-tab-activeForeground);
}
.tab.active::before {
  content: '';
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 1px;
  background: var(--vscode-tab-activeBorderTop);
  z-index: 6;
}
.tab.active::after {
  content: '';
  position: absolute;
  bottom: 0;
  left: 0;
  right: 0;
  height: 1px;
  background: var(--vscode-tab-activeBorder);
  z-index: 10;
}
/* 아이콘과 겹치는 연결 표시(LinkMark)의 자리 — 표시의 테두리는 탭 바탕색 */
.icon-slot {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  --link-halo: var(--vscode-tab-inactiveBackground);
}
.tab.active .icon-slot {
  --link-halo: var(--vscode-tab-activeBackground);
}
.tab-icon {
  font-size: 16px;
  margin-right: 6px;
  flex-shrink: 0;
}
/* 포워드 주소로 외부 브라우저를 연 URL 탭 (ticket url-tab-external-forward-mark) — 닫으면 외부 브라우저가 끊긴다 */
.tab-icon.fwd-external {
  color: var(--sl-forward-external);
}
.tab-label {
  font-size: 13px;
  line-height: 35px;
  /* WHY: VS Code monaco-icon-label 은 아이콘 16px + padding-right 6px */
  margin-left: 6px;
  white-space: nowrap;
  /* 탭 상한에 닿으면 라벨만 줄어든다 — 아이콘·배지·상태 점·닫기는 flex-shrink 0 */
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tab.preview .tab-label {
  font-style: italic;
}
/* 덱 이름 입력 — 탭 라벨 자리 (InlineNameInput 의 기본 폭은 트리 행 기준이라 탭에 맞춘다) */
.tab-rename {
  width: 160px;
  margin-left: 6px;
}
/* 이름 중복 구분 힌트 — VS Code label-description 상당 (작고 흐리게) */
.tab-description {
  margin-left: 6px;
  font-size: 11px;
  line-height: 35px;
  white-space: nowrap;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  opacity: 0.7;
}
/* 외부 삭제된 파일 — 라벨 취소선 (VS Code monaco-icon-label.strikethrough 동일) */
.tab.orphaned .tab-label {
  text-decoration: line-through;
}
.tab-actions {
  width: 28px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.tab-action {
  width: 20px;
  height: 20px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 5px;
}
.tab-action:hover {
  background: var(--vscode-toolbar-hoverBackground);
}
.tab-action .codicon {
  font-size: 16px;
}
/* 탭 드래그 삽입선 — box-shadow 라 레이아웃이 밀리지 않는다 */
.tab.drop-before {
  box-shadow: inset 2px 0 0 var(--vscode-focusBorder);
}
.tab.drop-after {
  box-shadow: inset -2px 0 0 var(--vscode-focusBorder);
}
/* 닫기 버튼: active 탭은 항상, inactive 탭은 hover 시에만 */
.tab:not(.dirty):not(.active):not(:hover) .codicon-close {
  visibility: hidden;
}
/* Ctrl 을 누른 동안 터미널 탭의 닫기 = 강제 종료 — 붉게 */
.tab-action.kill .codicon-close {
  color: var(--vscode-errorForeground);
}
/* dirty 탭: ● 표시, 버튼에 hover 하면 × 로 교체 */
.codicon-circle-filled {
  display: none;
}
.tab.dirty .codicon-close {
  display: none;
}
.tab-badge {
  flex-shrink: 0;
  margin-left: 4px;
  padding: 0 5px;
  border-radius: 8px;
  font-size: 10px;
  line-height: 15px;
  background: var(--vscode-badge-background);
  color: var(--vscode-badge-foreground);
}
.tab.dirty .codicon-circle-filled {
  display: block;
}
.tab.dirty .tab-action:hover .codicon-close {
  display: block;
}
.tab.dirty .tab-action:hover .codicon-circle-filled {
  display: none;
}
.group-actions {
  display: flex;
  align-items: center;
  flex-shrink: 0;
  padding: 0 8px;
  gap: 4px;
}
.group-action {
  width: 20px;
  height: 20px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 5px;
  cursor: pointer;
  color: var(--vscode-foreground);
}
.group-action:hover {
  background: var(--vscode-toolbar-hoverBackground);
}
/* 잠금·우선순위 아이콘: 안 잠긴·보통 그룹은 탭바 hover 중에만 보인다 */
.lock:not(.locked),
.priority:not(.set) {
  visibility: hidden;
}
.tabbar:hover .lock,
.tabbar:hover .priority {
  visibility: visible;
}
</style>
