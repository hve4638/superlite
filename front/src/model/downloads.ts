import { computed, markRaw, reactive, toRaw } from 'vue';
import type { ThinBackend } from '../backend/types';
import { ctx } from './ctx';
import { baseName, openDownloads } from './editors';
import { errText, notify } from './notifications';
import { sessionCtxOf, sessions } from './sessions';
import { tauri } from './tauri';
import { downloadEntry, newResume, savedTo, type Downloaded, type DownloadResume } from './transfer';
import { ownerWindow, subWindow, windowLabel } from './window';
import { openContextMenu } from './workbench';

/**
 * 셸 심 `superlite download <경로>` 의 확인 대기열 (ticket cli-control-discussion) — 다운로드는
 * 반드시 사용자가 묻고 실행한다 (사용자 결정 2026-09-11). 요청은 탐색기 아래 Download 뷰에 한
 * 줄로 뜨고 확인·취소로 답한다. 심은 기본으로 바로 돌아가고(host.ts 'queued'), `--wait` 일 때만 답이 올
 * 때까지 기다린다 (타임아웃 없음 — 프론트 연결이 끊기면 데몬이 에러 회신). 목록은 페이지 전역 — 항목이 자기
 * 세션의 backend 를 들고 있어 사용자가 다른 탭으로 옮겨 가 확인해도 요청한 세션에서 받는다.
 * 정렬(ordered): 선택이 필요한 대기 항목이 항상 위, 그 안과 나머지는 최신순 — 답하면 최신순
 * 자리로 돌아간다 (2026-09-12 사용자 요구). 전체 기록은 에디터 탭(DownloadsView, 크롬의 "모든
 * 다운로드 보기"). ponytail: 끝난 항목은 × 로 지운다, 자동 정리 없음
 * 탐색기·편집기의 "Download" (downloadNow) 도 같은 목록에 오른다 — 사용자가 메뉴로 직접 고른 것이라 확인
 * 없이 곧바로 running (ticket explorer-download-in-sidebar). 완료·실패는 항목 상태와 함께 우측 하단 알림도
 * 낸다 — 목록만으로는 시각적 피드백이 적다 (사용자 결정 2026-10-06, 전날 알림 대체를 번복). 앱의 "Open Folder" 는
 * 알림 버튼과 완료 행의 폴더 아이콘 둘 다. 받는 중 중단은 없다.
 * 실패한 항목은 실패 알림과 행의 Retry 버튼으로 다시 받고, 행 우클릭 메뉴에 Retry·Save As...·Open Folder 가 있다 (앱은 고른
 * 위치와 남은 .part 에서 이어 받는다 — 원격에서 처음부터 다시 받지 않게, ticket download-write-sharing-violation).
 * 목록은 메인 창에만 있다 — 서브 창에서 시작한 다운로드는 소속 메인 창이 받는다 (아래 "서브 창 → 메인 창",
 * ticket sub-window-sidebar-remove)
 */
export type DownloadState = 'pending' | 'running' | 'done' | 'cancelled' | 'failed';

export interface DownloadItem {
  id: number;
  path: string;
  name: string;
  kind: 'file' | 'directory';
  /** 요청이 온 세션 표시용 */
  session: string;
  /** 요청 시각 (epoch ms) */
  at: number;
  state: DownloadState;
  error: string | null;
  /** 받는 중 진행률 (0~100, 총량을 아직 모르면 null) */
  percent: number | null;
  /** 다 받은 파일의 해시 대조 중 (앱) — 행이 validating... 으로 보인다 */
  validating: boolean;
  /** 완료 결과 — 저장 위치 문구(툴팁)와 앱의 "Open Folder" 액션 */
  result: Downloaded | null;
  /** @internal 확인·취소가 심의 응답을 푼다 */
  settle: (ok: boolean) => void;
  backend: ThinBackend;
  /** @internal 앱 이어받기 상태 — 같은 항목의 Retry 가 이어 쓴다 */
  resume: DownloadResume;
}

/** items 는 최신이 앞 (unshift) */
export const downloads = reactive({ items: [] as DownloadItem[] });

/** 표시 순서 — 대기 항목 먼저(최신순), 그 뒤 나머지(최신순) */
export const orderedDownloads = computed<DownloadItem[]>(() => [
  ...downloads.items.filter((d) => d.state === 'pending'),
  ...downloads.items.filter((d) => d.state !== 'pending'),
]);

export const pendingDownloads = computed(() => downloads.items.filter((d) => d.state === 'pending').length);

let nextId = 1;
/** 확인된 전송의 직렬 큐 — 실패해도 다음이 이어진다 (각 항목이 자기 결과를 받는다) */
let chain: Promise<unknown> = Promise.resolve();

function addItem(
  backend: ThinBackend,
  session: string,
  path: string,
  kind: 'file' | 'directory',
  state: DownloadState,
  settle: (ok: boolean) => void = () => {},
): DownloadItem {
  // reactive 로 만든 뒤 push — 이후 갱신이 이 참조로 state 를 바꾸므로 원본 객체면 뷰가 갱신되지 않는다
  const item: DownloadItem = reactive({
    id: nextId++,
    path,
    name: baseName(path),
    kind,
    session,
    at: Date.now(),
    state,
    error: null,
    percent: null,
    validating: false,
    result: null,
    backend,
    settle,
    resume: markRaw(newResume()),
  });
  downloads.items.unshift(item);
  return item;
}

/** 전송 — 직렬 큐에 얹고 결과를 항목 상태로. 완료면 resolve, 저장 대화상자 취소·실패면 reject.
 *  backend 는 항목의 것(reactive 프록시)이 아니라 원본을 받는다 */
function transferItem(item: DownloadItem, backend: ThinBackend): Promise<void> {
  item.state = 'running';
  const progress = (done: number, total: number): void => {
    item.percent = total > 0 ? Math.floor((done / total) * 100) : null;
  };
  // 전송 슬롯이 하나(transfer)라 직렬 큐 — 일괄 허용이 동시에 여럿을 밀어 넣어도 차례로 받는다
  const job = chain.then(() => downloadEntry(item.path, item.kind, backend, progress, item.resume, (on) => {
      item.validating = on;
    })).then(
    (got) => {
      if (!got) {
        item.state = 'cancelled';
        throw new Error('저장 대화상자를 취소했다');
      }
      item.state = 'done';
      item.result = got;
      notify('info', got.message, got.action);
    },
    (e) => {
      item.state = 'failed';
      item.error = errText(e);
      notify('error', `Downloading ${item.name} failed: ${item.error}`, { label: 'Retry', run: () => retryDownload(item.id) });
      throw e instanceof Error ? e : new Error(item.error);
    },
  );
  chain = job.catch(() => {});
  return job;
}

/** 항목 등록 + 전송 — confirm 이면 확인 대기(pending)로 올리고 사용자가 확인하면 받는다, 아니면 곧바로 running.
 *  done 은 받으면 resolve, 취소·실패면 reject */
function enqueue(
  backend: ThinBackend,
  session: string,
  path: string,
  kind: 'file' | 'directory',
  confirm: boolean,
): { item: DownloadItem; done: Promise<void> } {
  if (!confirm) {
    const item = addItem(backend, session, path, kind, 'running');
    return { item, done: transferItem(item, backend) };
  }
  let item!: DownloadItem;
  const done = new Promise<void>((resolve, reject) => {
    item = addItem(backend, session, path, kind, 'pending', (ok) => {
      if (!ok) {
        item.state = 'cancelled';
        reject(new Error('사용자가 취소했다'));
        return;
      }
      transferItem(item, backend).then(resolve, reject);
    });
  });
  return { item, done };
}

/** 요청 등록 — 사용자가 확인하면 전송까지 끝난 뒤 resolve, 취소·실패면 reject (심에 에러로 간다).
 *  tab 은 요청한 세션 탭 — 목록 표시는 이름, 서브 창이 메인 창에 넘길 때는 세션 키(id) */
export function requestDownload(
  backend: ThinBackend,
  tab: { id: string; name: string },
  path: string,
  kind: 'file' | 'directory',
): Promise<void> {
  if (subWindow) {
    return viaMain(tab.id, path, kind, true).then((s) => {
      if (s.state !== 'done') throw new Error(s.error ?? s.state);
    });
  }
  return enqueue(backend, tab.name, path, kind, true).done;
}

/** 탐색기·편집기 "Download" — 확인 없이 곧바로 받는다. backend·세션 표시는 활성 세션 것.
 *  끝나면(완료·취소·실패 모두) resolve — 결과는 항목이 보여 준다. 여러 개는 호출자가 차례로 await */
export function downloadNow(path: string, kind: 'file' | 'directory'): Promise<void> {
  if (subWindow) return viaMain(sessions.activeId, path, kind, false).then((s) => noticeHere(s, path));
  const { backend } = ctx();
  const session = sessions.list.find((t) => t.id === sessions.activeId)?.name ?? '';
  return enqueue(backend, session, path, kind, false).done.catch(() => {});
}

export function confirmDownload(id: number): void {
  const it = downloads.items.find((i) => i.id === id);
  if (it?.state === 'pending') it.settle(true);
}

export function cancelDownload(id: number): void {
  const it = downloads.items.find((i) => i.id === id);
  if (it?.state === 'pending') it.settle(false);
}

/** 일괄 다운로드 허용 — 대기 중 전부 확인 (전송은 transfer 슬롯이 하나라 차례로 돈다) */
export function confirmAllDownloads(): void {
  for (const it of downloads.items) if (it.state === 'pending') it.settle(true);
}

/** 실패한 항목을 다시 받는다 — 같은 직렬 큐, 앱은 고른 위치·남은 .part 에서 이어서 (결과는 항목·알림이 보여 준다) */
export function retryDownload(id: number): void {
  const it = downloads.items.find((i) => i.id === id);
  if (it?.state === 'failed') void transferItem(it, toRaw(it.backend)).catch(() => {});
}

/** 앱 — 실패한 파일 항목을 다른 위치로. 남은 .part 를 새 위치로 옮기고(못 옮기면 새 위치에서 처음부터) 다시 받는다 */
async function saveDownloadAs(it: DownloadItem): Promise<void> {
  const old = it.resume.target;
  const to = (await tauri!.core.invoke('pick_save_target', { kind: 'file', name: it.name })) as string | null;
  if (to === null || it.state !== 'failed') return;
  if (old !== null && old !== to) await tauri!.core.invoke('local_move', { from: `${old}.part`, to: `${to}.part` }).catch(() => {});
  it.resume.target = to;
  retryDownload(it.id);
}

/** 앱 — 실패한 항목의 저장 위치를 OS 파일 관리자로. 파일은 남은 .part, 없으면 최종 이름 */
function revealFailed(it: DownloadItem): void {
  const target = it.resume.target!;
  const reveal = (path: string): Promise<unknown> => tauri!.core.invoke('reveal_in_folder', { path });
  const shown = it.kind === 'file' ? reveal(`${target}.part`).catch(() => reveal(target)) : reveal(target);
  shown.catch((e: unknown) => notify('error', `Open folder: ${errText(e)}`));
}

/** 행 우클릭 — 실패한 항목만 메뉴를 띄운다 (Retry·Save As...·Open Folder). 위치를 고르기 전에 실패했으면 Retry 만 */
export function downloadContextMenu(e: MouseEvent, id: number): void {
  const it = downloads.items.find((i) => i.id === id);
  if (it?.state !== 'failed') return;
  e.preventDefault();
  const picked = tauri !== undefined && it.resume.target !== null;
  openContextMenu(e.clientX, e.clientY, [
    { label: 'Retry', icon: 'refresh', run: () => retryDownload(id) },
    { label: 'Save As...', icon: 'save', enabled: picked && it.kind === 'file', run: () => void saveDownloadAs(it) },
    { label: 'Open Folder', icon: 'folder', enabled: picked, run: () => revealFailed(it) },
  ]);
}

/** 끝난 항목 제거 (× ) — 대기·진행 중은 남긴다 */
export function clearDownload(id: number): void {
  const i = downloads.items.findIndex((d) => d.id === id && d.state !== 'pending' && d.state !== 'running');
  if (i >= 0) downloads.items.splice(i, 1);
}

/** 전체 다운로드 기록 — 에디터 탭 (창에 하나). 서브 창은 목록이 없어 무동작 (사이드바 명령과 같은 결정) */
export function showAllDownloads(): void {
  if (!subWindow) openDownloads();
}

// ---- 서브 창 → 메인 창 (ticket sub-window-sidebar-remove, 앱 다중 창). 서브 창에서 시작한 다운로드(편집기 Download·셸 심
// 요청)는 소속 메인 창에 넘기고, 메인 창이 같은 세션 키의 자기 컨텍스트로 받아 목록에 올린다 — 전송·진행률·확인은 메인 창 몫.
// 메인 창은 앞으로 오지 않는다 (사이드바 명령 무동작과 같은 결정, 2026-10-16). 끝나면 메인 창이 결과를 돌려준다 — 심의
// --wait 가 그것으로 풀리고, 편집기 Download 는 완료·실패 알림을 서브 창에도 낸다 (메인 창 알림은 가려져 있을 수 있다)

/** 서브 창 → 메인 창 요청. session 은 세션 키, confirm 이면 확인 대기(심), 아니면 곧바로(편집기 Download) */
interface DownloadForward {
  token: string;
  from: string;
  session: string;
  path: string;
  kind: 'file' | 'directory';
  confirm: boolean;
}

/** 메인 창 → 서브 창 결과. error 는 실패·취소 사유, target 은 완료한 앱 저장 위치 */
interface DownloadSettled {
  token: string;
  state: DownloadState;
  error: string | null;
  target: string | null;
}

/** 토큰 = 페이지 로드마다 다른 접두 + 순번 — 서브 창이 다시 떠도 옛 요청의 답이 새 요청에 붙지 않게 */
const tokenPrefix = Date.now().toString(36);
let nextToken = 1;
/** 서브 창 — 결과를 기다리는 요청 */
const waiting = new Map<string, (s: DownloadSettled) => void>();

/** 서브 창 — 메인 창에 넘기고 결과를 기다린다. 넘기기 실패(메인 창 없음)는 failed. 메인 창이 닫히면 서브 창도 닫히고, 창
 *  새로고침은 묶음 전체라(window.reloadWindow) 메인 창만 따로 다시 떠 답을 잃는 경로는 없다고 본다 — 시간 제한은 두지 않는다
 *  (심 --wait 가 원래 타임아웃 없음) */
function viaMain(session: string, path: string, kind: 'file' | 'directory', confirm: boolean): Promise<DownloadSettled> {
  return new Promise((resolve) => {
    const token = `${tokenPrefix}-${nextToken++}`;
    waiting.set(token, resolve);
    const payload: DownloadForward = { token, from: windowLabel ?? '', session, path, kind, confirm };
    tauri!.core.invoke('forward', { toWindow: ownerWindow, event: 'download-request', payload }).catch((e: unknown) => {
      waiting.delete(token);
      resolve({ token, state: 'failed', error: errText(e), target: null });
    });
  });
}

/** 서브 창 — 편집기 Download 결과를 이 창에도 알린다. 취소(저장 대화상자)는 조용히 */
function noticeHere(s: DownloadSettled, path: string): void {
  if (s.state === 'done' && s.target !== null) {
    const r = savedTo(s.target);
    notify('info', r.message, r.action);
  } else if (s.state === 'failed') {
    notify('error', `Downloading ${baseName(path)} failed: ${s.error}`);
  }
}

/** 메인 창 — 서브 창이 넘긴 요청을 같은 세션 키의 컨텍스트로 받고, 끝나면 결과를 돌려준다 */
function onDownloadForward(p: DownloadForward): void {
  const reply = (s: Omit<DownloadSettled, 'token'>): void =>
    void tauri!.core.invoke('forward', { toWindow: p.from, event: 'download-settled', payload: { token: p.token, ...s } }).catch(() => {});
  const tab = sessions.list.find((t) => t.id === p.session);
  const c = sessionCtxOf(p.session);
  if (!tab || !c) {
    reply({ state: 'failed', error: 'the session is not open in the main window', target: null });
    return;
  }
  const { item, done } = enqueue(c.backend, tab.name, p.path, p.kind, p.confirm);
  // 취소는 항목에 사유가 없다 — reject 사유("사용자가 취소했다"·"저장 대화상자를 취소했다")를 그대로 싣는다
  void done.then(() => null, (e: unknown) => errText(e)).then((reason) =>
    reply({ state: item.state, error: item.error ?? reason, target: item.result?.target ?? null }));
}

/** 창 간 다운로드 넘김 구독 (앱 전용) — 메인 창은 서브 창의 요청을, 서브 창은 결과를 듣는다. 이 창에 보낸 것만
 *  (sessions.listenHere 와 같은 까닭으로 target) */
export function initDownloads(): void {
  if (!tauri || windowLabel === null) return;
  const here = { target: windowLabel };
  if (subWindow) {
    void tauri.event.listen('download-settled', (e) => {
      const s = e.payload as DownloadSettled;
      waiting.get(s.token)?.(s);
      waiting.delete(s.token);
    }, here);
  } else {
    void tauri.event.listen('download-request', (e) => onDownloadForward(e.payload as DownloadForward), here);
  }
}
