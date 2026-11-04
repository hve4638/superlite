<script setup lang="ts">
// 저장한 ssh 비밀번호 (ticket ssh-password-store, 사용자 결정 2026-11-02: 액티비티바 설정 아이콘 바로 위 열쇠 아이콘) — 원격 머신·사용자
// 이름·저장 날짜, 항목별 지우기. 비밀번호 자체는 프론트로 오지 않는다. 지우면 다음 접속에 다시 묻는 것뿐이라 확인 창은 없다
import { onMounted } from 'vue';
import { forgetSshPassword, refreshSshPasswords, sshPasswords } from '../../model/sshPasswords';

onMounted(() => void refreshSshPasswords());

function date(savedAt: number): string {
  return new Date(savedAt * 1000).toLocaleDateString();
}
</script>

<template>
  <div class="ssh-passwords">
    <div v-if="sshPasswords.items.length === 0" class="empty">No saved SSH passwords.</div>
    <div
      v-for="item in sshPasswords.items"
      :key="`${item.host}|${item.prompt}`"
      class="row"
      :title="`${item.prompt.trim()}\nSaved ${date(item.savedAt)}`"
    >
      <span class="codicon codicon-key" />
      <span class="host">{{ item.host }}</span>
      <span class="detail">{{ item.user ?? item.prompt.trim() }}</span>
      <span class="date">{{ date(item.savedAt) }}</span>
      <span class="action codicon codicon-trash" title="Delete Saved Password" @click="forgetSshPassword(item)" />
    </div>
  </div>
</template>

<style scoped>
.ssh-passwords {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  font-size: 13px;
}
.empty {
  padding: 8px 20px;
  color: var(--vscode-descriptionForeground);
}
.row {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 22px;
  padding: 0 8px 0 20px;
}
.row:hover {
  background: var(--vscode-list-hoverBackground);
}
.host {
  flex: none;
  max-width: 50%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.detail {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--vscode-descriptionForeground);
  font-size: 12px;
}
.date {
  flex: none;
  color: var(--vscode-descriptionForeground);
  font-size: 12px;
}
.row:hover .date {
  display: none;
}
.action {
  display: none;
  flex: none;
  cursor: pointer;
}
.row:hover .action {
  display: block;
}
</style>
