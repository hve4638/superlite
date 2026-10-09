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
// 둘째 줄에 먼저 Uninstall 하라는 사유
import { computed, ref, watch } from 'vue';
import {
  folderName,
  loadPlugins,
  plugins,
  pluginsEnabled,
  setBundledInstalled,
  setPluginEnabled,
  uninstallPlugin,
  type BundledRecord,
  type PluginRecord,
} from '../../model/plugin';
import {
  checkSourceUpdates,
  installItem,
  lookupSources,
  lookupState,
  searchHits,
  sourceById,
  sourceOf,
  sourceOp,
  switchVersion,
  updatePlugin,
  type SearchHit,
  type SourceItem,
} from '../../model/pluginSources';
import { saveSettings } from '../../model/settings';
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
  /** 행 class — 설치본의 상태 (꺼짐은 흐리게, 오류는 아이콘 색) */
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

function toggle(p: PluginRecord): void {
  setPluginEnabled(p.id, p.status === 'disabled');
  void saveSettings().then(loadPlugins);
}

function toggleBundled(b: BundledRecord): void {
  setBundledInstalled(b.name, !b.installed).catch((e) => notify('error', `${b.installed ? 'Uninstall' : 'Install'} failed: ${errText(e)}`));
}

function update(p: PluginRecord): void {
  updatePlugin(p).catch((e) => notify('error', `Update failed: ${errText(e)}`));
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
  const busy = src !== null && sourceOp.key === name;
  const up = src && p.source ? src.updateOf(p.source) : null;
  const described = src && p.source ? `${src.label} ${src.describe(p.source)}` : '';
  const pageUrl = src && p.source ? src.pageUrl(p.source) : '';
  const head = p.id === p.dir ? p.dir : `${p.id} ${p.version}`;
  const actions: Action[] = [];
  // 검색한 버전으로 올리는 버튼이 있으면 Update 는 우클릭에만 (버튼 둘이 나란히 오르지 않게)
  if (up && found?.step !== 'upgrade') actions.push({ label: 'Update', primary: true, disabled: sourceOp.key !== null, run: () => update(p) });
  if (found?.step === 'upgrade') {
    const item = found.item;
    actions.push({ label: `Upgrade to ${item.version}`, primary: true, disabled: sourceOp.key !== null, run: () => switchTo(p, item, 'Upgrade') });
  } else if (found?.step) {
    actions.push({ label: found.step === 'older' ? 'Older version' : 'Other version', primary: false, disabled: true, run: () => {} });
  }
  if (p.id !== p.dir) actions.push({ label: p.status === 'disabled' ? 'Enable' : 'Disable', primary: p.status === 'disabled', disabled: false, run: () => toggle(p) });
  const other = found ? sourceById(found.item.source)?.label ?? found.item.source : '';
  // 다른 자리의 같은 id — relay 가 설치를 거부한다 (source.rs work). 좁은 사이드바에서 잘려도 할 일이 보이게 앞에 둔다
  const blocked = found && found.step === null ? `Uninstall first to install from ${other}. Installed from ${described || p.dir}.` : '';
  return {
    key: `rec:${p.dir}`,
    name: p.id === p.dir ? name : p.id,
    version: p.version,
    tags: [...(p.dev ? ['dev'] : []), ...(src ? [src.id] : [])],
    status: p.status,
    pill: { text: p.status === 'waiting' ? 'waiting (lazy)' : p.status, cls: p.status },
    badge: up && !busy ? `update → ${up}` : '',
    line: busy ? sourceOp.text : p.error ?? (blocked || (src && p.source ? src.describe(p.source) : p.dir)),
    lineErr: !busy && p.error !== undefined,
    title: `${head} — ${p.status}${p.error ? `: ${p.error}` : ''}\n${p.dir}${described ? `\n${described}` : ''}${found ? `\n${other} ${found.item.title}: ${foundText(found.item)}` : ''}`,
    exact,
    found,
    page: src && pageUrl ? { icon: src.icon, label: `Open on ${src.label}`, url: pageUrl } : null,
    actions,
    rec: p,
  };
}

function bundledRow(b: BundledRecord, exact = false, tagged = false): Row {
  return {
    key: `bundled:${b.name}`,
    name: b.id,
    version: b.version,
    tags: tagged ? ['built-in'] : [],
    status: '',
    pill: { text: b.installed ? 'installed' : 'not installed', cls: b.installed ? 'active' : 'disabled' },
    badge: '',
    line: b.error ?? '',
    lineErr: true,
    title: `${b.dir}\n${b.error ?? ''}`,
    exact,
    found: undefined,
    page: null,
    actions: [{ label: b.installed ? 'Uninstall' : 'Install', primary: !b.installed, disabled: b.error !== undefined, run: () => toggleBundled(b) }],
    rec: null,
  };
}

function itemRow(item: SourceItem, exact: boolean): Row {
  const src = sourceById(item.source);
  const busy = sourceOp.key === item.id;
  return {
    key: `${item.source}:${item.title}`,
    name: item.id,
    version: item.version,
    tags: [item.source],
    status: '',
    pill: { text: 'not installed', cls: 'disabled' },
    badge: '',
    line: busy ? sourceOp.text : item.detail,
    lineErr: false,
    title: `${item.title}\n${item.detail}`,
    exact,
    found: undefined,
    page: item.url ? { icon: src?.icon ?? 'link-external', label: `Open on ${src?.label ?? item.source}`, url: item.url } : null,
    actions: [{ label: 'Install', primary: true, disabled: sourceOp.key !== null, run: () => install(item) }],
    rec: null,
  };
}

function hitRow(h: SearchHit): Row {
  if (h.rec) return recRow(h.rec, h.exact, h.found);
  if (h.bundled) return bundledRow(h.bundled, h.exact, true);
  return itemRow(h.item!, h.exact);
}

// VS Code Extensions 뷰처럼 절로 나눈다 — 켜짐(active·waiting) / 꺼짐 / 오류 / Built-in. 상태는 색 배지, 꺼진 행은 흐리게,
// 켜기·끄기는 항상 보이는 버튼 (사용자 지적 2026-09-23: 작은 글자 변화만으로는 상태가 안 보인다). 검색 중이면 Results 한 절
const groups = computed(() => {
  if (searching.value) return [{ key: 'results', label: 'Results', rows: searchHits(query.value).map(hitRow) }];
  return [
    { key: 'enabled', label: 'Enabled', rows: plugins.list.filter((p) => p.status === 'active' || p.status === 'waiting').map((p) => recRow(p)) },
    { key: 'disabled', label: 'Disabled', rows: plugins.list.filter((p) => p.status === 'disabled').map((p) => recRow(p)) },
    { key: 'error', label: 'Errors', rows: plugins.list.filter((p) => p.status === 'error').map((p) => recRow(p)) },
    { key: 'builtin', label: 'Built-in', rows: plugins.bundled.map((b) => bundledRow(b)) },
  ].filter((g) => g.rows.length > 0);
});

function onContextMenu(e: MouseEvent, p: PluginRecord, found: SearchHit['found']): void {
  e.preventDefault();
  const name = folderName(p);
  const item = found?.item;
  openContextMenu(e.clientX, e.clientY, [
    ...(item && found.step === 'older'
      ? [{ label: `Downgrade to ${foundText(item)}`, run: () => switchTo(p, item, 'Downgrade') }, { separator: true }]
      : []),
    ...(item && found.step === 'other'
      ? [{ label: `Switch to ${foundText(item)}`, run: () => switchTo(p, item, 'Switch') }, { separator: true }]
      : []),
    ...(p.id !== p.dir
      ? [{ label: p.status === 'disabled' ? 'Enable' : 'Disable', run: () => toggle(p) }, { separator: true }]
      : []),
    ...(sourceOf(p)
      ? [
          { label: 'Update', run: () => update(p) },
          { label: 'Check for Updates', run: () => void checkSourceUpdates(name) },
          { label: 'Uninstall', run: () => void uninstallPlugin(name).catch((err) => notify('error', `Uninstall failed: ${errText(err)}`)) },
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
          <div v-if="g.rows.length > 0" class="section" :class="g.key">
            <span class="section-name">{{ g.label }}</span>
            <span class="count">{{ g.rows.length }}</span>
          </div>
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
                <span class="row-name">{{ r.name }}</span>
                <span v-if="r.version" class="ver">{{ r.version }}</span>
                <span v-for="t in r.tags" :key="t" class="tag">{{ t }}</span>
              </div>
              <div class="line2">
                <span class="pill" :class="r.pill.cls">{{ r.pill.text }}</span>
                <span v-if="r.badge" class="pill waiting">{{ r.badge }}</span>
                <span v-if="r.line" :class="r.lineErr ? 'err' : 'dir'">{{ r.line }}</span>
              </div>
            </div>
            <button v-if="r.page" class="icon-btn" :title="r.page.label" @click.stop="openExternal(r.page.url)">
              <span class="codicon" :class="`codicon-${r.page.icon}`" />
            </button>
            <button
              v-for="a in r.actions"
              :key="a.label"
              class="btn"
              :class="{ primary: a.primary }"
              :disabled="a.disabled"
              @click.stop="a.run()"
            >{{ a.label }}</button>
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
  padding: 0 5px;
  border-radius: 8px;
  font-size: 10px;
  background: var(--vscode-badge-background);
  color: var(--vscode-badge-foreground);
}
.row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 10px 5px 8px;
  cursor: default;
}
.row:hover {
  background: var(--vscode-list-hoverBackground);
}
/* 검색어와 정확히 맞는 결과 */
.row.exact {
  box-shadow: inset 0 0 0 1px var(--vscode-focusBorder, #007fd4);
}
.row.disabled .main {
  opacity: 0.55;
}
.type-icon {
  flex: none;
  font-size: 22px;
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
.line1,
.line2 {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  white-space: nowrap;
}
.row-name {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ver {
  color: var(--vscode-descriptionForeground);
  font-size: 11px;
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
  font-size: 11px;
  overflow: hidden;
  text-overflow: ellipsis;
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