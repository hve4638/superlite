<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { NotifyOptions, PluginViewCtx, PluginViewDef, ViewSlot } from '../../../../plugin-api';
import type { PluginTab } from '../../model/editors';
import { missingOnRemote, missingViewNote, pluginNotify, replaceCtx, viewDef } from '../../model/pluginViews';
import { frameEntry, openFrameView } from '../../model/pluginRenderer';
import type { PluginFrame } from '../../model/pluginFrame';
import { activeMachine, copyToRemote, machineOf, viewSessionApi } from '../../model/plugin';
import { hideFloatingSideBar } from '../../model/workbench';
import { clearFromView, noticeFromView, viewSeen } from '../../model/notifyFeed';
import { resolvePluginNotifyOpts } from '../../model/notifyOptions';
import { errText, notify } from '../../model/notifications';
import { CODE_KEYS, priorityChords, runKeybinding } from '../../model/commands';
import { guardFrameKeys } from '../../model/frameKeys';
import { setTopInset as setCardTopInset, withoutFloats } from '../../model/pluginFloats';
import { maybeSessionScope } from './sessionScope';

// 플러그인 뷰 슬롯 (ticket plugin-views, 결정 C) — 탭·카드·사이드바 뷰릿이 같은 컴포넌트를 쓴다. 코어가 Shadow DOM 루트 안에 빈
// 요소를 만들어 뷰 정의의 mount(el, ctx) 에 준다: 플러그인 CSS 가 앱 스타일과 갈리고(CSS 변수 --vscode-* 는 상속), 앱 CSS 도
// 플러그인 DOM 에 닿지 않는다. 정의가 아직 없으면(플러그인 로드 전·꺼짐·오류) 안내만 그리고 정의가 오면(반응형 레지스트리)
// mount 한다. 언마운트·정의 교체(재로드)면 unmount. tab 이 있으면(탭·카드) ctx.setState/setTitle/setIcon/setBadge 가 그 탭을
// 고친다 (알림 센터·떠 있는 창은 TabBody 의 CardCorner 가 얹는다 — setTopInset 이 그 칸의 위쪽 기준선) — 사이드바는 tab 없음(tabId null, set* 무동작).
// ctx 의 fs·proc·services·folder·platform 은 이 자리의 세션에 묶는다 — 탭·카드는 자기 세션(배경이어도), 사이드바는 활성 세션
// (ticket plugin-api-card-session). 그리는 플러그인도 그 세션의 머신에서 켜지는 인스턴스다 (ticket plugin-placement-local-remote) —
// 이 PC 에만 있는 workspace 플러그인의 탭·카드가 원격 세션에 있으면 안내와 Install on <원격> 버튼을 그린다.
// 새 방식 플러그인의 매니페스트 뷰(frameEntry)는 Shadow DOM 대신 sandbox iframe 에 그린다 (ticket plugin-main-renderer 3단계,
// model/pluginRenderer) — ctx 는 같은 것을 메시지로 넘긴다. iframe 이 포커스를 얻으면 focus 를 내보내 그 카드의 그룹을 활성으로 한다
const props = defineProps<{ pluginId?: string; viewId?: string; where: ViewSlot; tab?: PluginTab }>();
const emit = defineEmits<{ focus: [] }>();

// 탭·카드 자리의 세션 — card id·shared 의 덱 모델 (사이드바는 없다)
const scope = maybeSessionScope();

const pluginId = computed(() => props.tab?.pluginId ?? props.pluginId ?? '');
const viewId = computed(() => props.tab?.viewId ?? props.viewId ?? '');
const machine = computed(() => (scope ? machineOf(scope.ctx) : activeMachine()));
const def = computed(() => viewDef(pluginId.value, viewId.value, machine.value));
const note = computed(() => missingViewNote(pluginId.value, viewId.value, machine.value));
const installable = computed(() => missingOnRemote(pluginId.value, machine.value));
const installing = ref('');
async function installHere(): Promise<void> {
  const rec = installable.value;
  if (!rec || installing.value) return;
  installing.value = `Installing ${rec.id} on ${machine.value}…`;
  try {
    await copyToRemote([rec], machine.value, (t) => (installing.value = t));
  } finally {
    installing.value = '';
  }
}
const host = ref<HTMLElement | null>(null);
const frameHost = ref<HTMLElement | null>(null);
const framed = computed(() => def.value !== undefined && frameEntry(def.value) !== undefined);
let shadow: ShadowRoot | null = null;
let mounted: { def: PluginViewDef; el: HTMLElement; frame?: PluginFrame } | null = null;

const BASE_STYLE = ':host{display:block;height:100%;overflow:auto;box-sizing:border-box;color:var(--vscode-editor-foreground)}';

function ctxFor(): PluginViewCtx {
  const tab = props.tab;
  const decks = tab ? scope?.ctx.decks : undefined;
  return {
    ...viewSessionApi(pluginId.value, scope?.ctx ?? null),
    slot: props.where,
    tabId: tab?.id ?? null,
    card: tab ? (decks?.sidOf(tab) ?? tab.id) : null,
    // 떠 있는 창의 기록(pluginFloats)이 같은 표에 있다 — 플러그인에는 보이지 않게
    shared: tab && decks ? withoutFloats(decks.sharedFor(tab)) : null,
    ...replaceCtx(tab),
    state: tab?.state,
    setState(state) {
      if (!tab) return;
      tab.state = state;
      decks?.updatePluginDesc(tab, { state });
    },
    setTitle(title) {
      if (!tab) return;
      tab.name = title;
      decks?.updatePluginDesc(tab, { title });
      // 덱 안의 card 면 덱 제목(첫 card 이름 (+N))도 다시 잰다
      const deck = scope?.ctx.editors.locate(tab.id)?.deck;
      if (deck) scope?.ctx.editors.refreshDeckTitle(deck);
    },
    setIcon(icon) {
      if (!tab) return;
      tab.icon = icon;
      decks?.updatePluginDesc(tab, { icon });
    },
    setBadge(badge) {
      if (!tab) return;
      if (badge === null || badge === '') delete tab.badge;
      else tab.badge = String(badge);
    },
    // 카드 알림·떠 있는 창을 이 선 아래로 (CardCorner, ticket card-corner-placement) — 화면이 사라지면 지운다 (unmountView)
    setTopInset(px) {
      if (tab) setCardTopInset(tab.id, px);
    },
    // 알림 (ticket notify-options) — 탭·카드면 이 카드의 알림(이 카드가 든 세션에 묶는다, verbs.run('notify') 는 활성 세션으로 간다),
    // 사이드바면 카드가 아닌 플러그인 알림
    notify: tab && scope
      ? Object.assign((message: string, opts?: NotifyOptions) => noticeFromView(scope.ctx, tab.id, resolvePluginNotifyOpts(opts), String(message)), {
        clear: (id?: string) => clearFromView(scope.ctx, tab.id, id),
      })
      : pluginNotify(pluginId.value),
    // 떠 있는 창 자리(FloatView)만의 것
    close() {},
    onOutside: () => () => {},
  };
}

// iframe 화면 안을 누르면 편집기 영역 클릭과 같이 플로팅 사이드바를 접는다 — 창에 mousedown 이 오지 않아 Workbench 의 .main-slot 이
// 못 잡는다. 포커스가 아니라 누름으로만 접는다 (카드가 스스로 포커스를 가져가도 접히면 안 된다, 사용자 결정 2026-10-21). 사이드바 안 뷰는 접지 않는다
function onFrameDown(): void {
  if (props.where !== 'sidebar') hideFloatingSideBar();
  // 화면 안을 누르면 그 카드를 본 것 — 알림 상자의 그 카드 줄을 지운다
  if (props.tab && scope) viewSeen(scope.ctx, props.tab.id);
}

async function mountFrame(d: PluginViewDef): Promise<void> {
  if (!frameHost.value) return;
  const m: NonNullable<typeof mounted> = { def: d, el: frameHost.value };
  mounted = m;
  try {
    const f = await openFrameView(frameHost.value, d, pluginId.value, viewId.value, machine.value, ctxFor(), () => props.tab?.state, () => emit('focus'), onFrameDown);
    if (mounted !== m) {
      void f.stop();
      return;
    }
    m.frame = f;
    await f.ready;
  } catch (e) {
    if (mounted === m) notify('error', `Plugin "${pluginId.value}" view "${viewId.value}" failed to mount: ${errText(e)}`);
  }
}

async function mountView(): Promise<void> {
  const d = def.value;
  if (d && !mounted && frameEntry(d) !== undefined) return mountFrame(d);
  if (!host.value || !d || mounted) return;
  shadow ??= host.value.attachShadow({ mode: 'open' });
  shadow.replaceChildren();
  const style = document.createElement('style');
  style.textContent = BASE_STYLE;
  const el = document.createElement('div');
  el.style.height = '100%';
  // 플러그인이 넣는 srcdoc iframe(slcode 카드 화면 등)에 우선 키 전달 스크립트를 넣는다 (frameKeys.ts)
  guardFrameKeys(el, () => ({ chords: priorityChords(), codeKeys: CODE_KEYS }));
  shadow.append(style, el);
  mounted = { def: d, el };
  try {
    await d.mount(el, ctxFor());
  } catch (e) {
    notify('error', `Plugin "${pluginId.value}" view "${viewId.value}" failed to mount: ${errText(e)}`);
  }
}

function unmountView(): void {
  if (!mounted) return;
  const { def: d, el, frame } = mounted;
  mounted = null;
  if (props.tab) setCardTopInset(props.tab.id, 0);
  if (frameEntry(d) !== undefined) {
    void frame?.stop();
    return;
  }
  try {
    d.unmount?.(el);
  } catch (e) {
    notify('warning', `Plugin "${pluginId.value}" view "${viewId.value}" failed to unmount: ${errText(e)}`);
  }
  shadow?.replaceChildren();
}

// 뷰 안의 iframe (slcode 카드의 서비스 웹 등 — ticket plugin-focus-shortcuts-lost). iframe 안의 클릭은 부모에 mousedown 이 오지 않아
// 그룹 활성화가 빠진다 — UrlView·HtmlPreview 와 같은 window blur 트릭. Shadow DOM 안이라 document.activeElement 는 host 다
function onWindowBlur(): void {
  if (host.value !== null && document.activeElement === host.value && shadow?.activeElement instanceof HTMLIFrameElement) emit('focus');
}
// relay /svc 가 서비스 웹 문서에 넣은 전달 스크립트가 parent 로 보낸 우선 키 {t:'key', …} (형식 ws docs/decision/key-forwarding.md) —
// 이 뷰 안 iframe 이 보낸 것만 받는다. 그 카드의 그룹을 먼저 활성으로 해 탭·카드 넘기기가 이 그룹에 작용하게 한다
function onMessage(e: MessageEvent): void {
  const d = e.data as Record<string, unknown> | null;
  if (d?.t !== 'key' || typeof d.key !== 'string' || typeof d.code !== 'string') return;
  if (!shadow || ![...shadow.querySelectorAll('iframe')].some((f) => f.contentWindow === e.source)) return;
  emit('focus');
  runKeybinding({ key: d.key, code: d.code, ctrlKey: d.ctrlKey === true, shiftKey: d.shiftKey === true, altKey: d.altKey === true, metaKey: d.metaKey === true });
}

onMounted(() => {
  void mountView();
  window.addEventListener('blur', onWindowBlur);
  window.addEventListener('message', onMessage);
});
// 정의가 오거나 바뀌면(플러그인 로드·재로드) 다시 mount
watch(def, () => {
  unmountView();
  void mountView();
});
onBeforeUnmount(() => {
  window.removeEventListener('blur', onWindowBlur);
  window.removeEventListener('message', onMessage);
  unmountView();
});
</script>

<template>
  <div class="plugin-view">
    <div v-if="!def" class="plugin-missing">
      <span>{{ installing || note }}</span>
      <button v-if="installable && !installing" class="install" @click="installHere">Install on {{ machine }}</button>
    </div>
    <div v-show="def && !framed" ref="host" class="plugin-host" />
    <div v-show="framed" ref="frameHost" class="plugin-host" />
  </div>
</template>

<style scoped>
.plugin-view {
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.plugin-host {
  flex: 1;
  min-height: 0;
}
.plugin-missing {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 10px;
  align-items: center;
  justify-content: center;
  padding: 0 20px;
  text-align: center;
  color: var(--vscode-descriptionForeground);
  font-size: 13px;
}
.install {
  padding: 4px 12px;
  border: 0;
  border-radius: 2px;
  cursor: pointer;
  font: inherit;
  background: var(--vscode-button-background);
  color: var(--vscode-button-foreground);
}
.install:hover {
  background: var(--vscode-button-hoverBackground);
}
</style>
