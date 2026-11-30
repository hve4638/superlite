import { reactive } from '@vue/reactivity';
import { openQuickInput, showViewlet, toggleSideBar } from './workbench';
import { openFolderDialog } from './host';
import { toggleCardBar, reopenClosedEditor, saveActive, splitGroup, toggleGroupLock, activeGroup, activeTab, activeLeaf, openHex, toggleHtmlPreview, swapCompare, isHtml, isMarkdown, isSlview, openFile, openUrl, openBrowser, openSettings, toggleWordWrap, stepEditorZoom, setEditorZoom, setActiveTab, setActiveCard, urlDiag, toggleEditorEditContext } from './editors';
import {
  createScratchTerminal,
  createTerminal,
  imeDiag,
  imeDiagFile,
  imeMarks,
  imeRefocusEnabled,
  pushImeDiag,
  setImeRefocusEnabled,
  togglePanel,
  toggleTerminal,
} from './terminal';
import { removeLegacyAgentHooks } from './agent';
import { openRequestRules, openSettingsJson, openSshConfig, openTmuxConf } from './configfiles';
import { showAllDownloads } from './downloads';
import { refreshScm } from './scm';
import { activeSessionEmpty, cycleSession, sessionsEnabled } from './sessions';
import { connection } from './watch';
import { imeProbe, inApp, reloadWindow, setImeRefocus, zoomWindow } from './window';
import { showAbout } from './version';
import { toggleVimMode, vimAvailable } from './nvim';
import { forwardSupported } from './forward';
import { ctx } from './ctx';
import { closeTabOrDeck } from './decks';
import { notify } from './notifications';
import { toggleMemos } from './memo';
import { setNotifySetting } from './notifyFeed';

export interface Command {
  id: string;
  /** palette 표시명. "View: Toggle Terminal" 처럼 카테고리 접두 포함 */
  title: string;
  /** 표시용 키바인딩 라벨 (예: "Ctrl+Shift+P") */
  keybinding?: string;
  /** 터미널 포커스 중에도 워크벤치가 가로챈다 (VS Code commandsToSkipShell). 없으면 셸행. 이 표식이 곧 우선 키다 — 편집기·폴더 탭·
   *  플러그인 서비스 웹 iframe 포커스에서도 앱이 먼저 받는다 (priorityChords, 사용자 결정 2026-10-16 ticket plugin-focus-shortcuts-lost) */
  skipShell?: boolean;
  /** false 면 팔레트에 보이지 않는다 — 플러그인 명령은 활성 세션에서 켜지는 인스턴스가 있을 때만 (ticket plugin-placement-local-remote) */
  when?: () => boolean;
  run: () => void;
}

export const commandList: Command[] = [];
// chord → 커맨드 + 그 chord 의 skipShell. 기본은 커맨드 표식이고 chord 별로 덮을 수 있다 —
// 같은 커맨드라도 Ctrl+O 는 셸행, Ctrl+Shift+O 는 가로채기 (ticket open-folder-shortcut-shell)
const byChord = new Map<string, { cmd: Command; skipShell: boolean }>();

// 팔레트에서 실행한 명령 id 의 최근 목록 (최근이 앞, 상한 20) — 빈 입력의 팔레트가 이 순서로 위에 올린다
// (VS Code "recently used", ticket palette-recent-commands). 세션·창 무관이라 localStorage.
// 키바인딩으로 실행한 것은 세지 않는다 — Ctrl+S 류가 팔레트 상단을 차지하지 않게 (VS Code 도 팔레트 실행만 센다)
const RECENT_KEY = 'superlite.recentCommands';
const RECENT_MAX = 20;
function loadRecent(): string[] {
  try {
    const p = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '') as unknown;
    return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}
export const recentCommands = reactive({ ids: loadRecent() });

/** 팔레트에서 고른 명령 실행 — 최근 목록의 앞에 기록한다 */
export function runCommandFromPalette(cmd: Command): void {
  const ids = recentCommands.ids.filter((id) => id !== cmd.id);
  ids.unshift(cmd.id);
  recentCommands.ids = ids.slice(0, RECENT_MAX);
  localStorage.setItem(RECENT_KEY, JSON.stringify(recentCommands.ids));
  cmd.run();
}

/** "ctrl+shift+p" 형태의 정규화된 chord → 등록. `{ chord, skipShell }` 로 chord 별 skipShell 을 덮는다 */
function register(cmd: Command, ...chords: (string | { chord: string; skipShell: boolean })[]): void {
  commandList.push(cmd);
  for (const c of chords) {
    if (typeof c === 'string') byChord.set(c, { cmd, skipShell: cmd.skipShell === true });
    else byChord.set(c.chord, { cmd, skipShell: c.skipShell });
  }
}

/** 플러그인 명령 등록 (ticket plugin-views, api.commands.register) — 키바인딩 없음. 같은 id 가 있으면 교체 */
export function registerCommand(cmd: Command): void {
  unregisterCommands((c) => c.id === cmd.id);
  commandList.push(cmd);
}

/** 조건에 맞는 명령 제거 — 플러그인 deactivate 때 그 플러그인의 명령을 걷는다 (chord 는 플러그인 명령에 없다) */
export function unregisterCommands(pred: (c: Command) => boolean): void {
  for (let i = commandList.length - 1; i >= 0; i--) if (pred(commandList[i])) commandList.splice(i, 1);
}

// WHY: e.key 는 Shift 적용 후 문자를 준다 — Ctrl+Shift+` 가 'ctrl+shift+~' 가 되어
//      등록 chord 와 어긋난다. 구두점 키는 물리 키(e.code)로 정규화한다.
export const CODE_KEYS: Record<string, string> = { Backquote: '`', Backslash: '\\', Equal: '=', Minus: '-', Digit0: '0' };

type KeyLike = Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey'>;

function chordOf(e: KeyLike): string {
  const parts: string[] = [];
  if (e.ctrlKey) parts.push('ctrl');
  if (e.shiftKey) parts.push('shift');
  if (e.altKey) parts.push('alt');
  if (e.metaKey) parts.push('meta');
  const key = CODE_KEYS[e.code] ?? e.key.toLowerCase();
  if (!['control', 'shift', 'alt', 'meta'].includes(key)) parts.push(key);
  return parts.join('+');
}

/** 이 키 이벤트가 워크벤치 키바인딩에 해당하는가 (xterm 등이 삼키지 않도록 판별용) */
export function isWorkbenchChord(e: KeyboardEvent): boolean {
  return byChord.has(chordOf(e));
}

/** 터미널 포커스 중에도 워크벤치가 가로채는 chord 인지 — skipShell 표식 커맨드만.
 *  WHY: 나머지(Ctrl+W 단어 삭제, Ctrl+B tmux 접두, Ctrl+S 등)는 셸이 받아야 한다.
 *      Ctrl+B 는 VS Code 기본과 달리 셸로 보낸다 (사용자 지시, terminal-usability) */
export function isShellSkippingChord(e: KeyboardEvent): boolean {
  return byChord.get(chordOf(e))?.skipShell === true;
}

/** 우선 키 chord 전부 (skipShell 이 켜진 chord) — relay /svc 가 서비스 웹 문서에 넣는 전달 스크립트가 이 키만 앱으로 넘긴다
 *  (ticket plugin-focus-shortcuts-lost, 형식은 ws docs/decision/key-forwarding.md) */
export function priorityChords(): string[] {
  return [...byChord].filter(([, b]) => b.skipShell).map(([c]) => c);
}

/** 워크벤치 키바인딩의 chord 전부 — 플러그인 sandbox iframe 이 이 키만 창으로 넘긴다 (ticket plugin-main-renderer 3단계) */
export function keybindingChords(): string[] {
  return [...byChord.keys()];
}

/** iframe(서비스 웹 문서·sandbox)이 넘긴 키 — 워크벤치 키바인딩이면 실행한다 */
export function runKeybinding(e: KeyLike): void {
  byChord.get(chordOf(e))?.cmd.run();
}

export function installKeybindings(target: Window): void {
  target.addEventListener('keydown', (e) => {
    const cmd = byChord.get(chordOf(e))?.cmd;
    if (!cmd) return;
    e.preventDefault();
    e.stopPropagation();
    cmd.run();
  });
}

// (ticket term-ime-window-topright) native MoveFocus 수정의 창 쪽 기억 (복사본 첫 줄 표기용, native 기본값 켬과 같게
//      시작하고 부팅 때 조회로 맞춘다 — 환경 변수로 꺼 시작했을 수 있다)
let nativeMoveFocus = true;

/** 내부 URL 탭으로 열기 — View: Open URL... 과 Ctrl+P 의 주소 입력(ticket quickopen-url)이 같은 길로 연다.
 *  사용자 링크 규칙(urlTargetOf)은 거치지 않는다. 원격 세션의 앱은 데몬 위치 접속 토글을 켠 탭 */
export function openUrlTab(url: string): void {
  openUrl(url, { proxy: forwardSupported(ctx().root, ctx().watch.connection.mode) });
}

export function setupCommands(): void {
  void setImeRefocus(null).then((on) => (nativeMoveFocus = on === true));
  // URL 탭 (ticket browser-tab-iframe) — 빈 탭을 열고 주소칸에 포커스. 입력 대화상자 대신 탭 자체의 주소칸이 입력처
  // 원격 세션의 앱은 데몬 위치 접속 토글을 켠 빈 탭 (ticket remote-port-forward — 기본 켬)
  register({ id: 'view.openUrl', title: 'View: Open URL...', run: () => openUrlTab('') });
  // Codex 내장 브라우저의 Ctrl+Shift+B (ticket browser-tab-full) — 그룹의 URL 탭으로 가거나 빈 URL 탭. 실험 설정과 무관하게 URL 탭을 연다
  register(
    { id: 'view.openBrowser', title: 'View: Open Browser', keybinding: 'Ctrl+Shift+B', run: () => openBrowser(forwardSupported(ctx().root, ctx().watch.connection.mode)) },
    'ctrl+shift+b',
  );
  // 사용자 설정 (ticket user-settings) — 폼 탭과 JSON 원문 탭 (VS Code 의 두 명령과 같은 이름)
  register({ id: 'preferences.openSettings', title: 'Preferences: Open Settings', run: () => openSettings() });
  register({ id: 'downloads.showAll', title: 'Downloads: Show All Downloads', run: () => showAllDownloads() });
  register({ id: 'preferences.openSettingsJson', title: 'Preferences: Open Settings (JSON)', run: () => openSettingsJson() });
  // 창 요청의 허용 규칙 (ticket front-request-gate) — 원격의 `sl llm` 등을 어느 파일·card 에 허용할지의 목록 원문
  register({ id: 'preferences.openRequestRules', title: 'Preferences: Open Request Rules (JSON)', run: () => openRequestRules() });
  register({
    id: 'workbench.action.showCommands',
    title: 'Show All Commands',
    keybinding: 'Ctrl+Shift+P',
    skipShell: true,
    run: () => openQuickInput('commands'),
  }, 'ctrl+shift+p', 'f1');

  register({
    id: 'workbench.action.quickOpen',
    title: 'Go to File...',
    keybinding: 'Ctrl+P',
    skipShell: true,
    run: () => openQuickInput('files'),
  }, 'ctrl+p');

  register({
    id: 'workbench.view.explorer',
    title: 'View: Show Explorer',
    keybinding: 'Ctrl+Shift+E',
    skipShell: true,
    run: () => showViewlet('explorer'),
  }, 'ctrl+shift+e');

  register({
    id: 'workbench.action.findInFiles',
    title: 'Search: Find in Files',
    keybinding: 'Ctrl+Shift+F',
    skipShell: true,
    run: () => showViewlet('search'),
  }, 'ctrl+shift+f');

  register({
    id: 'workbench.view.scm',
    title: 'View: Show Source Control',
    keybinding: 'Ctrl+Shift+G',
    skipShell: true,
    run: () => showViewlet('scm'),
  }, 'ctrl+shift+g');

  register({
    id: 'workbench.action.toggleSidebarVisibility',
    title: 'View: Toggle Primary Side Bar Visibility',
    keybinding: 'Ctrl+B',
    run: toggleSideBar,
  }, 'ctrl+b');

  // 카드 터미널은 편집기 탭이다. 키는 VS Code 와 같다:
  // Ctrl+` 는 터미널 탭이 없을 때만 만들고 있으면 최근 터미널 탭으로, Ctrl+Shift+` 는 항상 새 터미널
  // (ticket terminal-toggle-keys 2026-09-09 — 종전엔 Ctrl+` 가 매번 새 터미널이었다)
  register({
    id: 'workbench.action.terminal.toggleTerminal',
    title: 'View: Toggle Terminal',
    keybinding: 'Ctrl+`',
    skipShell: true,
    run: () => {
      if (activeSessionEmpty()) return; // 빈 세션 — 백엔드 연결이 없어 터미널이 없다
      toggleTerminal();
    },
  }, 'ctrl+`');

  register({
    id: 'workbench.action.terminal.new',
    title: 'Terminal: Create New Terminal',
    keybinding: 'Ctrl+Shift+`',
    skipShell: true,
    run: () => {
      if (activeSessionEmpty()) return;
      createTerminal();
    },
  }, 'ctrl+shift+`');

  // 하단 패널의 임시 터미널 (ticket scratch-terminal-keys, 사용자 결정 2026-09-30) — plain 셸, 사이드바 목록에 없다.
  // Ctrl+J 는 VS Code 의 Ctrl+` 동작(없으면 만들어 열고, 패널에 포커스가 있으면 닫는다). 하나 더는 키 없이 패널의 + 와 팔레트
  register({
    id: 'workbench.action.togglePanel',
    title: 'View: Toggle Panel',
    keybinding: 'Ctrl+J',
    skipShell: true,
    run: () => {
      if (activeSessionEmpty()) return;
      togglePanel();
    },
  }, 'ctrl+j');

  register({
    id: 'workbench.action.terminal.newScratch',
    title: 'Terminal: Create New Scratch Terminal',
    run: () => {
      if (activeSessionEmpty()) return;
      createScratchTerminal();
    },
  });

  // 클라이언트 머신 설정 파일을 편집기 탭으로 (ticket config-editors) — 원격 세션에서도 relay 머신의 파일
  register({
    id: 'terminal.openTmuxConf',
    title: 'Terminal: Open tmux.conf (Applied Profile)',
    run: () => void openTmuxConf(),
  });
  register({
    id: 'remote.openSshConfig',
    title: 'Remote: Open SSH Config (This Machine)',
    run: openSshConfig,
  });

  register({
    id: 'workbench.action.files.save',
    title: 'File: Save',
    keybinding: 'Ctrl+S',
    // WHY: 저장은 워킹트리를 바꾸므로 git 상태(SCM 뷰·explorer 데코·배지)를 재조회해야 한다
    run: () => void saveActive().then(refreshScm),
  }, 'ctrl+s');

  // 빈 그룹 생성 — 탭 복제가 아니다. Ctrl+\ 키바인딩은 사용자 결정으로 없앴다 (editor-group-empty-lock, 2026-09-08)
  register({
    id: 'workbench.action.splitEditor',
    title: 'View: Split Editor',
    run: () => splitGroup(),
  });

  // 카드 (ticket terminal-tab-panes) — 활성 탭에 터미널 카드를 붙인다. 빈 그룹이면 그 그룹에 새 터미널 탭 (Ctrl+Shift+` 처럼).
  // Alt+N 은 터미널 포커스 중에도 가로챈다 (ticket new-card-shortcut-alt-n, 사용자 결정 2026-10-18 — Alt+C 선례, 셸의 M-n 기록
  // 검색·vim 의 <M-n> 은 잃는다)
  register({
    id: 'workbench.action.tab.newTerminalCard',
    title: 'Tab: New Terminal Card',
    keybinding: 'Alt+N',
    skipShell: true,
    run: () => {
      if (activeSessionEmpty()) return;
      const t = activeTab();
      if (!t) return void createTerminal({ groupId: activeGroup().id });
      if (t.kind === 'settings' || t.kind === 'downloads') return;
      createTerminal({ groupId: activeGroup().id, host: t.id });
    },
  }, 'alt+n');

  // card 바 숨기기/보이기 (ticket deck-card-model, 사용자 결정 2026-10-01) — 활성 탭의 오른쪽 카드 목록. 터미널 포커스 중에도 가로챈다
  // (덱 대부분이 터미널이다 — 셸의 Alt+C(단어 첫 글자 대문자)는 잃는다). 편집기의 찾기 대소문자 구분 Alt+C 도 뺐다 (monaco.ts)
  register({
    id: 'workbench.action.tab.toggleCardBar',
    title: 'Tab: Toggle Card Bar',
    keybinding: 'Alt+C',
    skipShell: true,
    run: () => {
      const g = activeGroup();
      if (g.activeTabId) toggleCardBar(g.id, g.activeTabId);
    },
  }, 'alt+c');

  // 스티커 메모 (ticket sticky-memo) — 상위 단축키: 터미널·편집기 포커스에서도 가로챈다. 터미널의 Ctrl+M(CR)과
  // 모나코의 Ctrl+M(Tab 포커스 이동 토글, monaco.ts 에서 해제)은 잃는다 (사용자 결정 2026-10-12)
  register({
    id: 'memo.toggle',
    title: 'View: Toggle Sticky Memos',
    keybinding: 'Ctrl+M',
    skipShell: true,
    run: () => toggleMemos(),
  }, 'ctrl+m');

  // 옛 에이전트 훅 정리 (ticket agent-hooks-status → superlite-agent-skills 2026-10-10) — 설치는 플러그인 superlite-for-agents 몫이고,
  // 여기는 예전에 이 세션 데몬 머신의 ~/.claude/settings.json 에 병합한 superlite 항목만 지운다
  register({
    id: 'agent.uninstallClaudeHooks',
    title: 'Agent: Remove Legacy Claude Code Hooks',
    // Minimal 세션(와이어 v54)의 데몬은 이 PC 에 있고 원격 홈의 파일을 고치지 않는다 — 팔레트에서 뺀다
    when: () => connection.mode !== 'minimal',
    run: () => {
      if (activeSessionEmpty()) return;
      void removeLegacyAgentHooks();
    },
  });

  register({
    id: 'workbench.action.reloadWindow',
    title: 'Developer: Reload Window',
    run: reloadWindow,
  });
  // 임시 (ticket term-ime-toggle-stuck) — terminal.imeDiag 를 클립보드로
  register({
    id: 'developer.copyImeDiagnostics',
    title: 'Developer: Copy IME Diagnostics',
    // 첫 줄 복사 시각(UTC, 기록 줄과 같은 기준) — 클립보드 쓰기가 실패해 옛 내용이 붙여져도 알아볼 수 있게
    run: () =>
      void navigator.clipboard?.writeText(
        `copied ${new Date().toISOString().slice(11, 23)} refocus=${imeRefocusEnabled()} movefocus=${nativeMoveFocus} file=${imeDiagFile ?? '-'} marks=[${imeMarks.join(', ')}]\n${imeDiag.join('\n') || '(no entries)'}`,
      ),
  });
  // 임시 (ticket term-ime-window-topright) — 증상을 본 직후 사용자가 imeDiag 에 표식을 남긴다. 버퍼가 최근 200줄뿐이라
  //      복사본의 어느 조합이 증상 순간인지 가리려면 표식이 필요하다. 표식과 함께 native 상태도 한 번 더 찍는다
  register({
    id: 'developer.markImeDiagnostics',
    title: 'Developer: Mark IME Diagnostics',
    run: () => {
      const t = new Date().toISOString().slice(11, 23);
      imeMarks.push(t);
      pushImeDiag(`==== MARK ${t} ====`);
      void imeProbe().then((p) => p !== null && pushImeDiag(`  native@mark ${p}`));
    },
  });
  // 임시 (ticket term-ime-window-topright) — 창 포커스 복귀 때의 textarea blur→focus(term-ime-toggle-stuck 워크어라운드)가
  //      창 간 포커스 이동 때 조합 창을 띄우는 원인인지 실기에서 A/B 하려는 토글. 원인 확정 뒤 지운다
  register({
    id: 'developer.toggleImeRefocus',
    title: 'Developer: Toggle IME Refocus Workaround',
    run: () => {
      const on = setImeRefocusEnabled(!imeRefocusEnabled());
      pushImeDiag(`==== refocus workaround ${on ? 'ON' : 'OFF'} ${new Date().toISOString().slice(11, 23)} ====`);
    },
  });
  // (ticket term-ime-window-topright) 창 활성화 때 native MoveFocus 를 다시 주는 수정(app set_ime_refocus)의 토글 —
  //      기본 켬, 재발 조사용으로 남긴다. 프로세스 전역이라 어느 창에서 바꿔도 모든 창에 적용된다
  register({
    id: 'developer.toggleImeMoveFocus',
    title: 'Developer: Toggle IME MoveFocus Fix',
    run: () => {
      // native 가 진실 — 조회한 현재값을 뒤집는다 (다른 창·환경 변수가 바꿨을 수 있다)
      void setImeRefocus(null)
        .then((cur) => (cur === null ? null : setImeRefocus(!cur)))
        .then((on) => {
          nativeMoveFocus = on === true;
          pushImeDiag(`==== native MoveFocus fix ${on === null ? 'n/a' : on ? 'ON' : 'OFF'} ${new Date().toISOString().slice(11, 23)} ====`);
        });
    },
  });
  // 임시 (ticket monaco-keyboard-dead) — Monaco 입력 방식 EditContext↔textarea A/B. 원인 확정 뒤 지운다
  register({
    id: 'developer.toggleEditorEditContext',
    title: 'Developer: Toggle Editor EditContext',
    run: () => {
      const on = toggleEditorEditContext();
      pushImeDiag(`==== editor EditContext ${on ? 'ON' : 'OFF (textarea)'} ${new Date().toISOString().slice(11, 23)} ====`);
      notify('info', `Editor input: ${on ? 'EditContext' : 'textarea'}`);
    },
  });
  // 임시 (ticket url-tab-slow-first-load) — editors.urlDiag 를 클립보드로
  register({
    id: 'developer.copyUrlDiagnostics',
    title: 'Developer: Copy URL Tab Diagnostics',
    run: () => void navigator.clipboard?.writeText(urlDiag.join('\n') || '(no entries)'),
  });

  register({
    id: 'workbench.action.toggleEditorGroupLock',
    title: 'View: Toggle Editor Group Lock',
    run: () => toggleGroupLock(activeGroup().id),
  });

  // WHY: 브라우저 탭에서는 Ctrl+W 를 페이지가 가로챌 수 없다 (VS Code web 도 동일한 제약).
  //      palette 라벨은 VS Code 와 맞추고, 실 사용은 탭의 × 버튼이 담당한다.
  register({
    id: 'workbench.action.closeActiveEditor',
    title: 'View: Close Editor',
    keybinding: 'Ctrl+W',
    run: () => {
      const g = activeGroup();
      if (g.activeTabId) void closeTabOrDeck(g.id, g.activeTabId);
    },
  }, 'ctrl+w');

  // WHY: Ctrl+Shift+T 도 브라우저 예약 키 — 탭에서는 palette 로만 닿고, 예약이 없는
  //      환경(Tauri 등)에서 chord 가 산다. Ctrl+W 와 같은 사정.
  register({
    id: 'workbench.action.reopenClosedEditor',
    title: 'View: Reopen Closed Editor',
    keybinding: 'Ctrl+Shift+T',
    run: () => void reopenClosedEditor(),
  }, 'ctrl+shift+t');

  // '폴더 열기' — Ctrl+O 는 모든 환경에서 경로 입력 퀵인풋을 연다 ("Open folder by path",
  // VS Code 원격과 같은 방식 — 확정은 host.openFolder). 앱은 퀵인풋이 열린 상태에서 Ctrl+O 를
  // 한 번 더 누르면 OS 다이얼로그로 넘어간다 (QuickInput, web-folder-open.md). mock 은 세션
  // 개념이 없어 미등록. Ctrl+Shift+O 는 같은 동작이되 터미널 포커스에서도 가로챈다 — Ctrl+O 는
  // 종전대로 셸로 간다 (ticket open-folder-shortcut-shell). 편집기의 심볼로 이동 Ctrl+Shift+O 는 뺐다 (monaco.ts)
  if (sessionsEnabled()) {
    register({
      id: 'workbench.action.files.openFolder',
      title: 'File: Open Folder...',
      keybinding: 'Ctrl+O',
      run: () => openQuickInput('folder'),
    }, 'ctrl+o', { chord: 'ctrl+shift+o', skipShell: true });
  }
  if (inApp) {
    register({
      id: 'workbench.action.files.openFolderDialog',
      title: 'File: Open Folder (OS Dialog)...',
      // host.openFolderDialog — 활성 빈 탭이면 그 자리를 교체하는 replace 판단 포함
      run: openFolderDialog,
    });
  }
  // 알림 상자 (ticket topmost-notify-window) — 우클릭 "숨기기" 로 감춘 상자를 다시 띄우는 길. 앱은 항상 위 알림 창, 웹은 본 창 안 겹침 층.
  // 띄우기는 종 뷰 "Show the notification box" 켜기와 같다 (ticket notify-box-taskbar-hide-sync)
  register({ id: 'view.showNotificationWindow', title: 'View: Show Notification Window', run: () => setNotifySetting('enabled', true) });

  // 키 배정(사용자 확정): Ctrl+Tab = 워크스페이스 안 에디터 탭 넘기기, Ctrl+Shift+Tab =
  // 세션 탭 순환. 브라우저에서는 둘 다 예약키라 앱 전용이고 (Ctrl+PageUp/Down 이 겸용 대안),
  // Ctrl+Alt+Tab 은 Windows OS 태스크 전환기가 가로채 기각 (실기 확인).
  // 방향키판(ticket tab-arrow-keys, 2026-09-12): Alt+←/→ 에디터 탭, Ctrl+Alt+←/→ 세션 탭 —
  // 편집기·터미널·폴더 탭 포커스에서도 가로챈다(skipShell — fish 의 Alt+←/→ 디렉토리 이력은 감수). 폴더 탭의 Alt+←/→
  // 뒤로/앞으로는 뺐다 (사용자 결정 2026-10-16, ticket plugin-focus-shortcuts-lost).
  if (sessionsEnabled()) {
    register({
      id: 'workbench.action.nextSessionTab',
      title: 'View: Switch to Next Session Tab',
      keybinding: 'Ctrl+Shift+Tab',
      skipShell: true,
      run: () => cycleSession(1),
    }, 'ctrl+shift+tab', 'ctrl+alt+arrowright');
    register({
      id: 'workbench.action.previousSessionTab',
      title: 'View: Switch to Previous Session Tab',
      keybinding: 'Ctrl+Alt+Left',
      skipShell: true,
      run: () => cycleSession(-1),
    }, 'ctrl+alt+arrowleft');
  }

  register({
    id: 'workbench.action.nextEditor',
    title: 'View: Open Next Editor',
    keybinding: 'Ctrl+Tab',
    skipShell: true,
    run: () => cycleTab(1),
  }, 'ctrl+tab', 'ctrl+pagedown', 'alt+arrowright');

  register({
    id: 'workbench.action.previousEditor',
    title: 'View: Open Previous Editor',
    keybinding: 'Ctrl+PageUp',
    skipShell: true,
    run: () => cycleTab(-1),
  }, 'ctrl+pageup', 'alt+arrowleft');

  // Alt+↑/↓ — 활성 탭의 카드 목록(탭 자신 + 카드들)에서 보는 카드를 위아래로 넘긴다. 카드 없는 탭은 무동작.
  // 터미널·편집기·폴더 탭 포커스에서도 가로챈다(skipShell — monaco 의 줄 이동·폴더 탭의 위로는 뺐다, plugin-focus-shortcuts-lost)
  register({
    id: 'workbench.action.nextCard',
    title: 'View: Switch to Next Card',
    keybinding: 'Alt+Down',
    skipShell: true,
    run: () => cycleCard(1),
  }, 'alt+arrowdown');
  register({
    id: 'workbench.action.previousCard',
    title: 'View: Switch to Previous Card',
    keybinding: 'Alt+Up',
    skipShell: true,
    run: () => cycleCard(-1),
  }, 'alt+arrowup');

  // 활성 탭의 경로를 hex 뷰어로 — 이진 안내 탭의 링크와 같은 진입 (텍스트 파일도 hex 로 볼 수 있다)
  register({
    id: 'hexEditor.openFile',
    title: 'Hex Editor: Open Active File in Hex Editor',
    run: () => {
      const t = activeLeaf();
      if (t && t.kind !== 'preview' && t.path !== '') openHex(t.path);
    },
  });

  register({
    id: 'editor.action.toggleWordWrap',
    title: 'View: Toggle Word Wrap',
    keybinding: 'Alt+Z',
    run: toggleWordWrap,
  }, 'alt+z');

  // VS Code markdown 프리뷰의 키를 HTML·마크다운에 — 활성 탭을 제자리에서 편집기 ↔ 프리뷰 전환. .html·.md 가 아니면 no-op.
  // id 는 HTML 만 하던 때의 것을 그대로 둔다 (키바인딩·명령 이력이 이 id 를 가리킨다)
  register({
    id: 'html.togglePreview',
    title: 'View: Toggle Preview (HTML/Markdown)',
    keybinding: 'Ctrl+Shift+V',
    run: () => {
      // .slview 는 뷰 탭 ↔ 구성 파일 편집기 탭 (제자리 전환이 아니라 따로 연다 — TabBar 의 slviewActive 와 같다)
      const top = activeTab();
      if (top?.kind === 'deck' && top.slview !== undefined) return void openFile(top.slview, { source: true });
      if (top?.kind === 'file' && isSlview(top.path)) return void openFile(top.path);
      const t = activeLeaf();
      if (t && (t.kind === 'preview' || isHtml(t.path) || isMarkdown(t.path))) toggleHtmlPreview(activeGroup().id, t.id);
    },
  }, 'ctrl+shift+v');

  // 비교 탭 좌우 바꾸기 (ticket explorer-compare-selected) — 탭바 아이콘과 같은 동작, 키 없음 (VS Code 도 기본 키 없음)
  register({
    id: 'compare.swapSides',
    title: 'Compare: Swap Left and Right Side',
    run: () => {
      const t = activeLeaf();
      if (t?.kind === 'diff' && t.against !== undefined) swapCompare(activeGroup().id, t.id);
    },
  });

  // 키 배정(사용자 확정, VS Code 기본과 다름): 편집기 글꼴 줌이 1차 기능이라 Ctrl+= / Ctrl+- / Ctrl+0,
  // UI 포함 전역(웹뷰) 줌은 Shift 를 얹어 Ctrl+Shift+= / Ctrl+Shift+- / Ctrl+Shift+0. 숫자패드 +/- 도 같은 규칙.
  // 전역 줌은 앱 전용 — 웹은 같은 키가 브라우저 줌이라 등록하지 않는다. 배율은 창 단위이고
  // native 가 창별 레벨을 소유·저장한다 (app/src/main set_zoom, ticket zoom-per-window)
  if (inApp) {
    register({
      id: 'workbench.action.zoomIn',
      title: 'View: Zoom In',
      keybinding: 'Ctrl+Shift+=',
      skipShell: true, // 앱 전역 줌은 터미널 포커스 중에도
      run: () => zoomWindow('in'),
    }, 'ctrl+shift+=', 'ctrl+shift++');
    register({
      id: 'workbench.action.zoomOut',
      title: 'View: Zoom Out',
      keybinding: 'Ctrl+Shift+-',
      skipShell: true, // 앱 전역 줌은 터미널 포커스 중에도
      run: () => zoomWindow('out'),
    }, 'ctrl+shift+-');
    register({
      id: 'workbench.action.zoomReset',
      title: 'View: Reset Zoom',
      keybinding: 'Ctrl+Shift+0',
      skipShell: true, // 앱 전역 줌은 터미널 포커스 중에도
      run: () => zoomWindow('reset'),
    }, 'ctrl+shift+0');
  }

  // 편집기 전용 줌 — 상태바 배율 항목과 같은 값. 모든 환경 (웹에서는 브라우저 줌 키를 가로챈다 — Ctrl+휠·
  // Ctrl+Shift+= 는 브라우저에 남는다)
  register({
    id: 'editor.action.fontZoomIn',
    title: 'View: Editor Font Zoom In',
    keybinding: 'Ctrl+=',
    run: () => stepEditorZoom(1),
  }, 'ctrl+=', 'ctrl++');
  register({
    id: 'editor.action.fontZoomOut',
    title: 'View: Editor Font Zoom Out',
    keybinding: 'Ctrl+-',
    run: () => stepEditorZoom(-1),
  }, 'ctrl+-');
  register({
    id: 'editor.action.fontZoomReset',
    title: 'View: Editor Font Zoom Reset',
    keybinding: 'Ctrl+0',
    run: () => setEditorZoom(100),
  }, 'ctrl+0');

  // 편집기 vim 모드 (임베드 nvim) — 상태바 항목 클릭과 같은 토글. mock 은 relay 가 없어 미등록
  if (vimAvailable()) {
    register({
      id: 'vim.toggle',
      title: 'View: Toggle Vim Mode',
      run: toggleVimMode,
    });
  }

  register({
    id: 'workbench.action.showAboutDialog',
    title: 'Help: About',
    run: () => showAbout(),
  });
}

/** 카드 순환 — 덱의 카드 id 에서 활성 카드 옆으로 (끝에서 돌아온다). single card 는 순환할 것이 없다 */
function cycleCard(dir: 1 | -1): void {
  const g = activeGroup();
  const t = activeTab();
  if (t?.kind !== 'deck') return;
  const ids = t.cards.tabs.map((c) => c.id);
  const idx = ids.indexOf(t.cards.activeTabId ?? '');
  setActiveCard(g.id, t.id, ids[(idx + dir + ids.length) % ids.length]);
}

function cycleTab(dir: 1 | -1): void {
  const g = activeGroup();
  if (g.tabs.length < 2 || !g.activeTabId) return;
  const idx = g.tabs.findIndex((t) => t.id === g.activeTabId);
  const next = g.tabs[(idx + dir + g.tabs.length) % g.tabs.length];
  setActiveTab(g.id, next.id); // MRU 갱신까지 — activeTabId 직접 대입은 editors 안에서만

}
