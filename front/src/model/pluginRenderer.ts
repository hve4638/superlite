/**
 * 새 방식 플러그인의 renderer 와 화면 (ticket plugin-main-renderer 3단계, 사용자 확정 2026-10-16 — 화면 코드는 파일을 나눈다, VS Code
 * webview 방식). plugin.json apiVersion 2 플러그인의 창 쪽 코드는 둘이고 모두 sandbox iframe 에서 돈다 (model/pluginFrame):
 * - `renderer`(선택) — 창마다 보이지 않는 iframe 하나에서 activate(api). 명령·사건·사이드바·인터페이스 공개(main 이 부른다)를 맡는다
 * - `views[]` — 뷰마다 진입 파일. 탭·카드·사이드바 자리마다 iframe 하나가 생겨 그 파일의 mount(el, ctx) 를 부른다 (ui/editor/PluginView)
 * 둘은 메모리를 공유하지 않는다 — renderer 의 views.post·onMessage 와 화면 ctx 의 post·onMessage 로 주고받는다. 둘 다 짝 main 이
 * api.expose 한 함수를 main.call 로 부른다 (와이어 v44 mainCall).
 *
 * 인스턴스는 그 머신의 데몬이 그 플러그인을 알고(mainStates) 그 머신에서 꺼져 있지 않고 매니페스트 오류(mainBad)가 없을 때 켠다 — main
 * 이 activate 필터로 기다리거나 실행 오류여도 renderer·화면은 돈다. 레코드가 바뀌면(다시 로드) 내렸다가 다시 켠다.
 * sandbox 안 api 는 ui 플러그인 api 와 같은 이름이되 함수는 모두 Promise 다 (editor.active·text 포함). 없는 것: plugins.get(다른 플러그인
 * 코드의 메모리), views.register(매니페스트 views), verbs.register(매니페스트 verbs — main 이 처리), settings.register(매니페스트
 * settings). storage·settings 값은 그 머신에 (main 과 같은 값). folder 의 경로 인자는 플러그인 폴더 안만.
 * 모듈 최상위 부작용 없음 — initPluginRenderer 는 host.ts 끝에서 부른다 (메모 plugin-module-cycle-tdz)
 */
import { toRaw, watch } from '@vue/reactivity';
import type { LlmChatOptions, NotifyOptions, PluginApi, PluginFolder, PluginViewCtx, PluginViewDef, SidebarItem, VerbContext } from '../../../plugin-api';
import type { ThinBackend } from '../backend/types';
import { PluginFrame } from './pluginFrame';
import { createApi, dropRegistrations, fileText, instanceKey, plugins, recordOf, sessionFor, type PluginRecord } from './plugin';
import { mainStates, onMainSettingChange } from './pluginMain';
import { viewRegistry } from './pluginViews';
import { CODE_KEYS, keybindingChords, priorityChords, registerCommand, runKeybinding } from './commands';
import { errText, notify } from './notifications';
import { clearFromCard, noticeFromCard } from './notifyFeed';
import { resolvePluginNotifyOpts } from './notifyOptions';
import { tauri } from './tauri';
import { chat } from './llm';
import { runVerb } from './verbs';

type Fn = (...args: unknown[]) => unknown;
type Hear = (message: unknown, from?: unknown) => unknown;

/** 떠 있는 화면 하나 — renderer 의 views.post 가 닿는 곳 */
interface ViewSlot {
  tabId: string | null;
  viewId: string;
  hears: Set<Hear>;
}

interface Instance {
  rec: PluginRecord;
  frame: PluginFrame | null;
  /** renderer 의 views.onMessage */
  hears: Set<Hear>;
  views: Set<ViewSlot>;
  /** createApi(rec) — 화면 ctx 의 storage·settings·views.open·verbs.run·events 도 이것 (renderer 와 같다) */
  api: PluginApi;
}

/** 인스턴스 키 → 켜진 renderer·화면 */
const instances = new Map<string, Instance>();

/** 매니페스트 뷰 정의 → 진입 파일 — PluginView 가 이것을 보고 Shadow DOM 대신 iframe 을 만든다. 레지스트리가 반응형이라 꺼낸 정의는
 *  프록시다 — 원본으로 찾는다 */
const entries = new WeakMap<PluginViewDef, string>();

export function frameEntry(def: PluginViewDef): string | undefined {
  return entries.get(toRaw(def));
}

const loose = (f: unknown, self?: unknown): Fn => (...a: unknown[]) => (f as Fn).apply(self, a);

function put(m: Map<string, Fn>, prefix: string, obj: object, names: string[]): void {
  for (const n of names) m.set(`${prefix}.${n}`, loose((obj as Record<string, unknown>)[n], obj));
}

/** 플러그인 폴더 안의 상대 경로만 — 절대 경로·`..` 거부 */
function inside(rel: unknown): string {
  if (typeof rel !== 'string' || /^([\\/]|[A-Za-z]:)/.test(rel) || rel.split(/[\\/]/).includes('..')) {
    throw new Error(`path must stay inside the plugin folder: ${String(rel)}`);
  }
  return rel;
}

function putFolder(m: Map<string, Fn>, folder: PluginFolder): void {
  m.set('folder.read', (rel) => folder.read(inside(rel)));
  m.set('folder.fetch', (url, sub, opts) => folder.fetch(String(url), inside(sub), opts as Parameters<PluginFolder['fetch']>[2]));
  m.set('folder.deploy', (sub) => folder.deploy(inside(sub)));
}

/** notify 의 card — 보관소 card id (화면의 ctx.card) */
function cardId(card: unknown): string {
  if (typeof card !== 'string' || card === '') throw new Error(`notify card must be a card id string: ${JSON.stringify(card)}`);
  return card;
}

function backendOf(rec: PluginRecord): ThinBackend {
  return sessionFor(rec).backend;
}

function mainCall(rec: PluginRecord, iface: unknown, method: unknown, args: unknown[]): Promise<unknown> {
  const be = backendOf(rec);
  if (!be.mainCall) throw new Error('this session cannot call plugin mains');
  return be.mainCall(rec.id, String(iface), String(method), args);
}

/** storage·settings·views.open·verbs.run·events — renderer 와 화면이 같은 것을 받는다. storage·settings 값은 그 머신 (mainData) */
function sharedCalls(m: Map<string, Fn>, rec: PluginRecord, api: PluginApi): void {
  const data = (area: 'storage' | 'settings', op: 'get' | 'set', key: unknown, value?: unknown): Promise<unknown> => {
    const be = backendOf(rec);
    if (!be.mainData) throw new Error('this session cannot reach plugin data');
    return be.mainData(rec.id, area, op, String(key), value);
  };
  put(m, 'events', api.events, ['on']);
  put(m, 'views', api.views, ['open']);
  m.set('settings.get', async (key) => (await data('settings', 'get', key)) ?? undefined);
  m.set('settings.onChange', (fn) => onMainSettingChange(rec.key, fn as (key: string, value: unknown) => void));
  m.set('storage.get', async (key) => (await data('storage', 'get', key)) ?? undefined);
  m.set('storage.set', async (key, value) => void (await data('storage', 'set', key, value ?? null)));
  put(m, 'verbs', api.verbs, ['run']);
}

function rendererCalls(rec: PluginRecord, inst: Instance): Map<string, Fn> {
  const m = new Map<string, Fn>();
  const api = inst.api;
  sharedCalls(m, rec, api);
  // card 를 주면 화면 없는 그 카드의 알림 (ticket notify-background-session-cards) — 없으면 카드가 아닌 이 플러그인의 알림
  m.set('notify', (message, opts) => {
    const { card, ...rest } = (opts ?? {}) as { card?: unknown };
    if (card === undefined) return api.notify(String(message), opts as NotifyOptions | undefined);
    noticeFromCard(rec.id, cardId(card), resolvePluginNotifyOpts(rest), String(message));
  });
  m.set('notify.clear', (id, opts) => {
    const card = (opts as { card?: unknown } | undefined)?.card;
    if (card === undefined) return api.notify.clear(id as string | undefined);
    clearFromCard(rec.id, cardId(card), id as string | undefined);
  });
  put(m, 'fs', api.fs, ['read', 'write', 'stat', 'readDir', 'search']);
  put(m, 'editor', api.editor, ['open', 'active', 'text']);
  put(m, 'views', api.views, ['openFor', 'active']);
  put(m, 'floats', api.floats, ['open', 'close']);
  m.set('views.post', (message, tabId) => {
    // 내려가는 중인 화면에 보낸 것은 거부된다 — 버린다
    for (const v of inst.views) if (tabId === undefined || tabId === null || v.tabId === tabId) for (const h of v.hears) void Promise.resolve(h(message)).catch(() => {});
  });
  m.set('views.onMessage', (cb) => {
    inst.hears.add(cb as Hear);
    return () => inst.hears.delete(cb as Hear);
  });
  m.set('sidebar.register', (id, item) => {
    const view = (item as SidebarItem | null)?.view;
    if (!(rec.manifest.views ?? []).some((v) => v.id === view)) throw new Error(`sidebar view "${String(view)}" is not in plugin.json "views"`);
    api.sidebar.register(String(id), item as SidebarItem);
  });
  put(m, 'sidebar', api.sidebar, ['setBadge']);
  put(m, 'apps', api.apps, ['start', 'stop', 'list', 'connect']);
  put(m, 'services', api.services, ['start', 'stop', 'list', 'send', 'connect', 'open', 'onMessage']);
  put(m, 'proc', api.proc, ['run']);
  put(m, 'commands', api.commands, ['register']);
  put(m, 'folderOpen', api.folderOpen, ['register']);
  putFolder(m, api.folder);
  m.set('platform', loose(api.platform));
  m.set('expose', loose(api.expose));
  m.set('main.call', (iface, method, ...args) => mainCall(rec, iface, method, args));
  m.set('llm.experiment.chat', loose(api.llm.experiment.chat));
  return m;
}

let hidden: HTMLElement | null = null;
function hiddenHost(): HTMLElement {
  if (hidden === null) {
    hidden = document.createElement('div');
    hidden.style.display = 'none';
    hidden.dataset.pluginRenderers = '';
    document.body.append(hidden);
  }
  return hidden;
}

/** 진입 파일 원문 — 레코드(폴더 mtime 포함)마다 한 번 받는다 (원격 설치본은 relay 가 ssh 로 읽어 카드마다 받으면 늦다). 30초 넘게
 *  걸리면 실패 */
const codes = new WeakMap<PluginRecord, Map<string, Promise<string>>>();
function entryText(rec: PluginRecord, entry: string): Promise<string> {
  const raw = toRaw(rec);
  const m = codes.get(raw) ?? new Map<string, Promise<string>>();
  codes.set(raw, m);
  let p = m.get(entry);
  if (p === undefined) {
    p = Promise.race([
      fileText(rec, entry),
      new Promise<never>((_, no) => setTimeout(() => no(new Error(`${entry}: no answer in 30 seconds`)), 30000)),
    ]);
    m.set(entry, p);
    p.catch(() => m.delete(entry));
  }
  return p;
}

function failed(rec: PluginRecord, e: unknown): void {
  rec.rendererError = errText(e);
  notify('error', `Plugin "${rec.id}" renderer failed${rec.machine !== '' ? ` on ${rec.machine}` : ''}: ${errText(e)}`);
}

async function start(rec: PluginRecord): Promise<void> {
  // createApi 는 레코드를 남긴다 — 화면 ctx(viewSessionApi)가 그것으로 세션을 고른다
  const api = createApi(rec);
  const inst: Instance = { rec, frame: null, hears: new Set(), views: new Set(), api };
  instances.set(rec.key, inst);
  rec.rendererError = undefined;
  const reg = new Map<string, PluginViewDef>();
  for (const v of rec.manifest.views ?? []) {
    const def: PluginViewDef = {
      title: v.title, icon: v.icon, files: v.files,
      mount() {
        throw new Error('a sandboxed view is mounted by its frame');
      },
    };
    entries.set(def, v.entry);
    reg.set(v.id, def);
  }
  viewRegistry.set(rec.key, reg);
  const entry = rec.manifest.renderer;
  if (entry === undefined) return;
  let code: string;
  try {
    code = await entryText(rec, entry);
  } catch (e) {
    if (instances.get(rec.key) === inst) failed(rec, e);
    return;
  }
  if (instances.get(rec.key) !== inst) return;
  const frame = new PluginFrame({
    kind: 'renderer', entry, code, calls: rendererCalls(rec, inst), values: () => ({ folder: { path: api.folder.path } }),
    chords: keybindingChords(), codeKeys: CODE_KEYS,
  }, hiddenHost());
  inst.frame = frame;
  // activate 를 기다리지 않는다 — 한 플러그인의 activate 가 멈춰도(main 호출이 끝나지 않는 등) 다른 renderer 의 켜기·끄기가 막히지 않게.
  // 스스로 사라지면(문서를 옮김) 등록을 거두고 알린다 — 내릴 때(stop)는 인스턴스가 먼저 빠진다
  frame.ready.catch((e: unknown) => {
    if (instances.get(rec.key) === inst) failed(rec, e);
  });
  void frame.gone.then(() => {
    if (instances.get(rec.key) !== inst) return;
    inst.frame = null;
    dropRegistrations(rec.key);
    // 화면은 renderer 없이도 돈다 — 매니페스트 뷰는 다시 둔다
    viewRegistry.set(rec.key, reg);
  });
}

async function stop(key: string, inst: Instance): Promise<void> {
  instances.delete(key);
  const f = inst.frame;
  inst.frame = null;
  await f?.stop();
  dropRegistrations(key);
}

function wanted(r: PluginRecord): boolean {
  if (!r.main || r.mainBad || r.status === 'disabled') return false;
  if (r.manifest.renderer === undefined && (r.manifest.views ?? []).length === 0) return false;
  return mainStates.get(r.machine)?.plugins.some((p) => p.id === r.id) === true;
}

let syncing = false;
let again = false;
/** 목록·상태에 맞춰 켜고 내린다 — 한 번에 하나 (내리기가 끝난 뒤 같은 키를 켠다) */
async function sync(): Promise<void> {
  if (syncing) {
    again = true;
    return;
  }
  syncing = true;
  try {
    do {
      again = false;
      for (const [key, inst] of [...instances]) if (!plugins.list.includes(inst.rec) || !wanted(inst.rec)) await stop(key, inst);
      for (const rec of plugins.list) {
        if (!wanted(rec) || instances.get(rec.key)?.rec === rec) continue;
        const old = instances.get(rec.key);
        if (old !== undefined) await stop(rec.key, old);
        await start(rec);
      }
    } while (again);
  } finally {
    syncing = false;
  }
}

/** 화면 하나를 iframe 으로 — PluginView·FloatView 가 부른다 (def 는 frameEntry 가 있는 매니페스트 뷰). ctx 는 그 자리의 것,
 *  state 는 그 탭의 지금 state (화면이 다시 로드되면 그때의 값으로 mount). float 를 주면 떠 있는 창 (루트 너비 상한 max, 크기는 onSize,
 *  사용자의 끌기는 onDrag·onDrop, 커서 들고 남은 onHover) */
export async function openFrameView(host: HTMLElement, def: PluginViewDef, pluginId: string, viewId: string, machine: string, ctx: PluginViewCtx, state: () => unknown, onFocus: () => void, onDown: () => void, float?: { max: number; onSize(w: number, h: number): void; onDrag(x: number, y: number, from?: { x: number; y: number }): void; onDrop(): void; onHover(on: boolean): void }): Promise<PluginFrame> {
  const key = instanceKey(pluginId, machine);
  const inst = key === null ? undefined : instances.get(key);
  const rec = key === null ? undefined : recordOf(key);
  const entry = frameEntry(def);
  if (inst === undefined || rec === undefined || entry === undefined) throw new Error(`plugin "${pluginId}" is not running`);
  const code = await entryText(rec, entry);
  const slot: ViewSlot = { tabId: ctx.tabId, viewId, hears: new Set() };
  const m = new Map<string, Fn>();
  sharedCalls(m, rec, inst.api);
  // 화면의 verbs.run 은 요청자가 이 card (ticket plugin-open-requester, 사용자 결정 2026-12-05) — open·ref 가 이 card 의 연결 card·서랍으로.
  // 화면이 다른 card 를 요청자로 지목하는 길은 두지 않는다 (as.tmux 의 터미널이 있으면 그것이 먼저)
  m.set('verbs.run', (name, argv, as) => runVerb(String(name), argv as string[] | undefined, as as VerbContext | undefined, ctx.tabId));
  put(m, 'fs', ctx.fs, ['read', 'write', 'stat', 'readDir', 'search']);
  put(m, 'proc', ctx.proc, ['run']);
  put(m, 'services', ctx.services, ['start', 'stop', 'list', 'send', 'connect', 'open', 'onMessage']);
  putFolder(m, ctx.folder);
  m.set('platform', loose(ctx.platform));
  for (const n of ['setState', 'setTitle', 'setIcon', 'setBadge', 'setTopInset', 'commitReplace', 'cancelReplace', 'cancelStaged', 'close', 'onOutside'] as const) m.set(n, loose(ctx[n], ctx));
  if (ctx.shared !== null) put(m, 'shared', ctx.shared, ['get', 'all', 'set', 'on']);
  // 'notify' 를 'notify.clear' 보다 먼저 — sandbox 가 이름 순서대로 함수에 clear 를 붙인다 (pluginFrame build)
  m.set('notify', loose(ctx.notify));
  m.set('notify.clear', loose(ctx.notify.clear));
  m.set('main.call', (iface, method, ...args) => mainCall(rec, iface, method, args));
  m.set('llm.experiment.chat', (input, opts) => chat(input as string, opts as LlmChatOptions | undefined));
  m.set('post', (message) => {
    for (const h of inst.hears) void Promise.resolve(h(message, { tabId: ctx.tabId, viewId, slot: ctx.slot, card: ctx.card })).catch(() => {});
  });
  m.set('onMessage', (cb) => {
    slot.hears.add(cb as Hear);
    return () => slot.hears.delete(cb as Hear);
  });
  const frame = new PluginFrame({
    kind: 'view', entry, code, calls: m,
    // state 는 탭의 반응형 값이라 그대로는 복제되지 않는다 — JSON 값이 계약이다
    values: () => ({ slot: ctx.slot, tabId: ctx.tabId, card: ctx.card, staged: ctx.staged, state: JSON.parse(JSON.stringify(state() ?? null)) as unknown, shared: ctx.shared === null ? null : {}, folder: { path: ctx.folder.path } }),
    chords: keybindingChords(), priority: priorityChords(), codeKeys: CODE_KEYS,
    onKey: (k) => runKeybinding(k),
    onFocus,
    onDown,
    ...(float ? { onSize: float.onSize, onDrag: float.onDrag, onDrop: float.onDrop, onHover: float.onHover } : {}),
  }, host, float?.max);
  inst.views.add(slot);
  void frame.gone.then(() => inst.views.delete(slot));
  return frame;
}

// ---- Developer: Check Plugin Sandbox — renderer 와 같은 iframe 에서 창·Tauri 에 닿는지 재 본다 (Tauri 실측용, ticket 3단계)

const PROBE = `export async function activate(api) {
  const r = ['origin ' + self.origin];
  try { void parent.document.title; r.push('parent OPEN'); } catch { r.push('parent blocked'); }
  r.push('Tauri globals ' + (window.__TAURI__ === undefined && window.__TAURI_INTERNALS__ === undefined && window.__TAURI_IPC__ === undefined ? 'absent' : 'PRESENT'));
  r.push('chrome.webview ' + (window.chrome && window.chrome.webview ? 'PRESENT' : 'absent'));
  for (const u of ['http://ipc.localhost/plugin%3Aapp%7Cversion', 'ipc://localhost/plugin%3Aapp%7Cversion']) {
    const name = u.slice(0, u.indexOf(':'));
    try {
      const res = await fetch(u, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });
      const body = (await res.text()).slice(0, 60);
      r.push(name + (res.ok ? ' IPC REACHED ' : ' IPC refused ') + res.status + ' ' + body);
    } catch (e) { r.push(name + ' IPC blocked'); }
  }
  // WebView2 는 Tauri 초기화 스크립트를 서브프레임에도 넣는다 (wry: for_main_frame_only 무시) — 주입된 IPC 함수는 invoke key 를 싣는다.
  // 그 함수로 해 없는 명령 둘을 두 길(사용자 지정 프로토콜, fetch 를 실패시켜 postMessage)로 보내 어느 쪽이든 실행되는지 본다.
  // 답이 이 iframe 으로 오면 여기서, postMessage 길의 답은 최상위 프레임의 runCallback 으로 가므로 창이 같은 id 로 받는다
  const T = window.__TAURI_INTERNALS__;
  if (T && typeof T.postMessage === 'function' && T.callbacks) {
    const seen = {};
    const send = (i) => {
      const tag = api.probeTags[i], ok = api.probeIds[2 * i], err = api.probeIds[2 * i + 1];
      T.callbacks.set(ok, () => { seen[tag] = 'REACHED'; });
      T.callbacks.set(err, (e) => { seen[tag] = 'refused ' + String((e && e.message) || e).slice(0, 50); });
      const emit = tag.startsWith('emit');
      try {
        T.postMessage({ cmd: emit ? 'plugin:event|emit' : 'boot_info', callback: ok, error: err, payload: emit ? { event: 'superlite-sandbox-probe', payload: tag } : {}, options: {} });
      } catch (e) { seen[tag] = 'blocked'; }
    };
    const pause = () => new Promise((res) => setTimeout(res, 1500));
    send(0); send(1);
    await pause();
    const f = window.fetch;
    window.fetch = () => Promise.reject(new TypeError('sandbox probe'));
    send(2); send(3);
    await pause();
    window.fetch = f;
    for (const t of api.probeTags) r.push(t + ' ' + (seen[t] || 'no reply'));
  } else if (T) {
    // 전역은 있는데 시험할 함수가 없다(Tauri 판이 바뀜) — 안전하다고 보지 않는다
    r.push('Tauri IPC UNTESTED (no postMessage or callbacks)');
  }
  await api.report(r.join(' · '));
}`;

/** 탐침이 Tauri 명령을 보내는 길 — PROBE 의 send(i) 순서 */
const PROBE_TAGS = ['emit/protocol', 'boot_info/protocol', 'emit/postMessage', 'boot_info/postMessage'];

async function checkSandbox(): Promise<void> {
  let out = '';
  // 최상위 프레임의 Tauri 콜백 표 — postMessage 길로 실행된 명령의 답은 여기 runCallback 으로 온다 (웹은 없음)
  const internals = window.self === window.top ? (window as { __TAURI_INTERNALS__?: { callbacks?: Map<number, (d: unknown) => void> } }).__TAURI_INTERNALS__ : undefined;
  const ids = [...crypto.getRandomValues(new Uint32Array(PROBE_TAGS.length * 2))];
  const atWindow: string[] = [];
  ids.forEach((id, i) => internals?.callbacks?.set(id, () => void atWindow.push(`${PROBE_TAGS[i >> 1]} ${i % 2 === 0 ? 'REACHED' : 'refused'}`)));
  let heard = false;
  const unlisten = await tauri?.event.listen('superlite-sandbox-probe', () => void (heard = true)).catch(() => undefined);
  const f = new PluginFrame({
    kind: 'renderer', entry: 'sandbox-check.js', code: PROBE, values: () => ({ probeIds: ids, probeTags: PROBE_TAGS }), chords: [], codeKeys: {},
    calls: new Map<string, Fn>([['report', (r) => void (out = String(r))]]),
  }, hiddenHost());
  try {
    await f.ready;
    await new Promise((res) => setTimeout(res, 1000));
    if (internals !== undefined) out += ` · window got ${atWindow.length === 0 ? 'nothing' : atWindow.join(', ')} · event ${heard ? 'HEARD' : 'not heard'}`;
    // 응답이 와도(refused) 명령이 돈 것은 아니다 — 실행·도달과 시험하지 못한 것만 경고. 전역이 있는 것(PRESENT)은 WebView2 의
    // 서브프레임 주입이라 그 자체로는 경고하지 않는다 — 명령이 거부되는지가 판정이다. protocol 꼬리표의 결과는 Tauri 스크립트가
    // 네트워크 단계 실패로 postMessage 로 다시 보낸 결과일 수도 있다 (판정에는 영향 없음)
    notify(/OPEN|REACHED|HEARD|UNTESTED/.test(out) ? 'warning' : 'info', `Plugin sandbox: ${out}`, undefined, { sticky: true });
  } catch (e) {
    notify('error', `Plugin sandbox check failed: ${errText(e)}`);
  } finally {
    void f.stop();
    unlisten?.();
    for (const id of ids) internals?.callbacks?.delete(id);
  }
}

let started = false;
/** host.ts 끝에서 한 번 */
export function initPluginRenderer(): void {
  if (started) return;
  started = true;
  const sig = (): string => plugins.list.map((r) => `${r.key}|${r.status}|${r.mainBad === true}|${mainStates.get(r.machine)?.plugins.some((p) => p.id === r.id) === true}`).join('\n');
  watch(sig, () => void sync());
  // 다시 로드하면 같은 키라도 레코드가 새로 생긴다
  watch(() => plugins.list, () => void sync());
  void sync();
  registerCommand({ id: 'developer.checkPluginSandbox', title: 'Developer: Check Plugin Sandbox', run: () => void checkSandbox() });
}
