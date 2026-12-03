/**
 * ThinBackend — 프론트가 원격(또는 mock)에 요구하는 전체 계약.
 *
 * WHY: 이 인터페이스가 프론트와 백엔드 사이의 유일한 seam 이다. 구현체는 셋 — WsBackend(백엔드 /ws
 *      JSON-RPC 로 rust 데몬에 중계, 주 경로)·MockBackend(브라우저 단독 데모)·EmptyBackend(빈 세션).
 *      여기에 UI 개념(탭, 뷰 상태 등)을 넣지 않는다 — 순수하게 워크스페이스 자원만 다룬다.
 *      와이어 버전 표기(v11 등)는 종전 backend/common WIRE_VERSION(2026-09-10 폐지 — IPC 주소가
 *      데몬 빌드 해시로 갈린다, ticket update-compat)의 bump 시점 — 이력 표식으로만 남는다.
 */

export interface WorkspaceInfo {
  /** 워크스페이스 루트의 표시 이름 (폴더명) */
  name: string;
  /** 루트 절대 경로. 모든 FileStat.path 는 이 경로 기준의 상대 경로다. */
  rootPath: string;
}

export interface DirEntry {
  name: string;
  /** 루트 기준 상대 경로 (구분자 '/') */
  path: string;
  kind: 'file' | 'directory';
  /** 디렉토리가 git 저장소 루트(.git 보유)면 true (와이어 v13) — 트리 펼침이 곧 하위 저장소 인식 */
  repo?: boolean;
  /** 수정 시각(ms epoch, 와이어 v16) — 폴더 탭 자세히 보기. metadata 실패면 없다 */
  mtime?: number;
  /** 바이트 크기(파일만, 와이어 v16) */
  size?: number;
}

export interface SearchMatch {
  /** 0-based 라인 번호 */
  line: number;
  /** 매치가 포함된 라인 전체 텍스트 */
  lineText: string;
  /** 라인 내 매치 시작/끝 컬럼 (0-based, [start, end)) */
  ranges: [number, number][];
}

export interface FileSearchResult {
  path: string;
  matches: SearchMatch[];
}

/** renamed 는 와이어 v58 — 이름 변경(인덱스 R). 복사(C)는 added */
export type GitChangeKind = 'modified' | 'untracked' | 'deleted' | 'added' | 'renamed';

export interface GitChange {
  path: string;
  kind: GitChangeKind;
  /** true 면 인덱스(staged) 쪽 변경. 한 파일이 staged·unstaged 양쪽에 있으면 항목이 둘이다 */
  staged: boolean;
  /** 이름 변경의 옛 경로 (와이어 v58) — HEAD 시점 경로라 diff original 을 여기서 읽는다. renamed 줄과 같은
   *  항목의 워킹트리 줄(이름 변경 + 내용 수정의 modified)에 실린다 */
  from?: string;
}

/** 커밋 하나의 변경 파일 (와이어 v20) — 첫 부모 대비 */
export interface GitCommitFile {
  path: string;
  /** renamed 는 와이어 v58 (종전엔 modified + from) */
  kind: 'modified' | 'added' | 'deleted' | 'renamed';
  /** 이름 변경이면 부모 시점의 옛 경로 (diff original 쪽은 이 경로로 읽는다) */
  from?: string;
}

export interface GitLogItem {
  hash: string;
  subject: string;
  author: string;
  /** 상대 시각 문자열 (git %ar — "3 hours ago") */
  date: string;
}

export interface GitStatus {
  branch: string;
  /** HEAD 커밋 해시 — diff original 캐시 무효화 키 (앱 밖 커밋도 잡는다). unborn/비 git 은 '' */
  head: string;
  /** 업스트림보다 앞선 커밋 수 (와이어 v39) — 업스트림이 없으면 0. 구 데몬은 생략 */
  ahead?: number;
  /** 워킹트리에 변경이 있으면 true (브랜치명 옆 '*' 표시용) */
  dirty: boolean;
  changes: GitChange[];
}

export interface FsChange {
  /** 루트 기준 상대 경로 */
  path: string;
  kind: 'create' | 'change' | 'delete';
}

/** 텍스트 편집기에 표시할 수 없는 사유 — 파일은 실존하므로 탭은 열리고 안내 화면이 뜬다.
 *  large 는 크기 상한 초과(size 는 실측 바이트 — 안내 문구에 표시), binary 는 이진이거나
 *  UTF-8 이 아닌 인코딩. */
export type Unopenable = { kind: 'large'; size: number } | { kind: 'binary' };

/** unopenable 이면 content 는 없다 — etag 는 양쪽 다 온다 (orphan 재검증·재로드용). */
export type FileContent =
  | { content: string; etag: string; unopenable?: undefined }
  | { content?: undefined; etag: string; unopenable: Unopenable };

export interface FileStat {
  /** readFile 의 etag 와 같은 (mtime,size) 기반 불투명 토큰 */
  etag: string;
  /** 바이트 크기 (와이어 v11) — hex 뷰어가 범위 읽기 전에 전체 길이를 안다 */
  size: number;
  /** 파일·디렉토리 구분 (와이어 v21) — stat 에 dir:true 를 줬을 때만 디렉토리가 온다. 구 데몬은 생략 */
  kind?: 'file' | 'directory';
  /** 수정 시각(ms)·내용 sha256 (와이어 v38) — stat 에 hash:true 를 줬을 때만 온다 (Open Externally 연결의 바깥 변경 판정) */
  mtime?: number;
  hash?: string;
}

/** 스티커 메모 장소 (와이어 v41, ticket sticky-memo) — workspace 는 <root>/.superlite/memos, machine 은 데몬 머신 홈의 ~/.superlite/memos */
export type MemoScope = 'workspace' | 'machine';
/** 메모 파일의 수정 시각(unix ms)·크기 (와이어 v41) — memoWrite 응답, memoCheck 가 내용을 읽지 않고 바뀜을 가리는 기준 */
export interface MemoStamp {
  mtime: number;
  size: number;
}
/** 메모 파일 한 장 (와이어 v41 memoList 항목) — 파일 <id>.md 의 본문과 수정 시각·크기 */
export interface MemoFile extends MemoStamp {
  id: string;
  text: string;
}
/** memoCheck 결과 — 같음(내용 없음) · 파일 없음 · 바뀐 내용 */
export type MemoCheck = { same: true } | { gone: true } | (MemoStamp & { text: string });

/** 터미널의 현재 작업 디렉토리 (와이어 v21 termCwd) — 터미널 경로 링크의 상대 경로·`~` 기준 */
export interface TermCwd {
  /** tmux 면 활성 pane 의 pane_current_path, plain 은 워크스페이스 root */
  cwd: string;
  /** 데몬 머신의 홈 */
  home: string;
}

/** conflict 면 쓰지 않았다 — etag 시점 이후 디스크가 바뀌었고 내용도 다르다. */
export type WriteResult =
  | { etag: string; conflict?: undefined }
  | { etag?: undefined; conflict: true };

/** replaceFile 결과 (와이어 v38) — conflict 면 교체하지 않았다 (대상 etag 가 달랐거나 대상이 사라졌다) */
export type ReplaceResult =
  | { etag: string; mtime: number; conflict?: undefined }
  | { etag?: undefined; conflict: true };

/** PTY 세션 핸들 — 세 구현체 공용 계약 (WsBackend 는 데몬 PTY, mock 은 가짜 셸, empty 는 만들지 않는다). */
export interface TerminalSession {
  /** 백엔드 구현이 발급하는 식별자 — onSessionLost 의 죽은 터미널 명단과 대조하는 용도 */
  readonly id: number;
  write(data: string): void;
  /** done 이 오면 구독자는 청크 처리(xterm 그리기)를 마친 뒤 호출해야 한다 —
   *  WsBackend 가 이를 ack 시점으로 삼아 렌더러 속도를 배압에 반영한다 (mock 은 생략). */
  onData(cb: (data: string, done?: () => void) => void): void;
  /** 셸이 스스로 종료(exit·crash)하면 exit code 와 함께 발화 (spawn 실패는 null).
   *  dispose 로 인한 정리에는 발화하지 않는다. */
  onExit(cb: (code: number | null) => void): void;
  resize(cols: number, rows: number): void;
  dispose(): void;
  /** 로컬 핸들만 놓는다 — 데몬 터미널은 죽이지 않는다 (다른 창의 세션이 adoptTerminal 로
   *  이어받는 탭 이동 전용). 옵셔널 — mock·empty 는 이동 대상이 아니다 */
  release?(): void;
  /** 내장 tmux (와이어 v17): 이 PTY 가 붙은 tmux 세션 — 생성·attach 직후 한 번. info 가 null 이면
   *  tmux 를 못 써 일반 터미널로 대체된 것이고 error 가 사유 (사이드바 경고 배지) */
  onTmux?(cb: (info: { id: string; name: string } | null, error?: string) => void): void;
}

/** 데몬의 터미널 방식 (attach 응답, 와이어 v17) — tmux: 내장 tmux 서버(세션 생존·목록·다중 attach),
 *  plain: unix 인데 tmux 를 못 써 PTY 직접(경고 배지), unsupported: Windows (아이콘 자체가 없다) */
export type TerminalMode = 'tmux' | 'plain' | 'unsupported';

/** 원격 접속 모드 (attach 응답 mode·relay HostEntry.mode, 와이어 v54, ticket remote-mode-shell) — full: 원격 데몬·tmux 를 올린다,
 *  lite: 데몬 실행 파일 하나만(후속 ticket), minimal: 원격에 아무것도 올리지 않고 이 PC 의 데몬이 ssh 위 bash 로 처리한다
 *  (파일 감시·tmux·서비스·메모·이미지 붙여넣기·에이전트 훅·시스템 자원·workspace 플러그인 없음). 필드가 없는 옛 데몬은 full */
export type RemoteMode = 'full' | 'lite' | 'minimal';

/** 살아 있는 tmux 세션 하나 (listTerminals 항목) — id 는 tmux session id(`$3`, 이름을 바꿔도 불변),
 *  root 는 세션 환경변수 SUPERLITE_TMUX_WORKSPACE_PATH, attached 는 붙은 클라이언트 수, activity·
 *  created 는 unix ms, command 는 활성 패널의 현재 명령 */
export interface TerminalInfo {
  id: string;
  name: string;
  root: string;
  attached: number;
  activity: number;
  created: number;
  command: string;
  /** 활성 pane 의 현재 폴더 (와이어 v25) — 사라진 워크트리에 앉은 카드 대조(`superlite card close --cwd`). 삭제된 폴더는
   *  proc cwd 규칙대로 ' (deleted)' 접미가 붙는다 */
  cwd: string;
  /** 덱 id (와이어 v29, 세션 환경 SUPERLITE_TMUX_DECK_ID, ticket card-hierarchy — 사용자 결정 2026-09-22: 덱은 일급 객체이고 모든
   *  세션은 카드다). 덱 id 가 같은 세션이 한 덱 — 탭 하나에 함께 붙고, 사이드바엔 덱이 한 행으로 선다. 값은 그 덱을 처음 연
   *  세션의 id 지만 불투명한 열쇠일 뿐이라 그 세션이 죽어도 덱은 남는다. 혼자인 세션은 자기 id. 늘 있다 */
  deck: string;
  /** 덱 이름 (와이어 v29, 세션 환경 SUPERLITE_TMUX_DECK — 구성원 전부에 같은 값) — 사용자가 붙인 덱 표시 이름 (자동 이름 없음,
   *  ticket deck-unify-all-tabs). 사이드바 행·탭 제목이 이것을 보이고, 없으면(null) 첫 카드 이름이 보인다 */
  deckName: string | null;
  /** 카드 그룹 이름 (와이어 v28, 세션 환경 SUPERLITE_TMUX_GROUP, ticket card-hierarchy) — `superlite group` 이 붙인다.
   *  뜻이 있는 범위는 한 덱(deck 이 같은 카드 묶음)뿐이다 — 같은 이름이라도 덱이 다르면 다른 그룹이다 (사용자 결정 2026-09-22).
   *  카드 목록·사이드바가 같은 이름끼리 헤더 아래 모아 보인다. 표시 정보일 뿐 수명 관계 없음. 없으면 null */
  group: string | null;
  /** 에이전트 마지막 상태 (와이어 v24) — 데몬 캐시에 있을 때만. 아무 탭도 안 붙은 세션의 사이드바 행도 같은 값을 본다 */
  agent?: AgentStatus;
  /** 카드의 터미널 git 인증 모드 (와이어 v32, 세션 환경 SUPERLITE_GIT_AUTH, ticket git-auth-link-toggle) — deny·ask 만 저장되고
   *  없으면 null = allow. 상태바·카드 메뉴가 보이고 gitAuthTerminal 로 바꾼다 */
  gitAuth?: GitAuthMode | null;
}

/** 카드의 터미널 git 인증 모드 (와이어 v32) — allow 는 저장 자격을 대화상자 없이, deny 는 즉시 거절, ask 는 요청마다 사용자에게
 *  묻는다. 판정은 model/gitauth.credential 이 전역 설정(settings.gitAuth.terminal)과 함께 한다 */
export type GitAuthMode = 'allow' | 'deny' | 'ask';

/** 에이전트 상태 어휘 (와이어 v24, ticket agent-hooks-status — cmux 와 같은 다섯). 단위는 탭이 아니라 tmux 세션 id:
 *  에이전트는 tmux 세션에 살고 같은 세션을 여러 탭·창이 본다. unknown 은 프론트 전용(stale 강등) */
export type AgentState = 'unknown' | 'running' | 'needsInput' | 'idle' | 'exited';

/** 에이전트 훅 사건을 데몬이 정규화한 상태 — agent 는 종류(claude·codex…), detail 은 원본 훅 이름·도구·알림 종류·
 *  메시지, at 은 데몬 시각(unix ms) */
export interface AgentStatus {
  agent: string;
  state: AgentState;
  detail: { hook?: string; tool?: string; type?: string; message?: string };
  at: number;
}

/** 등록된 에이전트 하나 (listAgents 항목, 와이어 v23 — ticket superlite-agent-registry). id 는 tmux session id
 *  (등록 단위이자 고유 식별자), session 은 그 tmux 세션 이름, root 는 워크스페이스(없으면 null), name·role·lane 은
 *  등록 정보, parent 는 상위 에이전트의 tmux session id. 이름은 중복될 수 있다 — 표시는 `name ($3)` */
export interface AgentInfo {
  id: string;
  session: string;
  root: string | null;
  name: string;
  role: string | null;
  lane: string | null;
  parent: string | null;
}

/** 백그라운드 서비스의 공유 범위 (와이어 v33, ticket background-service) — machine: 머신(데몬)에 하나, workspace: 워크스페이스 root
 *  마다 하나, card: owner 카드마다 하나. 같은 범위 안에서 `<plugin>/<service>` 는 하나다 */
export type ServiceUnit = 'machine' | 'workspace' | 'card';
/** 서비스 수명 — persistent: stop·자진 종료로만 끝남, transient: 연결이 모두 끊기고 유예(10초) 뒤 끝남, owned: card 단위 전용 —
 *  소속 카드가 제거될 때 serviceRelease 로 끝남 */
export type ServiceLifetime = 'persistent' | 'transient' | 'owned';
/** 통로 — stdio: JSON 한 줄씩(serviceSend·message 이벤트), uds·tcp: 서비스가 listen 하는 소켓에 데몬이 붙어 바이트를 그대로 중계
 *  (serviceConnect·serviceWrite·data 이벤트). 원격 워크스페이스도 원격 데몬이 중계한다 */
export type ServiceChannel = 'stdio' | 'uds' | 'tcp';

/** 서비스 좌표 — unit 기본 workspace, owner 는 card 단위에만 (불투명한 카드 id) */
export interface ServiceRef {
  plugin: string;
  service: string;
  unit?: ServiceUnit;
  owner?: string;
}

/** serviceStart 의 선언 — command 는 cwd(데몬 머신의 폴더, 없으면 세션 root)에서 로그인 셸로. address 는 uds 면 소켓 경로(`~/`·cwd 상대 허용),
 *  tcp 면 포트 또는 host:port — 서비스 프로세스는 해석된 값을 SUPERLITE_SERVICE_ADDRESS 로 받는다. kind 는 app(매니페스트 apps[]
 *  에서 온 것 — 종전 플러그인 앱) 또는 service(기본) — Sessions 뷰가 둘을 가른다 */
export interface ServiceSpec extends ServiceRef {
  command: string;
  cwd?: string;
  lifetime?: ServiceLifetime;
  channel?: ServiceChannel;
  address?: string;
  kind?: 'app' | 'service';
  url?: string;
  /** 웹 소켓을 정해 달라 (와이어 v37, ticket plugin-service-web) — 데몬이 SUPERLITE_SERVICE_WEB 로 넘기고 relay /svc 입구가 붙는다 */
  web?: boolean;
}

/** 살아 있는 서비스 하나 (serviceList 항목) — id 는 tmux 세션 id (Windows·plain 폴백은 "pid:N"), name 은 세션 이름(`app …`·`svc …`,
 *  renameTerminal 로 바꾼다), root 는 기동한 워크스페이스, connected 는 데몬이 서비스 헬퍼에 붙어 있는가 (기동 직후 잠시 false,
 *  v30 앱 헬퍼는 늘 false). address 는 해석된 소켓 주소(stdio 는 null) */
export interface ServiceInfo {
  plugin: string;
  service: string;
  unit: ServiceUnit;
  owner: string | null;
  lifetime: ServiceLifetime;
  channel: ServiceChannel;
  address: string | null;
  kind: 'app' | 'service';
  id: string;
  name: string;
  root: string;
  url: string | null;
  connected: boolean;
  created: number;
  /** 웹 소켓이 있는가 (와이어 v37) */
  web: boolean;
}

/** procRun 결과 (와이어 v31, ticket orchestration-plugin) — code 는 종료 코드(시그널 종료면 null), stdout·stderr 는 각각 1MiB 에서
 *  잘리고 잘렸으면 truncated */
export interface ProcResult {
  code: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

/** 백엔드 연결이 끊겨 실패한 호출의 Error.code·닫힌 서비스 연결의 code (plugin-api 의 ErrorCode) */
export type BackendErrorCode = 'BACKEND_DISCONNECTED';

/** 서비스 이벤트 (와이어 v33) — state·message 는 unit 의 청중(machine 은 모든 세션, 그 밖은 같은 root 의 세션)에 방송된다.
 *  state: started·connected(헬퍼 링크 — stdio 통로가 이때부터 닿는다)·disconnected(링크만 끊김, 서비스는 살 수 있다)·stopped(code 는
 *  스스로 끝났을 때의 종료 코드). message 는 stdio 서비스 stdout 의 JSON 한 줄. data·closed 는 이 세션이 연 소켓 연결(conn)의 것 —
 *  closed 는 서비스가 끝났거나 소켓이 닫혔거나 이 백엔드의 연결이 끊긴 때 (error 는 사유, code 는 백엔드 연결이 끊긴 때만) */
export type ServiceEvent =
  | {
      kind: 'state';
      plugin: string;
      service: string;
      unit: ServiceUnit;
      owner: string | null;
      root: string;
      serviceKind: 'app' | 'service';
      state: 'started' | 'connected' | 'disconnected' | 'stopped';
      code: number | null;
    }
  | { kind: 'message'; plugin: string; service: string; unit: ServiceUnit; owner: string | null; root: string; message: unknown }
  | { kind: 'data'; conn: number; data: Uint8Array }
  | { kind: 'closed'; conn: number; error: string | null; code?: BackendErrorCode };

/** 상태 보관소의 deck (와이어 v34, ticket card-ledger-daemon) — 보존 card 가 하나 이상일 때만 있다. key 는 보관소가 발급한
 *  열쇠(불투명한 문자열 — 지금은 `d<16진>`, 옛 터미널 deck 은 그 deck id 그대로), cards 는 보존 card id 의 순서 */
export interface StoreDeck {
  key: string;
  name: string | null;
  cards: string[];
  /** multi deck (와이어 v36, ticket deck-unify-all-tabs) — card 를 명시적으로 더한 적이 있다. 되돌아가지 않는다. 옛 보관소는 싣지 않는다 */
  multi?: boolean;
  /** single 에서 card 이름을 따로 고쳐 deck 이름과의 연동이 깨졌다 (와이어 v36) */
  unlinked?: boolean;
}

/** 상태 보관소의 보존 card — id 는 터미널이면 tmux 세션 id, 그 밖은 데몬 발급(불투명한 문자열 — 지금은 `c<16진>`, 서비스 owner 로도 쓰인다). kind 는
 *  보관소가 해석하지 않는 범용 값('terminal'·'plugin'·'file'·'url' …), desc 는 kind 별 값 — terminal: {created}(데몬이 채운다),
 *  plugin: {pluginId, viewId, key?}, file: {path}, url: {url} */
export interface StoreCard {
  id: string;
  kind: string;
  desc: Record<string, unknown>;
  deck: string;
  group: string | null;
  /** card 표시 이름 (와이어 v36, ticket deck-unify-all-tabs) — null·없음이면 기본 이름(터미널은 tmux 세션 이름). 바꿔도 세션 이름은 그대로 */
  name?: string | null;
  /** 닫기 요청을 받았다 (와이어 v53, ticket card-close-request-style) — 켜기만 한다. 이름 대신 이 값으로 꾸밈을 그린다 */
  closeRequested?: boolean;
  /** 고정 (와이어 v59, ticket card-group-demo-review) — 자기 그룹(그룹 없으면 그룹 밖 구역)의 맨 위에 모이고, 끌어서 그 구역을 벗어나지 못한다 */
  pinned?: boolean;
  /** 주인 card 의 id (와이어 v62, ticket card-group-anonymous-nested) — 이 card 가 그 아래에 묶였다. 아래 card 가 있는 card 는 자기를 맨 위로 한
   *  묶음으로 그려진다 (묶음이라는 객체는 없다). 아래 card 는 늘 주인과 같은 group 이다 (보관소가 지킨다) */
  owner?: string | null;
}

/** storeSnapshot 결과 — rev 는 이 root 의 변경 번호, open 은 어느 프런트든 연 deck 열쇠 */
export interface StoreSnapshot {
  rev: number;
  decks: StoreDeck[];
  cards: StoreCard[];
  open: string[];
}

/** card 제거 사유 — close(card x)·deck-close(Ctrl+x)·exited(감싼 프로세스가 스스로 끝남 — 데몬이 낸다)·unpreserve(보존 끄기 —
 *  cardRemoved 가 나가지 않고 터미널 세션도 끝내지 않는다)·replaced(프런트의 card 교체 — 데몬은 close 와 같게 처리하고 사유를 그대로
 *  방송한다, 와이어 v51, ticket plugin-card-replace) */
export type StoreRemoveReason = 'close' | 'deck-close' | 'exited' | 'unpreserve' | 'replaced';

/** 상태 보관소 이벤트 (와이어 v34 `store`) — 같은 root 의 모든 프런트에 온다 (요청한 프런트 포함, 응답과의 순서는 계약이 아니다).
 *  deck·card·cardRemoved 의 rev 는 알림 하나마다 1 씩 오른다 — 건너뛰면 storeSnapshot 을 다시 받는다. open 은 rev 를 올리지 않고
 *  지금 값을 싣는다. resync 는 데몬이 보관소에 다시 붙은 때 (인계·재기동) — storeSnapshot 을 다시 받는다 */
export type StoreEvent =
  | { type: 'deck'; rev: number; deck: StoreDeck | { key: string; removed: true } }
  | { type: 'card'; rev: number; card: StoreCard }
  | { type: 'cardRemoved'; rev: number; card: string; deck: string; cardKind: string; pluginId?: string; reason: StoreRemoveReason }
  | { type: 'open'; rev: number; open: string[] }
  | { type: 'state'; card: string; key: string; value: unknown }
  | { type: 'resync' };

/** 세션 한 장의 카드 사실 + 등록 (와이어 v28, ticket card-hierarchy) — listTerminals 항목과 같은 값에 등록부 한 줄이 붙는다.
 *  서버 전체를 훑는 listTerminals·listAgents 와 달리 그 세션만 읽어 프로세스 둘로 끝난다 (`superlite whoami`·카드 생성의
 *  그룹 상속). root·deckName·group·registration 은 세션 환경변수라 없으면 null. deck 은 덱 id (늘 있다, 와이어 v29) */
export interface TerminalSelf {
  id: string;
  name: string;
  root: string | null;
  cwd: string;
  deck: string;
  deckName: string | null;
  group: string | null;
  /** 터미널 git 인증 모드 (와이어 v32) — 세션 환경변수, 없으면 null = allow */
  gitAuth: GitAuthMode | null;
  registration: AgentInfo | null;
}

/** 원격 접속 단계 (relay 의 connectStage 이벤트) — ssh: 원격 정보 조회(인증 포함) → helper: 헬퍼
 *  존재 확인 → upload: 헬퍼 업로드(없을 때만, bytes 동봉) → daemon: 원격 데몬 기동·attach 대기.
 *  완료 신호는 따로 없다 — attach 응답 도달이 곧 완료. 로컬 세션은 이 이벤트가 오지 않는다 */
export type ConnectStage = 'ssh' | 'helper' | 'upload' | 'daemon';

/** 원격 접속 중 ssh 가 묻는 질문 하나 (relay 의 sshAsk 이벤트, ticket ssh-password-prompt) — 비밀번호·호스트 키 확인·2FA 코드.
 *  reply(null) 은 취소 — 그 접속은 실패로 끝나고 Retry 전까지 자동 재접속하지 않는다 */
export interface SshAsk {
  host: string;
  /** ssh 가 낸 문구 그대로 (호스트 키 확인은 여러 줄) */
  prompt: string;
  /** 입력을 가린다 — 호스트 키 확인(yes/no)만 false */
  secret: boolean;
  /** 같은 질문을 다시 묻는다 — 앞의 답이 틀렸다 */
  retry: boolean;
  reply(answer: string | null): void;
}

export interface QuickOpenItem {
  path: string;
  /** 파일명 안 매치 문자 인덱스 (UTF-16) — 비어 있으면 경로로만 매치된 항목 */
  highlights: number[];
}
export interface QuickOpenResult {
  items: QuickOpenItem[];
  /** 상한(512)에 걸려 잘렸다 */
  limitHit: boolean;
}

/** 메인 창 표시 한 건 (와이어 v42 mainWindow, ticket plugin-main-renderer) — tmux 세션 단위 (터미널 카드, 와이어 v48 부터 서비스 카드도) */
export interface MainWindowInfo {
  tmux: string;
  windows: number;
  main: boolean;
  pinned: boolean;
}

/** 세션 머신의 플러그인 main 런타임 (와이어 v43 mainPlugins·mainList, ticket plugin-main-renderer 2단계) — 그 머신의 새 방식
 *  플러그인(apiVersion 2) main 을 데몬이 node 하나에서 켠다. node 는 쓸 node 의 상태, log 는 main 출력이 쌓이는 그 머신의 파일 */
export interface MainHostState {
  node: { state: 'unknown' | 'ready' | 'missing' | 'installing' | 'failed'; version?: string; error?: string; path?: string };
  log: string | null;
  /** bad 는 매니페스트 오류(동사 이름 충돌·depends 고리 등) — 고치고 다시 훑기 전에는 켜지지 않는다. 실행 중 오류는 status error 만 */
  plugins: { id: string; dir: string; status: 'active' | 'waiting' | 'error' | 'disabled'; error: string | null; bad?: boolean }[];
}

/** 창이 공개한 인터페이스 하나 (와이어 v43 winIfaces) — main 이 `<plugin>/<name>` 으로 찾는다. scope own 은 같은 플러그인의 main 만 */
export interface IfaceDecl {
  plugin: string;
  name: string;
  scope: 'all' | 'own';
}

/** 한 초 동안 주고받은 WebSocket payload 바이트 — 프레임이 없던 초는 목록에 없다 */
export interface TrafficSecond {
  sec: number;
  sent: number;
  received: number;
}
export interface TrafficStats {
  sent: number;
  received: number;
  /** 최근 초별 기록 (오래된 것부터, 최대 61개) — 팝오버를 열기 전 구간도 그래프에 보이도록 백엔드가 늘 쌓는다 */
  history: TrafficSecond[];
}

/** 세션 머신의 자원 사용량 (와이어 v52, ticket statusbar-overhaul). 읽지 못한 값은 null. cpu 는 0~100 이고 첫 호출은 직전 값이 없어 null */
export interface SystemStats {
  cpu: number | null;
  memUsed: number | null;
  memTotal: number | null;
  diskMount: string | null;
  diskUsed: number | null;
  diskFree: number | null;
  diskTotal: number | null;
}

export interface ThinBackend {
  workspace(): Promise<WorkspaceInfo>;
  /** path 디렉토리의 직계 엔트리. 정렬은 호출자 책임. 절대 경로(와이어 v16)면 워크스페이스 밖도
   *  나열한다 — 항목 path 는 절대('/' 구분), repo 표식 없음 (폴더 탭의 밖 탐색) */
  readDir(path: string): Promise<DirEntry[]>;
  /** 크기 초과(maxBytes 또는 백엔드 기본 상한)·이진/미지원 인코딩은 reject 가 아니라
   *  unopenable 로 온다 — 실존하지 않는 경로 등 실제 실패만 reject 다. maxBytes 는
   *  undo 캡처 등 호출측 상한 (초과 파일을 읽어 나르지 않는다).
   *  encoding: 'base64' 면 UTF-8 검증 없이 바이트를 base64 content 로 나른다 (이미지 뷰어 등 —
   *  writeFile 이진 통로와 대칭). binary unopenable 은 안 생기고 크기 상한(large)만 남는다.
   *  offset 이 있으면(base64 전용, 와이어 v11) 범위 읽기 — 크기 상한 없이 offset 부터 maxBytes
   *  만큼, EOF 를 넘으면 짧게 온다 (hex 뷰어 청크). path 는 루트 상대 외에 절대 경로도 받는다
   *  (폴더 탭의 밖 탐색 — 데몬은 '..' 만 거부). */
  readFile(path: string, opts?: { maxBytes?: number; encoding?: 'base64'; offset?: number }): Promise<FileContent>;
  /** 내용 없이 실존·변경만 확인하는 경량 검사 — 정규 파일 전용(디렉토리는 reject). orphan 재검증용. 절대 경로 허용.
   *  dir:true(와이어 v21)면 디렉토리도 받아 kind 로 구분 — 터미널 경로 링크의 실존 필터.
   *  hash:true(와이어 v38)면 mtime·내용 sha256 도 — 파일 전체를 읽으므로 etag 가 바뀌었을 때만 묻는다 */
  stat(path: string, opts?: { dir?: boolean; hash?: boolean }): Promise<FileStat>;
  /**
   * etag 를 주면 낙관적 충돌 검사 — 불일치(+내용 상이) 시 쓰지 않고 conflict. 생략 시 무조건 쓴다.
   * encoding: 'base64' 면 content 를 이진으로 디코드해 쓴다 (클립보드 이미지 저장 등) —
   * JSON 텍스트 와이어의 이진 통로. 생략 시 UTF-8 텍스트 그대로.
   * append (와이어 v14): true 면 etag 검사 없이 기존 파일 끝에 덧붙인다 — 청크 업로드의 후속
   * 조각 (첫 조각은 append 없이 써 파일을 새로 만든다). path 는 절대 경로도 받는다.
   */
  writeFile(path: string, content: string, etag?: string, encoding?: 'base64', append?: boolean): Promise<WriteResult>;
  /** 빈 파일 배타적 생성 — 중간 디렉토리 자동 생성, 이미 존재하면 reject (기존 내용 보호) */
  createFile(path: string): Promise<void>;
  /** 디렉토리 배타적 생성 — 중간 디렉토리 자동, 이미 존재하면 reject (undo 의 "내가 만든 것" 전제 보호) */
  createDir(path: string): Promise<void>;
  /** 이름 변경/이동 — 대상이 이미 존재하면 reject */
  rename(from: string, to: string): Promise<void>;
  /**
   * from(임시 파일)으로 to 를 원자적으로 교체 (와이어 v38 rename overwrite, 옵셔널 — WsBackend 만). etag 를 주면 to 의
   * etag 가 같을 때만 — 다르거나 to 가 없으면 conflict(from 은 데몬이 지운다). 생략하면 무조건(없으면 새로 생긴다). 권한
   * 비트는 to 의 것을 잇고 심링크 to 는 reject. writeFile 처럼 절대 경로도 받는다. Open Externally 연결의 업로드 (ticket external-shared-link)
   */
  replaceFile?(from: string, to: string, etag?: string): Promise<ReplaceResult>;
  /** 파일·디렉토리 복사 (와이어 v19, 디렉토리는 재귀) — 대상이 이미 존재하거나 자기 하위면 reject */
  copy(from: string, to: string): Promise<void>;
  /** 파일·디렉토리 겸용 삭제 (디렉토리는 재귀, 휴지통 없음) */
  delete(path: string): Promise<void>;
  /** Quick Open 후보 검색 (와이어 v12) — 목록은 백엔드가 들고, 패턴별 상위 결과만 온다.
   *  파일명 subsequence 매치(highlights = 파일명 안 인덱스)가 앞, 전체 경로 매치(highlights
   *  없음)가 뒤. fresh 면 백엔드가 목록을 다시 걷는다 — 무효화 판단은 호출측(files 모듈) */
  quickOpen(pattern: string, fresh?: boolean): Promise<QuickOpenResult>;
  /**
   * '폴더 열기' 경로 탐색용 — 임의 절대 경로의 하위 디렉토리 이름 나열 (정렬됨).
   * 실 백엔드 전용 (mock 은 가짜 트리 밖 경로가 없어 미구현 — 커맨드 등록의 지원 신호로도 쓴다).
   */
  browseDir?(path: string): Promise<string[]>;
  /** 단순 부분 문자열 검색. 대소문자 무시 여부는 옵션. */
  search(query: string, opts?: { caseSensitive?: boolean }): Promise<FileSearchResult[]>;
  /**
   * 워크스페이스 안의 git 저장소 자동 탐색 (와이어 v13) — 루트 포함, 루트 상대 디렉토리 목록
   * (루트는 ''). 깊이·개수 상한은 데몬 몫 — 더 깊은 저장소는 readDir 의 repo 표식으로 닿는다.
   * 이하 git* 의 repo 는 이 목록의 원소이고, path 계열 인자·결과는 그 저장소 기준 상대 경로다.
   */
  gitRepos(): Promise<string[]>;
  /** 저장소가 아니면 branch·head 둘 다 '' (unborn 은 branch 가 있다) */
  gitStatus(repo: string): Promise<GitStatus>;
  /** rev(기본 HEAD) 시점 파일 내용 (diff 뷰의 original 쪽). 그 시점에 없으면(untracked·루트 커밋의
   *  부모) 빈 문자열. rev 는 커밋 해시 또는 '<hash>^' 만 (와이어 v20) */
  gitOriginalContent(repo: string, path: string, rev?: string): Promise<string>;
  /** 인덱스(staged)만 커밋. 전체 커밋은 호출측이 gitStage 로 먼저 올린다 (VS Code smart commit). */
  gitCommit(repo: string, message: string): Promise<void>;
  /** 파일들을 인덱스에 올린다 (삭제도 스테이징). 빈 배열은 no-op */
  gitStage(repo: string, paths: string[]): Promise<void>;
  /** 파일들을 인덱스에서 내린다 (워킹트리는 그대로) */
  gitUnstage(repo: string, paths: string[]): Promise<void>;
  /** 워킹트리 변경 되돌리기 — paths 는 인덱스 내용으로 복원, untracked 는 파일 삭제. 파괴적 — 확인은 호출측 */
  gitDiscard(repo: string, paths: string[], untracked: string[]): Promise<void>;
  /** HEAD 부터 최근 커밋 목록 (unborn/비 git 은 빈 배열) */
  gitLog(repo: string, limit: number): Promise<GitLogItem[]>;
  /** 커밋의 변경 파일 목록 (와이어 v20) — 첫 부모 대비. 병합은 첫 부모 한쪽만, 루트 커밋은 전부 added */
  gitCommitFiles(repo: string, hash: string): Promise<GitCommitFile[]>;
  /** 로컬 브랜치 이름 목록 */
  gitBranches(repo: string): Promise<string[]>;
  /** 브랜치 전환 (git checkout). 충돌 등 실패는 reject */
  gitCheckout(repo: string, branch: string): Promise<void>;
  /**
   * 원격 동기화 (와이어 v18). 인증은 그 머신의 credential helper(GCM 등)가 먼저 — 비었을 때 뒤에
   * 덧붙인 데몬의 helper 모드가 onRequest('credential', {action, host, …}) 를 프론트에 보낸다
   * (host.ts → gitauth, get/store/erase). 실패(인증 거부·충돌·원격 없음)는 git 의 stderr 로 reject
   */
  gitFetch(repo: string): Promise<void>;
  gitPull(repo: string): Promise<void>;
  /** 상류 없는 브랜치는 origin 에 같은 이름으로 올린다 (push.autoSetupRemote) */
  gitPush(repo: string): Promise<void>;
  /** attach (와이어 v17): 새 셸 대신 기존 tmux 세션(TerminalInfo.id)에 붙는다 — 같은 세션을 여러
   *  탭·창이 동시에 볼 수 있다 */
  /** cwd (와이어 v25): 새 셸의 작업 폴더 — 카드 생성(`superlite card new --cwd`)이 워크트리를 준다. 없으면 root.
   *  없는 폴더는 spawn 실패(termData 사유 + termExit null). deck (와이어 v29): 새 카드가 속할 덱 id — 새 세션 환경에 남아
   *  listTerminals 의 deck 으로 돌아온다. 없으면 혼자인 새 덱 (deck = 자기 id). plain (와이어 v35): tmux 방식 데몬이어도 셸을
   *  직접 띄운다 — 하단 패널의 임시 터미널 (ticket scratch-terminal-keys). 세션 목록에 없고 onTmux 도 오지 않는다. command (와이어 v55,
   *  plain 일 때만): 셸 대신 이 명령을 실행한다 (unix `sh -c`, Windows `cmd /c`) — 명령이 끝나면 터미널도 끝나고 onExit 의 code 가
   *  그 명령의 종료 코드다. 옛 데몬은 이 키를 읽지 않아 셸이 뜬다 */
  createTerminal(cols: number, rows: number, attach?: string, cwd?: string, deck?: string, plain?: boolean, command?: string): TerminalSession;
  /** 살아 있는 tmux 세션 목록 (와이어 v17, 옵셔널 — WsBackend 만). 기본은 이 워크스페이스 것, all 이면
   *  이 서버의 전부. plain·unsupported 데몬은 빈 배열 */
  listTerminals?(all?: boolean): Promise<TerminalInfo[]>;
  /** tmux 세션 하나 종료 (강제 닫기 — 실행 중인 프로세스가 죽는다). 탭 닫기는 detach 라 세션이 남는다. 덱의 다른 카드는 산다 */
  killTerminal?(id: string): Promise<void>;
  /** 덱 통째 종료 (와이어 v29, 옵셔널 — WsBackend 만, ticket card-hierarchy) — 덱 id 가 같은 세션 전부. 없는 덱은 에러 */
  killDeck?(deck: string): Promise<void>;
  renameTerminal?(id: string, name: string): Promise<void>;
  /** 세션 한 장의 카드 사실 + 등록 (와이어 v28, 옵셔널 — WsBackend 만) — 목록 전체를 훑지 않는다. 없는 세션은 에러 */
  terminalInfo?(id: string): Promise<TerminalSelf>;
  /** 카드 그룹 지정·해제 (와이어 v28, 옵셔널 — WsBackend 만) — group 이 null 이면 해제. 세션 환경변수에 남아 재접속·다른 창에서도 같다 */
  groupTerminal?(id: string, group: string | null): Promise<void>;
  /** 카드의 터미널 git 인증 모드 (와이어 v32, 옵셔널 — WsBackend 만, ticket git-auth-link-toggle) — allow 는 세션 환경변수를 지운다
   *  (기본). 세션 환경에 남아 재접속·다른 창에서도 같다 */
  gitAuthTerminal?(id: string, mode: GitAuthMode): Promise<void>;
  /** 덱 이름 지정·해제 (와이어 v29, 옵셔널 — WsBackend 만) — 덱 구성원 전부의 환경변수. name 이 null 이면 해제 */
  renameDeck?(deck: string, name: string | null): Promise<void>;
  /** 클라이언트 tmux.conf 를 이 데몬에 적용 — 반환은 tmux 가 낸 경고·오류 문자열 (없으면 '') */
  applyTmuxConf?(content: string): Promise<string>;
  /** 터미널의 현재 작업 디렉토리 (와이어 v21, 옵셔널 — WsBackend 만). tmux 는 활성 pane 의 cwd, plain 은 root */
  termCwd?(term: number): Promise<TermCwd>;
  /** 등록된 에이전트 전부 (와이어 v23, 옵셔널 — WsBackend 만). 이 데몬의 tmux 서버 전체 — 오케스트레이터와 워커는
   *  다른 워크트리(root)에 산다. plain·unsupported 데몬은 에러 */
  listAgents?(): Promise<AgentInfo[]>;
  /** tmux 세션 id 단위 등록 (같은 세션은 덮어쓴다). 데몬이 세션 환경변수에 저장 — 세션이 죽으면 함께 사라진다.
   *  parent 는 상위 에이전트의 tmux session id (이름 해석은 호출측 몫) */
  registerAgent?(reg: { id: string; name: string; role?: string; lane?: string; parent?: string }): Promise<void>;
  /** tmux 세션 활성 pane 의 화면 텍스트 (와이어 v25, 옵셔널 — WsBackend 만). 기본은 보이는 화면, lines 면 스크롤백 포함 마지막 lines 줄 */
  captureTerminal?(id: string, lines?: number): Promise<string>;
  /** tmux 세션 활성 pane 에 텍스트 입력 (와이어 v25) — 글자 그대로(send-keys -l), enter 면 Enter 키를 뒤따라 */
  sendTerminal?(id: string, text: string, enter: boolean): Promise<void>;
  /** 클립보드 이미지를 데몬 머신의 임시 폴더에 저장하고 그 절대 경로를 돌려준다 (와이어 v27, 옵셔널 —
   *  WsBackend 만). 터미널 붙여넣기 전용 — 터미널의 에이전트(claude·codex)는 이미지를 파일 경로로만
   *  받고 그 파일은 에이전트가 도는 머신에 있어야 한다 (ticket terminal-image-paste). writeFile 로
   *  대신하지 못하는 것은 절대 경로의 상위 폴더를 만들지 않기 때문이다. name 은 파일명 한 조각
   *  (구분자·'..' 는 데몬이 거부), content 는 base64 */
  pasteImage?(name: string, content: string): Promise<string>;
  /** 스티커 메모 목록 (와이어 v41, 옵셔널 — WsBackend 만, ticket sticky-memo) — 그 장소 폴더의 <id>.md 전부, 폴더가 없으면 빈 목록 */
  memoList?(scope: MemoScope): Promise<MemoFile[]>;
  /** 메모 쓰기 — 폴더와 그 위 .superlite/.gitignore(`*`)가 없으면 만든다. id 는 파일 이름 한 조각(데몬이 구분자·'..' 거부).
   *  쓴 뒤의 수정 시각·크기를 돌려준다 */
  memoWrite?(scope: MemoScope, id: string, text: string): Promise<MemoStamp>;
  /** 메모 지우기 — 없으면 무동작 */
  memoDelete?(scope: MemoScope, id: string): Promise<void>;
  /** 메모 한 장의 바깥 변경 확인 — 데몬이 stat 만 보고 stamp 와 같으면 {same}(내용 안 읽음), 다르면 새 내용, 없으면 {gone} */
  memoCheck?(scope: MemoScope, id: string, stamp: MemoStamp): Promise<MemoCheck>;
  /** 서비스 attach-or-start (와이어 v33, 옵셔널 — WsBackend 만, ticket background-service) — 같은 좌표가 이미 돌면 그것을
   *  돌려주고(started false) 없으면 띄운다. 동시에 불러도 하나만 뜬다 */
  serviceStart?(spec: ServiceSpec): Promise<ServiceInfo & { started: boolean }>;
  /** 서비스 중지 — 프로세스를 죽이고 연결을 전부 닫는다. 돌고 있지 않으면 에러 */
  serviceStop?(ref: ServiceRef): Promise<void>;
  /** 카드 제거 때 — 그 카드(owner)의 owned 서비스를 전부 중지하고 개수를 돌려준다 */
  serviceRelease?(owner: string): Promise<number>;
  /** 살아 있는 서비스 — 기본은 이 세션에 보이는 것(machine 은 어디서나, 그 밖은 이 root), all 이면 서버 전부. 터미널 목록
   *  (listTerminals)에는 서비스 세션이 빠진다 */
  serviceList?(all?: boolean): Promise<ServiceInfo[]>;
  /** stdio 서비스 stdin 에 JSON 한 줄 */
  serviceSend?(ref: ServiceRef, message: unknown): Promise<void>;
  /** 연결 (detach 가능한 붙기) — 준비될 때까지 기다린다: stdio 는 헬퍼 링크, 소켓은 접속 성공. timeoutMs 기본 10초, 그 전에
   *  서비스가 사라지면 에러. 소켓 연결의 바이트는 data 이벤트로 온다. tmux(와이어 v48)는 서비스의 tmux 세션 id — 그 서비스 카드의
   *  메인 창 단위 (winFocus·winPin·mainWindow). 폴백 서비스·옛 데몬이면 없다 */
  serviceConnect?(ref: ServiceRef, timeoutMs?: number): Promise<{ conn: number; channel: ServiceChannel; tmux?: string | null }>;
  /** 소켓 연결에 바이트 쓰기 */
  serviceWrite?(conn: number, data: Uint8Array): Promise<void>;
  /** 연결 닫기 (detach — 서비스는 산다. transient 면 마지막 연결 뒤 유예 판정) */
  serviceDisconnect?(conn: number): Promise<void>;
  /** 한 번 실행하고 끝나는 셸 명령 (와이어 v31, 옵셔널 — WsBackend 만, ticket orchestration-plugin) — 데몬 머신(원격이면 원격)의
   *  로그인 셸(`$SHELL -lc`, Windows `cmd /C`)로 cwd(절대 또는 root 상대, 없으면 root)에서 실행해 출력을 통째로 돌려준다.
   *  TMUX 는 빼고 넘긴다. 서비스(serviceStart)와 달리 상주하지 않는다. 명령이 안 끝나면 응답도 없다 (타임아웃 없음) */
  procRun?(command: string, cwd?: string): Promise<ProcResult>;
  /** 서비스 이벤트 구독 (와이어 v33, 옵셔널 — WsBackend 만) — 이 세션에 보이는 서비스의 상태·메시지와 이 세션이 연 연결의
   *  data·closed. 구독자는 model/services.watchServiceEvents */
  onServiceEvent?(cb: (ev: ServiceEvent) => void): void;
  /** 상태 보관소 (와이어 v34, 옵셔널 — WsBackend 만, ticket card-ledger-daemon) — 보존 card·deck 의 원본. 단위는 이 세션의 root
   *  (같은 폴더를 연 창·탭은 같은 것을 본다). 데몬이 5초 동안 보관소에 닿지 못하면 store* 는 에러로 끝난다.
   *  storeSnapshot: 전체. 데몬이 먼저 tmux 와 맞춘다 (사라진 세션의 card 제거, 모르는 세션 등록) */
  storeSnapshot?(): Promise<StoreSnapshot>;
  /** deck 열쇠 발급 — 빈 deck 은 snapshot·이벤트에 나오지 않고 첫 card 가 들어올 때 나타난다 */
  storeDeckNew?(name?: string): Promise<string>;
  /** deck 이름 — null 이면 해제. 없는 deck 은 에러 */
  storeDeckRename?(deck: string, name: string | null): Promise<void>;
  /** card 등록 (보존 켜기) — id 를 주지 않으면 발급한다 (터미널은 tmux 세션 id 를 준다). 없는 deck 열쇠는 그 열쇠로 deck 이
   *  생긴다. 이미 있는 id 면 desc·group 은 준 것만 바뀌고 자리는 deck 이 다르거나 index 를 줬을 때만 바뀐다. 반환은 card id */
  storeCardAdd?(deck: string, card: { id?: string; kind: string; desc?: Record<string, unknown>; group?: string | null; owner?: string }, index?: number): Promise<string>;
  /** card 자리 옮기기 — 다른 deck 으로도. 비게 된 deck 은 사라진다 */
  storeCardMove?(card: string, deck: string, index: number): Promise<void>;
  /** deck 의 표시 상태 (와이어 v36) — multi·unlinked 는 켜기만 한다 (일방향) */
  storeDeckUpdate?(deck: string, patch: { multi?: true; unlinked?: true }): Promise<void>;
  /** card 의 desc·group·name·pinned·owner 고치기 — 주지 않은 것은 그대로, group·name null 은 해제 (name 은 와이어 v36, pinned 는 와이어 v59).
   *  owner(와이어 v62)는 주인 card 의 id — 그 아래로 넣고 그룹도 주인의 것으로, null 은 떼어 낸다. group 은 `/` 로 이은 경로이고, 주인의
   *  group 을 고치면 아래 card 가 따라가며 아래 card 의 group 만 고치면 주인에게서 떨어진다 */
  storeCardUpdate?(card: string, patch: { desc?: Record<string, unknown>; group?: string | null; name?: string | null; closeRequested?: true; pinned?: boolean; owner?: string | null }): Promise<void>;
  /** card 제거 — 멱등 (없던 card 면 null). 터미널 card 는 데몬이 tmux 세션도 끝낸다 (unpreserve 제외) */
  storeCardRemove?(card: string, reason: StoreRemoveReason): Promise<StoreCard | null>;
  /** deck 통째 제거 (Ctrl+x) — 제거된 card 들 */
  storeDeckRemove?(deck: string): Promise<StoreCard[]>;
  /** 이 프런트가 연 deck 열쇠 집합을 통째로 교체 — 연결이 끊기면 데몬이 비우므로 재접속 뒤 다시 보낸다 */
  storeOpenDecks?(decks: string[]): Promise<void>;
  /** card state 읽기 — key 하나(없으면 null) 또는 전부 */
  storeStateGet?(card: string, key: string): Promise<unknown>;
  storeStateAll?(card: string): Promise<Record<string, unknown>>;
  /** card state 쓰기 — null 이면 삭제. 없는 card 는 에러 */
  storeStateSet?(card: string, key: string, value: unknown): Promise<void>;
  /** 상태 보관소 이벤트 구독 (와이어 v34 `store`, 옵셔널 — WsBackend 만) */
  onStoreEvent?(cb: (ev: StoreEvent) => void): void;
  /** 데몬의 터미널 방식 구독 — attach 응답마다 (재접속 포함). error 는 plain 의 사유 */
  onTerminalMode?(cb: (mode: TerminalMode, error: string | null) => void): void;
  /** 접속 모드 구독 (와이어 v54, 옵셔널 — WsBackend 만) — attach 응답마다 (재접속 포함). 옛 데몬은 필드가 없어 full */
  onRemoteMode?(cb: (mode: RemoteMode) => void): void;
  /** 에이전트 상태 변경 구독 (와이어 v24 termAgent, 옵셔널 — WsBackend 만). 데몬이 attach 된 모든 세션에 방송하므로
   *  이 세션이 열지 않은 tmux 세션의 것도 온다 — 구독자가 tmux 세션 id 로 탭·카드·사이드바 행에 사영한다 */
  onTermAgent?(cb: (tmuxId: string, status: AgentStatus) => void): void;
  /** 메인 창 (ticket plugin-main-renderer 1단계, 와이어 v42, 옵셔널 — WsBackend 만). 데몬은 셸 동사·git 인증 요청을 그 카드를 연 창
   *  가운데 메인 창(고정 > 그 카드의 마지막 포커스 > 남은 창, AFK 는 맨 뒤)으로 보낸다. winBind 는 이 연결이 속한 창 id(페이지마다
   *  하나), winAfk 는 이 창의 입력 없음 상태 — 둘 다 데몬이 연결마다 잊으므로 WsBackend 가 기억해 재접속(attach 응답)마다 다시
   *  보낸다. winFocus 는 창이 포커스를 되찾거나 포커스 상태에서 카드를 앞으로 꺼냈을 때 그 카드의 tmux 세션 id(터미널은
   *  그 터미널의 것, 서비스 카드는 그 서비스의 것 — 와이어 v48, 없으면 null). winPin 은 그 카드의 고정을 이 창으로(on) / 이 창의 고정을 푼다(off). 응답 없는 알림이다 */
  winBind?(window: string): void;
  winAfk?(afk: boolean): void;
  winFocus?(tmux: string | null): void;
  winPin?(tmux: string, on: boolean): void;
  /** 메인 창 표시 구독 (와이어 v42 mainWindow) — 이 세션이 연 터미널 카드와 서비스 카드(와이어 v48)마다 바뀔 때: windows 는 그 카드를 연 창 수(가려진 카드
   *  포함), main 은 이 창이 메인인가, pinned 는 이 창에 고정됐는가 */
  onMainWindow?(cb: (info: MainWindowInfo) => void): void;
  /** 플러그인 main 런타임 (ticket plugin-main-renderer 2단계, 와이어 v43, 옵셔널 — WsBackend 만). 이 세션 데몬의 머신 단위다.
   *  mainList 는 상태(켤 main 이 있는데 호스트가 없으면 데몬이 다시 띄운다), mainReload 는 다시 훑고 새로 띄우기(설치·제거·업데이트·
   *  개발 폴더 변경 뒤), mainEnable 은 이 머신에서 켜고 끄기(그 머신에 붙은 모든 PC 에서 — 사용자 결정 2026-10-16), mainData 는 그
   *  머신에 저장되는 storage·설정값 (설정의 get·all 은 저장값이 없으면 매니페스트 기본값, set 의 value null 은 삭제) */
  mainList?(): Promise<MainHostState>;
  mainReload?(): Promise<MainHostState>;
  mainEnable?(id: string, on: boolean): Promise<MainHostState>;
  mainData?(id: string, area: 'storage' | 'settings', op: 'get' | 'set' | 'all', key?: string, value?: unknown): Promise<unknown>;
  /** 그 플러그인의 main 이 api.expose 한 함수를 부른다 (와이어 v44, 3단계) — 창의 renderer·화면 대신. activate 필터로 기다리던 main 은
   *  이때 켜진다. 반환은 함수의 결과(undefined 는 null) */
  mainCall?(id: string, iface: string, method: string, args: unknown[]): Promise<unknown>;
  /** 플러그인 폴더를 지우기 직전에 그 main 의 uninstall 을 부른다 (와이어 v47) — main 이 없거나 꺼졌으면 데몬은 부르지 않고 null.
   *  옛 데몬은 unknown method 로 답한다 */
  mainUninstall?(id: string): Promise<null>;
  /** mainPlugins 사건 구독 — 상태가 바뀔 때와 attach 마다 (재접속 뒤 다시 묻는다) */
  onMainPlugins?(cb: (s: MainHostState) => void): void;
  /** mainSetting 사건 구독 — 그 머신의 설정값이 바뀌었다 (다른 PC 가 바꿨어도) */
  onMainSetting?(cb: (id: string, key: string, value: unknown) => void): void;
  /** 이 창이 공개한 인터페이스 목록 통째 (winIfaces, 응답 없는 알림) — 데몬이 연결마다 잊으므로 기억해 attach 마다 다시 보낸다 */
  winIfaces?(list: IfaceDecl[]): void;
  /** 에이전트 훅 설치·제거 (와이어 v24, 옵셔널 — WsBackend 만) — 데몬 머신 홈의 에이전트 설정 파일(claude:
   *  ~/.claude/settings.json)에 superlite 항목만 병합·제거. 원격 세션이면 원격 홈. 반환 path 는 그 파일 */
  agentHooks?(agent: 'claude', action: 'install' | 'uninstall'): Promise<{ path: string; installed: boolean }>;
  /**
   * 기존 데몬 터미널을 이 연결의 핸들로 잡는다 (탭을 다른 창으로 옮기기, 옵셔널 — WsBackend 만).
   * term 만 주면 같은 세션이 이미 소유한 터미널(세션 탭 분리 — 같은 session id 재-attach)의
   * 로컬 핸들 재구성, from 을 주면 같은 root 의 다른 세션이 소유한 터미널을 데몬에서 이 세션으로
   * 옮긴다 (와이어 v10 adoptTerminal — 새 로컬 id 발급). 이동 실패는 onExit(null) 로 드러난다.
   */
  adoptTerminal?(opts: { term?: number; from?: { session: string; term: number } }): TerminalSession;
  /**
   * 파일시스템 변경 푸시 구독 (외부 편집·터미널 작업 반영). overflow 면 changes 는 비어
   * 있고 전체 리프레시가 필요하다. mock 은 미구현 — 구독 자체가 없으면 감시도 없다.
   */
  onFsChanges?(cb: (changes: FsChange[], overflow: boolean) => void): void;
  /**
   * 감시 필터를 건너뛸 경로 목록 교체 (와이어 v38, 옵셔널 — WsBackend 만). 데몬은 node_modules·dist 등 산출물
   * 폴더 깊은 곳의 이벤트를 버리는데, 여기 준 루트 상대 경로는 그래도 fsChanges 로 낸다 — Open Externally 연결
   * 파일의 바깥 변경 (ticket external-shared-link). 연결 스코프라 재접속 뒤 다시 보낸다
   */
  watchPaths?(paths: string[]): Promise<void>;
  /**
   * 파일 감시 한도 도달 구독 (와이어 v50 watchLimited, 옵셔널 — WsBackend 만). Linux 데몬이 감시 상한('cap', 데몬 합계로
   * 시스템 한도의 1/4)이나 OS 한도('os', fs.inotify.max_user_watches)에 닿아 얕은 폴더부터 watched 개만 감시한다 —
   * 연결마다 한 번 온다 (ticket daemon-inotify-exhaustion)
   */
  onWatchLimited?(cb: (watched: number, reason: 'cap' | 'os') => void): void;
  /**
   * 연결 상태 변화 구독 (mock 은 끊길 일이 없어 미구현). 재연결 시 true — 끊김 중 놓친
   * 변경은 복구할 수 없으므로 구독자가 전체 리프레시로 재동기화해야 한다.
   * error: 재시도 무의미한 영구 실패의 사유 (원격 ssh 접속 실패 등) — 이때 connected=false 고정.
   * placeFailed: 헬퍼를 원격에 둘 수 없어 실패했다 (relay close 4504, 와이어 v54 — OS·arch 바이너리 없음·업로드 실패·noexec).
   * 자동 재시도하지 않는다 — 구독자가 Minimal 로 다시 열기를 권한다
   */
  onConnection?(cb: (connected: boolean, error?: string, placeFailed?: boolean) => void): void;
  /** 원격 접속 단계 구독 (옵셔널 — WsBackend 만, 로컬 세션은 발화하지 않는다). null = 접속 완료
   *  (attach 응답 도달). 실패(onConnection 의 error)는 마지막으로 받은 단계에서 난 것이다 —
   *  구독자가 실패 단계를 기록한다 */
  onConnectStage?(cb: (stage: ConnectStage | null, bytes?: number) => void): void;
  /** 원격 접속 중 ssh 질문 구독 (옵셔널 — WsBackend 만). null = 이 백엔드의 질문이 모두 무효 (연결이 닫혔다) */
  onSshAsk?(cb: (ask: SshAsk | null) => void): void;
  /** 원격 통로의 침묵 — true 면 몇 초째 답이 없고 아직 끊겼다고 판정하지 않았다 (옵셔널 — WsBackend 만) */
  onLinkState?(cb: (unstable: boolean) => void): void;
  /** 이 연결이 지금까지 주고받은 WebSocket payload 바이트, 재연결 포함 (옵셔널 — WsBackend 만). 암호화·TCP 오버헤드는
   *  브라우저가 알려 주지 않아 빠지고, 압축해 나르는 대형 파일은 압축된 크기다 (ticket statusbar-overhaul) */
  trafficBytes?(): TrafficStats;
  /** 세션 머신의 자원 사용량 (옵셔널 — WsBackend 만). 데몬의 systemStats, 와이어 v52 */
  systemStats?(): Promise<SystemStats>;
  /** 영구 실패(onConnection error) 뒤 사용자 주도 재접속 — 실패 전 상태로 돌아가 다시 연다.
   *  (옵셔널 — WsBackend 만). 실패하지 않은 연결에는 무동작 */
  reconnect?(): void;
  /**
   * 터미널 입력 배압 상태 구독 (옵셔널 — mock 은 즉시 소화라 미구현). 셸이 입력을 읽지
   * 않아 미소화 전송량이 창을 넘으면 (TerminalSession.id, true) — 이후 입력은 로컬 대기.
   * 대기분이 모두 나가면 false.
   */
  onInputBlocked?(cb: (term: number, blocked: boolean) => void): void;
  /**
   * 재연결은 됐지만 데몬 세션이 회수된 경우(장기 끊김) 구독. deadTerms 는 죽은 터미널의
   * TerminalSession.id 명단 — 구독자가 정리해야 응답 없는 유령 터미널이 남지 않는다.
   * 끊김 중에 만든 터미널은 재연결 큐 flush 로 새 세션에 살아 있으므로 명단 밖이다.
   */
  onSessionLost?(cb: (deadTerms: number[]) => void): void;
  /**
   * 데몬 소켓 요청자(셸 심 등)가 이 세션에 보낸 요청 구독 (와이어 v9, 옵셔널 — mock·빈
   * 세션은 요청자가 없다). 데몬은 method·params 를 해석하지 않는다 — 어떤 요청이 있는지는
   * 구독자의 몫. cb 의 반환값이 요청자에게 result 로, throw 는 error 로 돌아간다 (왕복).
   * 구독이 없으면 구현체가 에러로 답한다.
   * 데몬은 params 에 요청자의 자리를 싣는다: tmux(와이어 v23 — 심이 적어 보낸 tty 의 tmux 세션 id)와 caller(와이어 v56, ticket
   * front-request-gate — {term, tmux, processes: [{pid, name, cmdline}]} 또는 null). caller 는 데몬이 접속 프로세스의 pid 에서
   * 직접 조사한 값이라 허용 판정(model/requestGate)은 이것만 쓴다. Linux 의 데몬만 조사한다
   */
  onRequest?(cb: (method: string, params: unknown) => Promise<unknown>): void;
  /** 연결·핸들 정리 (세션 닫기·창 회수). 옵셔널 — WsBackend(소켓 닫기)·MockBackend(타이머)만, empty 는 없다 */
  dispose?(): void;
}
