<script setup lang="ts">
// Install 직전 env 경고 (ticket plugin-verb-env, 사용자 확정 2026-10-22) — 경고 문구와 그 아래 플러그인이 읽을 env 이름 목록(최대 높이를
// 넘으면 스크롤). 민감해 보이는 이름은 설명 문장 없이 목록에서 빨갛게 칠한다 (2026-10-23). Continue 를 눌러야 설치가 진행된다.
// Escape·바깥 클릭은 Cancel. 바탕은 ConfirmDialog 와 같다
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { answerPluginEnv, envAsk, envLevelOf } from '../../model/pluginEnv';

const ask = envAsk.pending!;
const continueBtn = ref<HTMLButtonElement | null>(null);

function onKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return;
  e.preventDefault();
  e.stopPropagation();
  answerPluginEnv(false);
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown, true);
  continueBtn.value?.focus();
});
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown, true));
</script>

<template>
  <div class="dialog-backdrop" @mousedown.self="answerPluginEnv(false)">
    <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="plugin-env-message">
      <div class="dialog-body">
        <span class="codicon codicon-warning" :class="{ strong: ask.level === 'strong' }" />
        <div class="dialog-text">
          <div id="plugin-env-message" class="dialog-message">"{{ ask.id }}" can read these environment variables.</div>
          <div class="env-list">
            <div v-for="(n, i) in ask.names" :key="i" :class="{ strong: envLevelOf(n) === 'strong' }">{{ n }}</div>
          </div>
        </div>
      </div>
      <div class="dialog-actions">
        <button ref="continueBtn" class="dialog-button primary" @click="answerPluginEnv(true)">Continue</button>
        <button class="dialog-button" @click="answerPluginEnv(false)">Cancel</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.dialog-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2600;
  background: rgba(0, 0, 0, 0.3);
  display: flex;
  justify-content: center;
}
.dialog {
  margin-top: 15vh;
  height: fit-content;
  min-width: 420px;
  max-width: 560px;
  background: var(--vscode-editorWidget-background);
  color: var(--vscode-editorWidget-foreground);
  border: 1px solid var(--vscode-editorWidget-border);
  box-shadow: 0 0 8px 2px var(--vscode-widget-shadow);
  font-size: 13px;
}
.dialog-body {
  display: flex;
  gap: 10px;
  padding: 20px 20px 10px;
}
.dialog-body > .codicon-warning {
  font-size: 26px;
  color: var(--vscode-notificationsWarningIcon-foreground);
  flex: none;
}
.dialog-body > .codicon-warning.strong {
  color: var(--vscode-notificationsErrorIcon-foreground);
}
.dialog-text {
  flex: 1;
  min-width: 0;
}
.dialog-message {
  font-weight: 600;
  line-height: 18px;
  user-select: text;
}
.env-list {
  display: block;
  box-sizing: border-box;
  width: 100%;
  max-height: 160px;
  margin-top: 10px;
  padding: 4px 6px;
  overflow-y: auto;
  user-select: text;
  background: var(--vscode-input-background);
  color: var(--vscode-input-foreground);
  border: 1px solid var(--vscode-input-border, var(--vscode-editorWidget-border));
  font-family: var(--vscode-editor-font-family, monospace);
  font-size: 12px;
  line-height: 18px;
}
.env-list > .strong {
  color: var(--vscode-errorForeground);
}
.dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 10px 20px 20px;
}
.dialog-button {
  height: 26px;
  padding: 0 14px;
  border: none;
  border-radius: 2px;
  background: var(--vscode-button-secondaryBackground);
  color: var(--vscode-button-secondaryForeground);
  font-size: 13px;
  font-family: inherit;
  cursor: pointer;
}
.dialog-button.primary {
  background: var(--vscode-button-background);
  color: var(--vscode-button-foreground);
}
.dialog-button.primary:hover {
  background: var(--vscode-button-hoverBackground);
}
.dialog-button:focus-visible {
  outline: 1px solid var(--vscode-focusBorder);
  outline-offset: 2px;
}
</style>
