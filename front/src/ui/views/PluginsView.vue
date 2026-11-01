<script setup lang="ts">
// 플러그인 뷰 (ticket plugin-core) — VS Code Extensions 뷰 자리. model/plugin.plugins 목록을 행으로: 이름·버전·dev 표식·
// 상태, hover 액션으로 켜고 끄기(다음 로드부터). 우클릭 메뉴는 Enable/Disable·Reload Plugins. 개발 폴더 목록은 설정 탭
// (사용자 결정 2026-09-23 — 설정 탭 절 대신 액티비티바 항목). 맨 아래 Built-in 절은 앱에 동봉된 플러그인(plugins.bundled)
// 으로 Install/Uninstall — 설치는 설치 폴더로 복사라 위 절에 보통 플러그인으로 나타난다 (ticket orchestration-plugin).
// 맨 위는 검색창이다 (ticket plugin-github-install, 사용자 결정 2026-10-06): 비어 있으면 위 절들을, 입력하면 Results 한 절에 설치본·
// 설치하지 않은 동봉·출처 조회 결과(github:owner/repo 또는 github.com URL — model/pluginSources)를 관련도 순으로 띄우고, 검색어와 정확히
// 맞는 행은 테두리를 두른다. 페이지가 있는 외부 출처(GitHub)의 행에는 출처 아이콘 버튼(외부 브라우저로 페이지 열기)이 있고, 출처 설치본은 업데이트 배지·
// Update 버튼과 우클릭 Update·Check for Updates·Uninstall 을 갖는다. 행 모양은 절과 결과가 같은 Row 하나로 그린다.
// 검색 결과가 설치본과 같은 자리의 다른 버전이면 (사용자 결정 2026-10-06, model/pluginVersion) 높으면 Upgrade 버튼, 낮으면 누를 수 없는
// Older version 버튼 + 우클릭 Downgrade, 높낮이를 모르면 누를 수 없는 Other version 버튼 + 우클릭 Switch to. 다른 자리(다른 출처 등)면
// 둘째 줄에 먼저 Uninstall 하라는 사유.
// 플러그인 유형과 설치 머신 (ticket plugin-placement-local-remote): 행마다 유형 표(UI·Workspace, 툴팁이 뜻과 설치 머신)를 단다. 활성 세션이
// 원격이면 맨 위에 그 원격의 설치본 절(SSH: <host>)이 오고, 이 PC 의 workspace 플러그인은 "이 세션에서 꺼짐" 절로 옮겨 Install on <host>
// 를 갖는다. 검색 결과의 Install 은 workspace 면 그 원격에 설치한다. 원격 절 머리글 우클릭에 그 원격의 "이 PC 를 거쳐 받기" 토글
// (원격 단위 설정이라 플러그인 행 메뉴에 두지 않는다, 사용자 결정 2026-10-15)
import { computed, ref, watch } from 'vue';
import {
  activeMachine,
  bundledUpdateOf,
  dependentsOf,
  folderName,
  loadPlugins,
  plugins,
  pluginsEnabled,
  setBundledInstalled,
  setPluginEnabled,
  uninstallPlugin,
  type BundledRecord,
  type PluginRecord,
  type PluginType,
} from '../../model/plugin';
import {
  checkSourceUpdates,
  installHostOf,
  installItem,
  installOnRemote,
  lookupSources,
  lookupState,
  opKey,
  searchHits,
  sourceById,
  sourceOf,
  sourceOp,
  switchVersion,
  updateBundled,
  updatePlugin,
  type SearchHit,
  type SourceItem,
} from '../../model/pluginSources';
import { openMainLog, restartMain, setMainEnabled } from '../../model/pluginMain';
import { saveSettings, settings } from '../../model/settings';
import { errText, notify } from '../../model/notifications';
import { openSettings } from '../../model/editors';
import { openContextMenu } from '../../model/workbench';
import { openExternal } from '../../model/window';

interface Action {
  label: string;
  primary: boolean;
  disabled: boolean;
  run: () => void;
}

/** 행 하나 — 설치본·동봉·출처 조회 결과를 같은 모양으로 */
interface Row {
  key: string;
  name: string;
  version: string;
  tags: string[];
  /** 유형 표 — UI·Workspace, 툴팁에 뜻과 설치 머신 */
  kind: { text: string; title: string } | null;
  /** 행 class — 설치본의 상태 (꺼짐·이 세션에서 꺼짐은 흐리게, 오류는 아이콘 색) */
  status: string;
  pill: { text: string; cls: string };
  /** 업데이트 배지 */
  badge: string;
  line: string;
  lineErr: boolean;
  title: string;
  exact: boolean;
  /** 설치본 행에 붙은 같은 id 의 검색 결과 (SearchHit.found) */
  found: SearchHit['found'];
  page: { icon: string; label: string; url: string } | null;
  actions: Action[];
  rec: PluginRecord | null;
}

const query = ref('');
watch(query, (q) => lookupSources(q));
const searching = computed(() => query.value.trim() !== '');
/** 활성 세션의 머신 — '' 는 이 PC */
const machine = computed(() => activeMachine());

/** 유형 표 — 툴팁은 유형의 뜻(설치할 머신·켜지는 세션)만. 행의 상태(설치 전·꺼짐)와 어긋나지 않게 */
function kindOf(type: PluginType): Row['kind'] {
  if (type === 'ui') return { text: 'UI', title: 'Installs on this PC. Works in every session.' };
  return { text: 'Workspace', title: 'Installs on the session machine. Works only in sessions on that machine.' };
}

/** 이 PC 의 workspace 플러그인 — 활성 세션이 원격이면 그 세션에서 꺼져 있다 */
function offHere(p: PluginRecord): boolean {
  return machine.value !== '' && p.machine === '' && p.type === 'workspace';
}

/** 활성 세션의 원격에 이 PC 설치본을 복사할 수 있는지 — 켜져 있고(꺼짐은 id 단위라 복사해도 꺼져 있다) 그 원격에 같은 id 가 없을 때.
 *  로드 중이면 그 원격의 설치본을 아직 모른다 (덮어쓰기를 막는다) */
function installableHere(p: PluginRecord): boolean {
  const m = machine.value;
  return offHere(p) && p.status !== 'disabled' && p.status !== 'error' && !plugins.loading && !plugins.list.some((r) => r.machine === m && r.id === p.id);
}

function installRemote(p: PluginRecord, host: string): void {
  installOnRemote(p, host).catch((e) => notify('error', `Install on ${host} failed: ${errText(e)}`));
}

function toggleVia(host: string): void {
  const v = settings.plugins.viaThisPc;
  settings.plugins.viaThisPc = v.includes(host) ? v.filter((h) => h !== host) : [...v, host];
  void saveSettings();
}

function toggle(p: PluginRecord): void {
  // 새 방식(main)은 그 세션 머신 단위 — 그 머신에 붙은 모든 PC 에서 (사용자 결정 2026-10-16)
  if (p.main) {
    setMainEnabled(p, p.status === 'disabled').catch((e) => notify('error', `${p.status === 'disabled' ? 'Enable' : 'Disable'} failed: ${errText(e)}`));
    return;
  }
  setPluginEnabled(p.id, p.status === 'disabled');
  void saveSettings().then(loadPlugins);
}

/** Built-in 절에서 설치·제거가 도는 동봉 플러그인 (폴더 이름) — 끝날 때까지 그 절의 버튼을 막는다. 제거는 main 의 uninstall(sfa 는 claude·codex
 *  CLI 를 부른다)을 기다려 몇 초 걸리는데, 그사이 버튼이 그대로라 두 번 누르면 두 번째가 실패를 알렸다 (사용자 지적 2026-11-01) */
const bundledOp = ref<string | null>(null);

function toggleBundled(b: BundledRecord): void {
  if (bundledOp.value !== null) return;
  bundledOp.value = b.name;
  setBundledInstalled(b.name, !b.installed)
    .catch((e) => notify('error', `${b.installed ? 'Uninstall' : 'Install'} failed: ${errText(e)}`))
    .finally(() => (bundledOp.value = null));
}

function update(p: PluginRecord): void {
  (sourceOf(p) ? updatePlugin(p) : updateBundled(p)).catch((e) => notify('error', `Update failed: ${errText(e)}`));
}

function install(item: SourceItem): void {
  installItem(item).catch((e) => notify('error', `Install failed: ${errText(e)}`));
}

function switchTo(p: PluginRecord, item: SourceItem, action: 'Upgrade' | 'Downgrade' | 'Switch'): void {
  switchVersion(p, item).catch((e) => notify('error', `${action} failed: ${errText(e)}`));
}

/** 검색 결과 판의 짧은 표기 — 우클릭 메뉴·행 툴팁 */
function foundText(item: SourceItem): string {
  return `${item.version} (${item.revision.slice(0, 7)})`;
}

function recRow(p: PluginRecord, exact = false, found?: SearchHit['found']): Row {
  const src = sourceOf(p);
  const name = folderName(p);
  const off = offHere(p) && p.status !== 'disabled' && p.status !== 'error';
  const host = machine.value;
  const busy = sourceOp.key === opKey(name, off ? host : p.machine);
  // 출처 업데이트, 아니면 고친 동봉 설치본의 동봉판 (ticket bundled-plugin-update — 같은 배지·Update 버튼 자리)
  const up = src && p.source ? src.updateOf(p.source) : bundledUpdateOf(p);
  const described = src && p.source ? `${src.label} ${src.describe(p.source)}` : '';
  const pageUrl = src && p.source ? src.pageUrl(p.source) : '';
  const head = p.id === p.dir ? p.dir : `${p.id} ${p.version}`;
  const actions: Action[] = [];
  // 검색한 버전으로 올리는 버튼이 있으면 Update 는 우클릭에만 (버튼 둘이 나란히 오르지 않게). 이 세션에서 꺼진 행은 Install on 버튼만 (사용자 결정 2026-10-15)
  if (up && found?.step !== 'upgrade' && !off) actions.push({ label: 'Update', primary: true, disabled: sourceOp.key !== null, run: () => update(p) });
  if (found?.step === 'upgrade') {
    const item = found.item;
    actions.push({ label: `Upgrade to ${item.version}`, primary: true, disabled: sourceOp.key !== null, run: () => switchTo(p, item, 'Upgrade') });
  } else if (found?.step) {
    actions.push({ label: found.step === 'older' ? 'Older version' : 'Other version', primary: false, disabled: true, run: () => {} });
  }
  // 원격 세션에서 꺼진 이 PC 의 workspace 플러그인 — 그 원격에 같은 id 가 없으면 Install on <host> (이 PC 설치본 복사)
  const missing = installableHere(p);
  if (missing) actions.push({ label: `Install on ${host}`, primary: true, disabled: sourceOp.key !== null, run: () => installRemote(p, host) });
  // 끄기는 VS Code 처럼 ⚙ 메뉴·우클릭에 — 행 버튼은 주 동작만, 꺼진 플러그인은 Enable 이 주 동작 (사용자 결정 2026-10-15)
  if (p.id !== p.dir && p.status === 'disabled') actions.push({ label: 'Enable', primary: true, disabled: false, run: () => toggle(p) });
  const other = found ? sourceById(found.item.source)?.label ?? found.item.source : '';
  // 다른 자리의 같은 id — relay 가 설치를 거부한다 (source.rs work). 좁은 사이드바에서 잘려도 할 일이 보이게 앞에 둔다
  const blocked = found && found.step === null ? `Uninstall first to install from ${other}. Installed from ${described || p.dir}.` : '';
  // 꺼진 것은 절 이름·배지가 말한다. 줄은 그 원격에 없을 때만 (있으면 그 원격의 행이 위 절에 있다)
  const offLine = missing ? `Not installed on ${host}` : '';
  return {
    key: `rec:${p.machine}:${p.dir}`,
    name: p.id === p.dir ? name : p.id,
    version: p.version,
    tags: [...(p.main ? ['main'] : []), ...(p.dev ? ['dev'] : []), ...(src ? [src.id] : []), ...(p.machine !== '' && searching.value ? [`@${p.machine}`] : [])],
    kind: p.status === 'error' && p.manifest.id === '' ? null : kindOf(p.type),
    status: off ? 'off' : p.status,
    pill: off ? { text: 'off here', cls: 'disabled' } : { text: p.status === 'waiting' ? 'waiting (lazy)' : p.status, cls: p.status },
    badge: up && !busy ? `update → ${up}` : '',
    // 새 방식의 renderer 오류는 main 상태와 따로 (ticket plugin-main-renderer 3단계)
    line: busy ? sourceOp.text : p.error ?? (p.rendererError !== undefined ? `Renderer: ${p.rendererError}` : undefined) ?? (blocked || offLine || p.note || (src && p.source ? src.describe(p.source) : p.dir)),
    lineErr: !busy && (p.error !== undefined || p.rendererError !== undefined),
    title: `${head} — ${off ? 'off here' : p.status}${p.error ? `: ${p.error}` : ''}\n${p.machine !== '' ? `${p.machine}:` : ''}${p.dir}${described ? `\n${described}` : ''}${found ? `\n${other} ${found.item.title}: ${foundText(found.item)}` : ''}`,
    exact,
    found,
    page: src && pageUrl ? { icon: src.icon, label: `Open on ${src.label}`, url: pageUrl } : null,
    actions,
    rec: p,
  };
}

function bundledRow(b: BundledRecord, exact = false, tagged = false): Row {
  const needed = b.installed ? dependentsOf(b.id, '') : [];
  const label = bundledOp.value === b.name
    ? (b.installed ? 'Uninstalling…' : 'Installing…')
    : b.installed ? 'Uninstall' : machine.value !== '' ? 'Install on this PC' : 'Install';
  return {
    key: `bundled:${b.name}`,
    name: b.id,
    version: b.version,
    tags: tagged ? ['built-in'] : [],
    kind: null,
    status: '',
    pill: { text: b.installed ? 'installed' : 'not installed', cls: b.installed ? 'active' : 'disabled' },
    badge: '',
    line: b.error ?? (needed.length > 0 ? `Required by ${needed.join(', ')}` : ''),
    lineErr: b.error !== undefined,
    title: `${b.dir}\n${b.error ?? ''}`,
    exact,
    found: undefined,
    page: null,
    actions: [{ label, primary: !b.installed, disabled: b.error !== undefined || needed.length > 0 || bundledOp.value !== null, run: () => toggleBundled(b) }],
    rec: null,
  };
}

function itemRow(item: SourceItem, exact: boolean): Row {
  const src = sourceById(item.source);
  const host = installHostOf(item); // workspace 플러그인을 원격 세션에서 보면 그 원격에 설치한다
  const busy = sourceOp.key === opKey(item.id, host);
  return {
    key: `${item.source}:${item.title}`,
    name: item.id,
    version: item.version,
    tags: [item.source],
    kind: kindOf(item.type),
    status: '',
    pill: { text: 'not installed', cls: 'disabled' },
    badge: '',
    line: busy ? sourceOp.text : item.detail,
    lineErr: false,
    title: `${item.title}\n${item.detail}`,
    exact,
    found: undefined,
    page: item.url ? { icon: src?.icon ?? 'link-external', label: `Open on ${src?.label ?? item.source}`, url: item.url } : null,
    actions: [{ label: host !== '' ? `Install on ${host}` : machine.value !== '' ? 'Install on this PC' : 'Install', primary: true, disabled: sourceOp.key !== null, run: () => install(item) }],
    rec: null,
  };
}

function hitRow(h: SearchHit): Row {
  if (h.rec) return recRow(h.rec, h.exact, h.found);
  if (h.bundled) return bundledRow(h.bundled, h.exact, true);
  return itemRow(h.item!, h.exact);
}

// VS Code Extensions 뷰처럼 절로 나눈다 — 켜짐(active·waiting) / 꺼짐 / 오류 / Built-in. 상태는 색 배지, 꺼진 행은 흐리게
// (사용자 지적 2026-09-23: 작은 글자 변화만으로는 상태가 안 보인다). 행은 VS Code 확장 목록처럼 세 줄 — 이름·버전(오른쪽에 업데이트
// 배지·출처 페이지) / 출처·경로·사유 / 상태·유형·태그(오른쪽에 주 동작 버튼과 ⚙ = 우클릭 메뉴). 켜기·끄기는 ⚙ 메뉴, 꺼진 행만
// Enable 버튼 (사용자 결정 2026-10-15). 검색 중이면 Results 한 절
// 활성 세션이 원격이면 그 원격의 설치본이 맨 위 절(SSH: <host>)이고, 이 PC 의 workspace 플러그인은 켜짐 대신 "이 세션에서 꺼짐" 절로 간다
// 원격의 설치본 절은 비어 있어도 둔다 (empty — 그 원격에 무엇이 설치되어 있는지가 이 뷰에서 보여야 한다). 로드 중이면 아직 모른다
interface Group {
  key: string;
  label: string;
  rows: Row[];
  empty?: string;
}
const groups = computed((): Group[] => {
  if (searching.value) return [{ key: 'results', label: 'Results', rows: searchHits(query.value).map(hitRow) }];
  const m = machine.value;
  const here = plugins.list.filter((p) => p.machine === '');
  const off = (p: PluginRecord): boolean => offHere(p) && p.status !== 'disabled' && p.status !== 'error';
  return [
    ...(m !== '' ? [{ key: 'remote', label: `SSH: ${m}`, rows: plugins.list.filter((p) => p.machine === m).map((p) => recRow(p)), empty: plugins.loading ? '' : `No plugins installed on ${m}.` }] : []),
    { key: 'enabled', label: m !== '' ? 'This PC · enabled' : 'Enabled', rows: here.filter((p) => (p.status === 'active' || p.status === 'waiting') && !off(p)).map((p) => recRow(p)) },
    { key: 'off', label: 'This PC · off in this session', rows: here.filter(off).map((p) => recRow(p)) },
    { key: 'disabled', label: 'Disabled', rows: here.filter((p) => p.status === 'disabled').map((p) => recRow(p)) },
    { key: 'error', label: 'Errors', rows: here.filter((p) => p.status === 'error').map((p) => recRow(p)) },
    { key: 'builtin', label: 'Built-in', rows: plugins.bundled.map((b) => bundledRow(b)) },
  ].filter((g) => g.rows.length > 0 || g.empty);
});

/** 원격 절(SSH: <host>) 머리글 우클릭 — 그 원격 단위 설정 */
function onRemoteMenu(e: MouseEvent): void {
  e.preventDefault();
  const m = machine.value;
  openContextMenu(e.clientX, e.clientY, [
    { label: `Download Through This PC on ${m}`, checked: settings.plugins.viaThisPc.includes(m), run: () => toggleVia(m) },
  ]);
}

function onContextMenu(e: MouseEvent, p: PluginRecord, found: SearchHit['found']): void {
  e.preventDefault();
  const item = found?.item;
  const m = machine.value;
  const remove = (): void => void uninstallPlugin(p).catch((err) => notify('error', `Uninstall failed: ${errText(err)}`));
  // 의존하는 플러그인이 있으면 끄기·제거를 막는다 (사용자 결정 2026-10-17) — 메뉴에 남기되 흐리게, 이유는 라벨에
  const needed = dependentsOf(p.id, p.machine);
  const why = needed.length > 0 ? ` (required by ${needed.join(', ')})` : '';
  const uninstallLabel = `${p.machine !== '' ? `Uninstall from ${p.machine}` : 'Uninstall'}${why}`;
  openContextMenu(e.clientX, e.clientY, [
    ...(item && found.step === 'older'
      ? [{ label: `Downgrade to ${foundText(item)}`, run: () => switchTo(p, item, 'Downgrade') }, { separator: true }]
      : []),
    ...(item && found.step === 'other'
      ? [{ label: `Switch to ${foundText(item)}`, run: () => switchTo(p, item, 'Switch') }, { separator: true }]
      : []),
    ...(p.id !== p.dir
      ? [p.status === 'disabled' ? { label: 'Enable', run: () => toggle(p) } : { label: `Disable${why}`, enabled: why === '', run: () => toggle(p) }, { separator: true }]
      : []),
    ...(sourceOf(p)
      ? [
          { label: 'Update', run: () => update(p) },
          { label: 'Check for Updates', run: () => void checkSourceUpdates(p) },
          { label: uninstallLabel, enabled: why === '', run: remove },
          { separator: true },
        ]
      : [
          ...(bundledUpdateOf(p) !== null ? [{ label: 'Update', run: () => update(p) }] : []),
          ...(p.machine !== '' ? [{ label: uninstallLabel, enabled: why === '', run: remove }] : []),
          ...(bundledUpdateOf(p) !== null || p.machine !== '' ? [{ separator: true }] : []),
        ]),
    ...(installableHere(p) ? [{ label: `Install on ${m}`, run: () => installRemote(p, m) }, { separator: true }] : []),
    // 새 방식 — main 은 그 세션 머신의 node 하나에서 돈다 (ticket plugin-main-renderer 2단계). 다시 띄우면 그 머신의 main 전부가 다시 켜진다
    ...(p.main
      ? [
          { label: `Restart Mains on ${p.machine || 'This PC'}`, run: () => void restartMain(p.machine).catch((err) => notify('error', `Restart failed: ${errText(err)}`)) },
          { label: 'Open Main Log', run: () => void openMainLog(p.machine).catch((err) => notify('error', `Open Main Log: ${errText(err)}`)) },
          { separator: true },
        ]
      : []),
    { label: 'Reload Plugins', run: () => void loadPlugins() },
    { label: 'Plugin Settings (Dev Folders)', run: openSettings },
  ]);
}
</script>

<template>
  <div class="plugins-view">
    <div v-if="!pluginsEnabled()" class="empty-note">Plugins are not available in this window (no backend).</div>
    <template v-else>
      <div class="search-box">
        <input
          v-model="query"
          class="search-input"
          placeholder="Search plugins (github:owner/repo)"
          spellcheck="false"
          title="Filters installed and built-in plugins. github:owner/repo[/folder][@ref] or a github.com URL also looks the repo up on GitHub (without @ref: the latest release, else the default branch). local:/absolute/path[@ref] looks up a git repository on this machine (its committed files; without @ref: HEAD)."
          @keydown.esc="query = ''"
        />
      </div>
      <div class="list">
        <template v-if="searching">
          <div v-if="lookupState.pending" class="note">Searching {{ lookupState.label }}…</div>
          <div v-else-if="lookupState.error" class="note err">{{ lookupState.error }}</div>
          <div v-if="!lookupState.pending && groups[0].rows.length === 0" class="empty-note">
            No plugins found. To look up a GitHub repository, type github:owner/repo or paste its URL. For a git repository on this machine, type local:/absolute/path. For one on the connected remote host, type remote:/absolute/path.
          </div>
        </template>
        <div v-else-if="plugins.list.length === 0 && !plugins.loading" class="empty-note">
          No plugins installed. Search github:owner/repo above, put a folder with plugin.json + main.js under the config folder's plugins/, or add a dev folder in Settings.
        </div>
        <template v-for="g in groups" :key="g.key">
          <div v-if="g.rows.length > 0 || g.empty" class="section" :class="g.key" @contextmenu="g.key === 'remote' && onRemoteMenu($event)">
            <span class="section-name">{{ g.label }}</span>
            <span class="count">{{ g.rows.length }}</span>
          </div>
          <div v-if="g.rows.length === 0 && g.empty" class="note">{{ g.empty }}</div>
          <div
            v-for="r in g.rows"
            :key="r.key"
            class="row"
            :class="[r.status, { exact: r.exact }]"
            :title="r.title"
            @contextmenu="r.rec && onContextMenu($event, r.rec, r.found)"
          >
            <span class="codicon codicon-extensions type-icon" />
            <div class="main">
              <div class="line1">
                <div class="title">
                  <span class="row-name">{{ r.name }}</span>
                  <span v-if="r.version" class="ver">{{ r.version }}</span>
                </div>
                <span v-if="r.badge" class="pill waiting badge">{{ r.badge }}</span>
                <button v-if="r.page" class="icon-btn" :title="r.page.label" @click.stop="openExternal(r.page.url)">
                  <span class="codicon" :class="`codicon-${r.page.icon}`" />
                </button>
              </div>
              <div class="line2" :class="r.lineErr ? 'err' : 'dir'">{{ r.line }}</div>
              <div class="line3">
                <div class="meta">
                  <span class="pill" :class="r.pill.cls">{{ r.pill.text }}</span>
                  <span v-if="r.kind" class="kind" :title="r.kind.title">{{ r.kind.text }}</span>
                  <span v-for="t in r.tags" :key="t" class="tag">{{ t }}</span>
                </div>
                <button
                  v-for="a in r.actions"
                  :key="a.label"
                  class="btn"
                  :class="{ primary: a.primary }"
                  :disabled="a.disabled"
                  @click.stop="a.run()"
                >{{ a.label }}</button>
                <button v-if="r.rec" class="icon-btn" title="Manage" @click.stop="onContextMenu($event, r.rec, r.found)">
                  <span class="codicon codicon-settings-gear" />
                </button>
              </div>
            </div>
          </div>
        </template>
      </div>
    </template>
  </div>
</template>

<style scoped>
.plugins-view {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  font-size: 13px;
}
.search-box {
  display: flex;
  padding: 6px 10px 6px 12px;
}
.search-input {
  flex: 1;
  min-width: 0;
  font: inherit;
  font-size: 12px;
  height: 22px;
  padding: 0 6px;
  border: 1px solid var(--vscode-input-border, transparent);
  border-radius: 2px;
  background: var(--vscode-input-background);
  color: var(--vscode-input-foreground);
  outline: none;
}
.search-input:focus {
  border-color: var(--vscode-focusBorder);
}
.note {
  padding: 4px 12px;
  font-size: 11px;
  color: var(--vscode-descriptionForeground);
}
.note.err {
  color: var(--vscode-errorForeground, #f48771);
}
.empty-note {
  padding: 8px 12px;
  color: var(--vscode-descriptionForeground);
  line-height: 1.4;
}
.list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
.section {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 22px;
  padding: 0 12px;
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  color: var(--vscode-sideBarSectionHeader-foreground, var(--vscode-foreground));
  background: var(--vscode-sideBarSectionHeader-background, rgba(128, 128, 128, 0.12));
}
.section.error .section-name {
  color: var(--vscode-errorForeground, #f48771);
}
.count {
  margin-left: auto;
  padding: 0 5px;
  border-radius: 8px;
  font-size: 10px;
  background: var(--vscode-badge-background);
  color: var(--vscode-badge-foreground);
}
.row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 10px 6px 10px;
  cursor: default;
}
.row:hover {
  background: var(--vscode-list-hoverBackground);
}
/* 검색어와 정확히 맞는 결과 */
.row.exact {
  box-shadow: inset 0 0 0 1px var(--vscode-focusBorder, #007fd4);
}
/* 꺼진 행은 글자·배지만 흐리게 — 버튼은 그대로 (VS Code 와 같다) */
.row.disabled .type-icon,
.row.disabled .title,
.row.disabled .line2,
.row.disabled .meta,
.row.disabled .badge,
.row.off .type-icon,
.row.off .title,
.row.off .line2,
.row.off .meta,
.row.off .badge {
  opacity: 0.55;
}
/* codicon 기본 글꼴 크기(16px) 규칙보다 우선하게 .codicon 을 함께 건다 */
.codicon.type-icon {
  flex: none;
  font-size: 32px;
  color: var(--vscode-icon-foreground);
}
.row.error .type-icon {
  color: var(--vscode-errorForeground, #f48771);
}
.main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
/* 세 줄 — 각 줄의 오른쪽 것(업데이트 배지·페이지 아이콘, 버튼·⚙)은 줄지 않고 왼쪽 것이 줄어든다 */
.line1,
.line3 {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  white-space: nowrap;
}
.line1 {
  height: 20px;
}
.line3 {
  height: 22px;
}
/* 이름이 먼저 — 버전이 먼저 줄고, 이름은 자리를 넘을 때만 말줄임 */
.title {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: 6px;
  overflow: hidden;
}
.row-name {
  flex-shrink: 0;
  max-width: 100%;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ver {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--vscode-descriptionForeground);
  font-size: 11px;
}
.line2 {
  min-height: 16px;
  font-size: 12px;
  line-height: 16px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* 상태·유형·태그 — 자리가 모자라면 뒤의 것부터 통째로 다음 줄(높이 밖)로 밀려 숨는다. 반쯤 잘린 배지를 남기지 않고,
   버튼 자리는 침범하지 않는다 */
.meta {
  flex: 1 1 auto;
  min-width: 0;
  height: 18px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  align-content: flex-start;
  /* 세로 간격은 밀려난 줄이 높이 안으로 비치지 않게 */
  gap: 10px 6px;
  overflow: hidden;
}
/* 유형 표 — 상태·출처 태그와 갈라 테두리만 */
.kind {
  flex: none;
  padding: 0 4px;
  font-size: 10px;
  border-radius: 2px;
  border: 1px solid var(--vscode-descriptionForeground);
  color: var(--vscode-descriptionForeground);
}
.tag {
  padding: 0 4px;
  font-size: 10px;
  border-radius: 2px;
  background: var(--vscode-badge-background);
  color: var(--vscode-badge-foreground);
}
/* 상태 배지 — 채도를 낮춘 반투명 바탕 + 같은 계열 글자색 (사용자 지적 2026-09-23: 진한 배경은 너무 튄다) */
.pill {
  flex: none;
  padding: 0 6px;
  border-radius: 8px;
  font-size: 10px;
  font-weight: 600;
  line-height: 15px;
  border: 1px solid transparent;
}
.pill.active {
  color: var(--vscode-testing-iconPassed, #73c991);
  background: rgba(115, 201, 145, 0.14);
  border-color: rgba(115, 201, 145, 0.3);
}
.pill.waiting {
  color: var(--vscode-editorWarning-foreground, #cca700);
  background: rgba(204, 167, 0, 0.12);
  border-color: rgba(204, 167, 0, 0.3);
}
.pill.disabled {
  color: var(--vscode-descriptionForeground, #999);
  background: rgba(128, 128, 128, 0.12);
  border-color: rgba(128, 128, 128, 0.3);
}
.pill.error {
  color: var(--vscode-errorForeground, #f48771);
  background: rgba(244, 135, 113, 0.12);
  border-color: rgba(244, 135, 113, 0.3);
}
.dir,
.err {
  color: var(--vscode-descriptionForeground);
}
.err {
  color: var(--vscode-errorForeground, #f48771);
}
.icon-btn {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: 3px;
  background: transparent;
  color: var(--vscode-icon-foreground);
  cursor: pointer;
}
.icon-btn:hover {
  background: var(--vscode-toolbar-hoverBackground, rgba(90, 93, 94, 0.31));
}
.btn {
  flex: none;
  font: inherit;
  font-size: 11px;
  height: 20px;
  padding: 0 8px;
  border: 1px solid var(--vscode-button-border, transparent);
  border-radius: 2px;
  background: var(--vscode-button-secondaryBackground, #3a3d41);
  color: var(--vscode-button-secondaryForeground, #fff);
  cursor: pointer;
}
.btn.primary {
  background: var(--vscode-button-background);
  color: var(--vscode-button-foreground);
}
.btn:hover {
  filter: brightness(1.15);
}
.btn:disabled {
  opacity: 0.5;
  cursor: default;
  filter: none;
}
</style>