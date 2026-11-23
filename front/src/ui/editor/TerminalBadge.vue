<script setup lang="ts">
import { onMounted, onUpdated, ref } from 'vue';
import { dotHex, type DotSpec } from '../../notify/shared';
import type { TerminalInstance } from '../../model/terminal';

// 터미널·카드 상태 배지 (ticket agent-hooks-status → notify-options) — 탭·카드 행·사이드바 행·세션 탭이 같은 표식을 그린다.
// dot 은 model/notifyFeed 가 정한다: 그 카드의 활성 알림 가운데 최고 우선순위의 색, 없으면 옛 에이전트 상태 점(model/agent).
// 색이 둘이면 30도 기울인 경계로 반 갈라, 셋 이상이면 부채꼴로 나눠 그린다 — 나눠 그리면 effect 는 없다. breathe 는 천천히 밝아졌다 흐려진다
// (docs/design/notify-dot-effects.html 의 B). 바닥 신호는 별도 — 벨은 종 아이콘, 활동은 작은 흰 점
const props = defineProps<{ inst?: TerminalInstance; dot: DotSpec | null }>();
// 숨쉬기는 화면의 모든 점이 같은 박자로 — 그려진 때가 달라도 시작을 문서 시간 0 에 맞춘다 (사용자 2026-11-23)
const dotEl = ref<HTMLElement | null>(null);
function syncBreathe(): void {
  for (const a of dotEl.value?.getAnimations() ?? []) a.startTime = 0;
}
onMounted(syncBreathe);
onUpdated(syncBreathe);
function style(d: DotSpec): Record<string, string> {
  const c = d.colors.map(dotHex);
  if (c.length === 1) return { background: c[0] };
  // CSS 각도는 0deg 가 위 — 수평에서 30도 기울인 경계는 120deg
  if (c.length === 2) return { background: `linear-gradient(120deg, ${c[0]} 50%, ${c[1]} 50%)` };
  const step = 360 / c.length;
  return { background: `conic-gradient(${c.map((x, i) => `${x} ${i * step}deg ${(i + 1) * step}deg`).join(', ')})` };
}
function title(): string {
  const parts: string[] = [];
  if (props.inst?.bell) parts.push('bell');
  else if (props.inst?.activity) parts.push('activity');
  if (props.dot) parts.push(props.dot.label);
  return parts.join(' · ');
}
</script>

<template>
  <span v-if="inst?.bell || inst?.activity || dot" class="term-badge" :title="title()">
    <span v-if="inst?.bell" class="codicon codicon-bell-dot bell" />
    <span v-else-if="inst?.activity" class="dot activity" />
    <span v-if="dot" ref="dotEl" class="dot" :class="{ breathe: dot.effect === 'breathe' && dot.colors.length === 1 }" :style="style(dot)" />
  </span>
</template>

<style scoped>
.term-badge {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  margin-left: 4px;
  flex-shrink: 0;
}
.dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  box-sizing: border-box;
}
.dot.activity {
  width: 5px;
  height: 5px;
  background: var(--vscode-foreground);
  opacity: 0.7;
}
.dot.breathe {
  animation: term-badge-breathe 2.4s ease-in-out infinite;
}
.bell {
  font-size: 12px;
  color: var(--vscode-charts-yellow, #cca700);
}
@keyframes term-badge-breathe {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.3; }
}
</style>
