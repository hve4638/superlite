<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { isMarkdown, isPdf, type Doc, type SettingsTab, type TabHolder } from '../../model/editors';
import { remoteHost, sessionsKind } from '../../model/sessions';
import { stagedOf } from '../../model/pluginViews';
import { useSessionScope } from './sessionScope';
import { canOpenExternally, openExternally } from '../../model/linked';
import { downloadNow } from '../../model/downloads';
import { openContextMenu } from '../../model/workbench';
import MonacoHost from './MonacoHost.vue';
import UrlView from './UrlView.vue';
import ImageView from './ImageView.vue';
import PdfView from './PdfView.vue';
import HexView from './HexView.vue';
import HtmlPreview from './HtmlPreview.vue';
import MarkdownPreview from './MarkdownPreview.vue';
import TerminalView from './TerminalView.vue';
import FolderView from './FolderView.vue';
import SettingsView from './SettingsView.vue';
import DownloadsView from './DownloadsView.vue';
import PluginView from './PluginView.vue';
import CardCorner from './CardCorner.vue';
import { fmtDownloadSize, fmtMB } from './folderFmt';
import { stableOrder } from '../stableOrder';

// 탭 목록(그룹 또는 덱)의 활성 탭 본문 — EditorGroupView 에서 뽑아낸 것 (ticket terminal-tab-panes). 그룹은 자기
// 탭 목록을, DeckView 는 덱(카드 목록)을 holder 로 준다. active 는 이 목록이 포커스·커서를 소유하는가 —
// 그룹이면 활성 그룹, 덱이면 활성 그룹의 활성 탭이 그 덱 (MonacoHost·TerminalView 가 이 값으로 포커스를 받는다)
const props = defineProps<{ holder: TabHolder; groupId: number; active: boolean; fit?: boolean }>();
// contentHeight 는 활성 탭 본문의 내용 높이(px) — 편집기·미리보기만 알린다 (.slview 칸의 자동 높이)
const emit = defineEmits<{ focus: []; contentHeight: [px: number] }>();
const sessionCtx = useSessionScope().ctx;
const { editors, openHex } = sessionCtx.editors;

const activeTab = computed(() => props.holder.tabs.find((t) => t.id === props.holder.activeTabId) ?? null);
/** 그리는 탭 — 목록의 탭과 숨긴 교체 card (ticket plugin-card-replace, 활성이 될 수 없어 숨은 채 돈다). 처음 본 순서로 그린다 — 순서를
 *  바꾸거나 교체를 확정해도 Vue 가 DOM 을 옮기지 않아 iframe 이 다시 로드되지 않는다 (ticket card-move-iframe-reload) */
const rendered = stableOrder(() => props.holder.tabs.flatMap((t) => {
  const s = stagedOf(t);
  return s ? [t, s] : [t];
}), (t) => t.id);
/** holder 가 그룹인가(아니면 덱·탭의 카드 목록) — 플러그인 뷰의 자리 종류 */
const isGroup = computed(() => editors.groups.some((g) => g === props.holder));

/** 활성 탭이 monaco 대신 편집기 자리에 띄우는 것 — 우선순위는 탭 종류(hex·preview — 문서 상태와 무관한 전용 뷰)
 *  > 이미지 데이터 > 열 수 없음 사유이고, null 이면 monaco. diff 탭도 같은 문서라 이미지·안내가 동일하다 (이미지 diff
 *  는 범위 밖). 종류가 늘면 여기 분기 하나와 템플릿 분기 하나 — monaco 가림(v-show="!overlay")은 자동. 덱은 여기
 *  오지 않는다 (EditorGroupView 가 DeckView 로 보낸다) */
type Overlay =
  | { kind: 'hex' | 'preview'; path: string }
  | { kind: 'terminal'; term: number }
  | { kind: 'deck' }
  | { kind: 'url' }
  | { kind: 'settings'; tab: SettingsTab }
  | { kind: 'downloads' }
  | { kind: 'plugin' }
  | { kind: 'folder'; tabId: string; path: string }
  | { kind: 'image'; path: string; data: string }
  | { kind: 'pdf' } // 뷰는 위 v-show 목록이 그린다 — 여기서는 monaco 가림만
  | { kind: 'unopenable'; reason: NonNullable<Doc['unopenable']> }
  | { kind: 'loading' };
const overlay = computed<Overlay | null>(() => {
  const t = activeTab.value;
  if (!t) return null;
  if (t.kind === 'hex' || t.kind === 'preview') return { kind: t.kind, path: t.path };
  if (t.kind === 'terminal') return { kind: 'terminal', term: t.term };
  if (t.kind === 'deck') return { kind: 'deck' }; // 덱 자신은 본문이 없다 — EditorGroupView 가 활성 카드의 TabBody 를 띄운다
  if (t.kind === 'url') return { kind: 'url' }; // 뷰는 아래 v-show 목록이 그린다 — 여기서는 monaco 가림만
  if (t.kind === 'settings') return { kind: 'settings', tab: t };
  if (t.kind === 'downloads') return { kind: 'downloads' };
  if (t.kind === 'plugin') return { kind: 'plugin' }; // 뷰는 위 v-show 목록이 그린다
  if (t.kind === 'folder') return { kind: 'folder', tabId: t.id, path: t.path };
  const doc = editors.docs.get(t.path);
  // 문서가 아직 안 읽힌 파일 탭(openFile 이 탭을 먼저 띄운다) — 빈 본문으로 이전 탭의 모델을 가린다
  if (t.kind === 'file' && doc === undefined) return { kind: 'loading' };
  if (doc?.image !== undefined) return isPdf(t.path) ? { kind: 'pdf' } : { kind: 'image', path: t.path, data: doc.image };
  if (doc?.unopenable) return { kind: 'unopenable', reason: doc.unopenable };
  return null;
});

// 열 수 없는 파일의 Download (ticket unopenable-remote-download, 사용자 결정 2026-10-16) — 파일이 이 PC 에 없을 때만:
// 앱은 원격 세션, 웹은 모든 세션(파일은 브라우저가 아니라 데몬이 도는 머신에 있다). 링크에 크기를 붙인다 — large 는 사유가
// 크기를 갖고, binary 는 stat 으로 묻는다 (경로·etag 가 같으면 다시 묻지 않는다)
const showDownload = computed(() => sessionsKind() !== 'app' || remoteHost(sessionCtx.root ?? '') !== null);
const binarySize = ref<{ path: string; etag: string; size: number } | null>(null);
/** 마지막으로 물은 대상 — 늦게 온 옛 응답(탭을 빨리 넘긴 원격 지연)이 덮어쓰지 않게 */
let asked: { path: string; etag: string } | null = null;
watch(
  () => {
    const o = overlay.value;
    const t = activeTab.value;
    if (o?.kind !== 'unopenable' || o.reason.kind !== 'binary' || !t || !showDownload.value) return null;
    return { path: t.path, etag: editors.docs.get(t.path)?.etag ?? '' };
  },
  (want) => {
    if (want === null) return;
    const have = binarySize.value;
    if (have?.path === want.path && have.etag === want.etag) return;
    if (asked?.path === want.path && asked.etag === want.etag) return; // 같은 것을 묻는 중
    asked = want;
    void sessionCtx.backend.stat(want.path).then((st) => {
      if (asked === want) binarySize.value = { ...want, size: st.size };
    }, () => {});
  },
  { immediate: true },
);
const downloadLabel = computed(() => {
  const o = overlay.value;
  const t = activeTab.value;
  const b = binarySize.value;
  let size: number | null = null;
  if (o?.kind === 'unopenable' && o.reason.kind === 'large') size = o.reason.size;
  else if (b !== null && t !== null && b.path === t.path) size = b.size;
  return size === null ? 'Download' : `Download (${fmtDownloadSize(size)})`;
});
/** Open Externally 옆 v — 연동/읽기 전용 두 갈래 (ticket unopenable-actions-buttons, 사용자 결정 2026-11-11: 본 버튼은 연동) */
function openExternallyMenu(e: MouseEvent, path: string): void {
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  openContextMenu(r.left, r.bottom + 4, [
    { label: 'Open Linked', icon: 'link-external', run: () => void openExternally(path) },
    { label: 'Open Read-Only', icon: 'lock', run: () => void openExternally(path, true) },
  ]);
}
</script>

<template>
  <!-- 단일 루트 — 부모(EditorGroupView)가 v-show 로 덱과 바꿔 보이므로 fragment 면 안 된다 -->
  <div class="tab-body">
  <!-- URL·preview 탭은 목록의 모든 해당 탭을 마운트한 채 v-show 로 활성 것만 보인다 — v-if 로 갈아 끼우면 탭을 오갈
       때마다 iframe 이 파괴되어 페이지를 처음부터 다시 로드한다 (browser-tab-iframe, tab-switch-view-reload) -->
  <template v-for="t in rendered" :key="t.id">
    <UrlView v-if="t.kind === 'url'" v-show="t.id === holder.activeTabId" :group-id="groupId" :tab-id="t.id" :url="t.url" :proxy="t.proxy" @focus="emit('focus')" />
    <MarkdownPreview v-else-if="t.kind === 'preview' && isMarkdown(t.path)" v-show="t.id === holder.activeTabId" :path="t.path" @focus="emit('focus')" @content-height="emit('contentHeight', $event)" />
    <HtmlPreview v-else-if="t.kind === 'preview'" v-show="t.id === holder.activeTabId" :path="t.path" @focus="emit('focus')" @content-height="emit('contentHeight', $event)" />
    <!-- PDF 뷰어도 같은 까닭 — 탭을 오갈 때 쪽·배율·찾기 상태를 잃고 다시 그리지 않게 (ticket viewer-pdf) -->
    <PdfView
      v-else-if="(t.kind === 'file' || t.kind === 'diff') && isPdf(t.path) && editors.docs.get(t.path)?.image !== undefined"
      v-show="t.id === holder.activeTabId"
      :path="t.path"
      :data="editors.docs.get(t.path)!.image!"
      :active="t.id === holder.activeTabId"
    />
    <!-- 플러그인 뷰 탭·카드 (ticket plugin-views) — 같은 까닭으로 v-show (뷰가 iframe 을 들 수 있다, agent-plugin-card). 카드면 where card (알림 센터 대상) -->
    <PluginView v-else-if="t.kind === 'plugin'" v-show="t.id === holder.activeTabId" :tab="t" :where="isGroup ? 'tab' : 'card'" @focus="emit('focus')" />
    <!-- 카드 알림 센터와 떠 있는 창 (ticket card-notification-center·plugin-card-hover-popup) — 카드마다 마운트한 채 보이는 것만 보인다:
         떠 있는 창의 iframe 이 카드를 오갈 때 다시 로드되지 않게 -->
    <CardCorner v-if="t.kind === 'terminal' || t.kind === 'plugin'" v-show="t.id === holder.activeTabId" :tab="t" />
  </template>
  <!-- overlay 종류별 뷰 (hex 는 path 키라 탭 전환 시 컴포넌트가 갈린다) -->
  <HexView v-if="overlay?.kind === 'hex'" :key="overlay.path" :path="overlay.path" />
  <TerminalView v-else-if="overlay?.kind === 'terminal'" :key="overlay.term" :term="overlay.term" :active="active" />
  <!-- 폴더 탭 — 탭 안 이동은 id 가 바뀌므로 key 를 두지 않는다 (같은 인스턴스가 path 변화를 따라간다) -->
  <FolderView v-else-if="overlay?.kind === 'folder'" :group-id="groupId" :tab-id="overlay.tabId" :path="overlay.path" />
  <SettingsView v-else-if="overlay?.kind === 'settings'" :tab="overlay.tab" />
  <DownloadsView v-else-if="overlay?.kind === 'downloads'" />
  <ImageView v-else-if="overlay?.kind === 'image'" :path="overlay.path" :data="overlay.data" />
  <div v-else-if="overlay?.kind === 'loading'" class="loading" />
  <!-- 열 수 없는 파일(크기 초과·이진) 안내 -->
  <div v-else-if="overlay?.kind === 'unopenable'" class="unopenable">
    <p v-if="overlay.reason.kind === 'large'">
      The file is not displayed in the text editor because it is too large
      ({{ fmtMB(overlay.reason.size) }}).
    </p>
    <p v-else>
      The file is not displayed in the text editor because it is either binary or
      uses an unsupported text encoding.
    </p>
    <!-- 동작은 아이콘 붙은 버튼 한 줄 (ticket unopenable-actions-buttons, 사용자 결정 2026-11-11 — Open Externally 만 주 버튼) -->
    <div v-if="activeTab" class="unopenable-actions">
      <!-- hex 뷰어는 청크 읽기라 크기 상한이 없다 — 두 사유 모두 진입점 -->
      <button class="unopenable-btn" @click="openHex(activeTab.path)"><span class="codicon codicon-file-binary" />Open in Hex Editor</button>
      <!-- 허용 확장자(Office 계열)는 앱에서 사본을 OS 기본 앱으로 (ticket open-externally) — 웹은 브라우저가 외부 앱을 못 연다.
           본 버튼은 연동, v 는 연동/읽기 전용 메뉴 -->
      <span v-if="sessionsKind() === 'app' && canOpenExternally(activeTab.path)" class="unopenable-split">
        <button class="unopenable-btn primary" @click="openExternally(activeTab.path)"><span class="codicon codicon-link-external" />Open Externally</button>
        <button class="unopenable-btn primary drop" title="More Open Options" @click="openExternallyMenu($event, activeTab.path)"><span class="codicon codicon-chevron-down" /></button>
      </span>
      <!-- 파일이 이 PC 에 없을 때 — 앱의 원격 세션은 Office 계열이어도 Open Externally 와 함께 (사용자 결정 2026-10-16) -->
      <button v-if="showDownload" class="unopenable-btn" @click="downloadNow(activeTab.path, 'file')"><span class="codicon codicon-cloud-download" />{{ downloadLabel }}</button>
    </div>
  </div>
  <MonacoHost v-if="holder.tabs.length" v-show="!overlay" :holder="holder" :active="active" :fit="fit" @content-height="emit('contentHeight', $event)" />
  </div>
</template>

<style scoped>
.tab-body {
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.loading {
  flex: 1;
}
/* VS Code binary/large 안내 근사 — 중앙 정렬 텍스트 아래 버튼 한 줄. 회색은 Dark+ 보조 버튼 색 — 테마의 secondaryBackground 는
   투명이라 고른 시안(B)과 달라 직접 쓴다 */
.unopenable-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
  margin-top: 14px;
}
.unopenable-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  padding: 0 10px;
  border: 0;
  border-radius: 3px;
  background: #3a3d41;
  color: #ffffff;
  font: inherit;
  cursor: pointer;
}
.unopenable-btn:hover {
  background: #45494e;
}
.unopenable-btn.primary {
  background: var(--vscode-button-background);
  color: var(--vscode-button-foreground);
}
.unopenable-btn.primary:hover {
  background: var(--vscode-button-hoverBackground);
}
.unopenable-split {
  display: inline-flex;
}
.unopenable-split .unopenable-btn:first-child {
  border-radius: 3px 0 0 3px;
}
.unopenable-btn.drop {
  padding: 0 4px;
  border-radius: 0 3px 3px 0;
  border-left: 1px solid var(--vscode-button-separator);
}
.unopenable {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 0 20px;
  text-align: center;
  color: var(--vscode-editor-foreground);
  font-size: 13px;
}
</style>
