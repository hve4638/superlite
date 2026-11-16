<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import MarkdownIt from 'markdown-it';
import type { DeckTab, TabHolder } from '../../model/editors';
import type { SlCell, SlSection, SlSize } from '../../model/slviewSpec';
import { useSessionScope } from './sessionScope';
import TabBody from './TabBody.vue';

// .slview 덱의 본문 (ticket superlite-only-viewer) — 구성 파일의 섹션을 위에서 아래로 쌓고 pane 섹션은 좌우로 나눈다. 칸마다 그 card
// 하나만 든 목록으로 TabBody 를 세워 편집기·미리보기·웹·터미널을 그대로 재사용한다. active 는 이 덱이 포커스를 소유하는가 — 칸의
// 포커스는 덱의 활성 card(deck.cards.activeTabId)가 가른다 (저장·상태 표시줄이 그 card 를 본다)
const props = defineProps<{ deck: DeckTab; groupId: number; active: boolean }>();
const emit = defineEmits<{ focus: [] }>();
const { ctx } = useSessionScope();
const { editors, openUrl } = ctx.editors;
const slviews = ctx.slviews;

const st = slviews.stateOf(props.deck);
/** 끝난 명령 터미널 칸의 종료 코드 — 아직 도는 중이거나 명령 터미널이 아니면 undefined */
function exitOf(c: SlCell): { code: number | null } | undefined {
  const id = st.cards[c.key];
  return id === undefined ? undefined : ctx.terminals.terminals.list.find((t) => `terminal:${t.id}` === id)?.exited;
}
const path = computed(() => props.deck.slview!);

// 구성 파일의 저장분이 바뀌면(편집기에서 저장·외부 변경) 다시 맞춘다. 문서가 사라지면(구성 파일 편집기 탭을 닫음) 다시 읽는다
watch(() => editors.docs.get(path.value)?.savedContent, () => void slviews.sync(props.deck.id), { immediate: true });

// 프로토타입의 임의 값 — 기본 높이는 사용자가 보고 정한다 (ticket)
const DEFAULT_HEIGHT: Record<SlCell['type'], number> = { file: 320, preview: 320, web: 420, terminal: 260, note: 0 };
/** 내용 높이를 따르는 섹션의 아래 한도 기본값 (min-height 가 없을 때) */
const AUTO_MIN = 200;
/** 위 한도는 뷰가 보이는 높이 — 가장 긴 칸이 화면 하나를 채운다 (사용자 결정 2026-11-15). 넘는 내용은 칸 안에서 스크롤한다 */
const page = ref<HTMLElement | null>(null);
const pageH = ref(640);
const pageWatch = new ResizeObserver(([e]) => {
  // 숨은 탭(높이 0)에서는 마지막 값을 지킨다
  if (e && e.contentRect.height > 0) pageH.value = e.contentRect.height;
});
onMounted(() => { if (page.value) pageWatch.observe(page.value); });
onBeforeUnmount(() => pageWatch.disconnect());
/** 칸 머리줄 + 테두리 + 가로 스크롤바 자리 */
const CELL_CHROME = 24 + 3 + 12;
/** 칸 열쇠 → 본문이 알린 내용 높이 (편집기·미리보기). 알리지 않는 칸(웹·터미널)은 기본 높이를 쓴다 */
const contentH = reactive<Record<string, number>>({});
/** 섹션 높이 — 구성 파일의 height 가 먼저고, 없으면 칸들의 내용 높이(모르면 기본값) 중 가장 큰 것. note 만 있는 섹션은 글 길이를
 *  따른다 (undefined) */
const pxOf = (z: SlSize) => ('px' in z ? z.px : Math.round((pageH.value * z.pct) / 100));
function heightOf(s: SlSection): string | undefined {
  if (s.height) return `${pxOf(s.height)}px`;
  const h = Math.max(...s.cells.map((c) => {
    const px = contentH[c.key];
    return px === undefined ? DEFAULT_HEIGHT[c.type] : px + CELL_CHROME;
  }));
  if (h === 0) return undefined;
  const min = s.minHeight ? pxOf(s.minHeight) : AUTO_MIN;
  const max = s.maxHeight === null ? Infinity : s.maxHeight ? pxOf(s.maxHeight) : pageH.value;
  return `${Math.max(min, Math.min(max, h))}px`;
}

// note 칸의 마크다운 — 구성 파일은 남이 쓴 것일 수 있어 원시 HTML 은 받지 않는다 (v-html 로 이 문서에 바로 넣는다)
const noteMd = new MarkdownIt({ html: false, linkify: true });
/** note 안 링크 — 이 창이 그 주소로 떠나지 않게 URL 탭으로 연다 */
function onNoteClick(e: MouseEvent): void {
  const a = (e.target as HTMLElement).closest('a');
  if (!a) return;
  e.preventDefault();
  const href = a.getAttribute('href') ?? '';
  if (/^https?:/i.test(href)) openUrl(href);
}

// 칸의 목록(card 하나) — card 가 같으면 같은 객체를 돌려줘야 TabBody 안의 편집기·iframe 이 다시 서지 않는다
const holders = new Map<string, TabHolder>();
function holderOf(c: SlCell): TabHolder | null {
  const id = st.cards[c.key];
  const card = id === undefined ? undefined : props.deck.cards.tabs.find((t) => t.id === id);
  if (!card) return null;
  let h = holders.get(c.key);
  if (!h || h.tabs[0] !== card) {
    h = reactive({ tabs: [card], activeTabId: card.id });
    holders.set(c.key, h);
  }
  return h;
}

function focusCell(c: SlCell): void {
  const id = st.cards[c.key];
  if (id !== undefined && props.deck.cards.tabs.some((t) => t.id === id)) props.deck.cards.activeTabId = id;
  emit('focus');
}

function labelOf(c: SlCell): string {
  if (c.type === 'web') return c.url;
  if (c.type === 'terminal') return c.run ?? 'Terminal';
  if (c.type === 'note') return '';
  return c.path.split('/').pop() ?? c.path;
}
const ICON: Record<SlCell['type'], string> = { file: 'codicon-file', preview: 'codicon-open-preview', web: 'codicon-globe', terminal: 'codicon-terminal', note: '' };

/** 제한된 모드가 막고 있는 명령 — 안내 줄의 툴팁 */
const blocked = computed(() => {
  const spec = st.spec;
  if (!spec) return '';
  const runs = spec.sections.flatMap((s) => s.cells).flatMap((c) => (c.type === 'terminal' && c.run !== null ? [c.run] : []));
  return [...runs, ...spec.triggers.map((t) => t.call)].join('\n');
});
</script>

<template>
  <div class="slview">
    <div v-if="st.restricted" class="sl-banner" :title="blocked">
      <span class="codicon codicon-shield" />
      <span class="sl-banner-text">Restricted Mode: commands and terminals in this file do not run.</span>
      <button class="sl-btn primary" @click="slviews.trust(deck)">Switch to Normal Mode</button>
    </div>
    <div v-for="(r, i) in st.runs" :key="i" class="sl-run" :class="r.state">
      <div class="sl-run-head">
        <span class="codicon" :class="r.state === 'running' ? 'codicon-loading codicon-modifier-spin' : 'codicon-error'" />
        <span class="sl-banner-text">{{ r.state === 'running' ? 'Running' : 'Failed' }}: {{ r.call }}</span>
        <button v-if="r.state === 'failed'" class="sl-icon" title="Dismiss" @click="slviews.dismissRun(deck, r)"><span class="codicon codicon-close" /></button>
      </div>
      <pre v-if="r.state === 'failed' && r.output" class="sl-run-out">{{ r.output }}</pre>
    </div>
    <div ref="page" class="sl-page">
      <div v-if="st.error" class="sl-error">Unable to read {{ path }}: {{ st.error }}</div>
      <div v-else-if="st.spec && st.spec.sections.length === 0" class="sl-empty">This file has no sections.</div>
      <template v-for="(s, i) in st.spec?.sections ?? []" :key="i">
        <div v-if="s.error" class="sl-error">Section {{ i + 1 }}: {{ s.error }}</div>
        <div v-if="s.cells.length" class="sl-section" :style="{ height: heightOf(s) }">
          <template v-for="c in s.cells" :key="c.key">
          <!-- eslint-disable-next-line vue/no-v-html -- html: false 로 그린 마크다운 -->
          <div v-if="c.type === 'note'" class="sl-note" @click="onNoteClick" v-html="noteMd.render(c.text)" />
          <div v-else class="sl-cell" :class="{ focused: active && deck.cards.activeTabId === st.cards[c.key] }" @mousedown.capture="focusCell(c)">
            <div class="sl-cell-head">
              <span class="codicon" :class="ICON[c.type]" />
              <span class="sl-cell-label">{{ labelOf(c) }}</span>
              <span v-if="c.type === 'file' && c.readonly" class="sl-tag">read-only</span>
              <template v-if="exitOf(c)">
                <span class="sl-tag" :class="{ failed: exitOf(c)!.code !== 0 }">{{ exitOf(c)!.code === null ? 'failed to start' : `exited (${exitOf(c)!.code})` }}</span>
                <button class="sl-icon" title="Run Again" @click="slviews.rerun(groupId, deck, c.key)"><span class="codicon codicon-debug-restart" /></button>
              </template>
            </div>
            <TabBody
              v-if="holderOf(c)"
              :holder="holderOf(c)!"
              :group-id="groupId"
              :active="active && deck.cards.activeTabId === st.cards[c.key]"
              fit
              @focus="focusCell(c)"
              @content-height="contentH[c.key] = $event"
            />
            <div v-else-if="c.type === 'terminal' && st.restricted" class="sl-hold">
              <span>{{ c.run !== null ? 'Runs in Normal Mode:' : 'Starts in Normal Mode.' }}</span>
              <code v-if="c.run !== null">{{ c.run }}</code>
            </div>
            <div v-else-if="c.type === 'terminal' && st.spec" class="sl-hold">
              <span>Terminal ended.</span>
              <button class="sl-btn" @click="slviews.sync(deck.id)">Restart</button>
            </div>
          </div>
          </template>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.slview {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  color: var(--vscode-editor-foreground);
}
.sl-banner,
.sl-run-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  font-size: 12px;
}
.sl-banner {
  background: var(--vscode-notifications-background);
  border-bottom: 1px solid var(--vscode-notifications-border);
}
.sl-banner-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sl-run {
  background: var(--vscode-notifications-background);
  border-bottom: 1px solid var(--vscode-notifications-border);
}
.sl-run.failed .codicon-error {
  color: var(--vscode-statusBarItem-errorBackground);
}
.sl-run-out {
  margin: 0;
  padding: 0 12px 8px 36px;
  max-height: 140px;
  overflow: auto;
  font-size: 12px;
  white-space: pre-wrap;
}
.sl-page {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px;
}
.sl-note {
  flex: 1 1 0;
  min-width: 0;
  overflow: auto;
  padding: 0 4px;
  font-size: 14px;
  line-height: 1.6;
}
.sl-note :deep(h1),
.sl-note :deep(h2),
.sl-note :deep(h3) {
  margin: 12px 0 6px;
  font-weight: 600;
}
.sl-note :deep(h1) {
  font-size: 22px;
}
.sl-note :deep(h2) {
  font-size: 18px;
}
.sl-note :deep(h3) {
  font-size: 15px;
}
.sl-note :deep(p),
.sl-note :deep(ul),
.sl-note :deep(ol) {
  margin: 6px 0;
}
.sl-note :deep(code) {
  padding: 1px 4px;
  background: var(--vscode-notifications-background);
}
.sl-note :deep(a) {
  color: var(--vscode-button-background);
}
.sl-section {
  display: flex;
  gap: 8px;
  margin-bottom: 8px;
}
.sl-cell {
  flex: 1 1 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--vscode-notifications-border);
}
.sl-cell.focused {
  border-color: var(--vscode-button-background);
}
.sl-cell-head {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  padding: 0 8px;
  font-size: 12px;
  color: var(--vscode-descriptionForeground);
  border-bottom: 1px solid var(--vscode-notifications-border);
}
.sl-cell-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sl-tag {
  margin-left: auto;
  flex: none;
}
.sl-tag.failed {
  color: var(--vscode-statusBarItem-errorForeground);
}
.sl-hold {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  font-size: 12px;
  color: var(--vscode-descriptionForeground);
}
.sl-error,
.sl-empty {
  margin-bottom: 8px;
  padding: 6px 8px;
  font-size: 12px;
}
.sl-error {
  color: var(--vscode-statusBarItem-errorForeground);
  background: var(--vscode-statusBarItem-errorBackground);
}
.sl-empty {
  color: var(--vscode-descriptionForeground);
}
.sl-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  padding: 2px 8px;
  font-size: 12px;
  color: var(--vscode-button-secondaryForeground);
  background: var(--vscode-button-secondaryBackground);
  border: 1px solid var(--vscode-button-border, transparent);
  cursor: pointer;
}
.sl-btn.primary {
  color: var(--vscode-button-foreground);
  background: var(--vscode-button-background);
}
.sl-btn.primary:hover {
  background: var(--vscode-button-hoverBackground);
}
.sl-icon {
  display: inline-flex;
  padding: 2px;
  color: inherit;
  background: none;
  border: none;
  cursor: pointer;
}
.sl-icon:hover {
  background: var(--vscode-toolbar-hoverBackground);
}
</style>
