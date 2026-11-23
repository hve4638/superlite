<script setup lang="ts">
// 알림 (ticket topmost-notify-window-usage → notify-options, 사용자 결정 2026-11-19: 액티비티 바 아래쪽 열쇠 아이콘 위 종 아이콘) — 받은 알림을
// 보관한다. 줄을 누르면 그 카드로 간다. 비활성 알림은 흐리게, Hide 에 걸린 알림은 아래의 "Hidden" 을 펼쳐야 보인다. 보관은 이 창의 메모리에만 있다.
// 아래 막대의 종·스피커는 알림 상자·소리를 켜고 끄고, 톱니바퀴는 설정 탭의 Notifications 분류를 연다 — 설정은 모두 그쪽에 있다
// (ticket notify-box-options-design, 사용자 결정 2026-11-23)
import { computed, onBeforeUnmount, ref } from 'vue';
import { noticeHidden, notifyFeed, removeNotice, setNotifySetting, type Notice } from '../../model/notifyFeed';
import { settings } from '../../model/settings';
import { openSettings } from '../../model/editors';
import { dotHex } from '../../notify/shared';

const hiddenOpen = ref(false);
const shown = computed(() => notifyFeed.items.filter((n) => !noticeHidden(n)));
const hidden = computed(() => notifyFeed.items.filter(noticeHidden));

// 시각은 지난 시간으로 — 1분 안은 "지금", 하루 안은 n분 전·n시간 전, 그 뒤는 날짜와 시각 (사용자 지시 2026-11-21). 말은 브라우저 언어를 따른다
const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
const now = ref(Date.now());
const tick = setInterval(() => { now.value = Date.now(); }, 30_000);
onBeforeUnmount(() => clearInterval(tick));
function time(at: number): string {
  const min = Math.floor((now.value - at) / 60_000);
  if (min < 1) return rtf.format(0, 'second');
  if (min < 60) return rtf.format(-min, 'minute');
  if (min < 24 * 60) return rtf.format(-Math.floor(min / 60), 'hour');
  return new Date(at).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function open(n: Notice): void {
  n.go?.();
}
</script>

<template>
  <div class="notifications">
    <div class="list">
      <div v-if="shown.length === 0" class="empty">No notifications.</div>
      <div
        v-for="n in shown"
        :key="n.seq"
        class="row"
        :class="{ clickable: n.go, inactive: !n.active }"
        :title="`${n.message}\n${n.title}`"
        @click="open(n)"
      >
        <span class="dot" :style="{ background: dotHex(n.opts.color) }" />
        <span class="message">{{ n.message }}</span>
        <span class="title">{{ n.title }}</span>
        <span class="time">{{ time(n.at) }}</span>
        <span class="action codicon codicon-close" title="Remove" @click.stop="removeNotice(n.seq)" />
      </div>
      <template v-if="hidden.length > 0">
        <div class="hidden-head" @click="hiddenOpen = !hiddenOpen">
          <span class="codicon" :class="hiddenOpen ? 'codicon-chevron-down' : 'codicon-chevron-right'" />
          Hidden ({{ hidden.length }})
        </div>
        <template v-if="hiddenOpen">
          <div
            v-for="n in hidden"
            :key="n.seq"
            class="row"
            :class="{ clickable: n.go, inactive: !n.active }"
            :title="`${n.message}\n${n.title}`"
            @click="open(n)"
          >
            <span class="dot" :style="{ background: dotHex(n.opts.color) }" />
            <span class="message">{{ n.message }}</span>
            <span class="title">{{ n.title }}</span>
            <span class="time">{{ time(n.at) }}</span>
            <span class="action codicon codicon-close" title="Remove" @click.stop="removeNotice(n.seq)" />
          </div>
        </template>
      </template>
    </div>

    <div class="bar">
      <span
        class="icon codicon"
        :class="settings.notifyWindow.enabled ? 'codicon-bell' : 'codicon-bell-slash off'"
        :title="settings.notifyWindow.enabled ? 'Notification box: on' : 'Notification box: off'"
        @click="setNotifySetting('enabled', !settings.notifyWindow.enabled)"
      />
      <span class="sep" />
      <span
        class="icon codicon"
        :class="settings.notifyWindow.soundEnabled ? 'codicon-unmute' : 'codicon-mute off'"
        :title="settings.notifyWindow.soundEnabled ? 'Sound: on' : 'Sound: off'"
        @click="setNotifySetting('soundEnabled', !settings.notifyWindow.soundEnabled)"
      />
      <span class="grow" />
      <span class="icon codicon codicon-settings-gear" title="Notification Settings" @click="openSettings('notifications')" />
    </div>
  </div>
</template>

<style scoped>
.notifications {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  font-size: 13px;
}
.list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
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
.row.clickable {
  cursor: pointer;
}
/* 비활성 알림 — 흐리게 (지우기는 제목 줄의 Clear Inactive Notifications) */
.row.inactive > :not(.action) {
  opacity: .5;
}
.hidden-head {
  display: flex;
  align-items: center;
  gap: 2px;
  height: 22px;
  padding-left: 4px;
  cursor: pointer;
  color: var(--vscode-descriptionForeground);
  font-size: 12px;
}
.row:hover {
  background: var(--vscode-list-hoverBackground);
}
.dot {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
}
.message {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.title {
  flex: 0 0 auto;
  max-width: 40%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--vscode-descriptionForeground);
  font-size: 12px;
}
.time {
  flex: none;
  margin-left: auto;
  color: var(--vscode-descriptionForeground);
  font-size: 12px;
}
.row:hover .time {
  display: none;
}
.action {
  display: none;
  flex: none;
  margin-left: auto;
  cursor: pointer;
}
.row:hover .action {
  display: block;
}
.bar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 2px;
  height: 30px;
  padding: 0 8px 0 14px;
  border-top: 1px solid var(--vscode-sideBarSectionHeader-border, var(--vscode-panel-border, transparent));
}
.bar .icon {
  width: 24px;
  height: 24px;
  display: grid;
  place-items: center;
  border-radius: 4px;
  cursor: pointer;
}
.bar .icon:hover {
  background: var(--vscode-toolbar-hoverBackground);
}
.bar .icon.off {
  color: var(--vscode-disabledForeground, var(--vscode-descriptionForeground));
}
.bar .sep {
  width: 3px;
  height: 3px;
  margin: 0 3px;
  border-radius: 50%;
  background: var(--vscode-descriptionForeground);
}
.bar .grow {
  flex: 1;
}
</style>
