<script setup lang="ts">
// 알림 (ticket topmost-notify-window-usage → notify-options, 사용자 결정 2026-11-19: 액티비티 바 아래쪽 열쇠 아이콘 위 종 아이콘) — 받은 알림을
// 보관하고, 항상 위 알림 상자의 켜기·거르기·사라짐·모양을 둔다. 줄을 누르면 그 카드로 간다. 비활성 알림은 흐리게, 무시한 색의 알림은
// 아래의 "무시된 알림" 을 펼쳐야 보인다. 보관은 이 창의 메모리에만 있다
import { computed, onBeforeUnmount, ref } from 'vue';
import { noticeIgnored, notifyFeed, removeNotice, setNotifySetting, type Notice } from '../../model/notifyFeed';
import { settings, type NotifyColorMode, type Settings } from '../../model/settings';
import { inApp } from '../../model/window';
import { dotHex, NOTIFY_COLORS, NOTIFY_PRIORITIES, type DotColor } from '../../notify/shared';

type NW = Settings['notifyWindow'];
const DISMISS: [number, string][] = [[0, 'When the card is viewed'], [30, 'After 30 s'], [60, 'After 1 min'], [300, 'After 5 min'], [900, 'After 15 min']];
const WIDTHS = [240, 280, 320, 360];
const DENSITY: [NW['density'], string][] = [['compact', 'Compact'], ['normal', 'Normal'], ['roomy', 'Roomy']];
const COLORS: DotColor[] = [...NOTIFY_COLORS, 'none'];
const PRIORITY_LABEL: Record<NW['minPriority'], string> = { high: 'High only', default: 'Default and above', low: 'Low and above', idle: 'All' };
const KEEP = [50, 200, 1000];

const settingsOpen = ref(false);
const ignoredOpen = ref(false);
const shown = computed(() => notifyFeed.items.filter((n) => !noticeIgnored(n)));
const ignored = computed(() => notifyFeed.items.filter(noticeIgnored));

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
function setColor(c: DotColor, mode: NotifyColorMode): void {
  setNotifySetting('colors', { ...settings.notifyWindow.colors, [c]: mode });
}
const val = (e: Event): string => (e.target as HTMLInputElement | HTMLSelectElement).value;
const checked = (e: Event): boolean => (e.target as HTMLInputElement).checked;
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
      <template v-if="ignored.length > 0">
        <div class="ignored-head" @click="ignoredOpen = !ignoredOpen">
          <span class="codicon" :class="ignoredOpen ? 'codicon-chevron-down' : 'codicon-chevron-right'" />
          Ignored ({{ ignored.length }})
        </div>
        <template v-if="ignoredOpen">
          <div
            v-for="n in ignored"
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
        <div class="sub">Colors</div>
        <div class="colors">
          <label v-for="c in COLORS" :key="c" class="color" :title="c === 'none' ? 'No color' : c">
            <span class="dot" :class="{ 'no-color': c === 'none' }" :style="{ background: dotHex(c) }" />
            <select :value="settings.notifyWindow.colors[c]" @change="setColor(c, val($event) as NotifyColorMode)">
              <option value="show">Show</option>
              <option value="ignore">Ignore</option>
            </select>
          </label>
        </div>
        <label class="field" title="Lower priorities stay in this list only">
          <span>Priority</span>
          <select :value="settings.notifyWindow.minPriority" @change="setNotifySetting('minPriority', val($event) as NW['minPriority'])">
            <option v-for="p in NOTIFY_PRIORITIES" :key="p" :value="p">{{ PRIORITY_LABEL[p] }}</option>
          </select>
        </label>
        <label class="field" title="Removes from the box only; the notification stays here">
          <span>Remove</span>
          <select :value="settings.notifyWindow.dismissSeconds" @change="setNotifySetting('dismissSeconds', Number(val($event)))">
            <option v-for="[v, l] in DISMISS" :key="v" :value="v">{{ l }}</option>
          </select>
        </label>
        <label class="field" title="Older inactive notifications are deleted beyond this count">
          <span>Keep</span>
          <select :value="settings.notifyWindow.keepInactive" @change="setNotifySetting('keepInactive', Number(val($event)))">
            <option v-for="k in KEEP" :key="k" :value="k">{{ k }} inactive</option>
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
/* 비활성 알림 — 흐리게 (지우기는 제목 줄의 Clear Inactive Notifications) */
.row.inactive > :not(.action) {
  opacity: .5;
}
.ignored-head {
  display: flex;
  align-items: center;
  gap: 2px;
  height: 22px;
  padding-left: 4px;
  cursor: pointer;
  color: var(--vscode-descriptionForeground);
  font-size: 12px;
}
.colors {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 2px 8px;
  padding-left: 20px;
}
.color {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 24px;
}
.color select {
  flex: 1;
  min-width: 0;
}
/* 색 없음 — 회색으로 그리되 gray 와 구분되게 테두리만 */
.dot.no-color {
  background: transparent !important;
  border: 1px solid #8b949e;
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
.color select,
.field input[type='range'] {
  flex: 1;
  min-width: 0;
}
.field select,
.color select {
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
