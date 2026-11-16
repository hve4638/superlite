<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { previewReloadTick, viewerAutoReload } from '../../model/editors';
import { useSessionScope } from './sessionScope';
import { inlineRelativeAssets } from './previewInline';
import { forgetPreviewScroll, previewScrollOf, setPreviewScroll } from './previewScroll';

// HTML 프리뷰 — 같은 path 의 저장된 내용(doc.savedContent = 디스크 기준)을 sandbox iframe srcdoc 으로
// 렌더한다. 편집 버퍼는 반영하지 않는다 — 저장하거나 외부(다른 도구·git)에서 바뀌어 재로드될 때 다시
// 그린다. allow-same-origin 을 주지 않아 문서 스크립트가 앱 DOM·저장소에 닿지 못한다.
// 상대 경로 리소스(img·css·script)는 그리기 전에 previewInline 이 readFile 로 읽어 문서 안에 넣는다
// (ticket html-preview-relative-assets) — srcdoc 에는 기준 URL 이 없어 브라우저가 풀지 못하기 때문이다.
// dirty 버퍼가 있는 동안의 외부 변경은 에디터 규칙대로 재로드되지 않으므로 프리뷰도 안 바뀐다
// (저장 시 충돌 처리가 맡는다).
// 자동 갱신(viewerAutoReload.html)이 off 면 저장·외부 변경을 따라가지 않고 마지막 렌더를 유지한다 —
// 탭바 "Reload Preview"(previewReloadTick)가 즉시 다시 그리고, on 으로 켜면 동기화.
const props = defineProps<{ path: string }>();
// iframe 안의 클릭은 부모에 mousedown 이 오지 않아 그룹 활성화(EditorGroupView.focusGroup)가 빠진다 —
// 포커스가 iframe 으로 넘어가면 window 가 blur 되므로 그때 활성 요소를 보고 알린다
// contentHeight 는 문서의 높이(px) — .slview 칸이 내용만큼 높이를 잡는다 (ticket superlite-only-viewer)
const emit = defineEmits<{ focus: []; contentHeight: [px: number] }>();
const frame = ref<HTMLIFrameElement | null>(null);
function onWindowBlur() {
  if (frame.value !== null && document.activeElement === frame.value) emit('focus');
}

// WHY: iframe 은 html 이 채워졌을 때만 붙인다(v-if) — srcdoc 빈 iframe 을 먼저 만들고 곧바로 바꾸면
//      초기 about:blank 로드와 경합해 srcdoc 항해가 무시되어 빈 화면이 남는다. 리소스 인라인이 비동기라
//      첫 렌더도 그것을 기다린다 — 원문으로 먼저 그리면 곧 srcdoc 교체(=재로드)가 뒤따라 깜빡인다
const html = ref('');
// 수동 갱신은 내용이 같아도 iframe 을 다시 만든다 (srcdoc 불변이면 Vue 가 갱신하지 않는다)
const frameKey = ref(0);

// 스크롤 보존 (ticket tab-switch-view-reload) — 세션 전환 재마운트·수동/자동 갱신은 문서를 새로 로드하므로, 문서 끝에
// 주입한 스크립트가 스크롤마다 위치를 부모에 알리고 load 뒤 부모가 보낸 위치로 되돌린다. 위치를 srcdoc 에 굽지 않는
// 이유: srcdoc 이 바뀌면 그 자체로 재로드된다. 새 프레임은 복원이 끝날 때까지 숨긴다 (맨 위가 보였다 튀지 않게,
// 흰 번쩍임 대신 편집기 배경) — 같은 프레임의 srcdoc 교체(자동 갱신)는 옛 문서가 남아 있으므로 숨기지 않는다.
// ponytail: 로드 뒤에 늦게 길어지는 문서(지연 이미지 등)는 덜 복원된다. 문서의 CSP 가 인라인 스크립트를 막으면 보존 없음
const SCROLL_SCRIPT = `<script>(function(){
addEventListener('scroll',function(){parent.postMessage({superlitePreviewScroll:[scrollX,scrollY]},'*')},{passive:true});
addEventListener('message',function(e){var p=e.data&&e.data.superlitePreviewRestore;if(p)scrollTo(p[0],p[1])});
new ResizeObserver(function(){parent.postMessage({superlitePreviewHeight:document.documentElement.offsetHeight},'*')}).observe(document.documentElement);
})()</` + `script>`;
const srcdoc = computed(() => html.value + SCROLL_SCRIPT);
const scope = useSessionScope();
const editors = scope.ctx.editors.editors;
const session = scope.id;
const shown = ref(false);

function onLoad() {
  const pos = previewScrollOf(session, props.path);
  if (pos) frame.value?.contentWindow?.postMessage({ superlitePreviewRestore: pos }, '*');
  // 메시지는 다음 태스크에 처리된다 — 한 프레임 뒤에 보인다
  requestAnimationFrame(() => { shown.value = true; });
}
function onMessage(e: MessageEvent) {
  if (frame.value === null || e.source !== frame.value.contentWindow) return;
  const d = e.data as { superlitePreviewScroll?: [number, number]; superlitePreviewHeight?: number } | null;
  if (Array.isArray(d?.superlitePreviewScroll)) setPreviewScroll(session, props.path, d.superlitePreviewScroll);
  else if (typeof d?.superlitePreviewHeight === 'number') emit('contentHeight', d.superlitePreviewHeight);
}

/** 인라인이 비동기라 늦게 끝난 옛 렌더가 최신을 덮지 않게 세대로 가른다 (빠른 연속 저장·수동 갱신) */
let gen = 0;
/** remake=true 면 프레임을 다시 만든다 — 수동 갱신은 내용이 같아도 다시 그려야 한다 */
async function render(content: string, remake: boolean): Promise<void> {
  const mine = ++gen;
  let out = content;
  if (content !== '') {
    try {
      out = await inlineRelativeAssets(content, props.path, scope.ctx.backend);
    } catch {
      out = content; // 인라인이 엎어져도 문서는 그린다 — 그 리소스만 종전처럼 깨진다
    }
  }
  if (mine !== gen) return;
  html.value = out;
  if (remake) {
    shown.value = false;
    frameKey.value++;
  }
}

watch(
  () => [
    editors.docs.get(props.path)?.savedContent ?? '',
    viewerAutoReload.html,
    previewReloadTick.get(props.path) ?? 0,
  ] as const,
  ([content, auto, tick], old) => {
    const manual = old !== undefined && tick !== old[2];
    if (manual) {
      void render(content, true);
      return;
    }
    if (html.value === '') {
      void render(content, false); // 첫 렌더 — off 여도 그린다
      return;
    }
    if (auto) void render(content, false);
  },
  { immediate: true },
);
onMounted(() => {
  window.addEventListener('blur', onWindowBlur);
  window.addEventListener('message', onMessage);
});
onBeforeUnmount(() => {
  window.removeEventListener('blur', onWindowBlur);
  window.removeEventListener('message', onMessage);
  // 사라졌는데 탭도 없으면(닫기·Show Source) 잊는다. 그룹 간 이동은 탭이 남아 있으므로 유지. 세션 전환은 언마운트가
  // 아니다 (ticket session-tab-editor-persist) — 세션이 닫힐 때는 탭이 남은 채라 위치가 남는다 (previewScroll 의 ponytail)
  const id = `preview:${props.path}`;
  const alive = editors.groups.some((g) => g.tabs.some((t) => t.id === id || (t.kind === 'deck' && t.cards.tabs.some((c) => c.id === id))));
  if (!alive) forgetPreviewScroll(session, props.path);
});
</script>

<template>
  <div class="html-preview">
    <iframe
      v-if="html !== ''"
      ref="frame"
      :key="frameKey"
      class="frame"
      :class="{ shown }"
      :srcdoc="srcdoc"
      sandbox="allow-scripts"
      :title="path"
      @load="onLoad"
    />
  </div>
</template>

<style scoped>
.html-preview {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--vscode-editor-background);
}
.frame {
  flex: 1;
  min-height: 0;
  border: 0;
  background: #fff;
  visibility: hidden;
}
.frame.shown {
  visibility: visible;
}
</style>
