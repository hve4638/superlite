// superlite 플러그인 API 타입 선언 (ticket plugin-core, decision/plugin-architecture D).
// 런타임 코드는 없다 — 로더(front/src/model/plugin.ts)가 이 모양의 객체를 activate 에 넘긴다.
// 배포는 이 repo 폴더뿐이다: 작성자는 package.json 에 "@superlite/plugin": "file:<repo>/plugin-api" 로 건다.
// 후속 ticket(event-bus·views·verbs·apps)이 스텁 멤버를 채울 때 이 파일도 같이 고친다.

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
  /** 데몬이 띄우는 앱 백엔드 정의 (plugin-apps) */
  apps?: PluginAppDef[];
  /** 정적 기여 (테마·문법·스니펫, VS Code 와 같은 키·값 모양) — 지금은 파싱만 한다 */
  contributes?: Record<string, unknown>;
}

export interface PluginAppDef {
  id: string;
  command: string;
  url?: string;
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

/** 활성 세션의 파일 — 데몬 와이어를 타므로 원격 세션이면 원격 머신의 파일이다. 경로는 워크스페이스 상대 또는 절대 */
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
  id: string;
  /** 팔레트 표시명. "Hello: Say Hi" 처럼 카테고리 접두 포함 */
  title: string;
  run: () => void;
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
  run(name: string, argv?: string[]): Promise<unknown>;
}

/** 아직 채워지지 않은 표면 — 호출하면 Error('not yet') (후속 ticket 이 교체) */
export interface NotYet {
  [fn: string]: (...args: unknown[]) => never;
}

export interface PluginApi {
  /** 다른 플러그인의 activate 반환값 — depends 에 적은 플러그인만 보장된다. 없으면 undefined */
  plugins: { get<T = unknown>(id: string): T | undefined };
  storage: PluginStorage;
  notify(severity: Severity, message: string, action?: NotifyAction): void;
  fs: PluginFs;
  editor: PluginEditor;
  /** plugin-event-bus: events.on(filter, handler) */
  events: NotYet;
  /** plugin-views: views.register/open/openFor */
  views: NotYet;
  /** plugin-views: sidebar.register */
  sidebar: NotYet;
  /** plugin-views: settings.register/get */
  settings: NotYet;
  /** 동사 레지스트리 — `superlite <이름>` 으로 부르는 동사 등록·실행 (ticket plugin-verbs) */
  verbs: PluginVerbs;
  /** plugin-apps: apps.start/stop/list/connect */
  apps: NotYet;
  /** commands.register({id, title, run}) — 팔레트 명령 (범위 추가 대기, plugin-manager 2026-09-20) */
  commands: NotYet;
}

/** main.js 의 계약 — activate 는 필수, 반환값은 plugins.get 으로 다른 플러그인에 노출된다.
 *  deactivate 는 선택 — 개발 폴더 재로드·끄기 때 불린다 */
export interface PluginModule {
  activate(api: PluginApi): unknown | Promise<unknown>;
  deactivate?(): void | Promise<void>;
}
