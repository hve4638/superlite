<script setup lang="ts">
// URL 탭의 자식 웹뷰 자리 (ticket browser-tab-full) — UrlView 가 실험 설정이 켜진 데스크톱 앱에서 iframe 대신 둔다. 이 요소는 자리만
// 잡고 페이지는 그 위에 떠 있는 네이티브 웹뷰가 그린다(nativePreview). 오버레이가 겹친 동안은 찍어 둔 화면을 보인다.
// 마운트 = 웹뷰 생성, 언마운트 = 닫기 — 설정을 바꾸면 UrlView 가 이 컴포넌트를 갈아 끼워 곧바로 엔진이 바뀐다
import { ref } from 'vue';
import { useNativePreview, type PreviewAction, type PreviewEvent } from './nativePreview';

const props = defineProps<{ url: string }>();
const emit = defineEmits<{ event: [e: PreviewEvent]; error: [msg: string] }>();
const host = ref<HTMLDivElement | null>(null);
const { snapshot, nav, go } = useNativePreview({
  host,
  url: () => props.url,
  onEvent: (e) => emit('event', e),
  onError: (m) => emit('error', `Native browser failed: ${m}`),
});
defineExpose({ nav: (a: PreviewAction) => nav(a), go });
</script>

<template>
  <div ref="host" class="native-frame">
    <img v-if="snapshot !== ''" class="shot" :src="snapshot" alt="">
  </div>
</template>

<style scoped>
.native-frame {
  flex: 1;
  min-height: 0;
  position: relative;
  background: var(--vscode-editor-background);
}
.shot {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: fill;
  pointer-events: none;
}
</style>
