/**
 * 파일시스템 변경 소비 — 데몬 워처의 fsChanges 배치를 받아 소비자별로 디바운스해 반영한다.
 *
 * 전송(데몬 75ms 집계)과 UI 반영의 디바운스는 별개 관심사다 (VS Code 동일):
 * 에디터 재로드 100ms / 탐색기 500ms / git 1000ms. 안전망으로 창 포커스 시 전체 리프레시
 * (워처는 이벤트를 놓칠 수 있다는 전제).
 *
 * 디바운스는 세션별 eventBus 인스턴스의 debounce 구독이다 (ticket plugin-event-bus — 종전 consumer 헬퍼와 같은 고정 창):
 * onBatch 가 file.changed {changes, overflow} 를 넣고 소비자 넷이 각자의 창으로 배열을 받는다. 활성 세션이면 같은 사건을
 * pluginBus 에도 넘겨 플러그인이 받는다 (전체 리프레시는 overflow=true 배치).
 */
import { reactive } from '@vue/reactivity';
import type { ConnectStage, FsChange, RemoteMode, ThinBackend } from '../backend/types';
import { ctx, viewOf } from './ctx';
import { promptDaemonClean } from './daemon';
import { dropSshAsks, pushSshAsk } from './sshAsk';
import { type createEditors, readsBase64 } from './editors';
import { type createFiles, parentOf } from './files';
import { notify } from './notifications';
import { reopenInMinimal } from './remote';
import { createBus } from './eventBus';
import { emitEvent } from './pluginBus';
import type { createScm } from './scm';
import type { createSearch } from './search';

/** fire-and-forget — 리프레시 실패(삭제 경합, 연결 끊김)는 다음 이벤트·포커스가 복구한다 */
const swallow = (p: Promise<unknown>): void => void p.catch(() => {});

/** 세션 버스의 사건 — 플러그인에 주는 file.changed 와 같은 모양 */
type FileEvent = { kind: 'file.changed'; changes: FsChange[]; overflow: boolean };
/** .git 컴포넌트가 낀 경로(서브모듈 sub/.git 포함)는 SCM 신호일 뿐 — 트리·에디터·검색과 무관 */
const isGitPath = (path: string): boolean => path.split('/').includes('.git');

/** 세션별 감시 소비 모듈 — 이벤트가 이 세션의 files·editors·scm·search 상태에만 반영된다 */
export function createWatch(
  backend: ThinBackend,
  editorsM: ReturnType<typeof createEditors>,
  filesM: ReturnType<typeof createFiles>,
  scmM: ReturnType<typeof createScm>,
  searchM: ReturnType<typeof createSearch>,
  /** 트리·SCM 이 읽힌 뒤인가 — false 면 트리·git 소비자를 건너뛴다 (서브 창의 미룬 로드를 fs 이벤트가
   *  되살리지 않게, ticket window-detach-reload). 편집기 재로드·검색 재실행은 영향 없다 */
  workspaceLoaded: () => boolean = () => true,
  /** 이 세션이 활성인가 — 참일 때만 플러그인 버스에 넘긴다 (기본 참: 테스트·단일 세션) */
  isActive: () => boolean = () => true,
) {
  const { editors, reloadDocFromDisk, setOrphaned } = editorsM;
  const { loadedDirPaths, invalidateQuickOpen, refreshDir } = filesM;
  const { refreshScm } = scmM;
  const { autoRerunSearch } = searchM;
  const bus = createBus<FileEvent>();

  // 값 = 실존 검증 필요 여부 (창 안에 삭제 이벤트가 있었다). 검증은 dirty 여도 나간다 —
  // 재로드가 아니라 orphan 판정이 목적이다 (dirty 는 내용이 적용될 일이 없어 경량 stat 으로)
  bus.on({ kind: 'file.changed', debounce: 100 }, (evs) => {
    const paths = new Map<string, boolean>();
    for (const ev of evs) {
      // verify=true — 안전망은 이벤트를 놓쳤다는 전제이므로 끊김·비포커스 중 삭제도 잡는다
      if (ev.overflow) for (const path of editors.docs.keys()) paths.set(path, true);
      // 삭제도 reload 소비자로 — 실존 재검증을 거쳐 열린 탭에 orphan 표시 (탭·내용은 유지,
      // VS Code closeOnFileDelete=false). 같은 창에서 delete→create 가 겹쳐도 읽기가 판정한다
      for (const c of ev.changes) if (!isGitPath(c.path)) paths.set(c.path, (paths.get(c.path) ?? false) || c.kind === 'delete');
    }
    for (const [path, verify] of paths) {
      const doc = editors.docs.get(path);
      if (!doc) continue;
      if (doc.content !== doc.savedContent) {
        // dirty 는 안 건드린다 — 실존 재검증만 남는데, 내용이 필요 없으므로 stat 으로.
        // 단 orphan 경로는 verify 가 아니어도 검사한다 — 재생성 이벤트(create·coalesce 된
        // change)가 해제로 이어져야 한다 (레퍼런스는 ADDED 를 재검증 없이 즉시 해제)
        if (!verify && !editors.orphaned.has(path)) continue;
        swallow(backend.stat(path).then(() => setOrphaned(path, false)).catch(() => {
          // 끊김 중 reject 는 삭제가 아니다 — 아래 readFile 경로의 catch 와 같은 논리
          if (verify && connection.ok) setOrphaned(path, true);
        }));
        continue;
      }
      const issuedSaved = doc.savedContent;
      // 이미지·PDF 문서는 base64 로 재로드 — 텍스트로 읽으면 binary unopenable 로 오판된다
      const opts = readsBase64(path) ? { encoding: 'base64' as const } : undefined;
      swallow(backend.readFile(path, opts).then((r) => {
        // 읽혔다 = 디스크에 있다 (삭제 이벤트가 가짜였거나 재생성됨 — VS Code 의 재검증과 동일)
        setOrphaned(path, false);
        // WHY: 왕복 중 저장이 끝났으면 이 스냅샷이 더 낡다 — 적용하면 방금 저장을 되돌리고
        //      etag 도 되감겨 다음 저장이 스퓨리어스 충돌을 낸다
        if (editors.docs.get(path)?.savedContent !== issuedSaved) return;
        reloadDocFromDisk(path, r);
      }).catch(() => {
        // 끊김 중 reject(진행 중 요청 일괄 실패)는 삭제가 아니다 — onclose 가 connHandler(false)
        // 를 동기 선행하므로 이 catch 시점에는 connection.ok 가 이미 false 다. 재검증은
        // 재연결 fullRefresh 몫 (레퍼런스도 NotFound 외 실패에는 orphan 을 세우지 않는다)
        if (verify && connection.ok) setOrphaned(path, true);
      }));
    }
  });

  bus.on({ kind: 'file.changed', debounce: 500 }, (evs) => {
    const all = evs.some((ev) => ev.overflow);
    const dirs = new Set<string>();
    let list = all;
    for (const ev of evs) {
      for (const c of ev.changes) {
        if (isGitPath(c.path)) continue;
        dirs.add(parentOf(c.path));
        if (c.kind !== 'change') list = true;
      }
    }
    // Quick Open 목록은 트리와 별개라 트리를 미룬 서브 창에서도 무효화한다 — 서브 창은 사이드바가 없어 트리를 끝내 읽지
    // 않을 수 있다 (ticket sub-window-sidebar-remove)
    if (list) invalidateQuickOpen();
    if (!workspaceLoaded()) return;
    for (const d of all ? loadedDirPaths() : dirs) void refreshDir(d); // refreshDir 는 내부에서 실패를 삼킨다
  });

  // 외부 커밋의 diff original 캐시 무효화는 refreshScm 이 가져오는 HEAD 해시(scm.head)가
  // 담당한다 — .git 이벤트 → refreshScm → head 변화 → monaco 캐시 키 불일치.
  // 워킹트리든 .git 내부든 git status 신호다
  bus.on({ kind: 'file.changed', debounce: 1000 }, () => {
    if (workspaceLoaded()) swallow(refreshScm());
  });

  // 검색 결과 자동 재실행 — 결과가 떠 있으면 마지막 변경 후 250ms 에 한 번 (VS Code 동일). .git 만 있는 배치는 제외
  bus.on({ kind: 'file.changed', debounce: 250 }, (evs) => {
    if (evs.some((ev) => ev.overflow || ev.changes.some((c) => !isGitPath(c.path)))) swallow(autoRerunSearch());
  });

  function onBatch(changes: FsChange[], overflow: boolean): void {
    const ev: FileEvent = overflow ? { kind: 'file.changed', changes: [], overflow: true } : { kind: 'file.changed', changes, overflow: false };
    bus.emit(ev);
    if (isActive()) emitEvent(ev);
  }

  /** 바뀐 경로 구독 (Open Externally 연결의 원본 감시, ticket external-shared-link) — 300ms 창으로 모은 경로 집합,
   *  overflow 면 전체(재접속·창 포커스 안전망 포함). .git 경로는 뺀다 */
  function onFileChanged(cb: (paths: Set<string>, overflow: boolean) => void): void {
    bus.on({ kind: 'file.changed', debounce: 300 }, (evs) => {
      const paths = new Set<string>();
      for (const ev of evs) for (const c of ev.changes) if (!isGitPath(c.path)) paths.add(c.path);
      cb(paths, evs.some((ev) => ev.overflow));
    });
  }

  /** 앱이 직접 바꾼 경로를 감시 이벤트와 같은 길로 (Open Externally 업로드, ticket external-shared-link) —
   *  fileops 의 즉시 반영과 같은 이유로 데몬 이벤트를 기다리지 않는다. 포커스를 쥔 채 올린 변경이 열린 편집기에
   *  안 보였다 (사용자 실기 2026-10-07 — 비포커스면 포커스 안전망이 덮었다). 뒤따라오는 이벤트는 같은 내용이라 무해 */
  function changed(paths: string[]): void {
    onBatch(paths.map((path) => ({ path, kind: 'change' as const })), false);
  }

  /** 안전망 — overflow 배치와 같다 (트리 전체·git·검색·열린 문서 전부 재검증) */
  function fullRefresh(): void {
    onBatch([], true);
  }

  /** 백엔드 연결 상태 — 상태바 표시용 (mock 은 항상 true) */
  const connection = reactive({
    ok: true,
    /** 영구 실패 사유 (원격 ssh 접속 실패) — 재연결하지 않으며 탐색기가 진행 막대 대신 보인다 */
    error: null as string | null,
    /** 원격 접속 진행 단계 — null 이면 접속 중이 아니다 (attach 응답 도달 또는 실패로 끝난다) */
    stage: null as ConnectStage | null,
    /** 현재 단계에 들어선 시각 (ms) — 오래 걸리는 단계의 경과 시간 힌트 */
    stageSince: 0,
    /** 영구 실패가 난 단계 — 'ssh' 면 연결 자체가 안 된 것, 그 외는 연결은 됐으나 그 뒤 실패 */
    failedStage: null as ConnectStage | null,
    /** upload 단계의 바이너리 크기 (진행 힌트) */
    uploadBytes: null as number | null,
    /** 한 번이라도 attach 됐다 — 원격 머신의 플러그인 목록은 그 뒤에 읽는다 (plugin.ts sessionMachines). 접속 전에 읽으면
     *  비밀번호를 아직 받지 못해 ssh 가 실패한다 (ticket ssh-password-prompt) */
    attached: false,
    /** 원격 통로가 몇 초째 답이 없다 — 끊겼다고 판정하기 전의 상태. 연결이 닫히면 내린다 */
    unstable: false,
    /** 접속 모드 (attach 응답, 와이어 v54) — minimal 이면 원격에 상주 프로세스·파일이 없어 그 기능의 진입점을 숨긴다. attach 전·옛 데몬은 full */
    mode: 'full' as RemoteMode,
  });

  /** 연결 상태 구독 — 초기 로드보다 먼저 (원격 ssh 실패는 첫 readDir 응답 자리에 오므로,
   *  init 완료 뒤에 구독하면 영원히 못 받는다). 단계 구독도 같은 자리 — 첫 단계 이벤트가
   *  attach 응답보다 먼저 온다 */
  function initConnection(): void {
    // 직전에 알린 접속 실패 사유 — 같은 사유가 이어지는 동안 토스트를 되풀이하지 않는다.
    // 원격 접속 실패는 백오프로 계속 재시도하므로(ws.ts, ticket term-unstable-link-no-recover)
    // 긴 끊김이면 같은 문구가 수십 번 쌓인다. 탐색기 오류 줄·상태바는 그대로 현재 사유를 보인다.
    // 되돌리는 것은 attach 완료(stage null)뿐이다 — onConnection(true)는 upgrade 시점이라
    // 원격이 아직 안 붙은 상태에서도 온다
    let notified: string | null = null;
    backend.onConnectStage?.((stage, bytes) => {
      connection.stage = stage; // null = attach 완료
      if (stage === null) {
        notified = null;
        connection.attached = true;
      }
      connection.stageSince = Date.now();
      connection.failedStage = null;
      // 재접속(Retry)의 첫 단계 — 실패 표시를 진행 표시로 바꾼다. 다시 실패하면 onConnection 이 새 사유를 놓는다
      connection.error = null;
      connection.uploadBytes = bytes ?? null;
    });
    // ssh 질문(비밀번호·호스트 키·2FA)은 이 세션의 연결이 낸 것 — 연결이 닫히면(null) 남은 것을 거둔다 (ticket ssh-password-prompt)
    backend.onSshAsk?.((ask) => (ask ? pushSshAsk(backend, ask) : dropSshAsks(backend)));
    backend.onLinkState?.((unstable) => (connection.unstable = unstable));
    backend.onRemoteMode?.((mode) => (connection.mode = mode));
    backend.onConnection?.((ok, error, placeFailed) => {
      connection.ok = ok;
      connection.unstable = false;
      connection.error = error ?? null;
      // 실패는 마지막으로 받은 단계에서 난 것 — 단계 이벤트가 없었으면(로컬·4403) null
      connection.failedStage = error ? connection.stage : null;
      connection.stage = null;
      const fresh = error !== undefined && error !== notified;
      if (error !== undefined) notified = error;
      // 영구 실패는 알림으로도 — 원격 빈 세션(시작 페이지)은 탐색기 오류 줄이 없어 상태바
      // 툴팁 말고는 사유를 볼 곳이 없었다. 단계별로 구분해 연결 자체 실패와 그 뒤 실패가 갈린다
      // 헬퍼를 둘 수 없는 원격(close 4504)은 아무것도 올리지 않는 Minimal 로 다시 열 수 있다 — 누르면 그 원격의 모드를 바꾸고 다시 연다
      const action = placeFailed ? { label: 'Open in Minimal', run: () => void reopenInMinimal(backend) } : undefined;
      if (fresh) notify('error', `${failureLabel(connection.failedStage)}: ${error}`, action);
      // 데몬 기동 단계 실패 = 원격 데몬이 응답하지 않는다 (락만 쥔 좀비가 전형) — 강제 정리를
      // 묻는다. 자동으로 정리하지 않는다
      if (fresh && connection.failedStage === 'daemon') promptDaemonClean(backend);
      // 끊김 중의 fsChanges 는 이미 놓쳤다 — overflow 와 같은 전체 리프레시로 재동기화
      if (ok) fullRefresh();
    });
  }

  function initWatch(): void {
    if (!backend.onFsChanges) return; // mock — 외부 변경이 없다
    backend.onFsChanges(onBatch);
    // 감시 한도(와이어 v50) — 깊은 폴더의 바깥 변경이 실시간으로 오지 않는다는 것을 한 번 알린다. 재접속마다 다시 온다
    backend.onWatchLimited?.((watched, reason) => {
      const why = reason === 'os' ? 'the system file watch limit (fs.inotify.max_user_watches)' : "the daemon's file watch cap";
      const scope = watched > 0 ? `only ${watched} folders of this workspace update live` : 'this workspace does not update live';
      notify('warning', `File watching reached ${why}: ${scope}. Other changes show when you reopen a folder or refocus the window.`);
    });
    window.addEventListener('focus', fullRefresh);
    // 파일 목록·git 은 폴링하지 않는다 — 이벤트 + 포커스 안전망이 전부다
  }

  return { connection, initConnection, initWatch, onFileChanged, changed, fullRefresh };
}

/** 접속 단계 → 진행 표시 라벨 (상태바·시작 페이지) */
export function stageLabel(stage: ConnectStage, bytes: number | null): string {
  switch (stage) {
    case 'ssh':
      return 'Connecting (ssh)…';
    case 'helper':
      return 'Checking remote helper…';
    case 'upload':
      return `Uploading helper${bytes !== null ? ` (${(bytes / (1024 * 1024)).toFixed(1)} MB)` : ''}…`;
    case 'daemon':
      return 'Starting remote daemon…';
  }
}

/** 실패 단계 → 실패 라벨 — null 은 단계 정보 없는 실패(로컬·미등록 세션) */
export function failureLabel(stage: ConnectStage | null): string {
  switch (stage) {
    case 'ssh':
      return 'SSH 연결 실패';
    case 'helper':
    case 'upload':
      return '원격 헬퍼 배치 실패';
    case 'daemon':
      return '원격 데몬 기동 실패';
    default:
      return '접속 실패';
  }
}

// ---- 활성 세션 전달 shim

export const connection = viewOf(() => ctx().watch.connection);

/** 탐색기 Refresh — Minimal 세션(와이어 v54)은 파일 감시가 없어 창 포커스와 같은 전체 리프레시(열린 문서·git·검색까지), 그 외는 트리 재나열만 */
export function refreshExplorer(): Promise<void> {
  const c = ctx();
  if (c.watch.connection.mode !== 'minimal') return c.files.refreshTree();
  c.watch.fullRefresh();
  return Promise.resolve();
}
