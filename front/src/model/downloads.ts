import { computed, reactive } from 'vue';
import type { ThinBackend } from '../backend/types';
import { ctx } from './ctx';
import { baseName, openDownloads } from './editors';
import { errText, notify } from './notifications';
import { sessions } from './sessions';
import { downloadEntry, type Downloaded } from './transfer';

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
 * 알림 버튼과 완료 행의 폴더 아이콘 둘 다. 받는 중 중단은 없다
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
  /** 완료 결과 — 저장 위치 문구(툴팁)와 앱의 "Open Folder" 액션 */
  result: Downloaded | null;
  /** @internal 확인·취소가 심의 응답을 푼다 */
  settle: (ok: boolean) => void;
  backend: ThinBackend;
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
    result: null,
    backend,
    settle,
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
  const job = chain.then(() => downloadEntry(item.path, item.kind, backend, progress)).then(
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
      notify('error', `Downloading ${item.name} failed: ${item.error}`);
      throw e instanceof Error ? e : new Error(item.error);
    },
  );
  chain = job.catch(() => {});
  return job;
}

/** 요청 등록 — 사용자가 확인하면 전송까지 끝난 뒤 resolve, 취소·실패면 reject (심에 에러로 간다) */
export function requestDownload(
  backend: ThinBackend,
  session: string,
  path: string,
  kind: 'file' | 'directory',
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const item = addItem(backend, session, path, kind, 'pending', (ok) => {
      if (!ok) {
        item.state = 'cancelled';
        reject(new Error('사용자가 취소했다'));
        return;
      }
      transferItem(item, backend).then(resolve, reject);
    });
  });
}

/** 탐색기·편집기 "Download" — 확인 없이 곧바로 받는다. backend·세션 표시는 활성 세션 것.
 *  끝나면(완료·취소·실패 모두) resolve — 결과는 항목이 보여 준다. 여러 개는 호출자가 차례로 await */
export function downloadNow(path: string, kind: 'file' | 'directory'): Promise<void> {
  const { backend } = ctx();
  const session = sessions.list.find((t) => t.id === sessions.activeId)?.name ?? '';
  return transferItem(addItem(backend, session, path, kind, 'running'), backend).catch(() => {});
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

/** 끝난 항목 제거 (× ) — 대기·진행 중은 남긴다 */
export function clearDownload(id: number): void {
  const i = downloads.items.findIndex((d) => d.id === id && d.state !== 'pending' && d.state !== 'running');
  if (i >= 0) downloads.items.splice(i, 1);
}

/** 전체 다운로드 기록 — 에디터 탭 (창에 하나) */
export function showAllDownloads(): void {
  openDownloads();
}
