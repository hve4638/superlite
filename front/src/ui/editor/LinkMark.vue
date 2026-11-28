<script setup lang="ts">
import { computed } from 'vue';
import type { Tab } from '../../model/editors';
import { isShown, parentOf } from '../../model/cardDrawer';
import { useSessionScope } from './sessionScope';

// 연결 표시 (ticket card-link-drawer, 사용자 2026-11-27) — 연결된 card 의 아이콘 오른쪽 아래에 살짝 겹치는 가로 사슬 (사용자 스케치 2026-11-27). 탭 바·카드 목록이 아이콘을
// 감싼 자리(position: relative)에 둔다. 부모가 지금 화면에 보이면 색이 바뀐다 (live), 부모가 닫혔으면 흐리게. 마우스를 올리면 부모 이름
const props = defineProps<{ card: Tab }>();
const ctx = useSessionScope().ctx;

const parent = computed(() => (props.card.kind === 'deck' || props.card.kind === 'settings' || props.card.kind === 'downloads' ? null : parentOf(ctx, props.card)));
// 부모가 다른 창에 있어도 열린 것이다 (ticket card-link-cross-window)
const opened = computed(() => parent.value !== null && (parent.value.card !== null || parent.value.other !== null));
const live = computed(() => props.card.kind !== 'deck' && props.card.linkedFrom !== undefined && opened.value && isShown(ctx, props.card.linkedFrom));
const title = computed(() => (parent.value === null ? '' : opened.value ? `연결됨: ${parent.value.name} 에서` : `연결됨: ${parent.value.name} (닫힘)`));
</script>

<template>
  <span v-if="parent !== null" class="link-mark codicon codicon-link" :class="{ live, closed: !opened }" :title="title" />
</template>

<style scoped>
/* 아이콘 오른쪽 아래에 살짝 겹친다 — 아이콘(16px)이 자리 왼쪽에 붙어 있어 왼쪽 기준으로 둔다(아이콘마다 오른쪽 여백이 다르다). 바탕색
   1px 테두리(--link-halo, 둔 자리가 정한다)로 겹친 아이콘과 갈라 놓는다 (사용자 2026-11-27 "지저분하지 않게 테두리") */
.link-mark {
  position: absolute;
  left: 7px;
  bottom: -2px;
  font-size: 11px !important;
  line-height: 1;
  pointer-events: auto;
  color: var(--sl-link-idle, var(--vscode-descriptionForeground, #9d9d9d));
  text-shadow:
    1px 0px 0 var(--link-halo, var(--vscode-editor-background, #1e1e1e)),
    -1px 0px 0 var(--link-halo, var(--vscode-editor-background, #1e1e1e)),
    0px 1px 0 var(--link-halo, var(--vscode-editor-background, #1e1e1e)),
    0px -1px 0 var(--link-halo, var(--vscode-editor-background, #1e1e1e)),
    1px 1px 0 var(--link-halo, var(--vscode-editor-background, #1e1e1e)),
    -1px -1px 0 var(--link-halo, var(--vscode-editor-background, #1e1e1e)),
    1px -1px 0 var(--link-halo, var(--vscode-editor-background, #1e1e1e)),
    -1px 1px 0 var(--link-halo, var(--vscode-editor-background, #1e1e1e));
  transition: color 0.15s;
}
.link-mark.live {
  color: var(--sl-link-live, var(--vscode-focusBorder, #0078d4));
}
.link-mark.closed {
  opacity: 0.5;
}
</style>
