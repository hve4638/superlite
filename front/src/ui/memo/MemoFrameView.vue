<script setup lang="ts">
// 메모 묶음 하나 (ticket sticky-memo) — 화면 위 자유 자리의 탭 바 + 본문. 머리 끌기 = 옮기기, 오른쪽 아래 모서리 = 크기,
// 탭을 다른 묶음 머리에 놓으면 묶기, 빈 곳이면 떼기
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import {
  activateTab, checkMemo, deleteMemo, detachMemo, frameTabs, hideMemo, memo, MEMO_COLOR_NAMES, MEMO_COLORS, memoColor, memoPlaces,
  memoTitle, mergeFrame, moveMemoToFrame, moveMemoToPlace, newMemo, placeOf, raiseFrame, setFrameRect, setMemoColor, setMemoText,
  type Memo, type MemoFrame,
} from '../../model/memo';
import { openContextMenu } from '../../model/workbench';
import { dropFrameAt, memoDrag, startDrag } from './drag';

const props = defineProps<{ frame: MemoFrame }>();

const tabs = computed(() => frameTabs(props.frame));
const active = computed<Memo | undefined>(() => tabs.value.find((t) => t.key === props.frame.active) ?? tabs.value[0]);
const ta = ref<HTMLTextAreaElement | null>(null);

function focusIfMine() {
  if (memo.shown && memo.focusFrame === props.frame.id) void nextTick(() => ta.value?.focus());
}
onMounted(focusIfMine);
watch(() => [memo.focusFrame, props.frame.active], focusIfMine);

// 포커스가 가는 순간 바깥 변경을 한 번 확인한다 (그 뒤로는 모델이 1초마다)
function onTextFocus() {
  raiseFrame(props.frame.id);
  if (active.value) void checkMemo(active.value.key);
}
// 바깥 변경으로 본문이 바뀌면 포커스 중인 글자 칸의 커서·스크롤 자리를 지킨다 — 값을 바꾸면 브라우저가 커서를 끝으로 보낸다.
// 그리기 전(pre)에 옛 자리를 잡아 두고 그린 뒤 되돌린다. 이 칸에서 친 글자는 값이 이미 같아 건드리지 않는다
watch(
  () => active.value?.text,
  (text) => {
    const el = ta.value;
    if (!el || text === undefined || el.value === text || document.activeElement !== el) return;
    const [start, end, top] = [el.selectionStart, el.selectionEnd, el.scrollTop];
    void nextTick(() => {
      el.setSelectionRange(Math.min(start, text.length), Math.min(end, text.length));
      el.scrollTop = top;
    });
  },
  { flush: 'pre' },
);

function placeIcon(m: Memo): string {
  const s = placeOf(m)?.scope;
  return s === 'workspace' ? 'codicon-folder' : s === 'machine' ? 'codicon-server' : 'codicon-device-desktop';
}

function memoMenu(e: MouseEvent, m: Memo) {
  openContextMenu(e.clientX, e.clientY, [
    ...memoPlaces().map((p) => ({
      label: `${p.label} — ${p.detail}`,
      checked: p.key === m.place,
      run: () => void moveMemoToPlace(m.key, p.key),
    })),
    { separator: true },
    { swatches: MEMO_COLORS.map((color, i) => ({ color, title: MEMO_COLOR_NAMES[i], checked: (memo.meta[m.key]?.color ?? 0) === i, run: () => setMemoColor(m.key, i) })) },
    { separator: true },
    { label: 'Hide', icon: 'eye-closed', run: () => hideMemo(m.key) },
    { label: 'Delete', icon: 'trash', run: () => void deleteMemo(m.key) },
  ]);
}

function addMenu(e: MouseEvent) {
  openContextMenu(e.clientX, e.clientY, memoPlaces().map((p) => ({ label: `New memo (${p.label})`, icon: 'note', keybinding: p.detail, run: () => newMemo(p.key, props.frame.id) })));
}

// 머리 빈 곳 끌기 — 묶음 옮기기. 다른 묶음 머리에 놓으면 합치기 (자리는 되돌린다)
function onHeadDown(e: PointerEvent) {
  const f = props.frame;
  const x0 = f.x;
  const y0 = f.y;
  startDrag(e, {
    label: '',
    from: f.id,
    ghost: false,
    onMove: (dx, dy) => setFrameRect(f.id, { x: x0 + dx, y: Math.max(0, y0 + dy) }),
    onDrop: (ev) => {
      const to = dropFrameAt(ev.clientX, ev.clientY, f.id);
      if (!to) return;
      setFrameRect(f.id, { x: x0, y: y0 });
      mergeFrame(f.id, to);
    },
  });
}

// 탭 끌기 — 혼자인 탭은 머리 끌기와 같다. 여럿이면 떼어 다른 묶음으로 또는 빈 자리에 새 묶음
function onTabDown(e: PointerEvent, t: Memo) {
  if (tabs.value.length === 1) {
    onHeadDown(e);
    return;
  }
  startDrag(e, {
    label: memoTitle(t),
    from: props.frame.id,
    ghost: true,
    onClick: () => activateTab(props.frame.id, t.key),
    onDrop: (ev) => {
      const to = dropFrameAt(ev.clientX, ev.clientY, props.frame.id);
      if (to) moveMemoToFrame(t.key, to);
      else if (!(ev.target as HTMLElement).closest?.(`[data-memo-drop="${props.frame.id}"]`)) detachMemo(t.key, { x: ev.clientX - 60, y: ev.clientY - 12 });
    },
  });
}

function onResizeDown(e: PointerEvent) {
  const f = props.frame;
  const w0 = f.w;
  const h0 = f.h;
  startDrag(e, { label: '', from: '', ghost: false, onMove: (dx, dy) => setFrameRect(f.id, { w: Math.max(200, w0 + dx), h: Math.max(120, h0 + dy) }) });
}

// 창이 줄어도 머리는 화면 안에 — 저장된 자리는 그대로 두고 그릴 때만 당긴다 (다른 PC 의 큰 화면 자리 등).
// 아크릴: 정도가 클수록 바탕이 비치고 뒤(편집기·터미널)가 흐려진다. 0 이면 지금처럼 불투명
const style = computed(() => {
  const a = memo.acrylic / 100;
  return {
    left: `${Math.max(0, Math.min(props.frame.x, window.innerWidth - 120))}px`,
    top: `${Math.max(0, Math.min(props.frame.y, window.innerHeight - 60))}px`,
    width: `${props.frame.w}px`,
    height: `${props.frame.h}px`,
    zIndex: props.frame.z ?? 0,
    '--memo-bg-alpha': `${Math.round(92 - a * 62)}%`,
    backdropFilter: a > 0 ? `blur(${Math.round(a * 32)}px) saturate(${Math.round(100 + a * 50)}%)` : 'none',
  };
});
</script>

<template>
  <div
    v-if="active"
    class="memo-frame"
    :class="{ over: memoDrag.over === frame.id, single: tabs.length === 1 }"
    :style="style"
    @pointerdown.capture="raiseFrame(frame.id)"
  >
    <div class="memo-head" :data-memo-drop="frame.id" :style="{ '--memo-color': memoColor(active) }" @pointerdown="onHeadDown">
      <button class="memo-icon codicon codicon-add" title="New memo in this group" @pointerdown.stop @click="addMenu" />
      <div class="memo-tabs">
        <div
          v-for="t in tabs"
          :key="t.key"
          class="memo-tab"
          :class="{ active: t.key === active.key }"
          :style="{ '--memo-color': memoColor(t) }"
          :title="`${memoTitle(t)} — ${placeOf(t)?.label}: ${placeOf(t)?.detail}`"
          @pointerdown.stop="onTabDown($event, t)"
          @contextmenu.prevent="memoMenu($event, t)"
        >
          <span class="memo-tab-title">{{ memoTitle(t) }}</span>
          <button class="memo-icon codicon codicon-close" title="Hide this memo" @pointerdown.stop @click.stop="hideMemo(t.key)" />
        </div>
      </div>
    </div>
    <textarea
      ref="ta"
      class="memo-text"
      spellcheck="false"
      placeholder="Write a memo…"
      :value="active.text"
      :data-memo-key="active.key"
      @input="setMemoText(active.key, ($event.target as HTMLTextAreaElement).value)"
      @focus="onTextFocus"
    />
    <div class="memo-foot">
      <button class="memo-place" title="Where this memo is stored — click to move or recolor" @click="memoMenu($event, active)">
        <span class="codicon" :class="placeIcon(active)" />
        {{ placeOf(active)?.detail }}
      </button>
    </div>
    <div class="memo-resize" @pointerdown.stop="onResizeDown" />
  </div>
</template>

<style scoped>
.memo-frame {
  position: absolute;
  display: flex;
  flex-direction: column;
  min-width: 200px;
  min-height: 120px;
  pointer-events: auto;
  background: color-mix(in srgb, var(--vscode-editorWidget-background, #202020) var(--memo-bg-alpha, 92%), transparent);
  border: 1px solid rgba(128, 128, 128, 0.35);
  border-radius: 8px;
  box-shadow: 0 10px 32px rgba(0, 0, 0, 0.5);
  overflow: hidden;
  font-size: 13px;
  color: var(--vscode-foreground);
}
.memo-frame.over {
  outline: 2px solid var(--sl-accent);
}
.memo-head {
  display: flex;
  align-items: stretch;
  height: 30px;
  flex: none;
  cursor: grab;
  background: color-mix(in srgb, var(--memo-color) 18%, transparent);
  border-bottom: 1px solid color-mix(in srgb, var(--memo-color) 45%, transparent);
}
.memo-tabs {
  display: flex;
  flex: 1;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}
.memo-tab {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 4px 0 10px;
  max-width: 180px;
  min-width: 0;
  opacity: 0.7;
  border-right: 1px solid rgba(128, 128, 128, 0.2);
  cursor: pointer;
}
.memo-frame.single .memo-tab {
  max-width: none;
  flex: 1;
  border-right: none;
  cursor: grab;
}
.memo-tab.active {
  opacity: 1;
  background: color-mix(in srgb, var(--memo-color) 22%, transparent);
}
.memo-tab-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.memo-icon {
  flex: none;
  border: none;
  background: transparent;
  color: inherit;
  padding: 0 6px;
  cursor: pointer;
  opacity: 0.6;
}
.memo-icon:hover {
  opacity: 1;
}
.memo-tab .memo-icon {
  visibility: hidden;
}
.memo-tab:hover .memo-icon,
.memo-tab.active .memo-icon {
  visibility: visible;
}
.memo-text {
  flex: 1;
  min-height: 0;
  resize: none;
  border: none;
  outline: none;
  padding: 8px 10px;
  background: transparent;
  color: inherit;
  font-family: var(--vscode-editor-font-family, monospace);
  font-size: 13px;
  line-height: 1.5;
}
.memo-foot {
  flex: none;
  display: flex;
  padding: 2px 6px 4px;
}
.memo-place {
  display: flex;
  align-items: center;
  gap: 4px;
  border: none;
  background: transparent;
  color: var(--vscode-descriptionForeground, #9d9d9d);
  font-size: 11px;
  padding: 2px 4px;
  border-radius: 3px;
  cursor: pointer;
}
.memo-place:hover {
  background: rgba(128, 128, 128, 0.2);
}
.memo-place .codicon {
  font-size: 12px;
}
.memo-resize {
  position: absolute;
  right: 0;
  bottom: 0;
  width: 14px;
  height: 14px;
  cursor: nwse-resize;
  background: linear-gradient(135deg, transparent 50%, rgba(128, 128, 128, 0.5) 50%);
}
</style>
