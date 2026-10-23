<script lang="ts">
import * as pdfjsLib from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import viewerCss from 'pdfjs-dist/web/pdf_viewer.css?inline';

// pdf.js 뷰어 CSS 는 뷰어 뿌리(.pdf-js) 안에만 건다 — 전역으로 넣으면 최상위 `.sidebar` 규칙이 superlite 사이드바에, `:root` 의
// color-scheme·변수 수십 개가 문서 전체(플러그인 iframe 테마까지)에 걸린다 (ticket pinned-sidebar-pdfjs-css-leak). :root 를 :scope 로
// 바꿔 변수·light-dark() 가 뿌리에서 계산되게 한다. ponytail: pdf.js 가 documentElement 에 쓰는 --viewer-container-height 는 뿌리의
// 기본값 0 에 가려진다 — 쓰는 곳은 쪽 단위 스크롤·펼침의 .dummyPage 뿐이라 이 뷰어(연속 스크롤)와 무관
const viewerStyle = document.createElement('style');
viewerStyle.textContent = `@scope (.pdf-js) {${viewerCss.replace(/:root\b/g, ':scope')}}`;
document.head.append(viewerStyle);

// pdf.js 렌더러 — 연속 스크롤(PDFViewer: 보이는 페이지만 canvas 로 그린다)·텍스트 레이어(선택·복사)·문서 안 찾기.
// 이 블록은 모듈 평가 때 한 번 돈다 (script setup 의 최상위는 인스턴스마다) — PdfView 의 유휴 프리웜이 이 모듈을 불러
// worker 까지 미리 띄운다. pdf_viewer.mjs 는 라이브러리를 globalThis.pdfjsLib 로 찾으므로 그것을 세운 뒤에 동적 import 한다
(globalThis as { pdfjsLib?: unknown }).pdfjsLib = pdfjsLib;
pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;
/** 모든 문서·재로드가 같이 쓰는 worker — 문서마다 1.2MB worker 를 다시 띄우지 않는다 (task.destroy 는 넘겨받은 worker 를 닫지 않는다) */
const worker = new pdfjsLib.PDFWorker();
const viewerMod = import('pdfjs-dist/web/pdf_viewer.mjs');
type ViewerMod = Awaited<typeof viewerMod>;

// pdf.js 가 필요할 때 받아 가는 자원 — 미내장 CJK 글꼴의 CMap·JPEG2000/JBIG2/ICC 디코더 wasm. 빌드에 자산으로 싣고(파일명이
// 해시되므로 디렉토리 URL 을 줄 수 없다) 이름 → URL 표로 BinaryDataFactory 를 대신한다. 표준 14 글꼴(standard_fonts)은 싣지 않는다 —
// 브라우저는 시스템 글꼴로 대신하고, Liberation 이 GPL 예외 라이선스다. quickjs(PDF 안 JS 실행)도 쓰지 않는다
const PDFJS_DIR = '/node_modules/pdfjs-dist/';
const ASSETS = import.meta.glob<string>(
  '/node_modules/pdfjs-dist/{cmaps/*.bcmap,wasm/{openjpeg,jbig2,qcms}*.{wasm,js}}',
  { query: '?url', import: 'default', eager: true },
);
const ASSET_DIR: Record<string, string> = { cMapUrl: 'cmaps/', wasmUrl: 'wasm/' };
class BundledBinaryData {
  async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
    const url = ASSETS[PDFJS_DIR + ASSET_DIR[kind] + filename];
    if (url === undefined) throw new Error(`pdf.js asset not bundled: ${kind} ${filename}`);
    return new Uint8Array(await (await fetch(url)).arrayBuffer());
  }
}

/** 보던 자리 — 쪽·배율에 쪽 안 세로 위치(쪽 높이 대비 비율)까지. 배율·레이아웃이 달라도 같은 자리로 돌아온다 */
interface ViewState { page: number; scale: string; dy: number; left: number }
/** 경로별 마지막 자리 — 탭을 다른 그룹·card 로 옮기거나 분할하면 뷰가 새로 마운트된다. 사라지거나 숨겨질 때 적고 새 뷰가
 *  첫 렌더에 쓴다. ponytail: 창 이동(핸드오프)은 다른 창이라 잃는다, 항목은 지우지 않는다(경로당 작은 객체) */
const viewStates = new Map<string, ViewState>();

/** base64 → 바이트. 매번 새 버퍼 — getDocument 는 받은 버퍼를 worker 로 넘겨 떼어 간다 */
function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

</script>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';

const props = defineProps<{ path: string; data: string; active: boolean }>();

const container = ref<HTMLDivElement | null>(null);
const findInput = ref<HTMLInputElement | null>(null);
const page = ref(1);
const pages = ref(0);
const scale = ref(1);
const error = ref<string | null>(null);
const findOpen = ref(false);
const query = ref('');
const findStatus = ref('');

let eventBus: InstanceType<ViewerMod['EventBus']> | null = null;
const viewer = shallowRef<InstanceType<ViewerMod['PDFViewer']> | null>(null);
let linkService: InstanceType<ViewerMod['PDFLinkService']> | null = null;
/** 지금 문서의 로딩 태스크 — 문서 해제는 태스크 destroy 로 (worker 쪽 자원까지) */
let task: pdfjsLib.PDFDocumentLoadingTask | null = null;
let disposed = false;

async function load(data: string) {
  const v = viewer.value;
  if (!v || !linkService) return;
  // 재로드는 지금 자리를, 첫 렌더는 옮겨 오기 전 뷰가 적어 둔 자리를 이어 간다
  const keep = task ? capture() : viewStates.get(props.path) ?? null;
  try {
    // 두 URL 은 자원을 쓴다는 표시일 뿐 — 실제 조회는 BundledBinaryData 가 표로 한다 (worker 직접 fetch 끔)
    const nextTask = pdfjsLib.getDocument({
      data: base64ToBytes(data),
      worker,
      BinaryDataFactory: BundledBinaryData,
      useWorkerFetch: false,
      cMapUrl: ASSET_DIR.cMapUrl,
      wasmUrl: ASSET_DIR.wasmUrl,
    });
    const next = await nextTask.promise;
    if (disposed) {
      void nextTask.destroy();
      return;
    }
    const old = task;
    task = nextTask;
    error.value = null;
    pages.value = next.numPages;
    eventBus!.on('pagesinit', function restore() {
      eventBus!.off('pagesinit', restore);
      v.currentScaleValue = keep?.scale ?? 'auto';
      if (keep) {
        v.currentPageNumber = Math.min(keep.page, next.numPages);
        const div = v.getPageView(v.currentPageNumber - 1)?.div;
        if (div && keep.page <= next.numPages) container.value!.scrollTop = div.offsetTop + keep.dy * div.clientHeight;
        container.value!.scrollLeft = keep.left;
      }
      page.value = v.currentPageNumber; // 같은 쪽 번호로 다시 세우면 pagechanging 이 오지 않는다
    });
    v.setDocument(next);
    linkService.setDocument(next);
    void old?.destroy();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
}

onMounted(async () => {
  const { EventBus, PDFViewer, PDFLinkService, PDFFindController, LinkTarget } = await viewerMod;
  if (disposed || !container.value) return;
  eventBus = new EventBus();
  linkService = new PDFLinkService({ eventBus, externalLinkTarget: LinkTarget.BLANK });
  const findController = new PDFFindController({ eventBus, linkService });
  viewer.value = new PDFViewer({ container: container.value, eventBus, linkService, findController });
  linkService.setViewer(viewer.value);
  eventBus.on('pagechanging', (e: { pageNumber: number }) => (page.value = e.pageNumber));
  eventBus.on('scalechanging', (e: { scale: number }) => (scale.value = e.scale));
  eventBus.on('updatefindmatchescount', (e: { matchesCount: { current: number; total: number } }) => {
    findStatus.value = e.matchesCount.total ? `${e.matchesCount.current} of ${e.matchesCount.total}` : 'No results';
  });
  eventBus.on('updatefindcontrolstate', (e: { state: number; matchesCount: { current: number; total: number } }) => {
    if (e.state === 1) findStatus.value = 'No results';
    else if (e.matchesCount.total) findStatus.value = `${e.matchesCount.current} of ${e.matchesCount.total}`;
  });
  sync();
});
// 숨은 동안(display:none, 폭 0)에는 그리지 않는다 — 'auto' 배율이 폭 0 으로 계산된다. 보일 때 마지막 데이터로 한 번
let loaded: string | null = null;
function sync() {
  if (!props.active || !viewer.value || loaded === props.data) return;
  loaded = props.data;
  void load(props.data);
}
watch(() => [props.data, props.active], sync);
/** 지금 자리 — 문서가 그려져 있고 보일 때만 의미가 있다 (숨으면 offsetTop 이 0) */
function capture(): ViewState | null {
  const v = viewer.value;
  const c = container.value;
  if (!v || !c || !task || !v.pagesCount) return null;
  const div = v.getPageView(v.currentPageNumber - 1)?.div;
  const dy = div && div.clientHeight ? (c.scrollTop - div.offsetTop) / div.clientHeight : 0;
  return { page: v.currentPageNumber, scale: v.currentScaleValue, dy, left: c.scrollLeft };
}
function remember() {
  const st = capture();
  if (st) viewStates.set(props.path, st);
}
// 숨기 직전(pre flush — 아직 보인다)에 적는다 — 숨은 채 언마운트되면(다른 탭이 활성인 채 그룹 이동 등) 그때는 잴 수 없다
watch(() => props.active, (on) => !on && remember());
onBeforeUnmount(() => {
  if (props.active) remember();
  disposed = true;
  viewer.value?.cleanup();
  void task?.destroy();
});

function goTo(n: number) {
  const v = viewer.value;
  if (v && n >= 1 && n <= pages.value) v.currentPageNumber = n;
}
function onPageInput(e: Event) {
  const el = e.target as HTMLInputElement;
  goTo(Number(el.value));
  el.value = String(page.value);
}
function zoomBy(f: number) {
  const v = viewer.value;
  if (v) v.currentScale = Math.min(10, Math.max(0.1, v.currentScale * f));
}
function setScale(e: Event) {
  const v = viewer.value;
  if (v) v.currentScaleValue = (e.target as HTMLSelectElement).value;
}
function onWheel(e: WheelEvent) {
  if (!e.ctrlKey) return;
  e.preventDefault();
  zoomBy(Math.pow(2, -e.deltaY / 400));
}

function find(again: boolean, previous = false) {
  eventBus?.dispatch('find', {
    source: null, type: again ? 'again' : '', query: query.value,
    caseSensitive: false, entireWord: false, highlightAll: true, findPrevious: previous, matchDiacritics: false,
  });
}
async function openFind() {
  findOpen.value = true;
  await nextTick();
  findInput.value?.select();
}
function closeFind() {
  findOpen.value = false;
  findStatus.value = '';
  eventBus?.dispatch('findbarclose', { source: null });
  container.value?.focus();
}
function onKey(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    e.stopPropagation();
    void openFind();
  }
}
</script>

<template>
  <div class="pdf-js" @keydown.capture="onKey">
    <div class="pdf-toolbar">
      <span class="pdf-pages">
        <input class="pdf-page-input" :value="page" @change="onPageInput" @keydown.enter="onPageInput" />
        / {{ pages }}
      </span>
      <span class="codicon codicon-zoom-out pdf-btn" title="Zoom Out" @click="zoomBy(1 / 1.25)" />
      <span class="codicon codicon-zoom-in pdf-btn" title="Zoom In" @click="zoomBy(1.25)" />
      <select class="pdf-scale" @change="setScale">
        <option value="" disabled selected hidden>{{ Math.round(scale * 100) }}%</option>
        <option value="auto">Automatic</option>
        <option value="page-width">Page Width</option>
        <option value="page-fit">Page Fit</option>
        <option value="1">100%</option>
        <option value="1.5">150%</option>
        <option value="2">200%</option>
      </select>
      <span class="codicon codicon-search pdf-btn" title="Find (Ctrl+F)" @click="openFind" />
      <span v-if="findOpen" class="pdf-find">
        <input
          ref="findInput"
          v-model="query"
          placeholder="Find"
          @input="find(false)"
          @keydown.enter.exact.prevent="find(true)"
          @keydown.shift.enter.prevent="find(true, true)"
          @keydown.esc.prevent="closeFind"
        />
        <span class="pdf-find-status">{{ findStatus }}</span>
        <span class="codicon codicon-arrow-up pdf-btn" title="Previous (Shift+Enter)" @click="find(true, true)" />
        <span class="codicon codicon-arrow-down pdf-btn" title="Next (Enter)" @click="find(true)" />
        <span class="codicon codicon-close pdf-btn" title="Close (Escape)" @click="closeFind" />
      </span>
    </div>
    <div class="pdf-area">
      <div ref="container" class="pdf-scroll" tabindex="0" @wheel="onWheel">
        <div class="pdfViewer" />
      </div>
      <div v-if="error" class="pdf-error">Unable to display PDF: {{ error }}</div>
    </div>
  </div>
</template>

<style scoped>
.pdf-js {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.pdf-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 3px 8px;
  border-bottom: 1px solid var(--border, rgba(128, 128, 128, 0.25));
  font-size: 12px;
}
.pdf-toolbar input,
.pdf-toolbar select {
  background: transparent;
  color: inherit;
  border: 1px solid rgba(128, 128, 128, 0.4);
  border-radius: 2px;
  font: inherit;
  padding: 1px 4px;
}
.pdf-toolbar option {
  background: var(--bg, #252526);
}
.pdf-page-input {
  width: 3.5em;
  text-align: right;
}
.pdf-btn {
  cursor: pointer;
  padding: 2px;
  border-radius: 3px;
}
.pdf-btn:hover {
  background: rgba(128, 128, 128, 0.2);
}
.pdf-find {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-left: 8px;
}
.pdf-find-status {
  min-width: 6em;
  opacity: 0.7;
}
.pdf-area {
  flex: 1;
  min-height: 0;
  position: relative;
}
/* PDFViewer 는 컨테이너가 absolute 여야 한다 (생성자가 검사한다) */
.pdf-scroll {
  position: absolute;
  inset: 0;
  overflow: auto;
  outline: none;
  background: rgba(128, 128, 128, 0.18);
}
.pdf-error {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}
</style>
