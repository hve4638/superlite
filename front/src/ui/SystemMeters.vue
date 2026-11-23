<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { SystemStats } from '../backend/types';
import { sessionLocation, activeSessionCtx, sessions } from '../model/sessions';
import { settings } from '../model/settings';
import { connection } from '../model/watch';
import { dismissOnOutside } from './dismissOnOutside';

// 상태 표시줄의 세션 머신 자원 막대 (ticket statusbar-overhaul). 숫자는 계속 바뀌어 시선을 뺏으므로 표시줄에는 막대만 두고, 값은 툴팁과 클릭 팝오버에 둔다.
const POLL_MS = 2000;
const HISTORY = 30; // 60초
// [노랑, 빨강]. CPU 는 잠깐 치솟는 일이 흔해 최근 10초 평균으로 본다. DISK 는 천천히 차고 크게 늘기 어려워 조금 늦게 알린다
const CPU_AVG_SAMPLES = 5;
const LEVELS = { cpu: [80, 95], mem: [80, 90], disk: [85, 95] } as const;

// 항목마다 모양이 다르다 (사용자 선택). CPU 는 자주 출렁여 최근 값들을, MEM 은 점 2열 5행을, DISK 는 고리를 쓴다
const CPU_BARS = 8;
// 점은 위 왼쪽부터 그려지므로 아래 왼쪽부터 켜지도록 켜지는 순번을 매긴다. 마지막으로 켜지는 점은 값에 따라 흐리다
const MEM_DOTS = [8, 9, 6, 7, 4, 5, 2, 3, 0, 1];
function dotOpacity(percent: number, order: number): number {
  return Math.max(0, Math.min(1, (percent / 100) * MEM_DOTS.length - order));
}

const stats = ref<SystemStats | null>(null);
const cpuHistory = ref<number[]>([]);
// 세션마다 머신이 다를 수 있어 기록을 연결(backend)별로 둔다. 다른 세션에 다녀와도 막대가 이어지고, 닫힌 세션의 기록은 연결과 함께 사라진다.
// 자리를 비운 세션은 배경에서 묻지 않는다 — 돌아오면 남은 기록 뒤에 이어 쌓는다 (ticket statusbar-cpu-history-session-reset)
const cpuHistories = new WeakMap<object, number[]>();
let inFlight = false;

async function poll(): Promise<void> {
  const backend = activeSessionCtx()?.backend;
  const { cpu, mem, disk } = settings.statusBar;
  // 다 끄면 묻지 않는다. CPU 만 꺼도 다시 켰을 때 바로 평균을 내도록 나머지가 켜져 있는 동안은 계속 쌓는다.
  // Minimal 세션(와이어 v54)은 원격 명령을 주기적으로 돌려야 해 데몬이 지원하지 않는다 — 묻지 않는다
  if (!(cpu || mem || disk) || !backend?.systemStats || sessionLocation().kind === 'none' || !connection.ok || connection.stage !== null || connection.mode === 'minimal') {
    stats.value = null;
    return;
  }
  if (inFlight || document.hidden) return;
  inFlight = true;
  try {
    const s = await backend.systemStats();
    if (activeSessionCtx()?.backend !== backend) return;
    stats.value = s;
    if (s.cpu !== null) {
      cpuHistory.value = [...(cpuHistories.get(backend) ?? []).slice(-(HISTORY - 1)), s.cpu];
      cpuHistories.set(backend, cpuHistory.value);
    }
  } catch {
    stats.value = null; // 메서드가 없는 옛 데몬이거나 연결이 끊겼다 — 항목만 숨긴다
  } finally {
    inFlight = false;
  }
}
let timer: ReturnType<typeof setInterval> | null = null;
onMounted(() => {
  void poll();
  timer = setInterval(() => void poll(), POLL_MS);
});
onBeforeUnmount(() => {
  if (timer !== null) clearInterval(timer);
});
watch(
  () => sessions.activeId,
  () => {
    stats.value = null;
    const backend = activeSessionCtx()?.backend;
    cpuHistory.value = backend ? (cpuHistories.get(backend) ?? []) : [];
    void poll();
  },
);

function levelOf(value: number, [warn, crit]: readonly [number, number]): '' | 'warn' | 'crit' {
  return value >= crit ? 'crit' : value >= warn ? 'warn' : '';
}
function gb(bytes: number): string {
  const v = bytes / 1024 ** 3;
  return v >= 100 ? `${Math.round(v)} GB` : `${v.toFixed(1)} GB`;
}
const cpuAverage = computed(() => {
  const recent = cpuHistory.value.slice(-CPU_AVG_SAMPLES);
  return recent.length < CPU_AVG_SAMPLES ? null : recent.reduce((a, b) => a + b, 0) / recent.length;
});
const meters = computed(() => {
  const s = stats.value;
  if (!s) return [];
  const out: { key: string; label: string; percent: number; level: string; detail: string; title: string }[] = [];
  const show = settings.statusBar;
  if (show.cpu && s.cpu !== null) {
    const percent = Math.round(s.cpu);
    const level = cpuAverage.value === null ? '' : levelOf(cpuAverage.value, LEVELS.cpu);
    const avg = cpuAverage.value === null ? '' : ` · 10s avg ${Math.round(cpuAverage.value)}%`;
    out.push({ key: 'cpu', label: 'CPU', percent, level, detail: `${percent}%${avg}`, title: `CPU ${percent}%${avg}` });
  }
  if (show.mem && s.memUsed !== null && s.memTotal) {
    const percent = Math.round((s.memUsed / s.memTotal) * 100);
    const detail = `${gb(s.memUsed)} / ${gb(s.memTotal)} (${percent}%)`;
    out.push({ key: 'mem', label: 'MEM', percent, level: levelOf(percent, LEVELS.mem), detail, title: `Memory ${detail}` });
  }
  if (show.disk && s.diskUsed !== null && s.diskFree !== null && s.diskTotal) {
    // df 와 같은 계산 — 예약 블록은 남은 용량에 넣지 않는다
    const percent = Math.round((s.diskUsed / (s.diskUsed + s.diskFree)) * 100);
    const detail = `${gb(s.diskFree)} free of ${gb(s.diskTotal)} (${percent}%)`;
    out.push({ key: 'disk', label: 'DISK', percent, level: levelOf(percent, LEVELS.disk), detail, title: `Disk ${s.diskMount} ${detail}` });
  }
  return out;
});

const recentCpu = computed(() => cpuHistory.value.slice(-CPU_BARS));
// 오른쪽 끝이 현재 값이다. 오래된 값일수록 흐리다
function barOpacity(index: number): number {
  return 1 - (0.65 * (recentCpu.value.length - 1 - index)) / (CPU_BARS - 1);
}

const open = ref(false);
const root = ref<HTMLElement | null>(null);
const left = ref(0);
dismissOnOutside(open, root);
function toggle(): void {
  if (!open.value && root.value) left.value = Math.round(root.value.getBoundingClientRect().left);
  open.value = !open.value;
}
watch(meters, (m) => {
  if (m.length === 0) open.value = false;
});

const W = 314;
const H = 48;
const cpuPath = computed(() => {
  const h = cpuHistory.value;
  const x = (i: number): number => W - ((h.length - 1 - i) * W) / (HISTORY - 1);
  const y = (v: number): number => H - 1 - (v / 100) * (H - 3);
  const line = h.map((v, i) => `${i === 0 ? 'M' : 'L'}${x(i)} ${y(v)}`).join('');
  return { line, area: h.length < 2 ? '' : `${line}L${W} ${H - 1}L${x(0)} ${H - 1}Z` };
});
const cpuLevel = computed(() => meters.value.find((m) => m.key === 'cpu')?.level ?? '');
</script>

<template>
  <div v-if="meters.length > 0" ref="root" class="system-meters" @click="toggle">
    <div v-for="m in meters" :key="m.key" class="meter-item" :class="m.level" :title="open ? undefined : m.title">
      <span class="meter-label">{{ m.label }}</span>
      <span v-if="m.key === 'cpu'" class="meter-bars"><i v-for="(v, i) in recentCpu" :key="i" :style="{ height: `${v}%`, opacity: barOpacity(i) }" /></span>
      <span v-else-if="m.key === 'mem'" class="meter-dots"><i v-for="order in MEM_DOTS" :key="order" :style="{ '--lit': dotOpacity(m.percent, order) }" /></span>
      <span v-else class="meter-ring" :style="{ '--percent': `${m.percent}%` }" />
    </div>
    <div v-if="open" class="system-popover" data-overlay :style="{ left: `${left}px` }" @click.stop>
      <template v-for="m in meters" :key="m.key">
        <div class="system-row" :class="m.level">
          <span>{{ m.key === 'disk' ? `${m.label} ${stats?.diskMount}` : m.label }}</span>
          <span class="system-value">{{ m.detail }}</span>
        </div>
        <svg v-if="m.key === 'cpu' && cpuHistory.length > 1" class="cpu-chart" :class="cpuLevel" :viewBox="`0 0 ${W} ${H}`" role="img" :aria-label="`CPU ${m.detail}, last 60 seconds`">
          <line class="chart-base" x1="0" :y1="H - 0.5" :x2="W" :y2="H - 0.5" />
          <path class="chart-area" :d="cpuPath.area" />
          <path class="chart-line" :d="cpuPath.line" />
        </svg>
      </template>
    </div>
  </div>
</template>

<style scoped>
.system-meters {
  display: flex;
  align-items: center;
  height: 100%;
  cursor: pointer;
  --warn: var(--vscode-editorWarning-foreground, #cca700);
  --crit: var(--vscode-errorForeground, #f85149);
  --meter: #c8c8c8;
  --meter-off: rgba(204, 204, 204, 0.18);
}
.meter-item {
  display: flex;
  align-items: center;
  gap: 4px;
  height: 100%;
  padding: 0 5px;
  white-space: nowrap;
}
.meter-item:hover {
  background: var(--vscode-statusBarItem-hoverBackground);
}
.meter-label {
  color: var(--vscode-descriptionForeground);
}
.meter-bars {
  display: flex;
  align-items: flex-end;
  justify-content: flex-end;
  gap: 1px;
  width: 15px;
  height: 14px;
  box-sizing: border-box;
  border-bottom: 1px solid rgba(204, 204, 204, 0.25);
}
.meter-bars i {
  flex: none;
  width: 1px;
  background: var(--meter);
}
.meter-dots {
  display: grid;
  grid-template-columns: 2px 2px;
  grid-auto-rows: 2px;
  gap: 1px;
}
.meter-dots i {
  border-radius: 50%;
  background: color-mix(in srgb, var(--meter) calc(var(--lit) * 100%), var(--meter-off));
}
.meter-ring {
  width: 13px;
  height: 13px;
  border-radius: 50%;
  background: conic-gradient(var(--meter) var(--percent), var(--meter-off) 0);
  mask: radial-gradient(circle, transparent 3.4px, #000 3.9px);
}
.meter-item.warn {
  --meter: var(--warn);
}
.meter-item.crit {
  --meter: var(--crit);
}
.meter-item.warn .meter-label {
  color: var(--warn);
}
.meter-item.crit .meter-label {
  color: var(--crit);
}
.system-popover {
  position: fixed;
  bottom: 26px;
  width: 340px;
  padding: 10px 12px;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 6px;
  white-space: normal;
  background: var(--vscode-editorWidget-background);
  color: var(--vscode-editorWidget-foreground, var(--vscode-foreground));
  border: 1px solid var(--vscode-editorWidget-border);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.36);
  cursor: default;
  user-select: text;
  z-index: 100;
}
.system-row {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  font-variant-numeric: tabular-nums;
}
.system-row > span:first-child {
  color: var(--vscode-descriptionForeground);
}
.system-row.warn .system-value {
  color: var(--warn);
}
.system-row.crit .system-value {
  color: var(--crit);
}
.cpu-chart {
  display: block;
  width: 100%;
  height: 48px;
  --series: #b8b8b8;
}
.cpu-chart.warn {
  --series: var(--warn);
}
.cpu-chart.crit {
  --series: var(--crit);
}
.chart-base {
  stroke: rgba(204, 204, 204, 0.14);
}
.chart-area {
  fill: var(--series);
  fill-opacity: 0.22;
}
.chart-line {
  fill: none;
  stroke: var(--series);
  stroke-width: 1.5;
  stroke-linejoin: miter;
}
</style>
