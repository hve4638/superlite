// 사용자 설정 (ticket user-settings) — 클라이언트 머신의 `config_dir()/settings.json` 하나를 relay HTTP
// /settings 로 읽고 쓴다 (configfiles 의 tmux·ssh 와 같은 경로, 데몬 와이어 밖). 앱·웹이 같은 relay 를 타므로
// 같은 파일을 본다. 항목별 기본값은 여기 코드(DEFAULTS)에 두고 JSON 에는 기본값과 다른 항목만 적는다
// (VS Code settings.json 방식). 세션 무관 모듈 싱글턴 — 부팅 때 loadSettings 한 번.
// 편집기 JSON 탭(superlite:/settings.json, configfiles)이 저장하면 applySettingsText 로 같은 원장을 갱신한다.
import { reactive } from '@vue/reactivity';
import { backendApiUrl } from './host';
import { errText, notify } from './notifications';
import { urlTarget, type UrlTarget } from './urlRules';
import { NOTIFY_COLORS, NOTIFY_PRIORITIES, type DotColor, type NotifyPriority } from '../notify/shared';

export interface Settings {
  /** URL 열기 분기 — 한 줄에 host 하나 (urlRules 규칙). 내부 = URL 탭, 외부 = OS 브라우저(웹은 새 탭) */
  urlOpen: { internal: string[]; external: string[] };
  /** 언어 id(languages.LanguageDef.id) → 새 편집기 탭의 자동 줄바꿈 기본값. 없는 언어는 끔 */
  wordWrap: Record<string, boolean>;
  /** 비정상 종료(컴퓨터 꺼짐·강제 종료·업데이트) 뒤 시작 때 열려 있던 창을 되살리는 범위 — VS Code window.restoreWindows.
   *  none 없음 / one 마지막 포커스 창(세션 탭 전부) / all 모든 창. 정상 종료(창 X) 뒤에는 늘 빈 세션. 앱 전용 —
   *  native 가 시작 때 settings.json 에서 이 키를 직접 읽는다 (app/src/main restore_mode) */
  restoreWindows: RestoreWindows;
  /** HTML 파일을 열 때 기본 탭 종류 (ticket html-open-as-preview) — preview 미리보기 탭 / source 편집기 탭.
   *  Ctrl+Shift+V 제자리 전환은 어느 쪽이든 그대로 */
  htmlOpen: HtmlOpen;
  /** 플러그인 (ticket plugin-core) — disabled 는 다음 로드부터 제외할 플러그인 id, devFolders 는 relay 머신의 절대 경로
   *  (플러그인 폴더 자체 또는 그 부모 — 파일이 바뀌면 재로드). 로더는 model/plugin. viaThisPc 는 원격 설치본의 받기를 늘 이 PC 가
   *  받아 넘길 원격 ssh host (ticket plugin-placement-local-remote — 인터넷에 닿지 않는 원격, Plugins 뷰가 토글한다). marketplace 는 공식
   *  마켓플레이스 대신 읽을 저장소 (github:owner/repo[@ref]·local:/절대경로[@ref], 빈 값 = 공식, ticket plugin-marketplace-source) */
  plugins: { disabled: string[]; devFolders: string[]; viaThisPc: string[]; marketplace: string };
  /** 터미널 git 의 superlite 자격 증명 연결 (ticket git-auth-link-toggle) — terminal 이 false 면 카드 모드와 무관하게 어느
   *  터미널의 git 도 저장 자격을 받지 못한다 (전역 우선, SCM 뷰 자체의 fetch·push 는 무관). SCM 뷰 헤더가 토글한다 */
  gitAuth: { terminal: boolean };
  /** 메인 창 (ticket plugin-main-renderer) — 입력(키·포인터)이 afkMinutes 분 동안 없으면 이 창은 AFK 다. 데몬은 셸 동사·git 인증을
   *  받을 창을 고를 때 AFK 창을 맨 뒤로 미룬다 (고정·마지막 포커스인 창은 그대로) */
  mainWindow: { afkMinutes: number };
  /** LLM 모델 (ticket llm-model-config) — OpenAI 호환 Chat Completions 주소(끝의 /chat/completions 는 relay 가 붙인다)와 모델 이름.
   *  API 키는 여기 없다 — relay 가 OS 자격 증명 저장소에 둔다 (model/llm). relay 가 요청 때 이 파일에서 직접 읽는다 */
  llm: { url: string; model: string };
  /** 상태 표시줄의 세션 머신 자원 막대 (ticket statusbar-overhaul) — 표시줄 우클릭 메뉴가 항목별로 켜고 끈다 */
  statusBar: { cpu: boolean; mem: boolean; disk: boolean };
  /** 항상 위 알림 상자 (ticket topmost-notify-window-usage) — 사이드바 종 뷰가 바꾼다. enabled 를 끄면 상자를 감추고 보내지 않는다(종 뷰
   *  보관은 그대로). show 는 상자에 올릴 알림 종류(에이전트 끝남·입력 대기·sl notify). dismissSeconds 가 0 이 아니면 그 시간 뒤 저절로
   *  사라진다(카드를 보면 늘 사라진다). reshow 는 우클릭으로 숨긴 동안 새 알림이 오면 다시 띄울지. 모양은 opacity(%)·width(px)·density */
  notifyWindow: {
    enabled: boolean;
    /** 색마다 상자에 보일지(show) 무시할지(ignore) — 'none' 은 색 없음. 무시한 알림은 종 뷰의 "무시된 알림" 에만 (ticket notify-options) */
    colors: Record<DotColor, NotifyColorMode>;
    /** 이 우선순위 이상만 상자에 */
    minPriority: NotifyPriority;
    /** 상자에서 내리는 시간(초) — 상자에서만 내리고 종 뷰에서는 활성으로 남는다. 0 은 그 카드를 볼 때까지 */
    dismissSeconds: number;
    /** 삭제 정책 — 비활성 알림이 이보다 많으면 오래된 비활성부터 지운다 */
    keepInactive: number;
    hideInFullscreen: boolean;
    opacity: number;
    width: number;
    density: 'compact' | 'normal' | 'roomy';
  };
}
export type NotifyColorMode = 'show' | 'ignore';
export type RestoreWindows = 'none' | 'one' | 'all';
export type HtmlOpen = 'preview' | 'source';

export const DEFAULTS: Settings = {
  urlOpen: { internal: ['localhost', '[IP]'], external: [] },
  wordWrap: { markdown: true },
  restoreWindows: 'one',
  htmlOpen: 'preview',
  plugins: { disabled: [], devFolders: [], viaThisPc: [], marketplace: '' },
  gitAuth: { terminal: true },
  mainWindow: { afkMinutes: 30 },
  llm: { url: '', model: '' },
  statusBar: { cpu: true, mem: true, disk: true },
  notifyWindow: {
    enabled: true,
    colors: Object.fromEntries([...NOTIFY_COLORS, 'none'].map((c) => [c, 'show'])) as Record<DotColor, NotifyColorMode>,
    minPriority: 'idle',
    dismissSeconds: 0,
    keepInactive: 200,
    hideInFullscreen: false,
    opacity: 80,
    width: 280,
    density: 'normal',
  },
};

function cloneDefaults(): Settings {
  return JSON.parse(JSON.stringify(DEFAULTS)) as Settings;
}

export const settings = reactive<Settings>(cloneDefaults());

function strList(v: unknown): string[] | null {
  return Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null;
}

/** JSON 원문 → settings. 모르는 키·틀린 형태는 무시(기본값 유지), 파싱 실패는 경고 알림 뒤 기본값 */
export function applySettingsText(text: string): void {
  let raw: Record<string, unknown> = {};
  try {
    const p: unknown = JSON.parse(text.trim() === '' ? '{}' : text);
    if (p !== null && typeof p === 'object' && !Array.isArray(p)) raw = p as Record<string, unknown>;
  } catch (e) {
    notify('warning', `settings.json is not valid JSON, using defaults: ${errText(e)}`);
  }
  const d = cloneDefaults();
  const u = raw.urlOpen as { internal?: unknown; external?: unknown } | undefined;
  settings.urlOpen = {
    internal: strList(u?.internal) ?? d.urlOpen.internal,
    external: strList(u?.external) ?? d.urlOpen.external,
  };
  const w = raw.wordWrap;
  settings.wordWrap = w !== null && typeof w === 'object' && !Array.isArray(w)
    ? Object.fromEntries(Object.entries(w as Record<string, unknown>).filter(([, v]) => typeof v === 'boolean')) as Record<string, boolean>
    : d.wordWrap;
  const r = raw.restoreWindows;
  settings.restoreWindows = r === 'none' || r === 'one' || r === 'all' ? r : d.restoreWindows;
  const h = raw.htmlOpen;
  settings.htmlOpen = h === 'preview' || h === 'source' ? h : d.htmlOpen;
  const pl = raw.plugins as { disabled?: unknown; devFolders?: unknown; viaThisPc?: unknown; marketplace?: unknown } | undefined;
  settings.plugins = {
    disabled: strList(pl?.disabled) ?? d.plugins.disabled,
    devFolders: strList(pl?.devFolders) ?? d.plugins.devFolders,
    viaThisPc: strList(pl?.viaThisPc) ?? d.plugins.viaThisPc,
    marketplace: typeof pl?.marketplace === 'string' ? pl.marketplace : d.plugins.marketplace,
  };
  const ga = (raw as { gitAuth?: { terminal?: unknown } }).gitAuth;
  settings.gitAuth = { terminal: typeof ga?.terminal === 'boolean' ? ga.terminal : d.gitAuth.terminal };
  const sb = (raw as { statusBar?: Partial<Record<keyof Settings['statusBar'], unknown>> }).statusBar;
  settings.statusBar = {
    cpu: typeof sb?.cpu === 'boolean' ? sb.cpu : d.statusBar.cpu,
    mem: typeof sb?.mem === 'boolean' ? sb.mem : d.statusBar.mem,
    disk: typeof sb?.disk === 'boolean' ? sb.disk : d.statusBar.disk,
  };
  const mw = (raw as { mainWindow?: { afkMinutes?: unknown } }).mainWindow?.afkMinutes;
  settings.mainWindow = { afkMinutes: typeof mw === 'number' && mw > 0 ? mw : d.mainWindow.afkMinutes };
  const lm = (raw as { llm?: { url?: unknown; model?: unknown } }).llm;
  settings.llm = { url: typeof lm?.url === 'string' ? lm.url : d.llm.url, model: typeof lm?.model === 'string' ? lm.model : d.llm.model };
  const nw = (raw as { notifyWindow?: Record<string, unknown> }).notifyWindow ?? {};
  const dn = d.notifyWindow;
  const bool = (v: unknown, def: boolean): boolean => (typeof v === 'boolean' ? v : def);
  const num = (v: unknown, def: number, min: number, max: number): number => (typeof v === 'number' && v >= min && v <= max ? v : def);
  const nc = (nw.colors ?? {}) as Record<string, unknown>;
  settings.notifyWindow = {
    enabled: bool(nw.enabled, dn.enabled),
    colors: Object.fromEntries(Object.entries(dn.colors).map(([c, def]) => [c, nc[c] === 'show' || nc[c] === 'ignore' ? nc[c] : def])) as Record<DotColor, NotifyColorMode>,
    minPriority: (NOTIFY_PRIORITIES as readonly unknown[]).includes(nw.minPriority) ? (nw.minPriority as NotifyPriority) : dn.minPriority,
    dismissSeconds: num(nw.dismissSeconds, dn.dismissSeconds, 0, 86400),
    keepInactive: num(nw.keepInactive, dn.keepInactive, 0, 100000),
    hideInFullscreen: bool(nw.hideInFullscreen, dn.hideInFullscreen),
    opacity: num(nw.opacity, dn.opacity, 30, 100),
    width: num(nw.width, dn.width, 200, 480),
    density: nw.density === 'compact' || nw.density === 'normal' || nw.density === 'roomy' ? nw.density : dn.density,
  };
}

/** 기본값과 다른 항목만 담은 JSON 원문 — 저장 형태 */
export function settingsText(): string {
  const out: Partial<Settings> = {};
  for (const k of Object.keys(DEFAULTS) as (keyof Settings)[]) {
    if (JSON.stringify(settings[k]) !== JSON.stringify(DEFAULTS[k])) (out as Record<string, unknown>)[k] = settings[k];
  }
  return `${JSON.stringify(out, null, 2)}\n`;
}

/** relay 가 닿을 때만 (mock·주입 없는 앱 창은 기본값으로만 동작) */
export function settingsEnabled(): boolean {
  return backendApiUrl('/settings') !== null;
}

/** 부팅 때 한 번 — 실패는 알림 뒤 기본값 */
export async function loadSettings(): Promise<void> {
  const url = backendApiUrl('/settings');
  if (url === null) return;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    applySettingsText(await res.text());
  } catch (e) {
    notify('warning', `Failed to load settings: ${errText(e)}`);
  }
}

/** 설정 UI 가 값을 바꾼 뒤 — 현재 settings 를 파일로. 저장 뒤 후속(열린 JSON 탭 갱신)은 configfiles 몫 */
export async function saveSettings(): Promise<void> {
  const url = backendApiUrl('/settings');
  if (url === null) return notify('warning', 'Settings cannot be saved in this window');
  try {
    const res = await fetch(url, { method: 'PUT', body: settingsText() });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    onSaved?.(settingsText());
  } catch (e) {
    notify('error', `Failed to save settings: ${errText(e)}`);
  }
}

/** 저장 뒤 훅 — configfiles 가 등록해 열린 superlite:/settings.json 탭의 문서를 새 원문으로 맞춘다 */
let onSaved: ((text: string) => void) | null = null;
export function setSettingsSaved(fn: (text: string) => void): void {
  onSaved = fn;
}

/** URL 열기 분기 — window.openUrl 이 부른다 */
export function urlTargetOf(url: string): UrlTarget {
  return urlTarget(url, settings.urlOpen.internal, settings.urlOpen.external);
}

/** 언어별 줄바꿈 기본값 — 새 편집기 탭·override 없는 탭이 쓴다 */
export function wordWrapDefault(languageId: string): boolean {
  return settings.wordWrap[languageId] === true;
}
