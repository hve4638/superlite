<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { PluginViewCtx, PluginViewDef, ViewSlot } from '../../../../plugin-api';
import type { PluginTab } from '../../model/editors';
import { missingViewNote, viewDef } from '../../model/pluginViews';
import { viewSessionApi } from '../../model/plugin';
import { errText, notify } from '../../model/notifications';
import CardNotices from './CardNotices.vue';
import { maybeSessionScope } from './sessionScope';

// 플러그인 뷰 슬롯 (ticket plugin-views, 결정 C) — 탭·카드·사이드바 뷰릿이 같은 컴포넌트를 쓴다. 코어가 Shadow DOM 루트 안에 빈
// 요소를 만들어 뷰 정의의 mount(el, ctx) 에 준다: 플러그인 CSS 가 앱 스타일과 갈리고(CSS 변수 --vscode-* 는 상속), 앱 CSS 도
// 플러그인 DOM 에 닿지 않는다. 정의가 아직 없으면(플러그인 로드 전·꺼짐·오류) 안내만 그리고 정의가 오면(반응형 레지스트리)
// mount 한다. 언마운트·정의 교체(재로드)면 unmount. tab 이 있으면(탭·카드) ctx.setState/setTitle/setIcon/setBadge 가 그 탭을
// 고치고 알림 센터(CardNotices, card 키)를 우측 상단에 얹는다 — 사이드바는 tab 없음(tabId null, set* 무동작).
// ctx 의 fs·proc·services·folder·platform 은 이 자리의 세션에 묶는다 — 탭·카드는 자기 세션(배경이어도), 사이드바는 활성 세션
// (ticket plugin-api-card-session)
const props = defineProps<{ pluginId?: string; viewId?: string; where: ViewSlot; tab?: PluginTab }>();

const pluginId = computed(() => props.tab?.pluginId ?? props.pluginId ?? '');
const viewId = computed(() => props.tab?.viewId ?? props.viewId ?? '');
const def = computed(() => viewDef(pluginId.value, viewId.value));
const note = computed(() => missingViewNote(pluginId.value, viewId.value));

// 탭·카드 자리의 세션 — card id·shared 의 덱 모델 (사이드바는 없다)
const scope = maybeSessionScope();
const host = ref<HTMLElement | null>(null);
let shadow: ShadowRoot | null = null;
let mounted: { def: PluginViewDef; el: HTMLElement } | null = null;

const BASE_STYLE = ':host{display:block;height:100%;overflow:auto;box-sizing:border-box;color:var(--vscode-editor-foreground)}';

function ctxFor(): PluginViewCtx {
  const tab = props.tab;
  const decks = tab ? scope?.ctx.decks : undefined;
  return {
    ...viewSessionApi(pluginId.value, scope?.ctx ?? null),
    slot: props.where,
    tabId: tab?.id ?? null,
    card: tab ? (decks?.sidOf(tab) ?? tab.id) : null,
    shared: tab && decks ? decks.sharedFor(tab) : null,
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
    setIcon(codicon) {
      if (tab) tab.icon = codicon;
    },
    setBadge(badge) {
      if (!tab) return;
      if (badge === null || badge === '') delete tab.badge;
      else tab.badge = String(badge);
    },
  };
}

async function mountView(): Promise<void> {
  const d = def.value;
  if (!host.value || !d || mounted) return;
  shadow ??= host.value.attachShadow({ mode: 'open' });
  shadow.replaceChildren();
  const style = document.createElement('style');
  style.textContent = BASE_STYLE;
  const el = document.createElement('div');
  el.style.height = '100%';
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
  const { def: d, el } = mounted;
  mounted = null;
  try {
    d.unmount?.(el);
  } catch (e) {
    notify('warning', `Plugin "${pluginId.value}" view "${viewId.value}" failed to unmount: ${errText(e)}`);
  }
  shadow?.replaceChildren();
}

onMounted(() => void mountView());
// 정의가 오거나 바뀌면(플러그인 로드·재로드) 다시 mount
watch(def, () => {
  unmountView();
  void mountView();
});
onBeforeUnmount(unmountView);
</script>

<template>
  <div class="plugin-view">
    <div v-if="!def" class="plugin-missing">{{ note }}</div>
    <div v-show="def" ref="host" class="plugin-host" />
    <CardNotices v-if="tab" :card="tab.id" />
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
  align-items: center;
  justify-content: center;
  padding: 0 20px;
  text-align: center;
  color: var(--vscode-descriptionForeground);
  font-size: 13px;
}
</style>
