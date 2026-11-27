<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { workbench, showViewlet, sideBarShown, type ViewletId } from '../model/workbench';
import { scm } from '../model/scm';
import { remoteEnabled } from '../model/remote';
import { terminals, terminalState } from '../model/terminal';
import { servicesState } from '../model/services';
import { openSettings } from '../model/editors';
import { inApp } from '../model/window';
import { pluginsEnabled } from '../model/plugin';
import { moveSidebarItem, orderedSidebarItems } from '../model/pluginViews';
import { notifyFeed } from '../model/notifyFeed';

type Item = { id: ViewletId; icon: string; label: string };
// 내장 항목은 두 구역 — 구분선을 사이에 두고, 빈 구역(과 그 구분선)은 그리지 않는다 (사용자 요청 2026-11-26, ticket activity-bar-reorder)
const groups = computed(() => ([
  [
    { id: 'explorer', icon: 'codicon-files', label: 'Explorer' },
    { id: 'search', icon: 'codicon-search', label: 'Search' },
    { id: 'scm', icon: 'codicon-source-control', label: 'Source Control' },
    // 터미널 뷰 — 데몬이 tmux 방식(또는 tmux 를 못 써 plain 으로 대체 — 경고 배지)일 때만. Windows
    // (unsupported)와 attach 응답 전(unknown)·mock 은 아이콘 자체가 없다 (ticket term-list-reconnect)
    ...(terminalState.mode === 'tmux' || terminalState.mode === 'plain'
      // Sessions (ticket sessions-view) — terminals 절 + others 절(플러그인 앱 백엔드). id·아이콘은 유지 (사용자 확정 2026-09-24)
      ? [{ id: 'terminals' as ViewletId, icon: 'codicon-terminal', label: 'Sessions' }]
      : []),
    // 플러그인 (ticket plugin-core) — VS Code Extensions 자리. relay 가 닿는 환경만 (mock 은 플러그인 폴더가 없다)
    ...(pluginsEnabled() ? [{ id: 'plugins' as ViewletId, icon: 'codicon-package', label: 'Plugins' }] : []),
  ],
  // 원격 탐색기 — 백엔드 HTTP API 가 있는 환경만 (mock 은 원격 개념이 없다)
  remoteEnabled() ? [{ id: 'remote', icon: 'codicon-remote-explorer', label: 'Remote Explorer' }] : [],
] as Item[][]).filter((g) => g.length > 0));

// 플러그인이 등록한 사이드바 항목 (api.sidebar.register, ticket plugin-views) — 내장 아래 구분선 뒤, 자기 구역(.plugin-items)
// 안에서만 스크롤된다 (내장 항목은 늘 보인다). 순서는 사용자가 끌어 바꾸고 저장된다 (pluginViews.moveSidebarItem — 사용자
// 요청 2026-09-24). 끌기는 HTML5 DnD 가 아니라 포인터 이벤트다 — 네이티브 드래그 중엔 휠 이벤트가 오지 않아 긴 목록의 위쪽으로
// 옮길 수 없다. 포인터 캡처 중에도 휠은 커서 아래 요소로 가므로 구역이 그대로 스크롤되고, 스크롤 때마다 놓일 자리를 다시 잰다
const pluginItems = computed(() => orderedSidebarItems().map((s) => ({ id: s.viewletId as ViewletId, icon: `codicon-${s.icon}`, label: s.title, badge: s.badge })));

// 배지는 두 절 합계 — 살아 있는 터미널 + 살아 있는 서비스(앱 포함, 와이어 v33) (ticket sessions-view). 하단 패널의 임시 터미널은 세지 않는다 (scratch-terminal-keys)
const liveTerminals = computed(() =>
  (terminalState.mode === 'tmux' ? terminalState.list.length : terminals.list.filter((t) => !t.scratch).length) + servicesState.list.length,
);

function isActive(id: ViewletId): boolean {
  return sideBarShown() && workbench.activeViewlet === id;
}

// ---- 플러그인 항목 순서 끌기
const DRAG_THRESHOLD = 4;
const pluginList = ref<HTMLElement | null>(null);
/** 끄는 항목 id 와 놓일 자리(before 는 그 항목 앞, null 이면 맨 뒤), 커서를 따라다니는 잔상의 좌표(잡은 지점 기준) */
const drag = ref<{ id: ViewletId; before: ViewletId | null; x: number; y: number } | null>(null);
let press: { id: ViewletId; x: number; y: number; el: HTMLElement; pointerId: number; moved: boolean; dx: number; dy: number } | null = null;
const dragIcon = computed(() => pluginItems.value.find((i) => i.id === drag.value?.id)?.icon ?? '');
let lastPointerY = 0;
/** 끌기를 끝낸 직후의 click 은 삼킨다 — 캡처한 요소에 click 이 한 번 온다 */
let justDragged = false;

function onPointerDown(e: PointerEvent, id: ViewletId): void {
  if (e.button !== 0) return;
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  press = { id, x: e.clientX, y: e.clientY, el: e.currentTarget as HTMLElement, pointerId: e.pointerId, moved: false, dx: e.clientX - r.left, dy: e.clientY - r.top };
}

/** 커서 y 로 놓일 자리 — 항목 중앙보다 위면 그 항목 앞, 전부 지나면 맨 뒤 */
function targetAt(y: number): ViewletId | null {
  const list = pluginList.value;
  if (!list) return null;
  for (const el of list.querySelectorAll<HTMLElement>('.action-item')) {
    const id = el.dataset.id as ViewletId;
    if (id === drag.value?.id) continue;
    const r = el.getBoundingClientRect();
    if (y < r.top + r.height / 2) return id;
  }
  return null;
}

function onPointerMove(e: PointerEvent): void {
  if (!press) return;
  lastPointerY = e.clientY;
  if (!press.moved) {
    if (Math.abs(e.clientX - press.x) < DRAG_THRESHOLD && Math.abs(e.clientY - press.y) < DRAG_THRESHOLD) return;
    press.moved = true;
    press.el.setPointerCapture(press.pointerId);
  }
  drag.value = { id: press.id, before: targetAt(e.clientY), x: e.clientX - press.dx, y: e.clientY - press.dy };
}

function onPointerUp(): void {
  if (!press) return;
  const p = press;
  press = null;
  if (!p.moved) return; // 클릭 — @click 이 처리한다
  justDragged = true;
  const d = drag.value;
  drag.value = null;
  if (d && d.before !== d.id) moveSidebarItem(d.id, d.before);
}

function onClick(id: ViewletId): void {
  if (justDragged) {
    justDragged = false;
    return;
  }
  showViewlet(id, true);
}

/** 구역 스크롤 — 끄는 중 휠로 스크롤하면 커서는 그대로인데 항목이 움직이므로 자리를 다시 잰다 */
function onPluginScroll(): void {
  if (drag.value) drag.value = { ...drag.value, before: targetAt(lastPointerY) };
  updateHint();
}

// ---- 스크롤 위치 표시 (사용자 요청 2026-09-24) — 네이티브 스크롤바는 숨기고(자리를 차지해 아이콘이 왼쪽으로 밀린다) 구역 오른쪽
// 가장자리에 2px 손잡이만 그린다. 클릭·끌기 기능 없음(pointer-events none), 넘칠 때만 보인다
const hint = ref<{ top: number; height: number } | null>(null);
function updateHint(): void {
  const l = pluginList.value;
  if (!l || l.scrollHeight <= l.clientHeight + 1) {
    hint.value = null;
    return;
  }
  const ratio = l.clientHeight / l.scrollHeight;
  const height = Math.max(12, Math.round(l.clientHeight * ratio));
  const top = Math.round((l.scrollTop / (l.scrollHeight - l.clientHeight)) * (l.clientHeight - height));
  hint.value = { top, height };
}
let ro: ResizeObserver | null = null;
onMounted(() => {
  ro = new ResizeObserver(updateHint);
  if (pluginList.value) ro.observe(pluginList.value);
});
onBeforeUnmount(() => ro?.disconnect());
// 항목 수가 바뀌면(플러그인 로드·재로드) 구역 요소가 새로 생길 수 있다 — 다시 관찰
watch(() => [pluginItems.value.length, pluginList.value] as const, () => {
  ro?.disconnect();
  if (pluginList.value) ro?.observe(pluginList.value);
  void Promise.resolve().then(updateHint);
});
</script>

<template>
  <div class="activitybar">
    <div class="actions-top">
      <template v-for="(group, gi) in groups" :key="gi">
      <div v-if="gi > 0" class="sep" />
      <div
        v-for="item in group"
        :key="item.id"
        class="action-item"
        :class="{ active: isActive(item.id) }"
        :title="item.label"
        @click="showViewlet(item.id, true)"
      >
        <div class="active-item-indicator" />
        <span class="codicon" :class="item.icon" />
        <span v-if="item.id === 'scm' && scm.changes.length" class="badge">
          {{ scm.changes.length }}
        </span>
        <span
          v-if="item.id === 'terminals' && terminalState.error"
          class="badge warn codicon codicon-error"
          :title="`tmux 를 쓸 수 없어 일반 터미널로 동작 중: ${terminalState.error}`"
        />
        <!-- 살아 있는 터미널 수 — tmux 면 서버 세션 수(사이드바 목록, 붙지 않은 것 포함), plain 이면 이 창의 탭 수.
             tmux 경고가 있으면 경고가 우선 (ticket terminal-count-badge) -->
        <span v-else-if="item.id === 'terminals' && liveTerminals" class="badge">
          {{ liveTerminals }}
        </span>
      </div>
      </template>
    </div>
    <!-- 플러그인 항목 구역 (ticket plugin-views) — 구분선 아래, 넘치면 여기만 스크롤 -->
    <template v-if="pluginItems.length">
      <div class="sep" />
      <div class="plugin-zone" :class="{ dragging: drag !== null }">
      <div ref="pluginList" class="plugin-items" @scroll="onPluginScroll">
        <div
          v-for="item in pluginItems"
          :key="item.id"
          class="action-item"
          :class="{
            active: isActive(item.id),
            lifted: drag?.id === item.id,
            'drop-before': drag !== null && drag.before === item.id && drag.id !== item.id,
          }"
          :data-id="item.id"
          :title="item.label"
          @click="onClick(item.id)"
          @pointerdown="onPointerDown($event, item.id)"
          @pointermove="onPointerMove"
          @pointerup="onPointerUp"
          @pointercancel="onPointerUp"
        >
          <div class="active-item-indicator" />
          <span class="codicon" :class="item.icon" />
          <span v-if="item.badge != null && item.badge !== ''" class="badge">{{ item.badge }}</span>
        </div>
        <!-- 맨 뒤 자리 표시 -->
        <div class="drop-end" :class="{ on: drag !== null && drag.before === null }" />
      </div>
      <!-- 스크롤 위치 표시 — 자리 없음, 클릭 통과 -->
      <div v-if="hint" class="scroll-hint" :style="{ top: `${hint.top}px`, height: `${hint.height}px` }" />
      </div>
      <!-- 끄는 항목의 잔상 — 탭 끌기의 브라우저 드래그 이미지와 같은 감각으로 커서를 따라다닌다 (포인터 끌기라 직접 그린다) -->
      <div v-if="drag" class="drag-ghost" data-overlay :style="{ left: `${drag.x}px`, top: `${drag.y}px` }">
        <span class="codicon" :class="dragIcon" />
      </div>
    </template>
    <div class="actions-bottom">
      <!-- 알림 (ticket topmost-notify-window-usage) — 받은 알림 보관과 알림 상자 설정. 배지는 종 뷰를 보지 않는 동안 온 수 -->
      <div
        class="action-item"
        :class="{ active: isActive('notifications') }"
        title="Notifications"
        @click="showViewlet('notifications', true)"
      >
        <div class="active-item-indicator" />
        <span class="codicon codicon-bell" />
        <span v-if="notifyFeed.unread" class="badge">{{ notifyFeed.unread > 99 ? '99+' : notifyFeed.unread }}</span>
      </div>
      <!-- 저장한 ssh 비밀번호 (ticket ssh-password-store) — 저장은 앱만 한다 -->
      <div
        v-if="inApp"
        class="action-item"
        :class="{ active: isActive('sshPasswords') }"
        title="Saved SSH Passwords"
        @click="showViewlet('sshPasswords', true)"
      >
        <div class="active-item-indicator" />
        <span class="codicon codicon-key" />
      </div>
      <!-- 사용자 설정 탭 (ticket user-settings) -->
      <div class="action-item" title="Settings" @click="openSettings()">
        <span class="codicon codicon-settings-gear" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.activitybar {
  display: flex;
  flex-direction: column;
  width: 48px;
  background: var(--vscode-activityBar-background);
  flex-shrink: 0;
}
.actions-top {
  flex-shrink: 0;
}
.actions-bottom {
  margin-top: auto;
  flex-shrink: 0;
}
.action-item {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 48px;
  height: 48px;
  cursor: pointer;
  color: var(--vscode-activityBar-inactiveForeground);
}
.action-item:hover,
.action-item.active {
  color: var(--vscode-activityBar-foreground);
}
.action-item .codicon {
  font-size: 24px;
}
.active-item-indicator {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 0;
}
.action-item.active .active-item-indicator {
  border-left: 2px solid var(--vscode-activityBar-activeBorder);
}
.badge {
  position: absolute;
  right: 8px;
  bottom: 8px;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: 20px;
  background: var(--vscode-activityBarBadge-background);
  color: var(--vscode-activityBarBadge-foreground);
  font-size: 9px;
  font-weight: 600;
  line-height: 16px;
  text-align: center;
}
/* tmux 불가 경고 — 우측 하단 붉은 느낌표 */
.badge.warn {
  padding: 0;
  min-width: 16px;
  background: var(--vscode-errorForeground);
  color: #fff;
  font-size: 12px;
}

/* 구역 사이 구분선 — 내장 두 구역 사이와 플러그인 구역 앞 */
.sep {
  flex-shrink: 0;
  height: 1px;
  margin: 4px 12px;
  background: var(--vscode-activityBar-inactiveForeground);
  opacity: 0.35;
}
/* ---- 플러그인 구역 — 내장과 구분선, 넘치면 여기만 세로 스크롤 (내장 항목과 하단 톱니는 늘 보인다) */
.plugin-zone {
  position: relative;
  flex: 0 1 auto;
  min-height: 48px;
  display: flex;
  flex-direction: column;
}
.plugin-items {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  /* 네이티브 스크롤바 없음 — 자리를 차지해 아이콘이 밀린다. 위치는 .scroll-hint 가 보인다 */
  scrollbar-width: none;
}
.plugin-items::-webkit-scrollbar {
  display: none;
}
.scroll-hint {
  position: absolute;
  right: 1px;
  width: 2px;
  border-radius: 1px;
  background: var(--vscode-activityBar-inactiveForeground);
  opacity: 0.25;
  pointer-events: none;
  transition: opacity 0.15s;
}
.plugin-zone:hover .scroll-hint,
.plugin-zone.dragging .scroll-hint {
  opacity: 0.6;
}
.plugin-items .action-item {
  touch-action: none;
  user-select: none;
}
.plugin-zone.dragging .action-item {
  cursor: grabbing;
}
.plugin-items .action-item.lifted {
  opacity: 0.35;
}
.drag-ghost {
  position: fixed;
  z-index: 1000;
  width: 48px;
  height: 48px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--vscode-activityBar-foreground);
  opacity: 0.4;
  pointer-events: none;
}
.drag-ghost .codicon {
  font-size: 24px;
}
/* 놓일 자리 — 항목 위쪽 2px 선, 맨 뒤는 빈 행의 선 */
.plugin-items .action-item.drop-before::before,
.plugin-items .drop-end.on::before {
  content: '';
  position: absolute;
  left: 10px;
  right: 10px;
  top: -1px;
  height: 2px;
  background: var(--vscode-focusBorder);
  pointer-events: none;
}
.plugin-items .drop-end {
  position: relative;
  height: 2px;
}
</style>
