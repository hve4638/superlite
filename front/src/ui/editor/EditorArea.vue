<script setup lang="ts">
import { computed } from 'vue';
import type { SessionCtx } from '../../model/session';
import { isRemoteEmpty, sessions } from '../../model/sessions';
import EditorLayoutNode from './EditorLayoutNode.vue';
import { provideSessionScope } from './sessionScope';
import StartPage from '../StartPage.vue';
import TerminalPanel from './TerminalPanel.vue';

// 세션 하나의 에디터 영역 (ticket session-tab-editor-persist) — Workbench 가 세션마다 하나씩 두고 v-show 로 바꿔
// 보인다. 하위 컴포넌트는 활성 세션 shim 이 아니라 여기서 provide 한 자기 세션 ctx 를 읽는다
const props = defineProps<{ sessionId: string; ctx: SessionCtx }>();
provideSessionScope(props.sessionId, props.ctx);
const editors = props.ctx.editors.editors;
const panel = props.ctx.terminals.panel;
/** 이 세션이 빈 세션(루트 없음)인가 — activeSessionEmpty 의 세션 지정판 */
const sessionEmpty = computed(() => {
  const root = sessions.list.find((t) => t.id === props.sessionId)?.root;
  return root === null || isRemoteEmpty(root ?? '');
});
</script>

<template>
  <div class="editor-area">
    <!-- 빈 세션(루트 없음)은 에디터 대신 시작 페이지 — 열 파일 자체가 없다. 단, 문서 없는 탭(설정 탭·클라이언트 설정
         파일 탭 — 백엔드 연결이 필요 없다)이 열려 있으면 편집기 영역을 그리고, 다 닫히면 시작 페이지로 돌아온다 (ticket user-settings) -->
    <!-- 하단 패널을 최대화하면 편집기는 숨길 뿐 (monaco·iframe 이 산다) -->
    <div v-show="!(panel.open && panel.maximized)" class="editor-main">
      <StartPage v-if="sessionEmpty && !editors.groups.some((g) => g.tabs.length > 0)" />
      <EditorLayoutNode v-else :node="editors.layout" class="root" />
    </div>
    <!-- 하단 패널의 임시 터미널 (ticket scratch-terminal-keys) — 세션마다 따로 -->
    <TerminalPanel />
  </div>
</template>

<style scoped>
.editor-area {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  background: var(--vscode-editor-background);
}
.editor-main {
  flex: 1;
  display: flex;
  min-width: 0;
  min-height: 0;
}
.root {
  flex: 1;
  min-width: 0;
  min-height: 0;
}
</style>
