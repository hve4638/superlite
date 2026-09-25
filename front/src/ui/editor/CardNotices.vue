<script setup lang="ts">
import { computed } from 'vue';
import type { CardNotice, CardNoticeAction } from '../../model/terminal';
import { useSessionScope } from './sessionScope';
import { pluginCardNotices, pluginCardNoticesCollapsed, runPluginCardNotice, setPluginCardNoticesCollapsed } from '../../model/pluginViews';
import { focusTerminal } from './terminalHost';

// 카드 알림 센터 (ticket card-notification-center) — 카드 본문 우측 상단. 알림이 있으면 펼친 목록, 접으면 대기 수 배지가
// 붙은 동그란 아이콘만. 알림이 없으면 아무것도 그리지 않는다. 항목의 버튼·x 는 model 의 runCardNotice 로 가고 뒤에
// 터미널로 포커스를 돌려준다 (종전 닫기 요청 상자의 거절과 같다 — 삭제로 세션이 죽으면 focus 는 무동작).
// term 은 터미널 카드(모델 terminal.ts), card 는 플러그인 뷰 탭·카드 id(모델 pluginViews — ticket plugin-views) — 둘 중 하나
const props = defineProps<{ term?: number; card?: string }>();
// 터미널 카드의 알림은 자기 세션의 terminals 에서 (ticket session-tab-editor-persist); 플러그인 카드 알림은 세션 무관
const t = useSessionScope().ctx.terminals;
const cardNotices = t.noticesOf;
const cardNoticesCollapsed = t.isNoticesCollapsed;
const setCardNoticesCollapsed = t.setNoticesCollapsed;
const runCardNotice = t.runNotice;

const list = computed(() => (props.card !== undefined ? pluginCardNotices(props.card) : props.term !== undefined ? cardNotices(props.term) : []));
const collapsed = computed(() => (props.card !== undefined ? pluginCardNoticesCollapsed(props.card) : props.term !== undefined && cardNoticesCollapsed(props.term)));

function setCollapsed(on: boolean): void {
  if (props.card !== undefined) setPluginCardNoticesCollapsed(props.card, on);
  else if (props.term !== undefined) setCardNoticesCollapsed(props.term, on);
}
function run(n: CardNotice, action?: CardNoticeAction): void {
  if (props.card !== undefined) {
    void runPluginCardNotice(props.card, n.id, action);
    return;
  }
  if (props.term === undefined) return;
  void runCardNotice(props.term, n.id, action);
  focusTerminal(props.term);
}
/** x — 동작이 있으면 마지막 동작(거부 성격), 없으면 지우기만 */
function close(n: CardNotice): void {
  run(n, n.actions.length > 0 ? n.actions[n.actions.length - 1] : undefined);
}
</script>

<template>
  <div v-if="list.length > 0" class="card-notices" :class="{ collapsed }">
    <button v-if="collapsed" class="notices-fab" title="알림 펼치기" @click="setCollapsed(false)">
      <span class="codicon codicon-bell" />
      <span class="notices-badge">{{ list.length }}</span>
    </button>
    <template v-else>
      <div class="notices-head">
        <span class="notices-count">알림 {{ list.length }}</span>
        <span class="codicon codicon-chevron-up notices-collapse" title="접기" @click="setCollapsed(true)" />
      </div>
      <div v-for="n in list" :key="n.id" class="notice" :title="n.message">
        <span class="codicon codicon-close notice-x" :title="n.actions.length > 0 ? n.actions[n.actions.length - 1].label : '지우기'" @click="close(n)" />
        <div class="notice-title">{{ n.title }}</div>
        <div class="notice-msg">{{ n.message }}</div>
        <div v-if="n.actions.length > 0" class="notice-actions">
          <button v-for="a in n.actions" :key="a.label" :class="{ primary: a.primary, danger: a.danger }" @click="run(n, a)">{{ a.label }}</button>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.card-notices {
  position: absolute;
  top: 12px;
  right: 16px;
  z-index: 5;
  width: 260px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 13px;
}
.card-notices.collapsed {
  width: auto;
}
/* 접힘 — 동그란 플로팅 아이콘, 우측 하단에 대기 수 배지 (mockup-collapsed) */
.notices-fab {
  position: relative;
  width: 36px;
  height: 36px;
  padding: 0;
  border: none;
  border-radius: 50%;
  cursor: pointer;
  color: var(--vscode-notifications-foreground, #ccc);
}
.notices-fab:hover {
  background: color-mix(in srgb, var(--vscode-notifications-background, #252526) 85%, transparent);
}
.notices-fab .codicon {
  font-size: 18px;
}
.notices-badge {
  position: absolute;
  right: -6px;
  bottom: -6px;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  box-sizing: border-box;
  border-radius: 9px;
  font-size: 11px;
  line-height: 18px;
  text-align: center;
  background: var(--vscode-activityBarBadge-background, #0078d4);
  color: var(--vscode-activityBarBadge-foreground, #fff);
}
.notices-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 2px;
  color: var(--vscode-descriptionForeground, #999);
  font-size: 11px;
}
.notices-collapse {
  padding: 2px;
  border-radius: 3px;
  cursor: pointer;
}
.notices-collapse:hover {
  background: var(--vscode-toolbar-hoverBackground);
}
.notice {
  position: relative;
  padding: 10px 12px 10px;
  box-sizing: border-box;
  border-radius: 8px;
  overflow: hidden; /* 노이즈 ::before 를 둥근 모서리 안에 */
  color: var(--vscode-notifications-foreground, #ccc);
}
/* 아크릴 — 플로팅 사이드바(Workbench.vue .acrylic)와 같은 값. backdrop-filter 는 접두사 없이 한 줄만 (미니파이어가
   -webkit- 과 같이 쓰면 접두사 없는 쪽을 버린다). 종 아이콘·항목 공통 */
.notices-fab,
.notice {
  position: relative;
  background: color-mix(in srgb, var(--vscode-notifications-background, #252526) 65%, transparent);
  backdrop-filter: blur(32px) saturate(150%);
  box-shadow:
    0 0 0 1px var(--vscode-notifications-border, rgba(128, 128, 128, 0.35)),
    inset 0 1px 0 rgba(255, 255, 255, 0.07),
    0 16px 48px rgba(0, 0, 0, 0.55);
}
.notice::before {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
  opacity: 0.03;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='200' height='200'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E");
}
.notice-x {
  position: absolute;
  top: 6px;
  right: 6px;
  padding: 2px;
  border-radius: 3px;
  cursor: pointer;
}
.notice-x:hover {
  background: var(--vscode-toolbar-hoverBackground);
}
.notice-title {
  padding-right: 18px;
  font-weight: 600;
}
.notice-msg {
  margin-top: 4px;
  padding-right: 18px;
  line-height: 1.4;
  overflow: hidden;
  text-overflow: ellipsis;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
}
.notice-actions {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
  margin-top: 10px;
}
.notice-actions button {
  font: inherit;
  padding: 2px 12px;
  border: 1px solid var(--vscode-button-border, transparent);
  border-radius: 2px;
  cursor: pointer;
  background: var(--vscode-button-secondaryBackground, #3a3d41);
  color: var(--vscode-button-secondaryForeground, #fff);
}
.notice-actions button.primary {
  background: var(--vscode-button-background, #0e639c);
  color: var(--vscode-button-foreground, #fff);
}
.notice-actions button.danger {
  background: var(--vscode-statusBarItem-errorBackground, #c72e0f);
  color: var(--vscode-statusBarItem-errorForeground, #fff);
}
</style>
