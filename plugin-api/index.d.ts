// superlite 플러그인 API 타입 선언 (ticket plugin-core, decision/plugin-architecture D).
// 런타임 코드는 없다 — 로더(front/src/model/plugin.ts)가 이 모양의 객체를 activate 에 넘긴다.
// 배포는 이 repo 폴더뿐이다: 작성자는 package.json 에 "@superlite/plugin": "file:<repo>/plugin-api" 로 건다.
// 후속 ticket(event-bus·apps)이 스텁 멤버를 채울 때 이 파일도 같이 고친다 (verbs 는 plugin-verbs, views·sidebar·settings·commands 는 plugin-views 가 채웠다).

/** plugins/<id>/plugin.json — 필수 id·version·main, 나머지는 선택. permissions 는 예약(읽지 않는다) */
export interface PluginManifest {
  id: string;
  version: string;
  /** 플러그인 폴더 기준 ESM 진입 파일 (예: main.js) */
  main: string;
  /** 지연 활성화 필터 — 있으면 시작 때 코드를 로드하지 않고 대기한다 (판정·깨우기는 plugin-event-bus).
   *  예: "file:**\/*.csv", "verb:itir", "event:terminal.agent", "app:agent" */
  activate?: string[];
  /** 먼저 activate 되어야 하는 플러그인 id — plugins.get(id) 로 그 반환값을 받는다 */
  depends?: string[];
  /** 데몬이 띄우는 앱 백엔드 정의 (plugin-apps) — "workspace·stdio·persistent" 서비스의 축약형 */
  apps?: PluginAppDef[];
  /** 데몬이 띄우는 백그라운드 서비스 정의 (ticket background-service, 와이어 v33) */
  services?: PluginServiceDef[];
  /** 정적 기여 (테마·문법·스니펫, VS Code 와 같은 키·값 모양) — 지금은 파싱만 한다 */
  contributes?: Record<string, unknown>;
  /** 플러그인 유형 (ticket plugin-placement-local-remote, 이름은 VS Code extensionKind). "ui" 는 데몬이 로드할 것이 없는 플러그인 —
   *  이 PC(relay 가 도는 머신)에 설치하고 모든 세션에서 켜진다. fs·proc 는 쓰지만 services·apps·folder.deploy 는 못 쓴다.
   *  "workspace" 는 세션 머신에 파일·프로세스가 필요한 플러그인 — 세션 머신(로컬 세션이면 이 PC, 원격 세션이면 그 원격)에 설치하고
   *  그 머신의 세션에서만 켜진다. 생략하면 apps·services 가 있을 때 "workspace", 없을 때 "ui".
   *  services[].unit 의 "workspace" 와 뜻이 다르다 (이쪽은 설치 머신, unit 은 서비스 개수 단위).
   *  같은 id 의 이 PC 판과 원격 판이 한 페이지에 함께 로드될 수 있다 — 창 전체에서 하나뿐인 이름(customElements 등)을 등록하지 않는다 */
  type?: 'ui' | 'workspace';
}

export interface PluginAppDef {
  id: string;
  /** 데몬이 띄울 셸 명령 — 작업 폴더는 플러그인의 backend/ (원격 세션이면 원격에 올린 사본). unix 는 `$SHELL -lc`, Windows 는 `cmd /C` */
  command: string;
  /** 있으면 `url` 앱 — HTTP 를 서빙하는 프로세스를 URL 탭으로 연다 (plugin-url-app): start 뒤 이 URL 의 탭이 열리고 stop 때
   *  닫힌다. 원격 세션이면 relay 포트 포워드를 거친다 (host 는 URL 의 hostname 그대로 — 원격 머신에서 닿는 주소를 쓴다).
   *  포트가 고정이 아니면 빈 문자열 `""` 로 두고, 앱이 듣기 시작한 뒤 stdout 에 JSON 한 줄 `{"url": "http://…"}` 을 내면
   *  그때 탭이 열린다. 없으면 stdio JSON 을 주고받는 `view` 앱. 프로세스는 SUPERLITE_APP_URL 환경변수로 이 값을 받는다 */
  url?: string;
  /** Sessions 뷰 others 절에서 이 앱을 클릭하면 열 플러그인 뷰 id (이 플러그인이 views.register 한 것, state 는 {app: id}).
   *  없으면 클릭은 그 앱의 tmux pane 을 터미널 탭으로 붙여 로그를 보인다 (ticket sessions-view, 사용자 확정 2026-09-24) */
  view?: string;
}

// ---- 앱 백엔드 (ticket plugin-apps, 결정 B "앱 백엔드"). 매니페스트 apps[] 의 프로세스를 데몬이 tmux 세션 안에서 띄운다 —
//      superlite 를 재시작해도 살아 있다 (Windows 는 데몬 자식으로 폴백). 앱은 stdin 으로 JSON 한 줄을 받고 stdout 으로 JSON
//      한 줄을 낸다. JSON 이 아닌 stdout 줄과 stderr 는 그 tmux 세션의 화면에 남는다 (Sessions 뷰 others 절에서 열어 본다)

/** 살아 있는 앱 하나 — id 는 tmux 세션 id (Windows 폴백은 "pid:N"), name 은 세션 이름(기본 `app <plugin>/<app>`), root 는 소속
 *  워크스페이스, connected 는 데몬↔앱 stdio 통로가 붙어 있는가 (기동 직후·데몬 재시작 직후는 잠시 false) */
export interface AppInfo {
  plugin: string;
  app: string;
  id: string;
  name: string;
  root: string;
  url: string | null;
  connected: boolean;
  /** unix ms */
  created: number;
}

/** apps.connect 가 주는 통로 — send 는 앱 stdin 에 JSON 한 줄, onMessage 는 앱 stdout 의 JSON 한 줄마다. close 는 구독
 *  해제만이고 프로세스는 stop 이 죽인다 */
export interface AppConnection {
  send(message: unknown): Promise<void>;
  onMessage(handler: (message: unknown) => void): () => void;
  close(): void;
}

/** plugin-apps — id 는 이 플러그인 매니페스트 apps[].id. 활성 세션의 데몬(원격이면 원격)에 띄운다. start 는 이미 돌고 있으면
 *  거부(reject), stop 은 tmux 세션을 죽인다. list 는 이 플러그인의 살아 있는 앱만 (정의만 된 앱은 팔레트·`superlite app list`) */
export interface PluginApps {
  start(id: string): Promise<AppInfo>;
  stop(id: string): Promise<void>;
  list(): Promise<AppInfo[]>;
  connect(id: string): AppConnection;
}

// ---- 백그라운드 서비스 (ticket background-service, 와이어 v33, 사용자 결정 2026-09-25). 매니페스트 services[] 의 프로세스를 데몬이
//      tmux 세션 안에서 띄운다 — superlite 를 재시작해도 산다 (Windows 는 데몬 자식으로 폴백). 앱(apps[])과 달리 공유 범위·수명·
//      통로를 고른다. start 는 attach-or-start(이미 돌면 그것에 붙는다), 연결을 닫는 것은 detach 이고 프로세스는 stop 이 죽인다

/** 공유 범위 — machine: 머신(데몬)에 하나, workspace: 워크스페이스마다 하나, card: 카드마다 하나 (opts.owner 가 카드 id) */
export type ServiceUnit = 'machine' | 'workspace' | 'card';
/** 수명 — persistent: stop·자진 종료로만 끝남, transient: 연결이 모두 끊기고 10초 뒤 끝남, owned: card 단위 전용 — 그 카드가
 *  제거될 때 끝남 */
export type ServiceLifetime = 'persistent' | 'transient' | 'owned';
/** 통로 — stdio: JSON 한 줄씩(send·onMessage), uds·tcp: 서비스가 listen 하는 소켓에 데몬이 붙어 바이트를 그대로 중계
 *  (write·onData). 원격 워크스페이스도 원격 데몬이 중계한다 */
export type ServiceChannel = 'stdio' | 'uds' | 'tcp';

export interface PluginServiceDef {
  id: string;
  /** 데몬이 띄울 셸 명령 — unix 는 `$SHELL -lc`, Windows 는 `cmd /C`. 서비스는 해석된 소켓 주소를 SUPERLITE_SERVICE_ADDRESS 로 받는다 */
  command: string;
  /** 기본 workspace */
  unit?: ServiceUnit;
  /** 기본 persistent */
  lifetime?: ServiceLifetime;
  /** 기본 stdio */
  channel?: ServiceChannel;
  /** uds 면 소켓 경로(`~/`·cwd 상대 허용), tcp 면 포트 또는 host:port */
  address?: string;
  /** 작업 폴더 (데몬 머신의 절대 경로). 없으면 workspace·card 는 워크스페이스 root, machine 은 플러그인의 backend/ (원격 세션이면
   *  원격에 올린 사본) */
  cwd?: string;
  /** 웹 화면을 내는 서비스 (ticket plugin-service-web) — 데몬이 웹 소켓 주소(unix 는 uds 경로, Windows 는 127.0.0.1:포트)를 정해
   *  SUPERLITE_SERVICE_WEB 로 넘기고, 서비스는 그 주소에 HTTP(·WebSocket) 서버를 연다. 화면은 ServiceConnection.webUrl() 의 주소를
   *  iframe 에 넣는다 — superlite 연결 하나로 닿으므로 포트를 따로 열지 않는다. 기본 통로(channel)와 별개라 stdio 서비스도 쓴다.
   *  서비스 웹은 경로 접두사 아래에서 돌아야 한다 (상대 경로만 — `/` 로 시작하는 주소는 superlite 쪽으로 간다) */
  web?: boolean;
}

/** 살아 있는 서비스 하나 — id 는 tmux 세션 id (Windows 폴백은 "pid:N"), name 은 세션 이름, root 는 기동한 워크스페이스, owner 는
 *  card 단위의 카드 id, address 는 해석된 소켓 주소(stdio 는 null), connected 는 데몬이 서비스 헬퍼에 붙어 있는가 */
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
  /** unix ms */
  created: number;
  /** 웹 소켓이 있는가 (PluginServiceDef.web) */
  web: boolean;
}

/** 서비스 연결 — 소켓 통로면 write·onData, stdio 통로면 send·onMessage. close 는 detach (서비스는 산다). onClose 는 서비스 종료·
 *  소켓 닫힘·백엔드 연결 끊김 때 한 번 (error 는 사유, detach 면 null) */
export interface ServiceConnection {
  readonly channel: ServiceChannel;
  write(data: Uint8Array | string): Promise<void>;
  send(message: unknown): Promise<void>;
  onData(cb: (data: Uint8Array) => void): () => void;
  onMessage(cb: (message: unknown) => void): () => void;
  onClose(cb: (error: string | null) => void): () => void;
  close(): Promise<void>;
  /** 웹 서비스(PluginServiceDef.web)의 화면 주소 — iframe src 로 쓴다. superlite 의 /svc 입구가 이 연결의 세션을 타고 서비스 웹
   *  소켓에 잇는다 (웹 모드·원격 모두 superlite 연결 하나). 주소에 든 토큰은 이 연결이 닫히거나(close·card 제거) 서비스가 멈추거나
   *  세션 연결이 끊기면 폐기된다 — 다시 붙으면 새로 받는다. 같은 연결에서는 같은 주소를 돌려준다 */
  webUrl(): Promise<string>;
}

/** owner 는 unit 이 card 일 때의 카드 id (플러그인 탭이면 `plugin:<pluginId>/<viewId>[:key]`) */
export interface ServiceOptions {
  owner?: string;
}

/** start·open 전용 — 매니페스트의 command·cwd 대신 쓸 값. 인스턴스마다 인자가 다른 서비스(폴더·세션 id 등)를 위한 자리.
 *  attach-or-start 라 이미 돌고 있으면 무시된다 (ticket agent-plugin-card, 2026-10-04) */
export interface ServiceStartOptions extends ServiceOptions {
  command?: string;
  cwd?: string;
}

/** api.services — id 는 이 플러그인 매니페스트 services[].id. 활성 세션의 데몬(원격이면 원격)에 띄운다. 탭·카드 뷰 안에서는
 *  PluginViewCtx.services(그 뷰의 세션)를 쓴다 — 사용자가 다른 세션 탭을 보는 동안에도 자기 세션의 데몬과 주고받는다 */
export interface PluginServices {
  /** attach-or-start — 이미 돌면 그것(started false), 없으면 띄운다 */
  start(id: string, opts?: ServiceStartOptions): Promise<ServiceInfo & { started: boolean }>;
  stop(id: string, opts?: ServiceOptions): Promise<void>;
  /** 이 플러그인의 살아 있는 서비스 (앱 제외) */
  list(): Promise<ServiceInfo[]>;
  /** stdio 서비스 stdin 에 JSON 한 줄 */
  send(id: string, message: unknown, opts?: ServiceOptions): Promise<void>;
  /** 떠 있는 서비스에 붙는다 (띄우지 않는다) — 준비될 때까지 기다린다: stdio 는 헬퍼 연결, 소켓은 접속 성공 (timeoutMs 기본 10초) */
  connect(id: string, opts?: ServiceOptions & { timeoutMs?: number }): Promise<ServiceConnection>;
  /** start 뒤 connect — 대부분의 플러그인은 이것 하나로 쓴다 */
  open(id: string, opts?: ServiceStartOptions & { timeoutMs?: number }): Promise<ServiceConnection>;
  /** stdio 서비스의 메시지를 연결 없이 구독한다 — start·open 전에 걸어 두면 기동 직후의 첫 줄(동적 URL 통지 등)을 놓치지 않는다.
   *  연결 객체의 onMessage 는 open 이 끝난 뒤에야 걸 수 있어 그 사이의 메시지를 받지 못한다. 반환은 해제 함수 */
  onMessage(id: string, cb: (message: unknown) => void, opts?: ServiceOptions): () => void;
}

export type Severity = 'info' | 'warning' | 'error';

export interface NotifyAction {
  label: string;
  run: () => void;
}

export interface FileStat {
  /** 파일·디렉토리 구분 */
  kind: 'file' | 'directory';
  /** 바이트 크기 */
  size: number;
  /** (mtime,size) 기반 불투명 변경 토큰 */
  etag: string;
}

export interface DirEntry {
  name: string;
  path: string;
  kind: 'file' | 'directory';
}

export interface SearchMatch {
  /** 0-based 줄 번호 */
  line: number;
  /** 매치가 든 줄 전체 */
  lineText: string;
  /** 줄 안 매치 [start, end) 컬럼들 (0-based) */
  ranges: [number, number][];
}

export interface SearchResult {
  path: string;
  matches: SearchMatch[];
}

/** 활성 세션의 파일 (뷰의 ctx.fs 는 그 뷰의 세션) — 데몬 와이어를 타므로 원격 세션이면 원격 머신의 파일이다. 경로는 워크스페이스 상대 또는 절대 */
export interface PluginFs {
  /** 텍스트로 읽는다. 크기 초과·이진이면 거부(reject) */
  read(path: string): Promise<string>;
  write(path: string, text: string): Promise<void>;
  stat(path: string): Promise<FileStat>;
  readDir(path: string): Promise<DirEntry[]>;
  /** 워크스페이스 내용 검색 (부분 문자열) */
  search(query: string, opts?: { caseSensitive?: boolean }): Promise<SearchResult[]>;
}

export interface PluginEditor {
  /** 편집기 탭으로 연다. line 이 있으면 그 줄로 이동 */
  open(path: string, opts?: { line?: number }): Promise<void>;
  /** 활성 파일 탭의 경로 — 파일 탭이 아니면 null */
  active(): string | null;
  /** 열려 있는 문서의 현재 내용(미저장 편집 포함). 열려 있지 않으면 null */
  text(path: string): string | null;
}

export interface PluginStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
}

export interface PluginCommand {
  /** 플러그인 안에서 유일한 id — 팔레트 등록 id 는 `<pluginId>.<id>` 가 된다 */
  id: string;
  /** 팔레트 표시명. "Hello: Say Hi" 처럼 카테고리 접두 포함 */
  title: string;
  run: () => void;
}

/** plugin-views — 커맨드 팔레트(Ctrl+Shift+P) 명령. 키바인딩은 없다(후속). 등록은 플러그인이 deactivate 될 때 함께 사라진다 */
export interface PluginCommands {
  register(cmd: PluginCommand): void;
}

// ---- 화면 (ticket plugin-views, 결정 C). 탭 kind 는 `plugin` 하나 — 탭·카드는 {pluginId, viewId, state} 를 기억하고, 그리는 것은
//      플러그인이다. 코어가 준 el 은 Shadow DOM 안의 요소라 플러그인 CSS 가 앱 스타일과 갈린다 (CSS 변수 --vscode-* 는 상속된다).
//      같은 뷰가 탭·카드·사이드바 뷰릿 세 자리에 다 들어간다

export type ViewSlot = 'tab' | 'card' | 'sidebar';

/** mount 가 받는 컨텍스트 — 자기 자리(탭·카드)의 state·메타를 바꾼다 (사용자 확정 2026-09-24: ctx 개별 함수).
 *  사이드바 뷰릿은 탭이 없어 tabId 가 null 이고 set* 은 무동작이다.
 *  fs·proc·services·folder·platform 은 api 의 같은 이름과 꼴이 같고, 대상 세션만 다르다 (ticket plugin-api-card-session, 사용자 확정
 *  2026-10-09): 탭·카드는 그 뷰가 든 세션에 묶여 사용자가 다른 세션 탭을 보는 동안에도(뷰는 숨겨질 뿐 살아 있다) 자기 세션의 데몬과
 *  주고받는다. 사이드바는 세션이 없어 api 와 같이 부를 때의 활성 세션이다. api 의 것은 늘 활성 세션이라, 탭·카드 뷰에서 api.services
 *  를 쓰면 배경일 때 요청이 다른 세션 데몬으로 가고 자기 세션의 메시지는 받지 못한다 */
export interface PluginViewCtx {
  /** 이 뷰의 세션 파일 (원격 세션이면 원격) */
  fs: PluginFs;
  /** 이 뷰의 세션 데몬 머신에서 명령 실행 */
  proc: PluginProc;
  /** 이 뷰의 세션 데몬의 백그라운드 서비스 — onMessage 도 이 세션에서 온 메시지만, 배경이어도 받는다 */
  services: PluginServices;
  /** api.folder 와 같고 deploy 만 이 뷰의 세션 데몬 머신으로 */
  folder: PluginFolder;
  /** 이 뷰의 세션 데몬 머신 OS·아키텍처 */
  platform(): Promise<PluginPlatform>;
  slot: ViewSlot;
  /** 이 뷰가 든 탭·카드의 id — notify 의 card 대상, views.open 의 deck 자리 등에 쓴다. 사이드바는 null */
  tabId: string | null;
  /** 열 때 준 state (복원이면 저장돼 있던 것). 없으면 undefined */
  state: unknown;
  /** 탭의 state 교체 — 세션 전환·재실행 뒤 복원 때 같은 값이 mount 의 ctx.state 로 돌아온다. 보존 card 는 보관소에도 적혀 Sessions 뷰로
   *  다시 열 때도 이 값이다 (모든 브라우저가 같이 본다 — 브라우저마다 다른 값은 넣지 않는다, 바뀔 때마다 데몬 요청이라 자주 부르지 않는다). JSON 으로 저장되므로 JSON 값만 */
  setState(state: unknown): void;
  /** 탭·카드 제목 — 보존 card 는 보관소에도 (다시 열 때의 제목) */
  setTitle(title: string): void;
  /** 탭·카드 아이콘 — codicon 이름 (`table` → codicon-table). 기본 extensions */
  setIcon(codicon: string): void;
  /** 탭·카드 라벨 옆 상태 배지 (짧은 글자·숫자). null 이면 없앤다 */
  setBadge(badge: string | number | null): void;
  /** 이 뷰가 든 card 의 창과 무관한 id (ticket deck-card-model) — 보존 card 는 보관소가 발급한 id, 비보존은 탭 id. api.services 의
   *  owner 와 같은 값이라 그대로 넘기면 card 가 제거될 때 그 서비스가 끝난다. 보존 card 는 등록이 끝나기 전 mount 되면 탭 id 일 수 있다.
   *  사이드바는 null */
  card: string | null;
  /** card 의 state 공유 (storage 꼴) — 같은 card 를 연 모든 창·탭이 같은 값을 본다. 보존 card 는 상태 보관소에 두어 창이 닫혀도 남고,
   *  card 가 제거되면 지워진다. 비보존 card 는 그 창 안 메모리라 창이 닫히면 사라진다 — 복원해야 할 값은 setState 에 둔다. value null 은
   *  삭제, JSON 값만. 사이드바는 null */
  shared: SharedState | null;
}

/** PluginViewCtx.shared — card 단위 공유 state */
export interface SharedState {
  get(key: string): Promise<unknown>;
  all(): Promise<Record<string, unknown>>;
  set(key: string, value: unknown): Promise<void>;
  /** 다른 자리(이 창 포함)의 set 을 듣는다 — 반환은 해제 함수 */
  on(cb: (key: string, value: unknown) => void): () => void;
}

export interface PluginViewDef {
  /** 기본 탭 제목 — 없으면 뷰 id */
  title?: string;
  /** 기본 아이콘 (codicon 이름) */
  icon?: string;
  /** 이 뷰가 맡는 파일 glob (`**\/*.csv`, 워크스페이스 상대 경로에 대응) — 탐색기·퀵오픈으로 그 파일을 열면 편집기 대신 이 뷰가
   *  탭으로 열린다 (HTML 프리뷰와 같은 감각, state 는 {path}). 사용자 확정 2026-09-24: register 옵션이 대응 규칙이다 */
  files?: string[];
  /** 코어가 만든 빈 요소에 그린다. 탭 전환·닫기·플러그인 재로드 때 unmount 뒤 다시 mount 된다 — 남길 것은 setState 로 */
  mount(el: HTMLElement, ctx: PluginViewCtx): void | Promise<void>;
  unmount?(el: HTMLElement): void;
}

export interface OpenViewOpts {
  /** 기본 tab. card 는 덱 탭의 카드로 (ticket card-hierarchy 의 덱 모델 — 부모·자식이 아니라 덱 탭 + 카드) */
  as?: 'tab' | 'card';
  /** 같은 뷰의 인스턴스 구분 — 같은 key 의 탭·카드가 이미 있으면 활성화만(state 가 주어지면 갱신). 없으면 뷰당 하나 */
  key?: string;
  /** as:'card' — 붙일 덱: 덱 탭 id('deck:N') 또는 덱 이름. 없으면 이 카드로 새 덱 탭을 만든다 */
  deck?: string;
  /** as:'card' — 요청자 카드 id(동사 run 이 받은 VerbContext.tmux)가 앉은 탭·덱에 뒤에서(활성 카드·탭을 바꾸지 않고) 붙인다.
   *  혼자 있는 터미널 탭이면 덱으로 감싼다. 그 카드가 이 창의 탭에 없으면 deck 규칙대로 (ticket slcode-bare-new) */
  near?: string;
  /** 새로 열리는 탭·카드의 제목 — 없으면 뷰의 title, 그것도 없으면 뷰 id */
  title?: string;
  /** as:'card' — 보존 card (ticket deck-card-model, 기본 false). 상태 보관소에 등록되어 같은 deck 을 연 모든 자리에 보이고, deck 을 x 로
   *  닫아도 남는다 (Sessions 뷰에서 다시 연다). 화면은 보관하지 않는다 — card.hidden·card.shown 을 듣고 다시 그린다. 제거는 사용자의
   *  card x·deck Ctrl+x 뿐이다 */
  preserve?: boolean;
}

export interface PluginViews {
  /** 뷰 등록 — id 는 플러그인 안에서 유일. 같은 id 를 다시 등록하면 교체(개발 재로드) */
  register(id: string, def: PluginViewDef): void;
  /** 등록한 뷰를 탭(기본)·카드로 연다 */
  open(id: string, state?: unknown, opts?: OpenViewOpts): void;
  /** files glob 이 path 에 맞는 뷰(어느 플러그인이든, 등록 순)를 탭으로 연다 — state {path}, key path. 대기(waiting) 플러그인 중
   *  activate 에 `file:<glob>` 이 맞는 것은 깨운 뒤 다시 찾는다. 맞는 뷰가 없으면 false */
  openFor(path: string): Promise<boolean>;
}

export interface SidebarItem {
  /** codicon 이름 — 액티비티바 아이콘 */
  icon: string;
  /** 액티비티바 툴팁·사이드바 제목 */
  title: string;
  /** 이 플러그인의 뷰 id — 사이드바 뷰릿 자리에 그 뷰가 mount 된다 (slot 'sidebar', tabId null) */
  view: string;
}

/** plugin-views — 액티비티바 항목 + 사이드바 뷰릿. 뷰릿 id 는 `plugin:<pluginId>/<id>` */
export interface PluginSidebar {
  register(id: string, item: SidebarItem): void;
  /** 액티비티바 아이콘의 배지 (null 이면 지움) — 내장 Terminals 의 개수 배지와 같은 자리 */
  setBadge(id: string, badge: string | number | null): void;
}

/** 설정 항목 하나 — 설정 탭의 플러그인 절에 폼으로 그려진다. 값은 plugin-storage 의 `$settings` 키에 저장 (사용자 확정 2026-09-24) */
export type SettingItem = { key: string; label: string; description?: string } & (
  | { type: 'string'; default?: string }
  | { type: 'boolean'; default?: boolean }
  | { type: 'number'; default?: number }
  | { type: 'enum'; options: string[]; default?: string }
);

export interface SettingsSection {
  /** 절 제목 — 설정 탭에 "Plugin: <title>" 로 */
  title: string;
  description?: string;
  items: SettingItem[];
}

export interface PluginSettings {
  /** 설정 절 등록 — 플러그인당 하나 (다시 부르면 교체) */
  register(section: SettingsSection): void;
  /** 저장된 값, 없으면 항목의 default. 저장소 읽기라 비동기 */
  get<T = unknown>(key: string): Promise<T | undefined>;
  /** 설정 탭에서 값이 바뀔 때 */
  onChange(fn: (key: string, value: unknown) => void): void;
}

/** 동사 인자 하나 (ticket plugin-verbs, 사용자 확정 2026-09-24) — 네 종류. positional 은 순서대로 받고 variadic 이면 남은 전부(string[]),
 *  option 은 `--name <value>`, flag 는 값 없는 `--name`, rest 는 `--` 뒤 전부(string[] — `--` 가 없으면 남은 위치 인자). 스키마에 없는
 *  `--x` 는 사용법 에러다 */
export interface VerbArg {
  name: string;
  kind: 'positional' | 'option' | 'flag' | 'rest';
  /** 없으면 사용법 에러 (positional·option·rest). 사용법에 <name> 으로, 아니면 [<name>] 으로 표시 */
  required?: boolean;
  /** positional 전용 — 남은 위치 인자 전부 (string[]) */
  variadic?: boolean;
  /** option 전용 — 사용법의 값 자리 표시 (`--lines <N>` 의 N). 기본은 name */
  value?: string;
  /** 사용법 아래 한 줄 설명 */
  help?: string;
}

/** run 이 받는 해석 결과 — 이름→값. positional·option 은 string, variadic positional·rest 는 string[], flag 는 boolean, 없으면 undefined */
export type VerbArgs = Record<string, string | string[] | boolean | undefined>;

/** 요청자 정보 — cwd 는 셸의 작업 폴더(상대 경로 기준), tmux 는 요청자의 tmux 세션 id (`$N`, plain·Windows 는 null).
 *  api.verbs.run 으로 부르면 cwd 는 활성 워크스페이스 루트, tmux 는 null */
export interface VerbContext {
  cwd: string;
  tmux: string | null;
}

/** 동사 하나 — 이름은 점 구분(`app.start`), 심 argv `app start` 두 토큰도 같은 항목으로 해석된다. 반환값이 문자열이면 심 stdout,
 *  throw 는 에러. `--help` 는 레지스트리가 사용법을 만들어 답하므로 run 에 오지 않는다 */
export interface VerbDef {
  name: string;
  /** `superlite --help` 목록과 `<동사> --help` 에 붙는 한 줄 설명 */
  help?: string;
  args?: VerbArg[];
  run(args: VerbArgs, ctx: VerbContext): unknown | Promise<unknown>;
}

/** plugin-verbs — register 는 내장·다른 플러그인과 이름이 겹치면 throw (먼저 등록한 쪽이 이긴다, 사용자 확정 2026-09-24).
 *  등록은 플러그인이 deactivate 될 때 함께 사라진다. run 은 argv 토큰으로 어느 동사든(내장 포함) 부른다 */
export interface PluginVerbs {
  register(def: VerbDef): void;
  /** as 를 주면 그 요청자로 부른다 — 자기 동사의 run 이 받은 VerbContext 를 그대로 넘기면 card.new 처럼 요청자 tmux 가 필요한 동사도
   *  이어 부를 수 있다 (ticket orchestration-plugin). 없으면 cwd 는 워크스페이스 루트, tmux 는 null */
  run(name: string, argv?: string[], as?: VerbContext): Promise<unknown>;
}

/** procRun 결과 (와이어 v31) — code 는 종료 코드(시그널 종료면 null), stdout·stderr 는 각각 1MiB 에서 잘리고 잘렸으면 truncated */
export interface ProcResult {
  code: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

/** 한 번 실행하고 끝나는 셸 명령 (ticket orchestration-plugin, decision/plugin-architecture "후속 후보" 의 api.proc, 와이어 v31).
 *  활성 세션의 데몬 머신(원격이면 원격)에서 로그인 셸(`$SHELL -lc`, Windows `cmd /C`)로 돌리고 출력을 통째로 돌려준다 —
 *  TMUX 는 빼고 넘긴다. 상주 프로세스가 필요하면 services(백그라운드 서비스) 또는 apps(앱 백엔드). 종료 코드가 0 이 아니어도 거부하지 않는다 — code 를 본다.
 *  타임아웃·stdin·스트리밍은 없다 */
export interface PluginProc {
  run(command: string, opts?: { cwd?: string }): Promise<ProcResult>;
}

// ---- 플러그인 폴더 (ticket plugin-fetch-deploy, 사용자 확정 2026-10-04 slcode 배포 구조). 플러그인 파일은 자기 폴더에 둔다는
//      규약과 그 경로까지만 — 경계 강제는 없다 (신뢰 기반). 폴더는 이 플러그인이 설치된 머신에 있다 (ticket plugin-placement-local-remote
//      — ui 플러그인과 이 PC 의 workspace 플러그인은 이 PC, 원격 머신에 설치한 workspace 플러그인은 그 원격)

/** fetch 진행 — download 는 받은 바이트(total 은 Content-Length, 모르면 null), extract 는 푼 zip 항목 수, upload 는 원격 설치본의
 *  받기를 이 PC 가 대신 받아 원격에 넘길 때 보낸 바이트 */
export type FetchProgress =
  | { phase: 'download'; done: number; total: number | null }
  | { phase: 'extract'; done: number; total: number }
  | { phase: 'upload'; done: number; total: number };

export interface PluginFolder {
  /** 이 플러그인 폴더의 절대 경로 — 설치된 머신의 경로 (설치 폴더 또는 개발 폴더, 원격 설치본이면 원격 경로) */
  readonly path: string;
  /** 폴더 안 파일 하나 (텍스트, path 기준 상대 경로). 없으면 null */
  read(rel: string): Promise<string | null>;
  /** url(http·https, 리다이렉트를 따라간다)의 zip 을 받아 path/sub 에 푼다. 원격 설치본이면 원격이 직접 받고, 원격에 curl·unzip 이
   *  없거나 인터넷에 닿지 않으면 이 PC 가 받아 넘긴다. 기존 sub 는 다 푼 뒤에 통째로 교체된다 (실패하면 그대로).
   *  유닉스 모드(실행 비트)는 유지되고, sub 밖을 가리키는 항목·심링크 항목이 있으면 거부한다. 같은 창에서 같은 sub 를 받는 중이면
   *  그것에 합친다. 다른 창이 받는 중이면 거부. 완료 값은 풀린 폴더 최상위 manifest.json (없거나 JSON 이 아니면 null) */
  fetch(url: string, sub: string, opts?: { onProgress?(p: FetchProgress): void }): Promise<{ manifest: unknown }>;
  /** 세션의 데몬 머신에서 쓸 path/sub 의 절대 경로 — 폴더가 이미 그 머신에 있어 path/sub 그대로다 (ticket plugin-placement-local-remote
   *  부터 올리지 않는다). ui 플러그인은 부를 수 없다 (throw — 세션 머신에 파일이 필요하면 type "workspace") */
  deploy(sub: string): Promise<string>;
}

/** 데몬 머신의 OS·아키텍처 — Rust std::env::consts 표기 (os: linux·macos·windows, arch: x86_64·aarch64) */
export interface PluginPlatform {
  os: string;
  arch: string;
}

/** 파일시스템 변경 하나 — 경로는 워크스페이스 루트 기준 상대 */
export interface FileChange {
  path: string;
  kind: 'create' | 'change' | 'delete';
}

/** 에이전트 상태 (데몬이 훅 사건을 정규화한 것) — agent 는 종류(claude·codex…), at 은 데몬 시각(unix ms) */
export interface AgentStatusInfo {
  agent: string;
  state: 'unknown' | 'running' | 'needsInput' | 'idle' | 'exited';
  detail: { hook?: string; tool?: string; type?: string; message?: string };
  at: number;
}

/** 플러그인이 구독할 수 있는 사건 (ticket plugin-event-bus, 사용자 확정 2026-09-24). 활성 세션의 사건만 온다 — fs·editor 가 활성
 *  세션에 묶여 있어 배경 세션의 사건은 주지 않는다 (세션 전환은 editor.opened/closed 의 차이로 보인다). 원본 고빈도 스트림(키 입력·
 *  터미널 출력 바이트)은 없다 — 문서 변경은 디바운스 배치, 터미널은 구조화 사건만. app.* 은 plugin-apps 가 낸다 */
export type PluginEvent =
  /** 데몬 워처 배치 — glob 구독은 changes 가 맞는 것만 남은 사본을 받는다. overflow 는 워처가 넘쳐 전체 재동기화가 필요한 배치(changes 비어 있음) */
  | { kind: 'file.changed'; changes: FileChange[]; overflow: boolean }
  | { kind: 'editor.opened'; path: string }
  | { kind: 'editor.closed'; path: string }
  /** 활성 파일 탭이 바뀜 — 파일 탭이 아니면 null */
  | { kind: 'editor.active'; path: string | null }
  /** 에이전트 상태 전이 (tmux 세션 단위) — prev 는 첫 보고면 null */
  | { kind: 'terminal.agent'; tmuxId: string; status: AgentStatusInfo; prev: AgentStatusInfo | null }
  /** BEL 수신 — term 은 데몬 쪽 터미널 id, tmuxId 는 tmux 세션이면 그 id */
  | { kind: 'terminal.bell'; term: number; tmuxId?: string }
  /** 셸 종료 — code 는 종료 코드, spawn 실패면 null */
  | { kind: 'terminal.exit'; term: number; tmuxId?: string; code: number | null }
  | { kind: 'plugin.activated'; id: string }
  | { kind: 'app.started'; id: string }
  | { kind: 'app.stopped'; id: string }
  /** card 제거 (ticket deck-card-model) — card 는 창과 무관한 id(서비스 owner), deck 은 보관소 deck 열쇠(보존 card 가 없는 deck 은 덱 탭
   *  id). reason: close(card x)·deck-close(deck Ctrl+x)·cleanup(deck 을 x 로 닫아 그 자리의 비보존 card 가 사라짐)·exited(card 가 감싼
   *  프로세스 — 터미널의 tmux 세션 등 — 가 스스로 끝남) */
  | { kind: 'card.removed'; card: string; deck: string; cardKind: string; pluginId?: string; reason: 'close' | 'deck-close' | 'cleanup' | 'exited' }
  /** 보존 card 의 deck 이 어느 창·탭에도 열려 있지 않게 됨 / 다시 열림 — superlite 는 화면을 보관하지 않는다 */
  | { kind: 'card.hidden'; card: string; deck: string; cardKind: string; pluginId?: string }
  | { kind: 'card.shown'; card: string; deck: string; cardKind: string; pluginId?: string };

export type PluginEventKind = PluginEvent['kind'];
export type PluginEventOf<K extends PluginEventKind> = Extract<PluginEvent, { kind: K }>;

/** 구독 필터 — 코어가 kind 버킷 → glob(path 또는 changes[].path) 순으로 거른 뒤 pred 로 플러그인이 더 거른다.
 *  debounce(ms) 가 있으면 첫 사건에서 ms 뒤 한 번, 창에 모인 사건 배열로 온다 (연장 없음). 생략하면 file.changed 만 100ms 배치 */
export interface PluginEventFilter<K extends PluginEventKind = PluginEventKind> {
  kind: K;
  glob?: string;
  pred?: (ev: PluginEventOf<K>) => boolean;
  debounce?: number;
}

export interface PluginEvents {
  /** 구독 — 반환값은 해제 함수. 플러그인이 deactivate 되면 남은 구독은 코어가 해제한다 */
  on<K extends PluginEventKind>(filter: PluginEventFilter<K> & { debounce: number }, handler: (evs: PluginEventOf<K>[]) => void): () => void;
  on(filter: PluginEventFilter<'file.changed'> & { debounce?: undefined }, handler: (evs: PluginEventOf<'file.changed'>[]) => void): () => void;
  on<K extends Exclude<PluginEventKind, 'file.changed'>>(filter: PluginEventFilter<K> & { debounce?: undefined }, handler: (ev: PluginEventOf<K>) => void): () => void;
}

/** activate 가 받는 api. 플러그인은 설치된 머신마다 따로 로드되고 api 도 그 인스턴스의 것이다 (ticket plugin-placement-local-remote).
 *  workspace 플러그인의 세션 멤버(fs·proc·services·folder.deploy·platform)와 views.open 은 활성 세션이 그 플러그인의 머신이면 활성
 *  세션, 아니면 이 창에 있는 그 머신의 세션으로 간다 (views.open 의 near 가 있으면 그 터미널의 세션). ui 플러그인은 활성 세션이다 */
export interface PluginApi {
  /** 다른 플러그인의 activate 반환값 — depends 에 적은 플러그인만 보장된다 (같은 머신의 것, 없으면 이 PC 의 ui 플러그인). 없으면 undefined */
  plugins: { get<T = unknown>(id: string): T | undefined };
  storage: PluginStorage;
  /** 토스트 알림. opts.card 가 있으면 토스트 대신 그 탭·카드(id — ctx.tabId 또는 터미널 카드 'terminal:N')의 알림 센터에 항목으로
   *  (ticket card-notification-center). 없는 id 면 토스트. 그 탭·카드가 다른 세션(배경)에 있으면 알림 센터에 넣고 토스트도 띄운다 —
   *  토스트의 action 은 그 세션으로 옮긴 뒤 불린다 (ticket plugin-api-card-session) */
  notify(severity: Severity, message: string, action?: NotifyAction, opts?: { card?: string }): void;
  fs: PluginFs;
  editor: PluginEditor;
  /** 코어 사건 구독 (ticket plugin-event-bus) — 활성 세션의 사건만 */
  events: PluginEvents;
  views: PluginViews;
  sidebar: PluginSidebar;
  settings: PluginSettings;
  /** 동사 레지스트리 — `superlite <이름>` 으로 부르는 동사 등록·실행 (ticket plugin-verbs) */
  verbs: PluginVerbs;
  apps: PluginApps;
  /** 백그라운드 서비스 (ticket background-service, 와이어 v33) */
  services: PluginServices;
  /** 한 번 실행하고 끝나는 셸 명령 (와이어 v31, ticket orchestration-plugin) */
  proc: PluginProc;
  commands: PluginCommands;
  /** 플러그인 폴더 — 경로·읽기·URL 받기·데몬 머신으로 deploy (ticket plugin-fetch-deploy) */
  folder: PluginFolder;
  /** 세션의 데몬 머신(원격이면 원격) OS·아키텍처 (ticket plugin-fetch-deploy) */
  platform(): Promise<PluginPlatform>;
}

/** main.js 의 계약 — activate 는 필수, 반환값은 plugins.get 으로 다른 플러그인에 노출된다.
 *  deactivate 는 선택 — 개발 폴더 재로드·끄기 때 불린다 */
export interface PluginModule {
  activate(api: PluginApi): unknown | Promise<unknown>;
  deactivate?(): void | Promise<void>;
}
