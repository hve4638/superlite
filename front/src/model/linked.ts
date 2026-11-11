/**
 * "Open Externally" 연결 (ticket external-shared-link, 앱 전용) — 원격 원본과 이 PC 사본 사이의 살아 있는 연결.
 * Open Externally 는 원본을 사본으로 받아 OS 기본 앱으로 열고, 그 뒤로 사본의 변경을 원본에 올린다. 방향은 사본 →
 * 원본 한쪽이고 원본에는 락을 걸지 않는다 (사용자 결정 2026-10-07 — OS 마다 락 동작이 달라서). 대신 원본의 바깥 변경을
 * 감시만 하다가, 기준점(마지막으로 맞춘 원본의 etag·해시)과 달라지면 자동으로 덮어쓰지 않고 사용자에게 고르게 한다.
 *
 * 나눠 맡기: 이 PC 쪽(사본 폴더·연결 기록 json·사본 감시)은 native(app linked.rs), 원격 왕복(받기·올리기·원본 감시)은
 * 여기서 세션 연결로. 세션(워크스페이스)마다 인스턴스 하나(createLinked) — 탐색기 사이드바 Opened Externally 칸이 활성
 * 세션의 목록을 그린다. 감시·업로드 엔진은 메인 창 세션만(engine) — 보조 창은 받기·등록만 하고, native 방송
 * (linked-list-changed)을 받은 메인 창이 넘겨받는다.
 *
 * - 모드: 실시간 반영(live, 사본 변경 즉시 업로드) / 감지(detect, 표시만 — 동기화 버튼). 시작은 실시간, 최초 다운로드가
 *   DETECT_AFTER_MS 를 넘으면 감지 (사용자 결정 2026-10-07 — 연결 도중엔 자동으로 바꾸지 않는다, 칸에서 수동 토글).
 * - 업로드: 원격의 같은 폴더 숨김 임시 파일에 4MB 조각으로 쓴 뒤 replaceFile(와이어 v38) — 데몬이 원본 etag 가 기준점과
 *   같을 때만 교체한다. etag 만 바뀐 경우(touch·같은 내용)는 해시로 걸러 한 번 더.
 * - 원본 감시: 세션의 fsChanges(watch.onFileChanged)로 연결 경로가 바뀌면 stat — etag 가 기준점과 다를 때만 해시를 묻는다.
 *   데몬 필터가 버리는 깊은 폴더(node_modules·dist 등)는 watchPaths(와이어 v38)로 통과시킨다.
 * - 수명: 연결은 세션이 닫히거나 앱이 끝나면 끝나지만 기록은 native 에 남는다. 세션을 다시 열면(refresh) 사본이 원본에
 *   반영돼 있으면 조용히 정리 대기로, 아니면 끊긴 연결(broken)로 칸에 남아 대화상자에서 복구·무시·사본 삭제를 고른다.
 */
import { reactive, shallowReactive } from '@vue/reactivity';
import type { ThinBackend } from '../backend/types';
import { ctx } from './ctx';
import { confirm } from './dialog';
import { base64Bytes, baseName } from './editors';
import { errText, notify } from './notifications';
import { tauri } from './tauri';
import type { createWatch } from './watch';

/** 조각 크기 — transfer 의 다운로드·업로드와 같은 값 */
const CHUNK = 4 * 1024 * 1024;
/** 최초 다운로드가 이보다 오래 걸리면 감지 모드로 시작 (사용자 결정 2026-10-07) */
const DETECT_AFTER_MS = 3000;
/** 업로드를 처음부터 다시 하는 상한 — 올리는 사이 사본이 바뀌었거나 원본 etag 만 바뀐 경우 */
const UPLOAD_TRIES = 3;

/** 편집기가 못 보는 파일 중 "Open Externally" 를 허용하는 확장자 (ticket open-externally) —
 *  Office 계열 문서만 (2026-09-11 사용자 결정). 사용자 설정 없음 */
const OPEN_EXTERNALLY_EXTS = new Set(['pptx', 'ppt', 'xlsx', 'xls', 'docx', 'doc', 'hwp', 'hwpx', 'pdf']);

/** 이 경로가 "Open Externally" 대상인가 — 확장자 목록 기준. 앱·웹 구분은 호출 쪽 */
export function canOpenExternally(path: string): boolean {
  const name = baseName(path);
  const dot = name.lastIndexOf('.');
  return dot > 0 && OPEN_EXTERNALLY_EXTS.has(name.slice(dot + 1).toLowerCase());
}

/** 파일 스냅샷 — hash 는 내용 sha256, mtime 은 ms */
export interface Snap {
  hash: string;
  size: number;
  mtime: number;
}
/** 원본 스냅샷 — etag 는 데몬의 (mtime,size) 토큰 */
export interface RemoteSnap extends Snap {
  etag: string;
}

export type LinkMode = 'live' | 'detect';
/** opening: 받는 중 / synced: 사본 = 마지막 동기화 / changed: 사본에 올리지 않은 변경 / uploading: 올리는 중 /
 *  conflict: 충돌 — 원본의 바깥 변경 / failed: 업로드 실패 / broken: 지난 연결의 미반영 사본 (감시 없음) */
export type LinkState = 'opening' | 'synced' | 'changed' | 'uploading' | 'conflict' | 'failed' | 'broken';

export interface LinkItem {
  /** 원본 경로 (워크스페이스 기준) */
  path: string;
  /** 사본 파일 이름 */
  name: string;
  /** 사본 절대 경로 */
  file: string;
  mode: LinkMode;
  state: LinkState;
  /** 받는 중·올리는 중 진행률 (0~100) */
  percent: number | null;
  error: string | null;
  /** 기준점 — 마지막으로 원본과 맞춘 시점의 원본 */
  base: RemoteSnap;
  /** 마지막으로 원본과 맞춘 사본 해시 — 사본 현재 해시와 다르면 올리지 않은 변경이 있다 */
  syncedHash: string;
  syncedAt: number;
  createdAt: number;
  /** 사본의 지금 (못 읽으면 null) */
  local: Snap | null;
  /** 대화상자에 보이는 원본의 지금 — 'missing' 은 원본이 사라졌다, null 은 모른다 */
  remote: RemoteSnap | 'missing' | null;
}

/** native 연결 기록(links.json 한 줄) — LinkItem 의 영속 부분 */
interface LinkRecord {
  path: string;
  name: string;
  mode: LinkMode;
  base: RemoteSnap;
  syncedHash: string;
  syncedAt: number;
  createdAt: number;
}

function recordOf(it: LinkItem): LinkRecord {
  const { path, name, mode, base, syncedHash, syncedAt, createdAt } = it;
  return { path, name, mode, base: { ...base }, syncedHash, syncedAt, createdAt };
}

export type Linked = ReturnType<typeof createLinked>;

/** 연결 대화상자 — 충돌(conflict)·끊긴 연결(broken) 항목을 누르면 연다. 창에 하나 (Workbench 가 띄운다) */
export const linkDialog = shallowReactive({ item: null as LinkItem | null, owner: null as Linked | null });

/** root → 엔진 인스턴스 (native 방송을 세션으로 나누는 열쇠 — 세션은 창을 옮겨 다니므로 창이 아니라 root 로) */
const instances = new Map<string, Linked>();
let listening = false;

/** native 방송 구독 — 창 label 을 target 으로 (전역 emit 과 이 창 몫만, sessions.listenHere 와 같은 이유) */
function listenOnce(): void {
  if (listening || !tauri) return;
  listening = true;
  const target = { target: tauri.window.getCurrentWindow().label };
  void tauri.event.listen('linked-changed', (e) => {
    const p = e.payload as { root: string; path: string; local: Snap };
    instances.get(p.root)?.onLocal(p.path, p.local);
  }, target);
  void tauri.event.listen('linked-list-changed', (e) => {
    instances.get((e.payload as { root: string }).root)?.refreshSoon();
  }, target);
}

/** 원격 경로가 사라졌다는 데몬 오류인가 — ENOENT·Windows 경로 없음 */
function isMissing(e: unknown): boolean {
  return /\(os error [23]\)/.test(errText(e));
}

/** 업로드 임시 파일 — 원본과 같은 폴더(같은 파일 시스템이라야 rename 이 원자적이다)의 숨김 파일. 이름에 사본 경로의
 *  짧은 해시(FNV-1a)를 붙인다 — 같은 원본을 다른 PC·다른 채널 앱이 함께 연결해도 서로의 임시 파일에 섞여 쓰지 않는다.
 *  같은 사본은 늘 같은 이름이라 끊긴 업로드의 잔재는 다음 업로드가 덮는다 */
function tmpPath(it: LinkItem): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < it.file.length; i++) h = Math.imul(h ^ it.file.charCodeAt(i), 0x01000193) >>> 0;
  const i = Math.max(it.path.lastIndexOf('/'), it.path.lastIndexOf('\\'));
  return `${it.path.slice(0, i + 1)}.${it.path.slice(i + 1)}.${h.toString(16).padStart(8, '0')}.superlite-up`;
}

/** native linked_begin 의 답 — busy 는 다른 창이 같은 경로를 받는 중 (file 없음) */
type Begin = { status: 'live' | 'broken' | 'new' | 'busy'; file: string };

/** 외부 앱으로 열면 이 PC 에서 실행될 수 있는 확장자 — Windows 기본 연결이 실행인 것과 흔한 스크립트(.js 는 WSH,
 *  .py 는 py 런처가 돌린다). 탐색기 메뉴는 어떤 파일이든 열 수 있어(사용자 요청 2026-10-07) 원격 코드가 한 번의
 *  클릭으로 돌지 않게 먼저 묻는다 */
const RUNNABLE_EXTS = new Set([
  'exe', 'com', 'bat', 'cmd', 'ps1', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'msi', 'msp', 'scr', 'hta', 'cpl', 'lnk',
  'url', 'reg', 'jar', 'pif', 'msc', 'py', 'pyw', 'sh', 'appref-ms', 'application',
]);

/** "Open Externally" — 편집기 안내 화면(Office 계열)과 탐색기 파일 메뉴(모든 파일). 활성 세션에서, 실패는 알림.
 *  readOnly 면 연결 없이 임시 사본을 열기만 한다 (ticket unopenable-actions-buttons) */
export async function openExternally(path: string, readOnly = false): Promise<void> {
  const linked = ctx().linked;
  const name = baseName(path);
  const dot = name.lastIndexOf('.');
  if (dot > 0 && RUNNABLE_EXTS.has(name.slice(dot + 1).toLowerCase())) {
    const c = await confirm({
      message: `'${name}' 파일은 외부 앱으로 열면 이 PC에서 실행될 수 있습니다.`,
      detail: '원격에 있는 코드가 이 PC에서 돌아갑니다.',
      confirmLabel: '열기',
    });
    if (c !== 'confirm') return;
  }
  await (readOnly ? linked.openReadOnly(path) : linked.open(path));
}

/**
 * 세션 하나의 연결 목록. engine 이 거짓(보조 창·탐색 전용 세션)이면 open(받기·등록)만 한다.
 * root 는 세션 탭의 root (원격은 ssh://호스트/경로) — native 가 사본 폴더를 가르는 열쇠
 */
export function createLinked(backend: ThinBackend, root: string | null, watch: ReturnType<typeof createWatch>, engine: boolean) {
  const state = reactive({ items: [] as LinkItem[], dir: null as string | null });
  /** 세션이 이 창을 떠났다 (탭 닫기·창 이동·교체) — native 방송은 모든 창에 오므로 옛 인스턴스가 받지 않게 */
  let disposed = false;
  /** 올리는 중인 경로 — 그동안 사본 변경은 local 만 갱신하고, 끝난 뒤 다시 본다 */
  const busy = new Set<string>();
  /** open 이 진행 중인 경로 — 연달아 누른 두 번째 열기를 첫 await 전에 막는다 (보조 창은 opening 행이 없다) */
  const opening = new Set<string>();
  /** 경로별 세대 — 업로드가 시작·끝날 때 올린다. 원본 검사가 그 사이에 걸치면 결과를 버린다 */
  const gen = new Map<string, number>();
  const bump = (path: string): void => void gen.set(path, (gen.get(path) ?? 0) + 1);
  const find = (path: string): LinkItem | undefined => state.items.find((i) => i.path === path);
  const invoke = (cmd: string, args: Record<string, unknown>): Promise<unknown> => tauri!.core.invoke(cmd, args);
  const persist = (it: LinkItem): void => void invoke('linked_put', { root, record: recordOf(it) }).catch(() => {});
  const launch = (file: string): Promise<unknown> => invoke('open_externally', { path: file });

  /** 원본의 지금 (해시 포함) — 'missing' 은 사라졌다, null 은 모른다(끊김 등) */
  async function remoteSnap(path: string): Promise<RemoteSnap | 'missing' | null> {
    try {
      const s = await backend.stat(path, { hash: true });
      return { etag: s.etag, hash: s.hash ?? '', size: s.size, mtime: s.mtime ?? 0 };
    } catch (e) {
      return isMissing(e) ? 'missing' : null;
    }
  }

  function sendWatchPaths(): void {
    void backend.watchPaths?.(state.items.filter((i) => i.state !== 'broken').map((i) => i.path)).catch(() => {});
  }

  /** 바깥 변경으로 — 원본이 사본과 같은 내용이 됐으면(다른 경로로 같은 파일을 올렸다) 충돌이 아니라 동기화로 친다 */
  function conflict(it: LinkItem, r: RemoteSnap | 'missing'): void {
    if (r !== 'missing' && it.local && r.hash === it.local.hash) {
      it.base = r;
      it.syncedHash = r.hash;
      it.syncedAt = Date.now();
      it.remote = null;
      it.state = 'synced';
      persist(it);
      return;
    }
    it.remote = r;
    if (it.state === 'conflict') return;
    it.state = 'conflict';
    notify('warning', `'${it.name}' changed on the remote — choose how to sync it`, { label: 'Show', run: () => openDialog(it) });
  }

  /** 사본 상태로 되돌린다 (바깥 변경이 풀렸다) — 실시간이면 밀린 변경을 올린다 */
  function settle(it: LinkItem): void {
    closeDialog(it);
    it.remote = null;
    it.state = it.local && it.local.hash !== it.syncedHash ? 'changed' : 'synced';
    if (it.state === 'changed' && it.mode === 'live') void upload(it);
  }

  /** 원본 검사 — etag 가 기준점과 같으면 끝, 다르면 해시로 내용 비교 */
  async function checkRemote(it: LinkItem): Promise<void> {
    if (disposed || busy.has(it.path) || it.state === 'broken' || it.state === 'opening') return;
    const g = gen.get(it.path);
    const stale = (): boolean => busy.has(it.path) || gen.get(it.path) !== g || find(it.path) !== it;
    let etag: string;
    try {
      etag = (await backend.stat(it.path)).etag;
    } catch (e) {
      if (isMissing(e) && !stale()) conflict(it, 'missing');
      return;
    }
    if (stale()) return;
    if (etag !== it.base.etag) {
      const r = await remoteSnap(it.path);
      if (r === null || stale()) return;
      if (r === 'missing' || r.hash !== it.base.hash) return conflict(it, r);
      it.base = r; // touch·같은 내용 checkout — 기준점만 옮긴다
      persist(it);
    }
    if (it.state === 'conflict') settle(it);
  }

  /** 사본 → 원본. 동기화까지 끝나면 true. 교체 조건 etag 는 기본이 기준점 — "원격에 반영"은 대화상자에 보인 원본의 etag
   *  (그 뒤 또 바뀌었으면 다시 바깥 변경), 원본이 사라졌으면 null(조건 없이 다시 만든다).
   *  임시 파일을 다 쓰면 원격에서 그 해시를 재 사본 스냅샷과 맞춘다 — 조각을 읽는 사이 외부 앱이 저장하면 두 버전이
   *  섞인다. 어긋나면(또는 원본 etag 만 바뀌어 교체가 거절되면) 처음부터 다시, UPLOAD_TRIES 번까지 */
  async function upload(it: LinkItem, expect?: string | null): Promise<boolean> {
    if (disposed || busy.has(it.path) || !backend.replaceFile) return false;
    busy.add(it.path);
    bump(it.path);
    const tmp = tmpPath(it);
    let wrote = false;
    it.state = 'uploading';
    it.error = null;
    try {
      for (let attempt = 1; ; attempt++) {
        it.percent = 0;
        const snap = (await invoke('linked_snapshot', { path: it.file })) as Snap | null;
        if (!snap) throw new Error('사본을 읽지 못했다 (외부 앱이 잠갔거나 지워졌다)');
        it.local = snap;
        for (let off = 0; ; off += CHUNK) {
          const data = (await invoke('linked_read', { path: it.file, offset: off, len: CHUNK })) as string;
          await backend.writeFile(tmp, data, undefined, 'base64', off > 0);
          wrote = true;
          const n = base64Bytes(data);
          it.percent = snap.size > 0 ? Math.min(100, Math.floor(((off + n) / snap.size) * 100)) : 100;
          if (n < CHUNK) break;
        }
        if ((await backend.stat(tmp, { hash: true })).hash !== snap.hash) {
          if (attempt < UPLOAD_TRIES) continue; // 올리는 사이 사본이 바뀌었다 — 처음부터
          throw new Error('사본이 계속 바뀌어 올리지 못했다');
        }
        const r = await backend.replaceFile(tmp, it.path, expect === undefined ? it.base.etag : (expect ?? undefined));
        wrote = false; // 교체됐거나, 아니면 데몬이 임시 파일을 지웠다
        if (r.conflict) {
          const cur = await remoteSnap(it.path);
          if (cur === null) throw new Error('원본을 확인하지 못했다');
          // 기준점 조건에서 etag 만 바뀌었다 (내용은 기준점 그대로) — 기준점을 옮기고 처음부터
          if (expect === undefined && cur !== 'missing' && cur.hash === it.base.hash) {
            if (attempt >= UPLOAD_TRIES) throw new Error('원본의 수정 시각이 계속 바뀌어 올리지 못했다');
            it.base = cur;
            continue;
          }
          conflict(it, cur);
          return false;
        }
        it.base = { etag: r.etag, mtime: r.mtime, hash: snap.hash, size: snap.size };
        it.syncedHash = snap.hash;
        it.syncedAt = Date.now();
        it.remote = null;
        // 올리는 동안 사본이 또 바뀌었으면(이벤트가 local 을 갱신했다) 아직 변경이 남았다
        it.state = it.local !== null && it.local.hash !== snap.hash ? 'changed' : 'synced';
        closeDialog(it);
        persist(it);
        // 열린 편집기·트리를 바로 — 데몬 이벤트만 기다리면 포커스를 쥔 창에서 반영이 빠졌다
        watch.changed([it.path]);
        return true;
      }
    } catch (e) {
      it.state = 'failed';
      it.error = errText(e);
      // 워크스페이스 밖(절대 경로)의 임시 파일은 delete 가 거부한다 — 다음 업로드의 첫 조각이 덮고 교체로 사라진다
      if (wrote) void backend.delete(tmp).catch(() => {});
      // 세션이 이 창을 떠나며 연결이 닫힌 실패는 알리지 않는다 — 세션을 받은 창이 이어 올린다
      if (!disposed) notify('error', `Syncing '${it.name}' failed: ${it.error}`);
      return false;
    } finally {
      it.percent = null;
      busy.delete(it.path);
      bump(it.path);
      if (!disposed && it.state === 'changed' && it.mode === 'live' && find(it.path) === it) void upload(it);
    }
  }

  /** native 사본 감시의 변경 알림 (내용 해시가 바뀐 경우만 온다) */
  function onLocal(path: string, local: Snap): void {
    if (disposed) return;
    const it = find(path);
    if (!it || it.state === 'broken' || it.state === 'opening') return;
    it.local = local;
    if (busy.has(path) || it.state === 'conflict') return;
    if (local.hash === it.syncedHash) {
      if (it.state === 'changed' || it.state === 'failed') it.state = 'synced';
      return;
    }
    if (it.mode === 'live') void upload(it);
    else it.state = 'changed';
  }

  /** native 기록과 맞춘다 — 세션 열기·다른 창의 등록·제거 방송. 새 기록 중 감시가 살아 있는 것은 이어 가고(창
   *  새로고침·세션 창 이동), 지난 연결은 사본이 반영돼 있으면 조용히 정리 대기로, 아니면 끊긴 연결로 */
  let refreshP: Promise<void> = Promise.resolve();
  function refresh(): Promise<void> {
    refreshP = refreshP.then(doRefresh, doRefresh);
    return refreshP;
  }
  /** native 방송의 refresh — 조용한 정리(linked_remove)가 잇달아 방송을 내므로 모아서 한 번 (매번 모든 사본을 해시한다) */
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  function refreshSoon(): void {
    if (refreshTimer !== null) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      void refresh();
    }, 300);
  }
  async function doRefresh(): Promise<void> {
    if (disposed || !engine || !tauri || !root) return;
    type Row = LinkRecord & { live: boolean; local: Snap | null; exists: boolean; file: string };
    let out: { dir: string | null; items: Row[] };
    try {
      out = (await invoke('linked_list', { root })) as { dir: string | null; items: Row[] };
    } catch (e) {
      notify('error', `Opened Externally: ${errText(e)}`);
      return;
    }
    state.dir = out.dir;
    const seen = new Set<string>();
    for (const r of out.items) {
      // 지난 연결 중 반영된 것(사본 해시 = syncedHash)과 사본이 없는 것은 조용히 정리 대기로. 사본이 있는데 못 읽으면
      // (외부 앱이 읽기까지 막는다) 반영 여부를 모르므로 끊긴 연결로 남긴다
      if (!r.live && ((r.local === null && !r.exists) || r.local?.hash === r.syncedHash)) {
        void invoke('linked_remove', { root, path: r.path, delete: false }).catch(() => {});
        continue;
      }
      seen.add(r.path);
      if (find(r.path)) continue;
      state.items.push({
        path: r.path, name: r.name, file: r.file, mode: r.mode, base: r.base, syncedHash: r.syncedHash,
        syncedAt: r.syncedAt, createdAt: r.createdAt, local: r.local, remote: null, percent: null, error: null,
        state: r.live ? 'synced' : 'broken',
      });
      const it = find(r.path)!;
      if (r.live) {
        settle(it);
        void checkRemote(it);
      }
    }
    for (let i = state.items.length - 1; i >= 0; i--) {
      const it = state.items[i];
      if (it.state !== 'opening' && !seen.has(it.path)) state.items.splice(i, 1);
    }
    sendWatchPaths();
  }

  /** Open Externally — 살아 있는 연결이면 사본을 다시 열기만, 끊긴 연결이면 그 대화상자(새로 받으면 미반영 사본을
   *  덮는다), 아니면 받아서 연결로 등록하고 연다 */
  async function open(path: string): Promise<void> {
    if (!tauri || !root || opening.has(path)) return;
    const name = baseName(path);
    opening.add(path);
    try {
      const begin = (await invoke('linked_begin', { root, path, name })) as Begin;
      if (begin.status === 'busy') {
        notify('info', `'${name}' is already being opened`);
        return;
      }
      if (begin.status === 'live') {
        await launch(begin.file);
        notify('info', `Opened '${name}' in the external app`);
        return;
      }
      if (begin.status === 'broken') {
        if (!engine) {
          notify('warning', `'${name}' has an unsynced copy from an earlier connection — resolve it in Opened Externally of the main window`);
          return;
        }
        await refresh();
        const it = find(path);
        if (it?.state === 'broken') return openDialog(it);
        // 목록 맞추기가 반영된 지난 연결로 보고 정리 대기로 보냈다 — 처음부터 다시 판정
        const again = (await invoke('linked_begin', { root, path, name })) as Begin;
        if (again.status !== 'new') return;
        await receive(path, name, again.file);
        return;
      }
      await receive(path, name, begin.file);
    } catch (e) {
      notify('error', `Opening '${name}' failed: ${errText(e)}`);
    } finally {
      opening.delete(path);
    }
  }

  /** 새 연결 — 원본의 기준점을 잡고 사본으로 받은 뒤 등록·실행. 받는 동안 칸에 opening 행 (엔진 창만) */
  async function receive(path: string, name: string, file: string): Promise<void> {
    const fileName = file.slice(Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')) + 1);
    let it: LinkItem | undefined;
    if (engine) {
      const zero = { etag: '', hash: '', size: 0, mtime: 0 };
      state.items.push({
        path, name: fileName, file, mode: 'live', state: 'opening', percent: 0, error: null, base: zero, syncedHash: '',
        syncedAt: 0, createdAt: Date.now(), local: null, remote: null,
      });
      it = find(path);
    }
    try {
      // 받는 사이 원본이 바뀌면 사본이 두 버전으로 찢긴다 — 받은 사본의 해시가 기준점과 같을 때까지 처음부터 (UPLOAD_TRIES 번)
      let r: RemoteSnap;
      let t0 = 0;
      for (let attempt = 1; ; attempt++) {
        const s = await remoteSnap(path);
        if (s === null || s === 'missing') throw new Error('원본을 읽지 못했다');
        r = s;
        t0 = Date.now();
        // 읽는 사이 줄었으면 fetchTo 가 일찍 멈춘다 — 아래 해시 확인이 다시 받게 한다
        await fetchTo(path, file, r.size, (p) => {
          if (it) it.percent = p;
        });
        const got = (await invoke('linked_snapshot', { path: file })) as Snap | null;
        if (got?.hash === r.hash) break;
        if (attempt >= UPLOAD_TRIES) throw new Error('원본이 계속 바뀌어 받지 못했다');
      }
      const now = Date.now();
      const record: LinkRecord = {
        path, name: fileName, mode: now - t0 > DETECT_AFTER_MS ? 'detect' : 'live', base: r, syncedHash: '', syncedAt: now, createdAt: now,
      };
      const local = (await invoke('linked_add', { root, record })) as Snap;
      if (it) {
        Object.assign(it, record, { syncedHash: local.hash, local, state: 'synced', percent: null });
        sendWatchPaths();
        // 받는 사이 원본이 바뀌었을 수 있다 (opening 동안의 감시 이벤트는 버렸다). 보조 창 몫은 메인 창의 refresh 가 본다
        void checkRemote(it);
      }
      await launch(file);
      notify('info', `Opened '${name}' in the external app${record.mode === 'detect' ? ' — changes wait for Sync (large file)' : ''}`);
    } catch (e) {
      if (it) state.items.splice(state.items.indexOf(it), 1);
      // 받다 만 사본 자리를 치운다 (기록이 없는 경로의 delete)
      void invoke('linked_remove', { root, path, delete: true }).catch(() => {});
      throw e;
    }
  }

  /** 원본을 이 PC 의 file 에 4MB 범위 읽기로 받는다 — 읽는 사이 줄었으면(빈 조각) 거기서 멈춘다 */
  async function fetchTo(path: string, file: string, size: number, progress?: (percent: number) => void): Promise<void> {
    if (size === 0) await invoke('local_write', { path: file, data: '', append: false });
    for (let off = 0; off < size; ) {
      const c = await backend.readFile(path, { encoding: 'base64', offset: off, maxBytes: CHUNK });
      if (c.content === undefined) throw new Error(`cannot read '${path}'`);
      const n = base64Bytes(c.content);
      if (n === 0) break;
      await invoke('local_write', { path: file, data: c.content, append: off > 0 });
      off += n;
      progress?.(Math.floor((off / size) * 100));
    }
  }

  /** 읽기 전용으로 열기 (ticket unopenable-actions-buttons) — native 가 준 임시 자리(열 때마다 새 폴더)에 받아 열기만.
   *  연결 기록·감시·업로드가 없고, 사본은 다음 앱 시작 때 지워진다 */
  async function openReadOnly(path: string): Promise<void> {
    if (!tauri || opening.has(path)) return;
    const name = baseName(path);
    opening.add(path);
    try {
      const file = (await invoke('readonly_file', { name })) as string;
      await fetchTo(path, file, (await backend.stat(path)).size);
      await launch(file);
      notify('info', `Opened a read-only copy of '${name}' in the external app`);
    } catch (e) {
      notify('error', `Opening '${name}' failed: ${errText(e)}`);
    } finally {
      opening.delete(path);
    }
  }

  function openDialog(it: LinkItem): void {
    linkDialog.item = it;
    linkDialog.owner = api;
    // 끊긴 연결은 원본을 아직 안 봤다 — 비교 표에 채운다
    if (it.state === 'broken') void remoteSnap(it.path).then((r) => {
      if (it.state === 'broken') it.remote = r;
    });
  }

  function closeDialog(it?: LinkItem): void {
    if (!it || linkDialog.item === it) {
      linkDialog.item = null;
      linkDialog.owner = null;
    }
  }

  /** 기록에서 빼고 칸에서 지운다 — delete 면 사본도 */
  async function drop(it: LinkItem, del: boolean): Promise<void> {
    try {
      await invoke('linked_remove', { root, path: it.path, delete: del });
    } catch (e) {
      notify('error', `Opened Externally: ${errText(e)}`);
      return;
    }
    const i = state.items.indexOf(it);
    if (i >= 0) state.items.splice(i, 1);
    closeDialog(it);
    sendWatchPaths();
    // 끊긴 업로드가 남긴 임시 파일 — 이 연결로는 더 올리지 않으니 치운다 (없으면 실패, 무시)
    void backend.delete(tmpPath(it)).catch(() => {});
  }

  /** 칸의 연결 끊기 — 올리지 않은 변경이 있으면 먼저 묻는다 (동기화 후 끊기 — 충돌·실패면 끊지 않는다 / 그냥 끊기 / 취소,
   *  끊긴 연결은 그냥 끊기 / 취소) */
  async function disconnect(it: LinkItem): Promise<void> {
    if (it.state === 'uploading' || it.state === 'opening') return;
    if (it.state === 'broken') {
      // 끊긴 연결 = 올리지 않은 변경이 남았다. 올리는 길(복구)은 대화상자에 있어 여기서는 그냥 끊을지만 묻는다
      const c = await confirm({
        message: `'${it.name}'에 원본으로 올리지 않은 변경이 있습니다.`,
        detail: '끊으면 변경은 사본에만 남고, 사본은 7일 뒤 지워집니다.',
        confirmLabel: '그냥 끊기',
      });
      if (c !== 'confirm') return;
    } else if (it.local && it.local.hash !== it.syncedHash) {
      const c = await confirm({
        message: `'${it.name}'에 원본으로 올리지 않은 변경이 있습니다.`,
        detail: '동기화하지 않고 끊으면 변경은 사본에만 남고, 사본은 7일 뒤 지워집니다.',
        confirmLabel: '동기화 후 끊기',
        secondaryLabel: '그냥 끊기',
      });
      if (c === 'cancel') return;
      if (c === 'confirm' && !(await upload(it))) return;
    }
    await drop(it, false);
  }

  /** 충돌 대화상자의 선택 — push: 사본으로 원본 덮어쓰기, ignore: 원본의 지금을 새 기준점으로(사본은 그대로 —
   *  방향이 한쪽이라 받아 오지 않는다), disconnect: 연결 끊기 */
  async function resolveConflict(it: LinkItem, choice: 'push' | 'ignore' | 'disconnect'): Promise<void> {
    if (choice === 'disconnect') return disconnect(it);
    closeDialog(it);
    if (choice === 'push') {
      // 대화상자에 보인 원본만 덮는다 — 그 뒤 또 바뀌었으면 다시 바깥 변경으로 묻는다. 사라진 원본은 조건 없이 다시 만든다
      const r = it.remote;
      await upload(it, r === 'missing' || r === null ? null : r.etag);
      return;
    }
    if (it.remote && it.remote !== 'missing') {
      it.base = it.remote;
      it.remote = null;
      // 밀린 사본 변경은 실시간이어도 바로 올리지 않는다 — 방금 기준으로 받아들인 원본을 덮게 된다. 다음 저장 또는 동기화 버튼
      it.state = it.local && it.local.hash !== it.syncedHash ? 'changed' : 'synced';
      persist(it);
    }
  }

  /** 끊긴 연결 대화상자의 선택 — recover: 감시를 다시 걸고 동기화(원본이 바뀌었으면 바깥 변경으로), cancel: 칸에 둔다,
   *  ignore: 기록에서 빼 정리 대기로(사본은 7일 뒤), delete: 사본 삭제 */
  async function resolveBroken(it: LinkItem, choice: 'recover' | 'cancel' | 'ignore' | 'delete'): Promise<void> {
    if (choice === 'cancel') return closeDialog(it);
    if (choice === 'delete') {
      const c = await confirm({
        message: `'${it.name}'의 사본을 지웁니다.`,
        detail: '원본으로 올리지 않은 변경도 함께 사라집니다.',
        confirmLabel: '사본 삭제',
      });
      if (c !== 'confirm') return;
    }
    if (choice !== 'recover') return drop(it, choice === 'delete');
    try {
      it.local = (await invoke('linked_watch', { root, path: it.path })) as Snap | null;
    } catch (e) {
      notify('error', `Recovering '${it.name}' failed: ${errText(e)}`);
      return;
    }
    it.state = 'changed';
    sendWatchPaths();
    const r = await remoteSnap(it.path);
    if (r === null) {
      it.state = 'failed';
      it.error = '원본을 확인하지 못했다';
      return;
    }
    if (r === 'missing' || (r.etag !== it.base.etag && r.hash !== it.base.hash)) {
      conflict(it, r);
      // as — conflict() 가 바꾼 state 를 TS 는 위 대입('changed')으로 좁혀 둔다
      if ((it.state as LinkState) === 'conflict') openDialog(it);
      return;
    }
    it.base = r;
    closeDialog(it);
    if (it.local && it.local.hash === it.syncedHash) settle(it);
    else await upload(it);
  }

  function setMode(it: LinkItem, mode: LinkMode): void {
    it.mode = mode;
    persist(it);
    if (mode === 'live' && it.state === 'changed') void upload(it);
  }

  /** 동기화 버튼 (모드 무관) — 변경·실패는 올린다. 동기화됨이면 사본을 다시 재서 바뀌었으면 올린다 (사본 감시가
   *  저장을 놓친 경우의 수동 안전망, 사용자 요청 2026-10-07) */
  async function sync(it: LinkItem): Promise<void> {
    if (it.state === 'synced') {
      const snap = (await invoke('linked_snapshot', { path: it.file }).catch(() => null)) as Snap | null;
      if (disposed || it.state !== 'synced' || find(it.path) !== it) return;
      if (!snap) return notify('warning', `Reading '${it.name}' failed (locked or deleted by the external app)`);
      if (snap.hash === it.syncedHash) return notify('info', `'${it.name}' is already in sync`);
      it.local = snap;
    } else if (it.state !== 'changed' && it.state !== 'failed') return;
    await upload(it);
  }

  /** 항목 누르기 — 충돌·끊긴 연결은 대화상자, 그 밖은 사본을 외부 앱으로 다시 연다 */
  function activate(it: LinkItem): void {
    if (it.state === 'conflict' || it.state === 'broken') return openDialog(it);
    if (it.state !== 'opening') void launch(it.file).catch((e: unknown) => notify('error', `Opening '${it.name}' failed: ${errText(e)}`));
  }

  /** 칸 헤더의 "사본 폴더 열기" — 이 워크스페이스의 사본 폴더를 OS 파일 관리자로 (크래시 뒤 사본 찾기) */
  function revealDir(): void {
    if (state.dir) void invoke('reveal_in_folder', { path: state.dir }).catch((e: unknown) => notify('error', `Open folder: ${errText(e)}`));
  }

  /** 세션 초기화 뒤(감시 구독 이후) — 메인 창 세션만. 원본 감시 구독 + native 기록 맞추기 */
  async function init(): Promise<void> {
    if (!engine || !tauri || !root) return;
    instances.set(root, api);
    listenOnce();
    watch.onFileChanged((paths, overflow) => {
      // overflow = 전체 리프레시(재접속·창 포커스) — 데몬 쪽 통과 목록도 연결 스코프라 다시 보낸다
      if (overflow) sendWatchPaths();
      for (const it of state.items) if (overflow || paths.has(it.path)) void checkRemote(it);
    });
    await refresh();
  }

  /** 세션 컨텍스트 폐기 (sessions 가 backend.dispose 직전에 부른다) — 감시·기록은 native 가 그대로 들고, 같은 세션을
   *  받은 창(또는 다음 열기)의 인스턴스가 이어 간다 */
  function dispose(): void {
    disposed = true;
    if (root && instances.get(root) === api) instances.delete(root);
    if (linkDialog.owner === api) closeDialog();
  }

  const api = { state, init, refresh, refreshSoon, open, openReadOnly, onLocal, activate, setMode, sync, disconnect, resolveConflict, resolveBroken, closeDialog, revealDir, dispose };
  return api;
}
