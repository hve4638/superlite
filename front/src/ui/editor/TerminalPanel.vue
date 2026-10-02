<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from 'vue';
import Sash from '../widgets/Sash.vue';
import { useSessionScope } from './sessionScope';
import { TERMINAL_BACKGROUND, attachTerminal, fitTerminal, focusTerminal } from './terminalHost';

// 하단 패널 (ticket scratch-terminal-keys) — 편집기 영역 아래 접이식, 세션마다 하나 (EditorArea 안). 임시 터미널(plain 셸)을
// 패널 안 탭으로 보인다. xterm 은 terminalHost 바인딩이 소유하고 여기는 붙이고 크기를 맞출 뿐 (TerminalView 와 같다).
// 숨겨도 언마운트하지 않는다 — 닫을 때 포커스를 돌려줄 요소를 기억해야 하고, 셸 종료로 마지막 터미널이 빠져도 같은 길을 탄다
const scope = useSessionScope();
const t = scope.ctx.terminals;
const panel = t.panel;

const DEFAULT_HEIGHT = 260;
const MIN_HEIGHT = 80;
const root = ref<HTMLElement | null>(null);

function titleOf(id: number): string {
  return t.terminals.list.find((i) => i.id === id)?.title ?? 'Terminal';
}

// ---- 높이 — 시작점 기준 누적 델타 (Sash). 위로 끌면 커진다. 편집기 영역에 최소 한 줄 몫은 남긴다
let startHeight = 0;
function onDragStart(): void {
  startHeight = root.value?.getBoundingClientRect().height ?? DEFAULT_HEIGHT;
}
function onResize(dy: number): void {
  const area = root.value?.parentElement?.getBoundingClientRect().height ?? Infinity;
  panel.height = Math.max(MIN_HEIGHT, Math.min(area - MIN_HEIGHT, startHeight - dy));
}

// ---- xterm 붙이기 — 터미널마다 호스트 div 하나, 보이는 것만 크기가 있어 fit 된다 (숨은 것은 fitTerminal 이 건너뛴다)
const hostIds = new WeakMap<Element, number>();
const ro = new ResizeObserver((entries) => {
  for (const e of entries) {
    const id = hostIds.get(e.target);
    if (id !== undefined) fitTerminal(id);
  }
});
function setHost(id: number, el: unknown): void {
  if (!(el instanceof HTMLElement) || hostIds.has(el)) return;
  hostIds.set(el, id);
  attachTerminal(id, el);
  ro.observe(el);
}
onBeforeUnmount(() => ro.disconnect());

// ---- 포커스 — 요청(focusSeq)마다 활성 임시 터미널로. 패널에 들어올 때 직전 포커스를 기억했다가 패널을 닫으면 돌려준다
//      (VS Code 의 Ctrl+` 로 편집기 ↔ 터미널 왕복). model 은 DOM 을 모르므로 focused 는 여기서 적는다
let prevFocus: HTMLElement | null = null;
watch(() => panel.focusSeq, () => {
  void nextTick(() => {
    if (panel.active === null) return;
    fitTerminal(panel.active);
    focusTerminal(panel.active);
  });
});
function onFocusIn(e: FocusEvent): void {
  const from = e.relatedTarget;
  if (from instanceof HTMLElement && !root.value?.contains(from)) prevFocus = from;
  panel.focused = true;
}
function onFocusOut(e: FocusEvent): void {
  const to = e.relatedTarget;
  if (to instanceof Node && root.value?.contains(to)) return;
  panel.focused = false;
}
// 닫힘 — 'pre' 라 DOM 이 숨겨지기 전: 포커스가 아직 안에 있으면 돌려준다
watch(() => panel.open, (open) => {
  if (open || !root.value?.contains(document.activeElement)) return;
  if (prevFocus?.isConnected) prevFocus.focus();
  else (document.activeElement as HTMLElement | null)?.blur();
  panel.focused = false;
});
</script>

<template>
  <div
    v-show="panel.open && panel.terms.length > 0"
    ref="root"
    class="terminal-panel"
    :class="{ maximized: panel.maximized }"
    :style="panel.maximized ? undefined : { height: `${panel.height ?? DEFAULT_HEIGHT}px` }"
    @focusin="onFocusIn"
    @focusout="onFocusOut"
  >
    <Sash v-if="!panel.maximized" direction="horizontal" class="panel-sash" @dragstart="onDragStart" @resize="onResize" />
    <div class="panel-header">
      <span class="panel-title">TERMINAL</span>
      <div class="panel-tabs">
        <div
          v-for="id in panel.terms"
          :key="id"
          class="panel-tab"
          :class="{ active: id === panel.active }"
          :title="titleOf(id)"
          @mousedown.prevent="t.selectScratch(id)"
        >
          <span class="codicon codicon-terminal" />
          <span class="label">{{ titleOf(id) }}</span>
          <span class="codicon codicon-close tab-close" title="Kill Terminal" @mousedown.stop.prevent="t.disposeTerminal(id)" />
        </div>
      </div>
      <div class="panel-actions">
        <span class="codicon codicon-add action" title="New Scratch Terminal" @mousedown.prevent="t.createScratch()" />
        <span
          class="codicon action"
          :class="panel.maximized ? 'codicon-chevron-down' : 'codicon-chevron-up'"
          :title="panel.maximized ? 'Restore Panel Size' : 'Maximize Panel Size'"
          @mousedown.prevent="panel.maximized = !panel.maximized; panel.focusSeq++"
        />
        <span class="codicon codicon-close action" title="Hide Panel (Ctrl+J)" @mousedown.prevent="t.hidePanel()" />
      </div>
    </div>
    <div class="panel-body" :style="{ background: TERMINAL_BACKGROUND }">
      <!-- 브라우저·웹뷰 기본 컨텍스트 메뉴 차단 — 우클릭은 xterm 에 그대로 간다 (TerminalView 와 같다) -->
      <div
        v-for="id in panel.terms"
        v-show="id === panel.active"
        :key="id"
        :ref="(el) => setHost(id, el)"
        class="terminal-view"
        @contextmenu.prevent
      />
    </div>
  </div>
</template>

<style scoped>
.terminal-panel {
  position: relative;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-top: 1px solid var(--vscode-panel-border);
  background: var(--vscode-panel-background);
}
.terminal-panel.maximized {
  flex: 1;
}
.panel-sash {
  top: -2px;
}
.panel-header {
  flex-shrink: 0;
  height: 26px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 8px 0 12px;
  color: var(--vscode-panelTitle-inactiveForeground);
  font-size: 11px;
}
.panel-title {
  color: var(--vscode-panelTitle-activeForeground);
  border-bottom: 1px solid var(--vscode-panelTitle-activeBorder);
  line-height: 20px;
  letter-spacing: 0.04em;
}
.panel-tabs {
  flex: 1;
  min-width: 0;
  display: flex;
  gap: 2px;
  overflow-x: auto;
  scrollbar-width: none;
}
.panel-tab {
  display: flex;
  align-items: center;
  gap: 4px;
  height: 20px;
  padding: 0 2px 0 6px;
  border-radius: 4px;
  cursor: pointer;
  white-space: nowrap;
  font-size: 12px;
}
.panel-tab:hover {
  background: var(--vscode-toolbar-hoverBackground);
}
.panel-tab.active {
  color: var(--vscode-panelTitle-activeForeground);
  background: var(--vscode-toolbar-activeBackground, rgba(128, 128, 128, 0.2));
}
.tab-close {
  visibility: hidden;
  border-radius: 3px;
}
.panel-tab:hover .tab-close,
.panel-tab.active .tab-close {
  visibility: visible;
}
.tab-close:hover,
.action:hover {
  background: var(--vscode-toolbar-hoverBackground);
}
.panel-actions {
  display: flex;
  gap: 2px;
}
.action {
  padding: 2px;
  border-radius: 4px;
  cursor: pointer;
}
.panel-body {
  position: relative;
  flex: 1;
  min-height: 0;
}
/* TerminalView 와 같은 모양 — 8px 패딩, 셀 배수가 아닐 때 하단 정렬 */
.terminal-view {
  position: absolute;
  inset: 0;
  overflow: hidden;
  padding: 8px;
  box-sizing: border-box;
}
.terminal-view :deep(.term-attach) {
  position: relative;
  width: 100%;
  height: 100%;
}
.terminal-view :deep(.xterm) {
  position: absolute;
  bottom: 0;
  left: 0;
  right: 0;
}
.terminal-view :deep(.xterm .composition-view) {
  background: v-bind(TERMINAL_BACKGROUND);
  box-shadow: 0 0 0 1px v-bind(TERMINAL_BACKGROUND);
}
.terminal-view :deep(.xterm .xterm-viewport) {
  background: v-bind(TERMINAL_BACKGROUND) !important;
}
</style>
