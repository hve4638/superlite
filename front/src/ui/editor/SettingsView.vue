<script setup lang="ts">
// 사용자 설정 폼 탭 (ticket user-settings) — model/settings 의 원장을 폼으로 편집한다. 항목이 바뀌면(change)
// 즉시 저장 (VS Code 설정 UI 와 같이 저장 버튼 없음). 원문 편집은 "Open Settings (JSON)" 탭.
// 왼쪽 분류 목록에서 고른 분류의 절만 보인다 — 고른 분류는 탭(page)에 남는다 (ticket notify-box-options-design, 사용자 결정 2026-11-23)
import { computed } from 'vue';
import { LANGUAGES } from '../../model/languages';
import { saveSettings, settings, settingsEnabled, type HtmlOpen, type RestoreWindows } from '../../model/settings';
import { openSettingsJson } from '../../model/configfiles';
import { inApp } from '../../model/window';
import { loadPlugins, pluginsEnabled } from '../../model/plugin';
import { loadMarket } from '../../model/pluginSources';
import { pluginSettingValue, setEntrySetting, visibleSettingsSections, type PluginSettingsEntry } from '../../model/pluginViews';
import type { SettingItem } from '../../../../plugin-api';
import { llmKey, refreshLlmKey, setLlmKey } from '../../model/llm';
import { errText, notify } from '../../model/notifications';
import { SETTINGS_PAGES, type SettingsPage, type SettingsTab } from '../../model/editors';
import NotifySettings from './NotifySettings.vue';

const props = defineProps<{ tab: SettingsTab }>();
const PAGE_LABEL: Record<SettingsPage, string> = {
  links: 'Links', window: 'Window', editor: 'Editor', ai: 'AI Model', plugins: 'Plugins', notifications: 'Notifications',
};
const page = computed<SettingsPage>(() => props.tab.page ?? SETTINGS_PAGES[0]);

const enabled = settingsEnabled();

function setRestore(e: Event): void {
  settings.restoreWindows = (e.target as HTMLSelectElement).value as RestoreWindows;
  void saveSettings();
}

function setHtmlOpen(e: Event): void {
  settings.htmlOpen = (e.target as HTMLSelectElement).value as HtmlOpen;
  void saveSettings();
}

function setMenuIcons(e: Event): void {
  settings.contextMenu.icons = (e.target as HTMLInputElement).checked;
  void saveSettings();
}

// 메인 창 AFK (ticket plugin-main-renderer) — 0 이하·숫자 아님은 무시하고 입력란을 지금 값으로 되돌린다
function setAfk(e: Event): void {
  const el = e.target as HTMLInputElement;
  const v = Number(el.value);
  if (Number.isFinite(v) && v > 0) {
    settings.mainWindow.afkMinutes = v;
    void saveSettings();
  } else el.value = String(settings.mainWindow.afkMinutes);
}

/** 줄 목록 ↔ textarea 본문 */
const internalText = computed(() => settings.urlOpen.internal.join('\n'));
const externalText = computed(() => settings.urlOpen.external.join('\n'));
function setList(key: 'internal' | 'external', e: Event): void {
  settings.urlOpen[key] = (e.target as HTMLTextAreaElement).value.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  void saveSettings();
}

// 언어 목록 — 레지스트리 전부 + plaintext (레지스트리 밖 기본값)
const languages = [...LANGUAGES.map((d) => ({ id: d.id, label: d.label })), { id: 'plaintext', label: 'Plain Text' }];
function setWrap(id: string, e: Event): void {
  const on = (e.target as HTMLInputElement).checked;
  if (on) settings.wordWrap[id] = true;
  else delete settings.wordWrap[id];
  void saveSettings();
}

function setNativeBrowserTab(e: Event): void {
  settings.experimental.nativeBrowserTab = (e.target as HTMLInputElement).checked;
  void saveSettings();
}

// 플러그인 개발 폴더 (ticket plugin-core) — 한 줄에 절대 경로 하나. 저장 뒤 바로 재로드. 목록·켜고 끄기는 액티비티바 Plugins 뷰
const pluginsOn = pluginsEnabled();
const devFoldersText = computed(() => settings.plugins.devFolders.join('\n'));
function setDevFolders(e: Event): void {
  settings.plugins.devFolders = (e.target as HTMLTextAreaElement).value.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  void saveSettings().then(loadPlugins);
}

// 마켓플레이스 (ticket plugin-marketplace-source) — 빈 값이면 내장 공식 저장소. 저장 뒤 바로 다시 읽어 Plugins 뷰 목록이 따라온다
function setMarketplace(e: Event): void {
  settings.plugins.marketplace = (e.target as HTMLInputElement).value.trim();
  void saveSettings().then(() => loadMarket());
}

// LLM 모델 (ticket llm-model-config) — 주소·모델은 settings.json, 키는 relay 의 OS 자격 증명 저장소(없으면 relay 메모리). 키 칸은
// 쓰기 전용 — 저장한 키를 다시 보여 주지 않고 저장 자리만 알린다
if (enabled) void refreshLlmKey().catch(() => {});
function setLlm(key: 'url' | 'model', e: Event): void {
  settings.llm[key] = (e.target as HTMLInputElement).value.trim();
  void saveSettings();
}
async function saveLlmKey(e: Event): Promise<void> {
  const el = e.target as HTMLInputElement;
  try {
    await setLlmKey(el.value);
    el.value = '';
  } catch (err) {
    notify('error', `Failed to save the API key: ${errText(err)}`);
  }
}
const llmKeyText = computed(() => llmKey.stored === 'keychain' ? 'Stored in the OS credential store.'
  : llmKey.stored === 'memory' ? 'Stored in memory only: this machine has no OS credential store, so enter the key again after superlite restarts.'
  : 'Not set.');

// 플러그인 설정 절 (api.settings.register, ticket plugin-views) — 항목 type 별 입력, 값은 plugin-storage 의 $settings
function pluginValue(entry: PluginSettingsEntry, it: SettingItem): string | number | boolean {
  const v = pluginSettingValue(entry, it.key);
  if (it.type === 'boolean') return v === true;
  if (it.type === 'number') return typeof v === 'number' ? v : '';
  return typeof v === 'string' ? v : '';
}
function setPluginValue(entry: PluginSettingsEntry, it: SettingItem, e: Event): void {
  const el = e.target as HTMLInputElement | HTMLSelectElement;
  const v: unknown = it.type === 'boolean' ? (el as HTMLInputElement).checked : it.type === 'number' ? (el.value === '' ? undefined : Number(el.value)) : el.value;
  void setEntrySetting(entry, it.key, v);
}
</script>

<template>
  <div class="settings-view">
    <nav class="nav">
      <div v-for="p in SETTINGS_PAGES" :key="p" class="nav-item" :class="{ on: p === page }" @click="tab.page = p">{{ PAGE_LABEL[p] }}</div>
    </nav>
    <div class="page">
      <div class="head">
        <h1>{{ PAGE_LABEL[page] }}</h1>
        <a class="link" @click="openSettingsJson()">Open Settings (JSON)</a>
      </div>
      <p v-if="!enabled" class="warn">Settings cannot be saved in this window (no backend). Changes below apply until reload only.</p>

      <section v-if="page === 'links'">
        <h2>URL: Open Links</h2>
        <p class="desc">
          Where a link opens (terminal Ctrl+click): an internal URL tab or the external browser. One host per line;
          <code>google.com</code> also matches its subdomains, ports are ignored. <code>[IP]</code> matches any IP address,
          <code>[DOMAIN]</code> any domain name, <code>*</code> anything. When both lists match, the more specific line wins
          (exact host › subdomain › [IP]/[DOMAIN] › *), ties go to internal. Unlisted hosts open externally.
        </p>
        <div class="lists">
          <label>
            <span>Open internally (URL tab)</span>
            <textarea :value="internalText" spellcheck="false" rows="6" placeholder="localhost&#10;[IP]" @change="setList('internal', $event)" />
          </label>
          <label>
            <span>Open externally (browser)</span>
            <textarea :value="externalText" spellcheck="false" rows="6" placeholder="naver.com&#10;*" @change="setList('external', $event)" />
          </label>
        </div>
      </section>

      <!-- 실험 기능 (ticket browser-tab-full) — 데스크톱 앱만. URL 탭에 관한 설정이라 Links 분류에 둔다 -->
      <section v-if="page === 'links' && inApp">
        <h2>Experimental: Native Browser Tab</h2>
        <p class="desc">
          Open URL tabs in a real browser view instead of a frame. Sign-ins and cookies work like a normal browser, sites
          that refuse frames open, the address bar follows the page, and DevTools is available. Open URL tabs reload when
          you change this.
        </p>
        <label class="check">
          <input type="checkbox" :checked="settings.experimental.nativeBrowserTab" @change="setNativeBrowserTab($event)">
          Use the native browser for URL tabs
        </label>
      </section>

      <section v-if="page === 'window'">
        <h2>Window: Restore Windows</h2>
        <p class="desc">
          After an abnormal exit (shutdown, killed process, update install) reopen the windows that were open, with all
          their session tabs. Closing a window with × is a normal exit and nothing is restored.
          <template v-if="!inApp">Applies to the desktop app only.</template>
        </p>
        <select class="select" :value="settings.restoreWindows" @change="setRestore($event)">
          <option value="none">none — always start with an empty session</option>
          <option value="one">one — the last focused window</option>
          <option value="all">all — every window</option>
        </select>
      </section>

      <section v-if="page === 'window'">
        <h2>Window: Away After</h2>
        <p class="desc">
          Minutes without keyboard or mouse input before this window counts as away. When several windows have the
          same terminal open, shell commands (superlite open, card new …) and git credential prompts go to the main
          window, and an away window is picked last. A pinned window or the window that last focused the card stays main.
        </p>
        <input class="num" type="number" min="1" :value="settings.mainWindow.afkMinutes" @change="setAfk($event)">
      </section>

      <section v-if="page === 'window'">
        <h2>Window: Context Menu Icons</h2>
        <p class="desc">Show an icon in front of each right-click menu item. Check marks are shown either way.</p>
        <label class="check">
          <input type="checkbox" :checked="settings.contextMenu.icons" @change="setMenuIcons($event)">
          Show icons in context menus
        </label>
      </section>

      <section v-if="page === 'editor'">
        <h2>Editor: HTML Open</h2>
        <p class="desc">
          What opens when you open an .html file: a preview tab or the source editor. Ctrl+Shift+V switches the tab
          in place either way. Search results and terminal links with a line number always open the source.
        </p>
        <select class="select" :value="settings.htmlOpen" @change="setHtmlOpen($event)">
          <option value="preview">preview — rendered HTML</option>
          <option value="source">source — editor</option>
        </select>
      </section>

      <section v-if="page === 'editor'">
        <h2>Editor: Word Wrap</h2>
        <p class="desc">Default word wrap for new editor tabs, by language. Alt+Z still toggles the current tab only.</p>
        <div class="langs">
          <label v-for="l in languages" :key="l.id">
            <input type="checkbox" :checked="settings.wordWrap[l.id] === true" @change="setWrap(l.id, $event)">
            <span>{{ l.label }}</span>
          </label>
        </div>
      </section>

      <section v-if="page === 'ai' && enabled">
        <h2>AI Model</h2>
        <p class="desc">
          An OpenAI-compatible Chat Completions endpoint that plugins can ask (experimental). Requests are sent from this
          machine, also for remote sessions, and the API key never leaves it.
        </p>
        <div class="plugin-items">
          <label class="plugin-item">
            <span class="plugin-item-label">URL</span>
            <input class="text" type="text" :value="settings.llm.url" spellcheck="false" placeholder="https://api.openai.com/v1" @change="setLlm('url', $event)">
            <span class="hint">/chat/completions is added unless the URL already ends with it.</span>
          </label>
          <label class="plugin-item">
            <span class="plugin-item-label">Model</span>
            <input class="text" type="text" :value="settings.llm.model" spellcheck="false" placeholder="gpt-4o-mini" @change="setLlm('model', $event)">
          </label>
          <label class="plugin-item">
            <span class="plugin-item-label">API Key</span>
            <input class="text" type="password" autocomplete="off" spellcheck="false" :placeholder="llmKey.stored ? 'Enter a new key to replace it' : ''" @change="saveLlmKey($event)">
            <span class="hint">
              {{ llmKeyText }}
              <a v-if="llmKey.stored" class="link" @click="setLlmKey('').catch((err) => notify('error', `Failed to clear the API key: ${errText(err)}`))">Clear</a>
            </span>
            <span v-if="llmKey.loaded && !llmKey.keychain && !llmKey.stored" class="hint">This machine has no OS credential store, so a key is kept in memory only.</span>
          </label>
        </div>
      </section>

      <section v-if="page === 'plugins'">
        <h2>Plugins: Dev Folders</h2>
        <p class="desc">
          Plugins are folders with a <code>plugin.json</code> and an ESM <code>main.js</code> under the config folder of
          this machine (<code>plugins/&lt;id&gt;/</code>). The Plugins view in the activity bar lists them and enables or
          disables each one. Dev folders (one absolute path per line, a plugin folder or a folder of plugin folders) are
          also loaded, and reloaded whenever their files change.
        </p>
        <p v-if="!pluginsOn" class="warn">Plugins are not available in this window (no backend).</p>
        <label v-else class="dev">
          <textarea :value="devFoldersText" spellcheck="false" rows="3" placeholder="/home/me/my-plugin" @change="setDevFolders($event)" />
        </label>
      </section>

      <section v-if="page === 'plugins' && pluginsOn">
        <h2>Plugins: Marketplace</h2>
        <p class="desc">
          The repository the Plugins view lists plugins from. It needs a <code>marketplace.json</code> at its top level.
          Leave this empty for the official marketplace.
        </p>
        <label class="dev">
          <input class="text" type="text" :value="settings.plugins.marketplace" spellcheck="false" placeholder="github:owner/repo[@ref] or local:/absolute/path[@ref]" @change="setMarketplace($event)">
        </label>
      </section>

      <!-- 플러그인이 등록한 설정 절 (ticket plugin-views) -->
      <template v-if="page === 'plugins'">
        <section v-for="s in visibleSettingsSections()" :key="s.key">
          <h2>Plugin: {{ s.section.title }}</h2>
          <p v-if="s.section.description" class="desc">{{ s.section.description }}</p>
          <div class="plugin-items">
            <label v-for="it in s.section.items" :key="it.key" class="plugin-item">
              <span class="plugin-item-label">{{ it.label }}</span>
              <input v-if="it.type === 'boolean'" type="checkbox" :checked="pluginValue(s, it) === true" @change="setPluginValue(s, it, $event)">
              <select v-else-if="it.type === 'enum'" class="select" :value="pluginValue(s, it)" @change="setPluginValue(s, it, $event)">
                <option v-for="o in it.options" :key="o" :value="o">{{ o }}</option>
              </select>
              <input v-else-if="it.type === 'number'" class="text" type="number" :value="pluginValue(s, it)" @change="setPluginValue(s, it, $event)">
              <input v-else class="text" type="text" :value="pluginValue(s, it)" spellcheck="false" @change="setPluginValue(s, it, $event)">
              <span v-if="it.description" class="hint">{{ it.description }}</span>
            </label>
          </div>
        </section>
      </template>
      <NotifySettings v-if="page === 'notifications'" />
    </div>
  </div>
</template>

<style scoped>
.settings-view {
  flex: 1;
  min-height: 0;
  display: flex;
  color: var(--vscode-foreground);
  background: var(--vscode-editor-background);
}
/* 왼쪽 분류 목록 */
.nav {
  flex: none;
  width: 170px;
  padding: 18px 0;
  border-right: 1px solid var(--vscode-panel-border, transparent);
  user-select: none;
}
.nav-item {
  height: 26px;
  display: flex;
  align-items: center;
  padding-left: 18px;
  cursor: pointer;
  color: var(--vscode-descriptionForeground);
}
.nav-item:hover {
  color: var(--vscode-foreground);
  background: var(--vscode-list-hoverBackground);
}
.nav-item.on {
  color: var(--vscode-list-activeSelectionForeground, var(--vscode-foreground));
  background: var(--vscode-list-activeSelectionBackground);
}
.page {
  flex: 1;
  min-width: 0;
  overflow: auto;
  padding: 16px 32px 48px;
  user-select: text;
}
.head {
  display: flex;
  align-items: baseline;
  gap: 16px;
  max-width: 800px;
}
h1 {
  font-size: 20px;
  font-weight: 600;
  margin: 8px 0 12px;
}
h2 {
  font-size: 14px;
  font-weight: 600;
  margin: 24px 0 6px;
}
.link {
  cursor: pointer;
  color: var(--vscode-textLink-foreground);
}
.link:hover {
  text-decoration: underline;
}
.warn {
  color: var(--vscode-errorForeground, #f48771);
}
.desc {
  max-width: 800px;
  margin: 0 0 10px;
  color: var(--vscode-descriptionForeground);
  line-height: 1.5;
}
code {
  font-family: var(--vscode-editor-font-family, monospace);
  background: var(--vscode-textCodeBlock-background, rgba(128, 128, 128, 0.2));
  padding: 0 3px;
  border-radius: 2px;
}
.lists {
  display: flex;
  gap: 16px;
  max-width: 800px;
}
.lists label {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
textarea {
  font-family: var(--vscode-editor-font-family, monospace);
  font-size: 13px;
  padding: 4px 6px;
  border: 1px solid var(--vscode-input-border);
  border-radius: 2px;
  background: var(--vscode-input-background);
  color: var(--vscode-input-foreground);
  resize: vertical;
  outline: none;
}
textarea:focus {
  border-color: var(--vscode-focusBorder);
}
.select {
  font: inherit;
  height: 26px;
  padding: 0 6px;
  border: 1px solid var(--vscode-input-border);
  border-radius: 2px;
  background: var(--vscode-input-background);
  color: var(--vscode-input-foreground);
  outline: none;
}
.select:focus {
  border-color: var(--vscode-focusBorder);
}
.num {
  font: inherit;
  width: 80px;
  height: 26px;
  padding: 0 6px;
  border: 1px solid var(--vscode-input-border);
  border-radius: 2px;
  background: var(--vscode-input-background);
  color: var(--vscode-input-foreground);
  outline: none;
}
.num:focus {
  border-color: var(--vscode-focusBorder);
}
.langs {
  display: grid;
  grid-template-columns: repeat(auto-fill, 180px);
  gap: 4px 12px;
  max-width: 800px;
}
.langs label {
  display: flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}
.check {
  display: flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}
/* 플러그인 설정 항목 — 라벨 / 입력 / 설명 세로 묶음 */
.plugin-items {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.plugin-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-width: 480px;
}
.plugin-item-label {
  font-weight: 600;
}
.plugin-item input[type='checkbox'] {
  align-self: flex-start;
}
.plugin-item .text {
  padding: 4px 6px;
  background: var(--vscode-input-background);
  color: var(--vscode-input-foreground);
  border: 1px solid var(--vscode-input-border, transparent);
  border-radius: 2px;
  font: inherit;
}
.plugin-item .text:focus {
  outline: 1px solid var(--vscode-focusBorder);
  outline-offset: -1px;
}
.plugin-item .hint {
  color: var(--vscode-descriptionForeground);
  font-size: 12px;
}
.dev {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-width: 800px;
}
</style>
