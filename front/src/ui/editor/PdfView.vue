<script lang="ts">
const loadRenderer = () => import('./PdfJsView.vue');
// 첫 PDF 열기의 고정 비용(뷰어 코드·worker 다운로드와 파싱, 실측 ~600ms)을 부팅 유휴 시간으로 옮긴다 — monaco 프리웜과 같은
// 방식. PdfJsView 모듈이 평가되며 공유 worker 를 띄운다. 비용은 PDF 를 열지 않는 세션도 ~2MB 를 한 번 받는 것.
// 모듈 블록이라 부팅 때 한 번 돈다 (script setup 의 최상위는 인스턴스마다)
if ('requestIdleCallback' in window) requestIdleCallback(() => void loadRenderer());
else setTimeout(() => void loadRenderer(), 0);
</script>

<script setup lang="ts">
import { defineAsyncComponent, onBeforeUnmount, ref, watch } from 'vue';
import { previewReloadTick, viewerAutoReload } from '../../model/editors';

// PDF 뷰어 (ticket viewer-pdf) — doc.image(base64)를 받아 렌더러에 넘긴다. 자동 갱신(viewerAutoReload.pdf, 기본 off)이
// off 면 저장·외부 변경을 따라가지 않고 마지막 렌더를 유지하고, 탭바 Reload(previewReloadTick)가 즉시 다시 그린다.
// on 이면 변경 뒤 1s 디바운스 (HTML 300ms 보다 길게 — 재렌더가 비싸다, milestone viewers 규칙).
// 렌더러는 pdf.js (사용자 결정 2026-10-19 — 브라우저 내장 뷰어는 갱신 때 보던 위치를 잃고, 웹에서는 PDF 를 가로채는
// 확장이 끼어들고, URL 탭 같은 sandbox iframe 안에서는 막힌다). 본 번들과 분리된 동적 import (~2MB) — 위 프리웜이 미리 받는다
/** active — 탭 목록이 숨겨 둔 채 살려 두므로(TabBody v-show) 지금 보이는가. 렌더러가 숨은 동안의 렌더를 미룬다 */
const props = defineProps<{ path: string; data: string; active: boolean }>();

const Renderer = defineAsyncComponent(loadRenderer);

const shown = ref(props.data);
let timer: ReturnType<typeof setTimeout> | null = null;
function clearTimer() {
  if (timer !== null) clearTimeout(timer);
  timer = null;
}
watch(() => props.data, (d) => {
  if (!viewerAutoReload.pdf) return;
  clearTimer();
  timer = setTimeout(() => {
    timer = null;
    shown.value = d;
  }, 1000);
});
// 수동 Reload·자동 갱신 켜기 — 지금 문서로 바로 맞춘다
watch(
  () => [previewReloadTick.get(props.path) ?? 0, viewerAutoReload.pdf] as const,
  ([, auto], [, wasAuto]) => {
    if (wasAuto && !auto) return; // 끄는 순간은 그대로
    clearTimer();
    shown.value = props.data;
  },
);
onBeforeUnmount(clearTimer);
</script>

<template>
  <component :is="Renderer" :path="path" :data="shown" :active="active" />
</template>
