<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { PluginViewCtx, PluginViewDef } from '../../../../plugin-api';
import type { Card } from '../../model/editors';
import { closeFloat, floatPressed, watchOutside, type FloatEntry } from '../../model/pluginFloats';
import { pluginNotify, replaceCtx, viewDef } from '../../model/pluginViews';
import { frameEntry, openFrameView } from '../../model/pluginRenderer';
import type { PluginFrame } from '../../model/pluginFrame';
import { machineOf, viewSessionApi } from '../../model/plugin';
import { hideFloatingSideBar } from '../../model/workbench';
import { errText, notify } from '../../model/notifications';
import { useSessionScope } from './sessionScope';
import PluginIcon from './PluginIcon.vue';

// 카드에 붙는 떠 있는 창 하나 (ticket plugin-card-hover-popup) — CardCorner 가 card 의 기록(entry)마다 그린다. 크기는 화면이 알리고(size)
// CardCorner 가 card 안에 들어갈 상자(box)를 정해 준다. 새 방식 뷰는 sandbox iframe(부트가 누름의 포커스 옮김을 막는다), 옛 방식은
// Shadow DOM 에 그리고 누름의 기본 동작을 여기서 막는다. 그 플러그인이 이 세션 머신에서 켜져 있지 않으면 아무것도 그리지 않는다.
// state 가 바뀌면 다시 mount 한다 (PluginFloats 계약 — 화면은 mount 때의 ctx.state 만 본다).
// 끌기·줄이기 (ticket card-corner-placement): 눌러 4px 넘게 끌면 drag(창 좌표, 처음에만 누른 자리 from)·drop 을 CardCorner 로 올린다 —
// iframe 화면은 부트가 알리고, 옛 방식 화면과 줄인 네모는 여기서 잰다. 줄이면(min) 화면은 mount 된 채 숨기고 뷰 아이콘 네모를 그린다.
// 줄이기 단추(–)는 커서를 올렸을 때만 보인다 (자리는 CardCorner 가 칸의 안쪽으로)
const props = defineProps<{ entry: FloatEntry; card: Card; maxW: number; box: { w: number; h: number }; min: boolean }>();
const emit = defineEmits<{ size: [w: number, h: number]; drag: [x: number, y: number, from?: { x: number; y: number }]; drop: []; min: [on: boolean] }>();
const scope = useSessionScope();

const machine = computed(() => machineOf(scope.ctx));
const def = computed(() => viewDef(props.entry.pluginId, props.entry.viewId, machine.value));
const host = ref<HTMLElement | null>(null);
interface Mounted {
  def: PluginViewDef;
  frame?: PluginFrame;
  ro?: ResizeObserver;
  el?: HTMLElement;
}
let mounted: Mounted | null = null;
let shadow: ShadowRoot | null = null;
const outs = new Set<() => void>();
let offOutside: (() => void) | null = null;

function ctxFor(): PluginViewCtx {
  const decks = scope.ctx.decks;
  const e = props.entry;
  return {
    ...viewSessionApi(e.pluginId, scope.ctx),
    slot: 'float',
    tabId: null,
    card: decks.sidOf(props.card) ?? props.card.id,
    shared: null,
    ...replaceCtx(undefined),
    state: e.state,
    setState() {},
    setTitle() {},
    setIcon() {},
    setBadge() {},
    setTopInset() {},
    // 떠 있는 창의 알림은 카드가 아닌 플러그인 알림 (ticket notify-options)
    notify: pluginNotify(e.pluginId),
    close() {
      void closeFloat(decks.sharedFor(props.card), e);
    },
    onOutside(cb) {
      outs.add(cb);
      return () => outs.delete(cb);
    },
  };
}

function onDown(): void {
  hideFloatingSideBar();
  if (host.value) floatPressed(host.value);
}

// ---- 줄이기 단추를 보일 때 — 커서가 iframe 화면 위(부트의 hover)거나 이 요소들 위. 창은 출처 없는 iframe 위의 커서를 :hover 로 알 수
//      없다 (커서가 iframe 카드에서 바로 넘어오면 창 문서는 움직임을 한 번도 받지 못한다). 단추로 옮겨 갈 틈을 조금 둔다

const frameHover = ref(false);
const hostHover = ref(false);
const shown = ref(false);
let hideTimer: ReturnType<typeof setTimeout> | undefined;
watch(() => frameHover.value || hostHover.value, (on) => {
  clearTimeout(hideTimer);
  if (on) shown.value = true;
  else hideTimer = setTimeout(() => (shown.value = false), 300);
});

// ---- 이 문서에서 받는 누름 (옛 방식 화면·줄인 네모) — iframe 화면 안의 누름은 여기 오지 않고 부트가 같은 규칙으로 잰다

let press: { id: number; x: number; y: number; moved: boolean; click?: () => void } | null = null;

function pressDown(e: PointerEvent, click?: () => void): void {
  if (e.button !== 0 || !e.isPrimary) return;
  press = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false, click };
  window.addEventListener('pointermove', pressMove, true);
  window.addEventListener('pointerup', pressUp, true);
  window.addEventListener('pointercancel', pressUp, true);
}
function pressMove(e: PointerEvent): void {
  const p = press;
  if (p === null || e.pointerId !== p.id) return;
  if (p.moved) {
    emit('drag', e.clientX, e.clientY);
    return;
  }
  if (Math.hypot(e.clientX - p.x, e.clientY - p.y) < 4) return;
  p.moved = true;
  emit('drag', e.clientX, e.clientY, { x: p.x, y: p.y });
}
function pressEnd(): void {
  window.removeEventListener('pointermove', pressMove, true);
  window.removeEventListener('pointerup', pressUp, true);
  window.removeEventListener('pointercancel', pressUp, true);
  press = null;
}
function pressUp(e: PointerEvent): void {
  const p = press;
  if (p === null || e.pointerId !== p.id) return;
  pressEnd();
  if (p.moved) {
    emit('drop');
    // 끈 누름 뒤의 click 은 화면에 보내지 않는다 (iframe 부트와 같다) — click 은 pointerup 과 같은 차례에 온다
    if (e.type === 'pointerup') {
      const eat = (ev: Event): void => {
        ev.preventDefault();
        ev.stopPropagation();
      };
      window.addEventListener('click', eat, { capture: true, once: true });
      setTimeout(() => window.removeEventListener('click', eat, true), 0);
    }
  } else if (e.type === 'pointerup') p.click?.();
}

async function mountView(): Promise<void> {
  const d = def.value;
  const el = host.value;
  if (!d || !el || mounted) return;
  const m: Mounted = { def: d };
  mounted = m;
  const { pluginId, viewId } = props.entry;
  try {
    if (frameEntry(d) !== undefined) {
      const f = await openFrameView(el, d, pluginId, viewId, machine.value, ctxFor(), () => props.entry.state, () => {}, onDown, {
        max: props.maxW,
        onSize: (w, h) => emit('size', w, h),
        onDrag: (x, y, from) => emit('drag', x, y, from),
        onDrop: () => emit('drop'),
        onHover: (on) => {
          frameHover.value = on;
        },
      });
      if (mounted !== m) {
        void f.stop();
        return;
      }
      m.frame = f;
      await f.ready;
      return;
    }
    shadow ??= el.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = ':host{display:block;width:100%;height:100%;overflow-x:hidden;overflow-y:auto;color:var(--vscode-editor-foreground)}';
    const root = document.createElement('div');
    root.style.cssText = `display:inline-block;vertical-align:top;width:max-content;max-width:${props.maxW}px`;
    shadow.replaceChildren(style, root);
    m.el = root;
    m.ro = new ResizeObserver(() => {
      const r = root.getBoundingClientRect();
      emit('size', Math.ceil(r.width), Math.ceil(r.height));
    });
    m.ro.observe(root);
    await d.mount(root, ctxFor());
  } catch (e) {
    if (mounted === m) notify('error', `Plugin "${pluginId}" float "${viewId}" failed to mount: ${errText(e)}`);
  }
}

function unmountView(): void {
  if (!mounted) return;
  const { def: d, frame, ro, el } = mounted;
  mounted = null;
  outs.clear();
  if (frame) {
    void frame.stop();
    return;
  }
  ro?.disconnect();
  try {
    if (el) d.unmount?.(el);
  } catch (e) {
    notify('warning', `Plugin "${props.entry.pluginId}" float "${props.entry.viewId}" failed to unmount: ${errText(e)}`);
  }
  shadow?.replaceChildren();
}

function remount(): void {
  unmountView();
  void mountView();
}

onMounted(() => {
  if (host.value) offOutside = watchOutside(host.value, () => outs.forEach((cb) => cb()));
  void mountView();
});
watch(def, remount);
watch(() => JSON.stringify(props.entry.state), remount);
watch(() => props.maxW, (w) => {
  mounted?.frame?.setFloatMax(w);
  if (mounted?.el) mounted.el.style.maxWidth = `${w}px`;
});
onBeforeUnmount(() => {
  // 끌던 중 사라지면 놓은 것으로
  if (press?.moved) emit('drop');
  pressEnd();
  clearTimeout(hideTimer);
  offOutside?.();
  unmountView();
});
</script>

<template>
  <div v-show="def" class="float-wrap" :class="{ hover: shown }" @pointerenter="hostHover = true" @pointerleave="hostHover = false">
    <!-- 옛 방식(Shadow DOM) 뷰의 누름도 포커스를 옮기지 않게 — 새 방식은 iframe 안의 부트가 막는다 -->
    <div v-show="!min" ref="host" class="float-view" :style="{ width: `${box.w}px`, height: `${box.h}px` }" @mousedown.capture.prevent @pointerdown="pressDown($event)" />
    <button
      v-if="min"
      class="float-square"
      :title="`${def?.title ?? entry.viewId} — click to restore`"
      @mousedown.prevent
      @pointerdown="pressDown($event, () => emit('min', false))"
    >
      <PluginIcon class="float-icon" :plugin-id="entry.pluginId" :icon="def?.icon ?? 'extensions'" />
    </button>
    <button
      v-else
      class="float-minimize"
      title="Minimize"
      @mousedown.prevent.stop
      @pointerdown.stop
      @pointerenter="hostHover = true"
      @click="emit('min', true)"
    >
      <i class="codicon codicon-chrome-minimize" />
    </button>
  </div>
</template>

<style scoped>
.float-wrap {
  position: relative;
  flex: none;
}
.float-view {
  overflow: hidden;
}
.float-square {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 1px solid var(--vscode-widget-border, transparent);
  border-radius: 7px;
  background: var(--vscode-editorWidget-background, #252526);
  color: var(--vscode-editorWidget-foreground, #ccc);
  box-shadow: 0 2px 8px var(--vscode-widget-shadow, rgba(0, 0, 0, 0.36));
  cursor: pointer;
}
.float-icon {
  font-size: 14px;
}
/* 줄이기 단추 — 칸의 안쪽 위 모서리 (CardCorner 가 왼쪽 칸이면 반대쪽으로) */
.float-minimize {
  position: absolute;
  top: -6px;
  left: -6px;
  z-index: 1;
  display: none;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  padding: 0;
  border: 1px solid var(--vscode-widget-border, #555);
  border-radius: 50%;
  background: var(--vscode-editorWidget-background, #333);
  color: var(--vscode-editorWidget-foreground, #ccc);
  cursor: pointer;
}
.float-minimize .codicon {
  font-size: 10px;
}
.float-wrap.hover .float-minimize {
  display: flex;
}
</style>
