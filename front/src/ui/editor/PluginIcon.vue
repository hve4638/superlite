<script setup lang="ts">
// 플러그인 card·탭 아이콘 한 칸 (ticket plugin-svg-icon) — codicon 이름이면 글꼴, `.svg` 경로면 그 플러그인 폴더의 SVG 를 img(자체 색) 또는
// mask(currentColor 가 든 SVG — 글자색)로 (model/pluginIcon). SVG 칸도 codicon 클래스를 달아 기본 16px 이고, 크기는 font-size 의 1em 이라
// 자리마다 부모가 codicon 에 주던 font-size 를 그대로 따른다
import { computed } from 'vue';
import { activeMachine, machineOf } from '../../model/plugin';
import { pluginIconLook } from '../../model/pluginIcon';
import { maybeSessionScope } from './sessionScope';

const props = defineProps<{ pluginId: string; icon?: string }>();
const scope = maybeSessionScope();
const look = computed(() => pluginIconLook(props.pluginId, scope ? machineOf(scope.ctx) : activeMachine(), props.icon));
</script>

<template>
  <span v-if="look === null" class="codicon plugin-icon" />
  <span v-else-if="look.kind === 'codicon'" class="codicon" :class="`codicon-${look.name}`" />
  <img v-else-if="look.kind === 'img'" class="codicon plugin-icon" :src="look.url" alt="" draggable="false" />
  <span v-else class="codicon plugin-icon mask" :style="{ '--plugin-icon': `url(${JSON.stringify(look.url)})` }" />
</template>

<style scoped>
.plugin-icon {
  display: inline-block;
  width: 1em;
  height: 1em;
  flex-shrink: 0;
  vertical-align: middle;
  object-fit: contain;
}
.mask {
  background-color: currentColor;
  -webkit-mask: var(--plugin-icon) center / contain no-repeat;
  mask: var(--plugin-icon) center / contain no-repeat;
}
</style>
