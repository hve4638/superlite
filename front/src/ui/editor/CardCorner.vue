<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import type { PluginTab, TerminalTab } from '../../model/editors';
import { CORNER_KEY, cornerPlace, DEFAULT_PLACE, floatEntry, isFloatKey, topInset, type CornerPlace, type FloatEntry } from '../../model/pluginFloats';
import CardDrawer from './CardDrawer.vue';
import CardNotices from './CardNotices.vue';
import FloatView from './FloatView.vue';
import { useSessionScope } from './sessionScope';

// 카드 본문의 오른쪽 위 칸 (ticket plugin-card-hover-popup) — 카드 알림 센터(CardNotices) 아래에 떠 있는 창(FloatView)들을 연 순서대로
// 쌓는다. TabBody 가 터미널·플러그인 카드마다 그리고 v-show 로 보이는 카드 것만 보인다 — 같은 덱 안에서 카드를 바꿔도 창이 다시 로드되지
// 않는다. 기록은 그 card 의 상태 보관소에서 읽고 바뀌면 따라간다 (pluginFloats). 창마다 화면이 알린 크기를 카드 안에 들어가게 자른다 —
// 높이는 위에서부터 남은 만큼, 잘린 창은 안에서 스크롤한다. 칸 바깥(빈 자리)의 누름·휠은 아래 카드로 간다 (pointer-events).
// 자리 (ticket card-corner-placement, 사용자 확정 2026-11-10): 플러그인 화면이 알린 위쪽 높이(setTopInset) 아래가 위쪽 기준선이다. 사용자가
// 창을 끌면 칸 전체(알림 포함)가 옮겨 가고, 놓을 때 칸 가운데가 든 사분면의 모서리와 거기서 떨어진 거리를 보관소의 $corner 에 적는다.
// 칸은 그 모서리 쪽에 붙어(right·bottom 기준) 내용이 반대쪽으로 자라고, 카드가 작아지면 화면에서만 안으로 민다 (적은 값은 그대로).
// 끄는 동안은 정렬을 바꾸지 않는다. 줄인 창(min)도 같은 기록에
const props = defineProps<{ tab: TerminalTab | PluginTab }>();
const decks = useSessionScope().ctx.decks;

/** 보관소 키 → 기록 */
const floats = reactive(new Map<string, FloatEntry>());
const ordered = computed(() => [...floats].sort((a, b) => a[1].at - b[1].at));
/** 보관소의 칸 자리 (없으면 null — 기본 자리) */
const stored = ref<CornerPlace | null>(null);
const place = computed(() => stored.value ?? DEFAULT_PLACE);

// 보존 card 는 등록이 끝나면 id 가 탭 id 에서 보관소 id 로 바뀐다 — 그때 다시 읽는다. 보관소 거울이 첫 snapshot 을 받기 전에는 표를
// 이 창 메모리에서 읽으므로(decks.sharedFor), 받은 뒤에도 다시 읽는다 (새로고침 직후 복원된 card)
const cardId = computed(() => decks.sidOf(props.tab) ?? props.tab.id);
let off: (() => void) | null = null;
let gen = 0;
watch(() => `${cardId.value}|${decks.store.live}`, () => {
  off?.();
  floats.clear();
  stored.value = null;
  const g = ++gen;
  const shared = decks.sharedFor(props.tab);
  const put = (k: string, v: unknown): void => {
    const e = floatEntry(v);
    if (e === null) floats.delete(k);
    else floats.set(k, e);
  };
  let heard = false;
  off = shared.on((k, v) => {
    if (isFloatKey(k)) put(k, v);
    else if (k === CORNER_KEY) {
      heard = true;
      stored.value = cornerPlace(v);
    }
  });
  void shared.all().then((all) => {
    if (g !== gen) return;
    for (const [k, v] of Object.entries(all)) if (isFloatKey(k) && !floats.has(k)) put(k, v);
    if (!heard) stored.value = cornerPlace(all[CORNER_KEY]);
  }, () => {});
}, { immediate: true });

// ---- 크기: 카드 본문(부모 TabBody)과 알림 센터의 크기, 화면이 알린 크기 → 창마다 상자

const root = ref<HTMLElement | null>(null);
const notices = ref<HTMLElement | null>(null);
const body = reactive({ w: 0, h: 0 });
/** 칸 자신의 크기 — 모서리 기준 자리를 왼쪽·위 좌표로 바꾸고 카드 안으로 밀 때 */
const self = reactive({ w: 0, h: 0 });
const noticesH = ref(0);
/** 본문 오른쪽에 붙은 card 목록(CardList)의 몫 — 칸은 그 위까지 옮겨 갈 수 있다 (사용자 2026-11-27). 자리는 종전처럼 본문 기준으로 적어서
 *  목록 위면 오른쪽 거리가 음수다 — 목록이 사라지면 화면에서만 본문 안으로 민다 */
const reach = ref(0);
const sizes = reactive(new Map<string, { w: number; h: number }>());
/** 칸의 위·아래 여백, 창 사이 간격, 잘린 창의 스크롤 막대 몫, 카드 가장자리와 남길 최소 간격, 줄인 네모 (px) */
const EDGE = 12;
const GAP = 6;
const SCROLL = 16;
const MARGIN = 4;
const SQUARE = 24;
let ro: ResizeObserver | null = null;
onMounted(() => {
  ro = new ResizeObserver(() => {
    const p = root.value?.parentElement;
    // 숨겨진 카드(v-show)는 0 — 지난 값을 둔다 (0 으로 줄이면 화면의 너비 상한이 0 이 되어 다시 그린다)
    if (p && p.clientWidth > 0) {
      body.w = p.clientWidth;
      body.h = p.clientHeight;
      const row = p.parentElement;
      reach.value = row ? Math.max(0, Math.round(row.getBoundingClientRect().right - p.getBoundingClientRect().right)) : 0;
    }
    if (root.value && root.value.offsetWidth > 0) {
      self.w = root.value.offsetWidth;
      self.h = root.value.offsetHeight;
    }
    if (notices.value) noticesH.value = notices.value.offsetHeight;
  });
  const p = root.value?.parentElement;
  if (p) ro.observe(p);
  if (root.value) ro.observe(root.value);
  if (notices.value) ro.observe(notices.value);
});
onBeforeUnmount(() => {
  dropShield();
  ro?.disconnect();
  off?.();
  gen++;
});

// ---- 자리: 위쪽 기준선(화면이 알린 높이 — 터미널 카드는 0), 기억한 모서리 기준 자리 → 칸의 style

const inset = computed(() => (props.tab.kind === 'plugin' ? topInset(props.tab.id) : 0));
const minSet = computed(() => new Set(place.value.min));
/** 끄는 중의 칸 왼쪽 위 (카드 본문 기준) — null 이면 기억한 자리 */
const live = ref<{ x: number; y: number } | null>(null);
let drag: { ox: number; oy: number } | null = null;

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(v, hi));
/** 칸이 다닐 수 있는 너비 — 본문 + card 목록 */
const roamW = computed(() => body.w + reach.value);
const clampX = (x: number): number => clamp(x, MARGIN, roamW.value - self.w - MARGIN);
const clampY = (y: number): number => clamp(y, inset.value + MARGIN, body.h - self.h - MARGIN);

const right = computed(() => place.value.corner[1] === 'r');
const bottom = computed(() => place.value.corner[0] === 'b');
const style = computed(() => {
  // 끄는 동안은 폭을 잡은 때 폭으로 둔다 — 왼쪽 기준이라 본문 오른쪽 끝을 넘어 card 목록 위로 가면 남은 폭이 줄어 칩이 접히고, 줄어든
  // 폭이 다시 자리 계산을 흔든다
  if (live.value) return { left: `${live.value.x}px`, top: `${live.value.y}px`, width: `${self.w}px` };
  const p = place.value;
  // 아직 재지 못했으면 기준 모서리에서 그대로
  if (body.w === 0 || self.w === 0) {
    return { [right.value ? 'right' : 'left']: `${p.dx}px`, ...(bottom.value ? { bottom: `${p.dy}px` } : { top: `${inset.value + p.dy}px` }) };
  }
  const x = clampX(right.value ? body.w - p.dx - self.w : p.dx);
  const y = clampY(bottom.value ? body.h - p.dy - self.h : inset.value + p.dy);
  // 붙은 모서리 쪽으로 기준을 잡아 내용이 자라면 반대쪽으로 자란다
  return {
    ...(right.value ? { right: `${body.w - x - self.w}px` } : { left: `${x}px` }),
    ...(bottom.value ? { bottom: `${body.h - y - self.h}px` } : { top: `${y}px` }),
  };
});

function save(p: CornerPlace): void {
  stored.value = p;
  void decks.sharedFor(props.tab).set(CORNER_KEY, p).catch(() => {});
}

// 끄는 동안 창 전체를 덮는 막 — 끌기가 시작된 뒤의 움직임과 끝(drop)은 막이 창 좌표로 받는다. iframe 화면의 부트는 끌기 시작만 알리고
// 포인터를 잡지 않는다 — 옮겨 가는 iframe 기준 좌표로 자리를 정하면 되먹임되어 실제 마우스에서 창이 떨리다 튄다 (ticket floats-drag-jitter)
let shield: HTMLElement | null = null;
function raiseShield(): void {
  if (shield) return;
  const el = document.createElement('div');
  el.style.cssText = 'position:fixed;inset:0;z-index:2147483647;cursor:grabbing;touch-action:none';
  el.addEventListener('pointermove', (e) => onDrag(e.clientX, e.clientY));
  el.addEventListener('pointerup', () => onDrop());
  el.addEventListener('pointercancel', () => onDrop());
  document.body.append(el);
  shield = el;
}
function dropShield(): void {
  shield?.remove();
  shield = null;
}

function onDrag(x: number, y: number, from?: { x: number; y: number }): void {
  const el = root.value;
  const parent = el?.parentElement;
  if (!el || !parent) return;
  if (from) {
    const r = el.getBoundingClientRect();
    const pr = parent.getBoundingClientRect();
    self.w = r.width;
    self.h = r.height;
    drag = { ox: r.left - pr.left - from.x, oy: r.top - pr.top - from.y };
    raiseShield();
  }
  if (drag === null) return;
  live.value = { x: clampX(x + drag.ox), y: clampY(y + drag.oy) };
}

/** 놓았다 — 칸 가운데가 든 사분면의 모서리 기준으로 적는다 (막과 부트가 둘 다 알리면 두 번째는 무동작) */
function onDrop(): void {
  dropShield();
  const l = live.value;
  live.value = null;
  drag = null;
  if (l === null) return;
  const top0 = inset.value;
  const r = l.x + self.w / 2 > body.w / 2;
  const b = l.y + self.h / 2 > top0 + (body.h - top0) / 2;
  save({
    corner: `${b ? 'b' : 't'}${r ? 'r' : 'l'}`,
    dx: Math.round(r ? body.w - l.x - self.w : l.x),
    dy: Math.round(b ? body.h - l.y - self.h : l.y - top0),
    min: place.value.min,
  });
}

function setMin(k: string, on: boolean): void {
  const min = place.value.min.filter((x) => x !== k);
  if (on) min.push(k);
  save({ ...place.value, min });
}

const maxW = computed(() => Math.max(0, body.w - 2 * EDGE - 4 - SCROLL));
const boxes = computed(() => {
  // 줄인 창은 네모 크기만 차지한다
  const list = ordered.value.map(([k]) => ({ k, s: minSet.value.has(k) ? { w: SQUARE, h: SQUARE } : (sizes.get(k) ?? { w: 0, h: 0 }) }));
  const avail = body.h - inset.value - 2 * EDGE - (noticesH.value > 0 ? noticesH.value + GAP : 0);
  const out = new Map<string, { w: number; h: number }>();
  for (const { k, s } of list) {
    const others = list.reduce((a, x) => (x.k === k ? a : a + x.s.h + GAP), 0);
    const maxH = Math.max(0, avail - others);
    const clipped = s.h > maxH;
    out.set(k, { w: Math.min(s.w + (clipped ? SCROLL : 0), body.w - 2 * EDGE), h: Math.min(s.h, maxH) });
  }
  return out;
});

function onSize(k: string, w: number, h: number): void {
  sizes.set(k, { w, h });
}
// 닫힌 창의 크기는 지운다
watch(() => [...floats.keys()], (keys) => {
  for (const k of [...sizes.keys()]) if (!keys.includes(k)) sizes.delete(k);
});
</script>

<template>
  <div ref="root" class="card-corner" :class="{ 'at-left': !right, dragging: live !== null }" :style="style">
    <div ref="notices" class="corner-notices">
      <!-- 서랍 (ticket card-link-drawer) — 알림 위. 높이는 알림과 같이 재어 떠 있는 창의 자리에서 뺀다. 접힌 버튼·접기 버튼을 끌면 칸 전체가 옮겨 간다 -->
      <CardDrawer :tab="tab" :up="bottom" @drag="onDrag" @drop="onDrop" />
      <CardNotices v-if="tab.kind === 'terminal'" :term="tab.term" />
      <CardNotices v-else :card="tab.id" />
    </div>
    <FloatView
      v-for="[k, e] in ordered"
      :key="k"
      :entry="e"
      :card="tab"
      :max-w="maxW"
      :box="boxes.get(k) ?? { w: 0, h: 0 }"
      :min="minSet.has(k)"
      @size="(w: number, h: number) => onSize(k, w, h)"
      @drag="onDrag"
      @drop="onDrop"
      @min="(on: boolean) => setMin(k, on)"
    />
  </div>
</template>

<style scoped>
/* 칸 자체는 누름을 받지 않는다 — 알림·창만 */
/* 자리(top·right 등)는 style 이 정한다 */
/* z-index: 터미널·편집기의 스크롤 막대(xterm·monaco .visible 11)보다 위, 그룹 끌어 놓기 막(drop-layer 20)보다 아래 */
.card-corner {
  position: absolute;
  z-index: 12;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
  pointer-events: none;
}
.card-corner > * {
  pointer-events: auto;
}
.corner-notices {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
  pointer-events: none;
}
.corner-notices > * {
  pointer-events: auto;
}
.card-corner.at-left .corner-notices,
.card-corner.at-left :deep(.card-drawer) {
  align-items: flex-start;
}
/* 왼쪽 기준이면 왼쪽 정렬, 줄이기 단추는 칸의 안쪽(오른쪽)으로 */
.card-corner.at-left {
  align-items: flex-start;
}
.card-corner.at-left :deep(.float-minimize) {
  left: auto;
  right: -6px;
}
.card-corner.dragging {
  cursor: grabbing;
}
.card-corner.dragging :deep(.float-minimize) {
  display: none;
}
</style>
