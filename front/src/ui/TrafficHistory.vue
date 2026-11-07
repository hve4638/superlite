<script setup lang="ts">
import { computed, ref } from 'vue';
import { dayKey, trafficHistory, trafficRun } from '../model/trafficLog';

// 연결 팝오버 History 탭 — 이 기기의 네트워크 세션 전부를 합친 송수신 기록 (ticket statusbar-traffic-history).
// 맨 위는 이번 세션(superlite 를 연 뒤 마지막 창을 닫기 전까지) 합계, 그 아래 최근 30일 막대와 이번 달 (시안 A·B·C 중 B, 사용자 2026-11-08).
// 최대 초당 값과 지우기는 쓸모가 없어 뺐다 (같은 날)
const props = defineProps<{ now: number }>();

const NOTE = 'All network sessions on this device (this browser or app). This session counts from when Superlite was opened until its last window closes. Days are kept for a year.';
function fmt(n: number, digits = 1): string {
  if (n < 1024) return `${Math.round(n)} B`;
  const [v, unit] = n < 1024 ** 2 ? [n / 1024, 'KB'] : n < 1024 ** 3 ? [n / 1024 ** 2, 'MB'] : [n / 1024 ** 3, 'GB'];
  return `${v.toFixed(digits)} ${unit}`;
}
const short = (day: string): string => `${Number(day.slice(5, 7))}/${Number(day.slice(8))}`;


// 1초 틱(now)마다 다시 읽는다 — 팝오버가 열려 있을 때만 그려진다
const days = computed(() => {
  void props.now;
  return trafficHistory();
});
const today = computed(() => dayKey(props.now));
const month = computed(() => today.value.slice(0, 7));
const monthSum = computed(() => {
  const s = { sent: 0, received: 0 };
  for (const d of days.value) {
    if (!d.day.startsWith(month.value)) continue;
    s.sent += d.sent;
    s.received += d.received;
  }
  return s;
});
const run = computed(() => {
  void props.now;
  return trafficRun();
});
const runSince = computed(() => {
  const d = new Date(run.value.start);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return dayKey(run.value.start) === today.value ? hm : `${short(dayKey(run.value.start))} ${hm}`;
});

// 최근 30일 막대 (날마다 받은 양·보낸 양 나란히)
const BARS = 30;
const W = 314;
const H = 64;
const bars = computed(() => {
  const byDay = new Map(days.value.map((d) => [d.day, d]));
  return Array.from({ length: BARS }, (_, i) => {
    const day = dayKey(props.now - (BARS - 1 - i) * 86400_000);
    return byDay.get(day) ?? { day, sent: 0, received: 0 };
  });
});
const barTop = computed(() => {
  const peak = Math.max(...bars.value.map((b) => Math.max(b.sent, b.received)));
  let t = 1024 * 1024;
  while (t < peak * 1.08) t *= 2;
  return t;
});
const slot = W / BARS;
const barH = (v: number): number => (v === 0 ? 0 : Math.max(1, (v / barTop.value) * (H - 2)));
const hover = ref<number | null>(null);
function onMove(e: MouseEvent): void {
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
  hover.value = Math.max(0, Math.min(BARS - 1, Math.floor(((e.clientX - rect.left) / rect.width) * BARS)));
}

</script>

<template>
  <div class="hist">
    <div class="hist-head" :title="NOTE">All sessions on this device</div>
    <div class="hist-row"><span>This session (since {{ runSince }})</span><span>↓ {{ fmt(run.received) }} &nbsp;↑ {{ fmt(run.sent) }}</span></div>
    <div class="hist-sub gap"><span>Last 30 days</span><span>0–{{ fmt(barTop, 0) }}/day</span></div>
    <div class="bars" @mousemove="onMove" @mouseleave="hover = null">
      <svg :viewBox="`0 0 ${W} ${H}`">
        <line class="base" x1="0" :y1="H - 0.5" :x2="W" :y2="H - 0.5" />
        <template v-for="(b, i) in bars" :key="b.day">
          <rect v-if="hover === i" class="hl" :x="i * slot" y="0" :width="slot" :height="H" />
          <rect class="down" :x="i * slot + 1.5" :y="H - 1 - barH(b.received)" :width="slot / 2 - 2" :height="barH(b.received)" />
          <rect class="up" :x="i * slot + slot / 2 + 0.5" :y="H - 1 - barH(b.sent)" :width="slot / 2 - 2" :height="barH(b.sent)" />
        </template>
      </svg>
      <div v-if="hover !== null" class="tip" :class="{ flip: hover >= BARS / 2 }" :style="{ left: `${(hover + 0.5) * slot}px` }">
        <div class="tip-time">{{ bars[hover].day === today ? 'Today' : short(bars[hover].day) }}</div>
        <div><span class="down-c">↓</span> {{ fmt(bars[hover].received) }}</div>
        <div><span class="up-c">↑</span> {{ fmt(bars[hover].sent) }}</div>
      </div>
    </div>
    <div class="hist-row"><span>This month</span><span>↓ {{ fmt(monthSum.received) }} &nbsp;↑ {{ fmt(monthSum.sent) }}</span></div>
  </div>
</template>

<style scoped>
.hist {
  --down: #1baf7a;
  --up: #e8642f;
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: 4px;
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
}
.hist-head,
.hist-sub,
.hist-row {
  display: flex;
  justify-content: space-between;
  gap: 12px;
}
.hist-head {
  margin-bottom: 4px;
  color: var(--vscode-descriptionForeground);
}
.hist-sub,
.hist-row > span:first-child {
  color: var(--vscode-descriptionForeground);
}
.hist-sub.gap {
  margin-top: 6px;
}
.bars {
  position: relative;
  height: 64px;
  margin: 2px 0 6px;
}
.bars svg {
  display: block;
  width: 100%;
  height: 100%;
}
.base {
  stroke: rgba(204, 204, 204, 0.14);
}
.hl {
  fill: rgba(255, 255, 255, 0.06);
}
rect.down {
  fill: var(--down);
}
rect.up {
  fill: var(--up);
}
.down-c {
  color: var(--down);
}
.up-c {
  color: var(--up);
}
.tip {
  position: absolute;
  top: 0;
  margin-left: 8px;
  padding: 4px 6px;
  background: var(--vscode-editorHoverWidget-background, var(--vscode-editorWidget-background));
  border: 1px solid var(--vscode-editorWidget-border);
  white-space: nowrap;
  pointer-events: none;
}
.tip.flip {
  margin-left: -8px;
  transform: translateX(-100%);
}
.tip-time {
  color: var(--vscode-descriptionForeground);
}
</style>
