<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { hideFloatingSideBar, sideBarPinned, workbench } from '../model/workbench';
import { dialog } from '../model/dialog';
import { envAsk } from '../model/pluginEnv';
import { runSearch, clearSearch, collapseAllResults } from '../model/search';
import { refreshHosts } from '../model/remote';
import { refreshSshPasswords } from '../model/sshPasswords';
import { clearInactiveNotices, clearNotices } from '../model/notifyFeed';
import { showNotifyWindow } from '../model/notifyWindow';
import { collapseAll } from '../model/files';
import { refreshExplorer } from '../model/watch';
import { activeSessionEmpty } from '../model/sessions';
import { createTerminal, refreshTerminals } from '../model/terminal';
import { openSshConfig, openTmuxConf } from '../model/configfiles';
import { loadPlugins } from '../model/plugin';
import { loadMarket } from '../model/pluginSources';
import { openSettings, setFocusHold } from '../model/editors';
import SideBarTitle from './SideBarTitle.vue';
import ExplorerView from './views/ExplorerView.vue';
import SearchView from './views/SearchView.vue';
import ScmView from './views/ScmView.vue';
import RemoteView from './views/RemoteView.vue';
import TerminalsView from './views/TerminalsView.vue';
import PluginsView from './views/PluginsView.vue';
import SshPasswordsView from './views/SshPasswordsView.vue';
import NotificationsView from './views/NotificationsView.vue';
import PluginView from './editor/PluginView.vue';
import { sidebarEntry } from '../model/pluginViews';

const TITLES: Record<string, string> = {
  explorer: 'Explorer',
  search: 'Search',
  scm: 'Source Control',
  remote: 'Remote Explorer',
  terminals: 'Terminals',
  plugins: 'Plugins',
  sshPasswords: 'Saved SSH Passwords',
  notifications: 'Notifications',
};

// 플러그인 사이드바 뷰릿 (api.sidebar.register, ticket plugin-views) — 그 플러그인의 뷰를 PluginView 슬롯(where sidebar)에 띄운다.
// 항목이 사라졌으면(플러그인 끔) 탐색기로
const pluginViewlet = computed(() => sidebarEntry(workbench.activeViewlet) ?? null);
const view = computed(() => {
  switch (workbench.activeViewlet) {
    case 'search': return SearchView;
    case 'scm': return ScmView;
    case 'remote': return RemoteView;
    case 'terminals': return TerminalsView;
    case 'plugins': return PluginsView;
    case 'sshPasswords': return SshPasswordsView;
    case 'notifications': return NotificationsView;
    default: return ExplorerView;
  }
});
// 탐색기 제목은 워크스페이스명 — VS Code 의 단일 뷰 병합(merged-header) 제목과 같다. 폴더가 없을 때
// (빈 세션·원격 접속 중이라 이름 미도착)는 VS Code 대로 "Explorer"
const title = computed(() => {
  if (workbench.activeViewlet === 'explorer' && !activeSessionEmpty() && workbench.workspaceName) {
    return workbench.workspaceName;
  }
  return pluginViewlet.value?.title ?? TITLES[workbench.activeViewlet] ?? 'Explorer';
});

/** 뷰 인스턴스 — 탐색기의 새 파일·새 폴더 인라인 입력 (defineExpose) */
const viewRef = ref<{ newFile?: () => void; newFolder?: () => void } | null>(null);

// 뷰별 타이틀 액션 (탐색기는 폴더 pane 헤더의 액션이 제목으로 올라온 것 — 빈 세션엔 없음)
const ACTIONS: Record<string, { icon: string; label: string; run: () => void }[]> = {
  explorer: [
    { icon: 'codicon-new-file', label: 'New File...', run: () => viewRef.value?.newFile?.() },
    { icon: 'codicon-new-folder', label: 'New Folder...', run: () => viewRef.value?.newFolder?.() },
    { icon: 'codicon-refresh', label: 'Refresh Explorer', run: () => void refreshExplorer() },
    { icon: 'codicon-collapse-all', label: 'Collapse Folders in Explorer', run: collapseAll },
  ],
  search: [
    { icon: 'codicon-refresh', label: 'Refresh', run: () => void runSearch() },
    { icon: 'codicon-clear-all', label: 'Clear Search Results', run: clearSearch },
    { icon: 'codicon-collapse-all', label: 'Collapse All', run: collapseAllResults },
  ],
  remote: [
    { icon: 'codicon-refresh', label: 'Refresh', run: () => void refreshHosts() },
    { icon: 'codicon-edit', label: 'Edit SSH Config (this machine)', run: openSshConfig },
  ],
  terminals: [
    { icon: 'codicon-add', label: 'New Terminal', run: () => void createTerminal() },
    { icon: 'codicon-refresh', label: 'Refresh', run: () => void refreshTerminals() },
    { icon: 'codicon-settings-gear', label: 'Edit tmux.conf (applied profile)', run: () => void openTmuxConf() },
  ],
  sshPasswords: [
    { icon: 'codicon-refresh', label: 'Refresh', run: () => void refreshSshPasswords() },
  ],
  notifications: [
    { icon: 'codicon-eye', label: 'Show Notification Box', run: showNotifyWindow },
    { icon: 'codicon-check-all', label: 'Clear Inactive Notifications', run: clearInactiveNotices },
    { icon: 'codicon-clear-all', label: 'Clear All Notifications', run: clearNotices },
  ],
  plugins: [
    { icon: 'codicon-refresh', label: 'Reload Plugins', run: () => { void loadMarket(true); void loadPlugins(); } }, // 목록도 캐시를 건너뛰고 새로 읽는다
    { icon: 'codicon-settings-gear', label: 'Plugin Settings (Dev Folders)', run: openSettings },
  ],
};
const actions = computed(() => {
  if (workbench.activeViewlet === 'explorer' && activeSessionEmpty()) return [];
  return ACTIONS[workbench.activeViewlet] ?? [];
});

// 플로팅 탐색기는 카드를 섹션별로 나눈다 — 사이드바 자체는 투명한 세로 묶음이 되고 아크릴(.acrylic, Workbench 가
// 재질을 그린다)은 ExplorerView 의 각 카드가 쓴다. 제목 줄은 첫 카드(title 슬롯)로 들어간다. 다른 뷰·고정 모드는
// 종전대로 사이드바 한 장이 카드다 (ticket sidebar-ui-cleanup — 실험적으로 탐색기만, 다른 뷰는 후속)
const split = computed(() => !sideBarPinned() && workbench.activeViewlet === 'explorer');

// ---- 플로팅 사이드바는 포커스를 쥐고 있고, 포커스가 밖으로 나가거나 Esc 를 받으면 접힌다 (사용자 결정
// 2026-09-22 — floating-sidebar 의 "포커스 이동만으로는 안 접힘" 을 뒤집는다). 사이드바에서 열린 것(컨텍스트
// 메뉴·확인 창·Install 의 env 경고)은 안으로 친다. 고정 상태는 건드리지 않는다
const rootEl = ref<HTMLElement | null>(null);

/** 사이드바가 띄운 오버레이 — 포커스가 여기로 가도 "밖" 이 아니다 (GitAuthDialog 는 뷰 안이라 해당 없음) */
function spawnedOverlay(): boolean {
  return workbench.contextMenu.open || dialog.pending !== null || envAsk.pending !== null;
}

/** 사용자가 사이드바 안으로 포커스를 준 적이 있는가 — 잃을 포커스가 있어야 "벗어남" 이 성립한다.
 *  WHY: 첫 화면에서는 복원된 편집기 탭이 (모델 적재가 끝난 뒤, 늦게) 포커스를 가져간다. 이걸 이탈로 치면
 *  복원된 배치(sideBarVisible)가 눈앞에서 접히고 그대로 저장된다. 프로그램이 준 포커스는 무장으로 치지 않는다 */
let armed = false;

function onFocusIn(e: FocusEvent): void {
  if (sideBarPinned() || spawnedOverlay()) return;
  if (e.target instanceof Node && rootEl.value?.contains(e.target)) {
    armed = true;
    return;
  }
  if (!armed) return;
  hideFloatingSideBar();
}

/** WHY 버블 단계: 안쪽이 Esc 를 이미 썼으면 여기까지 오지 않거나(InlineNameInput 의 stopPropagation)
 *  defaultPrevented 로 걸러진다 — "별도 핸들링이 없을 때만 닫힌다" 가 그대로 성립한다 */
function onKeyDown(e: KeyboardEvent): void {
  if (e.key !== 'Escape' || e.defaultPrevented) return;
  if (sideBarPinned() || spawnedOverlay() || workbench.quickInput.open) return;
  hideFloatingSideBar();
}

// ---- 사이드바 안 단일 클릭으로 연 것(파일·diff·터미널 탭 등)은 사이드바 뒤에서 열리고 포커스는 사이드바에 남는다 — 떠 있는
// 채로 이어서 고를 수 있게 (사용자 요청 2026-10-07). 더블클릭·키보드로 연 것은 종전대로 편집기가 포커스를 가져가 접힌다 (VS Code
// 목록의 단일 클릭 preserveFocus 규칙). 판정은 editors 의 포커스 요청 한 곳(requestFocus)이 setFocusHold 로 묻는다
let clickedInside = false;

function onMouseDown(e: MouseEvent): void {
  if (spawnedOverlay()) return; // 사이드바가 띄운 메뉴·확인 창 안 클릭은 사이드바 안으로 친다
  clickedInside = e.detail < 2 && e.target instanceof Node && !!rootEl.value?.contains(e.target);
}

function onAnyKey(): void {
  clickedInside = false;
}

function holdsFocus(): boolean {
  return clickedInside && !sideBarPinned() && !!rootEl.value?.contains(document.activeElement);
}

/** 떠 있는 동안 포커스는 사이드바가 쥔다 — 뷰가 자기 입력에 이미 줬으면(SearchView) 그대로 둔다 */
async function focusSelf(): Promise<void> {
  if (sideBarPinned()) return;
  await nextTick();
  const root = rootEl.value;
  if (!root || root.contains(document.activeElement)) return;
  root.focus(); // focusin 이 동기로 뜨므로 무장 해제는 그 뒤에
  armed = false;
}

onMounted(() => {
  document.addEventListener('focusin', onFocusIn);
  document.addEventListener('keydown', onKeyDown);
  // 캡처 — 안쪽이 전파를 막아도 마지막 입력이 무엇이었는지는 알아야 한다
  document.addEventListener('mousedown', onMouseDown, true);
  document.addEventListener('keydown', onAnyKey, true);
  setFocusHold(holdsFocus);
  void focusSelf();
});
onBeforeUnmount(() => {
  document.removeEventListener('focusin', onFocusIn);
  document.removeEventListener('keydown', onKeyDown);
  document.removeEventListener('mousedown', onMouseDown, true);
  document.removeEventListener('keydown', onAnyKey, true);
  setFocusHold(() => false);
});
watch([() => workbench.activeViewlet, () => sideBarPinned()], () => void focusSelf());
</script>

<template>
  <div
    ref="rootEl"
    class="sidebar"
    :class="{ acrylic: !sideBarPinned() && !split, split }"
    tabindex="-1"
    :style="{ width: `${workbench.sideBarWidth}px` }"
  >
    <ExplorerView v-if="split" ref="viewRef" split>
      <template #title>
        <SideBarTitle :title="title" :actions="actions" />
      </template>
    </ExplorerView>
    <template v-else>
      <SideBarTitle :title="title" :actions="actions" />
      <div class="composite-content">
        <PluginView v-if="pluginViewlet" :key="pluginViewlet.viewletId" :plugin-id="pluginViewlet.pluginId" :view-id="pluginViewlet.view" where="sidebar" />
        <component :is="view" v-else ref="viewRef" />
      </div>
    </template>
  </div>
</template>

<style scoped>
.sidebar {
  display: flex;
  flex-direction: column;
  background: var(--vscode-sideBar-background);
  color: var(--vscode-sideBar-foreground);
  flex-shrink: 0;
  overflow: hidden;
  outline: none; /* 포커스를 쥐지만(tabindex -1) 링은 그리지 않는다 — 트리와 같은 처리 */
}
/* 카드 분리 모드 — 사이드바는 보이지 않는 묶음. 카드 바깥(카드 사이·아래 빈 공간)은 클릭이 편집기로 통과해
   플로팅 사이드바가 접히는 동작이 그대로 성립한다 */
.sidebar.split {
  background: transparent;
  overflow: visible;
  pointer-events: none;
}
.sidebar.split :deep(.acrylic) {
  pointer-events: auto;
}
.composite-content {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
</style>
