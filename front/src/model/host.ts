import { EmptyBackend } from '../backend/empty';
import { MockBackend } from '../backend/mock';
import { WsBackend } from '../backend/ws';
import type { AgentInfo, FileContent, ThinBackend } from '../backend/types';
import { ensureWebAuth } from './auth';
import { boot } from './boot';
import { ctx, viewOf } from './ctx';
import { daemonClean } from './daemon';
import { requestDownload } from './downloads';
import { credential, type CredentialGate, type CredentialRequest } from './gitauth';
import { dismissNotification, errText, notify, notifyWithId } from './notifications';
import { clearFromShell, noticeFromShell } from './notifyFeed';
import { parseNotifyJson, resolveNotifyOpts } from './notifyOptions';
import { chat, LlmTruncatedJson } from './llm';
import { schemaFromText } from './llmSchema';
import type { LlmChatOptions, LlmMessage } from '../../../plugin-api';
import { configureNvim } from './nvim';
import { mobileShell } from './shell';
import { loadMobileSessions } from './mobileSessions';
import { configureWorkspaceStore } from './workspaceState';
import type { SessionCtx } from './session';
import { cardNameError, type CardSeat } from './terminal';
import { parentGroup, resolveGroup } from './cardGroup';
import { tauri } from './tauri';
import {
  activateSession,
  activeSessionCtx,
  activeSessionEmpty,
  bootSession,
  cancelBackground,
  configureSessions,
  genSessionId,
  openInBackground,
  openWebFolder,
  reconnectSession,
  remoteHost,
  replaceAppSession,
  rootOfBackend,
  type OpenMode,
  sessions,
  type SessionTab,
} from './sessions';
import { dispatch, registerVerb, type VerbCtx } from './verbs';
import { openLinkedFrom, parseRefs, REFS_KEY, trackRequest, withRefs, type CardRef } from './cardDrawer';
import { openFolderTab, type Card } from './editors';
import { toAbsPath } from './files';
import { requestPluginCardClose, storedPluginCard, visibleFolderOpeners } from './pluginViews';
import type { ContextMenuItem } from './workbench';
import { initPluginApps } from './pluginApps';
import { handleMainRequest, initPluginMain } from './pluginMain';
import { initPluginRenderer } from './pluginRenderer';
import { initServices } from './services';
import { recordTraffic } from './trafficLog';
import { bootActiveSession, subWindow } from './window';

// WHY: 백엔드 구현체 선택이 일어나는 유일한 지점 (itir boundary assembly) — 세션 관리자에
//      환경(kind·연결 생성기)을 주입하고 부팅 세션들을 등록한다.
//      웹 기본은 백엔드 /ws (같은 오리진 — 개발은 vite 프록시, 프론트는 데몬 주소를 모른다).
//      ?mock 일 때만 MockBackend — 예전 기본값(?ws 필수)은 differential 검사용이었는데
//      그 검사가 사라져 2026-09-08 뒤집었다 (ticket web-default-real-backend).
const params = new URLSearchParams(location.search);
/** 웹 실백엔드 모드 — ?mock 이 없으면 같은 오리진 /ws 에 붙는다 (?ws 는 이제 무해한 잉여) */
const webBackend = !params.has('mock');
// Tauri 앱은 자산 로드라 location 이 relay 가 아니다 — native 부팅 정보(boot_info)의 endpoint 가 최우선.
// 세션 목록도 함께 온다 — native 레지스트리가 발급한 id 만 relay 가 허용한다
const injected = boot?.ws;
const injectedSessions: SessionTab[] | undefined = boot?.sessions;

/** 'Open Folder' 경로 퀵인풋의 시작 경로 (열린 워크스페이스가 없는 빈 세션에서 쓴다).
 *  native 가 OS 에 맞게 준다 — Windows 는 드라이브 루트(예: 'C:/'), 그 외 '/'.
 *  부팅 정보가 없으면(웹) '/' — 웹은 보통 부팅 세션 root 에서 시작해 이 값을 안 쓴다. */
export const openRootDefault: string = boot?.openRoot ?? '/';

/** 웹 /ws 주소 — 세션(탭)마다 ?folder= 로 root 를 지정한다 (빈 root 는 서버 기본 root).
 *  인증은 쿠키(model/auth) — 브라우저가 같은 오리진 WS 핸드셰이크에 자동으로 싣는다 */
function webWsUrl(folder: string): string {
  const q = new URLSearchParams();
  if (folder !== '') q.set('folder', folder);
  const qs = q.toString();
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws${qs ? `?${qs}` : ''}`;
}

/** app.log 에 한 줄 (앱만, ticket app-ws-reconnect-blip) — native app_log 가 창 label 을 붙여 stderr 로 */
const appLog = (line: string): void => void tauri?.core.invoke('app_log', { line }).catch(() => {});

// 빈 세션(root null)은 연결을 열지 않는다 — 앱·웹 공통 (레지스트리에 root 가 없어
// relay 도 거부한다. 폴더를 열면 세션째로 교체되므로 재연결이 아니라 새 연결이다)
// 웹 세션 연결. 인증 거부(close 4401 — 쿠키 만료·비밀번호 변경)면 재연결을 멈추고 로그인 화면을 다시
// 띄운 뒤 통과하면 재접속한다 (ticket ws-auth-reject-reconnect-storm). 앱 경로는 붙이지 않는다 —
// 주입 토큰이라 비밀번호 화면이 답이 아니다
const backendOf = (t: { id: string; root: string | null }): ThinBackend => {
  if (t.root === null) return new EmptyBackend();
  const ws = new WsBackend(webWsUrl(t.root), t.id);
  ws.onTraffic(recordTraffic);
  ws.onAuthRequired(() => void ensureWebAuth().then(() => ws.reconnect()));
  return ws;
};

if (injected) {
  // 서브 창은 미러 세션 id 로 붙는다 (데몬은 같은 id 의 두 연결을 허용하지 않는다). 미러가 아직 없는
  // 세션은 무연결 자리표시 — 탭이 오면 native ensure_mirror 로 미러가 생기고 컨텍스트가 교체된다
  const appBackendOf = (t: { id: string; root: string | null; mirror?: string }): ThinBackend => {
    if (t.root === null || (subWindow && !t.mirror)) return new EmptyBackend();
    const ws = new WsBackend(injected, t.mirror ?? t.id);
    // 이 PC 세션의 WebSocket 은 네트워크를 타지 않는다 — ssh 세션만 기기 송수신 기록에 넣는다
    if (remoteHost(t.root) !== null) ws.onTraffic(recordTraffic);
    ws.onCloseDiag((code, reason, clean) =>
      appLog(`ws close (${t.root}) code=${code} reason=${JSON.stringify(reason)} wasClean=${clean} online=${navigator.onLine} visibility=${document.visibilityState}`),
    );
    return ws;
  };
  // 끊김 원인 진단 (ticket app-ws-reconnect-blip) — WebView 가 받은 네트워크 변경 알림을 같은 app.log 에. 같은 시각에 ws close 가
  // 찍히면 WebView2 가 네트워크 변경에 소켓을 닫은 것이다 (가설 1)
  for (const e of ['online', 'offline']) window.addEventListener(e, () => appLog(`network ${e}`));
  const conn = (navigator as { connection?: EventTarget & { type?: string; effectiveType?: string } }).connection;
  conn?.addEventListener('change', () => appLog(`network change type=${conn.type} effectiveType=${conn.effectiveType}`));
  configureSessions({ kind: 'app', backendFor: appBackendOf, onRequest: handleRequest });
  // 임베드 nvim (편집기 vim 모드) — relay 의 /nvim, /ws 와 같은 주소·토큰
  configureNvim(injected.replace(/\/ws(\?|$)/, '/nvim$1'));
  // 부팅 세션들 — native 부팅 정보의 목록 (복원이면 여럿). 마지막 탭이 활성이 되고, 묶음의
  // 활성 세션이 있으면(서브 창·새로고침) 그 탭으로
  for (const t of injectedSessions ?? []) bootSession(t, appBackendOf(t));
  if (bootActiveSession !== null) activateSession(bootActiveSession, false);
} else if (webBackend) {
  // 비밀번호 백엔드면 여기서 로그인 화면 — 쿠키가 심긴 뒤에야 /ws·/nvim 을 연다 (최상위 await 가
  // 모듈 그래프 평가를 잡아 두므로 UI 는 아직 마운트 전이다)
  await ensureWebAuth();
  // 모바일 셸은 워크스페이스 상태(탭·터미널 자리)를 데스크톱 웹과 다른 키에 저장한다 (같은 root 를 서로 덮지 않게) 하고,
  // 지난번 열어 둔 root 들(model/mobileSessions)로 부팅 세션을 만든다 (사용자 결정 2026-09-15). 기억이 없으면 ?folder= 하나
  if (mobileShell) configureWorkspaceStore('superlite.mobile.state');
  configureSessions({ kind: 'web', backendFor: backendOf, onRequest: handleRequest });
  configureNvim(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/nvim`);
  const saved = mobileShell ? loadMobileSessions() : null;
  const roots = saved && saved.roots.length > 0 ? saved.roots : [params.get('folder') ?? ''];
  let activeId: string | null = null;
  for (const folder of roots) {
    const id = genSessionId();
    const name = folder.split('/').filter((s) => s !== '').pop() ?? '';
    bootSession({ id, name, root: folder }, backendOf({ id, root: folder }));
    if (folder === saved?.active) activeId = id;
  }
  if (activeId !== null) activateSession(activeId, false);
} else {
  configureSessions({ kind: 'mock', backendFor: () => new MockBackend() });
  configureNvim(null); // mock 은 relay 가 없다 — vim 모드 없음
  bootSession({ id: 'mock', name: '', root: '' }, new MockBackend());
}

/**
 * 데몬 소켓 요청자(셸 심 `superlite <동사> [인자…]`, backend/cli — ticket cli-control-discussion,
 * 데몬 credential helper 모드)가 세션에 보낸 요청의 처리 (와이어 v9). 심은 동사를 해석하지
 * 않고 params 에 {args: 나머지 인자, cwd: 셸의 작업 폴더} 를 실어 보낸다 — 동사의 이름·인자·
 * 확인 여부는 전부 프론트가 정한다. 동사 레지스트리(model/verbs — ticket plugin-verbs)가 method 와 args 로 항목을
 * 찾아 args 스키마로 해석하고 run 을 부른다. 내장 동사는 아래에서 registerVerb 로 등록하고 플러그인은 api.verbs.register 로
 * 더한다 — 같은 항목 형식 {name, args, run}. 결과는 요청자에게 돌아가고 throw 는 에러로 돌아간다. 옛 `superlite <경로>`
 * (params.path) 형태는 폐기 — `superlite open <경로>` 만 있다 (사용자 결정 2026-09-23)
 */
async function handleRequest(
  tab: SessionTab,
  ctx: SessionCtx,
  method: string,
  params: unknown,
): Promise<unknown> {
  const p = (typeof params === 'object' && params !== null ? params : {}) as Record<string, unknown>;
  // `$` 로 시작하면 데몬의 내부 요청 — 새 방식 플러그인 main 의 알림·인터페이스 호출·node 설치 (와이어 v43, model/pluginMain).
  // 데몬이 셸 심의 `$` 이름은 막는다
  if (method.startsWith('$')) return handleMainRequest(ctx, method, p);
  return dispatch(tab, ctx, method, p);
}

// ---- 내장 동사 — 레지스트리 항목 {name, help, args, run} (ticket plugin-verbs). 모듈 평가 시점에 등록한다. 사용법은 스키마에서
// 나온다 (`superlite card` → card.* 한 줄씩, `superlite card send --help` → 그 항목). 문구는 영어 (좁은 터미널에서 접히지 않게
// 하위 동사마다 한 줄 — 사용자 지적 2026-09-14)

// notify: 알림 상자·종 뷰·카드 동그라미 (model/notifyFeed — 보낸 카드 이름이 붙는다, 토스트는 없다). 옵션 체계는 model/notifyOptions
// (ticket notify-options): 이름 옵션 --idle·--running 은 한 번에 하나, 겹치면 이름 옵션 < --color < -o. --clear [id] 는 이 카드의 알림
// (id 를 주면 그 알림만)을 비활성으로. 색은 뜻 없는 이름이다 — 무엇에 어느 색을 쓸지는 보내는 쪽이 정한다 (사용자 결정 2026-11-21)
registerVerb({
  name: 'notify',
  help: 'Show a notification in the notification box and on this card',
  args: [
    { name: 'idle', kind: 'flag', help: 'preset: gray, priority idle, silent, keep' },
    { name: 'running', kind: 'flag', help: 'preset: blue, priority low, silent, keep, yield, breathe' },
    { name: 'color', kind: 'option', value: 'red|orange|yellow|green|blue|purple|gray', help: 'dot color (none if omitted)' },
    { name: 'o', kind: 'option', value: 'json', help: 'options: color silent priority keep duration yield effect id' },
    { name: 'clear', kind: 'flag', help: 'make this card\'s notifications (or the one with <message> as id) inactive' },
    { name: 'message', kind: 'positional', variadic: true },
  ],
  run(a, v) {
    const words = (a.message as string[] | undefined) ?? [];
    if (a.clear) {
      if (a.idle || a.running || a.color !== undefined || a.o !== undefined) throw new Error('--clear takes only an id');
      if (words.length > 1) throw new Error('--clear takes at most one id');
      clearFromShell(v.tab, v.tmux, words[0]);
      return null;
    }
    if (a.idle && a.running) throw new Error('give only one of --idle, --running');
    if (words.length === 0) throw new Error('missing <message>');
    const opts = resolveNotifyOpts(a.idle ? 'idle' : a.running ? 'running' : undefined, a.color as string | undefined, a.o === undefined ? undefined : parseNotifyJson(a.o as string));
    noticeFromShell(v.tab, v.ctx, v.tmux, opts, words.join(' '));
    return null;
  },
});

// open [--mode window|new|deck] <path|url>: 파일은 그 세션 편집기, 폴더는 폴더 열기, http(s) URL 은 URL 탭. 요청이 온 세션 탭으로 전환한다 (VS Code 가 요청한 창을 앞으로
// 가져오는 것과 같은 의미 — OS 수준 창 포커스는 없음). 상대 경로는 cwd 기준 (에이전트는 `superlite open src/a.ts` 처럼 친다).
// --mode 는 연결 열기의 자리 (editors.LinkMode, ticket plugin-open-requester) — 요청한 card 가 있을 때만 쓰인다. 플러그인 card 화면은 링크를 누른
// 방식을 cardDrawer.linkModeOf 규칙으로 넘긴다
registerVerb({
  name: 'open',
  help: 'Open a file in this session\'s editor, a folder as a workspace, or an http(s) URL in a URL tab',
  args: [
    { name: 'mode', kind: 'option', value: 'window|new|deck', help: 'where a file or URL opened from a card goes: window (default), a new tab, or next to the card in its deck' },
    { name: 'path', kind: 'positional', required: true, help: 'file or folder path, or http(s) URL' },
  ],
  async run(a, v) {
    const { tab, ctx } = v;
    const mode = (a.mode as string | undefined) ?? 'window';
    if (mode !== 'window' && mode !== 'new' && mode !== 'deck') throw new Error(`--mode must be window, new or deck: ${mode}`);
    // 요청한 card 가 이 창에 있으면 파일·URL 은 그 card 에 연결된 card 로 연다 (ticket card-link-drawer·plugin-open-requester)
    const parent = requesterCard(v);
    // URL 이면 URL 탭 (ticket plugin-url-app) — proxy 는 원격 세션의 앱에서만 작동하고 그 밖은 무시된다 (model/forward)
    if (/^https?:\/\//i.test(a.path as string)) {
      activateSession(tab.id);
      if (parent !== null) await openLinkedFrom(ctx, parent, { url: a.path as string, proxy: true }, mode);
      else ctx.editors.openUrl(a.path as string, { proxy: true });
      return { kind: 'url' };
    }
    const abs = resolveAgainst(v.cwd, a.path as string);
    const { full, wire } = requestPath(ctx.workbench.workbench.rootPath, abs);
    // 파일인가 — stat 은 정규 파일만 성공한다. 아니면 폴더 나열(browseDir, 절대 경로)로
    // 확인, 그것도 실패하면 그 에러(경로 부재 등)가 요청자에게 돌아간다
    const isFile = await ctx.backend.stat(wire).then(() => true, () => false);
    if (!isFile) {
      if (!ctx.backend.browseDir) throw new Error('폴더 열기 미지원');
      await ctx.backend.browseDir(full);
    }
    activateSession(tab.id);
    if (isFile) {
      if (parent !== null) await openLinkedFrom(ctx, parent, { file: wire }, mode);
      else if (!(await ctx.editors.openFile(wire))) throw new Error(`열 수 없다: ${abs}`);
      return { kind: 'file' };
    }
    openFolder(full); // 활성 세션 기준 원격 판정 — 방금 전환했으므로 이 세션의 호스트다
    return { kind: 'folder' };
  },
});

// ref <파일|URL…> [--note 설명] (ticket card-link-drawer): 사용자에게 보라고 추천한다 — 요청한 터미널 card 의 서랍 참조 목록에 쌓이고, 사용자가
// 항목을 열면 그 card 에 연결된 card 로 뜬다. 열지는 않는다 (바로 보일 것은 open). 파일은 있는지 확인하고 편집기 경로(wire)로 적는다
registerVerb({
  name: 'ref',
  help: 'Suggest files or http(s) URLs for the user to look at; they collect in this card\'s drawer',
  args: [
    { name: 'note', kind: 'option', value: 'text', help: 'short description shown with each item' },
    { name: 'target', kind: 'positional', variadic: true, required: true, help: 'file path or http(s) URL' },
  ],
  async run(a, v) {
    const { ctx } = v;
    const card = requesterCard(v);
    if (card === null) throw new Error('ref works only in a superlite card');
    const note = (a.note as string | undefined)?.trim();
    const at = Date.now();
    const add: Omit<CardRef, 'id' | 'seen'>[] = [];
    for (const t of a.target as string[]) {
      if (/^https?:\/\//i.test(t)) {
        add.push({ kind: 'url', target: t, at, ...(note ? { note } : {}) });
        continue;
      }
      const abs = resolveAgainst(v.cwd, t);
      const { wire } = requestPath(ctx.workbench.workbench.rootPath, abs);
      // stat 은 정규 파일만 성공한다
      if (!(await ctx.backend.stat(wire).then(() => true, () => false))) throw new Error(`not a file: ${abs}`);
      add.push({ kind: 'file', target: wire, at, ...(note ? { note } : {}) });
    }
    const shared = ctx.decks.sharedFor(card);
    await shared.set(REFS_KEY, withRefs(parseRefs(await shared.get(REFS_KEY)), add));
    return null;
  },
});

/** 요청한 card 중 이 창에 앉은 것 — 없으면 null. 셸이면 그 터미널 card (같은 세션이 여러 자리에 있으면 첫 것), tmux 가 없으면 v.card 의
 *  탭 (플러그인 card 화면의 verbs.run, ticket plugin-open-requester) */
function requesterCard(v: VerbCtx): Card | null {
  if (v.tmux === null) {
    const loc = v.card === null ? null : v.ctx.editors.locate(v.card);
    const t = loc?.tab;
    return t === undefined || t.kind === 'deck' || t.kind === 'settings' || t.kind === 'downloads' ? null : t;
  }
  const inst = v.ctx.terminals.terminals.list.find((t) => t.tmux?.id === v.tmux);
  if (inst === undefined) return null;
  const loc = v.ctx.editors.locate(`terminal:${inst.id}`);
  return loc?.tab.kind === 'terminal' ? loc.tab : null;
}

// download <path...> [--wait]: 기본은 Download 뷰 대기열에 넣고 바로 돌아온다 (에이전트가 막히지 않는다 — 사용자
// 결정 2026-09-12). --wait 면 사용자의 확인·전송이 끝나야 돌아오고 취소·실패는 에러
// 경로는 여럿 가능 (글로브는 셸이 펼친다) — 경로마다 대기열 항목 하나
registerVerb({
  name: 'download',
  help: 'Queue files or folders in the Download view (the user confirms there)',
  args: [
    { name: 'path', kind: 'positional', variadic: true, required: true },
    { name: 'wait', kind: 'flag', help: 'return only after the user confirms and the transfer finishes' },
  ],
  async run(a, v) {
    const { tab, ctx } = v;
    const paths = (a.path as string[]).map((r) => resolveAgainst(v.cwd, r));
    activateSession(tab.id);
    const jobs: Promise<void>[] = [];
    for (const abs of paths) {
      const { wire } = requestPath(ctx.workbench.workbench.rootPath, abs);
      // 정규 파일이면 file, 아니면 폴더로 본다 — 부재는 전송 단계에서 에러로 돌아간다
      const isFile = await ctx.backend.stat(wire).then(() => true, () => false);
      jobs.push(requestDownload(ctx.backend, tab, wire, isFile ? 'file' : 'directory'));
    }
    if (a.wait === true) {
      await Promise.all(jobs); // 하나라도 취소·실패면 에러
      return null;
    }
    for (const j of jobs) j.catch(() => {}); // 결과는 뷰가 보여 준다 — 요청자는 이미 떠났다
    return paths.length === 1 ? 'queued' : `queued ${paths.length}`;
  },
});

// git credential helper 중계 (와이어 v18 — 데몬이 띄운 git 과 터미널 git 모두): 인자는 심 args 가 아니라 params 원본
// (action·protocol·host·username·path). get 은 {username, password} 또는 null, store/erase 는 null
registerVerb({
  name: 'credential',
  help: 'git credential helper relay (called by the daemon, not by hand)',
  hidden: true,
  run: (_a, v) => credential(v.raw as unknown as CredentialRequest, credentialGate(v)),
});

/**
 * ask 모드의 물음 (ticket git-auth-link-toggle, 사용자 결정 2026-09-25 — 모달은 작업 전체를 가린다): 요청자 카드의 알림 항목(Allow·Deny,
 * 카드 오른쪽 위 접이식 알림 센터)과 우측 하단 토스트(Allow 버튼, 자동 소멸)에 같이 띄우고 먼저 답한 쪽을 쓴다 — 다른 쪽은 거둔다.
 * 토스트가 저절로 사라져도 카드 알림은 남아 git 은 답을 기다린다. 카드 이름은 이 창이 보는 인스턴스의 제목, 없으면 tmux id
 */
function credentialGate(v: VerbCtx): CredentialGate {
  const inst = v.tmux === null ? undefined : v.ctx.terminals.terminals.list.find((t) => t.tmux?.id === v.tmux);
  return {
    cardLabel: inst?.title,
    ask: (host, who) =>
      new Promise<boolean>((resolve) => {
        let done = false;
        const terms = v.ctx.terminals;
        let noticeId: number | null = null;
        let toastId = 0;
        // 서랍 요청 목록에서도 답할 수 있다 (ticket card-link-drawer) — 카드 알림·토스트와 같은 답
        const tracked = trackRequest(v.ctx, v.tmux, { kind: 'git', title: 'git credentials', detail: host, answer: (ok) => answer(ok) });
        const answer = (ok: boolean) => {
          if (done) return;
          done = true;
          tracked(ok);
          if (inst && noticeId !== null) void terms.runNotice(inst.id, noticeId);
          dismissNotification(toastId);
          resolve(ok);
        };
        const message = `git in "${who}" asks for superlite credentials for ${host}`;
        if (inst) {
          noticeId = terms.pushNoticeFor(inst.id, {
            kind: 'gitauth',
            title: 'Git credentials',
            message: `git asks for superlite credentials for ${host} (this terminal asks each time)`,
            actions: [
              { label: 'Allow', primary: true, run: () => answer(true) },
              { label: 'Deny', run: () => answer(false) },
            ],
          });
        }
        toastId = notifyWithId('info', message, { label: 'Allow', run: () => answer(true) });
        // 카드 알림을 못 띄웠으면(이 창에 그 카드가 없다) 토스트가 유일한 표면 — 사라지면 거절로 (git 이 영영 기다리지 않게)
        if (noticeId === null) setTimeout(() => answer(false), 12000);
      }),
  };
}

/**
 * 에이전트 등록부 동사 agent.register|list|whoami (ticket superlite-agent-registry, 와이어 v23). 등록 단위는 요청자의 tmux 세션 id —
 * 데몬이 request params 에 동봉한 tmux. 저장은 데몬의 tmux 세션 환경변수라 세션과 함께 사라진다 (사용자 결정
 * 2026-09-13). 이름은 중복될 수 있어 표시는 늘 `이름 (@id)` 이고, --parent 는 이름 또는 `@id`·`@this`·`@parent` — 이름이 둘 이상에
 * 맞으면 에러로 `@id` 지목을 요구한다 (식별자 규칙은 pubId·refId). list 는 서버 전체(모든 워크트리), whoami 는 자기 세션의 등록 한 줄.
 * plain·Windows 터미널(tmux 없음)은 register·whoami 가 에러 — 등록 단위가 없다. 하위 워커 자동 등록
 * (superlite-card-control)은 같은 registerAgent 를 새 세션의 id 와 요청자의 id(parent)로 부르면 된다
 */
function agentBackend(v: VerbCtx): ThinBackend & Required<Pick<ThinBackend, 'listAgents' | 'registerAgent'>> {
  const be = v.ctx.backend;
  if (!be.listAgents || !be.registerAgent) throw new Error('이 세션의 백엔드는 에이전트 등록을 지원하지 않는다');
  return be as ThinBackend & Required<Pick<ThinBackend, 'listAgents' | 'registerAgent'>>;
}

const NO_TMUX = 'tmux 세션 밖 — 등록 단위가 tmux 세션이라 plain·Windows 터미널에서는 쓸 수 없다';

registerVerb({
  name: 'agent.list',
  help: 'List registered agents on this server (all worktrees)',
  async run(_a, v) {
    const list = await agentBackend(v).listAgents();
    return list.length === 0 ? '(등록된 에이전트 없음)' : list.map((a) => agentLine(a, list)).join('\n');
  },
});

registerVerb({
  name: 'agent.whoami',
  help: 'Show this terminal\'s registration line',
  async run(_a, v) {
    const be = agentBackend(v);
    if (v.tmux === null) throw new Error(NO_TMUX);
    const list = await be.listAgents();
    const self = list.find((a) => a.id === v.tmux);
    if (!self) throw new Error(`미등록 (${pubId(v.tmux)}) — superlite agent register <이름> 으로 등록한다`);
    return agentLine(self, list);
  },
});

registerVerb({
  name: 'agent.register',
  help: 'Register this terminal\'s tmux session as an agent (overwrites)',
  args: [
    { name: 'name', kind: 'positional', required: true },
    { name: 'role', kind: 'option' },
    { name: 'lane', kind: 'option' },
    { name: 'parent', kind: 'option', value: 'name|@id' },
  ],
  async run(a, v) {
    const be = agentBackend(v);
    if (v.tmux === null) throw new Error(NO_TMUX);
    checkName(a.name as string);
    let parent: string | undefined;
    if (a.parent !== undefined) {
      parent = (await resolveAgent(v, await be.listAgents(), a.parent as string)).id;
      if (parent === v.tmux) throw new Error('자기 자신을 parent 로 둘 수 없다');
    }
    await be.registerAgent({ id: v.tmux, name: a.name as string, role: a.role as string | undefined, lane: a.lane as string | undefined, parent });
    return `registered ${a.name} (${pubId(v.tmux)})`;
  },
});

/**
 * 카드 제어 동사 card.new|read|send|close (ticket superlite-card-control, 와이어 v25). 카드의 식별자는 tmux 세션 id(`$N`, 등록부와 같은
 * 단위) — 대상은 늘 명시한다 ("활성 터미널" 같은 암묵 대상 없음). new 는 요청자 터미널이 앉은 탭의 카드로 새 셸을 띄우고(cwd 는
 * --cwd, 없으면 요청자 셸의 cwd), 새 세션 id 로 registerAgent(parent = 요청자, lane 은 요청자 것 상속, role 기본
 * worker)한 뒤 `--` 뒤의 인자를 셸 인용해 한 줄로 넣는다 — 옛 wtree post-create 훅의 tmux new-window + send-keys
 * 와 같은 동작. 뒤에서 만든다 — 요청자 탭이 보던 카드를 되돌려 화면을 빼앗지 않는다 (훅의 -d 와 같다). 출력은 `$N`.
 * read 는 화면(기본)·스크롤백(--lines N), send 는 글자 그대로 + Enter(--no-enter 면 생략), close 는 즉시 종료가 아니라
 * 닫기 요청(terminals.requestClose — 이름 꾸밈 표시 + 사용자가 그 카드로 가면 닫기/유지 확인, 사용자 결정 2026-09-13).
 * close --cwd <폴더> 는 그 폴더(사라진 워크트리)에 앉은 이 워크스페이스의 카드 전부 — post-destroy 훅이 쓴다.
 * new 의 그룹은 --group <이름>, 없으면 요청자의 그룹을 물려받는다 (lane 상속과 같은 감각 — 오케스트레이터가 그룹 안에서
 * 워커를 만들면 그 워커도 같은 그룹에 선다, 사용자 결정 2026-09-18). 요청자도 그룹이 없으면 그룹 없음. 지정은 group 동사와
 * 같은 groupListed (ticket card-hierarchy)
 */
type CardBackend = ThinBackend & Required<Pick<ThinBackend, 'listTerminals' | 'captureTerminal' | 'sendTerminal' | 'listAgents' | 'registerAgent'>>;
function cardBackend(v: VerbCtx): CardBackend {
  const be = v.ctx.backend;
  if (!be.listTerminals || !be.captureTerminal || !be.sendTerminal || !be.listAgents || !be.registerAgent) {
    throw new Error('이 세션의 백엔드는 카드 제어를 지원하지 않는다');
  }
  return be as CardBackend;
}

const NO_TMUX_CARD = 'tmux 세션 밖 — 카드 단위가 tmux 세션이라 plain·Windows 터미널에서는 쓸 수 없다';
const TARGET_HELP = '@N (card id), @this, @parent, or a name (registered agent, else tmux session name)';
const TARGET_OR_PLUGIN_HELP = `${TARGET_HELP}, or a plugin card's tab id (plugin:…)`;

// llm [--system <글>] [--messages] [prompt…] (와이어 v55, ticket superlite-only-viewer, 사용자 결정 2026-11-16) — 설정의 AI Model 에 묻고 답의 글을
// stdout 으로. 질문은 인자와 표준 입력을 이어 붙인 것 (`sl llm --system "번역해" < a.md`, `cat a.md | sl llm "요약해"`). 표준 입력은
// 심이 넘겨야 온다 — 원하면 `{$stdin: true}` 를 돌려주고 심이 읽어 다시 보낸다 (backend/cli). 사람이 치는 터미널에서 질문을
// 인자로 줬으면 표준 입력을 기다리지 않는다. --messages 는 표준 입력이 [{role, content}, …] JSON 대화 전체 (마지막은 user)
// 사용자의 API 요금을 쓰는 길이라 허용 판정을 거친다 (gated — ticket front-request-gate, model/requestGate)
// --schema <글>·--schema-file <파일>(요청자 cwd 기준, 세션 머신에서 읽는다)·--max-tokens <N> 은 창의 chat 에 넘긴다 — 표기 해석과 strict 규칙은
// model/llmSchema (ticket llm-output-options, 사용자 결정 2026-11-20). 텍스트 답이 잘리면 잘린 답을 내고 0 (심은 stdout 과 stderr 경고를 함께
// 낼 수 없다), 스키마 답이 잘리면 읽을 수 없는 JSON 이라 오류
registerVerb({
  name: 'llm',
  help: 'Ask the configured AI model; the prompt is the arguments followed by standard input',
  args: [
    { name: 'system', kind: 'option', value: 'text', help: 'system message' },
    { name: 'messages', kind: 'flag', help: 'standard input is a JSON array of {role, content} messages ending with a user message' },
    { name: 'schema', kind: 'option', value: 'type', help: 'answer as JSON of this shape: a TypeScript type like \'{ title: string, tags?: string[] }\' or a JSON Schema' },
    { name: 'schema-file', kind: 'option', value: 'file', help: 'read --schema from a file' },
    { name: 'max-tokens', kind: 'option', value: 'N', help: 'limit the answer length in tokens' },
    { name: 'prompt', kind: 'positional', variadic: true },
  ],
  gated: true,
  stdin: (a, raw) => a.messages === true || (Array.isArray(a.prompt) ? a.prompt.join(' ') : '') === '' || raw.stdinTty !== true,
  async run(a, v) {
    const prompt = Array.isArray(a.prompt) ? a.prompt.join(' ') : '';
    const stdin = typeof v.raw.stdin === 'string' ? v.raw.stdin : null;
    const system = typeof a.system === 'string' ? a.system : undefined;
    const opts: LlmChatOptions = {};
    if (a['max-tokens'] !== undefined) {
      const n = /^\d+$/.test(a['max-tokens'] as string) ? Number(a['max-tokens']) : 0;
      if (!(Number.isSafeInteger(n) && n > 0)) throw new Error('--max-tokens: expected a positive integer');
      opts.maxTokens = n;
    }
    if (a.schema !== undefined && a['schema-file'] !== undefined) throw new Error('--schema and --schema-file cannot be used together');
    if (a.schema !== undefined || a['schema-file'] !== undefined) {
      const [flag, text] = a.schema !== undefined ? ['--schema', a.schema as string] : ['--schema-file', await readSchemaFile(v, a['schema-file'] as string)];
      try {
        opts.schema = schemaFromText(text);
      } catch (e) {
        throw new Error(`${flag}: ${(e as Error).message}`);
      }
    }
    let input: string;
    if (a.messages === true) {
      if (prompt !== '' || system !== undefined) throw new Error('--messages takes the whole conversation from standard input (no prompt, no --system)');
      let all: unknown;
      try {
        all = JSON.parse(stdin ?? '');
      } catch {
        throw new Error('--messages: standard input is not JSON');
      }
      const last = Array.isArray(all) ? (all[all.length - 1] as { role?: unknown; content?: unknown } | undefined) : undefined;
      if (last?.role !== 'user' || typeof last.content !== 'string') throw new Error('--messages: expected an array of {role, content} ending with a user message');
      input = last.content;
      opts.past = { messages: (all as LlmMessage[]).slice(0, -1) };
    } else {
      input = [prompt, stdin ?? ''].filter((x) => x.trim() !== '').join('\n\n');
      if (input === '') throw new Error('llm: empty prompt');
      if (system !== undefined) opts.system = system;
    }
    try {
      return (await chat(input, opts)).text;
    } catch (e) {
      if (e instanceof LlmTruncatedJson) throw new Error(`llm: ${e.message}${opts.maxTokens !== undefined ? ` (--max-tokens ${opts.maxTokens})` : ''}`);
      throw e;
    }
  },
});

/** --schema-file — 요청자 cwd 기준, 그 터미널의 세션 머신에서 읽는다 */
async function readSchemaFile(v: VerbCtx, file: string): Promise<string> {
  let r: FileContent;
  try {
    r = await v.ctx.backend.readFile(resolveAgainst(v.cwd, file));
  } catch (e) {
    throw new Error(`--schema-file: ${file}: ${(e as Error).message}`);
  }
  if (r.unopenable !== undefined) throw new Error(`--schema-file: ${file}: ${r.unopenable.kind === 'binary' ? 'not a text file' : 'too large'}`);
  return r.content;
}

/**
 * 연결 확인 (사용자 결정 2026-09-24) — 훅·스크립트가 "superlite 안인가" 를 한 줄로 판정한다: `superlite ping >/dev/null 2>&1`.
 * 프론트까지 닿으면 자기 카드의 `@id 이름` 을 찍고 0, 못 닿으면 심이 exit 3 (SUPERLITE_SOCK 없음·소켓 접속 실패·데몬의
 * code unreachable). 환경변수 유무만 보는 판정은 프론트가 떨어져 있을 때 틀린다. tmux 없는 터미널은 연결 자체는 되므로 0
 */
registerVerb({
  name: 'ping',
  help: 'Print this terminal\'s @id and name; exit 3 when superlite is not reachable',
  async run(_a, v) {
    if (v.tmux === null) return 'connected (no tmux session)';
    const be = v.ctx.backend;
    if (!be.terminalInfo) return pubId(v.tmux);
    const self = await be.terminalInfo(v.tmux);
    return `${pubId(self.id)} ${self.name}`;
  },
});

registerVerb({
  name: 'card.new',
  help: 'Open a new shell card next to this terminal and register it as a child agent; prints its @id',
  args: [
    { name: 'cwd', kind: 'option', value: 'dir', help: 'working folder (default: this shell\'s cwd)' },
    { name: 'name', kind: 'option' },
    { name: 'role', kind: 'option', help: 'default: worker' },
    { name: 'lane', kind: 'option', help: 'default: inherited from the requester' },
    { name: 'group', kind: 'option', value: 'path', help: 'group path; . and .. are relative to this card\'s group (default: this card\'s group)' },
    { name: 'child', kind: 'flag', help: 'nest the new card under this card' },
    { name: 'command', kind: 'rest', help: 'initial command typed into the new shell' },
  ],
  async run(a, v) {
    const be = cardBackend(v);
    const { ctx } = v;
    const me = v.tmux;
    if (me === null) throw new Error(NO_TMUX_CARD);
    if (a.name !== undefined) checkName(a.name as string);
    const dir = a.cwd !== undefined ? resolveAgainst(v.cwd, a.cwd as string) : v.cwd;
    const mine = ctx.terminals.terminals.list.find((t) => t.tmux?.id === me);
    const place = mine ? ctx.terminals.hostTabFor(mine.id) : null;
    // 그룹은 --group(경로 — `.`·`..` 은 요청자의 그룹 기준), 없으면 요청자 것을 물려받는다 — 캐시가 아니라 지금 읽는다 (바로 앞에
    // `superlite group` 으로 요청자를 옮겼을 수 있다). 요청자 한 장만 읽어 목록 전체 훑기를 피한다 (와이어 v28).
    // 카드로 앉지 못했으면(place 없음 — 요청자가 탭에 없다) 덱이 없어 그룹도 묶음도 없다
    if ((a.group !== undefined || a.child === true) && place === null) throw new Error('요청자가 탭에 앉아 있지 않아 덱이 없다 — --group·--child 를 쓸 수 없다');
    if (a.group !== undefined && a.child === true) throw new Error('--child 와 --group 은 함께 쓸 수 없다 (아래 card 는 주인과 같은 그룹이다)');
    const mineGroup = place === null ? null : await groupOfCard(v, me);
    const group = a.group !== undefined ? resolveGroup(a.group as string, mineGroup) : mineGroup;
    // 자리(그룹·주인)는 보관소 등록 요청에 함께 싣는다 (와이어 v62) — 등록 뒤에 따로 고치면 그 요청이 등록을 앞질러 "없는 card" 로 거절됐다
    const storeOn = ctx.terminals.storeOn();
    if (a.child === true && !(storeOn && ctx.decks.store.cards.has(me))) throw new Error('--child 는 보관소에 남는 터미널 card 에서만 쓴다');
    const seat: CardSeat | undefined = a.child === true ? { owner: me } : storeOn && group !== null ? { group } : undefined;
    const inst = ctx.terminals.createTerminal(place ? { host: place.tabId, groupId: place.groupId } : undefined, { cwd: dir, seat });
    // 뒤에서 — 요청자 탭이 보던 카드(또는 탭 자신)를 되돌린다
    if (place) ctx.editors.setActiveCard(place.groupId, place.tabId, place.activeCard);
    const created = await inst.ready;
    // 등록이 끝난 뒤에 돌려준다 — 받은 @id 로 곧바로 치는 sl group·pin·nest 가 등록을 앞지르지 않게
    await ctx.decks.whenRegistered(created.id);
    if (a.name !== undefined) await ctx.terminals.renameListed(created.id, a.name as string);
    if (!storeOn && group !== null) await ctx.terminals.groupListed(created.id, group);
    const agents = await be.listAgents();
    const parent = agents.find((x) => x.id === me);
    await be.registerAgent({
      id: created.id,
      name: (a.name as string | undefined) ?? created.name,
      role: (a.role as string | undefined) ?? 'worker',
      lane: (a.lane as string | undefined) ?? parent?.lane ?? undefined,
      parent: me,
    });
    const command = a.command as string[] | undefined;
    if (command !== undefined) await be.sendTerminal(created.id, command.map(shellQuote).join(' '), true);
    return pubId(created.id);
  },
});

registerVerb({
  name: 'card.read',
  help: 'Print a card\'s screen (or its scrollback with --lines)',
  args: [
    { name: 'target', kind: 'positional', required: true, help: TARGET_HELP },
    { name: 'lines', kind: 'option', value: 'N', help: 'include the last N lines of scrollback' },
  ],
  async run(a, v) {
    const be = cardBackend(v);
    const id = await resolveCard(v, a.target as string);
    const lines = a.lines !== undefined ? Number(a.lines) : undefined;
    if (lines !== undefined && !(lines > 0)) throw new Error('--lines 는 양의 정수');
    return await be.captureTerminal(id, lines);
  },
});

registerVerb({
  name: 'card.send',
  help: 'Type text into a card followed by Enter',
  args: [
    { name: 'target', kind: 'positional', required: true, help: TARGET_HELP },
    { name: 'no-enter', kind: 'flag', help: 'do not press Enter after the text' },
    { name: 'text', kind: 'rest' },
  ],
  async run(a, v) {
    const be = cardBackend(v);
    const id = await resolveCard(v, a.target as string);
    await be.sendTerminal(id, ((a.text as string[] | undefined) ?? []).join(' '), a['no-enter'] !== true);
    return null;
  },
});

registerVerb({
  name: 'card.close',
  help: 'Ask cards to close (marks the card name; the user confirms when visiting the card)',
  args: [
    { name: 'target', kind: 'positional', variadic: true, help: TARGET_OR_PLUGIN_HELP },
    { name: 'cwd', kind: 'option', value: 'dir', help: 'instead of targets: every card of this workspace sitting in that (deleted) folder' },
  ],
  async run(a, v) {
    const { ctx } = v;
    let ids: string[];
    let plugin: string[] = [];
    if (a.cwd !== undefined) {
      const dead = resolveAgainst(v.cwd, a.cwd as string);
      const list = await cardBackend(v).listTerminals();
      ids = list.filter((t) => onDeadPath(t.cwd, dead)).map((t) => t.id);
      if (ids.length === 0) return `(그 폴더에 앉은 카드 없음: ${dead})`;
    } else {
      const targets = a.target as string[] | undefined;
      if (targets === undefined) throw new Error('missing <target...> or --cwd <dir>');
      // 플러그인 탭·카드는 그 뷰의 ctx.tabId 로 지목한다 — 터미널 목록이 아니라 이 창의 모든 세션에서 찾고, 카드 제어 백엔드가 없어도 된다
      // (ticket plugin-card-open-after-close)
      plugin = targets.filter((t) => t.startsWith('plugin:'));
      const terms = targets.filter((t) => !t.startsWith('plugin:'));
      if (terms.length > 0) cardBackend(v);
      ids = await Promise.all(terms.map((t) => resolveCard(v, t)));
    }
    const reason = a.cwd !== undefined ? `워크트리가 삭제되었습니다: ${a.cwd}` : '에이전트가 닫기를 요청했습니다';
    for (const id of ids) await ctx.terminals.requestClose(id, reason);
    for (const t of plugin) await requestPluginCardClose(t, reason);
    return [...ids.map((id) => `close requested ${pubId(id)}`), ...plugin.map((t) => `close requested ${t}`)].join('\n');
  },
});

/**
 * 자기 카드 (ticket card-hierarchy, 사용자 결정 2026-09-19) — 요청자 자신의 tmux 세션을 terminalInfo 로 읽어 카드
 * 사실(id·name·group·deck(덱 id, 늘 있다)·deckName·cwd·root)과 등록 정보(agent·role·lane·parent)를 JSON 한 줄로 낸다 — jq 등 JSON 도구로 파이프를
 * 잇기 위함이다 (사용자 결정 2026-09-19). 없는 값은 키 자체를 내지 않는다 (`jq -r .group` 은 없어도 null 을 준다). parent 는
 * 상위의 `@id` — 이름은 `agent list` 가 안다. id·parent 는 바깥 식별자 `@N` (pubId). `agent whoami` 와 별개다: 그쪽은 등록부 한 줄이라 그룹을 모른다
 * (그룹은 등록부가 아니라 세션 환경에 산다). 미등록 카드도 답을 받는다
 */
registerVerb({
  name: 'whoami',
  help: 'Print this terminal\'s card facts and registration as one JSON line',
  async run(_a, v) {
    const be = v.ctx.backend;
    if (!be.terminalInfo) throw new Error('이 세션의 백엔드는 카드 조회를 지원하지 않는다');
    if (v.tmux === null) throw new Error(NO_TMUX_CARD);
    // 목록 전체가 아니라 이 세션만 읽는다 (와이어 v28) — listTerminals·listAgents 는 세션 수만큼 프로세스를 띄워
    // 자기 한 장을 묻는 데 1초대가 걸렸다 (2026-09-21 whoami 지연)
    const self = await be.terminalInfo(v.tmux);
    const reg = self.registration;
    const owner = v.ctx.decks.store.cards.get(v.tmux)?.owner;
    return JSON.stringify({
      id: pubId(self.id),
      name: self.name,
      ...(self.group ? { group: self.group } : {}),
      deck: pubId(self.deck),
      ...(self.deckName ? { deckName: self.deckName } : {}),
      cwd: self.cwd,
      ...(self.root ? { root: self.root } : {}),
      ...(reg ? { agent: reg.name } : {}),
      ...(reg?.role ? { role: reg.role } : {}),
      ...(reg?.lane ? { lane: reg.lane } : {}),
      ...(reg?.parent ? { parent: pubId(reg.parent) } : {}),
      // 주인 card (와이어 v62) — 이 card 가 그 아래에 묶였다. 에이전트 등록의 parent 와는 별개다 (card 목록의 묶음)
      ...(owner ? { owner: pubId(owner) } : {}),
    });
  },
});

/**
 * 카드 그룹 동사 group·ungroup (ticket card-hierarchy, 와이어 v28) — 그룹은 한 덱(탭 하나에 붙은 카드 묶음) 안에서만 뜻이 있고 전역이
 * 아니다 (사용자 결정 2026-09-22): 같은 이름을 다른 덱에서 써도 서로 다른 그룹이다. 덱의 어느 카드든 들어간다 — 탭 자리를 맡은
 * 카드도 예외가 아니다 (덱은 일급 객체, 호스트라는 특별한 카드는 없다 — 사용자 결정 2026-09-22 후반).
 * `superlite group <이름> <대상…>` 은 대상 카드들을 그 그룹에(없으면 생성,
 * 다른 그룹이면 이동), `superlite ungroup <대상…>` 은 그룹에서 뺀다. 그룹은 별도 객체가 아니라 카드의 tmux 세션 환경변수에
 * 남는 이름 — 마지막 카드가 빠지면 그룹도 사라진다. 카드 목록·사이드바가 같은 이름끼리 헤더 아래 모아 보인다. 부모·자식
 * 관계는 없다 (사용자 결정 2026-09-15). 최상위 동사인 이유: 그룹은 카드 하나의 속성이 아니라 여러 카드를 아우르는 단위이고
 * 이후 동사(orchestrate 등)도 터미널 중심이라 card 접두사가 필요 없다 (사용자 결정 2026-09-18). 대상 해석은 seatCard (플러그인 card 포함)
 */
async function groupCards(v: VerbCtx, spec: string | null, targets: string[]): Promise<string> {
  const be = v.ctx.backend;
  if (!be.listTerminals || !be.listAgents || !be.groupTerminal) throw new Error('이 세션의 백엔드는 카드 그룹을 지원하지 않는다');
  const cards = await Promise.all(targets.map((t) => seatCard(v, t)));
  // 그룹은 경로다 (와이어 v62) — `.`·`..` 로 시작하면 요청한 card 의 그룹 기준. ungroup(spec null)은 대상마다 한 단계 위 그룹으로
  const relative = spec !== null && /^\.\.?(\/|$)/.test(spec);
  if (relative && v.tmux === null) throw new Error(`"${spec}": 상대 그룹은 card 안에서만 쓸 수 있다`);
  const fixed = spec === null ? null : resolveGroup(spec, relative ? await groupOfCard(v, (await serviceCard(v, v.tmux!)) ?? v.tmux!) : null);
  const out: string[] = [];
  for (const { id, as } of cards) {
    const group = spec === null ? parentGroup(await groupOfCard(v, id)) : fixed;
    await v.ctx.terminals.groupListed(id, group);
    out.push(group === null ? `ungrouped ${as}` : `grouped ${as} → ${group}`);
  }
  return out.join('\n');
}
/** card 의 지금 그룹 — 터미널은 그 세션 한 장만 읽는다 (보관소가 tmux 세션 환경에 거울로 적는다). 플러그인 card 는 tmux 세션이 없어 보관소 거울의 값 */
async function groupOfCard(v: VerbCtx, id: string): Promise<string | null> {
  const stored = v.ctx.decks.store.cards.get(id);
  if (stored?.kind === 'plugin') return stored.group;
  const be = v.ctx.backend;
  return be.terminalInfo ? (await be.terminalInfo(id)).group : null;
}

registerVerb({
  name: 'group',
  help: 'Put cards into a group of this deck (created if missing; a/b nests b in a; . and .. are relative to this card\'s group)',
  args: [
    { name: 'group', kind: 'positional', required: true },
    { name: 'target', kind: 'positional', variadic: true, required: true, help: TARGET_OR_PLUGIN_HELP },
  ],
  run: (a, v) => groupCards(v, a.group as string, a.target as string[]),
});

registerVerb({
  name: 'ungroup',
  help: 'Take cards out of their group (one level up)',
  args: [{ name: 'target', kind: 'positional', variadic: true, required: true, help: TARGET_OR_PLUGIN_HELP }],
  run: (a, v) => groupCards(v, null, a.target as string[]),
});

/**
 * 묶음 동사 nest·unnest (ticket card-group-anonymous-nested, 사용자 결정 2026-11-30, 와이어 v62) — card 를 다른 card(주인)의 아래에 넣고 뺀다.
 * 묶음은 만들거나 해제하는 객체가 아니다: 아래 card 가 있는 card 가 card 목록에서 자기를 맨 위로 한 묶음으로 그려질 뿐이고, 아래 card 가
 * 다 빠지면 보이지 않는다. 값은 보관소 card 의 owner. 아래 card 는 주인과 같은 그룹이 되고(주인의 그룹을 바꾸면 따라간다), 주인이 닫히면
 * 한 단계 위로 풀린다. unnest 는 한 단계 위(주인의 주인, 없으면 묶음 밖)로. 새 card 를 처음부터 아래에 만드는 것은 card new --child.
 * 그룹·고정과 같은 이유로 최상위 동사다. 대상 해석은 seatCard (플러그인 card 포함)
 */
async function nestCards(v: VerbCtx, owner: string | null, targets: string[]): Promise<string> {
  const be = v.ctx.backend;
  const { decks } = v.ctx;
  if (!be.listTerminals || !be.listAgents || !v.ctx.terminals.storeOn()) throw new Error('이 세션의 백엔드는 카드 묶음을 지원하지 않는다');
  const top = owner === null ? null : await seatCard(v, owner);
  const cards = await Promise.all(targets.map((t) => seatCard(v, t)));
  const out: string[] = [];
  for (const { id, as } of cards) {
    const card = decks.store.cards.get(id);
    if (!card) throw new Error(`보관소에 없는 card: ${as}`);
    if (top !== null) {
      if (decks.store.cards.get(top.id)?.deck !== card.deck) throw new Error(`${as} 와 ${top.as} 는 같은 덱에 있어야 한다`);
      await decks.setOwner(id, top.id);
      out.push(`nested ${as} under ${top.as}`);
    } else if (!card.owner) {
      out.push(`not nested ${as}`);
    } else {
      await decks.setOwner(id, decks.store.cards.get(card.owner)?.owner ?? null);
      out.push(`unnested ${as}`);
    }
  }
  return out.join('\n');
}

registerVerb({
  name: 'nest',
  help: 'Nest cards under an owner card (shown as one bundle with the owner on top)',
  args: [
    { name: 'owner', kind: 'positional', required: true, help: TARGET_OR_PLUGIN_HELP },
    { name: 'target', kind: 'positional', variadic: true, required: true, help: TARGET_OR_PLUGIN_HELP },
  ],
  run: (a, v) => nestCards(v, a.owner as string, a.target as string[]),
});

registerVerb({
  name: 'unnest',
  help: 'Take cards out from under their owner card (one level up)',
  args: [{ name: 'target', kind: 'positional', variadic: true, required: true, help: TARGET_OR_PLUGIN_HELP }],
  run: (a, v) => nestCards(v, null, a.target as string[]),
});

/**
 * 카드 고정 동사 pin·unpin (ticket card-group-demo-review, 사용자 결정 2026-11-23, 와이어 v59) — 고정된 카드는 자기 그룹(그룹이 없으면 그룹 밖
 * 구역)의 맨 위에 모이고 카드 목록에서 끌어 그 구역을 벗어나지 못한다. 값은 보관소 card 의 pinned 라 재접속·다른 창에서도 같다.
 * 그룹과 같은 이유로 최상위 동사다. 대상 해석은 seatCard (플러그인 card 포함)
 */
async function pinCards(v: VerbCtx, on: boolean, targets: string[]): Promise<string> {
  const be = v.ctx.backend;
  if (!be.listTerminals || !be.listAgents) throw new Error('이 세션의 백엔드는 카드 고정을 지원하지 않는다');
  const cards = await Promise.all(targets.map((t) => seatCard(v, t)));
  for (const { id } of cards) await v.ctx.decks.setPinned(id, on);
  return cards.map(({ as }) => `${on ? 'pinned' : 'unpinned'} ${as}`).join('\n');
}

registerVerb({
  name: 'pin',
  help: 'Pin cards to the top of their group',
  args: [{ name: 'target', kind: 'positional', variadic: true, required: true, help: TARGET_OR_PLUGIN_HELP }],
  run: (a, v) => pinCards(v, true, a.target as string[]),
});

registerVerb({
  name: 'unpin',
  help: 'Unpin cards',
  args: [{ name: 'target', kind: 'positional', variadic: true, required: true, help: TARGET_OR_PLUGIN_HELP }],
  run: (a, v) => pinCards(v, false, a.target as string[]),
});

// 백그라운드 서비스(ticket background-service — 동사 service.start|stop|list·서비스 이벤트 훅)와 그 위의 플러그인 앱(ticket
// plugin-apps — 동사 app.start|stop|list·팔레트 항목). 모듈 평가 순환(verbs → plugin → pluginApps → verbs) 때문에 둘 다 최상위
// 부작용이 없다 — 내장 동사가 다 선 뒤 여기서 한 번, services 가 먼저 (pluginApps 가 그 이벤트를 구독한다)
initServices();
initPluginApps();
initPluginMain();
initPluginRenderer();

/**
 * 바깥 식별자 (사용자 결정 2026-09-24) — 카드·에이전트의 id 는 셸 밖에서 `@N` 으로 보인다. tmux 의 `$N` 은 셸이 `$154` 를 `$1`+`54`
 * 로 펼쳐 따옴표가 필요했고, 그 우회로 맨 숫자를 id 로 받느라 숫자 이름에 `name:` 접두사가 필요했다. 내부 id·와이어·등록부는
 * `$N` 그대로 — 동사 경계(입력 refId, 출력 pubId)에서만 바꾼다. `@this` 는 요청자 자신, `@parent` 는 요청자의 등록 parent.
 * 이름은 `@` 로 시작할 수 없으므로(cardNameError — 카드 이름·등록 이름 공통) `@` 로 시작하면 늘 id·지칭이고 아니면 늘 이름이다.
 * 옛 `$id`·맨 숫자 id·`name:` 은 폐기
 */
function pubId(id: string): string {
  return id.startsWith('$') ? `@${id.slice(1)}` : id;
}

function checkName(name: string): void {
  const bad = cardNameError(name);
  if (bad !== null) throw new Error(bad);
}

/** `@…` 지칭 → 내부 id. 이름이면 null, 모르는 `@…` 는 에러 */
async function refId(v: VerbCtx, ref: string): Promise<string | null> {
  if (!ref.startsWith('@')) return null;
  if (ref === '@this') {
    if (v.tmux === null) throw new Error(NO_TMUX_CARD);
    return v.tmux;
  }
  if (ref === '@parent') {
    if (v.tmux === null) throw new Error(NO_TMUX_CARD);
    const me = (await agentBackend(v).listAgents()).find((a) => a.id === v.tmux);
    if (!me) throw new Error(`미등록 (${pubId(v.tmux)}) — @parent 를 쓸 수 없다`);
    if (!me.parent) throw new Error(`등록에 parent 가 없다 (${me.name} ${pubId(me.id)})`);
    return me.parent;
  }
  if (/^@\d+$/.test(ref)) return `$${ref.slice(1)}`;
  throw new Error(`알 수 없는 지칭: ${ref} (@N, @this, @parent — 이름은 @ 로 시작하지 않는다)`);
}

/** 카드 대상 — `@…` 지칭(refId)이면 그 id(존재 확인), 아니면 등록 이름(resolveAgent — 모호하면 에러), 그것도 없으면 tmux 세션 이름
 *  (서버 전체, 유일할 때만) */
async function resolveCard(v: VerbCtx, ref: string): Promise<string> {
  const be = v.ctx.backend;
  const id = await refId(v, ref);
  if (id !== null) {
    const list = await be.listTerminals!(true);
    if (!list.some((t) => t.id === id)) throw new Error(`없는 카드: ${pubId(id)}`);
    return id;
  }
  const agents = await be.listAgents!();
  if (agents.some((a) => a.name === ref)) return (await resolveAgent(v, agents, ref)).id;
  const byName = (await be.listTerminals!(true)).filter((t) => t.name === ref);
  if (byName.length === 1) return byName[0].id;
  if (byName.length === 0) throw new Error(`없는 카드: ${ref}`);
  throw new Error(`모호한 이름 ${ref}: ${byName.map((t) => pubId(t.id)).join(', ')} — @id 로 지목한다`);
}

/** 자리 동사(group·nest·pin)의 대상 — 보관소 card 의 id 와 출력에 적을 지칭 (ticket sl-card-verbs-plugin-card). 터미널 card 는 resolveCard
 *  그대로. 플러그인 card 는 `plugin:…` 탭 id(card close 와 같은 지목), 또는 그 card 가 연 서비스의 tmux 세션 `@N`·`@this` — card 안의
 *  셸이 ping·whoami 로 받는 id 인데, 서비스 세션은 터미널 목록에 없어 resolveCard 가 찾지 못한다 */
async function seatCard(v: VerbCtx, ref: string): Promise<{ id: string; as: string }> {
  if (ref.startsWith('plugin:')) {
    const hit = storedPluginCard(v.ctx, ref);
    if (!hit) throw new Error(`없는 카드: ${ref}`);
    return { id: hit.id, as: ref };
  }
  const tmux = await refId(v, ref);
  const card = tmux === null ? null : await serviceCard(v, tmux);
  if (card !== null) return { id: card, as: pubId(tmux!) };
  const id = await resolveCard(v, tmux === null ? ref : pubId(tmux));
  return { id, as: pubId(id) };
}
/** 그 tmux 세션이 플러그인 card 가 연 서비스의 것이면 그 card 의 보관소 id — 아니면 null */
async function serviceCard(v: VerbCtx, tmux: string): Promise<string | null> {
  const svc = (await v.ctx.backend.serviceList?.())?.find((s) => s.id === tmux);
  return svc?.owner != null && v.ctx.decks.store.cards.has(svc.owner) ? svc.owner : null;
}

/** wtree post-destroy 훅의 on_dead_path 와 같은 규칙 — 그 경로 자체·하위, 삭제된 cwd 의 ' (deleted)' 접미 */
function onDeadPath(cwd: string, dead: string): boolean {
  const base = cwd.endsWith(' (deleted)') ? cwd.slice(0, -' (deleted)'.length) : cwd;
  return base === dead || base.startsWith(`${dead}/`);
}

/** 상대 경로를 요청자 cwd 기준으로 절대화 (Windows 드라이브 경로 포함). 절대 경로·cwd 없음은 그대로 — open·download·card 공통 */
function resolveAgainst(cwd: string, p: string): string {
  if (/^([A-Za-z]:|\/)/.test(p)) return p;
  const base = cwd.replace(/[\\/]+$/, '');
  return base === '' ? p : `${base}/${p}`;
}

/** 초기 명령 인자 하나를 대화형 셸이 같은 argv 로 되읽게 인용 — 안전 문자만이면 그대로, 아니면 작은따옴표
 *  (내부 ' 는 '\'' — 옛 post-create 훅과 같은 규칙) */
function shellQuote(a: string): string {
  return /^[A-Za-z0-9_\-./=:@%+,]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`;
}

/** 등록 한 줄 — `이름 (@id)` 뒤에 있는 필드만 `key=값`, parent 는 목록에서 이름을 찾아 `이름 (@id)` */
function agentLine(a: AgentInfo, all: AgentInfo[]): string {
  const cols = [`${a.name} (${pubId(a.id)})`];
  if (a.role) cols.push(`role=${a.role}`);
  if (a.lane) cols.push(`lane=${a.lane}`);
  if (a.parent) {
    const pa = all.find((x) => x.id === a.parent);
    cols.push(`parent=${pa ? `${pa.name} (${pubId(pa.id)})` : pubId(a.parent)}`);
  }
  cols.push(`session=${a.session}`);
  if (a.root) cols.push(`root=${a.root}`);
  return cols.join('  ');
}

/** 이름 또는 `@…` 지칭(refId)으로 에이전트 하나를 고른다 — 없으면 에러, 이름이 여럿에 맞으면 후보를 나열하며 `@id` 지목을 요구 */
async function resolveAgent(v: VerbCtx, list: AgentInfo[], ref: string): Promise<AgentInfo> {
  const id = await refId(v, ref);
  if (id !== null) {
    const hit = list.find((a) => a.id === id);
    if (!hit) throw new Error(`없는 에이전트: ${pubId(id)}`);
    return hit;
  }
  const hits = list.filter((a) => a.name === ref);
  if (hits.length === 1) return hits[0];
  if (hits.length === 0) throw new Error(`없는 에이전트: ${ref}`);
  throw new Error(`모호한 이름 ${ref}: ${hits.map((a) => `${a.name} (${pubId(a.id)})`).join(', ')} — @id 로 지목한다`);
}

/** 요청자가 준 절대 경로 → full('/' 구분 절대 경로 — 폴더 열기·browseDir 용)과 wire(파일
 *  단건 RPC 용 — 루트 안이면 상대화, 밖이면 절대 경로 그대로. readFile/stat 은 절대 경로
 *  허용 — OS 드롭과 같은 규칙). 드라이브 경로(Windows)만 '\\' 를 '/' 로 — unix 는 '\\' 가
 *  파일명 문자다 */
function requestPath(rootPath: string, abs: string): { full: string; wire: string } {
  const win = /^[a-zA-Z]:/.test(abs);
  const full = win ? abs.replaceAll('\\', '/') : abs;
  const root = (win ? rootPath.replaceAll('\\', '/') : rootPath).replace(/\/+$/, '');
  const inRoot =
    root !== '' &&
    (win ? full.toLowerCase().startsWith(`${root.toLowerCase()}/`) : full.startsWith(`${root}/`));
  return { full, wire: inRoot ? full.slice(root.length + 1) : full };
}

/** 활성 세션의 백엔드 — 종전 싱글턴 이름 유지 (monaco·QuickInput·commands 가 쓴다) */
export const backend: ThinBackend = viewOf(() => ctx().backend);

/** 활성 탭이 빈 세션이면 그 id — 폴더 열기가 새 탭 대신 그 자리를 교체하게 하는 인자 */
function replaceTarget(): string | undefined {
  return activeSessionEmpty() ? sessions.activeId : undefined;
}

/**
 * 백엔드 자체 HTTP API(/ssh/*) 주소 — 데몬 와이어(/ws) 밖에서 백엔드가 직접 응답하는
 * 첫 표면이다 (주소·연결은 백엔드 소유 — ws docs/decision/remote-ssh.md). 웹은 같은
 * 오리진 상대 경로(인증은 쿠키), 앱은 주입된 WS endpoint 에서 오리진·토큰을 유도한다.
 * mock 은 null — 호출측(원격 탐색기)이 UI 를 감추는 신호다.
 */
export function backendApiUrl(path: string, query: Record<string, string> = {}): string | null {
  const q = new URLSearchParams(query);
  if (injected) {
    const u = new URL(injected.replace(/^ws/, 'http'));
    const t = u.searchParams.get('tkn');
    if (t !== null) q.set('tkn', t);
    const qs = q.toString();
    return `${u.origin}${path}${qs ? `?${qs}` : ''}`;
  }
  if (!webBackend) return null;
  const qs = q.toString();
  return `${path}${qs ? `?${qs}` : ''}`;
}

/**
 * '폴더 열기' 확정의 단일 진입점 — 환경 분기가 여기 숨어 퀵인풋·원격 탐색기는 환경을
 * 모른다. 앱·웹 모두 "새 세션 탭 추가"이되, 활성 탭이 빈 세션이면 그 자리를 교체한다 (시작
 * 페이지에서 열기 흐름). 앱은 native 커맨드 open_folder_path invoke (검증·세션 등록은
 * native 소유 — sessions-changed 반향으로 탭이 생긴다), 웹은 front 세션 관리자가
 * ?folder= 연결을 하나 더 연다. mock 은 무동작.
 * opts.mode: 'replace' 는 활성 탭이 비어 있지 않아도 대체한다 (VS Code 원격의 "현재 창에
 * 연결" — 웹은 openWebFolder replace, 앱은 invoke 후 replaceAppSession). 'new' 는 활성 탭이
 * 빈 세션이어도 남기고 새 탭을 배경에 더한다 — 현재 탭이 활성으로 남는다 (원격 탐색기의
 * "새 탭에 연결", 2026-09-05). 생략은 기본 — 활성 빈 탭만 제자리 교체. */
export function openFolder(root: string, opts: { mode?: OpenMode } = {}): void {
  // 원격 세션 안의 '폴더 열기' — 퀵인풋의 browseDir 는 원격 데몬을 탐색하므로 확정된
  // 절대 경로는 그 호스트의 경로다 (VS Code 원격 창의 Open Folder 와 동일). 세션 root 표기
  // (ssh://host/path)로 되돌려 relay 가 원격으로 해석하게 한다
  const active = sessions.list.find((t) => t.id === sessions.activeId);
  const host = active?.root ? remoteHost(active.root) : null;
  if (host !== null && !root.startsWith('ssh://')) root = `ssh://${host}${root}`;
  if (tauri) {
    // 빈 탭은 native 가 제자리 교체(replace id), 비어 있지 않은 탭의 대체는 invoke 뒤
    // 이전 탭을 닫는 front 뒷정리다 (native replace 는 root 없는 세션만 받는다)
    const prevId = sessions.activeId;
    // 'replace' 도 활성 탭이 비어 있으면 native 제자리 교체를 쓴다 — 대상이 이미 열려 있어
    // native 가 포커스만 옮기면 교체 슬롯은 건드리지 않으므로 Welcome 탭이 남는다 (2026-09-05)
    const emptyTarget = opts.mode === 'new' ? undefined : replaceTarget();
    // 'new' 는 배경 열기 — sessions-changed 가 invoke 응답보다 먼저 올 수 있어 예약이 앞선다
    if (opts.mode === 'new') openInBackground(root);
    // native 가 canonicalize·디렉토리 검증을 한다 — 잘못된 경로(오타·부재)는 reject 로
    // 오므로 알림으로 드러낸다 (경로 퀵인풋은 자동완성 없이도 타이핑 확정을 허용한다)
    void tauri.core
      .invoke('open_folder_path', { path: root, replace: emptyTarget })
      .then(() => {
        if (opts.mode === 'replace' && emptyTarget === undefined) replaceAppSession(prevId, root);
      })
      .catch((e) => {
        cancelBackground(root);
        notify('error', `폴더를 열 수 없습니다: ${String(e)}`);
      });
    return;
  }
  if (!webBackend) return;
  openWebFolder(root, opts.mode);
}

/** 탐색기 폴더 우클릭의 Open 하위 메뉴 (ticket explorer-open-submenu, 사용자 결정 2026-12-06) — path 는 탐색기 경로(워크스페이스 상대,
 *  밖이면 절대). 모두 지금 세션에 연다: Terminal 은 그 폴더에서 시작하는 터미널 탭, Explorer 는 그 폴더의 폴더 탭(openFolderTab), 그
 *  아래는 플러그인이 api.folderOpen 으로 더한 항목(활성 세션 머신에서 켜지는 인스턴스의 것 — run 은 그 세션 머신의 절대 경로를 받는다) */
export function folderOpenMenu(path: string): ContextMenuItem {
  const dir = toAbsPath(path, ctx().workbench.workbench.rootPath);
  return {
    label: 'Open',
    icon: 'folder-opened',
    submenu: [
      { label: 'Terminal', icon: 'terminal', run: () => void ctx().terminals.createTerminal(undefined, { cwd: dir }) },
      { label: 'Explorer', icon: 'files', run: () => openFolderTab(path) },
      ...visibleFolderOpeners().map((it) => ({
        label: it.title,
        icon: it.icon,
        run: () => void Promise.resolve().then(() => it.run(dir)).catch((e: unknown) => notify('error', `${it.title}: ${errText(e)}`)),
      })),
    ],
  };
}

/** OS 폴더 다이얼로그 열기 (앱 전용) — 팔레트 커맨드·퀵인풋의 두 번째 Ctrl+O 가
 *  공유한다. 활성 빈 탭의 교체 판단(replace)을 한 곳에 모은다 */
export function openFolderDialog(): void {
  void tauri?.core.invoke('open_folder', { replace: replaceTarget() });
}

/**
 * 강제 정리 확인 — 승인 시 백엔드 POST /daemon/clean(host 는 실패 세션의 root 에서) 로
 * `superlite-daemon --clean` 을 원격(로컬 세션이면 로컬)에서 실행하고, 결과를 알림으로 보인
 * 뒤 그 세션을 재접속한다. 사용자 승인 없이는 아무것도 죽이지 않는다 (ticket daemon-cleanup)
 */
export async function confirmDaemonClean(): Promise<void> {
  const backend = daemonClean.pending;
  if (backend === null) return;
  daemonClean.pending = null;
  daemonClean.busy = true;
  try {
    const root = rootOfBackend(backend);
    const host = root === null ? null : remoteHost(root);
    const url = backendApiUrl('/daemon/clean', host === null ? {} : { host });
    if (url === null) throw new Error('원격 미지원 환경');
    const res = await fetch(url, { method: 'POST' });
    const text = await res.text();
    if (!res.ok) throw new Error(text || `HTTP ${res.status}`);
    notify('info', `데몬 정리:\n${text.trim() || '(정리할 것 없음)'}`);
    reconnectSession(backend);
  } catch (e) {
    notify('error', `데몬 정리 실패: ${errText(e)}`);
  } finally {
    daemonClean.busy = false;
  }
}
daemonClean.onConfirm = confirmDaemonClean;

/** 영구 실패 뒤 사용자 주도 재접속 (시작 페이지·탐색기 Retry) — 활성 세션을 다시 연다 */
export function retryActiveConnection(): void {
  const c = activeSessionCtx();
  if (c) reconnectSession(c.backend);
}
