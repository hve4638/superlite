<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { openQuickInput, openContextMenu, hideFloatingSideBar } from '../model/workbench';
import { openFolderTab } from '../model/editors';
import { createTerminal } from '../model/terminal';
import { endEditorDrag, startNewTabDrag } from './editor/tabDnd';
import { DETACH_DX, DETACH_DY, insertIndexAt } from './dndUtil';
import StripScroll from './widgets/StripScroll.vue';
import TerminalBadge from './editor/TerminalBadge.vue';
import type { DotSpec } from '../notify/shared';
import { sessionDot } from '../model/notifyFeed';
import {
  inApp,
  appWindow,
  minimizeWindow,
  toggleMaximizeWindow,
  closeWindow,
  windowLabel,
  subWindow,
  subWindowLock,
  toggleSubWindowLock,
} from '../model/window';
import {
  sessions,
  sessionCtxOf,
  sessionsEnabled,
  activeSessionEmpty,
  activateSession,
  closeSession,
  addEmptySession,
  moveSession,
  renameSession,
  isRemoteEmpty,
  remoteHost,
  sessionLocation,
  withHost,
  multiWindow,
  detachSession,
  detachSessionNearby,
  requestSessionMove,
  moveSessionToWindow,
  listWindows,
  DND_SESSION,
  type SessionTab,
  loading,
} from '../model/sessions';

// 같은 이름(루트 basename)의 세션이 한 창에 여럿이면, rename 된 적 없는 탭들의 라벨을 전체 경로로
// 바꿔 구분한다 (2026-09-07 사용자 결정). 세그먼트가 많으면 가운데를 줄인다 (/a/.../c/d). 중복이
// 풀리면 basename 으로 돌아온다 — 라벨은 저장값이 아니라 계산값. rename 된 탭은 중복이어도 그대로
/** 세션 탭의 상태 점 — 그 세션 컨텍스트의 터미널 요약 (빈 세션·미로드는 null) */
function sessionTabDot(id: string): DotSpec | null {
  const at = sessionCtxOf(id);
  return at ? sessionDot(at) : null;
}

const labels = computed(() => {
  const byName = new Map<string, SessionTab[]>();
  for (const t of sessions.list) byName.set(sessionLabel(t), [...(byName.get(sessionLabel(t)) ?? []), t]);
  const out = new Map<string, string>();
  for (const tabs of byName.values()) {
    if (tabs.length < 2) continue;
    // 빈 세션(root null)은 경로가 없다 — 같은 라벨의 빈 탭 여럿은 구분 없이 수용
    for (const t of tabs) if (t.root !== null && !t.renamed) out.set(t.id, withHost(abbrevRoot(t.root), t.root));
  }
  return out;
});

/** 전체 경로 라벨용 축약 — 세그먼트 4개 초과면 앞 1개·뒤 2개만 (/a/.../c/d). root 는 native 경로라
 *  구분자가 OS 마다 다르고, 원격은 ssh://host 접두를 뗀 경로 */
const ABBREV_MAX_SEGS = 4;
function abbrevRoot(root: string): string {
  const path = root.replace(/^ssh:\/\/[^/]+/, '');
  const sep = path.includes('\\') ? '\\' : '/';
  const segs = path.split(sep).filter((s) => s !== '');
  const lead = path.startsWith(sep) ? sep : '';
  if (segs.length <= ABBREV_MAX_SEGS) return lead + segs.join(sep);
  return lead + [segs[0], '...', segs[segs.length - 2], segs[segs.length - 1]].join(sep);
}

/** 탭 라벨 — 이름은 워크스페이스 정보가 오면 채워진다: 그 전엔 빈 세션만 Welcome, 로드 중인
 *  세션은 공백. 원격 빈 세션(경로 없는 ssh://host)은 이름과 무관하게 "Welcome [host]" */
function sessionLabel(tab: SessionTab): string {
  if (isRemoteEmpty(tab.root)) return withHost('Welcome', tab.root ?? '');
  return tab.name || (tab.root === null ? 'Welcome' : '…');
}


// 세션 탭 hover 카드 (ticket session-tab-rounded-style) — 브라우저 툴팁 대신 탭 아래 둥근 카드: 굵은 제목(폴더 전체 경로)과
// 세부 한 줄(폴더가 있는 곳 — 상태 표시줄 연결 항목과 같은 이름, 원격이면 접속 모드). body 로 Teleport 해 스트립 스크롤 영역에 잘리지 않는다
const HOVER_DELAY = 500;
const hover = ref<{ id: string; left: number; top: number } | null>(null);
let hoverTimer = 0;

function onTabEnter(e: MouseEvent, tab: SessionTab): void {
  window.clearTimeout(hoverTimer);
  const el = e.currentTarget as HTMLElement;
  hoverTimer = window.setTimeout(() => {
    if (dragging.value || renamingId.value === tab.id) return;
    const r = el.getBoundingClientRect();
    hover.value = { id: tab.id, left: r.left, top: r.bottom + 4 };
  }, HOVER_DELAY);
}

function hideHover(): void {
  window.clearTimeout(hoverTimer);
  hover.value = null;
}

const MODE_LABEL = { full: 'Full', lite: 'Lite', minimal: 'Minimal' } as const;
const LOCATION_ICON = { local: 'codicon-vm', server: 'codicon-server', ssh: 'codicon-remote', none: 'codicon-home' } as const;

const hoverCard = computed(() => {
  const tab = sessions.list.find((t) => t.id === hover.value?.id);
  if (!tab) return null;
  const loc = sessionLocation(tab.id);
  const host = tab.root === null ? null : remoteHost(tab.root);
  // 원격은 host:경로 (원격 빈 세션은 홈을 탐색하므로 ~)
  const title = tab.root === null ? sessionLabel(tab) : host === null ? tab.root : `${host}:${tab.root.replace(/^ssh:\/\/[^/]+/, '') || '~'}`;
  const conn = sessionCtxOf(tab.id)?.watch.connection;
  const mode = host !== null && conn?.attached ? MODE_LABEL[conn.mode] : null;
  return { title, icon: LOCATION_ICON[loc.kind], label: loc.label, mode };
});

/** 드롭다운의 'Open Folder...' — 경로 입력 퀵인풋 (앱·웹 공통. OS 다이얼로그는
 *  퀵인풋에서 Ctrl+O 한 번 더). + 자체는 빈 탭을 만든다 — 폴더 열기는 시작 페이지 또는 이 드롭다운에서 */
function openFolderEntry(): void {
  openQuickInput('folder');
}

/** + 옆 드롭다운(Windows Terminal 의 v) — 열기 방식이 늘면 여기로 */
function openAddMenu(e: MouseEvent): void {
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  openContextMenu(r.left, r.bottom + 4, [{ label: 'Open Folder...', icon: 'folder', run: openFolderEntry }]);
}

// 세션 탭 드래그 순서 이동 — 세션 탭끼리만 오가는 로컬 상태 (에디터 탭 DnD 와 무관).
// dropIndex 는 표시 목록 기준 삽입 인덱스 — 삽입선 표시와 드롭 위치에 쓴다.
// foreign = 다른 창에서 끌고 온 세션 탭 (dragover 중엔 dataTransfer 타입만 읽을 수 있다 —
// 데이터는 drop 에서). 삽입선은 둘 다 같은 규칙으로 그린다
const dragId = ref<string | null>(null);
const dropIndex = ref<number | null>(null);
const foreign = ref(false);
const dragging = computed(() => dragId.value !== null || foreign.value);

// 서브 창의 스트립은 메인 것을 비추는 전환 전용 — 세션을 받지도(드롭) 내보내지도(드래그) 않는다
function isForeign(e: DragEvent): boolean {
  return dragId.value === null && multiWindow() && !subWindow && (e.dataTransfer?.types.includes(DND_SESSION) ?? false);
}

function onTabDragStart(e: DragEvent, tab: SessionTab): void {
  hideHover();
  // setData 는 Firefox 의 드래그 시작 요건 — 실제 식별은 dragId 로 한다
  e.dataTransfer?.setData('text/plain', tab.id);
  // 다른 창의 탭 스트립이 출처를 알 수 있게 — 창 label + 세션 id
  if (multiWindow()) e.dataTransfer?.setData(DND_SESSION, JSON.stringify({ window: windowLabel, id: tab.id }));
  if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
  dragId.value = tab.id;
}

// 탭 위 드래그 — 좌/우 절반 기준으로 삽입 지점 결정 (에디터 탭과 같은 규칙)
function onTabDragOver(e: DragEvent, i: number): void {
  if (isForeign(e)) foreign.value = true;
  if (!dragging.value) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
  dropIndex.value = insertIndexAt(e, i);
}

// 탭 사이 틈 — 탭 위에서 정한 삽입 지점을 유지한 채 드롭만 허용한다 (다른 창 탭은 끝에)
function onStripDragOver(e: DragEvent): void {
  if (isForeign(e)) {
    foreign.value = true;
    dropIndex.value ??= sessions.list.length;
  }
  if (!dragging.value) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
}

function onStripDrop(e: DragEvent): void {
  if (!dragging.value) return;
  e.preventDefault();
  if (dragId.value !== null) {
    if (dropIndex.value !== null) moveSession(dragId.value, dropIndex.value);
  } else {
    // 다른 창의 세션 탭 병합 — 상태는 출처 창에 있으니 이동을 요청한다 (핸드오프는 출처가 만든다)
    const raw = e.dataTransfer?.getData(DND_SESSION);
    if (raw) {
      const data = JSON.parse(raw) as { window: string; id: string };
      if (data.window !== windowLabel) requestSessionMove(data.window, data.id, dropIndex.value ?? sessions.list.length);
    }
  }
  endTabDrag();
}

// 스트립이 넘치면 활성 탭이 보이도록 스크롤 (ticket tab-strip-overflow) — 렌더 뒤에
const strip = ref<InstanceType<typeof StripScroll> | null>(null);
watch(() => sessions.activeId, () => void nextTick(() => strip.value?.reveal('.session-tab.active')), { immediate: true });

/** 타이틀바 루트 — 세션 탭 분리 판정의 기준 영역 */
const titlebarEl = ref<HTMLElement | null>(null);

// 출처 창의 dragend — 아무 드롭 존도 받지 않았고(dropEffect none) 포인터가 타이틀바(헤더) 밖이면
// 새 창으로 분리 (ticket session-tab-detach-header: 창 밖까지 갈 필요 없이 에디터 영역 위에
// 놓아도 분리 — 창 밖은 헤더 밖에 포함된다). 다른 창의 스트립이 받았으면 dropEffect 가
// move 라 여기 오지 않고 그쪽이 이동을 요청해 온다.
// WHY: HTML5 DnD 는 "밖에 놓았다"는 이벤트가 없다 — dragend 좌표로 판정한다. Esc 취소도
//      dragend 좌표가 마지막 포인터 위치라 헤더 밖이면 분리된다 (드래그 중 키 이벤트는 페이지에
//      오지 않아 구분 불가) — 헤더 안으로 되돌려 놓으면 취소.
function pointerOutsideHeader(e: DragEvent): boolean {
  const r = titlebarEl.value?.getBoundingClientRect();
  if (!r) return false;
  return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
}

function onTabDragEnd(e: DragEvent): void {
  const id = dragId.value;
  if (id !== null && multiWindow() && e.dataTransfer?.dropEffect === 'none' && pointerOutsideHeader(e)) {
    detachSession(id, e.screenX - DETACH_DX, e.screenY - DETACH_DY);
  }
  endTabDrag();
}

function endTabDrag(): void {
  dragId.value = null;
  dropIndex.value = null;
  foreign.value = false;
}

// 대상 창에는 dragend 가 오지 않는다 — 다른 창의 탭이 스트립을 벗어나면 여기서 foreign 을
// 풀어야 이후 무관한 드래그를 삼키지 않는다. 자식 요소 사이 이동은 leave 가 아니다
function onStripDragLeave(e: DragEvent): void {
  if ((e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) return;
  dropIndex.value = null;
  foreign.value = false;
}

/** 세션 탭 우클릭 — 창 이동 메뉴 (앱 전용). 창 간 DnD 가 안 되는 환경의 대체 경로이기도 하다 */
function onTabContextMenu(e: MouseEvent, tab: SessionTab): void {
  if (!multiWindow() || subWindow) return; // 웹은 브라우저 기본 메뉴 그대로, 서브 창은 이동 없음
  e.preventDefault();
  void listWindows().then((wins) => {
    const others = wins.filter((w) => w.label !== windowLabel);
    openContextMenu(e.clientX, e.clientY, [
      { label: 'Move to New Window', icon: 'window', run: () => detachSessionNearby(tab.id) },
      ...(others.length ? [{ separator: true }] : []),
      ...others.map((w) => ({ label: `Move to Window "${w.title}"`, icon: 'window', run: () => moveSessionToWindow(tab.id, w.label) })),
    ]);
  });
}

// 탭 더블클릭 rename — 인라인 input 으로 교체, Enter/blur 확정·Esc 취소
const renamingId = ref<string | null>(null);
const renameValue = ref('');

function startRename(tab: SessionTab): void {
  hideHover();
  renamingId.value = tab.id;
  renameValue.value = tab.name;
  void nextTick(() => {
    const el = document.querySelector<HTMLInputElement>('.session-rename');
    el?.focus();
    el?.select();
  });
}

function commitRename(): void {
  if (renamingId.value === null) return;
  renameSession(renamingId.value, renameValue.value);
  renamingId.value = null;
}

/** 타이틀바 새 탭 아이콘 드래그 — setData 는 Firefox 의 드래그 시작 요건, 식별은 tabDnd 모듈 상태 */
function onNewTabDragStart(e: DragEvent, kind: 'new-folder' | 'new-terminal'): void {
  e.dataTransfer?.setData('text/plain', kind);
  // 드롭 존이 dropEffect 를 move 로 세우므로 허용 효과도 move — 어긋나면 브라우저가 drop 을 내지 않는다
  if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
  startNewTabDrag(kind);
}

// 제목 줄 빈 곳(창 끌기 영역)을 누르면 플로팅 사이드바를 접는다 — 편집기 영역(Workbench 의 .main-slot)과 같은 "사이드바 밖
// 클릭". WHY mousedown: 앱은 이 자리의 mousedown 에서 창 끌기를 시작해(Tauri drag.js) click 이 오지 않는다 — 창을 끌어도 접힌다.
// 판정은 drag.js 와 같게 target 자신이 끌기 영역일 때만 (세션 탭·버튼은 제외). 리스너는 요소에 붙어 drag.js(document)보다 먼저 돈다
function onTitleBarDown(e: MouseEvent): void {
  if (e.button === 0 && e.target instanceof HTMLElement && e.target.hasAttribute('data-tauri-drag-region')) hideFloatingSideBar();
}
</script>

<template>
  <!-- data-tauri-drag-region 은 이벤트 target 에만 적용된다 — 드래그할 빈 영역마다 직접 붙인다 -->
  <div ref="titlebarEl" class="titlebar" data-tauri-drag-region @mousedown="onTitleBarDown">
    <!-- 좌측정렬 워크스페이스 세션 탭 (decision/workspace-session-tabs.md, Windows Terminal 참조)
         — 탭 밖 여백은 드래그 영역. 웹에서도 그린다 (mock 만 제외) -->
    <div class="titlebar-tabs" data-tauri-drag-region>
      <!-- 앱 아이콘 — 기능 없는 장식, 창 끌기 영역 (서브 창도 같은 자리). favicon 에서 파란 배경만 뺀
           변형(잔상·정사면체) — 타이틀바 위에 배경 사각형이 있으면 버튼처럼 보인다 (2026-09-08 사용자 선택) -->
      <img class="app-icon" src="/strip-icon.svg" alt="" draggable="false" data-tauri-drag-region />
      <div
        v-if="sessionsEnabled() && sessions.list.length"
        class="session-tabs"
        data-tauri-drag-region
        @wheel.passive="hideHover()"
        @dragover="onStripDragOver"
        @dragleave="onStripDragLeave($event)"
        @drop="onStripDrop"
      >
        <!-- 탭 목록만 스크롤 영역 — +·v 는 밖에 고정 (넘쳐도 항상 보인다) -->
        <StripScroll ref="strip" class="session-strip" drag-region>
          <div
            v-for="(tab, i) in sessions.list"
            :key="tab.id"
            class="session-tab"
            :class="{
              active: tab.id === sessions.activeId,
              'drop-before': dragging && dropIndex === i,
              'drop-after': dragging && dropIndex === i + 1 && i === sessions.list.length - 1,
            }"
            :draggable="renamingId !== tab.id && !subWindow"
            @dragstart="onTabDragStart($event, tab)"
            @dragend="onTabDragEnd($event)"
            @dragover="onTabDragOver($event, i)"
            @mouseenter="onTabEnter($event, tab)"
            @mouseleave="hideHover()"
            @mousedown="hideHover()"
            @click="activateSession(tab.id)"
            @contextmenu="onTabContextMenu($event, tab)"
            @dblclick="subWindow || startRename(tab)"
            @mousedown.middle.prevent="subWindow || closeSession(tab.id)"
          >
            <input
              v-if="renamingId === tab.id"
              v-model="renameValue"
              class="session-rename"
              @keydown.enter="commitRename()"
              @keydown.esc="renamingId = null"
              @blur="commitRename()"
              @click.stop
              @dblclick.stop
              @mousedown.stop
            />
            <template v-else>
              <!-- 세션의 터미널 상태 요약 점 (ticket agent-hooks-status) — 노랑/초록 반반, 닫기 요청만 있으면 빨강.
                   이름 앞: 오른쪽 끝은 hover 때 X 가 겹쳐 그려지는 자리라 가려지지 않게 -->
              <TerminalBadge :dot="sessionTabDot(tab.id)" />
              <!-- 이름은 워크스페이스 정보가 오면 채워진다 — 그 전엔 빈 세션(시작 페이지 탭)만 Welcome, 로드 중인 세션은 공백 -->
              <span class="session-name">{{ labels.get(tab.id) ?? sessionLabel(tab) }}</span>
            </template>
            <!-- 로딩 스피너 — 초기 로드(ctx.init) 중, 탭 오른쪽 끝 (hover 때는 X 가 위에 겹친다). 통로가 이미 있으면 상태바 단계가
                 안 보이므로 로드 완료의 유일한 시각 신호다 -->
            <span v-if="loading.has(tab.id)" class="session-loading codicon codicon-loading codicon-modifier-spin" />
            <!-- 서브 창은 전환만 — 닫기·+·이름·이동은 메인 창에서 (2026-09-08 사용자 결정).
                 X 는 자리를 차지하지 않고 탭 오른쪽 끝에 겹쳐 뜬다 — 래퍼의 탭 배경색 그라데이션이 이름 끝을 가린다 (사용자 요청 2026-11-17) -->
            <span v-if="!subWindow" class="session-close-wrap">
              <span class="session-close codicon codicon-close" @click.stop="closeSession(tab.id)" />
            </span>
          </div>
        </StripScroll>
        <Teleport to="body">
          <div v-if="hover && hoverCard" class="session-hovercard" data-overlay :style="{ left: `${hover.left}px`, top: `${hover.top}px` }">
            <div class="session-hovercard-title">{{ hoverCard.title }}</div>
            <div class="session-hovercard-detail">
              <span class="codicon" :class="hoverCard.icon" />
              <span>{{ hoverCard.label }}</span>
              <span v-if="hoverCard.mode" class="session-hovercard-mode" :class="{ minimal: hoverCard.mode === 'Minimal' }">{{ hoverCard.mode }}</span>
            </div>
          </div>
        </Teleport>
        <!-- 탭 끝의 + = 빈 세션 탭 (시작 페이지에서 폴더 열기로 잇는다),
             옆의 v = 열기 방식 드롭다운 (Windows Terminal 구성) -->
        <span
          v-if="!subWindow"
          class="session-add codicon codicon-add"
          title="New Session"
          @click="addEmptySession()"
        />
        <span
          v-if="!subWindow"
          class="session-add session-add-menu codicon codicon-chevron-down"
          title="Open Options"
          @click="openAddMenu($event)"
        />
      </div>
    </div>
    <div class="titlebar-right" data-tauri-drag-region>
      <!-- 활성 그룹에 새 폴더 탭(워크스페이스 루트)·새 터미널 — 전역 동작이라 탭바가 아니라 여기
           (탭이 없는 그룹에서도 보인다). 빈 세션은 백엔드가 없어 숨긴다 -->
      <template v-if="!activeSessionEmpty()">
        <!-- 끌어서 놓는 자리(탭 사이·그룹·가장자리 분할)에 만들 수도 있다 — 드롭은 탭바·그룹 본문 드롭 존 -->
        <span
          class="codicon codicon-folder global-action"
          title="Open Folder Tab"
          draggable="true"
          @click="openFolderTab('')"
          @dragstart="onNewTabDragStart($event, 'new-folder')"
          @dragend="endEditorDrag()"
        />
        <span
          class="codicon codicon-terminal global-action"
          title="New Terminal (Ctrl+Shift+`)"
          draggable="true"
          @click="createTerminal()"
          @dragstart="onNewTabDragStart($event, 'new-terminal')"
          @dragend="endEditorDrag()"
        />
      </template>
      <!-- 서브 창 잠금 — 잠그면 탭이 모두 빠져도 창이 닫히지 않는다 (그룹 잠금의 창 판, 사용자 요청 2026-10-17) -->
      <span
        v-if="subWindow"
        class="codicon global-action"
        :class="subWindowLock.locked ? 'codicon-lock' : 'codicon-unlock'"
        :title="subWindowLock.locked ? 'Unlock Window' : 'Lock Window (keeps it open when empty)'"
        @click="toggleSubWindowLock()"
      />
    </div>
    <div v-if="inApp" class="window-controls">
      <div
        class="window-control codicon codicon-chrome-minimize"
        @click="minimizeWindow()"
      />
      <div
        class="window-control codicon"
        :class="appWindow.maximized ? 'codicon-chrome-restore' : 'codicon-chrome-maximize'"
        @click="toggleMaximizeWindow()"
      />
      <div
        class="window-control window-control-close codicon codicon-chrome-close"
        @click="closeWindow()"
      />
    </div>
  </div>
</template>

<style scoped>
/* 제목 줄은 아래(액티비티바·편집기 탭바, 같은 #181818)보다 한 단계 어둡게 + 아래 1px 선으로 구분한다 (ticket session-tab-rounded-style,
   사용자 선택 2026-11-20). tokens.css 는 생성 파일이라 여기서 덮는다 — 탭 배경·스트립 페이드도 이 값을 쓴다 */
.titlebar {
  --titlebar-bg: color-mix(in srgb, #000 17%, var(--vscode-titleBar-activeBackground));
  position: relative;
  display: flex;
  align-items: stretch;
  height: 35px;
  border-bottom: 1px solid var(--vscode-titleBar-border);
  background: var(--titlebar-bg);
  color: var(--vscode-titleBar-activeForeground);
  flex-shrink: 0;
}
.titlebar-tabs {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: flex-start;
  min-width: 0;
}
.app-icon {
  width: 18px;
  height: 18px;
  margin: 0 8px 0 10px;
  flex-shrink: 0;
  -webkit-user-drag: none;
  user-select: none;
}
.session-tabs {
  display: flex;
  align-items: center;
  height: 100%;
  min-width: 0;
  max-width: 100%;
}
/* 탭 목록 스크롤 영역 — 공간이 남으면 내용 폭, 모자라면 줄어들며 스크롤. 페이드는 타이틀바 배경색 */
.session-strip {
  flex: 0 1 auto;
  height: 100%;
  --strip-bg: var(--titlebar-bg);
}
.session-strip :deep(.strip-content) {
  align-items: center;
  gap: 2px;
  padding: 0 2px; /* 첫·끝 탭의 삽입선(-2px)이 스크롤 영역에 잘리지 않게 */
}
/* 탭 배경색 — 탭 몸통과 X 뒤 그라데이션이 같은 값을 쓴다. 등록해야 색으로 전이된다 (둘이 함께 바뀐다) */
@property --tab-bg {
  syntax: '<color>';
  inherits: true;
  initial-value: transparent;
}
/* A 시안 (ticket session-tab-rounded-style, 사용자 선택 2026-11-18 — B 캡슐에서 바꿈) — 제목 줄 안에 떠 있는 모서리 8px 알약,
   활성만 채움·비활성은 글자만, 탭 사이 경계선 없음. 아이콘 없음 */
.session-tab {
  --tab-bg: var(--titlebar-bg);
  position: relative;
  z-index: 0; /* 쌓임 맥락 — 아래 ::before 히트 띠를 탭 내용(상태 점 툴팁·이름 입력) 밑에 깐다 */
  flex-shrink: 0;
  display: flex;
  align-items: center;
  height: 27px;
  min-width: 110px;
  padding: 0 10px;
  border-radius: 8px;
  font-size: 12px;
  cursor: default; /* 탭 몸통은 pointer 로 바뀌지 않는다 — 버튼(x·+·v)만 pointer */
  white-space: nowrap;
  color: var(--vscode-titleBar-inactiveForeground);
  background: var(--tab-bg);
  transition: --tab-bg 0.12s, color 0.12s;
}
/* 보이지 않는 히트 띠 — hover·클릭 범위를 알약 위아래로 제목 줄 전체 높이까지 늘린다 (ticket session-tab-hit-area, 사용자 선택 2026-11-21).
   -3.5px = (제목 줄 안쪽 34px − 탭 27px) / 2. 그 자리의 창 끌기 영역은 탭이 받는다 — 끌기는 탭 사이 틈·아이콘·빈 곳에 남는다 */
.session-tab::before {
  content: '';
  position: absolute;
  top: -3.5px;
  bottom: -3.5px;
  left: 0;
  right: 0;
  z-index: -1;
}
.session-tab:hover {
  --tab-bg: color-mix(in srgb, var(--vscode-titleBar-activeForeground) 6%, var(--titlebar-bg));
  color: var(--vscode-titleBar-activeForeground);
}
.session-tab.active {
  --tab-bg: color-mix(in srgb, var(--vscode-titleBar-activeForeground) 11%, var(--titlebar-bg));
  color: var(--vscode-titleBar-activeForeground);
}
/* 상태 점은 이름 앞 — TerminalBadge 기본 margin-left 대신 오른쪽 간격 */
.session-tab :deep(.term-badge) {
  margin: 0 6px 0 0;
}
/* 탭 드래그 삽입선 — 탭 사이 틈(2px)을 채우는 세로 막대 */
.session-tab.drop-before::after,
.session-tab.drop-after::after {
  content: '';
  position: absolute;
  top: 3px;
  bottom: 3px;
  width: 2px;
  border-radius: 1px;
  background: var(--vscode-focusBorder);
  pointer-events: none;
}
.session-tab.drop-before::after {
  left: -2px;
}
.session-tab.drop-after::after {
  right: -2px;
}
/* X — 자리를 차지하지 않고 오른쪽 끝에 겹친다. 래퍼가 투명→탭 배경 그라데이션으로 이름 끝을 가린다.
   평소엔 투명, hover 때만 서서히 나타난다 — 활성 탭도 같다 (늘 보이면 이름 끝이 늘 가려진다, 사용자 지적 2026-11-18) */
.session-close-wrap {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  display: flex;
  align-items: center;
  padding: 0 3px 0 14px;
  border-radius: 0 8px 8px 0;
  background: linear-gradient(to right, transparent, var(--tab-bg) 12px);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.12s;
}
.session-tab:hover .session-close-wrap {
  opacity: 1;
}
/* 후행 셀렉터 — codicon.css 의 (0,2,0) 규칙이 display 를 덮는다 (창 제어 버튼과 같은 사유) */
.session-tab .session-close {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 20px;
  font-size: 14px;
  border-radius: 5px;
  cursor: pointer;
}
.session-tab:hover .session-close {
  pointer-events: auto;
}
.session-close:hover {
  background: var(--vscode-toolbar-hoverBackground);
}
.session-rename {
  flex: 1;
  min-width: 60px;
  height: 20px;
  padding: 0 4px;
  border: 1px solid var(--vscode-focusBorder);
  border-radius: 4px;
  background: var(--vscode-editor-background);
  color: var(--vscode-titleBar-activeForeground);
  font-size: 12px;
  outline: none;
}
.session-tab .session-loading {
  margin-left: auto;
  padding-left: 6px;
  display: flex;
  align-items: center;
  font-size: 14px;
}
.titlebar-tabs .session-add {
  align-self: center;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0; /* 넘칠 때 줄어드는 쪽은 탭 목록(StripScroll) */
  width: 28px; /* 가로로 넓은 히트 영역 */
  height: 24px;
  margin-left: 6px; /* 마지막 탭과의 간격 */
  font-size: 14px;
  border-radius: 6px;
  cursor: pointer;
}
.session-add:hover {
  background: var(--vscode-toolbar-hoverBackground);
}
.session-add-menu {
  margin-left: 2px;
  font-size: 12px;
}
/* hover 카드 — body 로 Teleport (fixed) */
.session-hovercard {
  position: fixed;
  z-index: 1000;
  min-width: 240px;
  max-width: min(520px, calc(100vw - 16px));
  padding: 9px 14px 10px;
  border: 1px solid var(--vscode-editorHoverWidget-border);
  border-radius: 12px;
  background: var(--vscode-editorHoverWidget-background);
  color: var(--vscode-editorHoverWidget-foreground);
  box-shadow: 0 6px 20px var(--vscode-widget-shadow);
  pointer-events: none;
  animation: session-hovercard-in 0.12s ease-out;
}
@keyframes session-hovercard-in {
  from {
    opacity: 0;
    transform: translateY(-2px);
  }
}
.session-hovercard-title {
  font-size: 13px;
  font-weight: 600;
  word-break: break-all;
}
.session-hovercard-detail {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 4px;
  font-size: 12px;
  color: var(--vscode-descriptionForeground);
}
.session-hovercard-mode {
  padding: 0 6px;
  border-radius: 8px;
  background: var(--vscode-badge-background);
  color: var(--vscode-badge-foreground);
  font-size: 11px;
}
/* Minimal 은 기능이 줄어든 접속이라 눈에 띄게 */
.session-hovercard-mode.minimal {
  background: color-mix(in srgb, var(--vscode-charts-yellow) 25%, transparent);
  color: var(--vscode-charts-yellow);
}
.titlebar-right {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 3px;
  padding: 0 8px;
  flex-shrink: 0;
}
.global-action {
  font-size: 16px;
  padding: 4px;
  border-radius: 5px;
  cursor: pointer;
}
.global-action:hover {
  background: var(--vscode-toolbar-hoverBackground);
}
.window-controls {
  display: flex;
  flex-shrink: 0;
}
/* WHY: 후행 셀렉터 — codicon.css 의 .codicon[class*='codicon-'] (0,2,0) 이 display 를
   inline-block 으로 덮어 글리프가 35px 상자의 위에 붙었다 (Windows 에서 -ㅁx 가 위로 치우침) */
.window-controls .window-control {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 46px;
  font-size: 16px;
}
.window-control:hover {
  background: var(--vscode-toolbar-hoverBackground);
}
/* VS Code 도 창 닫기 hover 색은 토큰 없이 고정값이다 (workbench 하드코드) */
.window-control-close:hover {
  background: rgba(232, 17, 35, 0.9);
  color: #ffffff;
}
</style>
