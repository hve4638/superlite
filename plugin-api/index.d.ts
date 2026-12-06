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
  /** 먼저 activate 되어야 하는 플러그인 — "id" 또는 최소 버전을 붙인 "id>=major.minor.patch". plugins.get(id) 로 그 반환값을 받는다. 최소
   *  버전보다 낮은 판이 플러그인 목록에서 설치되어 있으면 목록에서 올리고, 올리지 못하면 이 플러그인을 error 로 둔다 */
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
  /** 새 방식 (ticket plugin-main-renderer, 2단계). 2 면 workspace 플러그인의 `main` 을 창이 아니라 세션 머신의 node 에서 켠다 — 그 머신에
   *  붙은 창이 몇 개든 한 번 (데몬이 node 프로세스 하나에 그 머신의 main 을 모두 띄운다, VS Code Extension Host 방식). main 은 MainModule
   *  계약이고 MainApi 를 받는다. 동사(`verbs`)와 설정(`settings`)은 매니페스트에 선언한다. 없으면 기존 방식 — main 이 창에서 돈다.
   *  `version` 은 플러그인 버전이라 이 구분에 쓰지 않는다. type 을 생략하면 workspace 다. `activate` 가 있으면 main 은 시작 때 켜지지 않고
   *  선언한 동사가 처음 불릴 때 켜진다 */
  apiVersion?: 2;
  /** main 의 셸 동사 (apiVersion 2) — `superlite <이름>` 은 창을 거치지 않고 데몬이 그 머신의 main 으로 보낸다. 처리 함수는 main 이
   *  `api.verbs.handle(name, run)` 으로 붙인다. 내장 동사의 이름(open·card·agent 등)과 겹치면 로드 오류다 */
  verbs?: VerbDecl[];
  /** 동사가 읽을 셸 환경변수 이름 (apiVersion 2, 와이어 v49, ticket plugin-verb-env). 이 플러그인의 main 동사가 불리면 ctx.env 에 이 이름들의 값만
   *  온다 — 선언하지 않은 이름은 오지 않고, 셸에 없는 이름은 키가 없다. 정확한 이름만 받는다(와일드카드 없음, 잘못된 이름은 로드 오류).
   *  Install 을 누르면 superlite 가 이 목록을 보이고 확인을 받는다 — SLCODE_*·SUPERLITE_*·CLAUDE_CODE_SESSION_ID·CODEX_THREAD_ID 만
   *  있으면 묻지 않고, TOKEN·SECRET·PASS·KEY 처럼 비밀값으로 보이는 이름은 강하게 경고한다.
   *  예: ["SLCODE_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"] (어느 에이전트 세션이 불렀는가) */
  env?: string[];
  /** superlite 터미널 카드·서비스 카드의 PATH 에 넣을 명령 (apiVersion 2, ticket plugin-command-path) — 명령 이름 → 플러그인 폴더 기준
   *  상대 경로. superlite 가 세션 머신의 플러그인 명령 폴더(`~/.config/superlite/plugin-bin/`)에 그 파일을 가리키는 링크를 만든다.
   *  파일이 아직 없어도 된다 — main 이 바이너리를 나중에 받으면(folder.fetch) 받은 순간부터 실행된다. 이 폴더는 superlite 터미널에만
   *  들어가고 바깥 셸의 PATH 는 그대로다. 설치·Update·끄기·제거가 이미 열린 터미널에도 다음 실행부터 반영된다. 다른 플러그인이 이미
   *  쓰는 이름은 설치할 수 없다. superlite·sl 은 쓸 수 없다. 지금은 Linux·macOS 만 (Windows 는 후속).
   *  예: { "slcode": "bin/linux-x64/bin/slcode" } */
  bin?: Record<string, string>;
  /** 설정 절 (apiVersion 2) — 창이 이것으로 설정 탭의 폼을 그린다. 값은 세션 머신에 저장되어 그 머신에 붙은 PC 들이 같은 값을 본다.
   *  main 은 settings.get·onChange 로 읽는다 */
  settings?: SettingsSection;
  /** 창 쪽 코드 (apiVersion 2, ticket plugin-main-renderer 3단계) — 창마다 보이지 않는 sandbox iframe 하나에서 RendererModule 의
   *  activate(RendererApi) 를 부른다. 명령·사건·사이드바·인터페이스 공개(main 이 부른다)를 맡는다. 번들된 ESM 한 파일 (상대 import 없음) */
  renderer?: string;
  /** 화면 (apiVersion 2) — 뷰마다 진입 파일. 탭·카드·사이드바 자리마다 sandbox iframe 이 하나 생겨 그 파일의 ViewModule.mount 를
   *  부른다. renderer 와는 메모리를 공유하지 않는다 (ViewCtx.post·onMessage ↔ RendererApi.views.post·onMessage) */
  views?: ViewDecl[];
}

/** 매니페스트의 뷰 선언 (apiVersion 2) — id 는 views.open·sidebar.register 의 뷰 id, entry 는 플러그인 폴더 기준 ESM 한 파일.
 *  title·icon·files 는 PluginViewDef 와 같다 (icon 은 codicon 이름 또는 플러그인 폴더의 .svg 경로 — PluginViewCtx.setIcon) */
export interface ViewDecl {
  id: string;
  entry: string;
  title?: string;
  icon?: string;
  files?: string[];
}

/** 매니페스트의 동사 선언 (apiVersion 2) — 사용법·인자 해석은 내장 동사와 같은 규칙 (VerbArg) */
export interface VerbDecl {
  name: string;
  /** `superlite --help` 와 `<동사> --help` 의 한 줄 설명 */
  help?: string;
  /** 광고·보통·숨김 (기본 normal). advertise 는 --help 와 에이전트용 목록(agents.md)에, normal 은 --help 에만, hidden 은 어느 목록에도
   *  없다 — `superlite <동사> --help` 로 직접 물으면 사용법은 보인다 */
  visibility?: 'advertise' | 'normal' | 'hidden';
  /** 에이전트용 설명 (advertise) — MCP 도구·SKILL.md 의 description 과 같은 역할 */
  description?: string;
  args?: VerbArg[];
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
 *  소켓 닫힘·백엔드 연결 끊김 때 한 번 (error 는 사유, detach 면 null. code 는 백엔드 연결 끊김이면 BACKEND_DISCONNECTED, 그 밖에는 없다).
 *  이미 닫힌 연결에 걸면 곧바로 한 번 불린다 */
export interface ServiceConnection {
  readonly channel: ServiceChannel;
  write(data: Uint8Array | string): Promise<void>;
  send(message: unknown): Promise<void>;
  onData(cb: (data: Uint8Array) => void): () => void;
  onMessage(cb: (message: unknown) => void): () => void;
  onClose(cb: (error: string | null, code?: ErrorCode) => void): () => void;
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

/** 오류 식별자 — api 호출이 거부(reject)한 Error 의 code 와 ServiceConnection.onClose 의 둘째 인자. 문구(message·error)는 사람이 읽을
 *  것이라 바뀔 수 있으니 이것으로 가른다. BACKEND_DISCONNECTED: 이 창과 백엔드의 연결이 끊겨, 이미 나간 호출이 실패했거나 서비스 연결이
 *  닫혔다 (서비스는 살아 있다). 기동 실패가 아니므로 다시 부르면 된다 — 끊긴 동안 부른 호출은 실패하지 않고 기다렸다가 다시 붙으면 나간다 */
export type ErrorCode = 'BACKEND_DISCONNECTED';

export type Severity = 'info' | 'warning' | 'error';

/** 알림의 점 색 — `sl notify --color` 와 같은 일곱. 뜻 없는 이름이라 무엇에 어느 색을 쓸지는 보내는 쪽이 정한다 */
export type NotifyColor = 'red' | 'orange' | 'yellow' | 'green' | 'blue' | 'purple' | 'gray';
/** 높은 것부터. idle 은 low 보다 낮다. 그 자체로는 동작이 없다 — 받는 쪽이 상자 거르기와 동그라미에 쓴다 */
export type NotifyPriority = 'high' | 'default' | 'low' | 'idle';

/** 알림 옵션 (ticket notify-options) — `sl notify` 의 이름 옵션(--idle·--running)·--color·-o 와 같은 체계. preset 은 아래 키의 기본값 묶음이고
 *  다른 키가 언제나 이긴다: idle = gray·priority idle·silent·keep, running = blue·priority low·silent·keep·yield·breathe. 모르는 키·값이면 throw.
 *
 *  알림은 활성·비활성 둘이다. 그 카드를 보거나(keep 이 아니면), duration 이 지나거나, yield 로 밀리거나, clear 하면 비활성이 되어 종 뷰에
 *  흐리게 남는다. 카드·탭·세션 탭의 동그라미는 그 카드의 활성 알림 가운데 최고 우선순위 알림의 색이다 (같은 우선순위가 여럿이면 색을 나눠
 *  그리고 effect 는 끈다). 토스트는 띄우지 않는다 */
export interface NotifyOptions {
  preset?: 'idle' | 'running';
  /** 빼면 색 없음(회색으로 그린다). null 은 preset 의 색을 지운다 */
  color?: NotifyColor | null;
  /** 상자에 올리지 않고 종 뷰에만 */
  silent?: boolean;
  /** 기본 default */
  priority?: NotifyPriority;
  /** 그 카드를 봐도 비활성이 되지 않는다 */
  keep?: boolean;
  /** 이 초가 지나면 비활성. 기본 null(무제한) */
  duration?: number | null;
  /** 같은 카드에서 우선순위가 같거나 높은 알림이 오면 비활성 — 진행 중 표시에 쓴다 */
  yield?: boolean;
  /** 동그라미의 시각 효과 — 기본 none */
  effect?: 'none' | 'breathe';
  /** 보낸 카드(카드가 아닌 곳이면 그 플러그인) 안에서만 고유 — 같은 id 로 다시 보내면 덮어쓰고, 비활성이었으면 다시 활성이 된다 */
  id?: string;
}

/** notify(message, opts) 와 clear(id?) — clear 는 보낸 카드(카드가 아닌 곳이면 그 플러그인)의 알림을, id 를 주면 그 알림만 비활성으로 */
export interface PluginNotify {
  (message: string, opts?: NotifyOptions): void;
  clear(id?: string): void;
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

/** 탐색기 폴더 우클릭의 Open 하위 메뉴 항목 하나 (ticket explorer-open-submenu) */
export interface FolderOpenItem {
  /** 플러그인 안에서 유일한 id — 같은 id 로 다시 등록하면 교체 */
  id: string;
  /** 메뉴 줄 글 (예: "slcode") */
  title: string;
  /** codicon 이름 (예: "agent") */
  icon?: string;
  /** 누를 때 — path 는 그 폴더의 절대 경로(그 세션 머신의 경로, 원격 세션이면 원격 경로). 세션은 누른 순간의 활성 세션이다.
   *  card 는 플러그인이 폴더를 state 에 담아 views.open 으로 연다 */
  run(path: string): void | Promise<void>;
}

/** 탐색기 사이드바·폴더 탭에서 폴더를 우클릭하면 나오는 Open 하위 메뉴에 항목을 더한다 (ticket explorer-open-submenu, 사용자 결정
 *  2026-12-06). 항목은 superlite 의 Terminal·Explorer 아래에 등록 순으로 붙는다. 팔레트 명령과 같이 활성 세션 머신에서 켜지는 인스턴스의
 *  항목만 보인다 — 그 원격에 설치되지 않은 workspace 플러그인의 항목은 그 원격 세션에서 숨는다. 등록은 플러그인이 deactivate 될 때 함께
 *  사라진다 */
export interface PluginFolderOpen {
  register(item: FolderOpenItem): void;
}

// ---- 화면 (ticket plugin-views, 결정 C). 탭 kind 는 `plugin` 하나 — 탭·카드는 {pluginId, viewId, state} 를 기억하고, 그리는 것은
//      플러그인이다. 코어가 준 el 은 Shadow DOM 안의 요소라 플러그인 CSS 가 앱 스타일과 갈린다 (CSS 변수 --vscode-* 는 상속된다).
//      같은 뷰가 탭·카드·사이드바 뷰릿과 카드에 붙는 떠 있는 창(floats) 네 자리에 다 들어간다

export type ViewSlot = 'tab' | 'card' | 'sidebar' | 'float';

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
  /** 이 뷰가 든 탭·카드의 id — views.open 의 opener, 내장 동사 card.close 의 대상
   *  (`api.verbs.run('card.close', [ctx.tabId])` — [D] 표시와 삭제/거부 확인) 등에 쓴다. 사이드바는 null */
  tabId: string | null;
  /** 열 때 준 state (복원이면 저장돼 있던 것). 없으면 undefined */
  state: unknown;
  /** 탭의 state 교체 — 세션 전환·재실행 뒤 복원 때 같은 값이 mount 의 ctx.state 로 돌아온다. 보존 card 는 보관소에도 적혀 Sessions 뷰로
   *  다시 열 때도 이 값이다 (모든 브라우저가 같이 본다 — 브라우저마다 다른 값은 넣지 않는다, 바뀔 때마다 데몬 요청이라 자주 부르지 않는다). JSON 으로 저장되므로 JSON 값만 */
  setState(state: unknown): void;
  /** 탭·카드 제목 — 보존 card 는 보관소에도 (다시 열 때의 제목) */
  setTitle(title: string): void;
  /** 탭·카드 아이콘 — codicon 이름(`table` → codicon-table) 또는 `.svg` 로 끝나는 플러그인 폴더 기준 경로(`icons/mark.svg`, ticket
   *  plugin-svg-icon). SVG 는 이미지로 그려 안의 스크립트·외부 참조는 돌지 않는다. SVG 에 currentColor 가 있으면 글자색(테마·활성 탭)
   *  한 색으로, 없으면 SVG 자체 색으로 그린다. 파일을 읽지 못하면 package. 보존 card 는 보관소에도 (새로고침·다른 창에서도 이 아이콘) */
  setIcon(icon: string): void;
  /** 탭·카드 라벨 옆 상태 배지 (짧은 글자·숫자). null 이면 없앤다 */
  setBadge(badge: string | number | null): void;
  /** 탭·카드 — 이 화면이 위쪽에서 비울 높이 (px, 화면이 그리는 머리줄 등). superlite 가 이 자리의 카드 알림과 떠 있는 창(floats)을 이
   *  선 아래에 그린다 (ticket card-corner-placement). 기본 0(본문 맨 위). 화면이 있는 동안만 유지되므로 mount 때와 높이가 바뀔 때 알린다.
   *  사이드바·떠 있는 창 자리에서는 무동작 */
  setTopInset(px: number): void;
  /** 이 card 의 알림 — 그 card 안에서 친 `sl notify` 와 같다 (ticket notify-options, NotifyOptions). 줄 제목은 이 card 의 이름, 가기는 이 card 로
   *  (배경 세션이어도 그 세션의 이 card). 사용자가 이 card 를 보고 있으면(창 포커스 + 보이는 card) 상자에 올리지 않고 keep 이 아니면 곧바로
   *  비활성이다. 이 card 를 보거나 화면 안을 누르면 keep 이 아닌 알림이 비활성이 된다. 사이드바·떠 있는 창 자리에서는 api.notify 와 같다 */
  notify: PluginNotify;
  /** 이 뷰가 든 card 의 창과 무관한 id (ticket deck-card-model) — 보존 card 는 보관소가 발급한 id, 비보존은 탭 id. api.services 의
   *  owner 와 같은 값이라 그대로 넘기면 card 가 제거될 때 그 서비스가 끝난다. 보존 card 는 등록이 끝나기 전 mount 되면 탭 id 일 수 있다.
   *  사이드바는 null */
  card: string | null;
  /** card 의 state 공유 (storage 꼴) — 같은 card 를 연 모든 창·탭이 같은 값을 본다. 보존 card 는 상태 보관소에 두어 창이 닫혀도 남고,
   *  card 가 제거되면 지워진다. 비보존 card 는 그 창 안 메모리라 창이 닫히면 사라진다 — 복원해야 할 값은 setState 에 둔다. value null 은
   *  삭제, JSON 값만. 사이드바는 null */
  shared: SharedState | null;
  /** 이 card 가 숨긴 채 준비하는 교체 card 로 열렸는가 (OpenViewOpts.staged) — 열릴 때의 값이라 확정한 뒤에도 바뀌지 않는다 */
  staged: boolean;
  /** 숨긴 교체 card 의 확정 — 대상 card 자리에 나타나고 대상 card 는 'replaced' 로 끝난다. 숨긴 card 가 아니거나 대상이 사라졌으면 throw */
  commitReplace(): void;
  /** 숨긴 교체 card 의 취소 — 이 card 만 'cancelled' 로 끝나고 대상 card 는 그대로다. 숨긴 card 가 아니면 무동작 */
  cancelReplace(): void;
  /** 이 card 를 대상으로 준비 중인 숨긴 교체 card 를 끝낸다 ('cancelled') — 정해 둔 시간 안에 확정되지 않을 때 대상 card 가 부른다. 없으면 무동작 */
  cancelStaged(): void;
  /** slot 'float' — 이 떠 있는 창을 닫는다 (floats.close 와 같다). 다른 자리에서는 무동작 */
  close(): void;
  /** slot 'float' — 창 바깥을 눌렀다(카드·다른 떠 있는 창·다른 iframe 포함) 또는 superlite 창이 포커스를 잃었다. 펼친 목록을 접는 데 쓴다.
   *  떠 있는 창은 키보드 포커스를 받지 않아 문서의 blur 로는 알 수 없다. 반환은 해제 함수. 다른 자리에서는 불리지 않는다 */
  onOutside(cb: () => void): () => void;
}

/** 카드에 붙는 떠 있는 창 (ticket plugin-card-hover-popup, 사용자 확정 2026-11-09) — 터미널 card·플러그인 card 본문의 오른쪽 위에 이
 *  플러그인의 뷰를 띄운다. 편집기 배치에 자리를 만들지 않고 그 card 에 딸린다: card 가 보이는 자리마다(덱을 나누면 자리마다, 다른 창도) 보이고,
 *  card 를 다른 덱·그룹·창으로 옮기면 따라가며(그때 화면은 다시 mount), card 가 제거되면 끝난다. 열린 창은 card 상태 보관소에 적혀
 *  새로고침·재실행 뒤 superlite 가 다시 붙인다 — 플러그인이 다시 열 필요가 없다 (보존하지 않는 플러그인 card 는 창 메모리뿐이라 새로고침에
 *  사라진다). 한 card 에 여러 창이 붙으면 연 순서대로 세로로 쌓는다. 그 card 의 카드 알림과 같은 칸에 있고, 플러그인 화면이면 화면이 알린
 *  위쪽 높이(PluginViewCtx.setTopInset) 아래에서 시작한다.
 *
 *  사용자가 칸을 눌러 4px 넘게 끌면 칸(알림과 창들)이 옮겨 가고, 그 자리는 card 마다 기억된다 — 끌기로 끝난 누름에는 click 이 가지 않으므로
 *  펼치기 등은 click 으로 한다 (pointerdown·mousedown 에 걸면 끌 때도 불린다). 사용자가 창을 줄이면 superlite 가 화면을 숨기고 뷰 아이콘
 *  (ViewDecl.icon) 네모를 그린다 — 화면은 mount 된 채 남고, 다시 펼칠 때 다시 mount 되지 않는다 (ticket card-corner-placement).
 *
 *  크기는 내용이 정한다: 뷰 루트 el 은 내용 너비(max-content)·내용 높이이고 superlite 가 창을 그 크기에 맞춘다. card 보다 크면 잘라서 창 안에서
 *  스크롤한다. 창 경계 밖(그림자 포함)은 그려지지 않는다. 창 바깥의 클릭·휠은 아래 card 로 간다. 누름이 키보드 포커스를 옮기지 않는다 —
 *  알약을 눌러도 터미널에 계속 입력된다. 그래서 창 안의 입력칸에 클릭으로 들어갈 수 없고 글 선택도 되지 않는다. 바깥 누름은 ctx.onOutside.
 *
 *  state 는 "무엇을 보일지"(거의 바뀌지 않는 값)만 둔다 — 바꿀 때마다 보관소에 쓰고 그 창을 다시 mount 한다. 자주 바뀌는 내용은 화면이
 *  ctx.main.call 로 읽고, 바뀌었다는 알림은 main → api.window.all → renderer 의 views.post(대상 없이 — 떠 있는 창도 받는다) → 화면의
 *  onMessage 로 받는다. 떠 있는 창의 ctx.card 는 붙은 card 의 id, ctx.tabId 는 null 이다 */
export interface PluginFloats {
  /** card 에 이 플러그인의 뷰(id)를 띄운다. card 는 터미널 card 의 tmux id(VerbContext.tmux — slcode 처럼 서비스 card 안의 셸이면 그
   *  card), card id(PluginViewCtx.card), 탭·카드 id(PluginViewCtx.tabId) 가운데 하나 — 이 창의 세션에 열려 있어야 한다(없으면 throw).
   *  같은 (card, id, key) 의 창이 있으면 state 만 바꾼다(같은 값이면 무동작). key 는 한 card 에 같은 뷰를 둘 이상 붙일 때만 */
  open(card: string, id: string, state?: unknown, opts?: { key?: string }): Promise<void>;
  /** 그 창을 닫는다. 없으면 무동작 */
  close(card: string, id: string, opts?: { key?: string }): Promise<void>;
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
  /** 기본 아이콘 — codicon 이름 또는 플러그인 폴더의 .svg 경로 (PluginViewCtx.setIcon) */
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
  /** 같은 뷰의 인스턴스 구분 — 같은 key 의 탭·카드가 이미 있으면 활성화만(state 가 주어지면 갱신). 숨긴 deck 의 보존 카드면 그 deck 을
   *  다시 연다 (ticket plugin-card-reopen-hidden-deck). 없으면 뷰당 하나 */
  key?: string;
  /** as:'card' — 붙일 덱: 덱 탭 id('deck:N') 또는 덱 이름. 없으면 이 카드로 새 덱 탭을 만든다 */
  deck?: string;
  /** as:'card' — 이 카드를 여는 요청자: 터미널은 tmux id(동사 run 이 받은 VerbContext.tmux), 플러그인 카드는 자기 PluginViewCtx.tabId.
   *  요청자 바로 다음 자리에(end 면 그 덱 맨 끝에) 조용히 — 보던 카드·탭을 바꾸지 않고 — 붙인다. 혼자 있는 탭이면 덱으로 감싼다. 요청자가
   *  이 창에 없으면 deck 규칙대로. 요청자가 배경 세션에 있으면 그 세션에 연다 (ticket plugin-card-open-after-close) */
  opener?: string;
  /** opener 와 함께 — 요청자 바로 다음이 아니라 그 덱 맨 끝에 */
  end?: boolean;
  /** as:'card' + preserve + opener — 새 card 를 요청자 card 의 아래에 묶는다 (ticket card-group-anonymous-nested, 와이어 v62). 아래 card 가
   *  있는 card 는 card 목록에서 자기를 맨 위로 한 묶음으로 그려진다: 따로 만들거나 해제하는 것이 없고, 아래 card 가 다 빠지면 묶음도
   *  보이지 않는다. 아래 card 는 늘 요청자와 같은 그룹이고, 요청자가 닫히면 한 단계 위로 풀린다. 요청자가 보관소에 남는 card(터미널
   *  card·보존 플러그인 card)가 아니거나 이 창에 열려 있지 않으면 throw. group 과 함께 쓸 수 없다 */
  child?: boolean;
  /** as:'card' + preserve — 새 card 의 그룹. `/` 로 이은 경로(`BACKEND/REVIEW`)이고, `.`·`..` 로 시작하면 요청자(opener) card 의 그룹
   *  기준이다 (`.` 요청자의 그룹, `..` 그 위 그룹, `./X` 요청자 그룹 안의 X). 없으면 그룹 없이 선다. 이름 단계는 `/` 를 담지 못한다 */
  group?: string;
  /** opener 와 함께 — 사용자가 그 순간 요청자 카드를 보고 있으면 새 카드를 보인다. 다른 카드를 보고 있으면 조용히 연다 */
  focus?: boolean;
  /** 사용자가 누른 동작으로 부를 때만 — 뷰가 다른 세션에 열려 있거나 그 세션에 열리면 그 세션으로 옮겨 보인다. 빼면 세션을 옮기지 않는다: 배경에서
   *  부르는 open 이 사용자가 보던 화면을 빼앗지 않게 (ticket plugin-view-open-other-session, 사용자 확정 2026-11-05). replace 는 무시한다 */
  reveal?: boolean;
  /** @deprecated opener 를 쓴다. `{opener: near, end: true}` 와 같다 (ticket slcode-bare-new — 옛 slcode 가 써서 남긴다) */
  near?: string;
  /** 새로 열리는 탭·카드의 제목 — 없으면 뷰의 title, 그것도 없으면 뷰 id */
  title?: string;
  /** as:'card' — 보존 card (ticket deck-card-model, 기본 false). 상태 보관소에 등록되어 같은 deck 을 연 모든 자리에 보이고, deck 을 x 로
   *  닫아도 남는다 (Sessions 뷰에서 다시 연다). 화면은 보관하지 않는다 — card.hidden·card.shown 을 듣고 다시 그린다. 제거는 사용자의
   *  card x·deck Ctrl+x 뿐이다 */
  preserve?: boolean;
  /** as:'card' — 교체 (ticket plugin-card-replace): 이 card 를 대상 card 의 자리(같은 덱·같은 순서)에 넣고 대상 card 를 끝낸다. 대상은 opener 와
   *  같은 꼴 — 터미널 card 의 tmux id(동사 run 이 받은 VerbContext.tmux) 또는 이 플러그인의 card 의 PluginViewCtx.tabId. 그 밖(다른
   *  플러그인의 card·서비스 card 안의 셸·덱 밖의 탭·숨긴 deck)은 throw. 대상이 보이던 card 면 새 card 가 보이고(다른 창의 같은 deck 도),
   *  card 수가 그대로라 single 덱은 single 로 남는다. 대상 card 는 닫을 때와 같게 끝난다 — 터미널은 tmux 세션 종료(확인창 없음), owned
   *  서비스는 release — 그리고 card.removed reason 'replaced' 가 난다. 대상과 같은 id(같은 view·key)는 throw. deck·opener·end·focus 는 무시 */
  replace?: string;
  /** replace 와 함께 — 지연 교체: 새 card 를 숨긴 채 띄우고(화면·card 목록에 없다, 보관소 등록 없음) 대상 card 는 그대로 둔다. 새 card 가
   *  ctx.commitReplace() 로 확정하면 그때 교체가 일어나고, ctx.cancelReplace()·대상 card 의 ctx.cancelStaged()·대상 card 가 사라짐(닫힘·deck
   *  숨김·창 새로고침)이면 새 card 만 card.removed reason 'cancelled'(replacing = 대상 card id)로 끝난다. 대상 하나에 하나만 — 이미 있으면 throw */
  staged?: boolean;
}

export interface PluginViews {
  /** 뷰 등록 — id 는 플러그인 안에서 유일. 같은 id 를 다시 등록하면 교체(개발 재로드) */
  register(id: string, def: PluginViewDef): void;
  /** 등록한 뷰를 탭(기본)·카드로 연다 */
  open(id: string, state?: unknown, opts?: OpenViewOpts): void;
  /** files glob 이 path 에 맞는 뷰(어느 플러그인이든, 등록 순)를 탭으로 연다 — state {path}, key path. 대기(waiting) 플러그인 중
   *  activate 에 `file:<glob>` 이 맞는 것은 깨운 뒤 다시 찾는다. 맞는 뷰가 없으면 false */
  openFor(path: string): Promise<boolean>;
  /** 이 창의 활성 그룹에 지금 보이는 이 플러그인의 탭·카드 — 활성 그룹의 활성 탭(덱이면 그 덱의 보이는 카드)이 이 플러그인의 뷰가
   *  아니면 null. 세션은 활성 세션이다 (ticket plugin-v2-slcode-api (c) — "지금 보는 카드" 에 대한 명령) */
  active(): ActiveView | null;
}

/** PluginViews.active — tabId·card·state 는 그 자리 PluginViewCtx 의 같은 이름과 같은 값 */
export interface ActiveView {
  tabId: string;
  viewId: string;
  card: string;
  state: unknown;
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
  /** 한 글자 이름이면 `-o` 로도 쓴다 (사용법에도 `-o`). 그 밖은 `--name` */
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
 *  api.verbs.run 으로 부르면 cwd 는 활성 워크스페이스 루트, tmux 는 null. card 화면의 ctx.verbs.run(ViewCtx)은 그 card 가 요청자다 —
 *  `open` 한 파일·URL 은 그 card 의 연결 card 로 열리고 `ref` 는 그 card 의 서랍에 쌓인다. 열기 자리는 open 의 `--mode window|new|deck`
 *  (링크를 누른 방식: 그냥 클릭 window, Ctrl+클릭 new, 휠 클릭 deck). as.tmux 를 주면 그 터미널이 요청자다 */
export interface VerbContext {
  cwd: string;
  tmux: string | null;
  /** 동사를 친 셸의 환경변수 가운데 plugin.json env 에 선언한 것 (새 방식 main 동사만, 와이어 v49, ticket plugin-verb-env). 창에서 도는 동사와
   *  verbs.run 으로 이어 부른 동사에는 없다. 셸이 값을 마음대로 바꿀 수 있으므로 권한 판단에 쓰지 않고 정보로만 쓴다 */
  env?: Record<string, string>;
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
   *  유닉스 모드(실행 비트)는 유지되고, sub 밖을 가리키는 항목·심링크 항목이 있으면 거부한다. 같은 창에서 같은 sub 를 같은 url 로
   *  받는 중이면 그것에 합치고, 다른 url 이면 거부한다. 다른 창이 받는 중이면 거부. 완료 값은 풀린 폴더 최상위 manifest.json (없거나
   *  JSON 이 아니면 null) */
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
   *  프로세스 — 터미널의 tmux 세션 등 — 가 스스로 끝남)·replaced(views.open replace 로 다른 card 가 그 자리에 들어옴, 와이어 v51)·cancelled(숨긴 교체
   *  card 가 확정 없이 끝남 — replacing 은 그 교체의 대상 card id, 대상 card 가 ctx.card 와 견주어 알아챈다) */
  | { kind: 'card.removed'; card: string; deck: string; cardKind: string; pluginId?: string; reason: 'close' | 'deck-close' | 'cleanup' | 'exited' | 'replaced' | 'cancelled'; replacing?: string }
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

// ---- LLM (ticket llm-model-config, 사용자 확정 2026-10-19) — 실험 API. 정식이 아니라 다음 판에서 이름·꼴이 예고 없이 바뀔 수 있다.
//      사용자가 설정(AI Model)에 적은 OpenAI 호환 Chat Completions 끝점 하나에 묻는다. 요청은 이 PC 의 superlite 가 보내고 API 키는
//      플러그인에 보이지 않는다(주소도 플러그인이 정하지 않는다). 스트리밍 없음 — 답이 다 오면 돌려준다. 사용자 확인 없이 불린다

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}
/** chat 결과 — messages 는 이번 답까지 담은 대화 전체(JSON 값)라 다음 chat 의 past 로 넣으면 이어진다. 저장했다가 넣어도 된다 */
export interface LlmChatResult {
  /** 모델의 답 (choices[0].message.content). schema 를 줬으면 그 꼴의 JSON 글 (JSON.parse 로 확인한 것, 스키마 일치는 검사하지 않는다) */
  text: string;
  messages: LlmMessage[];
  /** 답이 토큰 상한(maxTokens 또는 서비스 기본값)에 걸려 잘렸다 (finish_reason length). schema 가 있으면 잘린 답 대신 거부한다 */
  truncated: boolean;
}
export interface LlmChatOptions {
  /** 이어 갈 대화 — 지난 chat 의 결과 (messages 를 가진 객체면 된다) */
  past?: { messages: LlmMessage[] } | null;
  /** 새 대화의 system 메시지 — past 가 있으면 무시한다 (past 에 이미 들어 있다) */
  system?: string;
  /** 구조화된 출력 — 답을 이 꼴의 JSON 으로 받는다. 객체면 JSON Schema, 글이면 올바른 JSON 일 때 JSON Schema 글, 아니면 TypeScript 타입
   *  표기 일부: string·number·boolean·integer·T[]·{ k: T }·"a" | "b"·k?: T(null 도 받는 칸), 칸 설명은 종류 뒤 주석(// 또는 /* *\/).
   *  맨 바깥은 객체. 보낼 때 모든 객체에 additionalProperties:false, 모든 칸을 required 로 채운다 (strict). 표기 오류는 위치를 담아 거부 */
  schema?: string | Record<string, unknown>;
  /** 답의 토큰 상한 (양의 정수) — 넘으면 잘리고 truncated 가 true */
  maxTokens?: number;
}
/** api.llm — experiment 아래가 전부 실험 API 다 */
export interface PluginLlm {
  experiment: {
    /** input 을 user 메시지로 묻는다. 설정이 비었거나 공급자가 오류를 주면 거부(reject) — 사유는 사람이 읽는 문장 */
    chat(input: string, opts?: LlmChatOptions): Promise<LlmChatResult>;
  };
}

/** activate 가 받는 api. 플러그인은 설치된 머신마다 따로 로드되고 api 도 그 인스턴스의 것이다 (ticket plugin-placement-local-remote).
 *  workspace 플러그인의 세션 멤버(fs·proc·services·folder.deploy·platform)와 views.open 은 활성 세션이 그 플러그인의 머신이면 활성
 *  세션, 아니면 이 창에 있는 그 머신의 세션으로 간다 (views.open 의 near 가 있으면 그 터미널의 세션). ui 플러그인은 활성 세션이다 */
export interface PluginApi {
  /** 다른 플러그인의 activate 반환값 — depends 에 적은 플러그인만 보장된다 (같은 머신의 것, 없으면 이 PC 의 ui 플러그인). 없으면 undefined */
  plugins: { get<T = unknown>(id: string): T | undefined };
  storage: PluginStorage;
  /** 카드가 아닌 곳의 알림 (ticket notify-options, NotifyOptions) — 알림 상자와 종 뷰에 줄 제목이 이 플러그인 id 인 줄로. 동그라미는 없다.
   *  카드의 알림은 화면의 ctx.notify 로 보낸다 */
  notify: PluginNotify;
  fs: PluginFs;
  editor: PluginEditor;
  /** 코어 사건 구독 (ticket plugin-event-bus) — 활성 세션의 사건만 */
  events: PluginEvents;
  views: PluginViews;
  /** 카드에 붙는 떠 있는 창 (ticket plugin-card-hover-popup) */
  floats: PluginFloats;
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
  /** 탐색기 폴더 우클릭의 Open 하위 메뉴 항목 (ticket explorer-open-submenu) */
  folderOpen: PluginFolderOpen;
  /** 플러그인 폴더 — 경로·읽기·URL 받기·데몬 머신으로 deploy (ticket plugin-fetch-deploy) */
  folder: PluginFolder;
  /** 세션의 데몬 머신(원격이면 원격) OS·아키텍처 (ticket plugin-fetch-deploy) */
  platform(): Promise<PluginPlatform>;
  /** 함수 묶음을 공개한다 — 새 방식 플러그인의 main 이 `api.window.main()`·`api.window.all(iface)` 로 찾아 부른다 (ticket
   *  plugin-main-renderer). main 쪽 이름은 `<이 플러그인 id>/<name>`. scope own 은 같은 플러그인의 main 만 부를 수 있다 (workspace
   *  플러그인의 창 쪽 코드와 짝 main). 프로세스를 넘는 호출이라 인자와 반환값은 JSON 값이어야 한다. 반환은 거두기 함수이고, 플러그인이
   *  내려가면 함께 거둔다 */
  expose(name: string, impl: Record<string, (...args: never[]) => unknown>, opts?: { scope?: 'all' | 'own' }): () => void;
  /** 실험 API — 사용자가 설정한 LLM 에 묻는다 (언제든 바뀔 수 있다) */
  llm: PluginLlm;
}

/** main.js 의 계약 — activate 는 필수, 반환값은 plugins.get 으로 다른 플러그인에 노출된다.
 *  deactivate 는 선택 — 개발 폴더 재로드·끄기 때 불린다 */
export interface PluginModule {
  activate(api: PluginApi): unknown | Promise<unknown>;
  deactivate?(): void | Promise<void>;
}

// ---- 새 방식 main (ticket plugin-main-renderer 2단계, plugin.json apiVersion 2) — 세션 머신의 node 에서 도는 main 이 받는 api.
//      창(화면)에 닿는 것은 알림과 창이 공개한 인터페이스 호출뿐이다. 카드 열기 등 화면 일은 창 쪽 코드가 공개한 인터페이스를 불러서 한다

/** 창 하나 — call 은 그 창이 공개한 인터페이스(`<플러그인 id>/<이름>`)의 함수를 부른다. 창이 닫혔거나 거뒀으면 거부(reject) */
export interface WindowRef {
  readonly id: string;
  call<T = unknown>(iface: string, method: string, ...args: unknown[]): Promise<T>;
}

/** api.window — 창 고르기. main 은 메인 창(그 단위에서 사용자가 쓰고 있는 창: 고정 > 마지막 포커스 > 남은 창, 입력 없는 창은 맨 뒤) */
export interface MainWindows {
  /** 메인 창 — unit.tmux 가 있으면 그 터미널(tmux 세션 id — 동사의 ctx.tmux)이나 그 서비스 카드(서비스의 tmux 세션 id)를 연 창 가운데,
   *  없으면 이 머신에 붙은 창 전부 가운데.
   *  창이 없으면 null */
  main(unit?: { tmux?: string }): Promise<WindowRef | null>;
  /** 그 인터페이스를 공개한 창 전부 (방송) */
  all(iface: string): Promise<WindowRef[]>;
}

/** api.verbs (main) — 매니페스트에 선언한 동사에 처리 함수를 붙인다. run 은 어느 동사든 — 같은 머신의 main 동사는 바로, 그 밖(내장·창의
 *  플러그인 동사)은 as.tmux 가 있으면 그 터미널을 연 창의 메인 창으로 보내고 그런 창이 없으면 실패한다(다른 워크스페이스 창으로
 *  넘기지 않는다 — card.new 가 엉뚱한 곳에 열지 않게). as.tmux 가 없으면 이 머신의 메인 창 */
export interface MainVerbs {
  handle(name: string, run: (args: VerbArgs, ctx: VerbContext) => unknown | Promise<unknown>): void;
  run(name: string, argv?: string[], as?: VerbContext): Promise<unknown>;
}

/** api.settings (main) — 값은 이 머신에 저장된다 (매니페스트 settings 의 default 가 기본값). 창의 설정 탭에서 바뀌면 onChange */
export interface MainSettings {
  get<T = unknown>(key: string): Promise<T | undefined>;
  onChange(fn: (key: string, value: unknown) => void): () => void;
}

/** api.services (main) — 이 머신의 데몬에 직접. workspace·card 단위는 opts.root(워크스페이스 폴더 절대 경로)가 그 소속이다 (없으면 홈).
 *  연결(connect·open)은 없다 — stdio 서비스는 send·onMessage 로 */
export interface MainServiceOptions extends ServiceStartOptions {
  root?: string;
}
export interface MainServices {
  start(id: string, opts?: MainServiceOptions): Promise<ServiceInfo & { started: boolean }>;
  stop(id: string, opts?: MainServiceOptions): Promise<void>;
  list(): Promise<ServiceInfo[]>;
  send(id: string, message: unknown, opts?: MainServiceOptions): Promise<void>;
  /** 같은 tmux 서버를 쓰는 데몬이 여럿이면 main 도 데몬마다 따로 돌고, 서비스에 링크된 데몬의 main 이 같은 줄을 한 번씩 받는다. main 끼리는
   *  서로 응답 여부를 모른다 — 받을 때마다 send 하면 서비스가 같은 응답을 그 수만큼 받으므로, 서비스 쪽에서 id 등으로 중복을 거른다 */
  onMessage(id: string, cb: (message: unknown) => void, opts?: MainServiceOptions): () => void;
}

/** api.expose (main) — 창의 renderer·화면이 `api.main.call(name, method, ...args)` 로 부를 함수 묶음. 같은 플러그인의 창 쪽 코드만
 *  부른다. 인자·반환값은 JSON 값. 반환은 거두기 함수 (ticket plugin-main-renderer 3단계) */
export type MainExpose = (name: string, impl: Record<string, (...args: never[]) => unknown>) => () => void;

/** main 이 받는 api. proc·fs·folder·platform·services 는 이 머신에서 바로 처리한다 (세션을 고르지 않는다 — fs 의 상대 경로는 홈 기준,
 *  fs.search 는 없다). storage 와 설정값은 이 머신에 저장되어 그 머신에 붙은 PC 들이 같은 값을 본다 */
export interface MainApi {
  /** 같은 머신의 다른 main 의 activate 반환값 */
  plugins: { get<T = unknown>(id: string): T | undefined };
  storage: PluginStorage;
  settings: MainSettings;
  verbs: MainVerbs;
  /** 알림 (ticket notify-options, NotifyOptions) — opts.tmux 가 있으면 그 터미널 card 의 알림(그 card 안에서 친 `sl notify` 와 같다, 동사 run 이
   *  받은 VerbContext.tmux 를 넘긴다), 없으면 카드가 아닌 이 플러그인의 알림. 그 터미널의 메인 창(없으면 이 머신의 메인 창)이 받는다.
   *  옵션이 틀렸거나 붙은 창이 없으면 거부(reject). clear 는 그 card(tmux 가 없으면 이 플러그인)의 알림을, id 를 주면 그 알림만 비활성으로 */
  notify: {
    (message: string, opts?: NotifyOptions & { tmux?: string }): Promise<void>;
    clear(id?: string, opts?: { tmux?: string }): Promise<void>;
  };
  window: MainWindows;
  proc: PluginProc;
  fs: PluginFs;
  /** fetch 는 이 머신의 메인 창이 relay 로 받는다 (창의 api.folder.fetch 와 같은 길 — 세션 머신이 직접 받고, 못 받거나 그 PC 가
   *  "이 PC 를 거쳐 받기"면 그 PC 가 받아 넘긴다). 붙은 창이 없으면 60초까지 기다린 뒤 실패하고(그사이 플러그인이 꺼지면 받지 않는다),
   *  한 건은 30분을 넘기면 실패한다. onProgress 는 불리지 않는다. 같은 sub·url 을 받는 중이면 그 결과를 함께 받고, 같은 sub 를 다른
   *  url 로 받는 중이면 실패한다 */
  folder: PluginFolder;
  platform(): Promise<PluginPlatform>;
  services: MainServices;
  expose: MainExpose;
}

/** main 의 계약 (apiVersion 2) — activate 반환값은 같은 머신의 다른 main 이 plugins.get 으로 받는다. deactivate 는 런타임이 내려갈 때 */
export interface MainModule {
  activate(api: MainApi): unknown | Promise<unknown>;
  deactivate?(): void | Promise<void>;
  /** Plugins 뷰에서 이 플러그인을 지우기 직전에 한 번 (와이어 v47) — 플러그인이 밖에 남긴 것(다른 프로그램의 설정 등)을 정리한다.
   *  activate 가 먼저 끝나 있으므로 그때 받은 api 를 쓴다. 꺼진 플러그인에는 불리지 않고, 실패하거나 60초를 넘겨도 제거는 진행된다 */
  uninstall?(): void | Promise<void>;
}

// ---- 새 방식 renderer·화면 (ticket plugin-main-renderer 3단계, 사용자 확정 2026-10-16 — 화면 코드는 파일을 나눈다). 둘 다 창의 sandbox
//      iframe (`sandbox="allow-scripts"`, 출처 null) 에서 돈다 — 창의 변수·세션 연결·relay·Tauri 에 닿지 못하고 창과는 메시지로만
//      주고받는다. 그래서 api 의 함수는 모두 Promise 를 돌려준다 (해제 함수를 돌려주는 등록 — events.on·expose·onMessage·onChange 류 —
//      만 바로 해제 함수를 준다). 함수 인자(콜백)는 넘길 수 있고, 나머지 인자·반환값은 복제할 수 있는 값이어야 한다.
//      키: renderer·화면이 preventDefault 하지 않은 키 가운데 창의 단축키는 창이 실행한다 (iframe 안 기본 동작은 막힌다). 창
//      단축키를 화면이 쓰려면 document 나 요소의 keydown 에서 막는다 — window 리스너는 창의 것보다 늦게 불려 막지 못한다. 안에 든
//      iframe 은 같은 꼴의 {t: 'key', key, code, ctrlKey, shiftKey, altKey, metaKey} 를 parent 로 보내면 된다.
//      테마: 창의 CSS 변수(--vscode-* 등)와 본문 글꼴이 iframe 에 있다. 파일: 진입 파일은 창이 플러그인 폴더에서 대신 읽어 넘긴다 —
//      다른 파일은 folder.read. 안 되는 것: form 제출(submit 이 일어나지 않는다 — click·keydown 으로), alert·confirm·prompt, 새 창과
//      target=_blank 링크(views.open 이나 open 동사로), navigator.clipboard(거부된다 — document.execCommand('copy') 는 된다),
//      localStorage·쿠키(출처 null — storage 를 쓴다). 중첩 iframe(서비스 웹 등)도 sandbox 를 물려받는다. 화면 iframe 은 DOM 에서
//      옮겨지면(탭 순서 바꾸기·분할) 다시 로드되어 mount 가 그때의 state 로 다시 불린다.
//      화면 안에 서비스 웹(ServiceConnection.webUrl)을 iframe 으로 넣으면 그 문서도 출처가 null 이다 (4단계). relay 의 /svc 응답은
//      모든 출처가 읽을 수 있어(Access-Control-Allow-Origin: *) 상대 경로의 module 스크립트·CSS·웹 글꼴과 단순 fetch(GET·HEAD, form·text
//      본문 POST)는 된다 — JSON 본문·사용자 헤더처럼 preflight 가 생기는 fetch 는 서비스가 OPTIONS 에 Allow-Methods·Allow-Headers 로
//      답해야 한다(relay 는 OPTIONS 도 서비스로 넘긴다). 서비스 웹이
//      못 쓰는 것: localStorage·sessionStorage·IndexedDB·쿠키(SecurityError — 서버 쪽에 두거나 메모리로), navigator.clipboard(execCommand
//      로), X-Frame-Options·frame-ancestors·Cross-Origin-Resource-Policy 응답 헤더(걸면 뜨지 않는다). 서비스 웹의 WebSocket 은
//      Origin: null 로 온다 — Origin 을 검사하는 서버는 막는다

/** 바로 해제 함수를 주는 등록의 이름 — Async 가 감싸지 않는다 */
type SubscribeName = 'on' | 'onMessage' | 'onData' | 'onClose' | 'onChange' | 'onOutside' | 'expose';
/** Promise 로 감싼 꼴 — sandbox 의 api 는 창에 메시지를 보내고 답을 기다린다 (등록은 해제 함수를 바로 준다) */
type Async<T> = {
  [K in keyof T]: K extends SubscribeName ? T[K]
    : T[K] extends (...a: infer A) => infer R ? (...a: A) => R extends Promise<unknown> ? R : Promise<R> : T[K] extends object ? Async<T[K]> : T[K];
};

/** sandbox 의 PluginNotify — 틀린 옵션은 거부(reject) */
export interface AsyncNotify {
  (message: string, opts?: NotifyOptions): Promise<void>;
  clear(id?: string): Promise<void>;
}

/** renderer 의 notify (ticket notify-background-session-cards) — card 가 없으면 카드가 아닌 이 플러그인의 알림(AsyncNotify 와 같다). card(보관소
 *  card id — 화면의 ViewCtx.card, 서비스 owner 와 같은 값)를 주면 그 card 의 알림이다: 그 card 화면의 ctx.notify 와 같은 자리(줄 제목·가기·
 *  동그라미·id)라 화면이 아직 없는 card(재시작 뒤 누르지 않은 배경 세션 탭)의 동그라미를 낼 수 있고, 화면이 뜨면 같은 id 로 덮어쓴다.
 *  이 플러그인의 card 만 받는다. renderer 는 창마다 돌고 창마다 자기 세션 탭에서 그 card 를 찾는다 — 이 창에 없는 card 면(다른 창에 있거나
 *  숨긴 deck) 아무것도 하지 않고 성공한다. 화면이 없으니 duration 이 있는 알림(idle·running preset)은 보낸 쪽이 다시 보내야 이어진다 */
export interface RendererNotify {
  (message: string, opts?: NotifyOptions & { card?: string }): Promise<void>;
  clear(id?: string, opts?: { card?: string }): Promise<void>;
}

/** renderer 가 받는 api — ui 플러그인 api 와 같은 이름이되 모두 비동기. 없는 것: plugins.get(다른 플러그인 코드의 메모리 — 공개
 *  인터페이스로 주고받는다. 다른 플러그인에 내놓을 함수는 main 의 activate 반환값에 두고(같은 머신 main 의 plugins.get), 창에서 할 일은
 *  main 이 window.main()·all 로 이 renderer 의 expose 를 부른다 — ticket plugin-v2-slcode-api (f)), views.register(매니페스트 views), verbs.register(매니페스트 verbs — main 이 처리), settings.register(매니페스트
 *  settings). storage·settings 값은 세션 머신에 있다 (main 과 같은 값). folder 의 경로 인자는 플러그인 폴더 안만 */
export interface RendererApi {
  storage: Async<PluginStorage>;
  notify: RendererNotify;
  fs: Async<PluginFs>;
  editor: Async<PluginEditor>;
  events: PluginEvents;
  views: {
    open(id: string, state?: unknown, opts?: OpenViewOpts): Promise<void>;
    openFor(path: string): Promise<boolean>;
    /** 떠 있는 화면에 메시지 — tabId 가 있으면 그 탭·카드의 화면에만 (ViewCtx.onMessage) */
    post(message: unknown, tabId?: string): Promise<void>;
    /** 화면이 보낸 메시지 (ViewCtx.post) — from 은 보낸 화면. card 는 그 화면의 ViewCtx.card (떠 있는 창이면 붙은 card) */
    onMessage(cb: (message: unknown, from: { tabId: string | null; viewId: string; slot: ViewSlot; card: string | null }) => void): () => void;
    active(): Promise<ActiveView | null>;
  };
  /** item.view 는 매니페스트 views 의 id */
  sidebar: Async<PluginSidebar>;
  /** id 는 매니페스트 views 의 id */
  floats: PluginFloats;
  settings: { get<T = unknown>(key: string): Promise<T | undefined>; onChange(fn: (key: string, value: unknown) => void): () => void };
  verbs: { run(name: string, argv?: string[], as?: VerbContext): Promise<unknown> };
  apps: Async<PluginApps>;
  services: Async<PluginServices>;
  proc: PluginProc;
  commands: Async<PluginCommands>;
  /** PluginApi.folderOpen 과 같다 */
  folderOpen: Async<PluginFolderOpen>;
  folder: Async<PluginFolder>;
  platform(): Promise<PluginPlatform>;
  /** main 이 window.main()·all(iface) 로 부를 함수 묶음 — PluginApi.expose 와 같다 (scope own 이면 짝 main 만) */
  expose(name: string, impl: Record<string, (...args: never[]) => unknown>, opts?: { scope?: 'all' | 'own' }): () => void;
  /** 짝 main 이 api.expose(name, …) 한 함수를 부른다. main 이 activate 필터로 기다리고 있으면 이때 켜진다 */
  main: { call<T = unknown>(name: string, method: string, ...args: unknown[]): Promise<T> };
  /** 실험 API — PluginApi.llm 과 같다 */
  llm: PluginLlm;
}

/** renderer 진입 파일의 계약 — deactivate 는 renderer 가 내려갈 때 (다시 로드·끄기) */
export interface RendererModule {
  activate(api: RendererApi): unknown | Promise<unknown>;
  deactivate?(): void | Promise<void>;
}

/** 화면이 받는 ctx — PluginViewCtx 와 같은 멤버(그 자리의 세션에 묶인 fs·proc·services·folder·platform, set*, shared)를 비동기로, 그리고
 *  알림·짝 main 호출·renderer 와의 메시지. storage·settings·views.open·verbs.run·events 는 RendererApi 의 같은 이름과 같다 — 세션에
 *  묶이지 않는다 (ticket plugin-v2-slcode-api (a), renderer 를 거치지 않고 카드 화면이 바로 쓴다) */
export interface ViewCtx {
  storage: Async<PluginStorage>;
  settings: RendererApi['settings'];
  views: { open: RendererApi['views']['open'] };
  /** RendererApi.verbs 와 같되 요청자가 이 card 다 (VerbContext) — `verbs.run('open', ['--mode', 'new', 경로])` 가 이 card 의 연결 card 로 연다 */
  verbs: RendererApi['verbs'];
  events: PluginEvents;
  fs: Async<PluginFs>;
  proc: PluginProc;
  services: Async<PluginServices>;
  folder: Async<PluginFolder>;
  platform(): Promise<PluginPlatform>;
  slot: ViewSlot;
  tabId: string | null;
  card: string | null;
  state: unknown;
  setState(state: unknown): Promise<void>;
  setTitle(title: string): Promise<void>;
  setIcon(icon: string): Promise<void>;
  setBadge(badge: string | number | null): Promise<void>;
  shared: Async<SharedState> | null;
  staged: boolean;
  commitReplace(): Promise<void>;
  cancelReplace(): Promise<void>;
  cancelStaged(): Promise<void>;
  close(): Promise<void>;
  onOutside(cb: () => void): () => void;
  /** PluginViewCtx.notify 와 같다 */
  notify: AsyncNotify;
  main: { call<T = unknown>(name: string, method: string, ...args: unknown[]): Promise<T> };
  /** renderer 에 메시지 (RendererApi.views.onMessage) — renderer 가 없으면 버려진다 */
  post(message: unknown): Promise<void>;
  /** renderer 가 views.post 로 보낸 메시지 */
  onMessage(cb: (message: unknown) => void): () => void;
  /** 실험 API — PluginApi.llm 과 같다 */
  llm: PluginLlm;
}

/** 화면 진입 파일의 계약 — el 은 iframe 문서의 빈 요소 (높이 100%, 떠 있는 창이면 내용 크기 — PluginFloats). unmount 는 다시 로드로 바뀔 때 불린다 — 자리가 사라질 때는 iframe 이
 *  함께 사라져 불리지 않을 수 있다 (창이 그 화면의 구독·연결을 정리한다) */
export interface ViewModule {
  mount(el: HTMLElement, ctx: ViewCtx): void | Promise<void>;
  unmount?(el: HTMLElement): void | Promise<void>;
}
