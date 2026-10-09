// 플러그인 화면 (ticket plugin-views, decision/plugin-architecture C·D). api.views·sidebar·settings·commands 와 notify 의 카드 대상을
// 채운다 — plugin.ts createApi 가 여기의 create*Api(id) 를 붙인다. 뷰 레지스트리는 플러그인 id → 뷰 id → 정의(mount/unmount/files)
// 이고, 탭은 kind 'plugin' 하나(editors.PluginTab — pluginId·viewId·state 만 기억)라 플러그인마다 kind 가 늘지 않는다. 그리는 것은
// ui/editor/PluginView(Shadow DOM 슬롯, 탭·카드·사이드바 공용)이며 레지스트리가 반응형이라 플러그인이 늦게(복원 뒤·재로드 뒤)
// 등록해도 자리가 채워진다. 파일 대응(openFor)은 register 옵션 files glob 이 규칙이다 (사용자 확정 2026-09-24) — editors.openFile 이
// 편집기 탭을 만들기 전에 setViewOpener 훅으로 묻고, 맞는 뷰가 없으면 pluginBus.wakePlugins(`file:<경로>`) 로 waiting 플러그인을
// 깨운 뒤 다시 찾는다. 카드로 열기는 덱 모델(card-hierarchy) 위 — editors.openCardInDeck.
// 설정값은 plugin-storage 의 `$settings` 키(사용자 확정 2026-09-24, 추가 와이어 없음). 명령은 commands.ts 감싸기(키바인딩 없음).
// 등록 해제는 plugin.onPluginDeactivate 훅 — plugin.ts 와 순환 import 라 훅 부착은 첫 create*Api 호출 때(ensureHooked) 한다.
import { reactive } from '@vue/reactivity';
import type {
  NotifyAction, OpenViewOpts, PluginCommands, PluginSettings, PluginSidebar, PluginViewDef, PluginViews, Severity, SettingItem, SettingsSection, SidebarItem,
} from '../../../plugin-api';
import { createStorage, onPluginDeactivate, plugins } from './plugin';
import { ctx } from './ctx';
import { wakePlugins } from './pluginBus';
import { baseName, editors, insertTab, openCardInDeck, setActiveCard, setActiveTab, setViewOpener, type PluginTab, type Tab, type TabHolder } from './editors';
import { registerCommand, unregisterCommands } from './commands';
import { globToRegExp } from './glob';
import { showViewlet, workbench } from './workbench';
import { errText, notify } from './notifications';
import { pushCardNotice, type CardNotice, type CardNoticeAction } from './terminal';
import { activateSession, sessionCtxOf, sessions } from './sessions';

// ---- 뷰 레지스트리

/** pluginId → viewId → 정의. 반응형 — PluginView 슬롯이 정의 도착을 지켜본다 (복원된 탭이 플러그인 로드 전에 먼저 선다) */
export const viewRegistry = reactive(new Map<string, Map<string, PluginViewDef>>());

export function viewDef(pluginId: string, viewId: string): PluginViewDef | undefined {
  return viewRegistry.get(pluginId)?.get(viewId);
}

/** 탭 id 규칙 — 'plugin:'+pluginId+'/'+viewId(+':'+key). key 없는 뷰는 창에 하나 */
export function pluginTabId(pluginId: string, viewId: string, key?: string): string {
  return `plugin:${pluginId}/${viewId}${key !== undefined ? `:${key}` : ''}`;
}

function viewFor(path: string): { pluginId: string; viewId: string } | null {
  for (const [pluginId, views] of viewRegistry) {
    for (const [viewId, def] of views) {
      if (def.files?.some((g) => globToRegExp(g).test(path))) return { pluginId, viewId };
    }
  }
  return null;
}

// ---- 탭 찾기 (활성 세션의 그룹·카드 목록)

interface TabLoc {
  groupId: number;
  holder: TabHolder;
  hostTabId?: string;
  tab: Tab;
}

function findTab(id: string, groups = editors.groups): TabLoc | null {
  for (const g of groups) {
    for (const t of g.tabs) {
      if (t.id === id) return { groupId: g.id, holder: g, tab: t };
      const c = t.kind === 'deck' ? t.cards.tabs.find((c) => c.id === id) : undefined;
      if (c && t.kind === 'deck') return { groupId: g.id, holder: t.cards, hostTabId: t.id, tab: c };
    }
  }
  return null;
}

function activateLoc(loc: TabLoc): void {
  if (loc.hostTabId !== undefined) setActiveCard(loc.groupId, loc.hostTabId, loc.tab.id);
  else setActiveTab(loc.groupId, loc.tab.id);
}

/** 뷰 열기 — 같은 id(뷰 + key)의 탭·카드가 있으면 활성화만(state 가 주어지면 갱신). 없으면 탭(기본) 또는 덱의 카드로 */
export function openView(pluginId: string, viewId: string, state?: unknown, opts?: OpenViewOpts & { title?: string }): void {
  const def = viewDef(pluginId, viewId);
  if (def === undefined) throw new Error(`plugin "${pluginId}" has no view "${viewId}"`);
  const id = pluginTabId(pluginId, viewId, opts?.key);
  const existing = findTab(id);
  if (existing !== null) {
    if (state !== undefined && existing.tab.kind === 'plugin') existing.tab.state = state;
    activateLoc(existing);
    return;
  }
  const tab: PluginTab = {
    kind: 'plugin', id, path: '', name: opts?.title ?? def.title ?? viewId, dirty: false, preview: false,
    pluginId, viewId, ...(state !== undefined ? { state } : {}), ...(def.icon !== undefined ? { icon: def.icon } : {}),
  };
  if (opts?.as === 'card') {
    // 보존 card (ticket deck-card-model) — 덱에 앉힌 뒤 상태 보관소에 등록한다 (같은 deck 을 연 모든 자리에 나타난다)
    if (opts.preserve) tab.preserve = true;
    if (!(opts.near !== undefined && openNear(tab, opts.near))) openCardInDeck(tab, opts.deck);
    if (opts.preserve) {
      const placed = findTab(id);
      if (placed?.tab.kind === 'plugin') ctx().decks.preservePluginCard(placed.tab, opts.key);
    }
  } else insertTab(tab);
}

/** 요청자 카드(VerbContext.tmux) 옆에 뒤에서 — 내장 card.new 와 같은 자리 찾기 (terminals.list → hostTabFor), addCard quiet 라
 *  요청자 화면을 빼앗지 않는다. 그 카드가 이 창의 탭에 없으면 false (deck 규칙으로) */
function openNear(tab: PluginTab, near: string): boolean {
  const { terminals, editors: ed } = ctx();
  const mine = terminals.terminals.list.find((t) => t.tmux?.id === near);
  const place = mine ? terminals.hostTabFor(mine.id) : null;
  return place !== null && ed.addCard(place.tabId, tab, { groupId: place.groupId, quiet: true });
}

/** files glob 이 맞는 뷰로 path 를 연다 (탭, state {path}, key path) — editors.openFile 의 훅이자 api.views.openFor */
export async function openViewFor(path: string): Promise<boolean> {
  let hit = viewFor(path);
  if (hit === null) {
    await wakePlugins(`file:${path}`);
    hit = viewFor(path);
  }
  if (hit === null) return false;
  openView(hit.pluginId, hit.viewId, { path }, { key: path, title: baseName(path) });
  return true;
}
setViewOpener(openViewFor);

// ---- 사이드바 뷰릿

export interface PluginSidebarEntry extends SidebarItem {
  /** ViewletId — 'plugin:'+pluginId+'/'+id */
  viewletId: `plugin:${string}`;
  pluginId: string;
  id: string;
  badge?: string | number | null;
}
/** 액티비티바가 그리는 플러그인 항목 (등록 순) */
export const sidebarItems = reactive([] as PluginSidebarEntry[]);

export function sidebarEntry(viewletId: string): PluginSidebarEntry | undefined {
  return sidebarItems.find((s) => s.viewletId === viewletId);
}

// 액티비티바의 플러그인 항목 순서 (사용자 요청 2026-09-24) — 사용자가 끌어 바꾸고, 세션·워크스페이스 무관 창 단위라 localStorage.
// 저장된 순서에 있는 것이 그 순서로 앞, 없는 것(새 플러그인)은 등록 순으로 뒤
const ORDER_KEY = 'superlite.pluginSidebarOrder';
function loadOrder(): string[] {
  try {
    const p = JSON.parse(localStorage.getItem(ORDER_KEY) ?? '') as unknown;
    return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}
const sidebarOrder = reactive({ ids: loadOrder() });

/** 액티비티바가 그리는 순서의 플러그인 항목 */
export function orderedSidebarItems(): PluginSidebarEntry[] {
  const rank = (s: PluginSidebarEntry): number => {
    const i = sidebarOrder.ids.indexOf(s.viewletId);
    return i === -1 ? sidebarOrder.ids.length + sidebarItems.indexOf(s) : i;
  };
  return [...sidebarItems].sort((a, b) => rank(a) - rank(b));
}

/** 항목 id 를 before(뷰릿 id) 앞으로, null 이면 맨 뒤로 — 순서를 저장한다 */
export function moveSidebarItem(id: string, before: string | null): void {
  const ids: string[] = orderedSidebarItems().map((s) => s.viewletId).filter((x) => x !== id);
  const at = before === null ? ids.length : ids.indexOf(before);
  ids.splice(at === -1 ? ids.length : at, 0, id);
  sidebarOrder.ids = ids;
  localStorage.setItem(ORDER_KEY, JSON.stringify(ids));
}

// ---- 설정 절

export interface PluginSettingsEntry {
  pluginId: string;
  section: SettingsSection;
  /** 저장된 값 (plugin-storage `$settings`) — 없는 키는 항목 default */
  values: Record<string, unknown>;
  loaded: boolean;
}
/** 설정 탭이 그리는 플러그인 절 (등록 순) */
export const settingsSections = reactive([] as PluginSettingsEntry[]);
const settingsListeners = new Map<string, Set<(key: string, value: unknown) => void>>();
const SETTINGS_KEY = '$settings';

function itemDefault(it: SettingItem | undefined): unknown {
  return it?.default;
}

/** 항목의 현재 값 — 저장값 ?? default */
export function pluginSettingValue(entry: PluginSettingsEntry, key: string): unknown {
  return key in entry.values ? entry.values[key] : itemDefault(entry.section.items.find((i) => i.key === key));
}

/** 설정 탭의 변경 — 저장하고 플러그인 onChange 에 알린다 */
export async function setPluginSetting(pluginId: string, key: string, value: unknown): Promise<void> {
  const entry = settingsSections.find((s) => s.pluginId === pluginId);
  if (entry === undefined) return;
  entry.values = { ...entry.values, [key]: value };
  try {
    await createStorage(pluginId).set(SETTINGS_KEY, entry.values);
  } catch (e) {
    notify('error', `Plugin "${pluginId}" settings: ${errText(e)}`);
  }
  for (const fn of settingsListeners.get(pluginId) ?? []) fn(key, value);
}

async function loadSettings(entry: PluginSettingsEntry): Promise<void> {
  try {
    const v = await createStorage(entry.pluginId).get<Record<string, unknown>>(SETTINGS_KEY);
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) entry.values = v;
  } catch (e) {
    notify('warning', `Plugin "${entry.pluginId}" settings could not be read: ${errText(e)}`);
  } finally {
    entry.loaded = true;
  }
}
const settingsLoads = new Map<string, Promise<void>>();

// ---- 플러그인 카드 알림 (ticket card-notification-center 의 모델을 플러그인 카드에도 — 키는 탭·카드 id, 이 창의 상태)

const notices = reactive(new Map<string, CardNotice[]>());
const noticesCollapsed = reactive(new Set<string>());
let nextNoticeId = 1;

export function pluginCardNotices(cardId: string): CardNotice[] {
  return notices.get(cardId) ?? [];
}
export function pluginCardNoticesCollapsed(cardId: string): boolean {
  return noticesCollapsed.has(cardId);
}
export function setPluginCardNoticesCollapsed(cardId: string, collapsed: boolean): void {
  if (collapsed) noticesCollapsed.add(cardId);
  else noticesCollapsed.delete(cardId);
}
export async function runPluginCardNotice(cardId: string, noticeId: number, action?: CardNoticeAction): Promise<void> {
  const kept = (notices.get(cardId) ?? []).filter((n) => n.id !== noticeId);
  if (kept.length === 0) notices.delete(cardId);
  else notices.set(cardId, kept);
  if (action) await action.run();
}

/** 그 탭·카드가 든 세션 탭 id — 배경 세션 포함. 없으면 null */
function sessionOfTab(id: string): string | null {
  return sessions.list.find((t) => {
    const c = sessionCtxOf(t.id);
    return c !== null && findTab(id, c.editors.editors.groups) !== null;
  })?.id ?? null;
}

/** api.notify — opts.card 가 살아 있는 탭·카드면 그 알림 센터에 항목으로 (터미널 카드는 terminal.ts 의 목록), 아니면 토스트.
 *  플러그인 탭·카드가 배경 세션에 있으면 토스트도 — 지금 보는 세션에서 알아채게, 액션은 그 세션으로 옮긴 뒤 부른다
 *  (ticket plugin-api-card-session, 사용자 확정 2026-10-09) */
export function notifyFromPlugin(pluginId: string, severity: Severity, message: string, action?: NotifyAction, opts?: { card?: string }): void {
  const card = opts?.card;
  if (card !== undefined) {
    const notice: Omit<CardNotice, 'id'> = {
      kind: `plugin:${pluginId}`, title: pluginId, message,
      actions: action ? [{ label: action.label, primary: true, run: action.run }] : [],
    };
    if (card.startsWith('terminal:')) {
      if (pushCardNotice(Number(card.slice('terminal:'.length)), notice)) return;
    } else {
      const sid = sessionOfTab(card);
      if (sid !== null) {
        notices.set(card, [...(notices.get(card) ?? []), { id: nextNoticeId++, ...notice }]);
        noticesCollapsed.delete(card);
        if (sid !== sessions.activeId) {
          notify(severity, message, action && { label: action.label, run: () => { activateSession(sid); action.run(); } });
        }
        return;
      }
    }
  }
  notify(severity, message, action);
}

// ---- 등록 해제 (deactivate) — plugin.ts 와 순환 import 라 모듈 평가 때가 아니라 첫 api 조립 때 붙인다

let hooked = false;
function ensureHooked(): void {
  if (hooked) return;
  hooked = true;
  onPluginDeactivate((id) => {
    viewRegistry.delete(id);
    for (let i = sidebarItems.length - 1; i >= 0; i--) if (sidebarItems[i].pluginId === id) sidebarItems.splice(i, 1);
    // 그 플러그인의 뷰릿을 보고 있었으면 탐색기로 — 재로드면 곧 다시 등록되지만 빈 사이드바를 잠깐이라도 남기지 않는다
    if (workbench.activeViewlet.startsWith(`plugin:${id}/`)) showViewlet('explorer');
    for (let i = settingsSections.length - 1; i >= 0; i--) if (settingsSections[i].pluginId === id) settingsSections.splice(i, 1);
    settingsListeners.delete(id);
    settingsLoads.delete(id);
    unregisterCommands((c) => c.id.startsWith(`${id}.`));
  });
}

// ---- api 조립 (plugin.ts createApi)

export function createViewsApi(pluginId: string): PluginViews {
  ensureHooked();
  return {
    register(id, def) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) throw new Error(`invalid view id "${id}"`);
      const views = viewRegistry.get(pluginId) ?? new Map<string, PluginViewDef>();
      views.set(id, def);
      viewRegistry.set(pluginId, views);
    },
    open(id, state, opts) {
      openView(pluginId, id, state, opts);
    },
    openFor: openViewFor,
  };
}

export function createSidebarApi(pluginId: string): PluginSidebar {
  ensureHooked();
  return {
    register(id, item) {
      const viewletId = `plugin:${pluginId}/${id}` as const;
      const entry: PluginSidebarEntry = { ...item, viewletId, pluginId, id };
      const i = sidebarItems.findIndex((s) => s.viewletId === viewletId);
      if (i === -1) sidebarItems.push(entry);
      else sidebarItems[i] = { ...entry, badge: sidebarItems[i].badge };
    },
    setBadge(id, badge) {
      const s = sidebarEntry(`plugin:${pluginId}/${id}`);
      if (s) s.badge = badge;
    },
  };
}

export function createSettingsApi(pluginId: string): PluginSettings {
  ensureHooked();
  const entryOf = (): PluginSettingsEntry | undefined => settingsSections.find((s) => s.pluginId === pluginId);
  return {
    register(section) {
      const prev = entryOf();
      if (prev !== undefined) {
        prev.section = section;
        return;
      }
      const entry: PluginSettingsEntry = { pluginId, section, values: {}, loaded: false };
      settingsSections.push(entry);
      settingsLoads.set(pluginId, loadSettings(settingsSections[settingsSections.length - 1]));
    },
    async get<T>(key: string): Promise<T | undefined> {
      await settingsLoads.get(pluginId);
      const entry = entryOf();
      if (entry === undefined) throw new Error('settings.register(section) must be called first');
      return pluginSettingValue(entry, key) as T | undefined;
    },
    onChange(fn) {
      const set = settingsListeners.get(pluginId) ?? new Set();
      set.add(fn);
      settingsListeners.set(pluginId, set);
    },
  };
}

export function createCommandsApi(pluginId: string): PluginCommands {
  ensureHooked();
  return {
    register(cmd) {
      registerCommand({ id: `${pluginId}.${cmd.id}`, title: cmd.title, run: cmd.run });
    },
  };
}

/** 뷰 슬롯이 그리는 안내 — 플러그인 상태로 사유를 고른다 (활성 세션 무관, 플러그인은 전역) */
export function missingViewNote(pluginId: string, viewId: string): string {
  const rec = plugins.list.find((p) => p.id === pluginId);
  if (plugins.loading) return 'Loading plugins…';
  if (rec === undefined) return `Plugin "${pluginId}" is not installed.`;
  if (rec.status === 'disabled') return `Plugin "${pluginId}" is disabled. Enable it in the Plugins view.`;
  if (rec.status === 'error') return `Plugin "${pluginId}" failed to load: ${rec.error ?? 'unknown error'}`;
  if (rec.status === 'waiting') return `Plugin "${pluginId}" is waiting for activation.`;
  return `Plugin "${pluginId}" did not register a view "${viewId}".`;
}
