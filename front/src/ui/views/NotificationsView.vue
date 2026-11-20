<script setup lang="ts">
// 알림 (ticket topmost-notify-window-usage, 사용자 결정 2026-11-19: 액티비티 바 아래쪽 열쇠 아이콘 위 종 아이콘) — 받은 알림을 보관하고,
// 항상 위 알림 상자의 켜기·거르기·사라짐·모양을 둔다. 줄을 누르면 그 카드로 간다. 보관은 이 창의 메모리에만 있다
import { onBeforeUnmount, ref } from 'vue';
import { notifyFeed, removeNotice, setNotifySetting, type Notice } from '../../model/notifyFeed';
import { settings, type Settings } from '../../model/settings';
import { inApp } from '../../model/window';
import { COLOR_HEX } from '../../notify/shared';

type NW = Settings['notifyWindow'];
const DISMISS: [number, string][] = [[0, 'When the card is viewed'], [30, 'After 30 s'], [60, 'After 1 min'], [300, 'After 5 min'], [900, 'After 15 min']];
const RESHOW: [NW['reshow'], string][] = [['off', 'Never'], ['input', 'Input wait only'], ['all', 'Every notification']];
const WIDTHS = [240, 280, 320, 360];
const DENSITY: [NW['density'], string][] = [['compact', 'Compact'], ['normal', 'Normal'], ['roomy', 'Roomy']];
const KINDS: [keyof NW['show'], string][] = [['done', 'Agent finished'], ['input', 'Agent waiting for input'], ['notify', 'sl notify']];

const settingsOpen = ref(false);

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
function setShow(kind: keyof NW['show'], on: boolean): void {
  setNotifySetting('show', { ...settings.notifyWindow.show, [kind]: on });
}
const val = (e: Event): string => (e.target as HTMLInputElement | HTMLSelectElement).value;
const checked = (e: Event): boolean => (e.target as HTMLInputElement).checked;
</script>

<template>
  <div class="notifications">
    <div class="list">
      <div v-if="notifyFeed.items.length === 0" class="empty">No notifications.</div>
      <div
        v-for="n in notifyFeed.items"
        :key="n.id"
        class="row"
        :class="{ clickable: n.go, seen: n.seen }"
        :title="`${n.message}\n${n.title}`"
        @click="open(n)"
      >
        <span class="dot" :style="{ background: COLOR_HEX[n.color] }" />
        <span class="message">{{ n.message }}</span>
        <span class="title">{{ n.title }}</span>
        <span class="time">{{ time(n.at) }}</span>
        <span class="action codicon codicon-close" title="Remove" @click.stop="removeNotice(n.id)" />
      </div>
    </div>

    <div class="settings">
      <div class="settings-head" @click="settingsOpen = !settingsOpen">
        <span class="codicon" :class="settingsOpen ? 'codicon-chevron-down' : 'codicon-chevron-right'" />
        Notification Box
      </div>
      <template v-if="settingsOpen">
        <label class="check">
          <input type="checkbox" :checked="settings.notifyWindow.enabled" @change="setNotifySetting('enabled', checked($event))" />
          Show the notification box
        </label>
        <div class="sub">Show in the box</div>
        <label v-for="[k, label] in KINDS" :key="k" class="check">
          <input type="checkbox" :checked="settings.notifyWindow.show[k]" @change="setShow(k, checked($event))" />
          {{ label }}
        </label>
        <label class="field" title="Notifications always go away when you view their card">
          <span>Remove</span>
          <select :value="settings.notifyWindow.dismissSeconds" @change="setNotifySetting('dismissSeconds', Number(val($event)))">
            <option v-for="[v, l] in DISMISS" :key="v" :value="v">{{ l }}</option>
          </select>
        </label>
        <label class="field" title="Show the box again when a notification arrives after you hid it">
          <span>Re-show</span>
          <select :value="settings.notifyWindow.reshow" @change="setNotifySetting('reshow', val($event) as NW['reshow'])">
            <option v-for="[v, l] in RESHOW" :key="v" :value="v">{{ l }}</option>
          </select>
        </label>
        <label v-if="inApp" class="check" title="Hide while a fullscreen app (video, slides, game) is in front, and show again after">
          <input type="checkbox" :checked="settings.notifyWindow.hideInFullscreen" @change="setNotifySetting('hideInFullscreen', checked($event))" />
          Hide during fullscreen apps
        </label>
        <div class="sub">Look</div>
        <label class="field" title="Background only — text stays solid">
          <span>Opacity</span>
          <input
            type="range" min="30" max="100" step="5" :value="settings.notifyWindow.opacity"
            @input="settings.notifyWindow.opacity = Number(val($event))"
            @change="setNotifySetting('opacity', Number(val($event)))"
          />
          <span class="num">{{ settings.notifyWindow.opacity }}%</span>
        </label>
        <label class="field">
          <span>Width</span>
          <select :value="settings.notifyWindow.width" @change="setNotifySetting('width', Number(val($event)))">
            <option v-for="w in WIDTHS" :key="w" :value="w">{{ w }} px</option>
          </select>
        </label>
        <label class="field">
          <span>Density</span>
          <select :value="settings.notifyWindow.density" @change="setNotifySetting('density', val($event) as NW['density'])">
            <option v-for="[v, l] in DENSITY" :key="v" :value="v">{{ l }}</option>
          </select>
        </label>
      </template>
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
/* 본 알림 — 흐리게 (지우기는 제목 줄의 Clear Seen Notifications) */
.row.seen > :not(.action) {
  opacity: .5;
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
.settings {
  flex: none;
  max-height: 60%;
  overflow-y: auto;
  border-top: 1px solid var(--vscode-sideBarSectionHeader-border, var(--vscode-panel-border, transparent));
  padding: 0 16px 8px 0;
}
.settings-head {
  display: flex;
  align-items: center;
  gap: 2px;
  height: 22px;
  padding-left: 4px;
  cursor: pointer;
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  color: var(--vscode-sideBarSectionHeader-foreground, inherit);
}
.sub {
  margin: 10px 0 2px 20px;
  font-size: 11px;
  color: var(--vscode-descriptionForeground);
}
.check {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 24px;
  padding-left: 20px;
}
.field {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 26px;
  padding-left: 20px;
}
.field > span:first-child {
  flex: none;
  width: 64px;
  color: var(--vscode-descriptionForeground);
}
.field select,
.field input[type='range'] {
  flex: 1;
  min-width: 0;
}
.field select {
  background: var(--vscode-dropdown-background);
  color: var(--vscode-dropdown-foreground);
  border: 1px solid var(--vscode-dropdown-border, transparent);
  border-radius: 2px;
  padding: 2px 4px;
  font: inherit;
}
.num {
  flex: none;
  width: 36px;
  text-align: right;
}
</style>
