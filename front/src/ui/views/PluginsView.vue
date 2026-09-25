<script setup lang="ts">
// 플러그인 뷰 (ticket plugin-core) — VS Code Extensions 뷰 자리. model/plugin.plugins 목록을 행으로: 이름·버전·dev 표식·
// 상태, hover 액션으로 켜고 끄기(다음 로드부터). 우클릭 메뉴는 Enable/Disable·Reload Plugins. 개발 폴더 목록은 설정 탭
// (사용자 결정 2026-09-23 — 설정 탭 절 대신 액티비티바 항목). 맨 아래 Built-in 절은 앱에 동봉된 플러그인(plugins.bundled)
// 으로 Install/Uninstall — 설치는 설치 폴더로 복사라 위 절에 보통 플러그인으로 나타난다 (ticket orchestration-plugin)
import { computed } from 'vue';
import { loadPlugins, plugins, pluginsEnabled, setBundledInstalled, setPluginEnabled, type BundledRecord, type PluginRecord } from '../../model/plugin';
import { saveSettings } from '../../model/settings';
import { errText, notify } from '../../model/notifications';
import { openSettings } from '../../model/editors';
import { openContextMenu } from '../../model/workbench';

// VS Code Extensions 뷰처럼 절로 나눈다 — 켜짐(active·waiting) / 꺼짐 / 오류. 상태는 색 배지, 꺼진 행은 흐리게,
// 켜기·끄기는 항상 보이는 버튼 (사용자 지적 2026-09-23: 작은 글자 변화만으로는 상태가 안 보인다)
const sections = computed(() => [
  { key: 'enabled', label: 'Enabled', rows: plugins.list.filter((p) => p.status === 'active' || p.status === 'waiting') },
  { key: 'disabled', label: 'Disabled', rows: plugins.list.filter((p) => p.status === 'disabled') },
  { key: 'error', label: 'Errors', rows: plugins.list.filter((p) => p.status === 'error') },
].filter((s) => s.rows.length > 0));

function toggle(p: PluginRecord): void {
  setPluginEnabled(p.id, p.status === 'disabled');
  void saveSettings().then(loadPlugins);
}

function toggleBundled(b: BundledRecord): void {
  setBundledInstalled(b.name, !b.installed).catch((e) => notify('error', `${b.installed ? 'Uninstall' : 'Install'} failed: ${errText(e)}`));
}

function tooltip(p: PluginRecord): string {
  const head = p.id === p.dir ? p.dir : `${p.id} ${p.version}`;
  return `${head} — ${p.status}${p.error ? `: ${p.error}` : ''}\n${p.dir}`;
}

function onContextMenu(e: MouseEvent, p: PluginRecord): void {
  e.preventDefault();
  openContextMenu(e.clientX, e.clientY, [
    ...(p.id !== p.dir
      ? [{ label: p.status === 'disabled' ? 'Enable' : 'Disable', run: () => toggle(p) }, { separator: true }]
      : []),
    { label: 'Reload Plugins', run: () => void loadPlugins() },
    { label: 'Plugin Settings (Dev Folders)', run: openSettings },
  ]);
}
</script>

<template>
  <div class="plugins-view">
    <div v-if="!pluginsEnabled()" class="empty-note">Plugins are not available in this window (no backend).</div>
    <div v-else class="list">
      <div v-if="plugins.list.length === 0 && !plugins.loading" class="empty-note">
        No plugins installed. Put a folder with plugin.json + main.js under the config folder's plugins/ or add a dev folder in Settings.
      </div>
      <template v-for="s in sections" :key="s.key">
        <div class="section" :class="s.key">
          <span class="section-name">{{ s.label }}</span>
          <span class="count">{{ s.rows.length }}</span>
        </div>
        <div
          v-for="p in s.rows"
          :key="p.dir"
          class="row"
          :class="p.status"
          :title="tooltip(p)"
          @contextmenu="onContextMenu($event, p)"
        >
          <span class="codicon codicon-extensions type-icon" />
          <div class="main">
            <div class="line1">
              <span class="row-name">{{ p.id === p.dir ? p.dir.split('/').pop() : p.id }}</span>
              <span v-if="p.version" class="ver">{{ p.version }}</span>
              <span v-if="p.dev" class="tag">dev</span>
            </div>
            <div class="line2">
              <span class="pill" :class="p.status">{{ p.status === 'waiting' ? 'waiting (lazy)' : p.status }}</span>
              <span v-if="p.error" class="err">{{ p.error }}</span>
              <span v-else class="dir">{{ p.dir }}</span>
            </div>
          </div>
          <button
            v-if="p.id !== p.dir"
            class="btn"
            :class="{ primary: p.status === 'disabled' }"
            @click.stop="toggle(p)"
          >{{ p.status === 'disabled' ? 'Enable' : 'Disable' }}</button>
        </div>
      </template>
      <template v-if="plugins.bundled.length > 0">
        <div class="section builtin">
          <span class="section-name">Built-in</span>
          <span class="count">{{ plugins.bundled.length }}</span>
        </div>
        <div v-for="b in plugins.bundled" :key="b.name" class="row" :title="`${b.dir}\n${b.error ?? ''}`">
          <span class="codicon codicon-extensions type-icon" />
          <div class="main">
            <div class="line1">
              <span class="row-name">{{ b.id }}</span>
              <span v-if="b.version" class="ver">{{ b.version }}</span>
            </div>
            <div class="line2">
              <span class="pill" :class="b.installed ? 'active' : 'disabled'">{{ b.installed ? 'installed' : 'not installed' }}</span>
              <span v-if="b.error" class="err">{{ b.error }}</span>
            </div>
          </div>
          <button class="btn" :class="{ primary: !b.installed }" :disabled="b.error !== undefined" @click.stop="toggleBundled(b)">
            {{ b.installed ? 'Uninstall' : 'Install' }}
          </button>
        </div>
      </template>
    </div>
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
</style>