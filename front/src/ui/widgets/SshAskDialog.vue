<script setup lang="ts">
// 원격 접속 중 ssh 질문 (ticket ssh-password-prompt) — 호스트, ssh 문구 그대로(호스트 키 확인은 여러 줄), 입력란 하나.
// 비밀번호·2FA 는 가리고 호스트 키 확인(yes/no)만 보인다. Enter = OK, Escape = Cancel. 바깥 클릭으로는 닫지 않는다 — 입력 중
// 실수로 접속이 취소되지 않게. 바탕은 ConfirmDialog 와 같다
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { answerSshAsk, sshAsk } from '../../model/sshAsk';

const props = defineProps<{ ask: (typeof sshAsk.queue)[number] }>();
const value = ref('');
const input = ref<HTMLInputElement | null>(null);

function ok(): void {
  answerSshAsk(value.value);
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return;
  e.preventDefault();
  e.stopPropagation();
  answerSshAsk(null);
}

// 줄 선 다음 질문으로 바뀌면 입력을 비운다
watch(
  () => props.ask,
  () => {
    value.value = '';
    void nextTick(() => input.value?.focus());
  },
);

onMounted(() => {
  window.addEventListener('keydown', onKeydown, true);
  input.value?.focus();
});
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown, true));
</script>

<template>
  <div class="dialog-backdrop">
    <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="ssh-ask-title">
      <div class="dialog-body">
        <span class="codicon codicon-remote" />
        <div class="dialog-text">
          <div id="ssh-ask-title" class="dialog-message">SSH: {{ ask.host }}</div>
          <div v-if="ask.retry" class="retry">Permission denied, please try again.</div>
          <div class="prompt">{{ ask.prompt }}</div>
          <input
            ref="input"
            v-model="value"
            class="field"
            :type="ask.secret ? 'password' : 'text'"
            autocomplete="off"
            spellcheck="false"
            @keydown.enter.prevent="ok"
          />
        </div>
      </div>
      <div class="dialog-actions">
        <button class="dialog-button primary" @click="ok">OK</button>
        <button class="dialog-button" @click="answerSshAsk(null)">Cancel</button>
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
.dialog-body > .codicon {
  font-size: 26px;
  flex: none;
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
.retry {
  margin-top: 8px;
  color: var(--vscode-errorForeground);
}
.prompt {
  margin-top: 8px;
  line-height: 18px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  user-select: text;
}
.field {
  display: block;
  box-sizing: border-box;
  width: 100%;
  height: 26px;
  margin-top: 10px;
  padding: 0 6px;
  background: var(--vscode-input-background);
  color: var(--vscode-input-foreground);
  border: 1px solid var(--vscode-input-border, var(--vscode-editorWidget-border));
  font-family: inherit;
  font-size: 13px;
  outline: none;
}
.field:focus {
  border-color: var(--vscode-focusBorder);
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
