<script setup lang="ts">
import { computed, ref } from 'vue';
import type { LayoutBranch, LayoutNode } from '../../model/editors';
import { resizeSplit } from '../../model/editors';
import EditorGroupView from './EditorGroupView.vue';
import Sash from '../widgets/Sash.vue';
import { useSessionScope } from './sessionScope';
import { stableOrder } from '../stableOrder';

// 배치 트리를 평평하게 그린다 (ticket card-move-iframe-reload). WHY: 트리 모양대로 중첩해 그리면 분할·접힘으로 그룹의
// 부모가 바뀌어 옮기지 않은 그룹까지 새로 마운트된다 (iframe 재로드, monaco·CardList 재생성). 그룹은 모두 이 요소의
// 직계 자식으로 두고 위치만 트리에서 계산하므로, 트리가 바뀌어도 그대로 있다
const editors = useSessionScope().ctx.editors.editors;

// VS Code 에디터 그룹 최소 크기 (MINIMUM_EDITOR_WIDTH/HEIGHT)
const MIN_W = 220;
const MIN_H = 70;

/** 루트에 대한 비율(0~1)로 쓴 네 변 — 이웃한 칸은 같은 값을 공유해 틈이 생기지 않는다 */
interface Box { l: number; t: number; r: number; b: number }
/** 분기 안의 경계 하나 — box 는 그 분기의 칸, at 은 경계의 위치 */
interface Cut { key: string; branch: LayoutBranch; boundary: number; box: Box; at: number }

// 경계 키 — 포함한 리프 id 들. 크기만 바뀌면 유지되어 드래그 중인 Sash 가 다시 만들어지지 않는다
function keyOf(node: LayoutNode): string {
  return typeof node === 'number' ? `g${node}` : `b(${node.children.map(keyOf).join(',')})`;
}

const placed = computed(() => {
  const boxes = new Map<number, Box>();
  const cuts: Cut[] = [];
  const walk = (node: LayoutNode, box: Box): void => {
    if (typeof node === 'number') {
      boxes.set(node, box);
      return;
    }
    const sizes = node.children.map((_, i) => node.sizes?.[i] ?? 1);
    const sum = sizes.reduce((x, y) => x + y, 0);
    const row = node.dir === 'row';
    const [from, to] = row ? [box.l, box.r] : [box.t, box.b];
    let acc = 0;
    node.children.forEach((c, i) => {
      const start = from + (to - from) * (acc / sum);
      acc += sizes[i];
      const end = from + (to - from) * (acc / sum);
      if (i > 0) cuts.push({ key: `${keyOf(node)}:${i}`, branch: node, boundary: i, box, at: start });
      walk(c, row ? { ...box, l: start, r: end } : { ...box, t: start, b: end });
    });
  };
  walk(editors.layout, { l: 0, t: 0, r: 1, b: 1 });
  return { boxes, cuts };
});

const shown = stableOrder(() => editors.groups.filter((g) => placed.value.boxes.has(g.id)), (g) => g.id);

const pct = (v: number): string => `${v * 100}%`;

function slotStyle(id: number) {
  const b = placed.value.boxes.get(id)!;
  return { left: pct(b.l), top: pct(b.t), right: pct(1 - b.r), bottom: pct(1 - b.b) };
}

function slotClass(id: number) {
  const b = placed.value.boxes.get(id)!;
  return { 'edge-left': b.l > 0, 'edge-top': b.t > 0 };
}

// 1px 왼쪽·위 — 경계선을 그룹이 자기 안쪽에 그리므로 Sash 가 그 선을 가운데쯤 덮는다
function sashStyle(c: Cut) {
  return c.branch.dir === 'row'
    ? { left: `calc(${pct(c.at)} - 1px)`, top: pct(c.box.t), bottom: pct(1 - c.box.b) }
    : { top: `calc(${pct(c.at)} - 1px)`, left: pct(c.box.l), right: pct(1 - c.box.r) };
}

const rootEl = ref<HTMLElement | null>(null);

// 경계 드래그 — 시작 스냅샷 기준 누적 델타 (Sash 계약)
let startSizes: number[] = [];
let totalPx = 1;

function onSashStart(c: Cut) {
  startSizes = c.branch.children.map((_, i) => c.branch.sizes?.[i] ?? 1);
  const el = rootEl.value;
  totalPx = Math.max(1, c.branch.dir === 'row'
    ? (el?.clientWidth ?? 1) * (c.box.r - c.box.l)
    : (el?.clientHeight ?? 1) * (c.box.b - c.box.t));
}

function onSashResize(c: Cut, delta: number) {
  resizeSplit(c.branch, c.boundary, startSizes, delta, totalPx, c.branch.dir === 'row' ? MIN_W : MIN_H);
}
</script>

<template>
  <div ref="rootEl" class="layout">
    <div v-for="g in shown" :key="g.id" class="slot" :class="slotClass(g.id)" :style="slotStyle(g.id)">
      <EditorGroupView :group="g" class="slot-group" />
    </div>
    <Sash
      v-for="c in placed.cuts"
      :key="c.key"
      :direction="c.branch.dir === 'row' ? 'vertical' : 'horizontal'"
      :style="sashStyle(c)"
      @dragstart="onSashStart(c)"
      @resize="(d: number) => onSashResize(c, d)"
    />
  </div>
</template>

<style scoped>
.layout {
  position: relative;
  min-width: 0;
  min-height: 0;
}
.slot {
  position: absolute;
  display: flex;
  min-width: 0;
  min-height: 0;
}
.slot-group {
  flex: 1;
  min-width: 0;
  min-height: 0;
}
.slot.edge-left {
  border-left: 1px solid var(--vscode-editorGroup-border);
}
.slot.edge-top {
  border-top: 1px solid var(--vscode-editorGroup-border);
}
</style>
