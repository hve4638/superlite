<script setup lang="ts">
// URL 탭 (ticket browser-tab-iframe) — 최소 브라우저 바(뒤로·앞으로·새로고침·주소칸·외부 열기) + sandbox iframe.
// 부모(EditorGroupView)가 v-show 로 붙여 두므로 탭을 오가도 페이지가 다시 로드되지 않는다.
//
// 보안: 앱 origin 과 같은 URL 은 거부한다 — allow-same-origin 이 붙은 같은 origin 프레임은 부모 window 와
// Tauri IPC(boot_info 의 데몬 토큰)에 닿는다. cross-origin 프레임에는 allow-same-origin 을 줘도 부모에 못 닿고
// (조사 실측 SecurityError), 빼면 dev 앱의 localStorage·cookie 가 깨지므로 준다. 리다이렉트로 앱 origin 에
// 도달하는 우회는 load 때 contentWindow.location 접근이 성공하는 성질로 잡아 프레임을 내린다.
// 스킴은 http(s) 만 — javascript: 프레임은 부모 origin 을 상속한다. allow-top-navigation 계열은 주지 않아
// 프레임이 앱 창 자체를 다른 URL 로 바꿀 수 없다.
//
// 주소칸은 입력한 URL 만 보인다 — 프레임 안에서 링크를 따라간 현재 URL 은 cross-origin 이라 읽을 수 없다
// (VS Code Simple Browser 와 같은 제약, 실제 추적은 browser-tab-full 의 자식 웹뷰). 새로고침·외부 열기도
// 입력한 URL 기준. 뒤로/앞으로는 부모 history 를 움직이되 urlNav 장부로 앱 페이지를 떠나지 않게 한다.
//
// 자식 웹뷰 (ticket browser-tab-full, 실험 설정 experimental.nativeBrowserTab — 데스크톱 앱만): iframe 대신 NativeFrame 이 진짜 브라우저
// 웹뷰를 띄운다. 그때 주소칸은 페이지의 실제 주소(포워드 주소는 원래 주소로 되돌려), 탭 이름은 페이지 제목, 뒤로·앞으로·새로고침·멈춤은
// 웹뷰에, DevTools 버튼, 주소칸 방문 기록(model/urlHistory). 새 창 요청은 같은 그룹의 새 URL 탭으로. 페이지가 처리하지 않은 앱 단축키는
// 웹뷰가 넘겨 여기서 실행한다. 설정을 바꾸면 엔진이 곧바로 바뀐다(NativeFrame 마운트·언마운트).
//
// 데몬 위치 접속 토글 (ticket remote-port-forward): 원격 세션의 앱에서만 보인다. 켜면 relay 포워드(model/forward)를 열어
// 프레임에는 http://127.0.0.1:N/… 을 넣고 주소칸은 원래 URL 을 유지한다 — 원격 터미널의 localhost·내부망 주소가 사용자 PC
// 에서 안 닿는 문제의 해법. 수명은 이 탭이 쥔다 (끄거나 닫히면 close). 세션 재접속 뒤에는 relay 가 거둔 뒤라 다시 연다.
// 포워드 ssh 는 세션보다 먼저 죽을 수 있다 (ticket url-tab-forward-unreliable) — 죽음을 알려 주는 통로는 없고, 새로고침이
// 포워드를 다시 연다. relay 는 ssh 가 살아 있으면 같은 포트를, 죽었으면 새로 띄운 포트를 준다.
// https 는 인증서 이름 불일치라 토글 비활성 (후속 ticket). 외부 열기도 켜져 있으면 포워드 주소 — 사용자 PC 의 브라우저가
// 원격 대상에 닿는 길은 그 포트뿐이다.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { pushUrlDiag } from '../../model/editors';
import { useSessionScope } from './sessionScope';
import { errText, notify } from '../../model/notifications';
import { clearWebviewCache, openExternal } from '../../model/window';
import { closeForward, forwardSupported, forwardTarget, forwardedUrl, openForward } from '../../model/forward';
import { forwardMarked, forwardPortChanged, markExternalOpen } from '../../model/forwardMark';
import { canGoBack, canGoForward, goBack, goForward, onFrameGone, onFrameLoad } from './urlNav';
import NativeFrame from './NativeFrame.vue';
import { nativeBrowserOn, type PreviewEvent } from './nativePreview';
import { runKeybinding } from '../../model/commands';
import { recordVisit, retitleVisit, searchVisits, type UrlVisit } from '../../model/urlHistory';

const props = defineProps<{ groupId: number; tabId: string; url: string; proxy?: boolean }>();
// 자기 세션 (ticket session-tab-editor-persist) — editors·포워드의 세션 id·연결 상태 모두 이 세션 것
const session = useSessionScope().ctx;
const { editors, navigateUrlTab, setUrlTabProxy, setUrlTabTitle, openUrl } = session.editors;
// iframe 안의 클릭은 부모에 mousedown 이 오지 않아 그룹 활성화가 빠진다 — HtmlPreview 와 같은 window blur 트릭
const emit = defineEmits<{ focus: [] }>();
const frame = ref<HTMLIFrameElement | null>(null);
const addr = ref<HTMLInputElement | null>(null);
const input = ref(props.url);
const src = ref(props.url);
/** 새로고침은 프레임을 다시 만든다 — src 재대입은 프레임 안 현재 문서와 같으면 무시될 수 있다 */
const frameKey = ref(0);
const error = ref('');
/** 현재 항해의 load 를 받았는가 — 받기 전에는 프레임 바탕을 흰색 대신 편집기 배경색으로 둔다 (흰 번쩍임 방지).
 *  숨기지는 않는다 — load 는 하위 리소스까지 끝나야 오므로 느린 리소스 하나에 페이지 전체가 가려진다 */
const loaded = ref(false);
/** 마지막으로 load 를 받은 프레임 요소 — 요소가 바뀌었으면 그 프레임의 첫 로드 (urlNav 가 세지 않는다) */
let loadedEl: HTMLIFrameElement | null = null;

// ---- 데몬 위치 접속 (포트 포워드)
// 접속 모드는 attach 뒤에 온다 (Minimal 은 포워드 없음, 와이어 v54) — 복원된 탭이 attach 전에 뜰 수 있어 따라간다
const supported = computed(() => forwardSupported(session.root, session.watch.connection.mode));
const sshHost = /^ssh:\/\/([^/]+)/.exec(session.root ?? '')?.[1] ?? '';
/** 토글이 실제로 작동하는가 — 켜져 있고, 지원 세션이고, 현재 주소가 http 대상 */
const proxyOn = computed(() => props.proxy === true && supported.value && forwardTarget(src.value) !== null);
/** 열린 포워드의 로컬 포트 (없으면 null — 여는 중이거나 실패·꺼짐) */
const fwdPort = ref<number | null>(null);
const fwdBusy = ref(false);
/** relay 에 쥔 참조 — close 로 반납할 키 */
let held: { host: string; port: number } | null = null;
let fwdSeq = 0;
/** 프레임에 넣는 주소 — 토글이 작동하면 포워드 주소, 포워드가 아직 없으면 빈 값(프레임을 만들지 않는다 — 원래 주소는 사용자 PC 에서 안 닿는다) */
const frameSrc = computed(() => {
  if (src.value === '' || !proxyOn.value) return src.value;
  return fwdPort.value === null ? '' : forwardedUrl(src.value, fwdPort.value);
});
const proxyTitle = computed(() => {
  if (src.value !== '' && forwardTarget(src.value) === null) return 'Open from the session host is not available for https (or non-http) URLs';
  const base = `Open from the session host (${sshHost})`;
  return props.proxy === true && fwdPort.value !== null ? `${base} — forwarded to http://127.0.0.1:${fwdPort.value}/` : base;
});

/** 포트가 바뀌면 외부 열기 표시도 맞춘다 (model/forwardMark — 외부로 연 포트가 아니게 되면 끊긴 것) */
function setFwdPort(port: number | null): void {
  fwdPort.value = port;
  forwardPortChanged(props.tabId, port);
}
function releaseForward(): void {
  fwdSeq++;
  if (held !== null) closeForward(session.session, held);
  held = null;
  setFwdPort(null);
  fwdBusy.value = false;
}
/** 새로고침 때 쥔 포워드를 다시 연다 — 새 참조를 받은 뒤 쥐던 참조를 반납해 relay 참조 수는 그대로. 포트가 바뀌었으면
 *  (ssh 가 죽어 relay 가 새로 띄웠다) 프레임 주소가 따라 바뀐다. 실패는 syncForward 와 같이 오류로 보인다 */
async function refreshForward(): Promise<void> {
  const want = held;
  if (want === null) return;
  const my = ++fwdSeq;
  fwdBusy.value = true;
  try {
    const port = await openForward(session.session, want);
    closeForward(session.session, want); // 기다리는 사이 반납·교체됐으면 방금 받은 참조, 아니면 쥐던 참조
    if (my !== fwdSeq) return;
    setFwdPort(port);
  } catch (e) {
    if (my !== fwdSeq) return;
    releaseForward();
    error.value = `Port forward failed: ${errText(e)}`;
  } finally {
    if (my === fwdSeq) fwdBusy.value = false;
  }
}
/** 원하는 상태(proxyOn·대상)와 쥔 포워드를 맞춘다 — 대상이 바뀌면 반납 후 새로 연다 */
async function syncForward(): Promise<void> {
  const want = proxyOn.value ? forwardTarget(src.value) : null;
  if (want !== null && held !== null && held.host === want.host && held.port === want.port) return;
  releaseForward();
  if (want === null) return;
  const my = ++fwdSeq;
  held = want;
  fwdBusy.value = true;
  error.value = '';
  try {
    const port = await openForward(session.session, want);
    if (my !== fwdSeq) {
      closeForward(session.session, want); // 기다리는 사이 반납·교체됨 — relay 참조만 되돌린다
      return;
    }
    onFrameGone(props.tabId);
    loaded.value = false;
    setFwdPort(port);
    diagNav(forwardedUrl(src.value, port));
  } catch (e) {
    if (my !== fwdSeq) return;
    held = null;
    error.value = `Port forward failed: ${errText(e)}`;
  } finally {
    if (my === fwdSeq) fwdBusy.value = false;
  }
}

// 진단 (ticket url-tab-slow-first-load, 임시) — 창 안에서 몇 번째 프레임 항해인지(첫 프레임 비용 분리)와 항해 시각.
// 같은 URL 을 프레임 밖에서 no-cors fetch 해 네트워크 왕복만 따로 잰다 (응답은 안 읽는다)
let navSeq = 0;
let navAt = 0;
let navNo = 0;
function diagNav(u: string): void {
  navNo = ++navSeq;
  navAt = performance.now();
  pushUrlDiag(props.tabId, `nav#${navNo} ${u}`);
  const t = performance.now();
  fetch(u, { mode: 'no-cors', cache: 'no-store', credentials: 'omit' }).then(
    () => pushUrlDiag(props.tabId, `fetch#${navNo} ok ${Math.round(performance.now() - t)}ms`),
    (e: unknown) => pushUrlDiag(props.tabId, `fetch#${navNo} fail ${Math.round(performance.now() - t)}ms ${String(e)}`),
  );
}

/** 입력 → URL. 스킴이 없으면 http://. http(s) 외·앱 origin 은 거부 (사유는 error 에) */
function normalize(raw: string): string | null {
  const s = raw.trim();
  if (s === '') return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `http://${s}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    error.value = `Invalid URL: ${s}`;
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    error.value = `Only http(s) URLs can be opened: ${s}`;
    return null;
  }
  if (u.origin === location.origin) {
    error.value = `Refusing to open the app's own origin: ${u.href}`;
    return null;
  }
  return u.href;
}

function submit(): void {
  error.value = '';
  const u = normalize(input.value);
  if (u === null) {
    if (error.value !== '') {
      onFrameGone(props.tabId);
      src.value = '';
    }
    return;
  }
  input.value = u;
  closeSuggest();
  // 자식 웹뷰는 페이지 안에서 다른 곳으로 갔을 수 있다 — 같은 주소를 다시 쳐도 새로고침이 아니라 그 주소로 간다
  if (u === props.url && native.value && nf.value !== null) nf.value.go(frameSrc.value);
  else if (u === props.url) void reload();
  else navigateUrlTab(props.tabId, u);
}
/** hard(새로고침 아이콘 Ctrl+클릭)면 프레임을 다시 만들기 전에 웹뷰 캐시를 비운다 — cross-origin 프레임은
 *  부모가 캐시 무시 재로드를 시킬 수 없다 (주소에 임시 쿼리를 붙이는 우회는 사이트가 보는 URL 을 바꿔 쓰지 않는다).
 *  비우기가 실패해도 새로고침 자체는 한다 — 사유만 알린다 */
async function reload(hard = false): Promise<void> {
  if (src.value === '') return;
  if (native.value) {
    // 포워드를 다시 연 결과 주소가 바뀌었으면(ssh 가 죽어 새 포트) NativeFrame 이 새 주소로 간다 — 새로고침은 그대로일 때만
    const before = frameSrc.value;
    if (proxyOn.value && !fwdBusy.value) await (held !== null ? refreshForward() : syncForward());
    if (frameSrc.value === before) nf.value?.nav(hard ? 'hardReload' : 'reload');
    return;
  }
  if (hard) await clearWebviewCache().catch((e: unknown) => notify('error', `Clearing cache failed: ${errText(e)}`));
  // 포워드를 다시 연다 — 죽었으면 새 포트를 받고, 앞서 실패했으면 다시 시도한다. 여는 중이면 그 결과를 기다리지 않는다
  if (proxyOn.value && !fwdBusy.value) await (held !== null ? refreshForward() : syncForward());
  onFrameGone(props.tabId);
  loaded.value = false;
  frameKey.value++;
  if (frameSrc.value !== '') diagNav(frameSrc.value);
}
/** 외부 브라우저 — 토글이 작동 중이면 포워드 주소 (원래 주소는 사용자 PC 에서 안 닿는다). 포워드 주소로 열었으면 표시를 단다 */
function external(): void {
  openExternal(native.value && current.value !== '' ? current.value : frameSrc.value !== '' ? frameSrc.value : props.url);
  markExternalOpen(props.tabId, proxyOn.value ? fwdPort.value : null);
}
function onLoad(): void {
  const el = frame.value;
  const first = el !== loadedEl;
  pushUrlDiag(props.tabId, `load#${navNo} ${Math.round(performance.now() - navAt)}ms since nav (first=${first})`);
  loadedEl = el;
  loaded.value = true;
  const w = el?.contentWindow;
  // cross-origin 이면 location 접근이 던진다 — 성공하면 앱 origin 문서가 프레임에 들어온 것 (about:blank 제외)
  let reached: string | null = null;
  try {
    reached = w?.location.href ?? null;
  } catch {
    reached = null;
  }
  if (reached !== null && reached !== 'about:blank') {
    onFrameGone(props.tabId);
    src.value = '';
    error.value = `Refusing to show the app's own origin (reached via redirect): ${reached}`;
    return;
  }
  onFrameLoad(props.tabId, first);
}

watch(() => props.url, (u) => {
  input.value = u;
  error.value = '';
  loaded.value = false;
  src.value = u;
  if (u !== '' && !proxyOn.value) diagNav(u);
});
// 토글·주소가 바뀌면 포워드를 맞춘다. 토글을 끄면 error(포워드 실패)도 걷어 원래 주소로 돌아간다
watch([proxyOn, src], () => {
  if (!proxyOn.value && error.value.startsWith('Port forward failed')) error.value = '';
  void syncForward();
});
// 세션 재접속 — relay 가 /ws 종료 때 세션의 포워드를 거뒀으므로 반납(무해)하고 다시 연다
watch(() => session.watch.connection.ok, (ok) => {
  if (ok && proxyOn.value) {
    releaseForward();
    void syncForward();
  }
});

// ---- 자식 웹뷰 (ticket browser-tab-full)
const native = computed(nativeBrowserOn);
const nf = ref<InstanceType<typeof NativeFrame> | null>(null);
/** 페이지의 실제 주소 (웹뷰 기준 — 포워드면 127.0.0.1:N). '' = 아직 모름 */
const current = ref('');
const loading = ref(false);
let title = '';
/** 포워드 주소(127.0.0.1:로컬포트)를 원래 주소로 되돌린다 — 주소칸·기록·새 탭에는 세션 머신 기준 주소를 둔다 (그 주소로 Enter 하면
 *  다시 포워드된다) */
function logicalUrl(u: string): string {
  if (fwdPort.value === null || src.value === '') return u;
  try {
    const a = new URL(u);
    if (a.hostname !== '127.0.0.1' || a.port !== String(fwdPort.value)) return u;
    const s = new URL(src.value);
    a.protocol = s.protocol;
    a.host = s.host;
    return a.href;
  } catch {
    return u;
  }
}
function showUrl(u: string): void {
  current.value = u;
  if (document.activeElement !== addr.value) input.value = logicalUrl(u);
}
function onNative(e: PreviewEvent): void {
  switch (e.kind) {
    case 'url':
      showUrl(e.url);
      break;
    case 'load':
      loading.value = e.loading;
      showUrl(e.url);
      if (!e.loading) recordVisit(logicalUrl(e.url), title);
      break;
    case 'title':
      title = e.title;
      setUrlTabTitle(props.tabId, e.title);
      if (current.value !== '') retitleVisit(logicalUrl(current.value), e.title);
      break;
    case 'newTab':
      openUrl(logicalUrl(e.url), { proxy: props.proxy });
      break;
    case 'key':
      emit('focus');
      runKeybinding(e.key);
      break;
    case 'focus':
      emit('focus');
      break;
  }
}
// 엔진이 바뀌거나 주소가 처음부터 다시 열리면 이전 페이지 상태를 걷는다
watch([native, frameSrc], () => {
  current.value = '';
  loading.value = false;
  title = '';
});

// 주소칸 방문 기록 목록 — 자식 웹뷰 탭만. 입력할 때 뜨고, 위·아래로 고르고 Enter 로 연다
const suggest = ref<UrlVisit[]>([]);
const pick = ref(-1);
function onAddrInput(): void {
  if (!native.value) return;
  suggest.value = searchVisits(input.value).filter((v) => v.url !== input.value);
  pick.value = -1;
}
function closeSuggest(): void {
  suggest.value = [];
  pick.value = -1;
}
function onAddrKey(e: KeyboardEvent): void {
  if (suggest.value.length === 0) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const n = suggest.value.length;
    pick.value = e.key === 'ArrowDown' ? (pick.value + 1) % n : (pick.value - 1 + n) % n;
    input.value = suggest.value[pick.value].url;
  }
}
function choose(v: UrlVisit): void {
  input.value = v.url;
  closeSuggest();
  submit();
}

// 포커스 요청 소비 — 빈 탭은 주소칸으로. 페이지가 있으면 프레임에 주지 않는다 (프레임이 포커스를 가지면
// 앱 단축키가 안 먹어 탭바 클릭으로 돌아올 길이 막힌다) — 요청만 지운다
const isActiveTab = () => {
  if (editors.activeGroupId !== props.groupId) return false;
  const g = editors.groups.find((g) => g.id === props.groupId);
  return g?.activeTabId === props.tabId;
};
function consumeFocus(): void {
  editors.pendingFocus = false;
  if (props.url === '') void nextTick(() => addr.value?.focus());
}
watch(
  () => editors.pendingFocus && isActiveTab(),
  (on) => { if (on) consumeFocus(); },
);
function onWindowBlur(): void {
  if (frame.value !== null && document.activeElement === frame.value) emit('focus');
}
onMounted(() => {
  window.addEventListener('blur', onWindowBlur);
  pushUrlDiag(props.tabId, 'mount');
  if (src.value !== '' && !proxyOn.value) diagNav(src.value);
  void syncForward();
  if (editors.pendingFocus && isActiveTab()) consumeFocus();
});
onBeforeUnmount(() => {
  window.removeEventListener('blur', onWindowBlur);
  onFrameGone(props.tabId);
  releaseForward();
});
</script>

<template>
  <div class="url-view">
    <div class="bar">
      <template v-if="native">
        <span class="nav codicon codicon-arrow-left" :class="{ disabled: src === '' }" title="Back" @click="nf?.nav('back')" />
        <span class="nav codicon codicon-arrow-right" :class="{ disabled: src === '' }" title="Forward" @click="nf?.nav('forward')" />
        <span v-if="loading" class="nav codicon codicon-close" title="Stop" @click="nf?.nav('stop')" />
      </template>
      <template v-else>
        <span class="nav codicon codicon-arrow-left" :class="{ disabled: !canGoBack(tabId) }" title="Back" @click="goBack(tabId)" />
        <span class="nav codicon codicon-arrow-right" :class="{ disabled: !canGoForward(tabId) }" title="Forward" @click="goForward(tabId)" />
      </template>
      <span
        v-if="!(native && loading)"
        class="nav codicon codicon-refresh"
        :class="{ disabled: src === '' }"
        title="Reload (Ctrl+Click to clear cache)"
        @click="void reload($event.ctrlKey)"
      />
      <div class="addr-box">
        <input
          ref="addr"
          v-model="input"
          class="addr"
          type="text"
          spellcheck="false"
          placeholder="http://localhost:5173/"
          @keydown.enter.prevent="submit()"
          @keydown.escape.prevent="suggest.length > 0 ? closeSuggest() : (input = native && current !== '' ? logicalUrl(current) : url)"
          @keydown="onAddrKey"
          @input="onAddrInput()"
          @focus="($event.target as HTMLInputElement).select(); onAddrInput()"
          @blur="closeSuggest()"
        >
        <!-- 방문 기록 (자식 웹뷰 탭만). data-overlay: 미리보기 위에 겹치므로 그동안 미리보기를 가린다 -->
        <div v-if="suggest.length > 0" class="suggest" data-overlay>
          <div
            v-for="(v, i) in suggest"
            :key="v.url"
            class="suggest-row"
            :class="{ picked: i === pick }"
            @mousedown.prevent="choose(v)"
          >
            <span class="suggest-title">{{ v.title || v.url }}</span>
            <span class="suggest-url">{{ v.url }}</span>
          </div>
        </div>
      </div>
      <span
        v-if="supported"
        class="nav codicon"
        :class="[fwdBusy ? 'codicon-loading codicon-modifier-spin' : 'codicon-remote', { active: proxy === true, disabled: src !== '' && forwardTarget(src) === null }]"
        :title="proxyTitle"
        @click="setUrlTabProxy(tabId, proxy !== true)"
      />
      <span
        v-if="native"
        class="nav codicon codicon-tools"
        :class="{ disabled: frameSrc === '' }"
        title="DevTools"
        @click="nf?.nav('devtools')"
      />
      <span
        class="nav codicon codicon-link-external"
        :class="{ disabled: url === '', 'fwd-external': forwardMarked(tabId) }"
        :title="forwardMarked(tabId) ? 'Open in External Browser — opened through this tab\'s forward; closing the tab disconnects it' : 'Open in External Browser'"
        @click="external()"
      />
    </div>
    <div v-if="error !== ''" class="blocked">{{ error }}</div>
    <NativeFrame v-else-if="native && frameSrc !== ''" ref="nf" :url="frameSrc" @event="onNative" @error="(m) => (error = m)" />
    <iframe
      v-else-if="frameSrc !== ''"
      ref="frame"
      :key="frameKey"
      class="frame"
      :class="{ loaded }"
      :src="frameSrc"
      sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
      :title="url"
      @load="onLoad"
    />
    <div v-else class="empty" />
  </div>
</template>

<style scoped>
.url-view {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--vscode-editor-background);
}
.bar {
  flex-shrink: 0;
  height: 28px;
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 0 6px;
  border-bottom: 1px solid var(--vscode-editorGroup-border);
  color: var(--vscode-foreground);
  user-select: none;
}
.nav {
  font-size: 16px;
  padding: 3px;
  border-radius: 4px;
  cursor: pointer;
  color: var(--vscode-icon-foreground);
}
.nav:hover {
  background: var(--vscode-toolbar-hoverBackground);
}
.nav.disabled {
  opacity: 0.35;
  pointer-events: none;
}
.nav.active {
  color: var(--vscode-textLink-foreground);
}
/* 외부 열기 표시 (ticket url-tab-external-forward-mark) — 탭바 지구본과 같은 색 */
.nav.fwd-external {
  color: var(--sl-forward-external);
}
.addr-box {
  flex: 1;
  min-width: 0;
  margin: 0 6px;
  position: relative;
  display: flex;
}
.suggest {
  position: absolute;
  top: 100%;
  left: 0;
  right: 0;
  z-index: 20;
  margin-top: 2px;
  padding: 2px 0;
  background: var(--vscode-quickInput-background, var(--vscode-editorWidget-background));
  border: 1px solid var(--vscode-widget-border, var(--vscode-editorGroup-border));
  box-shadow: 0 2px 8px var(--vscode-widget-shadow, rgba(0, 0, 0, 0.36));
}
.suggest-row {
  display: flex;
  gap: 8px;
  padding: 2px 8px;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
}
.suggest-row:hover,
.suggest-row.picked {
  background: var(--vscode-list-hoverBackground);
}
.suggest-title {
  flex-shrink: 0;
  max-width: 50%;
  overflow: hidden;
  text-overflow: ellipsis;
}
.suggest-url {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--vscode-descriptionForeground);
}
.addr {
  flex: 1;
  min-width: 0;
  height: 22px;
  padding: 0 6px;
  border: 1px solid var(--vscode-input-border);
  border-radius: 2px;
  background: var(--vscode-input-background);
  color: var(--vscode-input-foreground);
  font: inherit;
  outline: none;
}
.addr:focus {
  border-color: var(--vscode-focusBorder);
}
.frame {
  flex: 1;
  min-height: 0;
  border: 0;
  background: var(--vscode-editor-background);
}
.frame.loaded {
  background: #fff;
}
.empty {
  flex: 1;
}
.blocked {
  padding: 16px;
  color: var(--vscode-errorForeground, #f48771);
  word-break: break-all;
}
</style>
