import { reactive } from '@vue/reactivity';
import type { ThinBackend } from '../backend/types';
import { ctx, viewOf } from './ctx';
import { subWindow } from './window';

/** 뷰릿 id — 내장 여섯 + 플러그인 사이드바(`plugin:<pluginId>/<id>`, ticket plugin-views 의 sidebar.register) */
export type ViewletId = 'explorer' | 'search' | 'scm' | 'remote' | 'terminals' | 'plugins' | 'sshPasswords' | 'notifications' | `plugin:${string}`;
/** 퀵인풋 모드 — 파일 퀵오픈 / 커맨드 팔레트 / 폴더 경로 입력 */
export type QuickInputMode = 'files' | 'commands' | 'folder';

/** 창 이동 핸드오프의 레이아웃 몫 — 부위 크기·표시 여부만 (오버레이는 나르지 않는다) */
export interface WorkbenchSnapshot {
  sideBarVisible: boolean;
  /** 고정(pin) — 참이면 사이드바가 편집기와 가로 자리를 나눠 쓰고, 거짓(기본)이면 편집기 위에 떠 있다 (ticket floating-sidebar) */
  sideBarPinned: boolean;
  sideBarWidth: number;
  activeViewlet: ViewletId;
}

export interface ContextMenuItem {
  label?: string;
  keybinding?: string;
  /** 메뉴가 열린 동안 이 키(소문자 한 글자)를 누르면 실행 — 라벨의 "(H)" 같은 니모닉 */
  key?: string;
  separator?: boolean;
  enabled?: boolean;
  /** 체크 표시 — true 면 체크 아이콘, false 면 같은 폭의 빈 자리(같은 메뉴 안 정렬), undefined 면 자리 없음 */
  checked?: boolean;
  run?: () => void;
  /** 색 견본 한 줄 — label 대신 네모 칸들을 그린다. 누르면 그 run 뒤 메뉴가 닫힌다 (ticket sticky-memo 메모 색) */
  swatches?: { color: string; title: string; checked?: boolean; run: () => void }[];
  /** 하위 메뉴 — 마우스를 올리거나 누르면 옆에 펼친다 (한 단계만). 이 항목의 run 은 쓰지 않는다 */
  submenu?: ContextMenuItem[];
  /** 항목 앞 아이콘 — codicon 이름(codicon- 접두사 없이)이나 ContextMenu 가 직접 그리는 scissors·clipboard.
   *  checked 가 있는 항목은 그 자리에 체크를 그리므로 쓰지 않는다. 설정 contextMenu.icons 가 꺼지면 그리지 않는다 (ticket context-menu-icons) */
  icon?: string;
}

/**
 * 세션별 워크벤치 셸(레이아웃) 모듈. 부위별 크기·표시 여부와 전역 오버레이(퀵인풋,
 * 컨텍스트 메뉴). 콘텐츠(에디터/트리/검색 등)는 각자의 모델이 가진다.
 * 세션마다 인스턴스 — 탭이 각자의 사이드바·패널 배치를 기억한다 (VS Code 창 단위와 동일 감각).
 */
export function createWorkbench(backend: ThinBackend) {
  const workbench = reactive({
    workspaceName: '',
    /** 루트 절대 경로 — OS 드롭 경로 상대화용 (와이어 계약의 path 는 전부 이 기준 상대) */
    rootPath: '',

    // 기본은 닫힘 — 새 세션(시작 페이지 포함)은 사이드바 없이 뜬다 (사용자 결정 2026-09-23).
    // 고정해 둔 워크스페이스는 applyWorkspaceState 가 다시 편다 (고정은 레이아웃의 일부라서)
    sideBarVisible: false,
    sideBarPinned: false,
    sideBarWidth: 300,
    activeViewlet: 'explorer' as ViewletId,

    quickInput: {
      open: false,
      mode: 'files' as QuickInputMode,
    },

    contextMenu: {
      open: false,
      x: 0,
      y: 0,
      items: [] as ContextMenuItem[],
    },
  });

  async function initWorkbench(): Promise<void> {
    const info = await backend.workspace();
    workbench.workspaceName = info.name;
    workbench.rootPath = info.rootPath;
  }

  function toggleSideBar(): void {
    workbench.sideBarVisible = !workbench.sideBarVisible;
  }

  function toggleSideBarPinned(): void {
    workbench.sideBarPinned = !workbench.sideBarPinned;
  }

  /**
   * 뷰렛 표시. toggle=true(activity bar 클릭)면 이미 활성인 뷰렛은 사이드바를 접는다.
   * WHY: 키보드(Ctrl+Shift+F 등)는 VS Code 에서 접기가 아니라 뷰 포커스다 — toggle 은 클릭 전용.
   */
  function showViewlet(id: ViewletId, toggle = false): void {
    if (toggle && workbench.sideBarVisible && workbench.activeViewlet === id) {
      workbench.sideBarVisible = false;
      return;
    }
    workbench.activeViewlet = id;
    workbench.sideBarVisible = true;
  }

  function openQuickInput(mode: QuickInputMode): void {
    workbench.quickInput.open = true;
    workbench.quickInput.mode = mode;
  }

  function closeQuickInput(): void {
    workbench.quickInput.open = false;
  }

  function openContextMenu(x: number, y: number, items: ContextMenuItem[]): void {
    workbench.contextMenu.open = true;
    workbench.contextMenu.x = x;
    workbench.contextMenu.y = y;
    workbench.contextMenu.items = items;
  }

  function closeContextMenu(): void {
    workbench.contextMenu.open = false;
  }

  function snapshot(): WorkbenchSnapshot {
    const { sideBarVisible, sideBarPinned, sideBarWidth, activeViewlet } = workbench;
    return { sideBarVisible, sideBarPinned, sideBarWidth, activeViewlet };
  }

  function restore(s: WorkbenchSnapshot): void {
    Object.assign(workbench, s);
  }

  return {
    workbench, initWorkbench, toggleSideBar, toggleSideBarPinned, showViewlet,
    openQuickInput, closeQuickInput, openContextMenu, closeContextMenu, snapshot, restore,
  };
}

// ---- 활성 세션 전달 shim

export const workbench = viewOf(() => ctx().workbench.workbench);

// 서브 창에는 사이드바·액티비티바가 없다 — 그리지 않고, 사이드바를 여는 명령(Ctrl+B·Ctrl+Shift+E·F·G·Show Plugins 등)도
// 무동작이다 (ticket sub-window-sidebar-remove, 사용자 결정 2026-10-16 — 메인 창으로 넘기기는 기각). 세션의 사이드바 상태는
// 건드리지 않아 핸드오프로 메인 창에 돌아가도 그대로다

/** 이 창에서 사이드바를 그리는가 — 메인 창은 활성 세션 상태, 서브 창은 늘 거짓 */
export function sideBarShown(): boolean {
  return !subWindow && workbench.sideBarVisible;
}

/** 사이드바 고정 여부 — 활성 세션 상태. 거짓이면 플로팅 (ticket floating-sidebar) */
export function sideBarPinned(): boolean {
  return workbench.sideBarPinned;
}

export function toggleSideBarPinned(): void {
  ctx().workbench.toggleSideBarPinned();
}

/** 플로팅 사이드바 접기 — 사이드바 밖(편집기 영역) 클릭 때. 고정 상태·서브 창이면 무동작 */
export function hideFloatingSideBar(): void {
  if (subWindow || sideBarPinned()) return;
  ctx().workbench.workbench.sideBarVisible = false;
}

/** 액티비티바 — 메인 창은 늘 그린다 (사이드바를 접어도 남는다, VS Code 동일). 서브 창은 그리지 않는다 */
export function activityBarShown(): boolean {
  return !subWindow;
}

export function toggleSideBar(): void {
  if (!subWindow) ctx().workbench.toggleSideBar();
}

export function showViewlet(id: ViewletId, toggle = false): void {
  if (!subWindow) ctx().workbench.showViewlet(id, toggle);
}
export const openQuickInput = (mode: QuickInputMode): void =>
  ctx().workbench.openQuickInput(mode);
export const closeQuickInput = (): void => ctx().workbench.closeQuickInput();
export const openContextMenu = (x: number, y: number, items: ContextMenuItem[]): void =>
  ctx().workbench.openContextMenu(x, y, items);
export const closeContextMenu = (): void => ctx().workbench.closeContextMenu();
