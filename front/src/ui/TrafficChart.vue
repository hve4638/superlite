<script setup lang="ts">
import { computed, ref } from 'vue';
import type { TrafficStats } from '../backend/types';

// 연결 팝오버의 최근 60초 송수신 그래프 (ticket statusbar-overhaul). 초별 값을 직선으로 잇는다 — 봉우리가 뾰족하게 보인다 (사용자 결정 2026-11-05).
// 현재 초는 아직 차는 중이라 값이 작게 보이므로 직전 초까지만 그린다. 축은 하나 — 작은 쪽이 낮게 깔려도 두 값의 크기 차이를 그대로 보여 준다
const SECONDS = 60;
const W = 314;
const H = 96;
const BASE = H - 1;
const props = defineProps<{ stats: TrafficStats; now: number }>();

const NOTE = 'WebSocket data of this session in this window, including reconnects. Encryption and network overhead are not counted.';
function fmt(n: number, digits = 1): string {
  if (n < 1024) return `${Math.round(n)} B`;
  const [v, unit] = n < 1024 ** 2 ? [n / 1024, 'KB'] : n < 1024 ** 3 ? [n / 1024 ** 2, 'MB'] : [n / 1024 ** 3, 'GB'];
  return `${v.toFixed(digits)} ${unit}`;
}

const points = computed(() => {
  const last = Math.floor(props.now / 1000) - 1;
  const bySec = new Map(props.stats.history.map((b) => [b.sec, b]));
  return Array.from({ length: SECONDS }, (_, i) => {
    const b = bySec.get(last - SECONDS + 1 + i);
    return { ago: SECONDS - 1 - i, sent: b?.sent ?? 0, received: b?.received ?? 0 };
  });
});
// 축 위 끝은 2배 단위로만 움직인다 — 실제 최댓값을 그대로 쓰면 선이 천장에 붙고 축이 매초 흔들린다. 유휴 때 몇 바이트가 그래프를 채우지 않게 1KB/s 이상
const top = computed(() => {
  const peak = Math.max(...points.value.map((p) => Math.max(p.sent, p.received)));
  let t = 1024;
  while (t < peak * 1.08) t *= 2;
  return t;
});
const xOf = (i: number): number => (i * W) / (SECONDS - 1);
const yOf = (v: number): number => BASE - (v / top.value) * (BASE - 2);

/** 값이 있는 구간마다 선과 면 — 앞뒤 0 인 점까지 이어 바닥에서 올라갔다 내려오고, 0 이 이어지는 구간은 색 선을 그리지 않아 바닥을 덮지 않는다.
 *  오른쪽 끝은 내려 긋지 않는다: 그 뒤는 아직 모르는 값이다 */
function shape(key: 'sent' | 'received'): { line: string; area: string } {
  let line = '';
  let area = '';
  let i = 0;
  while (i < SECONDS) {
    if (points.value[i][key] === 0) {
      i++;
      continue;
    }
    const start = Math.max(i - 1, 0);
    while (i < SECONDS && points.value[i][key] > 0) i++;
    const end = Math.min(i, SECONDS - 1);
    let path = '';
    for (let j = start; j <= end; j++) path += `L${xOf(j)} ${yOf(points.value[j][key])}`;
    line += `M${path.slice(1)}`;
    area += `M${xOf(start)} ${BASE}${path}L${xOf(end)} ${BASE}Z`;
  }
  return { line, area };
}
const down = computed(() => shape('received'));
const up = computed(() => shape('sent'));
const latest = computed(() => points.value[SECONDS - 1]);

const hover = ref<number | null>(null);
const hovered = computed(() => (hover.value === null ? null : points.value[hover.value]));
function onMove(e: MouseEvent): void {
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
  hover.value = Math.max(0, Math.min(SECONDS - 1, Math.round(((e.clientX - rect.left) / rect.width) * (SECONDS - 1))));
}
</script>

<template>
  <div class="traffic">
    <div class="traffic-head">
      <span>Last 60 seconds</span>
      <span>0–{{ fmt(top, 0) }}/s</span>
    </div>
    <div class="traffic-plot" @mousemove="onMove" @mouseleave="hover = null">
      <svg :viewBox="`0 0 ${W} ${H}`" role="img" :aria-label="`Download ${fmt(latest.received)}/s, upload ${fmt(latest.sent)}/s`">
        <defs>
          <linearGradient id="traffic-fill-down" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" :y2="H">
            <stop class="down-top" offset="0" />
            <stop class="down-bottom" offset="1" />
          </linearGradient>
          <linearGradient id="traffic-fill-up" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" :y2="H">
            <stop class="up-top" offset="0" />
            <stop class="up-bottom" offset="1" />
          </linearGradient>
        </defs>
        <line class="grid" x1="0" :y1="Math.round(H / 2) + 0.5" :x2="W" :y2="Math.round(H / 2) + 0.5" />
        <line class="base" x1="0" :y1="BASE + 0.5" :x2="W" :y2="BASE + 0.5" />
        <path fill="url(#traffic-fill-down)" :d="down.area" />
        <path fill="url(#traffic-fill-up)" :d="up.area" />
        <path class="series down" :d="down.line" />
        <path class="series up" :d="up.line" />
        <line v-if="hover !== null" class="cross" :x1="xOf(hover)" y1="0" :x2="xOf(hover)" :y2="H" />
      </svg>
      <div v-if="hovered && hover !== null" class="traffic-tip" :class="{ flip: hover >= SECONDS / 2 }" :style="{ left: `${xOf(hover)}px` }">
        <div class="tip-time">{{ hovered.ago === 0 ? 'Latest' : `${hovered.ago + 1}s ago` }}</div>
        <div><span class="codicon codicon-arrow-down down-icon" />{{ fmt(hovered.received) }}/s</div>
        <div><span class="codicon codicon-arrow-up up-icon" />{{ fmt(hovered.sent) }}/s</div>
      </div>
    </div>
    <div class="traffic-legend">
      <span><span class="codicon codicon-arrow-down down-icon" />Download <b>{{ fmt(latest.received) }}/s</b></span>
      <span><span class="codicon codicon-arrow-up up-icon" />Upload <b>{{ fmt(latest.sent) }}/s</b></span>
    </div>
    <div class="traffic-total" :title="NOTE">
      <span>Total</span>
      <span>↓ {{ fmt(stats.received) }} &nbsp;↑ {{ fmt(stats.sent) }}</span>
    </div>
  </div>
</template>

<style scoped>
.traffic {
  --down: #1baf7a;
  --up: #e8642f;
  display: flex;
  flex-direction: column;
  margin-top: 4px;
  font-size: 11px;
  line-height: 16px;
}
.traffic-head,
.traffic-total {
  display: flex;
  justify-content: space-between;
  color: var(--vscode-descriptionForeground);
}
.traffic-head {
  margin-bottom: 4px;
}
.traffic-legend {
  display: flex;
  gap: 14px;
  margin-top: 6px;
  color: var(--vscode-descriptionForeground);
}
.traffic-legend b {
  font-weight: normal;
  color: var(--vscode-editorWidget-foreground, var(--vscode-foreground));
}
.traffic-legend,
.traffic-total,
.traffic-tip,
.traffic-head {
  font-variant-numeric: tabular-nums;
}
.traffic-total {
  margin-top: 6px;
}
.traffic .codicon {
  font-size: 12px;
  margin-right: 3px;
  vertical-align: -2px;
}
.down-icon {
  color: var(--down);
}
.up-icon {
  color: var(--up);
}
.traffic-plot {
  position: relative;
  height: 96px;
}
.traffic-plot svg {
  display: block;
  width: 100%;
  height: 100%;
}
.grid {
  stroke: rgba(204, 204, 204, 0.07);
}
.base {
  stroke: rgba(204, 204, 204, 0.14);
}
.cross {
  stroke: rgba(255, 255, 255, 0.28);
}
.down-top {
  stop-color: var(--down);
  stop-opacity: 0.42;
}
.down-bottom {
  stop-color: var(--down);
  stop-opacity: 0.24;
}
.up-top {
  stop-color: var(--up);
  stop-opacity: 0.42;
}
.up-bottom {
  stop-color: var(--up);
  stop-opacity: 0.24;
}
.series {
  fill: none;
  stroke-width: 1.5;
  stroke-linecap: butt;
  stroke-linejoin: miter;
}
.series.down {
  stroke: var(--down);
}
.series.up {
  stroke: var(--up);
}
.traffic-tip {
  position: absolute;
  top: 2px;
  margin-left: 10px;
  padding: 4px 6px;
  background: var(--vscode-editorHoverWidget-background, var(--vscode-editorWidget-background));
  border: 1px solid var(--vscode-editorWidget-border);
  white-space: nowrap;
  pointer-events: none;
}
.traffic-tip.flip {
  margin-left: -4px;
  transform: translateX(-100%);
}
.tip-time {
  color: var(--vscode-descriptionForeground);
}
</style>
