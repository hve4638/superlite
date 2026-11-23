<script setup lang="ts">
import { onBeforeUnmount, onMounted, reactive, watch } from 'vue';
import { workbench, sideBarShown, sideBarPinned, hideFloatingSideBar, activityBarShown } from '../model/workbench';
import { activeLeaf, editors } from '../model/editors';
import { followEditor } from '../model/files';
import { sessionCtxOf, sessions } from '../model/sessions';
import type { SessionCtx } from '../model/session';
import { trackForeignDrag } from './editor/tabDnd';
import { stableOrder } from './stableOrder';
// 보이지 않는(배경 세션) iframe 이 포커스를 되가져가면 보이는 자리로 돌린다 (ticket session-switch-terminal-focus)
import './editor/hiddenFrameFocus';
import { answerConfirm, dialog } from '../model/dialog';
import { linkDialog } from '../model/linked';
import { gitAuth } from '../model/gitauth';
import { version } from '../model/version';
import TitleBar from './TitleBar.vue';
import ActivityBar from './ActivityBar.vue';
import SideBar from './SideBar.vue';
import StatusBar from './StatusBar.vue';
import EditorArea from './editor/EditorArea.vue';
import QuickInput from './QuickInput.vue';
import ContextMenu from './ContextMenu.vue';
import Sash from './widgets/Sash.vue';
import ConfirmDialog from './widgets/ConfirmDialog.vue';
import PluginEnvDialog from './views/PluginEnvDialog.vue';
import { envAsk } from '../model/pluginEnv';
import SshAskDialog from './widgets/SshAskDialog.vue';
import { sshAsk } from '../model/sshAsk';
import LinkedDialog from './widgets/LinkedDialog.vue';
import GitAuthDialog from './views/GitAuthDialog.vue';
import AboutDialog from './widgets/AboutDialog.vue';
import ConflictToast from './widgets/ConflictToast.vue';
import NotificationToasts from './widgets/NotificationToasts.vue';
import MemoLayer from './memo/MemoLayer.vue';
import NotifyOverlay from './NotifyOverlay.vue';

const SIDEBAR_MIN = 170;
/** 플로팅 사이드바의 왼쪽 여백(px) — 카드처럼 떠 보이게. CSS 의 .sidebar-slot.floating padding-left 와 같은 값 */
const FLOAT_GAP = 8;

function clampSideBar(width: number): number {
  const max = Math.round(window.innerWidth * 0.8);
  return Math.min(max, Math.max(SIDEBAR_MIN, width));
}

// 드래그 시작 시점 크기 — Sash 의 누적 델타를 여기에 더해 클램프한다
let sideBarStart = 0;

function resizeSideBar(dx: number) {
  workbench.sideBarWidth = clampSideBar(sideBarStart + dx);
}

// WHY: 창을 줄이면 저장된 사이드바 크기가 가용 공간을 넘어 에디터가 0px 로
//      붕괴할 수 있다 — 리사이즈 때 클램프만 다시 적용한다.
function onWindowResize() {
  workbench.sideBarWidth = clampSideBar(workbench.sideBarWidth);
}
onMounted(() => window.addEventListener('resize', onWindowResize));
onBeforeUnmount(() => window.removeEventListener('resize', onWindowResize));
// 다른 창의 탭·탐색기 드래그가 이 창에 들어오면 그룹 본문의 드롭 층을 띄운다 (cross-window-editor-drop) — 창에 한 번
onBeforeUnmount(trackForeignDrag());

// 편집기 영역을 누르면 플로팅 사이드바를 접고, 탐색기가 다시 이 창의 활성 편집기를 따라가게 한다 — 서브 창에서 포커스된
// 파일로 옮겨 간 탐색기가 이 창으로 돌아온다 (ticket sub-window-sidebar-remove). 그룹·탭을 바꾸는 클릭이면 뒤이은 활성
// 편집기 변경이 대상을 다시 덮는다
function onEditorAreaDown(): void {
  hideFloatingSideBar();
  followEditor(activeLeaf()?.path ?? null);
}

// 에디터 영역은 세션마다 하나 (ticket session-tab-editor-persist) — 세션 탭을 처음 클릭할 때 만들고(visited) 그 뒤로는
// v-show 로 숨길 뿐 지우지 않는다. URL 탭·HTML 미리보기 iframe 과 monaco 인스턴스가 세션 전환을 넘어 산다.
// 상한은 없다 (사용자 결정 2026-09-24). 키는 컨텍스트 단위 — 같은 세션 id 로 컨텍스트가 바뀌면(서브 창 미러 교체) 새로 만든다
const visited = reactive(new Set<string>());
watch(() => sessions.activeId, (id) => visited.add(id), { immediate: true });
watch(() => sessions.list.map((t) => t.id), (ids) => {
  for (const id of visited) if (!ids.includes(id)) visited.delete(id);
});
const ctxKeys = new WeakMap<SessionCtx, number>();
let nextCtxKey = 1;
function ctxKey(ctx: SessionCtx): number {
  let k = ctxKeys.get(ctx);
  if (k === undefined) ctxKeys.set(ctx, (k = nextCtxKey++));
  return k;
}
const editorAreas = stableOrder(
  () => sessions.list
    .filter((t) => visited.has(t.id))
    .flatMap((t) => {
      const ctx = sessionCtxOf(t.id);
      return ctx ? [{ id: t.id, ctx, key: ctxKey(ctx) }] : [];
    }),
  (a) => a.key,
);
</script>

<template>
  <div class="workbench">
    <TitleBar />
    <div class="workbench-middle">
      <ActivityBar v-if="activityBarShown()" />
      <!-- WHY: 사이드바는 세션(탭) 전환마다 재마운트한다 — 트리 스크롤 같은 컴포넌트 국소 명령형 상태가 세션을 넘어
           새지 않게. 모델 상태는 세션 컨텍스트에 남아 있으므로 재마운트가 곧 복원이다. 에디터 영역은 재마운트하지
           않는다 — 아래 세션별 EditorArea (ticket session-tab-editor-persist) -->
      <!-- 플로팅(기본): 자리는 0 이고(음수 margin-right 로 자기 폭만큼 상쇄) 편집기 영역 위에 겹쳐 그린다.
           고정(pin)하면 종전처럼 flex 자리를 차지한다 (ticket floating-sidebar) -->
      <div
        v-if="sideBarShown()"
        :key="sessions.activeId"
        class="sidebar-slot"
        :class="{ floating: !sideBarPinned() }"
        :data-overlay="sideBarPinned() ? undefined : ''"
        :style="sideBarPinned() ? undefined : { marginRight: `-${workbench.sideBarWidth + FLOAT_GAP}px` }"
      >
        <SideBar />
        <Sash
          direction="vertical"
          class="sidebar-sash"
          @dragstart="sideBarStart = workbench.sideBarWidth"
          @resize="resizeSideBar"
        />
      </div>
      <!-- 플로팅 사이드바는 편집기 영역을 마우스로 누르면 접힌다 (포커스 이동만으로는 안 접힘 — 2026-09-14 결정).
           캡처 단계라 편집기·터미널이 이벤트를 삼켜도 잡힌다 -->
      <div class="main-slot" @mousedown.capture="onEditorAreaDown()">
        <div class="editor-slot">
          <EditorArea
            v-for="a in editorAreas"
            :key="a.key"
            v-show="a.id === sessions.activeId"
            :session-id="a.id"
            :ctx="a.ctx"
          />
        </div>
      </div>
    </div>
    <StatusBar />
    <!-- 스티커 메모 층 (Ctrl+M, ticket sticky-memo) -->
    <MemoLayer data-overlay />
    <!-- 웹의 알림 상자 (ticket topmost-notify-window) — 앱은 항상 위 알림 창을 따로 띄운다 -->
    <NotifyOverlay />
    <QuickInput v-if="workbench.quickInput.open" data-overlay />
    <ContextMenu v-if="workbench.contextMenu.open" data-overlay />
    <!-- 웹 전용 확인 창 — model/dialog.confirm 의 웹 경로 (앱은 OS 다이얼로그, ticket native-confirm-dialog) -->
    <ConfirmDialog
      v-if="dialog.pending"
      data-overlay
      :message="dialog.pending.message"
      :detail="dialog.pending.detail"
      :confirm-label="dialog.pending.confirmLabel"
      :secondary-label="dialog.pending.secondaryLabel"
      :cancel-label="dialog.pending.cancelLabel"
      :default-cancel="dialog.pending.defaultCancel"
      @confirm="answerConfirm('confirm')"
      @secondary="answerConfirm('secondary')"
      @cancel="answerConfirm('cancel')"
    />
    <!-- Install 직전 플러그인 env 경고 (ticket plugin-verb-env) — 앱·웹 같은 내장 모달 (OS 다이얼로그에는 스크롤 상자가 없다) -->
    <PluginEnvDialog v-if="envAsk.pending" data-overlay />
    <!-- 원격 접속 중 ssh 질문 (ticket ssh-password-prompt) — 앱·웹 같은 내장 모달, 줄 선 맨 앞 하나 -->
    <SshAskDialog v-if="sshAsk.queue.length > 0" :ask="sshAsk.queue[0]" data-overlay />
    <!-- Open Externally 연결 대화상자 (ticket external-shared-link) — 바깥 변경·끊긴 연결 항목을 누르면. 그 상태를 벗어나면 닫힌다 -->
    <LinkedDialog v-if="linkDialog.item && (linkDialog.item.state === 'conflict' || linkDialog.item.state === 'broken')" data-overlay />
    <!-- git 자격 대화상자 (credential 프롬프트·GitHub device flow·수동 등록) — 사이드바가 아니라 여기서: 플로팅 사이드바 안에서는
         backdrop-filter 가 fixed 의 기준이 돼 사이드바 폭에 잘리고, Teleport 로 빼면 포커스가 사이드바를 떠나 뷰째 닫혔다 (2026-09-25 사용자 보고) -->
    <GitAuthDialog v-if="gitAuth.prompt !== null || gitAuth.device !== null || gitAuth.manual" data-overlay />
    <!-- Help: About — 버전·커밋·와이어·데몬 경로 (ticket release-versioning) -->
    <AboutDialog v-if="version.aboutOpen" data-overlay />
    <!-- VS Code 처럼 토스트는 우하단 한 스택 — 새 알림이 아래, 충돌 토스트가 있으면 맨 아래 -->
    <!-- data-overlay: 이 표식이 붙은 요소가 URL 탭의 자식 웹뷰와 겹치면 그동안 웹뷰를 가린다 (ui/editor/nativePreview, ticket browser-tab-full).
         웹뷰는 앱 화면보다 늘 위에 그려져 겹친 요소가 그 밑에 깔린다. 편집기 영역 위에 뜨는 새 요소에는 이 표식을 단다.
         토스트는 "clip" — 페이지를 멈춘 그림으로 바꾸지 않고 토스트 하나하나(자식 요소) 자리만 웹뷰에서 비운다 -->
    <div class="toast-stack" data-overlay="clip">
      <NotificationToasts />
      <ConflictToast v-if="editors.saveConflict !== null" />
    </div>
  </div>
</template>

<style scoped>
.toast-stack {
  position: fixed;
  right: 12px;
  bottom: 30px;
  z-index: 50;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 8px;
}
.workbench {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--vscode-editor-background);
}
.workbench-middle {
  flex: 1;
  display: flex;
  min-height: 0;
}
.sidebar-slot {
  position: relative;
  display: flex;
  flex-shrink: 0;
}
/* 플로팅 — 뒤(main-slot)와 monaco 위젯(suggest 40·hover 50)보다 위. 패널은 사방 여백을 두고 둥글게 떠 있고
   Fluent 아크릴 재질을 흉내낸다 (2026-09-14 사용자 요청, Windows Terminal 의 그것): 큰 블러 + 채도, 틴트 65%,
   ::before 의 feTurbulence 노이즈 3%, 넓은 그림자(거리감), 위쪽 1px 하이라이트(유리 두께). sash(z 35)는 그대로.
   재질은 .acrylic 클래스에 그린다 — 보통은 사이드바 한 장이지만 탐색기는 섹션별 카드가 각각 쓴다 (sidebar-ui-cleanup) */
.sidebar-slot.floating {
  z-index: 60;
  padding: 8px 0 8px 8px;
}
.sidebar-slot.floating :deep(.acrylic) {
  position: relative;
  border-radius: 8px;
  overflow: hidden;
  background: color-mix(in srgb, var(--vscode-sideBar-background) 65%, transparent);
  backdrop-filter: blur(32px) saturate(150%);
  box-shadow:
    0 0 0 1px var(--vscode-sideBar-border, rgba(128, 128, 128, 0.35)),
    inset 0 1px 0 rgba(255, 255, 255, 0.07),
    0 16px 48px rgba(0, 0, 0, 0.55);
}
.sidebar-slot.floating :deep(.acrylic)::before {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
  opacity: 0.03;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='200' height='200'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E");
}
.sidebar-sash {
  right: -2px;
}
.main-slot {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.editor-slot {
  flex: 1;
  min-height: 0;
  display: flex;
}
</style>
