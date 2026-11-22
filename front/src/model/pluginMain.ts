/**
 * 새 방식 플러그인의 main (ticket plugin-main-renderer 2단계, 와이어 v43) — plugin.json `apiVersion` 2 인 workspace 플러그인의 main 은
 * 창이 아니라 세션 머신의 데몬이 node 하나에서 켠다 (backend/daemon/src/pluginhost.rs). 창이 맡는 것:
 * - 세션 연결마다 데몬의 mainPlugins 를 받아 머신별로 두고(mainStates), 그 머신의 main 레코드(plugin.ts rec.main)의 상태·사유를 맞춘다
 * - 매니페스트 settings 로 설정 탭의 절을 만든다 — 값은 그 머신에 (mainData). 다른 PC 가 바꾼 값도 mainSetting 으로 온다
 * - 데몬이 창에 보내는 내부 요청 — `$node`(node 설치를 relay 에 맡긴다)·`$notify`(main 의 알림, 와이어 v57)·`$iface`(main 이 부르는 공개 인터페이스)·
 *   `$fetch`(main 의 folder.fetch, 와이어 v45)
 * - 창의 플러그인이 공개한 인터페이스(api.expose)를 세션 연결마다 winIfaces 로 알린다 (ui 플러그인은 모든 데몬, workspace 는 그 머신의 데몬)
 * 모듈 최상위 부작용 없음 — initPluginMain 은 host.ts 끝에서 부른다 (plugin 모듈 순환, 메모 plugin-module-cycle-tdz)
 */
import { reactive, watch } from '@vue/reactivity';
import type { IfaceDecl, MainHostState, ThinBackend } from '../backend/types';
import type { PluginApi } from '../../../plugin-api';
import { machineOf, onPluginDeactivate, plugins, type PluginRecord } from './plugin';
import { activeSessionCtx, allSessionCtxs, sessionCtxOf, sessions } from './sessions';
import type { SessionCtx } from './session';
import { settingsSections, type PluginSettingsEntry } from './pluginViews';
import { clearFromPlugin, clearFromShell, noticeFromPlugin, noticeFromShell } from './notifyFeed';
import { resolvePluginNotifyOpts } from './notifyOptions';
import { fetchFolder, readNdjson } from './pluginApps';
import { backendApiUrl } from './host';
import { dismissNotification, errText, notify, notifyWithId } from './notifications';
import { openFile } from './editors';
import { settings } from './settings';
import { binClash } from './pluginBin';

/** 머신('' 는 이 PC) → 그 머신 데몬의 main 런타임 상태 */
export const mainStates = reactive(new Map<string, MainHostState>());

/** 그 머신에 붙은 세션 하나 — main 런타임을 다루는 요청을 보낼 연결 (활성 세션이 그 머신이면 그것) */
function sessionOn(machine: string): SessionCtx | null {
  const a = activeSessionCtx();
  if (a !== null && a.root !== null && machineOf(a) === machine) return a;
  return allSessionCtxs().find((c) => c.root !== null && machineOf(c) === machine) ?? null;
}

function backendOn(machine: string): ThinBackend {
  const be = sessionOn(machine)?.backend;
  if (!be?.mainList) throw new Error(machine === '' ? 'no session on this PC is open' : `no session on ${machine} is open`);
  return be;
}

// ---- 상태 → 레코드

/** 데몬 상태를 그 머신의 main 레코드에 비춘다 — 데몬을 아직 모르면 waiting + 사유 줄 */
function apply(): void {
  for (const rec of plugins.list) {
    if (!rec.main) continue;
    const st = mainStates.get(rec.machine);
    const p = st?.plugins.find((x) => x.id === rec.id);
    const node = st?.node;
    rec.mainBad = p?.bad === true;
    if (p === undefined) {
      rec.status = 'waiting';
      rec.error = undefined;
      rec.note = st === undefined ? (rec.machine === '' ? 'Main runs when a session on this PC is open' : 'Main state unknown') : 'Main not loaded — Restart Main';
      continue;
    }
    rec.status = p.status;
    // node 를 쓸 수 없어 실패했으면 그 사유(설치 실패·이 머신에서 돌지 않음)를 보인다
    const nodeWhy = (node?.state === 'failed' || node?.state === 'missing') && node.error ? `Node.js: ${node.error}` : undefined;
    rec.error = p.status === 'error' ? nodeWhy ?? p.error ?? 'main failed' : undefined;
    rec.note =
      node?.state === 'installing' ? `Installing Node.js on ${rec.machine || 'this PC'}…`
      : p.status === 'active' ? `Main running on ${rec.machine || 'this PC'}${node?.version ? ` (Node.js ${node.version})` : ''}`
      : p.status === 'waiting' ? 'Main starts on its first verb'
      : undefined;
  }
  // 같은 머신의 두 플러그인이 같은 명령을 선언하면 데몬은 둘 다 링크하지 않는다 — 상태가 다 정해진 뒤에 견준다 (ticket plugin-command-path)
  for (const rec of plugins.list) {
    if (rec.main) rec.note = binClash(plugins.list, rec) ?? rec.note;
  }
  syncSettings();
}

// ---- 설정 절 — 매니페스트 settings, 값은 그 머신

function syncSettings(): void {
  // 실행 중 오류(node 없음·activate 예외)에도 절은 둔다 — 값은 그 머신 파일이라 main 없이 고칠 수 있고, 설정이 모자라 실패한 main 은 여기서 고친다
  const mains = plugins.list.filter((r) => r.main && r.manifest.settings !== undefined && !r.mainBad);
  for (let i = settingsSections.length - 1; i >= 0; i--) {
    const e = settingsSections[i];
    if (e.store !== undefined && !mains.some((r) => r.key === e.key)) settingsSections.splice(i, 1);
  }
  for (const rec of mains) {
    if (settingsSections.some((e) => e.key === rec.key)) continue;
    const entry: PluginSettingsEntry = {
      pluginId: rec.id,
      key: rec.key,
      section: rec.manifest.settings!,
      values: {},
      loaded: false,
      store: { set: (k, v) => backendOn(rec.machine).mainData!(rec.id, 'settings', 'set', k, v).then(() => undefined) },
    };
    settingsSections.push(entry);
    void loadValues(rec);
  }
}

async function loadValues(rec: PluginRecord): Promise<void> {
  const entry = (): PluginSettingsEntry | undefined => settingsSections.find((e) => e.key === rec.key);
  try {
    const v = await backendOn(rec.machine).mainData!(rec.id, 'settings', 'all');
    const e = entry();
    if (e && v !== null && typeof v === 'object') e.values = v as Record<string, unknown>;
  } catch {
    // 그 머신의 세션이 아직 없다 — 붙으면 hook 이 다시 읽는다
  } finally {
    const e = entry();
    if (e) e.loaded = true;
  }
}

// ---- 세션 연결마다

const hooked = new WeakSet<ThinBackend>();

function hook(c: SessionCtx): void {
  const be = c.backend;
  if (hooked.has(be) || !be.onMainPlugins || c.root === null) return;
  hooked.add(be);
  // 머신은 이은 때 한 번 — root 가 있는 세션만 잇는다(빈 원격 세션은 root 가 채워진 뒤). 세션이 사라진 뒤 온 사건을 이 PC 것으로 오인하지 않게
  const m = machineOf(c);
  const machine = (): string => m;
  const take = (st: MainHostState): void => {
    mainStates.set(machine(), st);
    apply();
  };
  be.onMainPlugins(take);
  be.onMainSetting?.((id, key, value) => {
    const m = machine();
    for (const e of settingsSections) {
      if (e.store !== undefined && e.pluginId === id && plugins.list.some((r) => r.key === e.key && r.machine === m)) e.values = { ...e.values, [key]: value };
    }
    const rk = plugins.list.find((r) => r.main && r.id === id && r.machine === m)?.key;
    if (rk !== undefined) settingChanged(rk, key, value);
  });
  be.winIfaces?.(declsFor(machine()));
  be.mainList?.().then(take, () => {});
  for (const rec of plugins.list) if (rec.main && rec.machine === machine()) void loadValues(rec);
}

function hookAll(): void {
  for (const c of allSessionCtxs()) hook(c);
}

// ---- renderer 의 settings.onChange (3단계) — 같은 머신의 세션이 여럿이면 같은 사건이 연결마다 오므로 직전 값과 같으면 거른다

const settingHears = new Map<string, Set<(key: string, value: unknown) => void>>();
const settingLast = new Map<string, string>();

function settingChanged(recKey: string, key: string, value: unknown): void {
  const k = `${recKey}\n${key}`;
  const v = JSON.stringify(value ?? null);
  if (settingLast.get(k) === v) return;
  settingLast.set(k, v);
  for (const fn of settingHears.get(recKey) ?? []) fn(key, value);
}

/** 그 인스턴스(인스턴스 키)의 설정값 변경을 듣는다 — 반환은 해제 함수 */
export function onMainSettingChange(recKey: string, fn: (key: string, value: unknown) => void): () => void {
  const set = settingHears.get(recKey) ?? new Set();
  set.add(fn);
  settingHears.set(recKey, set);
  return () => set.delete(fn);
}

// ---- Plugins 뷰의 동작

/** 새 방식 플러그인 켜고 끄기 — 그 머신 단위 (그 머신에 붙은 모든 PC 에서, 사용자 결정 2026-10-16) */
export async function setMainEnabled(rec: PluginRecord, on: boolean): Promise<void> {
  mainStates.set(rec.machine, await backendOn(rec.machine).mainEnable!(rec.id, on));
  apply();
}

/** 제거 직전 — 그 머신 main 의 uninstall (와이어 v47, 사용자 결정 2026-10-17). 세션이 없거나 옛 데몬이거나 실패·시간 초과여도 제거는
 *  이어 간다 (정리를 못 한 것만 알린다) */
export async function uninstallMain(rec: PluginRecord): Promise<void> {
  if (!rec.main) return;
  try {
    await backendOn(rec.machine).mainUninstall?.(rec.id);
  } catch (e) {
    notify('warning', `${rec.id}: uninstall cleanup failed — ${errText(e)}`);
  }
}

/** 그 머신의 main 을 다시 훑고 새로 띄운다 (Restart Main — 그 머신의 main 전부) */
export async function restartMain(machine: string): Promise<void> {
  mainStates.set(machine, await backendOn(machine).mainReload!());
  apply();
}

/** 그 머신의 main 로그 파일을 편집기 탭으로 — 그 머신의 세션이 활성일 때 (파일은 그 머신에 있다) */
export async function openMainLog(machine: string): Promise<void> {
  const log = mainStates.get(machine)?.log;
  if (!log) throw new Error('the main log location is not known yet');
  if (machineOf(activeSessionCtx()) !== machine) throw new Error(`switch to a session on ${machine || 'this PC'} first — the log is on that machine`);
  await openFile(log);
}

/** 설치·제거·업데이트·개발 폴더 변경 뒤 — 그 머신에 main 레코드가 있었거나 생겼으면 데몬도 다시 훑게 한다 */
export function mainChanged(machine: string): void {
  const be = sessionOn(machine)?.backend;
  if (be?.mainReload) be.mainReload().then((st) => {
    mainStates.set(machine, st);
    apply();
  }, () => {});
}

// ---- 데몬의 내부 요청 ($ 로 시작 — 셸이 흉내 내지 못한다)

export async function handleMainRequest(ctx: SessionCtx, method: string, p: Record<string, unknown>): Promise<unknown> {
  switch (method) {
    // main 의 api.notify (ticket notify-options, 와이어 v57) — tmux 가 있고 이 창의 세션이면 그 카드의 알림(sl notify 와 같다), 아니면
    // 카드가 아닌 플러그인 알림. clear 면 비활성으로. 틀린 옵션은 throw — 데몬이 main 에 돌려준다
    case '$notify': {
      const plugin = String(p.plugin ?? '');
      const tmux = typeof p.tmux === 'string' ? p.tmux : null;
      const tab = sessions.list.find((t) => sessionCtxOf(t.id) === ctx);
      const clear = p.clear as { id?: unknown } | undefined;
      if (clear) {
        const id = typeof clear.id === 'string' ? clear.id : undefined;
        if (tab && tmux !== null) clearFromShell(tab, tmux, id);
        else clearFromPlugin(plugin, id);
        return null;
      }
      const opts = resolvePluginNotifyOpts(p.opts);
      const message = String(p.message ?? '');
      if (tab && tmux !== null) noticeFromShell(tab, ctx, tmux, opts, message);
      else noticeFromPlugin(plugin, opts, message);
      return null;
    }
    case '$iface':
      return callExposed(machineOf(ctx), String(p.caller ?? ''), String(p.iface ?? ''), String(p.method ?? ''), Array.isArray(p.args) ? p.args : []);
    case '$node':
      return installNode(machineOf(ctx), p);
    // main 의 folder.fetch (와이어 v45) — 창의 api.folder.fetch 와 같은 길(세션 머신이 직접, 안 되면 이 PC 경유)
    case '$fetch':
      return fetchFolder(machineOf(ctx), String(p.dir ?? ''), String(p.url ?? ''), String(p.sub ?? ''));
    default:
      throw new Error(`unknown request ${method}`);
  }
}

/** node 설치 — relay POST /runtime/node (원격이면 원격이 직접 받고, 못 받거나 "이 PC 를 거쳐 받기" 면 이 PC 가 받아 넘긴다) */
async function installNode(machine: string, p: Record<string, unknown>): Promise<null> {
  const q: Record<string, string> = {};
  for (const k of ['version', 'os', 'arch', 'dir', 'name']) q[k] = String(p[k] ?? '');
  if (machine !== '') {
    q.host = machine;
    if (settings.plugins.viaThisPc.includes(machine)) q.via = 'local';
  }
  const url = backendApiUrl('/runtime/node', q);
  if (url === null) throw new Error('this window cannot reach its relay to install Node.js');
  const where = machine || 'this PC';
  const id = notifyWithId('info', `Installing Node.js ${q.version} on ${where} for plugin mains…`, undefined, { sticky: true });
  try {
    await readNdjson(await fetch(url, { method: 'POST' }), () => {});
    notify('info', `Installed Node.js ${q.version} on ${where}.`);
    return null;
  } catch (e) {
    notify('error', `Installing Node.js on ${where} failed: ${errText(e)}`);
    throw e;
  } finally {
    dismissNotification(id);
  }
}

// ---- 공개 인터페이스 (api.expose)

interface Exposed {
  plugin: string;
  key: string;
  machine: string;
  ui: boolean;
  name: string;
  scope: 'all' | 'own';
  impl: Record<string, unknown>;
}
/** `<인스턴스 키>/<이름>` → 공개한 것 */
const exposed = new Map<string, Exposed>();

/** 그 머신의 데몬에 알릴 것 — ui 플러그인은 어디서나, workspace 는 그 머신의 인스턴스 것만 */
function declsFor(machine: string): IfaceDecl[] {
  return [...exposed.values()].filter((e) => e.ui || e.machine === machine).map((e) => ({ plugin: e.plugin, name: e.name, scope: e.scope }));
}

function pushIfaces(): void {
  for (const c of allSessionCtxs()) if (hooked.has(c.backend)) c.backend.winIfaces?.(declsFor(machineOf(c)));
}

async function callExposed(machine: string, caller: string, iface: string, method: string, args: unknown[]): Promise<unknown> {
  const e = [...exposed.values()].find((x) => `${x.plugin}/${x.name}` === iface && (x.ui || x.machine === machine));
  if (e === undefined || (e.scope === 'own' && e.plugin !== caller)) throw new Error(`interface "${iface}" is not exposed in this window`);
  // 공개한 객체(와 그 클래스)의 메서드만 — Object.prototype 의 것(constructor 등)은 아니다
  const fn = method in e.impl && !(method in Object.prototype) ? e.impl[method] : undefined;
  if (typeof fn !== 'function') throw new Error(`interface "${iface}" has no method "${method}"`);
  const r: unknown = await (fn as (...a: unknown[]) => unknown).apply(e.impl, args);
  return r === undefined ? null : r;
}

/** api.expose — 창의 플러그인이 main 이 부를 함수 묶음을 공개한다. 반환은 거두기 함수. 플러그인이 내려가면 함께 거둔다 */
export function createExpose(rec: PluginRecord): PluginApi['expose'] {
  return (name, impl, opts) => {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error(`invalid interface name "${name}"`);
    const scope = opts?.scope ?? 'all';
    const k = `${rec.key}/${name}`;
    exposed.set(k, { plugin: rec.id, key: rec.key, machine: rec.machine, ui: rec.type === 'ui', name, scope, impl: impl as Record<string, unknown> });
    pushIfaces();
    return () => {
      if (exposed.get(k)?.impl === impl) {
        exposed.delete(k);
        pushIfaces();
      }
    };
  };
}

// ---- 시작

let started = false;
/** host.ts 끝에서 한 번 — 세션이 생길 때마다 연결을 잇고, 목록이 바뀌면 상태를 다시 비춘다 */
export function initPluginMain(): void {
  if (started) return;
  started = true;
  onPluginDeactivate((key) => {
    let changed = false;
    for (const [k, e] of exposed) {
      if (e.key === key) {
        exposed.delete(k);
        changed = true;
      }
    }
    if (changed) pushIfaces();
  });
  watch(() => sessions.list.map((t) => `${t.id}|${t.root ?? ''}`).join('\n'), hookAll, { immediate: true });
  // 목록을 새로 만들 때마다 (다시 로드하면 같은 키라도 레코드가 새로 생겨 waiting 으로 돌아간다)
  watch(() => plugins.list, apply);
}
