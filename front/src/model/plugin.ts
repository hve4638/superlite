// 플러그인 로더 + api 조립 (ticket plugin-core, decision/plugin-architecture B·C·D·설치). relay 머신의
// `config_dir()/plugins/<폴더>/` 와 설정의 개발 폴더(settings.plugins.devFolders)를 relay HTTP /plugins 로 열거해
// plugin.json 을 검증하고, main.js 를 /plugins/file 에서 동적 import 해 activate(api) 를 부른다. 앱·웹·원격 모두 사용자 PC
// 의 relay 를 거치므로 플러그인 코드는 늘 사용자 PC 의 프론트(이 문서)에서 돈다 — 격리 없음, 권한 분리 없음(사용자 결정
// 2026-09-23; permissions 키는 예약만). depends 위상 순서로 activate 하고 plugins.get(id) 가 반환값을 준다. activate 필터가
// 있는 플러그인은 코드를 로드하지 않고 waiting 으로 목록에만 둔다 (판정·깨우기는 plugin-event-bus). 개발 폴더가 있으면
// 2초마다 mtime 을 폴링해 바뀐 플러그인만 다시 import(?v=mtime) — relay 에 감시 라이브러리가 없다. api 는 공용 이름공간
// + 플러그인 id 로 닫은 storage 이고, 나머지 멤버는 각 모듈(verbs·pluginBus·pluginViews·pluginApps)이 아래 조립 지점(createApi) 한 곳에서 채운다
// (verbs 는 plugin-verbs 가 model/verbs.ts 로, views·sidebar·settings·commands·notify 의 카드 대상은 plugin-views 가 model/pluginViews.ts 로 채웠다). 타입은 repo 의 plugin-api/index.d.ts 가 원본이다.
//
// 머신별 인스턴스 (ticket plugin-placement-local-remote, ws decision/plugin-architecture "플러그인 유형과 설치 위치"): 플러그인은 유형이
// 둘이다 — ui(이 PC 에 설치, 모든 세션)와 workspace(세션 머신에 설치, 그 머신의 세션에서만). 이 PC 의 설치본은 위처럼 로드하고, 창에
// 원격 세션이 있으면 그 머신의 설치 폴더(relay GET /plugins?host=)도 로드한다 — 같은 id 의 이 PC 판과 원격 판이 한 페이지에 함께 산다.
// 원격 인스턴스는 그 머신의 세션이 창에 하나라도 있는 동안 산다 (열린 세션 기준 — 배경 세션의 카드가 끊기지 않게). 인스턴스 키는
// 이 PC 는 id, 원격은 `id@host` 이고 등록부(뷰·사이드바·명령·동사·구독·설정)가 이 키로 나뉜다. 세션에서 켜지는 인스턴스는
// instanceKey(id, 세션의 머신) 하나 — 그 머신의 설치본이 이기고, 없으면 이 PC 의 ui 플러그인
import { reactive, watch } from '@vue/reactivity';
import type { PluginApi, PluginFs, PluginEditor, PluginManifest, PluginModule, PluginViewCtx } from '../../../plugin-api';
import { createVerbsApi } from './verbs';
import { createAppsApi, createFolderApi, createServicesApi, platform, readNdjson } from './pluginApps';
import { checkSourceUpdates, type SourceRecord } from './pluginSources';
import { versionStep } from './pluginVersion';
import { mainsReloadNeeded } from './pluginMainSig';
import { bindLoader, createEvents, emitEvent } from './pluginBus';
import { createCommandsApi, createSettingsApi, createSidebarApi, createViewsApi, notifyFromPlugin } from './pluginViews';
import { createExpose, mainChanged, uninstallMain } from './pluginMain';
import { activeCtx, ctx } from './ctx';
import type { SessionCtx } from './session';
import { remoteHost, sessionCtxOf, sessions } from './sessions';
import { activeLeaf, openFile, openFileAt } from './editors';
import { showViewlet } from './workbench';
import { subWindow } from './window';
import { backendApiUrl } from './host';
import { dismissNotification, errText, notify, notifyWithId } from './notifications';
import { settings } from './settings';
import { chat } from './llm';

export type PluginStatus = 'active' | 'waiting' | 'disabled' | 'error';
/** 플러그인 유형 (매니페스트 type) — ui 는 이 PC 에 설치하고 모든 세션, workspace 는 세션 머신에 설치하고 그 머신의 세션에서만 */
export type PluginType = 'ui' | 'workspace';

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
  /** 설치된 머신 — '' 는 이 PC(relay 머신), 아니면 원격의 ssh host (ticket plugin-placement-local-remote) */
  machine: string;
  /** 매니페스트 type, 없으면 apps·services 가 있을 때 workspace */
  type: PluginType;
  /** 인스턴스 키 — 이 PC 는 id, 원격은 `id@host`. 등록부와 loaded 의 키 */
  key: string;
  /** 새 방식(apiVersion 2) workspace 플러그인 — main 은 창이 아니라 세션 머신의 데몬이 켠다 (ticket plugin-main-renderer 2단계).
   *  창은 import 하지 않고, status·error 는 그 머신 데몬의 상태를 비춘다 (model/pluginMain) */
  main?: boolean;
  /** Plugins 뷰 둘째 줄의 상태 설명 (main 레코드 — 어디서 돌고 있는지·node 설치 중) */
  note?: string;
  /** main 레코드의 매니페스트를 데몬이 거부했다 (동사 이름 충돌·depends 고리) — 동사 목록·설정 절에서 뺀다 */
  mainBad?: boolean;
  /** renderer 를 켜지 못한 사유 (3단계, model/pluginRenderer) — Plugins 뷰에 */
  rendererError?: string;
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
  /** 이 PC 설치본이 설치 뒤 고쳐졌다 (기록이 없는 옛 설치본 포함, relay conf::bundled_modified) */
  modified: boolean;
  /** plugin.json 파싱 실패 사유 */
  error?: string;
}

export const plugins = reactive({
  list: [] as PluginRecord[],
  bundled: [] as BundledRecord[],
  /** 머신('' = 이 PC) → 폴더 이름 → 동봉판 버전 — 동봉판이 더 새것인데 고친 설치본이라 자동으로 덮지 않은 것. Plugins 뷰가 Update 를
   *  띄운다 (ticket bundled-plugin-update, refreshBundled) */
  bundledUpdates: {} as Record<string, Record<string, string>>,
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

/** host 가 있으면 그 원격의 설치 폴더 (개발 폴더는 이 PC 만) */
async function fetchIndex(host = ''): Promise<IndexEntry[]> {
  const url = backendApiUrl('/plugins', host === '' ? { dev: JSON.stringify(settings.plugins.devFolders) } : { host });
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
  modified: boolean;
}

/** 목록의 depends 중 없는 id 를 동봉 목록에서 찾아 설치 (ticket superlite-agent-skills — orchestration 을 설치하면 superlite-for-agents 도).
 *  동봉에 없는 의존은 그대로 둔다 (orderByDepends 가 error 로). 무언가 설치했으면 true */
async function installMissingDepends(index: IndexEntry[], host = ''): Promise<boolean> {
  const have = new Set<string>();
  const want = new Set<string>();
  for (const e of index) {
    try {
      const m = parseManifest(e.manifest);
      have.add(m.id);
      for (const d of m.depends ?? []) want.add(d);
    } catch {
      // 매니페스트 오류는 본 로드가 error 항목으로 남긴다
    }
  }
  const missing = [...want].filter((d) => !have.has(d));
  if (missing.length === 0) return false;
  const bundled = (await fetchBundled(host)).filter((b) => !b.installed && !b.error && missing.includes(b.id));
  for (const b of bundled) {
    // 원격 끝점은 update=1 만 받는다 — 없는 설치본도 그 길로 놓인다
    const url = backendApiUrl('/plugins/install', host === '' ? { name: b.name } : { name: b.name, update: '1', host });
    if (url === null) return false;
    const res = await fetch(url, { method: 'POST' });
    if (!res.ok) {
      notify('warning', `Failed to install plugin dependency "${b.id}"${host !== '' ? ` on ${host}` : ''}: ${(await res.text()) || `HTTP ${res.status}`}`);
      return false;
    }
  }
  return bundled.length > 0;
}

/** GET /plugins/bundled — 실패는 조용히 빈 목록 (동봉 폴더가 없는 개발 실행이 보통). host 가 있으면 installed·modified 는 그 원격의
 *  설치본 것이고, 원격 실패는 throw */
async function fetchBundled(host = ''): Promise<BundledRecord[]> {
  const url = backendApiUrl('/plugins/bundled', host === '' ? {} : { host });
  if (url === null) return [];
  const res = await fetch(url);
  if (!res.ok) {
    if (host === '') return [];
    throw new Error((await res.text()) || `HTTP ${res.status}`);
  }
  return ((await res.json()) as BundledEntry[]).map((e) => {
    try {
      const m = parseManifest(e.manifest);
      return { name: e.name, id: m.id, version: m.version, dir: e.dir, installed: e.installed, modified: e.modified };
    } catch (err) {
      return { name: e.name, id: e.name, version: '', dir: e.dir, installed: e.installed, modified: e.modified, error: errText(err) };
    }
  });
}

/** POST /plugins/install?name=&update=1 — 그 머신의 설치본을 동봉판으로 갈아 끼운다 (ticket bundled-plugin-update). 실패는 throw */
export async function replaceWithBundled(name: string, host: string): Promise<void> {
  const url = backendApiUrl('/plugins/install', { name, update: '1', ...(host === '' ? {} : { host }) });
  if (url === null) return;
  const res = await fetch(url, { method: 'POST' });
  if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`);
}

/** 동봉판이 설치본보다 새것인 그 머신의 동봉 설치본을 맞춘다 (ticket bundled-plugin-update, 사용자 결정 2026-10-25) — 고치지 않은 것은
 *  바로 덮고 한 건으로 알리고, 고친 것(기록 없는 옛 설치본 포함)은 plugins.bundledUpdates 에 올려 Plugins 뷰가 Update 를 띄운다(처음 찾을
 *  때만 알린다). 동봉판이 옛것이거나 같으면 그대로, 출처 기록이 있는 설치본·개발 폴더는 보지 않는다. 로드 전에 부른다 — 무언가 덮었으면
 *  true (호출측이 목록을 다시 읽는다). 원격은 대상이 있을 때만 그 원격에 고쳤는지를 묻는다 */
async function refreshBundled(index: IndexEntry[], host: string): Promise<boolean> {
  const stale: { name: string; id: string; from: string; to: string }[] = [];
  for (const e of index) {
    if (e.dev || e.source) continue;
    const name = e.dir.split(/[\\/]/).pop() ?? '';
    const b = plugins.bundled.find((x) => x.name === name && x.error === undefined);
    if (b === undefined) continue;
    try {
      const m = parseManifest(e.manifest);
      if (m.id === b.id && versionStep(m.version, b.version) === 'upgrade') stale.push({ name, id: b.id, from: m.version, to: b.version });
    } catch {
      // 매니페스트 오류는 본 로드가 error 항목으로 남긴다
    }
  }
  const pending: Record<string, string> = {};
  const done: string[] = [];
  if (stale.length > 0) {
    let state: BundledRecord[];
    try {
      state = host === '' ? plugins.bundled : await fetchBundled(host);
    } catch (e) {
      notify('warning', `Failed to check built-in plugins on ${host}: ${errText(e)}`);
      state = [];
    }
    for (const s of stale) {
      const b = state.find((x) => x.name === s.name);
      if (b === undefined) continue;
      if (b.modified) {
        pending[s.name] = s.to;
        continue;
      }
      try {
        await replaceWithBundled(s.name, host);
        done.push(`${s.id} ${s.from} → ${s.to}`);
      } catch (e) {
        notify('warning', `Failed to update built-in plugin ${s.id}${host !== '' ? ` on ${host}` : ''}: ${errText(e)}`);
      }
    }
  }
  const fresh = Object.keys(pending).filter((n) => !bundledNoticed.has(`${keyOf(n, host)} ${pending[n]}`));
  for (const n of fresh) bundledNoticed.add(`${keyOf(n, host)} ${pending[n]}`);
  plugins.bundledUpdates = { ...plugins.bundledUpdates, [host]: pending };
  const on = host !== '' ? ` on ${host}` : '';
  if (done.length > 0) notify('info', `Updated built-in plugin${done.length > 1 ? 's' : ''}${on}: ${done.join(', ')}.`);
  if (fresh.length > 0) {
    const ids = fresh.map((n) => stale.find((s) => s.name === n)!.id).join(', ');
    notify('info', `New built-in version available for ${ids}${on}. It was changed after it was installed, so update it from Plugins.`, subWindow ? undefined : {
      label: 'Show Plugins',
      run: () => showViewlet('plugins'),
    });
  }
  return done.length > 0;
}

/** 이 창에서 이미 알린 고친 동봉 설치본 — `<키> <동봉판 버전>` */
const bundledNoticed = new Set<string>();

/** 고친 동봉 설치본의 Update 대상 버전 (refreshBundled) — 없으면 null */
export function bundledUpdateOf(rec: PluginRecord): string | null {
  if (rec.dev || rec.source !== undefined) return null;
  return plugins.bundledUpdates[rec.machine]?.[folderName(rec)] ?? null;
}

/** POST /plugins/install|uninstall?name= 뒤 전체 재로드 — 설치본이 보통 플러그인으로 list 에 들어오거나 빠진다 */
export async function setBundledInstalled(name: string, on: boolean): Promise<void> {
  const url = backendApiUrl(on ? '/plugins/install' : '/plugins/uninstall', { name });
  if (url === null) return;
  const rec = on ? undefined : plugins.list.find((r) => r.machine === '' && folderName(r) === name);
  if (rec !== undefined) await uninstallMain(rec);
  const res = await fetch(url, { method: 'POST' });
  if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`); // 본문이 사유 문장 — 상태 코드는 붙이지 않는다 (출처 Update 실패와 같게)
  await loadPlugins();
}

/** 그 머신에 설치된 다른 플러그인 중 id 에 의존하는 것 — Plugins 뷰가 끄기·제거를 막는다 (사용자 결정 2026-10-17: 빠진 의존이
 *  동봉이면 installMissingDepends 가 곧바로 다시 설치해, 지워도 아무 일이 없는 것처럼 보인다) */
export function dependentsOf(id: string, machine: string): string[] {
  return plugins.list.filter((r) => r.machine === machine && r.id !== id && (r.manifest.depends ?? []).includes(id)).map((r) => r.id);
}

/** 설치본 폴더 이름 — 설치·제거·업데이트의 키 (설치 폴더에서는 plugin.json id 와 같다) */
export function folderName(rec: PluginRecord): string {
  return rec.dir.split(/[\\/]/).pop() ?? rec.dir;
}

/** POST /plugins/uninstall?name= 뒤 재로드 — relay 는 동봉·외부 출처 설치본만 지운다 (ticket plugin-github-install). 원격 설치본(rec.machine)은
 *  그 원격의 설치 폴더에서 지우고 그 머신만 다시 로드한다 (ticket plugin-placement-local-remote). 실패는 throw */
export async function uninstallPlugin(rec: PluginRecord): Promise<void> {
  if (rec.machine === '') return setBundledInstalled(folderName(rec), false);
  const url = backendApiUrl('/plugins/uninstall', { name: folderName(rec), host: rec.machine });
  if (url === null) return;
  await uninstallMain(rec);
  const res = await fetch(url, { method: 'POST' });
  if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`);
  await reloadMachine(rec.machine);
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
  // 새 방식 (ticket plugin-main-renderer 2단계) — main 은 세션 머신의 node 에서. 동사·설정은 매니페스트에 선언한다
  if (r.apiVersion !== undefined) {
    if (r.apiVersion !== 2) throw new Error(`plugin.json: unsupported "apiVersion" ${JSON.stringify(r.apiVersion)} (this superlite knows 2)`);
    if (r.type === 'ui') throw new Error('plugin.json: "apiVersion" 2 is for "type": "workspace" plugins');
    m.apiVersion = 2;
    if (r.verbs !== undefined) {
      if (!Array.isArray(r.verbs) || !r.verbs.every((v) => v !== null && typeof v === 'object' && typeof (v as { name?: unknown }).name === 'string')) {
        throw new Error('plugin.json: "verbs" must be an array of {name, …}');
      }
      m.verbs = r.verbs as PluginManifest['verbs'];
    }
    if (r.settings !== undefined) {
      const st = r.settings as { title?: unknown; items?: unknown } | null;
      if (st === null || typeof st !== 'object' || typeof st.title !== 'string' || !Array.isArray(st.items)) {
        throw new Error('plugin.json: "settings" must be {title, items: [...]}');
      }
      m.settings = r.settings as PluginManifest['settings'];
    }
    // 동사 ctx.env 로 갈 셸 env 이름 (ticket plugin-verb-env) — 데몬 pluginhost check 와 같은 규칙. Update·Install on <원격>·버전 바꾸기의 경고가 읽는다
    if (r.env !== undefined) {
      const e = strList(r.env);
      if (e === null || !e.every((n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n))) {
        throw new Error('plugin.json: "env" must be an array of environment variable names (letters, digits, \'_\'; no wildcards)');
      }
      m.env = e;
    }
    // 터미널·서비스 카드 PATH 의 명령 (ticket plugin-command-path) — 데몬 pluginhost check 와 같은 규칙. 설치 때의 이름 겹침은 pluginBin 이 본다
    if (r.bin !== undefined) {
      const b = r.bin as Record<string, unknown> | null;
      if (b === null || typeof b !== 'object' || Array.isArray(b)) throw new Error('plugin.json: "bin" must be an object of {command name: relative path}');
      for (const [name, rel] of Object.entries(b)) {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name === 'superlite' || name === 'sl') {
          throw new Error(`plugin.json: invalid bin name "${name}" (letters, digits, '.', '_', '-'; not superlite or sl)`);
        }
        if (typeof rel !== 'string' || rel === '' || /^([\\/]|[A-Za-z]:)/.test(rel) || rel.split(/[\\/]/).includes('..')) {
          throw new Error(`plugin.json: bin "${name}" must be a relative path inside the plugin folder`);
        }
      }
      m.bin = b as Record<string, string>;
    }
    // 3단계 — renderer 는 창의 sandbox iframe 하나, 화면은 뷰마다 진입 파일 (model/pluginRenderer)
    if (r.renderer !== undefined) {
      if (typeof r.renderer !== 'string' || r.renderer === '') throw new Error('plugin.json: "renderer" must be a non-empty string');
      m.renderer = r.renderer;
    }
    if (r.views !== undefined) {
      const ok = (v: unknown): boolean => {
        const x = v as Record<string, unknown> | null;
        return x !== null && typeof x === 'object' && typeof x.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(x.id) && typeof x.entry === 'string' && x.entry !== ''
          && (x.files === undefined || strList(x.files) !== null);
      };
      if (!Array.isArray(r.views) || !r.views.every(ok)) throw new Error('plugin.json: "views" must be an array of {id, entry, title?, icon?, files?}');
      m.views = r.views as PluginManifest['views'];
    }
  }
  if (r.type !== undefined) {
    if (r.type !== 'ui' && r.type !== 'workspace') throw new Error('plugin.json: "type" must be "ui" or "workspace"');
    if (r.type === 'ui' && ((m.apps?.length ?? 0) > 0 || (m.services?.length ?? 0) > 0)) {
      throw new Error('plugin.json: a "ui" plugin cannot have apps or services — use "type": "workspace"');
    }
    m.type = r.type;
  }
  return m;
}

/** 매니페스트의 유형 — type 이 없으면 apps·services 가 있을 때 workspace (기존 plugin.json 은 고치지 않아도 된다) */
export function typeOf(m: PluginManifest): PluginType {
  return m.type ?? (m.apiVersion !== undefined || (m.apps?.length ?? 0) > 0 || (m.services?.length ?? 0) > 0 ? 'workspace' : 'ui');
}

/** depends 위상 정렬 (Kahn). 미설치·순환 의존은 그 플러그인만 error 로 빼고 나머지를 이어 간다. given 은 이미 로드된 다른 머신의
 *  인스턴스 (원격 머신의 플러그인이 기댈 수 있는 이 PC 의 ui 플러그인) — 끝난 것으로 본다 */
function orderByDepends(recs: PluginRecord[], given: PluginRecord[] = []): PluginRecord[] {
  const byId = new Map([...given, ...recs].map((r) => [r.id, r]));
  const out: PluginRecord[] = [];
  const state = new Map<string, 'visiting' | 'done'>(given.map((g) => [g.id, 'done']));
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
  return backendApiUrl('/plugins/file', { dir: rec.dir, path: rel, v: String(rec.mtime), ...(rec.machine !== '' ? { host: rec.machine } : {}) }) ?? '';
}

/** 플러그인 폴더 안 파일 하나의 원문 — sandbox iframe 에 넘길 진입 파일 (relay 가 폴더 밖 경로를 거부한다) */
export async function fileText(rec: PluginRecord, rel: string): Promise<string> {
  const res = await fetch(fileUrl(rec, rel));
  if (!res.ok) throw new Error(`${rel}: ${res.status === 404 ? 'not found' : `${res.status} ${await res.text()}`}`);
  return await res.text();
}

// ---- 머신별 인스턴스 (ticket plugin-placement-local-remote)

/** 인스턴스 키 → id·머신·유형. 반응형 — 뷰 슬롯·사이드바가 원격 설치본의 도착과 세션 전환을 지켜본다. 레코드를 만들 때(activate 전)
 *  넣고 머신을 내릴 때 뺀다 */
const instances = reactive(new Map<string, { id: string; machine: string; type: PluginType }>());

export function keyOf(id: string, machine: string): string {
  return machine === '' ? id : `${id}@${machine}`;
}

/** 그 머신의 세션에서 켜지는 id 의 인스턴스 키 — 그 머신의 설치본이 이기고, 없으면 이 PC 의 ui 플러그인. 없으면 null */
export function instanceKey(id: string, machine: string): string | null {
  const own = keyOf(id, machine);
  if (instances.has(own)) return own;
  return machine !== '' && instances.get(id)?.type === 'ui' ? id : null;
}

/** 세션의 머신 — '' 는 이 PC, 원격 세션이면 ssh host. 탭 root 는 뒤에 채워지기도 해서(빈 root 세션) 탭을 본다 */
export function machineOf(s: SessionCtx | null): string {
  if (s === null) return '';
  return remoteHost(sessions.list.find((t) => sessionCtxOf(t.id) === s)?.root ?? '') ?? '';
}

/** 활성 세션의 머신 (반응형 — activeCtx·sessions 를 읽는다) */
export function activeMachine(): string {
  return machineOf(activeCtx.value);
}

/** 그 인스턴스 키가 세션 s 에서 켜지는가 */
export function inScope(key: string, s: SessionCtx | null): boolean {
  const i = instances.get(key);
  return i !== undefined && instanceKey(i.id, machineOf(s)) === key;
}

/** 이 창에서 그 인스턴스가 켜지는 세션들 (세션 탭 순) */
export function scopeSessions(key: string): SessionCtx[] {
  return sessions.list.map((t) => sessionCtxOf(t.id)).filter((c): c is SessionCtx => c !== null && inScope(key, c));
}

/** 인스턴스가 api.* 로 쓰는 세션 — 활성 세션이 그 인스턴스의 범위면 활성 세션, 아니면(workspace) 이 창에 있는 그 머신의 세션.
 *  없으면 throw. ui 플러그인은 활성 세션 그대로 (설치된 플러그인 호환) */
export function sessionFor(rec: PluginRecord): SessionCtx {
  const a = ctx();
  if (rec.type === 'ui' || inScope(rec.key, a)) return a;
  const s = scopeSessions(rec.key)[0];
  if (s === undefined) throw new Error(`plugin "${rec.id}" is not active in any open session${rec.machine !== '' ? ` of ${rec.machine}` : ' on this PC'}`);
  return s;
}

/** 인스턴스 키의 레코드 — createApi 가 본 것 (plugins.list 는 activate 뒤에야 찬다) */
export function recordOf(key: string): PluginRecord | undefined {
  return records.get(key);
}

/** 플러그인 deactivate 때 불리는 훅 — 각 api 모듈이 그 플러그인의 등록(동사·구독·뷰)을 지운다. 한 자리에서 세 워커가 부딪히지
 *  않게 plugin.ts 는 이 훅 하나만 안다 (plugin-manager 2026-09-24) */
const deactivateHooks = new Set<(id: string) => void>();
export function onPluginDeactivate(fn: (id: string) => void): void {
  deactivateHooks.add(fn);
}

/** 그 인스턴스의 등록(뷰·사이드바·명령·구독·공개 인터페이스)을 지운다 — renderer 가 내려갈 때 (model/pluginRenderer) */
export function dropRegistrations(key: string): void {
  for (const fn of deactivateHooks) fn(key);
}

/** 동적 import + activate — waiting 플러그인을 필터로 깨우는 pluginBus.wakePlugins 도 부른다. 성공하면 plugin.activated 사건 */
export async function activateOne(rec: PluginRecord): Promise<void> {
  try {
    const mod = (await import(/* @vite-ignore */ fileUrl(rec, rec.manifest.main))) as PluginModule;
    if (typeof mod.activate !== 'function') throw new Error(`${rec.manifest.main} has no "activate" export`);
    const exports = await mod.activate(createApi(rec));
    loaded.set(rec.key, { mod, exports });
    rec.status = 'active';
    emitEvent({ kind: 'plugin.activated', id: rec.id });
  } catch (e) {
    rec.status = 'error';
    rec.error = errText(e);
  }
}

/** key 는 인스턴스 키 — 훅도 인스턴스 키로 불린다 (등록부가 그 키로 나뉜다) */
async function deactivateOne(key: string): Promise<void> {
  const l = loaded.get(key);
  if (l === undefined) return;
  loaded.delete(key);
  records.delete(key);
  for (const fn of deactivateHooks) fn(key);
  try {
    await l.mod.deactivate?.();
  } catch (e) {
    notify('warning', `Plugin "${key}" deactivate failed: ${errText(e)}`);
  }
}

/** 목록 항목 → 레코드 (머신별). 같은 머신 안의 id 중복·꺼짐·지연 활성화를 가른다. 원격 머신에 ui 플러그인이 있으면 error — ui 는 이 PC 에
 *  설치한다. instances 에 넣는다 */
function recordsOf(index: IndexEntry[], machine: string): PluginRecord[] {
  const recs: PluginRecord[] = [];
  const seen = new Set<string>();
  for (const e of index) {
    const base = { dir: e.dir, dev: e.dev, mtime: e.mtime, machine, ...(e.source ? { source: e.source } : {}) };
    let manifest: PluginManifest;
    try {
      manifest = parseManifest(e.manifest);
    } catch (err) {
      // id 를 폴더 경로로 둔다 — Plugins 뷰가 id === dir 로 매니페스트 오류 행을 알아본다 (켜고 끄기 없음)
      recs.push({ ...base, id: e.dir, version: '', manifest: { id: '', version: '', main: '' }, status: 'error', error: errText(err), type: 'ui', key: keyOf(`?${e.dir}`, machine) });
      continue;
    }
    const type = typeOf(manifest);
    const rec: PluginRecord = { ...base, id: manifest.id, version: manifest.version, manifest, status: 'active', type, key: keyOf(manifest.id, machine) };
    if (seen.has(manifest.id)) {
      rec.status = 'error';
      rec.error = `duplicate id "${manifest.id}" (another folder already provides it)`;
      rec.key = keyOf(`?${e.dir}`, machine);
    } else if (machine !== '' && type === 'ui') {
      rec.status = 'error';
      rec.error = `"${manifest.id}" is a ui plugin — ui plugins are installed on this PC, not on a remote machine`;
    } else if (manifest.apiVersion !== undefined) {
      // main 은 세션 머신에서 돈다 — 창은 import 하지 않는다. 켜고 끄기도 그 머신 단위라 이 PC 의 끄기 목록을 보지 않는다
      rec.main = true;
      rec.status = 'waiting';
    } else if (settings.plugins.disabled.includes(manifest.id)) {
      rec.status = 'disabled';
    } else if (manifest.activate !== undefined && manifest.activate.length > 0) {
      rec.status = 'waiting';
    }
    seen.add(manifest.id);
    recs.push(rec);
    // 여기서 error 인 것(중복·원격의 ui)은 인스턴스가 아니다 — 이 PC 의 같은 id 를 가리지 않게
    if (rec.status !== 'error') instances.set(rec.key, { id: rec.id, machine, type });
  }
  return recs;
}

/** 머신 → 그 머신 main 레코드의 서명 (id·폴더·mtime). 다시 로드했을 때 바뀌었으면 그 머신의 데몬도 다시 훑게 한다 (pluginMain.mainChanged —
 *  첫 로드는 데몬이 기동 때 스스로 훑으므로 부르지 않는다. 창을 열 때마다 main 을 다시 띄우면 다른 PC 의 main 도 끊긴다). 첫 로드라도
 *  replaced(그 로드가 동봉판으로 덮었다)면 다시 띄운다 — 데몬이 기동 때 띄운 것은 옛 판이다 (pluginMainSig.mainsReloadNeeded) */
const mainSig = new Map<string, string>();
function noteMains(machine: string, replaced: boolean): void {
  const sig = plugins.list.filter((r) => r.main && r.machine === machine).map((r) => `${r.id}|${r.dir}|${r.mtime}`).sort().join('\n');
  const prev = mainSig.get(machine);
  mainSig.set(machine, sig);
  if (mainsReloadNeeded(prev, sig, replaced)) mainChanged(machine);
}

/** 오류를 한 건으로 묶어 알린다 — 플러그인마다 토스트를 내면 상한 3 에 밀려 무엇을 봐야 할지 모른다 (사용자 지적 2026-09-23).
 *  사유는 액티비티바 Plugins 뷰의 Errors 절에 있다 */
function notifyFailed(recs: PluginRecord[], machine: string): void {
  const failed = recs.filter((r) => r.status === 'error');
  if (failed.length === 0) return;
  const names = failed.map((r) => (r.id === r.dir ? r.dir.split(/[\\/]/).pop() : r.id)).join(', ');
  // 서브 창엔 사이드바가 없어 Show Plugins 를 달지 않는다 (ticket sub-window-sidebar-remove)
  notify('error', `${failed.length} plugin${failed.length > 1 ? 's' : ''} failed to load${machine !== '' ? ` on ${machine}` : ''}: ${names}.`, subWindow ? undefined : {
    label: 'Show Plugins',
    run: () => showViewlet('plugins'),
  });
}

/** 전체 로드 — 부팅(설정 도착 뒤)·재로드 버튼. 이미 로드된 것은 deactivate 뒤 다시 import (ESM 캐시는 ?v= 로 가른다). 이 PC 의
 *  설치본 다음에 창에 세션이 있는 원격 머신의 설치본을 로드한다 */
export async function loadPlugins(): Promise<void> {
  if (!pluginsEnabled() || plugins.loading) return;
  plugins.loading = true;
  try {
    for (const k of [...loaded.keys()]) await deactivateOne(k);
    instances.clear();
    machines.clear();
    let index: IndexEntry[];
    let replaced: boolean;
    try {
      index = await fetchIndex();
      plugins.bundled = await fetchBundled();
      replaced = await refreshBundled(index, '');
      if (replaced) index = await fetchIndex();
      // 의존 자동 설치 — 동봉판 갱신 뒤에 (새 판이 의존을 더했을 수 있다). 설치마다 목록이 하나씩 늘어 끝난다 (실패는 false)
      while (await installMissingDepends(index)) index = await fetchIndex();
    } catch (e) {
      notify('warning', `Failed to list plugins: ${errText(e)}`);
      return;
    }
    const recs = recordsOf(index, '');
    // rest 는 정렬 전에 갈라 둔다 — orderByDepends 가 의존 실패를 error 로 바꾸므로 뒤에 거르면 두 번 들어간다
    const rest = recs.filter((r) => r.status !== 'active');
    const ordered = orderByDepends(recs.filter((r) => r.status === 'active'));
    for (const r of ordered) if (r.status === 'active') await activateOne(r);
    plugins.list = [...ordered, ...rest];
    plugins.bundled = await fetchBundled();
    noteMains('', replaced);
    notifyFailed(plugins.list, '');
    for (const host of sessionMachines()) await loadMachine(host, true);
    void checkSourceUpdates();
  } finally {
    plugins.loading = false;
  }
  scheduleDevPoll();
  watchMachines();
  void syncMachines(); // 로드하는 사이 세션이 바뀌었으면
}

// ---- 원격 머신의 설치본 — 창에 그 머신의 세션이 생기면 로드하고, 마지막 세션이 닫히면 내린다

/** 로드한(또는 로드를 시도한) 원격 머신 */
const machines = new Set<string>();

/** 창의 세션들이 붙은 원격 머신 — 그 세션이 한 번이라도 attach 된 머신만. 목록 조회는 relay 가 따로 띄우는 ssh 라, 접속 전에는
 *  비밀번호를 묻는 서버에서 실패한다 — 접속 때 받은 비밀번호를 relay 가 기억해 그 뒤 조회에 쓴다 (ticket ssh-password-prompt) */
function sessionMachines(): string[] {
  const hosts = sessions.list.filter((t) => sessionCtxOf(t.id)?.watch.connection.attached).map((t) => remoteHost(t.root ?? ''));
  return [...new Set(hosts.filter((h): h is string => h !== null))];
}

/** 원격 머신 하나 — 목록 실패는 경고 한 건 (원격이 닿지 않으면 그 머신의 플러그인은 없다). announce 면 그 원격에 없는 이 PC 의
 *  workspace 플러그인을 알린다 (세션이 처음 생겼을 때 — 설치·제거 뒤 다시 로드할 때는 알리지 않는다) */
async function loadMachine(host: string, announce: boolean): Promise<void> {
  machines.add(host);
  let index: IndexEntry[];
  let replaced: boolean;
  try {
    index = await fetchIndex(host);
    replaced = await refreshBundled(index, host);
    if (replaced) index = await fetchIndex(host);
    while (await installMissingDepends(index, host)) index = await fetchIndex(host);
  } catch (e) {
    notify('warning', `Failed to list plugins on ${host}: ${errText(e)}`);
    return;
  }
  const recs = recordsOf(index, host);
  const rest = recs.filter((r) => r.status !== 'active');
  // 이 PC 의 ui 플러그인은 원격 머신의 플러그인이 기댈 수 있다 (같은 id 가 그 원격에 있으면 원격 것이 이긴다)
  const given = plugins.list.filter((r) => r.machine === '' && r.type === 'ui' && !recs.some((x) => x.id === r.id));
  const ordered = orderByDepends(recs.filter((r) => r.status === 'active'), given);
  for (const r of ordered) if (r.status === 'active') await activateOne(r);
  plugins.list = [...plugins.list.filter((r) => r.machine !== host), ...ordered, ...rest];
  noteMains(host, replaced);
  notifyFailed(recs, host);
  notifyMissing(host, announce);
}

async function unloadMachine(host: string): Promise<void> {
  machines.delete(host);
  for (const r of plugins.list.filter((x) => x.machine === host)) {
    await deactivateOne(r.key);
    instances.delete(r.key);
  }
  plugins.list = plugins.list.filter((r) => r.machine !== host);
}

/** 원격 머신 하나만 다시 로드 — 원격 설치·제거·업데이트 뒤 (ticket plugin-placement-local-remote). 다른 로드가 도는 중이면 끝나기를 기다린다 */
export async function reloadMachine(host: string): Promise<void> {
  while (plugins.loading) await new Promise((r) => setTimeout(r, 100));
  plugins.loading = true;
  try {
    await unloadMachine(host);
    if (sessionMachines().includes(host)) await loadMachine(host, false);
    void checkSourceUpdates(undefined, host);
  } finally {
    plugins.loading = false;
  }
  void syncMachines();
}

/** 창의 세션이 붙은 머신과 로드한 머신을 맞춘다 — 로드 중이면 끝난 뒤 (loadPlugins·reloadMachine 끝이 다시 부른다) */
async function syncMachines(): Promise<void> {
  if (plugins.loading || !pluginsEnabled()) return;
  const want = sessionMachines();
  const add = want.filter((h) => !machines.has(h));
  const drop = [...machines].filter((h) => !want.includes(h));
  if (add.length === 0 && drop.length === 0) return;
  plugins.loading = true;
  try {
    for (const h of drop) await unloadMachine(h);
    for (const h of add) await loadMachine(h, true);
    for (const h of add) void checkSourceUpdates(undefined, h);
  } finally {
    plugins.loading = false;
  }
  void syncMachines(); // 그사이 세션이 더 바뀌었으면
}

let machinesWatched = false;
function watchMachines(): void {
  if (machinesWatched) return;
  machinesWatched = true;
  watch(() => sessionMachines().join('\n'), () => void syncMachines());
  void syncMachines();
}

/** 원격 세션에 처음 들어갈 때(announce) — 이 PC 에만 있고 켜져 있는 workspace 플러그인이 그 원격에 없으면 알림 한 건 + Install on
 *  <원격> (사용자 요청 2026-10-14). 자동 설치는 하지 않는다 — 원격은 여러 PC 가 함께 쓰는 자리다. 다시 로드했을 때 빠진 것이 없으면
 *  (어느 길로든 설치했으면) 띄웠던 알림을 거둔다 */
function notifyMissing(host: string, announce: boolean): void {
  const missing = plugins.list.filter((r) => r.machine === '' && r.type === 'workspace' && r.status !== 'disabled' && r.status !== 'error' && !instances.has(keyOf(r.id, host)));
  if (missing.length === 0) {
    const n = missingNotice.get(host);
    if (n !== undefined) dismissNotification(n);
    missingNotice.delete(host);
    return;
  }
  if (!announce) return;
  const names = missing.map((r) => r.id).join(', ');
  const id = notifyWithId('info', `${missing.length === 1 ? `${names} is` : `${missing.length} plugins (${names}) are`} not installed on ${host}.`, {
    label: `Install on ${host}`,
    run: () => void copyToRemote(missing, host),
  });
  missingNotice.set(host, id);
}

/** 원격마다 띄운 "이 PC 에만 있음" 알림 id — notifyMissing 이 빠진 것이 없어진 것을 보면 거둔다 */
const missingNotice = new Map<string, number>();

/** 이 PC 의 설치본을 원격에 복사한다 (Install on <원격>, relay POST /plugins/copy — 출처 설치본은 소스와 기록만). 끝나면 그 머신을
 *  다시 로드한다. 진행 문장은 progress 로. 실패는 알림 (여럿이면 이어서) */
export async function copyToRemote(recs: PluginRecord[], host: string, progress: (text: string) => void = () => {}): Promise<void> {
  let ok = 0;
  for (const rec of recs) {
    const url = backendApiUrl('/plugins/copy', { host, dir: rec.dir });
    if (url === null) return;
    try {
      progress(`Installing ${rec.id} on ${host}…`);
      await readNdjson<{ phase: string; done: number; total: number }, { id: string }>(await fetch(url, { method: 'POST' }), (p) => {
        if (p.phase === 'upload' && p.total > 0) progress(`Installing ${rec.id} on ${host}… ${Math.floor((p.done / p.total) * 100)}%`);
      });
      ok++;
    } catch (e) {
      notify('error', `Install ${rec.id} on ${host} failed: ${errText(e)}`);
    }
  }
  progress('');
  if (ok > 0) {
    await reloadMachine(host);
    notify('info', `Installed ${recs.length === 1 ? recs[0].id : `${ok} plugins`} on ${host}.`);
  }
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
  return { fs: createFs(at), proc: createProc(at), services: createServicesApi(rec, at), folder: createFolderApi(rec), platform: () => platform(at()) };
}

/** createApi 가 본 레코드 (인스턴스 키) — 뷰 ctx 조립(viewSessionApi)이 쓴다. plugins.list 는 activate 뒤에야 차서 그 사이 mount 된 뷰가 못 찾는다 */
const records = new Map<string, PluginRecord>();

/** 플러그인 뷰 ctx 의 세션 묶음 — 탭·카드는 그 뷰의 세션(배경 세션이어도), 사이드바(session null)는 활성 세션. 인스턴스는 그 세션의
 *  머신에서 켜지는 것 (ticket plugin-placement-local-remote) */
export function viewSessionApi(pluginId: string, session: SessionCtx | null): SessionApi {
  const key = instanceKey(pluginId, machineOf(session ?? activeCtx.value));
  const rec = key === null ? undefined : records.get(key);
  if (rec === undefined) throw new Error(`plugin "${pluginId}" is not loaded`);
  return sessionApi(rec, session === null ? () => sessionFor(rec) : () => session);
}

export function createApi(rec: PluginRecord): PluginApi {
  const id = rec.id;
  records.set(rec.key, rec);
  return {
    // depends 는 같은 머신의 것, 없으면 이 PC 의 ui 플러그인
    plugins: { get: <T>(other: string) => loaded.get(instanceKey(other, rec.machine) ?? '')?.exports as T | undefined },
    storage: createStorage(id),
    // 내려간 인스턴스(원격 제거·재로드)의 남은 비동기 작업이 내는 알림은 버린다 — 등록부가 지워진 뒤라 대개 그 때문에 난 오류다
    notify: (severity, message, action, opts) => {
      if (records.get(rec.key) === rec) notifyFromPlugin(id, severity, message, action, opts);
    },
    ...sessionApi(rec, () => sessionFor(rec)),
    editor,
    events: createEvents(rec.key),
    views: createViewsApi(rec),
    sidebar: createSidebarApi(rec),
    settings: createSettingsApi(rec),
    verbs: createVerbsApi(rec),
    apps: createAppsApi(rec),
    commands: createCommandsApi(rec),
    expose: createExpose(rec),
    llm: { experiment: { chat } },
  };
}

// 버스가 목록·깨우기·훅에 닿는 seam — 모듈 끝(모든 const 초기화 뒤)에서 붙인다. pluginBus 는 이 모듈을 import 하지 않는다 (순환 회피).
// visible 은 그 인스턴스가 활성 세션에서 켜지는가 — 버스는 활성 세션의 사건만 주므로 구독·깨우기를 그 인스턴스로 거른다
bindLoader({ list: () => plugins.list, activateOne, onPluginDeactivate, visible: (key) => inScope(key, activeCtx.value) });
