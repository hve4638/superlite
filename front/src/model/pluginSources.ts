// 플러그인 출처 (ticket plugin-github-install, plugin-local-source-install, plugin-remote-source-install) — Plugins 뷰 검색과 외부 출처의
// 설치·업데이트·새 버전 확인. 출처 하나가 PluginSource 하나다. 지금은 GitHub(`github:`)·로컬 git 저장소(`local:`)·원격 git 저장소(`remote:`) 셋이고, 자체 마켓 같은 출처는 relay 에 같은 꼴의
// 끝점(/plugins/<출처>/lookup·install·update·check, relay source.rs 의 Kind)을 두고 SOURCES 에 하나를 더한다. 설치본의 출처 기록은 relay 가 설치본 안 `.superlite-source.json` 에 적고(GET /plugins 항목의 source),
// source 칸이 어느 출처인지 가른다. 마켓플레이스(`market`, ticket plugin-marketplace-source)는 같은 꼴이되 검색어 조회 대신 목록을 통째로 읽는다.
// 검색 (사용자 결정 2026-10-06): 설치본과 마켓플레이스 목록의 줄은 입력하는 즉시 이름으로 거르고, 출처 조회는 검색어가 그 출처를
// 명시할 때만(GitHub 은 `github:owner/repo` 또는 github.com URL) 입력이 멈춘 뒤 한 번 한다 — 있는 repo 이고 plugin.json 이 있을
// 때만 결과가 뜬다. 관련도 순, 검색어와 정확히 맞는 것은 exact. 새 버전 확인은 플러그인 로드 때(relay 가 6시간 간격으로 거른다)와
// 사용자가 요청할 때만 (사용자 결정 2026-10-05). GitHub 조회는 relay 가 API 없이 한다 (2026-10-06 — 시간당 60회 한도를 피한다)
// 설치 머신 (ticket plugin-placement-local-remote): workspace 플러그인은 세션 머신에 설치한다 — 검색 결과의 Install 은 활성 세션이 원격이면
// 그 원격(relay 의 host 인자 — 받기·풀기는 이 PC 가 하고 tar 로 넘긴다), ui 플러그인과 로컬 세션은 이 PC. 설치본의 업데이트·확인·버전
// 바꾸기는 그 설치본의 머신으로 간다. 검색은 이 PC 의 설치본과 활성 세션 원격의 설치본을 본다
import { reactive } from '@vue/reactivity';
import type { PluginManifest } from '../../../plugin-api';
import { backendApiUrl } from './host';
import { errText, notify } from './notifications';
import { activeMachine, copyToRemote, folderName, keyOf, loadPlugins, plugins, reloadMachine, typeOf, type PluginRecord, type PluginType } from './plugin';
import { readNdjson } from './pluginApps';
import { confirmPluginEnv, declaredEnv } from './pluginEnv';
import { binTaken, declaredBin } from './pluginBin';
import { setMainEnabled } from './pluginMain';
import { remoteHost, sessions } from './sessions';
import { settings } from './settings';
import { parseDep, satisfies, versionStep, type VersionStep } from './pluginVersion';
import { showViewlet } from './workbench';
import { subWindow } from './window';

/** 출처 기록의 공통 칸 — 나머지는 출처마다 다르다 */
export interface SourceRecord {
  source: string;
  /** 받은 버전 이름 (태그·브랜치 등) */
  resolved: string;
  checkedAt: number;
  checkError?: string;
}

/** 출처 조회 결과 하나 */
export interface SourceItem {
  source: string;
  id: string;
  version: string;
  /** 출처 안의 이름 (GitHub 은 owner/repo) */
  title: string;
  detail: string;
  url: string;
  /** 출처의 install 에 넘길 인자 */
  src: string;
  /** 출처 안 자리 — 설치본의 placeOf 와 같으면 같은 플러그인의 다른 버전이다 (바꿔 설치해도 플러그인이 만든 파일이 남는다) */
  place: string;
  /** 받을 내용의 판 (git 출처는 커밋) — 설치본과 같으면 같은 내용 */
  revision: string;
  /** 플러그인 유형 (plugin.json type, 없으면 apps·services 로) — 설치 머신을 가른다 */
  type: PluginType;
  /** 동사가 읽을 셸 env 이름 (pluginEnv.declaredEnv) — Install 을 누르면 묻는다 (ticket plugin-verb-env) */
  env: string[];
  /** PATH 에 넣을 명령 이름 (pluginBin.declaredBin) — 그 머신의 다른 플러그인이 쓰는 이름이면 설치하지 않는다 (ticket plugin-command-path) */
  bin: string[];
  /** 설치할 수 없는 사유 — 있으면 행이 사유를 보이고 Install 을 막는다 (마켓플레이스 목록의 어긋남·superlite 판 미달·같은 id 의 다른 설치본) */
  error?: string;
}

interface OpResult {
  id: string;
  resolved: string;
  unchanged?: boolean;
}

export interface PluginSource {
  /** 출처 기록의 source 값 */
  id: string;
  label: string;
  /** codicon 이름 */
  icon: string;
  /** 검색어가 이 출처를 명시하는지 — 맞을 때만 lookup 한다 */
  claims(query: string): boolean;
  /** 출처에 보낼 검색어 — 조회 캐시의 키이기도 하다. remote 는 활성 원격 세션의 호스트를 채운다 (원격 세션이 아니면 throw) */
  query(query: string): string;
  /** 없거나 플러그인이 아니면 null, 조회 실패는 throw */
  lookup(query: string): Promise<SourceItem | null>;
  /** host 는 설치 머신 — '' 는 이 PC, 아니면 그 원격의 설치 폴더 (ticket plugin-placement-local-remote) */
  install(item: SourceItem, host: string, progress: (text: string) => void): Promise<OpResult>;
  update(name: string, host: string, progress: (text: string) => void): Promise<OpResult>;
  /** force 가 아니면 relay 가 마지막 확인 시각으로 거른다. checked 는 이번에 출처에 물었는지 */
  check(name: string, force: boolean, host: string): Promise<{ record: SourceRecord; checked: boolean }>;
  /** 업데이트가 있으면 그 버전 이름 */
  updateOf(rec: SourceRecord): string | null;
  /** 행의 출처 줄 */
  describe(rec: SourceRecord): string;
  /** 검색어와 맞춰 볼 이름들 */
  keys(rec: SourceRecord): string[];
  /** 외부 페이지 — 없으면 '' (행에 아이콘 버튼이 없다) */
  pageUrl(rec: SourceRecord): string;
  /** 설치본의 자리·판 — SourceItem 의 place·revision 과 같은 꼴 */
  placeOf(rec: SourceRecord): { place: string; revision: string };
}

// ---- relay 출처 (relay /plugins/<출처>/*, backend/relay/src/source.rs)

/** relay 출처의 기록 (source.rs Record) — repo 는 출처 안 저장소(github 는 owner/name, local 은 git 저장소 최상위 절대 경로, remote 는
 *  `ssh://<host>/<저장소 최상위>`), ref 는
 *  사용자가 적은 것(빈 값 = 출처의 기본 규칙), resolved·commit 은 받은 것, latest 는 마지막 확인에서 본 최신 */
interface GitRecord extends SourceRecord {
  repo: string;
  ref: string;
  path: string;
  commit: string;
  files: string[];
  installedAt: number;
  latest: { resolved: string; commit: string } | null;
}

type Progress = { phase: string; done: number; total: number | null };

function progressText(p: Progress): string {
  if (p.phase === 'resolve') return 'Resolving…';
  if (p.phase === 'archive') return 'Packing…';
  if (p.phase === 'download') return `Downloading ${Math.round(p.done / 1024)} KB${p.total ? ` / ${Math.round(p.total / 1024)} KB` : ''}`;
  if (p.phase === 'upload') return `Uploading ${p.total ? `${Math.floor((p.done / p.total) * 100)}%` : `${Math.round(p.done / 1024)} KB`}`;
  return `Extracting ${p.done}/${p.total}`;
}

/** host 가 있으면 그 원격의 설치 폴더가 대상 */
const at = (host: string): Record<string, string> => (host !== '' ? { host } : {});

async function relayOp(path: string, params: Record<string, string>, progress: (text: string) => void): Promise<OpResult> {
  const url = backendApiUrl(path, params);
  if (url === null) throw new Error('relay is not reachable');
  return await readNdjson<Progress, OpResult>(await fetch(url, { method: 'POST' }), (p) => progress(progressText(p)));
}

/** relay /plugins/<id>/* 가 받는 출처 하나 — 검색·설치·업데이트·확인은 같고, 출처마다 다른 것은 검색어 꼴·검색 이름·페이지 */
function relaySource(d: {
  id: string;
  label: string;
  icon: string;
  claims(q: string): boolean;
  query?(q: string): string;
  keys(g: GitRecord): string[];
  pageUrl(g: GitRecord): string;
  updateOf?(g: GitRecord): string | null;
}): PluginSource {
  const path = (op: string): string => `/plugins/${d.id}/${op}`;
  // relay 가 같은 플러그인으로 보는 자리 (source.rs work — 출처·repo(대소문자 무시)·path)
  const place = (repo: string, sub: string): string => `${d.id}:${repo.toLowerCase()}:${sub}`;
  return {
    id: d.id,
    label: d.label,
    icon: d.icon,
    claims: d.claims,
    query: d.query ?? ((q) => q.trim()),
    async lookup(q) {
      const url = backendApiUrl(path('lookup'), { q: q.trim() });
      if (url === null) return null;
      const res = await fetch(url);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(await res.text());
      const f = (await res.json()) as { src: string; repo: string; path: string; resolved: string; commit: string; manifest: string; description: string; url: string };
      const m = JSON.parse(f.manifest) as Partial<PluginManifest>;
      return {
        type: typeOf(m as PluginManifest), // 설치 머신을 가른다 — 잘못된 값은 설치 뒤 로더가 오류로 보인다
        env: declaredEnv(m),
        bin: declaredBin(m),
        source: d.id,
        id: String(m.id),
        version: typeof m.version === 'string' ? m.version : '',
        title: f.repo,
        detail: [f.repo, f.description, `${f.resolved} · ${f.commit.slice(0, 7)}`].filter(Boolean).join(' — '),
        url: f.url,
        src: f.src,
        place: place(f.repo, f.path),
        revision: f.commit,
      };
    },
    install: (item, host, progress) => relayOp(path('install'), { src: item.src, ...at(host) }, progress),
    update: (name, host, progress) => relayOp(path('update'), { name, ...at(host) }, progress),
    async check(name, force, host) {
      const url = backendApiUrl(path('check'), { name, ...(force ? { force: '1' } : {}), ...at(host) });
      if (url === null) throw new Error('relay is not reachable');
      const res = await fetch(url, { method: 'POST' });
      if (!res.ok) throw new Error(await res.text());
      return (await res.json()) as { record: SourceRecord; checked: boolean };
    },
    updateOf(rec) {
      const g = rec as GitRecord;
      if (d.updateOf) return d.updateOf(g);
      return g.latest && g.latest.commit !== g.commit ? g.latest.resolved : null;
    },
    describe(rec) {
      const g = rec as GitRecord;
      return `${g.repo}${g.path ? `/${g.path}` : ''}@${g.resolved} · ${g.commit.slice(0, 7)}`;
    },
    keys: (rec) => d.keys(rec as GitRecord),
    pageUrl: (rec) => d.pageUrl(rec as GitRecord),
    placeOf(rec) {
      const g = rec as GitRecord;
      return { place: place(g.repo, g.path), revision: g.commit };
    },
  };
}

/** GitHub — `github:owner/repo[/경로][@ref]` 또는 github.com URL. relay 는 API 없이 조회한다 */
const github = relaySource({
  id: 'github',
  label: 'GitHub',
  icon: 'github',
  claims: (q) => /^(github:|(https?:\/\/)?github\.com\/)/i.test(q.trim()),
  keys: (g) => [g.repo, `github:${g.repo}`, `https://github.com/${g.repo}`],
  pageUrl: (g) => `https://github.com/${g.repo}${g.path ? `/tree/${g.resolved}/${g.path}` : ''}`,
});

/** 로컬 git 저장소 (ticket plugin-local-source-install) — `local:<호스트 절대 경로>[@ref]`, 내용은 그 커밋(relay 가 git archive), ref 가
 *  없으면 HEAD. 페이지 없음 */
const local = relaySource({
  id: 'local',
  label: 'Local',
  icon: 'folder',
  claims: (q) => /^local:/i.test(q.trim()),
  keys: (g) => [g.repo, `local:${g.repo}`, ...(g.path ? [`local:${g.repo}/${g.path}`] : [])],
  pageUrl: () => '',
});

/** 원격 git 저장소 (ticket plugin-remote-source-install) — `remote:<원격 절대 경로>[@ref]`, 호스트는 활성 원격 세션의 것 (사용자 결정
 *  2026-10-09 — host 를 적는 표기는 없다). relay 에는 `remote:ssh://<host>/<경로>` 로 보내고, 기록의 repo 가 `ssh://<host>/<저장소 최상위>`
 *  라 Update·확인은 설치한 호스트로 간다. 내용은 local 과 같이 그 커밋(원격에서 git archive). 페이지 없음 */
const remote = relaySource({
  id: 'remote',
  label: 'Remote',
  icon: 'remote',
  claims: (q) => /^remote:\//i.test(q.trim()),
  query(q) {
    const host = remoteHost(sessions.list.find((t) => t.id === sessions.activeId)?.root ?? '');
    if (host === null) throw new Error('no active remote session — open a folder over SSH first');
    return `remote:ssh://${host}${q.trim().slice('remote:'.length)}`;
  },
  keys: (g) => {
    const dir = g.repo.replace(/^ssh:\/\/[^/]+/, '');
    return [g.repo, `remote:${dir}`, ...(g.path ? [`remote:${dir}/${g.path}`] : [])];
  },
  pageUrl: () => '',
});

/** 마켓플레이스 (ticket plugin-marketplace-source) — 저장소 최상위의 marketplace.json 이 플러그인마다 id·version·path·depends 를 적는다. 검색어로
 *  조회하지 않고 목록을 통째로 받는다 (loadMarket). 기록의 repo 는 `github:owner/repo`·`local:/저장소`, path 는 id, resolved 는 목록의 version 이고,
 *  업데이트는 커밋이 아니라 이 version 이 높아졌을 때만이다 — 같은 저장소의 다른 플러그인을 올려도 Update 가 뜨지 않는다 */
const market = relaySource({
  id: 'market',
  label: 'Plugin list', // 화면에서는 마켓플레이스를 따로 내세우지 않는다 (사용자 지시 2026-11-07) — 절 이름은 Available, 태그 없음
  icon: 'github', // pageUrl 이 GitHub 저장소일 때만 버튼이 뜬다
  claims: () => false,
  keys: (g) => [g.path, g.repo],
  pageUrl: (g) => (g.repo.startsWith('github:') ? `https://github.com/${g.repo.slice('github:'.length)}` : ''),
  updateOf: (g) => (g.latest && versionStep(g.resolved, g.latest.resolved) === 'upgrade' ? g.latest.resolved : null),
});

const SOURCES: PluginSource[] = [github, local, remote, market];

export function sourceOf(rec: PluginRecord): PluginSource | null {
  return SOURCES.find((s) => s.id === rec.source?.source) ?? null;
}

export function sourceById(id: string): PluginSource | null {
  return SOURCES.find((s) => s.id === id) ?? null;
}

// ---- 설치·업데이트·확인

/** 진행 중인 설치·업데이트 — key 는 대상의 opKey(설치본 폴더 이름, 원격이면 `<이름>@<host>`). relay 의 받기가 한 번에 하나라 하나만 둔다 */
export const sourceOp = reactive({ key: null as string | null, text: '' });

/** 작업 키 — 같은 이름의 이 PC 설치본과 원격 설치본을 가른다 */
export function opKey(name: string, host: string): string {
  return keyOf(name, host);
}

/** 그 머신의 설치본이 바뀐 뒤 다시 로드 — 이 PC 는 전체, 원격은 그 머신만 */
async function reloadAt(host: string): Promise<void> {
  if (host === '') await loadPlugins();
  else await reloadMachine(host);
}

/** 검색 결과를 설치할 머신 — workspace 플러그인이고 활성 세션이 원격이면 그 원격, 아니면 이 PC */
export function installHostOf(item: SourceItem): string {
  return item.type === 'workspace' ? activeMachine() : '';
}

async function runOp(key: string, fn: (progress: (text: string) => void) => Promise<OpResult>): Promise<OpResult> {
  if (sourceOp.key !== null) throw new Error('another install is in progress');
  sourceOp.key = key;
  sourceOp.text = 'Starting…';
  try {
    return await fn((t) => (sourceOp.text = t));
  } finally {
    sourceOp.key = null;
  }
}

/** 이 PC 의 설치본을 원격에 복사한다 (Install on <원격>, plugin.copyToRemote) — 행의 진행 문장은 sourceOp 로. 실패는 copyToRemote 가 알린다 */
export async function installOnRemote(rec: PluginRecord, host: string): Promise<void> {
  const taken = binTaken(plugins.list, rec.id, declaredBin(rec.manifest), host);
  if (taken !== null) throw new Error(taken);
  if (!(await confirmPluginEnv(rec.id, declaredEnv(rec.manifest)))) return;
  await runOp(opKey(folderName(rec), host), async (p) => {
    await copyToRemote([rec], host, p);
    return { id: rec.id, resolved: '' };
  });
}

/** 검색 결과의 Install — host(기본 installHostOf)에 받은 뒤 그 머신을 다시 로드해 설치본이 목록에 들어온다. 실패는 throw */
export async function installItem(item: SourceItem, host = installHostOf(item)): Promise<void> {
  const src = sourceById(item.source);
  if (src === null) throw new Error(`unknown plugin source: ${item.source}`);
  const taken = binTaken(plugins.list, item.id, item.bin, host); // 한 머신에서 한 명령 이름은 한 플러그인만 (ticket plugin-command-path)
  if (taken !== null) throw new Error(taken);
  if (!(await confirmPluginEnv(item.id, item.env))) return; // 동사가 읽을 셸 env — 거절이면 받지 않는다 (ticket plugin-verb-env)
  const r = await runOp(opKey(item.id, host), (p) => src.install(item, host, p));
  await reloadAt(host);
  notify('info', `Installed ${r.id} (${r.resolved})${host !== '' ? ` on ${host}` : ''}.`);
}

/** 설치본을 같은 자리의 다른 버전(검색 결과)으로 바꾼다 — relay install 이 이전 설치가 놓은 파일만 갈아 끼우고 플러그인이 만든 파일
 *  (bin/ 등)은 남긴다. 기록의 ref 가 그 검색의 ref 가 되어 이후 Update 는 그것을 따른다. 실패는 throw */
export async function switchVersion(rec: PluginRecord, item: SourceItem): Promise<void> {
  const src = sourceById(item.source);
  if (src === null) throw new Error(`unknown plugin source: ${item.source}`);
  const name = folderName(rec);
  const taken = binTaken(plugins.list, item.id, item.bin, rec.machine);
  if (taken !== null) throw new Error(taken);
  // 그 버전이 새로 선언한 env 이름이 있을 때만 묻는다 — 지금 설치본이 이미 읽던 이름은 Install 때 보였다
  const had = declaredEnv(rec.manifest);
  if (item.env.some((n) => !had.includes(n)) && !(await confirmPluginEnv(item.id, item.env))) return;
  const r = await runOp(opKey(name, rec.machine), (p) => src.install(item, rec.machine, p));
  await reloadAt(rec.machine);
  notify('info', `${name} is now ${item.version} (${r.resolved}).`);
}

/** 기록된 출처로 다시 받는다 — 바뀐 것이 없으면 재로드 없이 기록만 다시 읽는다. 실패는 throw */
export async function updatePlugin(rec: PluginRecord): Promise<void> {
  const src = sourceOf(rec);
  if (src === null) return;
  const name = folderName(rec);
  const r = await runOp(opKey(name, rec.machine), (p) => src.update(name, rec.machine, p));
  if (r.unchanged) {
    rec.source = (await src.check(name, false, rec.machine)).record; // 방금 확인 시각을 적었으니 relay 는 출처에 묻지 않는다
    notify('info', `${name} is up to date (${r.resolved}).`);
    return;
  }
  const had = declaredEnv(rec.manifest);
  const wasOn = rec.status !== 'disabled';
  await reloadAt(rec.machine);
  notify('info', `Updated ${name} to ${r.resolved}.`);
  await askNewEnv(name, rec.machine, had, wasOn);
}

/** Update 뒤 — 새 판이 늘린 env 이름이 있으면 그 main 을 먼저 끄고 묻는다 (사용자 결정 2026-10-23). 받기 전에는 새 매니페스트를 모른다.
 *  Continue 면 업데이트 전 켜짐 상태로 되돌리고, Cancel 이면 꺼 둔다 */
async function askNewEnv(name: string, machine: string, had: string[], wasOn: boolean): Promise<void> {
  const now = plugins.list.find((x) => x.machine === machine && folderName(x) === name);
  if (now === undefined) return;
  const names = declaredEnv(now.manifest);
  if (!names.some((n) => !had.includes(n))) return;
  if (wasOn) await setMainEnabled(now, false);
  if (await confirmPluginEnv(now.id, names)) {
    if (wasOn) await setMainEnabled(now, true);
  } else if (wasOn) notify('info', `${now.id} was disabled.`);
}

/** 새 버전 확인. only 가 있으면 그 설치본만 바로 묻고(사용자 요청) 결과를 알린다. 없으면 출처 설치본 전부(이 PC·로드한 원격, machine 이
 *  있으면 그 머신 것만)를 relay 의 간격으로 (github 6시간, local·remote 매번) — 이번에 새로 찾은 업데이트(직전 기록에 없던 버전)만 한 건으로
 *  알린다 (로드 끝에서 부른다) */
export async function checkSourceUpdates(only?: PluginRecord, machine?: string): Promise<void> {
  const found: string[] = [];
  const asked = only !== undefined;
  for (const rec of only ? [only] : plugins.list.filter((r) => machine === undefined || r.machine === machine)) {
    const src = sourceOf(rec);
    const n = folderName(rec);
    if (src === null) continue;
    try {
      const before = rec.source ? src.updateOf(rec.source) : null;
      const { record, checked } = await src.check(n, asked, rec.machine);
      rec.source = record;
      const up = src.updateOf(record);
      if (asked) {
        if (record.checkError) notify('warning', `Update check failed for ${n}: ${record.checkError}`);
        else if (up) notify('info', `Update available for ${n}: ${up}.`, { label: 'Update', run: () => void updatePlugin(rec).catch((e) => notify('error', `Update failed: ${errText(e)}`)) });
        else notify('info', `${n} is up to date (${record.resolved}).`);
      } else if (checked && up && up !== before) {
        found.push(`${n}${rec.machine !== '' ? ` on ${rec.machine}` : ''} (${up})`); // 이미 알린 업데이트는 다시 알리지 않는다 (local·remote 는 로드마다 확인한다)
      }
    } catch (e) {
      if (asked) notify('warning', `Update check failed for ${n}: ${errText(e)}`);
    }
  }
  if (found.length > 0) {
    // 서브 창엔 사이드바가 없어 Show Plugins 를 달지 않는다 (ticket sub-window-sidebar-remove)
    notify('info', `Plugin update available: ${found.join(', ')}.`, subWindow ? undefined : { label: 'Show Plugins', run: () => showViewlet('plugins') });
  }
}

// ---- 마켓플레이스 목록

/** 내장 공식 마켓플레이스 — 설정의 plugins.marketplace 가 비었을 때 */
const OFFICIAL_MARKETPLACE = 'github:hve4638/superlite-plugins@main';

/** relay GET /plugins/market/list (market.rs Market) */
interface MarketResponse {
  name: string;
  repo: string;
  commit: string;
  url: string;
  /** newer: 이전 판(previous)을 골랐을 때 최신 판을 못 쓰는 사유 — 빈 값이면 최신 판 */
  plugins: { id: string; version: string; depends: string[]; description: string; url: string; manifest: string; error: string; newer: string }[];
  /** 캐시에서 준 목록이 다시 읽을 때가 지났는지 (cached=1 일 때만) */
  stale: boolean;
}

/** 읽어 온 목록 — 그 저장소의 플러그인 전부. 설치 여부를 반영한 행은 marketItems */
export const marketList = reactive({ loaded: false, loading: false, items: [] as SourceItem[], error: '' });
let marketRun = 0;
/** 지금 marketList 가 보이는 목록의 주소 — 설정이 바뀌면 지난 목록을 버린다 */
let marketSpec = '';

/** 줄의 depends 버전 범위에 목록의 그 의존 판이 맞지 않을 때의 사유 — 설치해도 그 의존을 올릴 수 없어 플러그인이 error 가 된다.
 *  목록에 없는 의존은 보지 않는다 */
function tooLowDepends(depends: string[], m: MarketResponse): string {
  for (const raw of depends) {
    const d = parseDep(raw);
    const have = d && d.range !== '' ? m.plugins.find((q) => q.id === d.id)?.version : undefined;
    if (d && have !== undefined && !satisfies(have, d.range)) return `Requires ${d.id} ${d.range} (the list has ${have})`;
  }
  return '';
}

function marketItemsOf(spec: string, m: MarketResponse): SourceItem[] {
  return m.plugins.map((p): SourceItem => {
    let mf: Partial<PluginManifest> = {};
    try {
      mf = JSON.parse(p.manifest) as Partial<PluginManifest>;
    } catch {
      // error 칸이 이미 사유를 말한다
    }
    const error = p.error || tooLowDepends(p.depends, m);
    return {
      source: 'market',
      id: p.id,
      version: p.version,
      title: p.id,
      detail: [p.newer, p.description, p.depends.length > 0 ? `Requires ${p.depends.join(', ')}` : ''].filter(Boolean).join(' · '),
      url: p.url || m.url, // 다른 저장소를 가리키는 줄이면 그 저장소 페이지
      src: `${spec}#${p.id}`,
      place: `market:${m.repo.toLowerCase()}:${p.id}`,
      revision: m.commit,
      type: typeOf(mf as PluginManifest),
      env: declaredEnv(mf),
      bin: declaredBin(mf),
      ...(error !== '' ? { error } : {}),
    };
  });
}

/** 목록을 읽는다 — Plugins 뷰를 열 때, 이미 읽은 뒤의 플러그인 재로드 때, 의존을 찾을 때. 앱 시작만으로는 읽지 않는다. 먼저 relay 의 캐시를
 *  받아 보이고(cached=1), 다시 읽을 때가 지났으면(stale — github 6시간, local 매번) 저장소에서 새로 읽는다. 읽는 동안·실패해도 지난 목록을
 *  그대로 보인다 (사용자 지시 2026-11-07). force 는 캐시를 건너뛴다 (Reload Plugins) */
export async function loadMarket(force = false): Promise<void> {
  const spec = settings.plugins.marketplace.trim() || OFFICIAL_MARKETPLACE;
  if (spec !== marketSpec) {
    marketSpec = spec;
    Object.assign(marketList, { loaded: false, items: [], error: '' });
  }
  const get = async (cached: boolean): Promise<MarketResponse | null> => {
    const url = backendApiUrl('/plugins/market/list', cached ? { src: spec, cached: '1' } : { src: spec });
    if (url === null) return null;
    const res = await fetch(url);
    if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`);
    return (await res.json()) as MarketResponse;
  };
  const run = ++marketRun;
  marketList.loading = true;
  try {
    for (const cached of force ? [false] : [true, false]) {
      const m = await get(cached);
      if (m === null || run !== marketRun) return;
      Object.assign(marketList, { loaded: true, items: marketItemsOf(spec, m), error: '' });
      if (!m.stale) return; // 캐시가 아직 새것이거나 방금 저장소에서 읽었다
    }
  } catch (e) {
    if (run === marketRun) Object.assign(marketList, { loaded: true, error: errText(e) }); // 지난 목록은 남긴다 — 절의 안내는 행이 없을 때만 보인다
  } finally {
    if (run === marketRun) marketList.loading = false;
  }
}

/** Available 절의 행 — 설치할 머신에 마켓플레이스 설치본이 있으면 빼고(위 절의 설치본 행이 말한다), 다른 출처의 같은 id 가 있으면 먼저 제거하라는
 *  사유를 붙인다 (사용자 결정 2026-11-06 — 한 머신에 id 하나, 이미 설치된 쪽을 유지하고 자동으로 덮지 않는다) */
export function marketItems(): SourceItem[] {
  const out: SourceItem[] = [];
  for (const item of marketList.items) {
    const rec = plugins.list.find((r) => r.id === item.id && r.machine === installHostOf(item));
    if (rec === undefined) out.push(item);
    else if (rec.source?.source !== 'market') {
      const from = sourceOf(rec)?.label ?? (rec.dev ? 'a dev folder' : 'the plugins folder');
      out.push({ ...item, error: item.error ?? `Installed from ${from}. Uninstall it first to install this one.` });
    }
  }
  return out;
}

/** depends 의 버전 범위에 맞지 않는 목록 설치본을 목록의 판으로 올린다 (plugin.installMissingDepends) — 목록의 판이 더 높고 모든 범위에 맞을 때만(아니면
 *  올려도 모자라 로드마다 다시 받게 된다). 무언가 바뀌었으면 true */
export async function updateMarketDepends(deps: { id: string; name: string; version: string; ranges: string[] }[], host: string): Promise<boolean> {
  if (!marketList.loaded) await loadMarket();
  const on = host !== '' ? ` on ${host}` : '';
  let any = false;
  for (const d of deps) {
    const item = marketList.items.find((i) => i.id === d.id && i.error === undefined);
    if (item === undefined || versionStep(d.version, item.version) !== 'upgrade' || !d.ranges.every((r) => satisfies(item.version, r))) continue;
    try {
      const r = await market.update(d.name, host, () => {});
      if (r.unchanged) continue;
      notify('info', `Updated plugin dependency ${d.id} to ${r.resolved}${on}.`);
      any = true;
    } catch (e) {
      notify('warning', `Failed to update plugin dependency "${d.id}"${on}: ${errText(e)}`);
      return any;
    }
  }
  return any;
}

/** 의존 설치에서 거절한 env 확인 — 이 창에서 로드마다 다시 묻지 않는다 */
const declinedDepends = new Set<string>();

/** 없는 의존을 마켓플레이스 목록에서 찾아 그 머신에 설치 (plugin.installMissingDepends). 사유가 있는 줄은 건너뛰고(그대로 두면
 *  로더가 Errors 로 보인다), 실패는 경고 한 건. 무언가 설치했으면 true */
export async function installMarketDepends(missing: string[], host: string): Promise<boolean> {
  if (missing.length === 0) return false;
  if (!marketList.loaded) await loadMarket();
  const on = host !== '' ? ` on ${host}` : '';
  let any = false;
  for (const item of marketList.items) {
    const key = `${host} ${item.id} ${item.version}`;
    if (!missing.includes(item.id) || item.error !== undefined || declinedDepends.has(key)) continue;
    try {
      const taken = binTaken(plugins.list, item.id, item.bin, host);
      if (taken !== null) throw new Error(taken);
      if (!(await confirmPluginEnv(item.id, item.env))) {
        declinedDepends.add(key);
        continue;
      }
      await market.install(item, host, () => {});
      notify('info', `Installed plugin dependency ${item.id} (${item.version})${on}.`);
      any = true;
    } catch (e) {
      notify('warning', `Failed to install plugin dependency "${item.id}"${on}: ${errText(e)}`);
      return any;
    }
  }
  return any;
}

// ---- 검색

/** 출처 조회 상태 — query 는 조회 대상 검색어, label 은 묻는 출처, pending 은 입력 대기·조회 중, error 는 조회 실패 사유 */
export const lookupState = reactive({ query: '', label: '', items: [] as SourceItem[], pending: false, error: '' });
/** 검색어별 조회 결과 (없음 null 포함) — 같은 검색어를 다시 쳐도 출처에 묻지 않게. 실패는 담지 않는다 */
const lookupCache = new Map<string, SourceItem | null>();
const LOOKUP_DELAY_MS = 600;
let lookupTimer: ReturnType<typeof setTimeout> | null = null;

/** 검색어가 바뀔 때마다 부른다 — 출처를 명시한 검색어면 입력이 멈춘 뒤 그 출처에 한 번 묻는다 */
export function lookupSources(query: string): void {
  const q = query.trim();
  if (lookupTimer !== null) clearTimeout(lookupTimer);
  lookupTimer = null;
  const srcs = SOURCES.filter((s) => s.claims(q));
  Object.assign(lookupState, { query: q, label: srcs.map((s) => s.label).join(', '), items: [], pending: srcs.length > 0, error: '' });
  if (srcs.length === 0) return;
  lookupTimer = setTimeout(async () => {
    const items: SourceItem[] = [];
    let error = '';
    for (const s of srcs) {
      try {
        const sq = s.query(q);
        const k = `${s.id}\n${sq}`;
        let it = lookupCache.get(k);
        if (it === undefined) {
          it = await s.lookup(sq);
          lookupCache.set(k, it);
        }
        if (it) items.push(it);
      } catch (e) {
        error = `${s.label}: ${errText(e)}`;
      }
    }
    if (lookupState.query !== q) return; // 그사이 검색어가 바뀌었다
    Object.assign(lookupState, { items, pending: false, error });
  }, LOOKUP_DELAY_MS);
}

/** 검색 결과 한 줄 — 설치본(rec)·출처 조회 결과나 마켓플레이스 목록의 줄(item) 중 하나 */
export interface SearchHit {
  key: string;
  rec?: PluginRecord;
  item?: SourceItem;
  /** rec 과 id 가 같은 출처 조회 결과 — step 은 같은 자리의 다른 버전이면 그 방향, 다른 자리(다른 출처·repo·경로, 출처 없는
   *  설치본)면 null (바꿔 설치할 수 없다). 같은 자리·같은 판이면 두지 않는다 */
  found?: { item: SourceItem; step: VersionStep | null };
  score: number;
  exact: boolean;
}

/** 관련도 — id 가 같거나 다른 이름 하나가 같으면 100(exact), id 앞부분 80, id 일부 60, 다른 이름 일부 40, 아니면 0 */
function scoreOf(q: string, id: string, keys: string[]): number {
  const i = id.toLowerCase();
  const ks = keys.map((k) => k.toLowerCase());
  if (i === q || ks.includes(q)) return 100;
  if (i.startsWith(q)) return 80;
  if (i.includes(q)) return 60;
  return ks.some((k) => k.includes(q)) ? 40 : 0;
}

function foundOn(rec: PluginRecord, item: SourceItem): SearchHit['found'] {
  const src = sourceOf(rec);
  const at = src?.id === item.source && rec.source ? src.placeOf(rec.source) : null;
  if (at?.place !== item.place) return { item, step: null };
  return at.revision === item.revision ? undefined : { item, step: versionStep(rec.version, item.version) };
}

function hitName(h: SearchHit): string {
  return h.rec?.id ?? h.item?.id ?? '';
}

/** 검색 결과 (관련도 순). 출처 조회 결과의 id 가 이미 설치되어 있으면 따로 띄우지 않고 그 설치본을 exact 로 올리며, 다른 버전이나 다른
 *  자리면 found 로 붙인다 */
export function searchHits(query: string): SearchHit[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const hits: SearchHit[] = [];
  const m = activeMachine();
  const shown = plugins.list.filter((r) => r.machine === '' || r.machine === m); // 이 PC 와 활성 세션 원격의 설치본
  for (const rec of shown) {
    const src = sourceOf(rec);
    const keys = [folderName(rec), ...(src && rec.source ? src.keys(rec.source) : [])];
    const score = scoreOf(q, rec.id === rec.dir ? folderName(rec) : rec.id, keys);
    if (score > 0) hits.push({ key: `rec:${rec.machine}:${rec.dir}`, rec, score, exact: score === 100 });
  }
  for (const item of marketItems()) {
    const score = scoreOf(q, item.id, [item.detail]);
    if (score > 0) hits.push({ key: `${item.source}:${item.title}`, item, score, exact: score === 100 });
  }
  if (lookupState.query.toLowerCase() === q) {
    for (const item of lookupState.items) {
      // 같은 id 의 설치본 — 그 결과를 설치할 머신의 것 (workspace 를 원격 세션에서 보면 그 원격의 설치본)
      const host = installHostOf(item);
      let h = hits.find((x) => x.rec?.id === item.id && x.rec.machine === host);
      const rec = h ? undefined : shown.find((r) => r.id === item.id && r.machine === host);
      if (rec) hits.push((h = { key: `rec:${rec.machine}:${rec.dir}`, rec, score: 0, exact: false }));
      if (h) Object.assign(h, { score: 100, exact: true, found: foundOn(h.rec!, item) });
      else hits.push({ key: `${item.source}:${item.title}`, item, score: 100, exact: true });
    }
  }
  return hits.sort((a, b) => b.score - a.score || hitName(a).localeCompare(hitName(b)));
}
