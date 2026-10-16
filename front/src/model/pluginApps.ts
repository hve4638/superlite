// 플러그인 앱 백엔드의 프론트 쪽 (ticket plugin-apps, decision/plugin-architecture B "앱 백엔드"·"앱 등록·기동"·"원격 배치").
// 와이어 v33 부터 앱은 백그라운드 서비스(model/services)의 한 종류다 — "workspace·stdio·persistent, kind app" 로 serviceStart 한다
// (ticket background-service, 사용자 결정 2026-09-25). 플러그인 API(api.apps)의 계약은 그대로다: start 는 이미 돌면 거부.
// 앱 정의는 로드된 플러그인 목록(plugins.list)의 매니페스트 apps[] 에서 그때그때 읽는다 — 별도 등록부가 없어 플러그인이
// deactivate 되면 정의는 사라지고 도는 프로세스는 남는다 (앱 수명은 tmux 세션이 쥔다). 켜는 길 셋(api.apps.start·
// `superlite app start`·팔레트 "App: Start …")은 모두 startApp 하나를 부른다. 대상은 그 플러그인 인스턴스가 켜지는 세션의 데몬이고
// cwd 는 플러그인 폴더의 backend/ — 폴더가 이미 그 머신에 있다 (ticket plugin-placement-local-remote: workspace 플러그인은 세션 머신에
// 설치되므로 원격 업로드가 없다). 메시지 통로(connect)는 `<plugin>/<app>` 키의 구독자
// 집합 — 이벤트는 services 가 활성 세션 백엔드마다 받아 나눠 준 것을 kind app 만 골라 받는다 (아직 활성화된 적 없는 배경
// 세션의 앱 이벤트는 받지 않는다 — 플러그인은 활성 세션에 앱을 띄운다). 앱 started 이벤트는 `app:<id>` 필터의 대기
// 플러그인을 깨우고(pluginBus.wakePlugins) 버스에 app.started·app.stopped 를 넣는다(emitEvent). 이 모듈은 최상위에 부작용을 두지 않는다 —
// plugin ↔ verbs ↔ pluginApps 가 순환이라 최상위에서 plugins·registry 를 만지면 TDZ 다. host.ts 가 부팅 끝에 initPluginApps
//
// url 앱 (ticket plugin-url-app, 결정 C "앱의 화면 방식은 둘"): 매니페스트 apps[].url 이 있는 앱은 start 뒤 그 URL 을 URL 탭
// (editors.openUrl, proxy:true — 원격 세션의 앱이면 UrlView 가 relay 포워드를 거친다, 그 밖은 원래 주소)으로 연다. url 이 빈
// 문자열이면 포트가 고정이 아닌 앱 — stdout 첫 줄 JSON {"url": ...}(appMessage) 이 오면 그때 연다 (start 한 세션에서만 —
// 이벤트는 같은 root 의 세션 전부에 방송되므로 pending 으로 시작한 쪽을 기억한다). 탭은 UrlTab.app 에 `<plugin>/<app>` 을
// 싣고, 앱 stopped 이벤트가 그 백엔드의 세션들에서 같은 키의 탭을 닫는다 (사용자 확정 2026-09-25: 탭은 URL 을 알게 된 뒤
// 열고, stop 때 닫는다). 포워드 수명은 탭이 쥔다 — 여기서 forward 를 직접 부르지 않는다
//
// api.folder·api.platform (ticket plugin-fetch-deploy): 플러그인 폴더 경로·파일 읽기, relay POST /plugins/fetch 로 URL 의 zip 을 폴더의
// 하위 폴더에 받기, 하위 폴더의 데몬 머신 경로(deploy), 데몬 머신의 OS·아키텍처. 폴더는 플러그인이 설치된 머신에 있다 — 원격 설치본이면
// relay 가 ssh 로 읽고, 원격이 직접 받거나 이 PC 가 받아 넘긴다 (ticket plugin-placement-local-remote)
//
// 세션 (ticket plugin-api-card-session): api.services·folder·platform 은 세션 getter(at)로 닫는다 — api.* 는 ctx(부를 때의 활성
// 세션), 플러그인 뷰 ctx 의 것은 그 뷰의 세션 고정(plugin.viewSessionApi). 배경 세션의 카드가 자기 세션 데몬과 주고받게
import { watch } from '@vue/reactivity';
import type { AppConnection, AppInfo, FetchProgress, PluginAppDef, PluginApps, PluginFolder, PluginPlatform, PluginServices } from '../../../plugin-api';
import type { ServiceEvent, ServiceInfo, ServiceRef, ThinBackend } from '../backend/types';
import { registerCommand, unregisterCommands } from './commands';
import { ctx } from './ctx';
import { cardsOf } from './editors';
import { backendApiUrl } from './host';
import { errText, notify } from './notifications';
import { activeMachine, instanceKey, machineOf, plugins, sessionFor, type PluginRecord } from './plugin';
import { settings } from './settings';
import { openView } from './pluginViews';
import { allSessionCtxs } from './sessions';
import type { SessionCtx } from './session';
import { emitEvent, wakePlugins } from './pluginBus';
import { registerVerb } from './verbs';
import { connectService, listServices, onServiceMessage, onServiceState, openService, openServiceLog, sendService, servicesState, startService, stopService, watchServiceEvents } from './services';

/** 매니페스트에서 읽은 앱 정의 한 장 — dir 은 relay 머신의 플러그인 폴더 */
export interface AppDef {
  plugin: string;
  dir: string;
  def: PluginAppDef;
}

/** 켜진 플러그인(disabled·error 제외 — activate 진행 중인 것도 포함) 전부의 앱 정의 — 정의만 된 앱도 포함 (팔레트·`superlite app list`).
 *  그 머신(기본 활성 세션)의 세션에서 켜지는 인스턴스의 것만 */
export function appDefs(machine = activeMachine()): AppDef[] {
  const out: AppDef[] = [];
  for (const rec of plugins.list) {
    if (rec.status === 'disabled' || rec.status === 'error' || instanceKey(rec.id, machine) !== rec.key) continue;
    for (const def of rec.manifest.apps ?? []) out.push({ plugin: rec.id, dir: rec.dir, def });
  }
  return out;
}

/** `<plugin>/<app>` 또는 앱 id 만(하나에만 맞을 때) → 정의. 없거나 여럿이면 에러 */
export function resolveApp(ref: string, machine = activeMachine()): AppDef {
  const all = appDefs(machine);
  const slash = ref.indexOf('/');
  if (slash > 0) {
    const [p, a] = [ref.slice(0, slash), ref.slice(slash + 1)];
    const hit = all.find((d) => d.plugin === p && d.def.id === a);
    if (!hit) throw new Error(`unknown app: ${ref}`);
    return hit;
  }
  const hits = all.filter((d) => d.def.id === ref);
  if (hits.length === 1) return hits[0];
  if (hits.length === 0) throw new Error(`unknown app: ${ref}`);
  throw new Error(`ambiguous app id "${ref}" — use one of: ${hits.map(keyOf).join(', ')}`);
}

function keyOf(d: AppDef): string {
  return `${d.plugin}/${d.def.id}`;
}

/** 앱의 서비스 좌표 — workspace 단위 (root 는 데몬이 attach 된 세션에서 안다) */
const appRef = (plugin: string, app: string): ServiceRef => ({ plugin, service: app, unit: 'workspace' });

/** 서비스 목록 항목 → 플러그인 API 의 AppInfo */
export function appInfoOf(s: ServiceInfo): AppInfo {
  return { plugin: s.plugin, app: s.service, id: s.id, name: s.name, root: s.root, url: s.url, connected: s.connected, created: s.created };
}


/** 같은 페이지 안에서 받는 중인 `<dir>\n<sub>` — 두 번째 호출은 진행 중인 것에 합친다. 개발 폴더 플러그인은 받는 도중
 *  재로드될 수 있는데(mtime 폴링), 새 인스턴스가 다시 불러도 relay 의 409(같은 자리 동시 받기 거부)를 보지 않게 */
const fetching = new Map<string, { url: string; listeners: Set<(p: FetchProgress) => void>; done: Promise<{ manifest: unknown }> }>();

/** relay 의 NDJSON 작업 응답(POST /plugins/fetch·/plugins/github/*)을 읽는다 — {phase…} 진행 줄은 progress 로, 마지막 줄
 *  {ok: true, …} 가 결과, {error} 는 throw */
export async function readNdjson<P, R>(res: Response, progress: (p: P) => void): Promise<R> {
  if (!res.ok || !res.body) throw new Error((await res.text()) || `요청 실패 (HTTP ${res.status})`);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const m = JSON.parse(line) as { phase?: string; ok?: boolean; error?: string };
      if (m.phase !== undefined) progress(m as P);
      else if (m.ok === true) return m as R;
      else throw new Error(m.error);
    }
  }
  throw new Error('작업이 끝나기 전에 relay 연결이 끊겼습니다');
}

/** relay POST /plugins/fetch — 진행 줄은 progress 로, 마지막 줄이 결과 또는 사유. host 가 있으면 그 원격의 플러그인 폴더 — 원격이 직접
 *  받고, 그 원격이 "이 PC 를 거쳐 받기" 설정(settings.plugins.viaThisPc)에 있으면 이 PC 가 받아 넘긴다 */
async function runFetch(host: string, dir: string, url: string, sub: string, progress: (p: FetchProgress) => void): Promise<{ manifest: unknown }> {
  const at: Record<string, string> = host === '' ? {} : settings.plugins.viaThisPc.includes(host) ? { host, via: 'local' } : { host };
  const u = backendApiUrl('/plugins/fetch', { dir, sub, url, ...at });
  if (u === null) throw new Error('relay 에 닿을 수 없어 받을 수 없습니다');
  const r = await readNdjson<FetchProgress, { manifest?: unknown }>(await fetch(u, { method: 'POST' }), progress);
  return { manifest: r.manifest ?? null };
}

/** machine 의 플러그인 폴더 dir 아래 sub 에 url 의 zip 을 받아 푼다 — 같은 페이지에서 같은 자리를 같은 url 로 받는 중이면 거기
 *  합치고, 다른 url 이면 거부한다 (앞 받기의 결과를 조용히 돌려주지 않게). 창의 api.folder.fetch 와 데몬의 `$fetch`(새 방식 main 의
 *  folder.fetch, 와이어 v45)가 함께 쓴다 */
export async function fetchFolder(machine: string, dir: string, url: string, sub: string, onProgress?: (p: FetchProgress) => void): Promise<{ manifest: unknown }> {
  const key = `${machine}\n${dir}\n${sub}`;
  let job = fetching.get(key);
  if (job && job.url !== url) throw new Error(`${sub} is already being downloaded from ${job.url}`);
  if (!job) {
    const listeners = new Set<(p: FetchProgress) => void>();
    const done = runFetch(machine, dir, url, sub, (p) => listeners.forEach((l) => l(p))).finally(() => fetching.delete(key));
    job = { url, listeners, done };
    fetching.set(key, job);
  }
  if (onProgress) job.listeners.add(onProgress);
  try {
    return await job.done;
  } finally {
    if (onProgress) job.listeners.delete(onProgress);
  }
}

/** api.folder (ticket plugin-fetch-deploy) — 플러그인 레코드의 폴더. 폴더는 그 플러그인이 설치된 머신에 있다 (ticket
 *  plugin-placement-local-remote — 원격 설치본이면 relay 가 ssh 로 다룬다). deploy 는 올리지 않고 그 머신의 경로를 준다 */
export function createFolderApi(rec: PluginRecord): PluginFolder {
  const host: Record<string, string> = rec.machine !== '' ? { host: rec.machine } : {};
  return {
    path: rec.dir,
    async read(rel) {
      const u = backendApiUrl('/plugins/file', { dir: rec.dir, path: rel, ...host });
      if (u === null) throw new Error('relay 에 닿을 수 없어 읽을 수 없습니다');
      const res = await fetch(u);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`${rel}: ${await res.text()}`);
      return await res.text();
    },
    fetch: (url, sub, opts) => fetchFolder(rec.machine, rec.dir, url, sub, opts?.onProgress),
    async deploy(sub) {
      if (rec.type === 'ui') throw new Error(`plugin "${rec.id}" is a ui plugin — declare "type": "workspace" in plugin.json to put files on the session machine`);
      return `${rec.dir}/${sub}`;
    },
  };
}

/** api.platform (ticket plugin-fetch-deploy) — s(기본 활성 세션)의 데몬 머신. 로컬 세션은 relay 머신 그 자체, 원격은 relay 가 ssh 로 uname */
export async function platform(s: SessionCtx = ctx()): Promise<PluginPlatform> {
  const host = machineOf(s);
  const u = backendApiUrl('/plugins/platform', host === '' ? {} : { host });
  if (u === null) throw new Error('relay 에 닿을 수 없어 플랫폼을 알 수 없습니다');
  const res = await fetch(u);
  if (!res.ok) throw new Error(`플랫폼 확인 실패: ${await res.text()}`);
  return (await res.json()) as PluginPlatform;
}

/** 앱 기동 — 셋(api·동사·팔레트)이 다 이 함수를 부른다. 데몬이 이미 돌고 있으면 거부한다 (serviceStart 는 attach-or-start 라
 *  started false 면 거부로 바꾼다 — api.apps 계약). s 는 대상 세션 (기본 활성) — 앱 정의는 그 머신에서 켜지는 인스턴스의 것이라 dir 이
 *  그 머신의 경로다 */
export async function startApp(d: AppDef, s: SessionCtx = ctx()): Promise<AppInfo> {
  const r = await startService({
    ...appRef(d.plugin, d.def.id), command: d.def.command, cwd: `${d.dir}/backend`, lifetime: 'persistent', channel: 'stdio', kind: 'app', url: d.def.url,
  }, s);
  if (!r.started) throw new Error(`이미 실행 중: ${keyOf(d)}`);
  if (d.def.url !== undefined) {
    if (d.def.url !== '') openUrlApp(s, keyOf(d), d.def.url);
    else urlPending.set(keyOf(d), s);
  }
  return appInfoOf(r);
}

export function stopApp(plugin: string, app: string, s: SessionCtx = ctx()): Promise<void> {
  return stopService(appRef(plugin, app), s);
}

/** 살아 있는 앱 — 세션(기본 활성)의 워크스페이스 것 (all 이면 그 데몬 서버 전부) */
export async function listApps(all = false, s: SessionCtx = ctx()): Promise<AppInfo[]> {
  return (await listServices(all, s)).filter((x) => x.kind === 'app').map(appInfoOf);
}

/** Sessions 뷰 others 항목 클릭 — 매니페스트 apps[].view 가 있으면 그 플러그인 뷰(state {app}), 없으면 앱의 tmux pane 을 터미널
 *  탭으로 붙여 로그를 본다 (사용자 확정 2026-09-24). 폴백 "pid:N"(Windows·plain) 은 pane 이 없어 열 수 없다 */
export function openApp(info: AppInfo): void {
  const key = `${info.plugin}/${info.app}`;
  const def = appDefs().find((d) => d.plugin === info.plugin && d.def.id === info.app)?.def;
  // url 앱 (ticket plugin-url-app) — 정의의 url, 없으면(정의가 사라짐) 데몬이 아는 url, 둘 다 비면(동적 포트) stdout 으로 알린 것
  if (def?.url !== undefined || info.url !== null) {
    const url = def?.url || info.url || urlKnown.get(key);
    if (!url) throw new Error('this app has not announced its URL yet (stdout {"url": ...})');
    openUrlApp(ctx(), key, url);
    return;
  }
  const view = def?.view;
  if (view !== undefined) {
    openView(info.plugin, view, { app: info.app }, { as: 'tab', key: info.app });
    return;
  }
  const svc = servicesState.list.find((s) => s.id === info.id);
  if (svc) openServiceLog(svc);
  else if (info.id.startsWith('pid:')) throw new Error('this app has no tmux pane to show (fallback mode)');
}

// ---- url 앱의 URL 탭 (ticket plugin-url-app)
/** 동적 포트 url 앱 중 stdout {"url"} 을 기다리는 것 — 키 → start 한 세션 */
const urlPending = new Map<string, SessionCtx>();
/** stdout 으로 알려 온 URL — Sessions 뷰 클릭이 다시 연다. stopped 에 지운다 */
const urlKnown = new Map<string, string>();

/** 앱의 URL 탭을 연다 — 그 세션에 같은 키의 탭이 있으면 그것을 활성화(주소가 바뀌었으면 항해), 없으면 새 탭.
 *  proxy 는 늘 true — 원격 세션의 앱에서만 작동하고 로컬·웹·https 는 UrlView 가 무시해 원래 주소로 연다 (model/forward) */
function openUrlApp(session: SessionCtx, key: string, url: string): void {
  const e = session.editors;
  // 덱 안의 card 로 들어간 URL 탭도 (ticket deck-unify-all-tabs)
  for (const g of e.editors.groups) {
    for (const host of g.tabs) {
      const t = cardsOf(host).find((c) => c.kind === 'url' && c.app === key);
      if (!t) continue;
      if (t.kind === 'url' && t.url !== url) e.navigateUrlTab(t.id, url);
      if (host.kind === 'deck') e.setActiveCard(g.id, host.id, t.id);
      else e.setActiveTab(g.id, t.id);
      return;
    }
  }
  e.openUrl(url, { proxy: true, app: key });
}

/** 앱 stop — 그 백엔드의 세션들에서 같은 키의 URL 탭을 닫는다 (포워드는 탭이 닫히며 반납) */
function closeUrlApp(backend: ThinBackend, key: string): void {
  for (const c of allSessionCtxs()) {
    if (c.backend !== backend) continue;
    for (const g of c.editors.editors.groups) {
      for (const host of [...g.tabs]) {
        for (const t of cardsOf(host).filter((x) => x.kind === 'url' && x.app === key)) {
          if (host.kind === 'deck') c.editors.closeCard(g.id, host.id, t.id, true);
          else c.editors.closeTab(g.id, t.id, true);
        }
      }
    }
  }
}

// ---- 메시지 통로. 구독자는 `<plugin>/<app>` 키 — 어느 세션의 앱이든 같은 키면 받는다 (플러그인 코드는 문서에 하나)
const listeners = new Map<string, Set<(message: unknown) => void>>();
const stateListeners = new Set<(ev: AppStateEvent) => void>();

/** 앱 상태 이벤트 — 서비스 상태 이벤트 중 kind app 의 것 */
export interface AppStateEvent {
  plugin: string;
  app: string;
  state: Extract<ServiceEvent, { kind: 'state' }>['state'];
  code: number | null;
}

/** 앱 상태 변화 구독 — 해제 함수 반환 */
export function onAppState(cb: (ev: AppStateEvent) => void): () => void {
  stateListeners.add(cb);
  return () => stateListeners.delete(cb);
}

/** 서비스 이벤트 중 앱(workspace·kind app) 것을 앱 쪽 처리로 — initPluginApps 에서 한 번 */
function watchAppEvents(): void {
  onServiceMessage((ev) => {
    if (ev.unit !== 'workspace') return;
    const key = `${ev.plugin}/${ev.service}`;
    // url 앱의 주소 통지 — 기다리던 세션(start 한 쪽)에서만 탭을 연다
    const url = (ev.message as { url?: unknown } | null)?.url;
    if (typeof url === 'string' && url !== '') {
      urlKnown.set(key, url);
      const pending = urlPending.get(key);
      if (pending !== undefined) {
        urlPending.delete(key);
        openUrlApp(pending, key, url);
      }
    }
    for (const cb of listeners.get(key) ?? []) {
      try {
        cb(ev.message);
      } catch (e) {
        console.error(`plugin app ${key} onMessage handler:`, e);
      }
    }
  });
  onServiceState((ev, backend) => {
    if (ev.serviceKind !== 'app') return;
    const key = `${ev.plugin}/${ev.service}`;
    // 지연 활성화 — `app:<id>` 필터의 플러그인은 그 앱이 뜰 때 깨어난다 (decision D). 버스에는 app.started·app.stopped 만
    if (ev.state === 'started') {
      void wakePlugins(`app:${ev.service}`);
      emitEvent({ kind: 'app.started', id: ev.service });
    } else if (ev.state === 'stopped') {
      emitEvent({ kind: 'app.stopped', id: ev.service });
      urlPending.delete(key);
      urlKnown.delete(key);
      closeUrlApp(backend, key);
    }
    for (const cb of stateListeners) cb({ plugin: ev.plugin, app: ev.service, state: ev.state, code: ev.code });
  });
}

export function connectApp(plugin: string, app: string): AppConnection {
  const key = `${plugin}/${app}`;
  const mine = new Set<(message: unknown) => void>();
  return {
    send: (message) => sendService(appRef(plugin, app), message),
    onMessage(handler) {
      let set = listeners.get(key);
      if (!set) listeners.set(key, (set = new Set()));
      set.add(handler);
      mine.add(handler);
      return () => {
        set?.delete(handler);
        mine.delete(handler);
      };
    },
    close() {
      const set = listeners.get(key);
      for (const h of mine) set?.delete(h);
      mine.clear();
    },
  };
}

/** api.apps — 플러그인 레코드(인스턴스)로 닫는다. id 는 그 플러그인 매니페스트의 apps[].id. 대상 세션은 그 인스턴스가 켜지는 세션
 *  (plugin.sessionFor — 활성 세션이 그 머신이면 활성, 아니면 그 머신의 세션) */
export function createAppsApi(rec: PluginRecord): PluginApps {
  const pluginId = rec.id;
  // 상태와 무관하게 자기 매니페스트에서 (disabled·error 여도 자기 것은 자기 것)
  const own = (id: string): AppDef => {
    const def = rec.manifest.apps?.find((x) => x.id === id);
    if (!def) throw new Error(`plugin "${pluginId}" has no app "${id}" in its manifest`);
    return { plugin: rec.id, dir: rec.dir, def };
  };
  return {
    start: (id) => startApp(own(id), sessionFor(rec)),
    stop: (id) => stopApp(pluginId, own(id).def.id, sessionFor(rec)),
    list: async () => (await listApps(false, sessionFor(rec))).filter((a) => a.plugin === pluginId),
    // 검증 없이 — 구독 키는 이름뿐이라 매니페스트가 필요 없고, 잘못된 id 는 send 가 데몬에서 거부된다
    connect: (id) => connectApp(pluginId, id),
  };
}

/** api.services (ticket background-service) — 플러그인 레코드로 닫는다. id 는 그 매니페스트의 services[].id. cwd 기본값은
 *  workspace·card 면 데몬이 세션 root 를, machine 이면 플러그인의 backend/ (폴더가 그 머신에 있다 — apps 와 같다).
 *  대상 세션은 at — api.* 는 그 인스턴스가 켜지는 세션(plugin.sessionFor), 뷰 ctx 의 것은 그 뷰의 세션 */
export function createServicesApi(rec: PluginRecord, at: () => SessionCtx = ctx): PluginServices {
  const def = (id: string) => {
    if (rec.type === 'ui') throw new Error(`plugin "${rec.id}" is a ui plugin — declare "type": "workspace" in plugin.json to run services`);
    const d = rec.manifest.services?.find((x) => x.id === id);
    if (!d) throw new Error(`plugin "${rec.id}" has no service "${id}" in its manifest`);
    return d;
  };
  const ref = (id: string, owner?: string): ServiceRef => ({ plugin: rec.id, service: id, unit: def(id).unit ?? 'workspace', owner });
  // opts.command·cwd 는 매니페스트 값 대신 — 인스턴스마다 인자가 다른 서비스(에이전트 카드의 `slcode new <폴더>`, ticket agent-plugin-card 2026-10-04)
  const spec = (id: string, opts?: { owner?: string; command?: string; cwd?: string }) => {
    const d = def(id);
    const unit = d.unit ?? 'workspace';
    const cwd = opts?.cwd ?? d.cwd ?? (unit === 'machine' ? `${rec.dir}/backend` : undefined);
    return { ...ref(id, opts?.owner), command: opts?.command ?? d.command, cwd, lifetime: d.lifetime, channel: d.channel, address: d.address, web: d.web, kind: 'service' as const };
  };
  // 세션은 부를 때 한 번 정한다 — 기동 중에 활성 세션이 바뀌어도 한 호출은 한 데몬으로
  return {
    async start(id, opts) {
      const s = at();
      return startService(spec(id, opts), s);
    },
    stop: (id, opts) => stopService(ref(id, opts?.owner), at()),
    list: async () => (await listServices(false, at())).filter((s) => s.plugin === rec.id && s.kind === 'service'),
    send: (id, message, opts) => sendService(ref(id, opts?.owner), message, at()),
    connect: (id, opts) => connectService(ref(id, opts?.owner), opts?.timeoutMs, at()),
    async open(id, opts) {
      const s = at();
      return openService(spec(id, opts), opts?.timeoutMs, s);
    },
    // 연결과 무관한 선구독 — 데몬은 start 때 헬퍼와 링크하고 stdout 줄을 즉시 방송하므로, open() 이 돌려준 연결에 onMessage 를 걸면 그
    // 사이의 첫 줄(동적 URL 통지 등)을 놓친다 (2026-10-04 실측 코드). start 전에 걸 수 있게 좌표(플러그인·서비스·unit·owner)만으로 거른다.
    // 백엔드는 메시지마다 at() 과 견준다 — api.* 는 그때의 활성 세션, 뷰 ctx 의 것은 그 뷰의 세션 (배경이어도 받는다)
    onMessage(id, cb, opts) {
      const r = ref(id, opts?.owner);
      watchServiceEvents(at().backend);
      return onServiceMessage((ev, b) => {
        if (b === at().backend && ev.plugin === r.plugin && ev.service === r.service && ev.unit === r.unit && (r.unit !== 'card' || ev.owner === r.owner)) cb(ev.message);
      });
    },
  };
}

/** 부팅 끝(host.ts, 내장 동사 뒤)에 한 번 — 심 동사·팔레트 항목·활성 세션 백엔드 훅 */
export function initPluginApps(): void {
  registerAppVerbs();
  watchAppEvents();
  installAppCommands();
}

// ---- 심 동사 app.start|stop|list
function registerAppVerbs(): void {
  registerVerb({
    name: 'app.start',
    help: 'Start a plugin app backend (in a tmux session on this session\'s daemon)',
    args: [{ name: 'id', kind: 'positional', required: true, help: '<plugin>/<app>, or <app> when unique' }],
    async run(a, c) {
      const info = await startApp(resolveApp(a.id as string, machineOf(c.ctx)), c.ctx);
      return `started ${info.plugin}/${info.app} (${info.name})`;
    },
  });
  registerVerb({
    name: 'app.stop',
    help: 'Stop a running plugin app backend',
    args: [{ name: 'id', kind: 'positional', required: true, help: '<plugin>/<app>, or <app> when unique' }],
    async run(a, c) {
      const d = resolveApp(a.id as string, machineOf(c.ctx));
      await stopApp(d.plugin, d.def.id, c.ctx);
      return `stopped ${keyOf(d)}`;
    },
  });
  registerVerb({
    name: 'app.list',
    help: 'List plugin apps — defined ones with their running state',
    async run(_a, c) {
      const defs = appDefs(machineOf(c.ctx));
      const live = await listApps(false, c.ctx);
      if (defs.length === 0 && live.length === 0) return '(no plugin apps)';
      const lines = defs.map((d) => {
        const l = live.find((x) => x.plugin === d.plugin && x.app === d.def.id);
        return `${keyOf(d)}\t${l ? `running ${l.id} (${l.name})${l.connected ? '' : ', not connected'}` : '-'}`;
      });
      // 정의는 사라졌는데(플러그인 꺼짐·재로드) 도는 것
      for (const l of live) {
        if (!defs.some((d) => d.plugin === l.plugin && d.def.id === l.app)) lines.push(`${l.plugin}/${l.app}\trunning ${l.id} (${l.name}), no manifest`);
      }
      return lines.join('\n');
    },
  });
}

// ---- 팔레트 "App: Start <plugin>/<app>"·"App: Stop <plugin>/<app>" — 정의 목록이 바뀌면(플러그인 로드·재로드) 다시 건다
function installAppCommands(): void {
  watch(
  () => appDefs().map(keyOf).join('\n'),
  () => {
    unregisterCommands((c) => c.id.startsWith('apps.'));
    for (const d of appDefs()) {
      const k = keyOf(d);
      registerCommand({
        id: `apps.start.${k}`,
        title: `App: Start ${k}`,
        run: () => {
          startApp(d).then((i) => notify('info', `app ${k} started (${i.name})`), (e) => notify('error', `app ${k}: ${errText(e)}`));
        },
      });
      registerCommand({
        id: `apps.stop.${k}`,
        title: `App: Stop ${k}`,
        run: () => {
          stopApp(d.plugin, d.def.id).then(() => notify('info', `app ${k} stopped`), (e) => notify('error', `app ${k}: ${errText(e)}`));
        },
      });
    }
  },
  { immediate: true },
  );
}
