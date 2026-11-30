<script setup lang="ts">
// 스티커 메모 층 (ticket sticky-memo) — Ctrl+M 으로 뜨고 숨는다. 오른쪽 위 막대가 입구다(새 메모·숨긴 메모·전부 숨기기,
// 사용자 결정 2026-10-12 시안 1): 메모가 떠 있을 때만 보이고 평소 화면에는 아무것도 더하지 않는다. 톱니 = 메모 설정(아크릴 정도).
// 목록 아이콘 = 메모 카드 목록 (Windows 스티커 메모의 목록처럼, 사용자 요청 2026-10-15) — 보이는 메모·숨긴 메모 전부, 눈 토글로 숨긴 것만.
// 둘 다 막대 아래, 막대 폭 안에 뜨는 토글이다
import { computed, nextTick, ref, watch } from 'vue';
import { dialog } from '../../model/dialog';
import {
  deleteMemo, frameTabs, hiddenMemos, hideMemos, loadMemos, memo, MEMO_COLOR_NAMES, MEMO_COLORS, memoColor, memoPlaces, newMemo, placeOf,
  setMemoAcrylic, setMemoColor, showMemo, visibleMemos, type Memo,
} from '../../model/memo';
import { openContextMenu, workbench } from '../../model/workbench';
import MemoFrameView from './MemoFrameView.vue';
import { memoDrag } from './drag';

const frames = computed(() => memo.frames.filter((f) => frameTabs(f).length > 0));
const hidden = computed(() => hiddenMemos());

// 열린 채 세션을 바꾸면 그 세션의 장소를 다시 읽는다
watch(
  () => memoPlaces().map((p) => p.key).join('\n'),
  () => {
    if (memo.shown) void loadMemos();
  },
);

function addMenu(e: MouseEvent) {
  const places = memoPlaces();
  if (places.length === 1) {
    newMemo(places[0].key);
    return;
  }
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  openContextMenu(r.left, r.bottom + 2, places.map((p) => ({ label: `New memo (${p.label})`, icon: 'note', keybinding: p.detail, run: () => newMemo(p.key) })));
}
function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape' && !e.defaultPrevented) hideMemos();
}

// 막대 아래 팝오버 (설정·숨긴 메모, 한 번에 하나) — 바깥을 누르거나 Esc 면 닫힌다 (Esc 는 층까지 숨기지 않게 여기서 멈춘다).
// 카드 우클릭 메뉴·지우기 확인 창이 떠 있는 동안은 그쪽 몫이라 닫지 않는다
const panel = ref<'' | 'settings' | 'list'>('');
const top = ref<HTMLElement | null>(null);
function togglePanel(p: 'settings' | 'list') {
  panel.value = panel.value === p ? '' : p;
}
function onPanelOutside(e: MouseEvent) {
  if (workbench.contextMenu.open || dialog.pending) return;
  if (!top.value?.contains(e.target as Node)) panel.value = '';
}
function onPanelKey(e: KeyboardEvent) {
  if (e.key !== 'Escape' || workbench.contextMenu.open || dialog.pending) return;
  e.preventDefault();
  panel.value = '';
}
watch(panel, (p) => {
  if (p) {
    window.addEventListener('mousedown', onPanelOutside, true);
    window.addEventListener('keydown', onPanelKey, true);
  } else {
    window.removeEventListener('mousedown', onPanelOutside, true);
    window.removeEventListener('keydown', onPanelKey, true);
  }
});
watch(
  () => memo.shown,
  (shown) => {
    if (!shown) panel.value = '';
  },
);

// 메모 목록 — 최근에 고친 것부터. 카드를 누르면 그 메모가 앞으로 오고(숨긴 것은 숨길 때의 자리에 다시) 목록은 그대로 열려 있다.
// 우클릭 = 색·지우기
const query = ref('');
const hiddenOnly = ref(false);
const search = ref<HTMLInputElement | null>(null);
const listed = computed(() => {
  const q = query.value.trim().toLowerCase();
  return visibleMemos()
    .filter((m) => (!hiddenOnly.value || memo.meta[m.key]?.hidden) && (!q || m.text.toLowerCase().includes(q)))
    .sort((a, b) => b.mtime - a.mtime);
});
const emptyText = computed(() =>
  query.value.trim() ? 'No matching memos' : hiddenOnly.value ? 'No hidden memos' : 'No memos',
);
watch(panel, (p) => {
  if (p !== 'list') return;
  query.value = '';
  void nextTick(() => search.value?.focus());
});
function cardMenu(e: MouseEvent, m: Memo) {
  openContextMenu(e.clientX, e.clientY, [
    { swatches: MEMO_COLORS.map((color, i) => ({ color, title: MEMO_COLOR_NAMES[i], checked: (memo.meta[m.key]?.color ?? 0) === i, run: () => setMemoColor(m.key, i) })) },
    { separator: true },
    { label: 'Delete', icon: 'trash', run: () => void deleteMemo(m.key) },
  ]);
}
function placeIcon(m: Memo): string {
  const s = placeOf(m)?.scope;
  return s === 'workspace' ? 'codicon-folder' : s === 'machine' ? 'codicon-server' : 'codicon-device-desktop';
}
/** 오늘이면 시각, 올해면 월·일, 그 전이면 연도까지 (브라우저 언어 형식) */
function memoDate(ms: number): string {
  if (!ms) return '';
  const d = new Date(ms);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (d.getFullYear() === now.getFullYear()) return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}
</script>

<template>
  <div v-if="memo.shown" class="memo-layer" @keydown="onKey">
    <div ref="top" class="memo-top">
      <div class="memo-bar">
        <button title="New memo" @click="addMenu"><span class="codicon codicon-add" /> New Memo</button>
        <button class="codicon codicon-list-unordered" :class="{ on: panel === 'list' }" :title="`Memo list (${hidden.length} hidden)`" @click="togglePanel('list')" />
        <button class="codicon codicon-settings-gear" :class="{ on: panel === 'settings' }" title="Memo settings" @click="togglePanel('settings')" />
        <button class="memo-bar-close codicon codicon-close" title="Hide memos (Ctrl+M)" @click="hideMemos()" />
      </div>
      <div v-if="panel === 'list'" class="memo-list">
        <div class="memo-list-tools">
          <div class="memo-search">
            <input ref="search" v-model="query" type="text" spellcheck="false" placeholder="Search…" />
            <span class="codicon codicon-search" />
          </div>
          <button class="memo-tool codicon codicon-eye-closed" :class="{ on: hiddenOnly }" title="Show hidden memos only" @click="hiddenOnly = !hiddenOnly" />
        </div>
        <div class="memo-cards">
          <button
            v-for="m in listed"
            :key="m.key"
            class="memo-card"
            :style="{ '--memo-color': memoColor(m) }"
            title="Show this memo"
            @click="showMemo(m.key)"
            @contextmenu.prevent="cardMenu($event, m)"
          >
            <span class="memo-card-head">
              <span class="memo-card-place"><span class="codicon" :class="placeIcon(m)" />{{ placeOf(m)?.detail }}</span>
              <span v-if="memo.meta[m.key]?.hidden" class="codicon codicon-eye-closed memo-card-hidden" title="Hidden" />
              <span class="memo-card-date">{{ memoDate(m.mtime) }}</span>
            </span>
            <span class="memo-card-text" :class="{ empty: m.text.trim() === '' }">{{ m.text.trim() || 'Untitled' }}</span>
          </button>
          <div v-if="listed.length === 0" class="memo-cards-none">{{ emptyText }}</div>
        </div>
      </div>
      <div v-else-if="panel === 'settings'" class="memo-settings">
        <span>Acrylic</span>
        <input
          type="range"
          min="0"
          max="100"
          step="5"
          :value="memo.acrylic"
          :style="{ '--fill': `${memo.acrylic}%` }"
          @input="setMemoAcrylic(Number(($event.target as HTMLInputElement).value))"
        />
        <span class="memo-settings-value">{{ memo.acrylic === 0 ? 'Off' : `${memo.acrylic}%` }}</span>
      </div>
    </div>
    <!-- 묶음끼리의 겹침(z)은 이 안에서만 — 막대·팝오버·끌기 유령은 늘 그 위 -->
    <div class="memo-frames">
      <MemoFrameView v-for="f in frames" :key="f.id" :frame="f" />
    </div>
    <div v-if="memoDrag.active" class="memo-ghost" :style="{ left: `${memoDrag.x + 12}px`, top: `${memoDrag.y + 8}px` }">{{ memoDrag.label }}</div>
  </div>
</template>

<style scoped>
/* 퀵인풋(2000)·컨텍스트 메뉴(2500)·확인 창(2600) 아래, 플로팅 사이드바(60)·토스트(50) 위 */
.memo-layer {
  position: fixed;
  inset: 0;
  z-index: 1500;
  pointer-events: none;
}
.memo-frames {
  position: absolute;
  inset: 0;
  z-index: 0;
}
/* 막대와 팝오버 — 플로팅 사이드바와 같은 자리 규칙(타이틀바 35px 아래·창 가장자리에서 8px, 카드 사이 8px)과
   같은 아크릴 재질(Workbench.vue .acrylic 의 값). 메모의 아크릴 슬라이더와는 상관없이 늘 이 값이다.
   팝오버 폭은 막대 폭 그대로 — width 0 이라 묶음 폭을 넓히지 않고, min-width 100% 로 막대 폭까지 늘어난다 */
.memo-top {
  position: absolute;
  top: 43px;
  right: 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  z-index: 1;
}
.memo-settings,
.memo-list {
  width: 0;
  min-width: 100%;
  box-sizing: border-box;
}
.memo-bar,
.memo-settings,
.memo-list {
  position: relative;
  border-radius: 8px;
  overflow: hidden;
  pointer-events: auto;
  background: color-mix(in srgb, var(--vscode-sideBar-background) 65%, transparent);
  backdrop-filter: blur(32px) saturate(150%);
  box-shadow:
    0 0 0 1px var(--vscode-sideBar-border, rgba(128, 128, 128, 0.35)),
    inset 0 1px 0 rgba(255, 255, 255, 0.07),
    0 16px 48px rgba(0, 0, 0, 0.55);
}
.memo-bar::before,
.memo-settings::before,
.memo-list::before {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
  opacity: 0.03;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='200' height='200'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E");
}
.memo-bar {
  display: flex;
  gap: 2px;
  padding: 3px;
  font-size: 12px;
}
.memo-bar button {
  display: flex;
  align-items: center;
  gap: 4px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--vscode-foreground);
  padding: 3px 8px;
  cursor: pointer;
}
.memo-bar button:hover:not(.on) {
  background: rgba(128, 128, 128, 0.22);
}
/* 켜진 토글 (목록·설정) — 검색 뷰의 옵션 토글과 같은 색 */
.memo-bar button.on {
  background: var(--vscode-inputOption-activeBackground);
  box-shadow: inset 0 0 0 1px var(--vscode-inputOption-activeBorder);
  color: var(--vscode-inputOption-activeForeground);
}
.memo-bar .codicon {
  font-size: 14px;
}
.memo-settings {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  color: var(--vscode-foreground);
  font-size: 12px;
}
.memo-settings-value {
  width: 30px;
  text-align: right;
  color: var(--vscode-descriptionForeground, #9d9d9d);
}
/* 상태바 줌 슬라이더와 같은 모양 */
.memo-settings input[type='range'] {
  -webkit-appearance: none;
  appearance: none;
  flex: 1;
  min-width: 0;
  height: 12px;
  margin: 0;
  background: transparent;
  cursor: pointer;
  --track: var(--vscode-scrollbarSlider-background);
  --accent: var(--vscode-focusBorder);
}
.memo-settings input[type='range']::-webkit-slider-runnable-track {
  height: 3px;
  border-radius: 2px;
  background: linear-gradient(to right, var(--accent) var(--fill), var(--track) var(--fill));
}
.memo-settings input[type='range']::-webkit-slider-thumb {
  -webkit-appearance: none;
  width: 11px;
  height: 11px;
  margin-top: -4px;
  border-radius: 50%;
  border: none;
  background: var(--accent);
}
.memo-settings input[type='range']:focus {
  outline: none;
}
/* 숨긴 메모 카드 목록 — 위쪽 색 띠 + 장소·날짜 + 본문 몇 줄. 창 아래쪽(상태바 위)까지만 늘고 넘치면 목록이 스크롤 */
.memo-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: calc(100vh - 140px);
  padding: 10px;
  color: var(--vscode-foreground);
  font-size: 12px;
}
.memo-list-tools {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
}
.memo-search {
  position: relative;
  flex: 1;
  min-width: 0;
}
/* 눈 토글 — 막대의 토글과 같은 켜짐 모양 */
.memo-tool {
  flex: none;
  width: 26px;
  height: 26px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--vscode-foreground);
  cursor: pointer;
}
.memo-tool:hover:not(.on) {
  background: rgba(128, 128, 128, 0.22);
}
.memo-tool.on {
  background: var(--vscode-inputOption-activeBackground);
  box-shadow: inset 0 0 0 1px var(--vscode-inputOption-activeBorder);
  color: var(--vscode-inputOption-activeForeground);
}
.memo-search input {
  width: 100%;
  box-sizing: border-box;
  padding: 6px 28px 6px 8px;
  border: 1px solid var(--vscode-input-border, transparent);
  border-radius: 4px;
  background: var(--vscode-input-background, #313131);
  color: var(--vscode-input-foreground, #ccc);
  font-size: 12px;
  outline: none;
}
.memo-search input:focus {
  border-color: var(--vscode-focusBorder);
}
.memo-search .codicon {
  position: absolute;
  right: 8px;
  top: 50%;
  transform: translateY(-50%);
  opacity: 0.6;
  pointer-events: none;
}
.memo-cards {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
  overflow-y: auto;
}
.memo-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex: none;
  padding: 8px 10px 10px;
  border: none;
  border-top: 4px solid var(--memo-color);
  border-radius: 4px;
  background: rgba(128, 128, 128, 0.14);
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.memo-card:hover {
  background: rgba(128, 128, 128, 0.24);
}
.memo-card-head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  color: var(--vscode-descriptionForeground, #9d9d9d);
}
.memo-card-place {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.memo-card-place .codicon {
  font-size: 12px;
}
.memo-card-hidden {
  flex: none;
  font-size: 12px;
}
.memo-card-date {
  flex: none;
  color: var(--vscode-textLink-foreground, #4daafc);
}
.memo-card-text {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 5;
  overflow: hidden;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 13px;
  line-height: 1.45;
}
.memo-card-text.empty {
  color: var(--vscode-descriptionForeground, #9d9d9d);
  font-style: italic;
}
.memo-cards-none {
  padding: 12px 4px;
  text-align: center;
  color: var(--vscode-descriptionForeground, #9d9d9d);
}
.memo-ghost {
  position: fixed;
  pointer-events: none;
  padding: 3px 10px;
  border-radius: 4px;
  background: var(--sl-accent);
  color: #fff;
  font-size: 12px;
  white-space: nowrap;
  z-index: 2;
}
</style>
