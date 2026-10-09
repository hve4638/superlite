<script setup lang="ts">
// Open Externally 연결 대화상자 (ticket external-shared-link) — Opened Externally 칸에서 충돌·끊긴 연결 항목을
// 누르면 연다 (사용자 결정 2026-10-07: 눌러서 여는 대화상자). 기준점·원본·사본의 수정 시각·크기·해시를 나란히 보이고
// 고르게 한다. 충돌: 원격에 반영 / 무시 / 연결 끊기. 끊긴 연결: 복구 / 무시 / 사본 삭제 / 취소.
// Workbench 가 model/linked 의 linkDialog 로 하나만 띄운다 (항목이 그 두 상태를 벗어나면 닫힌다). Escape·배경 = 닫기
import { computed, onBeforeUnmount, onMounted } from 'vue';
import { linkDialog, type Snap } from '../../model/linked';

const it = computed(() => linkDialog.item!);
const owner = computed(() => linkDialog.owner!);
const broken = computed(() => it.value.state === 'broken');
const missing = computed(() => it.value.remote === 'missing');

const message = computed(() => {
  const n = it.value.name;
  if (broken.value) return `'${n}'의 이전 연결이 끊겼습니다.`;
  return missing.value ? `'${n}'의 원본이 사라졌습니다.` : `'${n}'의 원본이 다른 곳에서 바뀌었습니다.`;
});
const detail = computed(() => {
  if (broken.value) return '사본에 원본으로 올리지 않은 변경이 있습니다. 무시하면 사본은 7일 뒤 지워집니다.';
  if (missing.value) return '';
  // 둘 다 다른 곳에서 바꾼 내용을 잃는 길이다 — 무시도 다음 저장이 덮는다
  return '원격에 반영하면 다른 곳에서 바꾼 내용을 사본으로 덮어씁니다. 무시해도 사본을 다시 저장하면 덮어씁니다.';
});

interface Row {
  label: string;
  snap: Snap | null;
  note: string;
}
const rows = computed<Row[]>(() => {
  const i = it.value;
  const remote = i.remote === 'missing' || i.remote === null ? null : i.remote;
  return [
    { label: '마지막 동기화', snap: i.base, note: '' },
    { label: '원본', snap: remote, note: i.remote === 'missing' ? '원본 없음' : i.remote === null ? '확인 중' : '' },
    { label: '사본', snap: i.local, note: i.local ? '' : '읽지 못함' },
  ];
});

function size(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
function time(ms: number): string {
  return ms > 0 ? new Date(ms).toLocaleString() : '-';
}
/** 해시 앞 8자리 — 마지막 동기화와 같으면 '변경 없음' (어느 쪽이 바뀌었는지 바로 보이게) */
function hash(r: Row): string {
  if (!r.snap) return '';
  const same = r.snap !== it.value.base && r.snap.hash === it.value.base.hash;
  return `${r.snap.hash.slice(0, 8)}${same ? ' (변경 없음)' : ''}`;
}

const close = (): void => owner.value.closeDialog();

function onKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return;
  e.preventDefault();
  e.stopPropagation();
  close();
}
onMounted(() => window.addEventListener('keydown', onKeydown, true));
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown, true));
</script>

<template>
  <div class="dialog-backdrop" @mousedown.self="close()">
    <div class="dialog" role="dialog" aria-modal="true">
      <div class="dialog-body">
        <span class="codicon codicon-warning" />
        <div class="dialog-text">
          <div class="dialog-message">{{ message }}</div>
          <div v-if="detail" class="dialog-detail">{{ detail }}</div>
          <table class="cmp">
            <thead>
              <tr><th /><th>수정 시각</th><th>크기</th><th>해시</th></tr>
            </thead>
            <tbody>
              <tr v-for="r in rows" :key="r.label">
                <th>{{ r.label }}</th>
                <template v-if="r.snap">
                  <td>{{ time(r.snap.mtime) }}</td>
                  <td>{{ size(r.snap.size) }}</td>
                  <td class="mono">{{ hash(r) }}</td>
                </template>
                <td v-else colspan="3" class="note">{{ r.note }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
      <div class="dialog-actions">
        <template v-if="broken">
          <button class="dialog-button primary" @click="owner.resolveBroken(it, 'recover')">복구</button>
          <button class="dialog-button" @click="owner.resolveBroken(it, 'ignore')">무시</button>
          <button class="dialog-button" @click="owner.resolveBroken(it, 'delete')">사본 삭제</button>
          <button class="dialog-button" @click="owner.resolveBroken(it, 'cancel')">취소</button>
        </template>
        <template v-else>
          <button class="dialog-button primary" @click="owner.resolveConflict(it, 'push')">원격에 반영</button>
          <button v-if="!missing" class="dialog-button" @click="owner.resolveConflict(it, 'ignore')">무시</button>
          <button class="dialog-button" @click="owner.resolveConflict(it, 'disconnect')">연결 끊기</button>
          <button class="dialog-button" @click="close()">닫기</button>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 바탕은 ConfirmDialog 와 같다 */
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
  min-width: 460px;
  max-width: 640px;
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
.dialog-message {
  font-weight: 600;
  line-height: 18px;
  user-select: text;
}
.dialog-detail {
  margin-top: 6px;
  line-height: 18px;
  opacity: 0.9;
  user-select: text;
}
.cmp {
  margin-top: 12px;
  border-collapse: collapse;
  font-size: 12px;
  user-select: text;
}
.cmp th,
.cmp td {
  padding: 3px 12px 3px 0;
  text-align: left;
  white-space: nowrap;
}
.cmp thead th {
  font-weight: 400;
  opacity: 0.7;
}
.cmp tbody th {
  font-weight: 600;
}
.mono {
  font-family: var(--vscode-editor-font-family, monospace);
}
.note {
  opacity: 0.7;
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
