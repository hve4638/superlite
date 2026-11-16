<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { previewReloadTick } from '../../model/editors';
import { CODE_KEYS, keybindingChords, runKeybinding } from '../../model/commands';
import { openExternal, openUrl } from '../../model/window';
import { MONO_FONT_FAMILY } from '../../theme/fonts';
import { useSessionScope } from './sessionScope';
import { renderMarkdown, type ImageCache } from './markdownRender';
import { dirOf, resolveRef } from './previewInline';
import { forgetPreviewScroll, previewScrollOf, setPreviewScroll } from './previewScroll';

// 마크다운 프리뷰 (ticket markdown-preview) — HtmlPreview 와 같은 sandbox iframe(allow-same-origin 없음)에 렌더 결과를 그린다.
// HTML 프리뷰와 달리 편집 중인 버퍼(doc.content)를 따라간다 (사용자 결정 2026-10-17) — 입력이 멎으면 다시 그리고,
// 프레임을 갈지 않고 본문만 메시지로 바꿔 끼워 스크롤·깜빡임이 없다. 프레임은 첫 렌더·수동 갱신(Reload Preview) 때만 새로 만든다.
// 문서 안 raw HTML 은 렌더하되 CSP 가 nonce 붙은 우리 스크립트 말고는 막는다 — 막지 않으면 문서 스크립트가 아래 링크·키
// 메시지를 흉내 내 앱에 파일 열기·명령 실행을 시킬 수 있다.
// 링크: #제목은 프레임 안에서 이동, http(s) 는 openUrl(설정의 내부·외부 분기), mailto 는 외부, 상대 경로는 이 세션에서 openFile.
// 프레임에 포커스가 있으면 키가 앱에 오지 않으므로 워크벤치 키바인딩 chord 만 넘긴다 (Ctrl+Shift+V 로 돌아가기 등).
const props = defineProps<{ path: string }>();
// contentHeight 는 문서의 높이(px) — .slview 칸이 내용만큼 높이를 잡는다 (ticket superlite-only-viewer)
const emit = defineEmits<{ focus: []; contentHeight: [px: number] }>();
const frame = ref<HTMLIFrameElement | null>(null);
function onWindowBlur() {
  if (frame.value !== null && document.activeElement === frame.value) emit('focus');
}

const scope = useSessionScope();
const editors = scope.ctx.editors.editors;
const session = scope.id;
/** 프레임을 만들 때의 본문 — 이후 갱신은 메시지로만 가므로 srcdoc 은 바뀌지 않는다 */
const initial = ref<string | null>(null);
const frameKey = ref(0);
const shown = ref(false);
let loaded = false;
let pending: string | null = null;
let images: ImageCache = new Map();

function themeCss(): string {
  const cs = getComputedStyle(document.documentElement);
  const v = (name: string) => cs.getPropertyValue(`--vscode-${name}`).trim();
  // 토큰 색 클래스(.mtk1 …)는 monaco 가 문서에 넣은 스타일을 그대로 옮긴다 — colorize 결과가 그 클래스를 쓴다
  const tokens = document.querySelector('style.monaco-colors')?.textContent ?? '';
  return `:root{color-scheme:dark}
body{margin:0;padding:12px 26px 40px;background:${v('editor-background')};color:${v('editor-foreground')};font:14px/1.6 -apple-system,'Segoe UI','Malgun Gothic',sans-serif;word-wrap:break-word}
a{color:${v('textLink-foreground')};text-decoration:none}a:hover{text-decoration:underline}
h1,h2{padding-bottom:.3em;border-bottom:1px solid ${v('widget-border')}}h1,h2,h3,h4,h5,h6{margin:1.2em 0 .6em;line-height:1.25}
code{font-family:${MONO_FONT_FAMILY};font-size:.9em}
:not(pre)>code{padding:.15em .35em;border-radius:3px;background:${v('textPreformat-background')};color:${v('textPreformat-foreground')}}
pre{padding:12px 16px;overflow:auto;border-radius:4px;background:${v('textCodeBlock-background')};line-height:1.4}
blockquote{margin:0 0 1em;padding:0 1em;border-left:4px solid ${v('textBlockQuote-border')};background:${v('textBlockQuote-background')}}
table{border-collapse:collapse;margin-bottom:1em}th,td{padding:5px 10px;border:1px solid ${v('widget-border')}}
hr{border:0;border-top:1px solid ${v('widget-border')}}
img{max-width:100%}
ul.contains-task-list{padding-left:1.4em}li.task-list-item{list-style:none}li.task-list-item>input,li.task-list-item>p>input{margin:0 .4em 0 -1.4em;vertical-align:middle}
${tokens}`;
}

function shellOf(body: string): string {
  const nonce = crypto.randomUUID();
  const script = `(function(){
var root=document.getElementById('root'),chords=new Set(${JSON.stringify(keybindingChords())}),codeKeys=${JSON.stringify(CODE_KEYS)};
addEventListener('scroll',function(){if(innerHeight>0)parent.postMessage({superlitePreviewScroll:[scrollX,scrollY]},'*')},{passive:true});
addEventListener('message',function(e){if(e.source!==parent||!e.data)return;var d=e.data;
if(d.superlitePreviewRestore)scrollTo(d.superlitePreviewRestore[0],d.superlitePreviewRestore[1]);
if(typeof d.superliteMdBody==='string')root.innerHTML=d.superliteMdBody});
new ResizeObserver(function(){parent.postMessage({superlitePreviewHeight:document.documentElement.offsetHeight},'*')}).observe(document.documentElement);
addEventListener('click',function(e){var a=e.target.closest&&e.target.closest('a[href]');if(!a)return;e.preventDefault();var h=a.getAttribute('href');
if(h.charAt(0)==='#'){var id=decodeURIComponent(h.slice(1)),t=document.getElementById(id)||document.getElementsByName(id)[0];if(t)t.scrollIntoView();return}
parent.postMessage({superliteMdLink:h},'*')});
addEventListener('keydown',function(e){var p=[];if(e.ctrlKey)p.push('ctrl');if(e.shiftKey)p.push('shift');if(e.altKey)p.push('alt');if(e.metaKey)p.push('meta');
var k=codeKeys[e.code]||e.key.toLowerCase();if(['control','shift','alt','meta'].indexOf(k)<0)p.push(k);if(!chords.has(p.join('+')))return;
e.preventDefault();parent.postMessage({superliteKey:{key:e.key,code:e.code,ctrlKey:e.ctrlKey,shiftKey:e.shiftKey,altKey:e.altKey,metaKey:e.metaKey}},'*')});
})()`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: http: https:; media-src data: http: https:; style-src 'unsafe-inline'; font-src data:; script-src 'nonce-${nonce}'">
<style>${themeCss()}</style></head><body><div id="root">${body}</div><script nonce="${nonce}">${script}</` + `script></body></html>`;
}
const srcdoc = computed(() => (initial.value === null ? '' : shellOf(initial.value)));

function onLoad() {
  loaded = true;
  if (pending !== null) frame.value?.contentWindow?.postMessage({ superliteMdBody: pending }, '*');
  pending = null;
  const pos = previewScrollOf(session, props.path);
  if (pos) frame.value?.contentWindow?.postMessage({ superlitePreviewRestore: pos }, '*');
  requestAnimationFrame(() => { shown.value = true; });
}

function openLink(href: string) {
  if (/^https?:/i.test(href)) return openUrl(href);
  if (/^mailto:/i.test(href)) return openExternal(href);
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return; // 그 밖의 스킴(javascript: 등)은 열지 않는다
  const path = resolveRef(dirOf(props.path), href);
  if (path !== null) void scope.ctx.editors.openFile(path);
}
function onMessage(e: MessageEvent) {
  if (frame.value === null || e.source !== frame.value.contentWindow) return;
  const d = e.data as { superlitePreviewScroll?: [number, number]; superlitePreviewHeight?: number; superliteMdLink?: string; superliteKey?: KeyboardEventInit } | null;
  if (Array.isArray(d?.superlitePreviewScroll)) setPreviewScroll(session, props.path, d.superlitePreviewScroll);
  else if (typeof d?.superlitePreviewHeight === 'number') emit('contentHeight', d.superlitePreviewHeight);
  else if (typeof d?.superliteMdLink === 'string') openLink(d.superliteMdLink);
  else if (d?.superliteKey) runKeybinding(d.superliteKey as KeyboardEvent);
}

/** 비동기 렌더(이미지 읽기·colorize)가 늦게 끝난 옛 결과가 최신을 덮지 않게 세대로 가른다 */
let gen = 0;
async function render(text: string, remake: boolean): Promise<void> {
  const mine = ++gen;
  if (remake) images = new Map();
  let body: string;
  try {
    body = await renderMarkdown(text, props.path, scope.ctx.backend, images);
  } catch {
    return;
  }
  if (mine !== gen) return;
  if (remake || initial.value === null) {
    loaded = false;
    pending = null;
    shown.value = false;
    initial.value = body;
    frameKey.value++;
  } else if (!loaded) {
    // 아직 문서를 싣는 중 — 메시지를 받을 스크립트가 없다. srcdoc 을 바꾸면 초기 로드와 경합하므로(HtmlPreview 의 WHY) load 뒤에 보낸다
    pending = body;
  } else {
    frame.value?.contentWindow?.postMessage({ superliteMdBody: body }, '*');
  }
}

/** 입력이 멎은 뒤 다시 그린다 — 글자마다 그리면 긴 문서·코드 블록이 입력을 붙잡는다 */
const DEBOUNCE_MS = 150;
let timer: ReturnType<typeof setTimeout> | undefined;
watch(
  () => [editors.docs.get(props.path)?.content, previewReloadTick.get(props.path) ?? 0] as const,
  ([content, tick], old) => {
    if (content === undefined) return; // 문서가 아직 안 왔다 (탭이 먼저 뜬다)
    clearTimeout(timer);
    if (old === undefined || old[0] === undefined || tick !== old[1]) {
      void render(content, old !== undefined && tick !== old[1]);
      return;
    }
    timer = setTimeout(() => void render(content, false), DEBOUNCE_MS);
  },
  { immediate: true },
);
// 탭 전환(v-show)으로 숨으면 프레임 뷰포트가 0 이 되어 스크롤이 0 으로 눌린다 — 다시 크기를 얻을 때 기억한 위치로 되돌린다
const box = ref<HTMLDivElement | null>(null);
let wasHidden = false;
const sizeWatch = new ResizeObserver(([e]) => {
  const hidden = e.contentRect.height === 0;
  if (wasHidden && !hidden && loaded) {
    const pos = previewScrollOf(session, props.path);
    if (pos) frame.value?.contentWindow?.postMessage({ superlitePreviewRestore: pos }, '*');
  }
  wasHidden = hidden;
});
onMounted(() => {
  if (box.value !== null) sizeWatch.observe(box.value);
  window.addEventListener('blur', onWindowBlur);
  window.addEventListener('message', onMessage);
});
onBeforeUnmount(() => {
  clearTimeout(timer);
  sizeWatch.disconnect();
  window.removeEventListener('blur', onWindowBlur);
  window.removeEventListener('message', onMessage);
  // 탭까지 사라졌으면 스크롤 위치를 잊는다. HtmlPreview 와 달리 Ctrl+Shift+V 로 편집기가 된 것(같은 path 의 file 탭)은
  // 잊지 않는다 — 편집기에 다녀와도 읽던 자리로 돌아온다 (사용자 지적 2026-10-17)
  const ids = [`preview:${props.path}`, props.path];
  const alive = editors.groups.some((g) => g.tabs.some((t) => ids.includes(t.id) || (t.kind === 'deck' && t.cards.tabs.some((c) => ids.includes(c.id)))));
  if (!alive) forgetPreviewScroll(session, props.path);
});
</script>

<template>
  <div ref="box" class="md-preview">
    <iframe
      v-if="initial !== null"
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
.md-preview {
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
  visibility: hidden;
}
.frame.shown {
  visibility: visible;
}
</style>
