// 플러그인 로더 + api 조립 (ticket plugin-core, decision/plugin-architecture B·C·D·설치). relay 머신의
// `config_dir()/plugins/<폴더>/` 와 설정의 개발 폴더(settings.plugins.devFolders)를 relay HTTP /plugins 로 열거해
// plugin.json 을 검증하고, main.js 를 /plugins/file 에서 동적 import 해 activate(api) 를 부른다. 앱·웹·원격 모두 사용자 PC
// 의 relay 를 거치므로 플러그인 코드는 늘 사용자 PC 의 프론트(이 문서)에서 돈다 — 격리 없음, 권한 분리 없음(사용자 결정
// 2026-09-23; permissions 키는 예약만). depends 위상 순서로 activate 하고 plugins.get(id) 가 반환값을 준다. activate 필터가
// 있는 플러그인은 코드를 로드하지 않고 waiting 으로 목록에만 둔다 (판정·깨우기는 plugin-event-bus). 개발 폴더가 있으면
// 2초마다 mtime 을 폴링해 바뀐 플러그인만 다시 import(?v=mtime) — relay 에 감시 라이브러리가 없다. api 는 공용 이름공간
// + 플러그인 id 로 닫은 storage 이고, 나머지 멤버는 각 모듈(verbs·pluginBus·pluginViews·pluginApps)이 아래 조립 지점(createApi) 한 곳에서 채운다
// (verbs 는 plugin-verbs 가 model/verbs.ts 로, views·sidebar·settings·commands·notify 의 카드 대상은 plugin-views 가 model/pluginViews.ts 로 채웠다). 타입은 repo 의 plugin-api/index.d.ts 가 원본이다.
import { reactive } from '@vue/reactivity';
import type { PluginApi, PluginFs, PluginEditor, PluginManifest, PluginModule, PluginViewCtx } from '../../../plugin-api';
import { createVerbsApi } from './verbs';
import { createAppsApi, createFolderApi, createServicesApi, platform } from './pluginApps';
import { checkSourceUpdates, type SourceRecord } from './pluginSources';
import { bindLoader, createEvents, emitEvent } from './pluginBus';
import { createCommandsApi, createSettingsApi, createSidebarApi, createViewsApi, notifyFromPlugin } from './pluginViews';
import { ctx } from './ctx';
import type { SessionCtx } from './session';
import { activeLeaf, openFile, openFileAt } from './editors';
import { showViewlet } from './workbench';
import { backendApiUrl } from './host';
import { errText, notify } from './notifications';
import { settings } from './settings';

export type PluginStatus = 'active' | 'waiting' | 'disabled' | 'error';

export interface PluginRecord {
  id: string;
  version: string;
  /** relay 머신의 폴더 절대 경로 — 파일 끝점의 키이자 설정 탭 표시 */
  dir: string;
  dev: boolean;
  manifest: PluginManifest;
  status: PluginStatus;
  /** error 사유 (매니페스트 오류·의존 실패·import·activate 예외) */
  error?: string;
  /** 폴더 mtime(ms) — 개발 폴더 폴링 비교용 */
  mtime: number;
  /** 외부 출처(GitHub 등) 설치본의 출처 기록 — 해석은 model/pluginSources (ticket plugin-github-install) */
  source?: SourceRecord;
}

/** 설정 탭이 그리는 목록 — 로드 순서(위상 순)대로 */
/** 동봉(내장) 플러그인 한 줄 — Plugins 뷰 Built-in 절. name 은 앱 옆 plugins/ 의 폴더 이름(설치·제거 키), 설치되면 같은
 * 이름으로 설치 폴더에 복사되어 list 에 보통 플러그인으로 나타난다 (ticket orchestration-plugin) */
export interface BundledRecord {
  name: string;
  id: string;
  version: string;
  dir: string;
  installed: boolean;
  /** plugin.json 파싱 실패 사유 */
  error?: string;
}

export const plugins = reactive({
  list: [] as PluginRecord[],
  bundled: [] as BundledRecord[],
  loading: false,
});

interface Loaded {
  mod: PluginModule;
  exports: unknown;
}
const loaded = new Map<string, Loaded>();

export function pluginsEnabled(): boolean {
  return backendApiUrl('/plugins') !== null;
}

interface IndexEntry {
  dir: string;
  manifest: string;
  mtime: number;
  dev: boolean;
  source: SourceRecord | null;
}

async function fetchIndex(): Promise<IndexEntry[]> {
  const url = backendApiUrl('/plugins', { dev: JSON.stringify(settings.plugins.devFolders) });
  if (url === null) return [];
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return (await res.json()) as IndexEntry[];
}

interface BundledEntry {
  name: string;
  dir: string;
  manifest: string;
  installed: boolean;
}

/** GET /plugins/bundled — 실패는 조용히 빈 목록 (동봉 폴더가 없는 개발 실행이 보통) */
async function fetchBundled(): Promise<BundledRecord[]> {
  const url = backendApiUrl('/plugins/bundled');
  if (url === null) return [];
  const res = await fetch(url);
  if (!res.ok) return [];
  return ((await res.json()) as BundledEntry[]).map((e) => {
    try {
      const m = parseManifest(e.manifest);
      return { name: e.name, id: m.id, version: m.version, dir: e.dir, installed: e.installed };
    } catch (err) {
      return { name: e.name, id: e.name, version: '', dir: e.dir, installed: e.installed, error: errText(err) };
    }
  });
}

/** POST /plugins/install|uninstall?name= 뒤 전체 재로드 — 설치본이 보통 플러그인으로 list 에 들어오거나 빠진다 */
export async function setBundledInstalled(name: string, on: boolean): Promise<void> {
  const url = backendApiUrl(on ? '/plugins/install' : '/plugins/uninstall', { name });
  if (url === null) return;
  const res = await fetch(url, { method: 'POST' });
  if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`); // 본문이 사유 문장 — 상태 코드는 붙이지 않는다 (출처 Update 실패와 같게)
  await loadPlugins();
}

/** 설치본 폴더 이름 — 설치·제거·업데이트의 키 (설치 폴더에서는 plugin.json id 와 같다) */
export function folderName(rec: PluginRecord): string {
  return rec.dir.split(/[\\/]/).pop() ?? rec.dir;
}

/** POST /plugins/uninstall?name= 뒤 재로드 — relay 는 동봉·외부 출처 설치본만 지운다 (ticket plugin-github-install). 실패는 throw */
export async function uninstallPlugin(name: string): Promise<void> {
  await setBundledInstalled(name, false);
}

function strList(v: unknown): string[] | null {
  return Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null;
}

/** 결정 D 의 키 일곱 — 필수 셋은 문자열, 선택은 모양만 검사. contributes 는 파싱만(적용 없음), permissions 는 읽지 않는다 */
function parseManifest(text: string): PluginManifest {
  const raw: unknown = JSON.parse(text);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('plugin.json must be an object');
  const r = raw as Record<string, unknown>;
  for (const k of ['id', 'version', 'main'] as const) {
    if (typeof r[k] !== 'string' || r[k] === '') throw new Error(`plugin.json: "${k}" must be a non-empty string`);
  }
  const id = r.id as string;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) throw new Error(`plugin.json: invalid id "${id}"`);
  const m: PluginManifest = { id, version: r.version as string, main: r.main as string };
  if (r.activate !== undefined) {
    const a = strList(r.activate);
    if (a === null) throw new Error('plugin.json: "activate" must be a string array');
    m.activate = a;
  }
  if (r.depends !== undefined) {
    const d = strList(r.depends);
    if (d === null) throw new Error('plugin.json: "depends" must be a string array');
    m.depends = d;
  }
  if (r.apps !== undefined) {
    if (!Array.isArray(r.apps)) throw new Error('plugin.json: "apps" must be an array');
    m.apps = r.apps as PluginManifest['apps'];
  }
  if (r.services !== undefined) {
    if (!Array.isArray(r.services)) throw new Error('plugin.json: "services" must be an array');
    m.services = r.services as PluginManifest['services'];
  }
  if (r.contributes !== undefined) {
    if (r.contributes === null || typeof r.contributes !== 'object') throw new Error('plugin.json: "contributes" must be an object');
    m.contributes = r.contributes as Record<string, unknown>;
  }
  return m;
}

/** depends 위상 정렬 (Kahn). 미설치·순환 의존은 그 플러그인만 error 로 빼고 나머지를 이어 간다 */
function orderByDepends(recs: PluginRecord[]): PluginRecord[] {
  const byId = new Map(recs.map((r) => [r.id, r]));
  const out: PluginRecord[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (r: PluginRecord, chain: string[]): boolean => {
    const st = state.get(r.id);
    if (st === 'done') return r.status !== 'error';
    if (st === 'visiting') {
      r.status = 'error';
      r.error = `circular depends: ${[...chain, r.id].join(' → ')}`;
      return false;
    }
    state.set(r.id, 'visiting');
    for (const dep of r.manifest.depends ?? []) {
      const d = byId.get(dep);
      if (d === undefined) {
        r.status = 'error';
        r.error = `depends on "${dep}" which is not installed`;
        break;
      }
      if (!visit(d, [...chain, r.id])) {
        if (r.status !== 'error') {
          r.status = 'error';
          r.error = `depends on "${dep}" which failed: ${d.error ?? 'circular'}`;
        }
        break;
      }
    }
    state.set(r.id, 'done');
    out.push(r);
    return r.status !== 'error';
  };
  for (const r of recs) visit(r, []);
  return out;
}

function fileUrl(rec: PluginRecord, rel: string): string {
  return backendApiUrl('/plugins/file', { dir: rec.dir, path: rel, v: String(rec.mtime) }) ?? '';
}

/** 플러그인 deactivate 때 불리는 훅 — 각 api 모듈이 그 플러그인의 등록(동사·구독·뷰)을 지운다. 한 자리에서 세 워커가 부딪히지
 *  않게 plugin.ts 는 이 훅 하나만 안다 (plugin-manager 2026-09-24) */
const deactivateHooks = new Set<(id: string) => void>();
export function onPluginDeactivate(fn: (id: string) => void): void {
  deactivateHooks.add(fn);
}

/** 동적 import + activate — waiting 플러그인을 필터로 깨우는 pluginBus.wakePlugins 도 부른다. 성공하면 plugin.activated 사건 */
export async function activateOne(rec: PluginRecord): Promise<void> {
  try {
    const mod = (await import(/* @vite-ignore */ fileUrl(rec, rec.manifest.main))) as PluginModule;
    if (typeof mod.activate !== 'function') throw new Error(`${rec.manifest.main} has no "activate" export`);
    const exports = await mod.activate(createApi(rec));
    loaded.set(rec.id, { mod, exports });
    rec.status = 'active';
    emitEvent({ kind: 'plugin.activated', id: rec.id });
  } catch (e) {
    rec.status = 'error';
    rec.error = errText(e);
  }
}

async function deactivateOne(id: string): Promise<void> {
  const l = loaded.get(id);
  if (l === undefined) return;
  loaded.delete(id);
  for (const fn of deactivateHooks) fn(id);
  try {
    await l.mod.deactivate?.();
  } catch (e) {
    notify('warning', `Plugin "${id}" deactivate failed: ${errText(e)}`);
  }
}

/** 전체 로드 — 부팅(설정 도착 뒤)·재로드 버튼. 이미 로드된 것은 deactivate 뒤 다시 import (ESM 캐시는 ?v= 로 가른다) */
export async function loadPlugins(): Promise<void> {
  if (!pluginsEnabled() || plugins.loading) return;
  plugins.loading = true;
  try {
    for (const id of [...loaded.keys()]) await deactivateOne(id);
    let index: IndexEntry[];
    try {
      index = await fetchIndex();
    } catch (e) {
      notify('warning', `Failed to list plugins: ${errText(e)}`);
      return;
    }
    const recs: PluginRecord[] = [];
    const seen = new Set<string>();
    for (const e of index) {
      let manifest: PluginManifest;
      try {
        manifest = parseManifest(e.manifest);
      } catch (err) {
        recs.push({ id: e.dir, version: '', dir: e.dir, dev: e.dev, manifest: { id: '', version: '', main: '' }, status: 'error', error: errText(err), mtime: e.mtime, ...(e.source ? { source: e.source } : {}) });
        continue;
      }
      const rec: PluginRecord = { id: manifest.id, version: manifest.version, dir: e.dir, dev: e.dev, manifest, status: 'active', mtime: e.mtime, ...(e.source ? { source: e.source } : {}) };
      if (seen.has(manifest.id)) {
        rec.status = 'error';
        rec.error = `duplicate id "${manifest.id}" (another folder already provides it)`;
      } else if (settings.plugins.disabled.includes(manifest.id)) {
        rec.status = 'disabled';
      } else if (manifest.activate !== undefined && manifest.activate.length > 0) {
        rec.status = 'waiting';
      }
      seen.add(manifest.id);
      recs.push(rec);
    }
    // rest 는 정렬 전에 갈라 둔다 — orderByDepends 가 의존 실패를 error 로 바꾸므로 뒤에 거르면 두 번 들어간다
    const rest = recs.filter((r) => r.status !== 'active');
    const ordered = orderByDepends(recs.filter((r) => r.status === 'active'));
    for (const r of ordered) if (r.status === 'active') await activateOne(r);
    plugins.list = [...ordered, ...rest];
    plugins.bundled = await fetchBundled();
    void checkSourceUpdates();
    // 오류는 한 건으로 묶어 알린다 — 플러그인마다 토스트를 내면 상한 3 에 밀려 무엇을 봐야 할지 모른다 (사용자 지적 2026-09-23).
    // 사유는 액티비티바 Plugins 뷰의 Errors 절에 있다
    const failed = plugins.list.filter((r) => r.status === 'error');
    if (failed.length > 0) {
      const names = failed.map((r) => (r.id === r.dir ? r.dir.split('/').pop() : r.id)).join(', ');
      notify('error', `${failed.length} plugin${failed.length > 1 ? 's' : ''} failed to load: ${names}.`, {
        label: 'Show Plugins',
        run: () => showViewlet('plugins'),
      });
    }
  } finally {
    plugins.loading = false;
  }
  scheduleDevPoll();
}

/** 켜고 끄기 — settings 갱신은 호출측(설정 탭)이 saveSettings 로. 끄면 다음 로드부터 제외 (지금 도는 것은 그대로) */
export function setPluginEnabled(id: string, on: boolean): void {
  const d = settings.plugins.disabled;
  if (on) settings.plugins.disabled = d.filter((x) => x !== id);
  else if (!d.includes(id)) settings.plugins.disabled = [...d, id];
}

// ---- 개발 폴더 폴링 — 개발 폴더가 있을 때만 2초. 바뀐 개발 플러그인이 있으면 전체 재로드 (depends 순서를 다시 세우는
// 가장 단순한 길 — 개발 중엔 플러그인 수가 적다)
const DEV_POLL_MS = 2000;
let devTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleDevPoll(): void {
  if (devTimer !== null) clearTimeout(devTimer);
  devTimer = null;
  if (settings.plugins.devFolders.length === 0) return;
  devTimer = setTimeout(async () => {
    devTimer = null;
    if (plugins.loading) return scheduleDevPoll();
    try {
      const index = await fetchIndex();
      const known = new Map(plugins.list.filter((r) => r.dev).map((r) => [r.dir, r.mtime]));
      const devNow = index.filter((e) => e.dev);
      const changed = devNow.length !== known.size || devNow.some((e) => known.get(e.dir) !== e.mtime);
      if (changed) {
        notify('info', 'Plugin dev folder changed — reloading plugins');
        await loadPlugins();
        return;
      }
    } catch {
      // 일시 실패는 다음 폴링에서
    }
    scheduleDevPoll();
  }, DEV_POLL_MS);
}

// ---- api 조립 — 각 모듈의 create*Api 를 여기서 한 번 모은다 (스텁 없음, plugin-apps 가 마지막 2026-09-24)

/** api.fs — at(세션 getter)의 백엔드 감싸기 */
const createFs = (at: () => SessionCtx): PluginFs => ({
  async read(path) {
    const r = await at().backend.readFile(path);
    if (r.unopenable !== undefined) throw new Error(`${path}: ${r.unopenable.kind === 'large' ? `too large (${r.unopenable.size} bytes)` : 'binary'}`);
    return r.content;
  },
  async write(path, text) {
    const r = await at().backend.writeFile(path, text);
    if (r.conflict) throw new Error(`${path}: write conflict`);
  },
  async stat(path) {
    const s = await at().backend.stat(path, { dir: true });
    return { kind: s.kind ?? 'file', size: s.size, etag: s.etag };
  },
  async readDir(path) {
    return (await at().backend.readDir(path)).map((e) => ({ name: e.name, path: e.path, kind: e.kind }));
  },
  search(query, opts) {
    return at().backend.search(query, opts);
  },
});

const editor: PluginEditor = {
  async open(path, opts) {
    if (opts?.line !== undefined) await openFileAt(path, opts.line);
    else await openFile(path);
  },
  active() {
    const t = activeLeaf();
    return t !== null && t.kind === 'file' ? t.path : null;
  },
  text(path) {
    return ctx().editors.editors.docs.get(path)?.content ?? null;
  },
};

export function createStorage(id: string): PluginApi['storage'] {
  const url = (): string | null => backendApiUrl('/plugin-storage', { id });
  async function readAll(): Promise<Record<string, unknown>> {
    const u = url();
    if (u === null) return {};
    const res = await fetch(u);
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    const p: unknown = JSON.parse(await res.text());
    return p !== null && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : {};
  }
  return {
    async get<T>(key: string): Promise<T | undefined> {
      return (await readAll())[key] as T | undefined;
    },
    async set(key, value) {
      const u = url();
      if (u === null) throw new Error('plugin storage is not available in this window');
      const all = await readAll();
      if (value === undefined) delete all[key];
      else all[key] = value;
      const res = await fetch(u, { method: 'PUT', body: `${JSON.stringify(all, null, 2)}\n` });
      if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    },
  };
}

/** api.proc (와이어 v31) — at(세션 getter) 백엔드의 procRun 감싸기. 원격 세션이면 원격 머신에서 돈다 */
const createProc = (at: () => SessionCtx): PluginApi['proc'] => ({
  async run(command, opts) {
    const be = at().backend;
    if (!be.procRun) throw new Error('이 세션의 백엔드는 명령 실행을 지원하지 않는다');
    return await be.procRun(command, opts?.cwd);
  },
});

/** 세션에 닿는 api 멤버 (ticket plugin-api-card-session, 사용자 확정 2026-10-09) — api.* 는 at = ctx(부를 때의 활성 세션),
 *  플러그인 뷰 ctx 의 것은 그 뷰의 세션 고정. 그 밖의 멤버(apps·events·editor 등)는 활성 세션 기준 그대로. services·folder 는
 *  레코드째 — activate 안에서 부르는 것이 보통인데 로더는 activate 가 끝난 뒤에야 plugins.list 를 채운다 */
type SessionApi = Pick<PluginViewCtx, 'fs' | 'proc' | 'services' | 'folder' | 'platform'>;
function sessionApi(rec: PluginRecord, at: () => SessionCtx): SessionApi {
  return { fs: createFs(at), proc: createProc(at), services: createServicesApi(rec, at), folder: createFolderApi(rec, at), platform: () => platform(at()) };
}

/** createApi 가 본 레코드 — 뷰 ctx 조립(viewSessionApi)이 쓴다. plugins.list 는 activate 뒤에야 차서 그 사이 mount 된 뷰가 못 찾는다 */
const records = new Map<string, PluginRecord>();

/** 플러그인 뷰 ctx 의 세션 묶음 — 탭·카드는 그 뷰의 세션(배경 세션이어도), 사이드바(session null)는 활성 세션 */
export function viewSessionApi(pluginId: string, session: SessionCtx | null): SessionApi {
  const rec = records.get(pluginId);
  if (rec === undefined) throw new Error(`plugin "${pluginId}" is not loaded`);
  return sessionApi(rec, session === null ? ctx : () => session);
}

function createApi(rec: PluginRecord): PluginApi {
  const id = rec.id;
  records.set(id, rec);
  return {
    plugins: { get: <T>(other: string) => loaded.get(other)?.exports as T | undefined },
    storage: createStorage(id),
    notify: (severity, message, action, opts) => notifyFromPlugin(id, severity, message, action, opts),
    ...sessionApi(rec, ctx),
    editor,
    events: createEvents(id),
    views: createViewsApi(id),
    sidebar: createSidebarApi(id),
    settings: createSettingsApi(id),
    verbs: createVerbsApi(id),
    apps: createAppsApi(id),
    commands: createCommandsApi(id),
  };
}

// 버스가 목록·깨우기·훅에 닿는 seam — 모듈 끝(모든 const 초기화 뒤)에서 붙인다. pluginBus 는 이 모듈을 import 하지 않는다 (순환 회피)
bindLoader({ list: () => plugins.list, activateOne, onPluginDeactivate });
