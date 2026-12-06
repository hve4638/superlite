// 플러그인 화면 (ticket plugin-views, decision/plugin-architecture C·D). api.views·sidebar·settings·commands 와 notify 를
// 채운다 — plugin.ts createApi 가 여기의 create*Api(id) 를 붙인다. 뷰 레지스트리는 플러그인 id → 뷰 id → 정의(mount/unmount/files)
// 이고, 탭은 kind 'plugin' 하나(editors.PluginTab — pluginId·viewId·state 만 기억)라 플러그인마다 kind 가 늘지 않는다. 그리는 것은
// ui/editor/PluginView(Shadow DOM 슬롯, 탭·카드·사이드바 공용)이며 레지스트리가 반응형이라 플러그인이 늦게(복원 뒤·재로드 뒤)
// 등록해도 자리가 채워진다. 파일 대응(openFor)은 register 옵션 files glob 이 규칙이다 (사용자 확정 2026-09-24) — editors.openFile 이
// 편집기 탭을 만들기 전에 setViewOpener 훅으로 묻고, 맞는 뷰가 없으면 pluginBus.wakePlugins(`file:<경로>`) 로 waiting 플러그인을
// 깨운 뒤 다시 찾는다. 카드로 열기는 덱 모델(card-hierarchy) 위 — editors.openCardInDeck.
// 설정값은 plugin-storage 의 `$settings` 키(사용자 확정 2026-09-24, 추가 와이어 없음). 명령은 commands.ts 감싸기(키바인딩 없음).
// 등록 해제는 plugin.onPluginDeactivate 훅 — plugin.ts 와 순환 import 라 훅 부착은 첫 create*Api 호출 때(ensureHooked) 한다.
// 머신별 인스턴스 (ticket plugin-placement-local-remote): 등록부는 인스턴스 키(이 PC 는 id, 원격은 `id@host`)로 나뉘고, 보이는 것은 그
// 세션의 머신에서 켜지는 인스턴스의 것이다 (plugin.instanceKey) — 탭·카드는 자기 세션, 사이드바·팔레트·설정 절은 활성 세션. 탭의 pluginId 와
// 사이드바 뷰릿 id 는 머신과 무관해서 세션을 바꾸면 같은 자리에 그 머신의 인스턴스가 그린다.
import { reactive, toRaw, watch } from '@vue/reactivity';
import type {
  FolderOpenItem, NotifyOptions, OpenViewOpts, PluginCommands, PluginFolderOpen, PluginNotify, PluginViewCtx, PluginSettings, PluginSidebar, PluginViewDef, PluginViews, SettingItem, SettingsSection, SidebarItem,
} from '../../../plugin-api';
import { activeMachine, createStorage, inScope, instanceKey, machineOf, minimalMachine, onPluginDeactivate, plugins, recordOf, scopeSessions, sessionFor, type PluginRecord } from './plugin';
import { activeCtx, ctx } from './ctx';
import type { SessionCtx } from './session';
import { wakePlugins } from './pluginBus';
import { baseName, editors, setViewOpener, type Card, type PluginTab, type Tab, type TabHolder } from './editors';
import { registerCommand, unregisterCommands } from './commands';
import { globToRegExp } from './glob';
import { showViewlet, workbench } from './workbench';
import { errText, notify } from './notifications';
import type { CardNotice, CardNoticeAction, CardSeat } from './terminal';
import { resolveGroup } from './cardGroup';
import { activateSession, allSessionCtxs, sessionCtxOf, sessions } from './sessions';
import { clearFromPlugin, noticeFromPlugin } from './notifyFeed';
import { resolvePluginNotifyOpts } from './notifyOptions';
import { freshCardId } from './decks';

// ---- 뷰 레지스트리

/** 인스턴스 키 → viewId → 정의. 반응형 — PluginView 슬롯이 정의 도착을 지켜본다 (복원된 탭이 플러그인 로드 전에 먼저 선다) */
export const viewRegistry = reactive(new Map<string, Map<string, PluginViewDef>>());

/** 그 머신의 세션에서 pluginId 의 뷰 정의 — 그 머신에서 켜지는 인스턴스의 것 */
export function viewDef(pluginId: string, viewId: string, machine: string): PluginViewDef | undefined {
  const key = instanceKey(pluginId, machine);
  return key === null ? undefined : viewRegistry.get(key)?.get(viewId);
}

/** 탭 id 규칙 — 'plugin:'+pluginId+'/'+viewId(+':'+key). key 없는 뷰는 창에 하나 */
export function pluginTabId(pluginId: string, viewId: string, key?: string): string {
  return `plugin:${pluginId}/${viewId}${key !== undefined ? `:${key}` : ''}`;
}

function viewFor(path: string, machine: string): { pluginId: string; viewId: string } | null {
  for (const [key, views] of viewRegistry) {
    const rec = recordOf(key);
    if (rec === undefined || instanceKey(rec.id, machine) !== key) continue;
    for (const [viewId, def] of views) {
      if (def.files?.some((g) => globToRegExp(g).test(path))) return { pluginId: rec.id, viewId };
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

/** 그 tmux 세션의 서비스를 연 플러그인 탭·카드 — 요청자가 터미널이 아니라 서비스 카드 안의 셸(slcode 카드 등)일 때 (메인 창의
 *  unitOf 와 같은 대응, 와이어 v48). ticket orchestration-plugin-apply — 워커 카드가 요청자 deck 이 아닌 곳에 열리던 문제 */
function findServiceCard(tmux: string, at: SessionCtx): TabLoc | null {
  const own = (t: Tab) => t.kind === 'plugin' && at.mainWindow.unitOf(t) === tmux;
  for (const g of at.editors.editors.groups) {
    for (const t of g.tabs) {
      if (own(t)) return { groupId: g.id, holder: g, tab: t };
      const c = t.kind === 'deck' ? t.cards.tabs.find(own) : undefined;
      if (c && t.kind === 'deck') return { groupId: g.id, holder: t.cards, hostTabId: t.id, tab: c };
    }
  }
  return null;
}

/** 떠 있는 창의 대상 card (ticket plugin-card-hover-popup) — 이 창의 세션에 열린 터미널·플러그인 탭·카드 가운데 ref 가 tmux id(터미널,
 *  또는 그 tmux 의 서비스를 연 플러그인 card)·card id(보관소 id)·탭 id 인 것. 터미널 card 의 card id 는 tmux id 다 */
export function locateCard(ref: string): { at: SessionCtx; card: Card } | null {
  for (const at of allSessionCtxs()) {
    const tmuxOf = (term: number): string | undefined => at.terminals.terminals.list.find((t) => t.id === term)?.tmux?.id;
    const hit = (c: Card): boolean => (c.kind === 'terminal' || c.kind === 'plugin')
      && (c.id === ref || at.decks.sidOf(c) === ref || (c.kind === 'terminal' && tmuxOf(c.term) === ref));
    for (const g of at.editors.editors.groups) {
      for (const t of g.tabs) {
        const c = t.kind === 'deck' ? t.cards.tabs.find(hit) : hit(t as Card) ? (t as Card) : undefined;
        if (c) return { at, card: c };
      }
    }
    const svc = findServiceCard(ref, at);
    if (svc) return { at, card: svc.tab as Card };
  }
  return null;
}

/** 그 세션 보관소의 플러그인 card 가운데 탭 id 가 id 인 것 — 열린 자리가 없어도(숨긴 deck) 찾는다. 사본 쌍은 보관소 순서로 먼저 것 */
export function storedPluginCard(at: SessionCtx, id: string) {
  return [...at.decks.store.cards.values()].find((x) => x.kind === 'plugin' && typeof x.desc.pluginId === 'string' && typeof x.desc.viewId === 'string'
    && pluginTabId(x.desc.pluginId, x.desc.viewId, typeof x.desc.key === 'string' ? x.desc.key : undefined) === id);
}

/** 열린 같은 id 의 탭·카드 — sessions 순서로 각 세션의 그룹·카드 목록에서 찾는다 (openView 가 새로 열기 전에). 없으면 숨긴 deck 의
 *  보존 card — 이 창에 열린 자리가 없어 보관소에만 있다. 그 deck 을 다시 열고 그 자리를 준다 (ticket plugin-card-reopen-hidden-deck —
 *  새 deck 에 같은 key 의 사본을 만들지 않게). 이미 생긴 사본 쌍은 보관소 순서로 먼저 것 (자동 정리 안 함, 사용자 확정 2026-10-15) */
function findOpen(id: string, sessions: SessionCtx[]): { loc: TabLoc; at: SessionCtx } | null {
  for (const c of sessions) {
    const loc = findTab(id, c.editors.editors.groups);
    if (loc !== null) return { loc, at: c };
  }
  for (const c of sessions) {
    const sc = storedPluginCard(c, id);
    if (sc === undefined) continue;
    c.decks.openDeck(sc.deck, { focus: sc.id });
    const loc = findTab(id, c.editors.editors.groups);
    if (loc !== null) return { loc, at: c };
  }
  return null;
}

function activateLoc(loc: TabLoc, at: SessionCtx): void {
  if (loc.hostTabId !== undefined) at.editors.setActiveCard(loc.groupId, loc.hostTabId, loc.tab.id);
  else at.editors.setActiveTab(loc.groupId, loc.tab.id);
}

/** OpenViewOpts.reveal — 뷰가 열린 세션을 활성 세션으로 */
function revealSession(at: SessionCtx): void {
  const tab = sessions.list.find((t) => sessionCtxOf(t.id) === at);
  if (tab !== undefined) activateSession(tab.id);
}

/** 뷰 열기 — 같은 id(뷰 + key)의 탭·카드가 at(·others) 에 있으면 그 세션 안에서 활성화만(state 가 주어지면 갱신). 없으면 at 에 탭(기본)
 *  또는 덱의 카드로. at 은 기본 활성 세션 — 플러그인 api 는 그 인스턴스의 세션을 준다 (createViewsApi). 활성 세션은 reveal 일 때만 옮긴다 */
export function openView(pluginId: string, viewId: string, state?: unknown, opts?: OpenViewOpts & { title?: string }, at: SessionCtx = ctx(), others: SessionCtx[] = []): void {
  const def = viewDef(pluginId, viewId, machineOf(at));
  if (def === undefined) throw new Error(`plugin "${pluginId}" has no view "${viewId}"`);
  const id = pluginTabId(pluginId, viewId, opts?.key);
  if (opts?.replace !== undefined) return replaceView(pluginId, viewId, id, state, opts, at);
  const open = findOpen(id, [at, ...others]);
  if (open !== null) {
    if (state !== undefined && open.loc.tab.kind === 'plugin') open.loc.tab.state = state;
    activateLoc(open.loc, open.at);
    if (opts?.reveal) revealSession(open.at);
    return;
  }
  const tab: PluginTab = {
    kind: 'plugin', id, path: '', name: opts?.title ?? def.title ?? viewId, dirty: false, preview: false,
    pluginId, viewId, ...(state !== undefined ? { state } : {}), ...(def.icon !== undefined ? { icon: def.icon } : {}),
  };
  if (opts?.as === 'card') {
    // 보존 card (ticket deck-card-model) — 덱에 앉으면 덱 모델이 card.added 를 듣고 상태 보관소에 등록한다 (같은 deck 을 연 모든 자리에 나타난다)
    if (opts.preserve) tab.preserve = true;
    // near 는 deprecated — opener + end 와 같다 (ticket plugin-card-open-after-close)
    const opener = opts.opener ?? opts.near;
    const end = opts.opener === undefined || opts.end === true;
    const seat = seatFor(opts, opener, at);
    if (seat !== null) at.decks.seatNext(tab, seat);
    const after = opener !== undefined && openAfter(tab, opener, at, end, opts.opener !== undefined && opts.focus === true);
    if (!after && seat?.owner !== undefined) throw new Error('child: 요청자 card 가 이 창에 열려 있지 않다');
    if (!after) at.editors.openCardInDeck(tab, opts.deck);
  } else at.editors.insertTab(tab);
  if (opts?.reveal) revealSession(at);
}

/** 새 보존 card 가 보관소에 설 자리 (OpenViewOpts.child·group, 와이어 v62) — child 는 요청자 card 아래, group 은 요청자의 그룹 기준 경로.
 *  둘 다 없으면 null. 보관소에 남지 않는 card(preserve 아님)와 보관소에 없는 요청자는 throw */
function seatFor(opts: OpenViewOpts, opener: string | undefined, at: SessionCtx): CardSeat | null {
  if (opts.child !== true && opts.group === undefined) return null;
  if (opts.preserve !== true) throw new Error('child·group 은 preserve 와 함께 쓴다 (보관소에 남는 card 만 묶인다)');
  if (opts.child === true && opts.group !== undefined) throw new Error('child 와 group 은 함께 쓸 수 없다 (아래 card 는 주인과 같은 그룹이다)');
  const { store, sidOf } = at.decks;
  let sid: string | undefined;
  if (opener !== undefined) {
    const loc = at.terminals.terminals.list.some((t) => t.tmux?.id === opener) ? null : (findTab(opener, at.editors.editors.groups) ?? findServiceCard(opener, at));
    sid = loc === null ? opener : sidOf(loc.tab as Card);
  }
  const mine = sid !== undefined ? store.cards.get(sid) : undefined;
  if (opts.child === true) {
    if (sid === undefined || mine === undefined) throw new Error('child: opener 가 보관소에 남는 card 여야 한다 (터미널 card·보존 플러그인 card)');
    return { owner: sid };
  }
  return { group: resolveGroup(opts.group!, mine?.group ?? null) };
}

/** 요청자(터미널 tmux id 또는 플러그인 탭·카드 id) 바로 다음 자리에, end 면 그 덱 맨 끝에 붙인다 — addCard quiet 라 요청자 화면을 빼앗지
 *  않는다. 혼자 있는 탭이면 덱으로 감싼다. focus 면 사용자가 그 순간 요청자를 보고 있을 때(활성 세션에서 요청자가 그 그룹에 보이는 카드)만
 *  새 카드를 보인다 — 요청자 그룹이 활성 그룹이면 setActiveCard(포커스까지), 아니면 그 덱의 보이는 카드만 바꾼다 (화면을 나눠 둔 다른 그룹의
 *  입력을 빼앗지 않게). 요청자가 세션 at 에 없으면 false (deck 규칙으로). ticket plugin-card-open-after-close, 사용자 확정 2026-10-14 */
function openAfter(tab: PluginTab, opener: string, at: SessionCtx, end: boolean, focus: boolean): boolean {
  const { terminals, editors: ed } = at;
  const term = terminals.terminals.list.find((t) => t.tmux?.id === opener);
  const loc = term ? findTab(`terminal:${term.id}`, ed.editors.groups) : (findTab(opener, ed.editors.groups) ?? findServiceCard(opener, at));
  if (loc === null) return false;
  const host = loc.hostTabId ?? loc.tab.id;
  const group = ed.editors.groups.find((g) => g.id === loc.groupId);
  const shown = at === activeCtx.value && group?.activeTabId === host && (loc.hostTabId === undefined || loc.holder.activeTabId === loc.tab.id);
  // 혼자 있는 탭은 감싸여 요청자가 덱의 0 번이 된다
  const index = end ? undefined : loc.hostTabId === undefined ? 1 : loc.holder.tabs.indexOf(loc.tab) + 1;
  if (!ed.addCard(host, tab, { groupId: loc.groupId, index, quiet: true })) return false;
  if (focus && shown) {
    if (ed.editors.activeGroupId === loc.groupId) ed.setActiveCard(loc.groupId, host, tab.id);
    else {
      const deck = ed.hostOf(host, loc.groupId)?.tab;
      if (deck?.kind === 'deck') deck.cards.activeTabId = tab.id;
    }
  }
  return true;
}

// ---- 교체 (ticket plugin-card-replace, 사용자 확정 2026-11-02) — views.open replace(즉시)·replace+staged(숨긴 채 준비 → 확정·취소).
//      대상은 터미널 card(tmux id)와 이 플러그인의 card 뿐 — 다른 플러그인의 card(오케스트레이터 카드 등)·서비스 card 안의 셸은 바꾸지
//      않는다. 숨긴 교체 card 는 대상 하나에 하나, 화면·card 목록·보관소 밖에서 TabBody 가 숨긴 채 그린다 (stagedOf)

/** 교체 대상 — 터미널 card(tmux id) 또는 플러그인 pluginId 의 card(탭 id), 덱 안의 것만. 그 밖은 throw */
function replaceTarget(ref: string, pluginId: string, at: SessionCtx): TabLoc & { hostTabId: string } {
  const term = at.terminals.terminals.list.find((t) => t.tmux?.id === ref);
  const loc = findTab(term ? `terminal:${term.id}` : ref, at.editors.editors.groups);
  if (loc === null) throw new Error(`없는 카드: ${ref}`);
  if (!term && (loc.tab.kind !== 'plugin' || loc.tab.pluginId !== pluginId)) throw new Error(`바꿀 수 없는 카드 (이 플러그인의 카드·터미널 카드만): ${ref}`);
  if (loc.hostTabId === undefined) throw new Error(`덱 밖의 탭은 바꿀 수 없다: ${ref}`);
  return loc as TabLoc & { hostTabId: string };
}

function replaceView(pluginId: string, viewId: string, id: string, state: unknown, opts: OpenViewOpts & { title?: string }, at: SessionCtx): void {
  if (opts.as !== 'card') throw new Error("replace 는 as:'card' 와 함께 쓴다");
  const loc = replaceTarget(opts.replace!, pluginId, at);
  if (loc.tab.id === id) throw new Error(`대상과 같은 카드다 — 다른 key 로 연다: ${id}`);
  if (findTab(id, at.editors.editors.groups) !== null || [...staged.values()].some((s) => s.tab.id === id)) throw new Error(`이미 열린 카드: ${id}`);
  const def = viewDef(pluginId, viewId, machineOf(at))!;
  const tab: PluginTab = {
    kind: 'plugin', id, path: '', name: opts.title ?? def.title ?? viewId, dirty: false, preview: false,
    pluginId, viewId, ...(state !== undefined ? { state } : {}), ...(def.icon !== undefined ? { icon: def.icon } : {}), ...(opts.preserve ? { preserve: true } : {}),
  };
  if (!opts.staged) {
    void replaceAt(loc, tab, at).catch((e: unknown) => notify('error', `Replace card: ${errText(e)}`));
    return;
  }
  const target = toRaw(loc.tab);
  if (stagedTabs.has(target)) throw new Error(`이미 준비 중인 교체가 있다: ${loc.tab.id}`);
  // 보존 card 는 보관소 id 를 지금 정한다 — ctx.card(서비스 owner)가 확정 전후로 같아야 준비하며 띄운 서비스가 이어진다
  if (tab.preserve) tab.card = freshCardId();
  const host = at.editors.hostOf(loc.hostTabId, loc.groupId)?.tab;
  staged.set(target, { tab, at, deck: (host?.kind === 'deck' ? host.key : undefined) ?? loc.hostTabId, replacing: at.decks.sidOf(loc.tab as Card) ?? loc.tab.id });
  stagedTabs.set(target, tab);
}

/** 대상 자리에서 바꾼다 — 대상이 보이던 card 이고 그 그룹에 포커스가 있었으면 새 card 가 포커스도 받는다 */
async function replaceAt(loc: TabLoc & { hostTabId: string }, tab: PluginTab, at: SessionCtx): Promise<void> {
  const ed = at.editors;
  const group = ed.editors.groups.find((g) => g.id === loc.groupId);
  const focus = at === activeCtx.value && ed.editors.activeGroupId === loc.groupId && group?.activeTabId === loc.hostTabId && loc.holder.activeTabId === loc.tab.id;
  const done = at.decks.replaceCard(loc.groupId, loc.hostTabId, loc.tab.id, tab);
  if (focus) ed.setActiveCard(loc.groupId, loc.hostTabId, tab.id);
  await done;
}

interface Staged {
  tab: PluginTab;
  at: SessionCtx;
  /** 대상 card 의 deck 과 card id — 취소 알림(card.removed cancelled)에 싣는다 */
  deck: string;
  replacing: string;
}
/** 대상 탭(raw) → 숨긴 교체 card. 그리기용(stagedTabs, 반응형)과 나머지(staged)를 나눈다 — SessionCtx 를 반응형으로 감싸지 않게 */
const staged = new Map<Tab, Staged>();
const stagedTabs = reactive(new Map<Tab, PluginTab>());

/** 그 탭을 대상으로 숨긴 채 준비 중인 교체 card (TabBody 가 숨긴 채 그린다) */
export function stagedOf(target: Tab): PluginTab | undefined {
  return stagedTabs.get(toRaw(target));
}

function targetOfStaged(tab: Tab): Tab | undefined {
  const raw = toRaw(tab);
  for (const [target, s] of staged) if (s.tab === raw) return target;
  return undefined;
}

/** 숨긴 교체 card 를 끝낸다 — card.removed cancelled */
function endStaged(target: Tab): void {
  const s = staged.get(target);
  if (s === undefined) return;
  staged.delete(target);
  stagedTabs.delete(target);
  s.at.decks.endStaged(s.tab, s.deck, s.replacing);
}

/** ctx 의 교체 멤버 (PluginView ctxFor) — tab 이 없으면(사이드바) 숨긴 card 가 아니고 무동작 */
export function replaceCtx(tab: PluginTab | undefined): Pick<PluginViewCtx, 'staged' | 'commitReplace' | 'cancelReplace' | 'cancelStaged'> {
  return {
    staged: tab !== undefined && targetOfStaged(tab) !== undefined,
    commitReplace() {
      const target = tab && targetOfStaged(tab);
      const s = target && staged.get(target);
      if (target === undefined || s === undefined) throw new Error('숨긴 교체 카드가 아니다');
      const loc = findTab(target.id, s.at.editors.editors.groups);
      if (loc === null || toRaw(loc.tab) !== target || loc.hostTabId === undefined) throw new Error('교체 대상 카드가 사라졌다');
      staged.delete(target);
      stagedTabs.delete(target);
      void replaceAt(loc as TabLoc & { hostTabId: string }, s.tab, s.at).catch((e: unknown) => notify('error', `Replace card: ${errText(e)}`));
    },
    cancelReplace() {
      const target = tab && targetOfStaged(tab);
      if (target !== undefined) endStaged(target);
    },
    cancelStaged() {
      if (tab) endStaged(toRaw(tab));
    },
  };
}

/** files glob 이 맞는 뷰로 path 를 연다 (탭, state {path}, key path) — editors.openFile 의 훅이자 api.views.openFor */
export async function openViewFor(path: string): Promise<boolean> {
  let hit = viewFor(path, activeMachine());
  if (hit === null) {
    await wakePlugins(`file:${path}`);
    hit = viewFor(path, activeMachine());
  }
  if (hit === null) return false;
  openView(hit.pluginId, hit.viewId, { path }, { key: path, title: baseName(path) });
  return true;
}
setViewOpener(openViewFor);

// ---- 사이드바 뷰릿

export interface PluginSidebarEntry extends SidebarItem {
  /** ViewletId — 'plugin:'+pluginId+'/'+id. 머신과 무관 — 세션을 바꾸면 같은 뷰릿에 그 머신의 인스턴스 항목이 보인다 */
  viewletId: `plugin:${string}`;
  pluginId: string;
  /** 등록한 인스턴스 키 (ticket plugin-placement-local-remote) */
  key: string;
  id: string;
  badge?: string | number | null;
}
/** 플러그인 항목 — 인스턴스마다 (등록 순) */
export const sidebarItems = reactive([] as PluginSidebarEntry[]);

/** 활성 세션에서 보이는 항목 — 그 머신에서 켜지는 인스턴스의 것 */
function visibleItems(): PluginSidebarEntry[] {
  const m = activeMachine();
  return sidebarItems.filter((s) => instanceKey(s.pluginId, m) === s.key);
}

export function sidebarEntry(viewletId: string): PluginSidebarEntry | undefined {
  return visibleItems().find((s) => s.viewletId === viewletId);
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

/** 액티비티바가 그리는 순서의 플러그인 항목 (활성 세션에서 보이는 것) */
export function orderedSidebarItems(): PluginSidebarEntry[] {
  const rank = (s: PluginSidebarEntry): number => {
    const i = sidebarOrder.ids.indexOf(s.viewletId);
    return i === -1 ? sidebarOrder.ids.length + sidebarItems.indexOf(s) : i;
  };
  return visibleItems().sort((a, b) => rank(a) - rank(b));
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
  /** 등록한 인스턴스 키 — 값은 id 단위로 이 PC 에 하나라 같은 플러그인의 인스턴스들이 함께 쓴다 */
  key: string;
  section: SettingsSection;
  /** 저장된 값 (plugin-storage `$settings`) — 없는 키는 항목 default */
  values: Record<string, unknown>;
  loaded: boolean;
  /** 새 방식 플러그인(매니페스트 settings)의 절 — 값은 그 세션 머신에 (model/pluginMain, ticket plugin-main-renderer 2단계). 바뀐 값은
   *  데몬이 mainSetting 으로 모든 창에 알리고 main 의 onChange 를 부른다 */
  store?: { set(key: string, value: unknown): Promise<void> };
}
/** 플러그인 절 — 인스턴스마다 (등록 순) */
export const settingsSections = reactive([] as PluginSettingsEntry[]);

/** 설정 탭이 그리는 절 — 활성 세션에서 켜지는 인스턴스의 것 */
export function visibleSettingsSections(): PluginSettingsEntry[] {
  const m = activeMachine();
  return settingsSections.filter((s) => instanceKey(s.pluginId, m) === s.key);
}
const settingsListeners = new Map<string, Set<(key: string, value: unknown) => void>>();
const SETTINGS_KEY = '$settings';

function itemDefault(it: SettingItem | undefined): unknown {
  return it?.default;
}

/** 항목의 현재 값 — 저장값 ?? default */
export function pluginSettingValue(entry: PluginSettingsEntry, key: string): unknown {
  return key in entry.values ? entry.values[key] : itemDefault(entry.section.items.find((i) => i.key === key));
}

/** 설정 탭의 변경 — 저장하고 플러그인 onChange 에 알린다. 값은 id 단위라 같은 플러그인의 다른 머신 인스턴스에도 알린다 */
/** 설정 탭의 값 바꾸기 — 새 방식 절(store)은 그 머신에, 아니면 이 PC 의 plugin-storage (setPluginSetting) */
export async function setEntrySetting(entry: PluginSettingsEntry, key: string, value: unknown): Promise<void> {
  if (entry.store === undefined) return setPluginSetting(entry.pluginId, key, value);
  entry.values = { ...entry.values, [key]: value };
  try {
    await entry.store.set(key, value);
  } catch (e) {
    notify('error', `Plugin "${entry.pluginId}" settings: ${errText(e)}`);
  }
}

export async function setPluginSetting(pluginId: string, key: string, value: unknown): Promise<void> {
  const entries = settingsSections.filter((s) => s.pluginId === pluginId && s.store === undefined);
  if (entries.length === 0) return;
  const values = { ...entries[0].values, [key]: value };
  for (const e of entries) e.values = values;
  try {
    await createStorage(pluginId).set(SETTINGS_KEY, values);
  } catch (e) {
    notify('error', `Plugin "${pluginId}" settings: ${errText(e)}`);
  }
  for (const e of entries) for (const fn of settingsListeners.get(e.key) ?? []) fn(key, value);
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

/** 플러그인 알림 (ticket notify-options) — 카드가 아닌 곳(api.notify, 사이드바·떠 있는 창의 ctx.notify)의 notify. 줄 제목은 플러그인 id,
 *  옵션은 model/notifyOptions — 틀리면 throw. alive 가 false 면(내려간 인스턴스의 남은 작업) 버린다. 토스트는 없다 */
export function pluginNotify(pluginId: string, alive: () => boolean = () => true): PluginNotify {
  return Object.assign(
    (message: string, opts?: NotifyOptions) => {
      const o = resolvePluginNotifyOpts(opts);
      if (alive()) noticeFromPlugin(pluginId, o, String(message));
    },
    { clear: (id?: string) => { if (alive()) clearFromPlugin(pluginId, id); } },
  );
}

/** 그 탭·카드가 든 세션과 자리 — 배경 세션 포함. 숨긴 deck 은 열지 않는다 */
function locateAnywhere(id: string): { loc: TabLoc; at: SessionCtx } | null {
  for (const c of allSessionCtxs()) {
    const loc = findTab(id, c.editors.editors.groups);
    if (loc !== null) return { loc, at: c };
  }
  return null;
}

/** 플러그인 탭·카드의 닫기 요청 (내장 동사 card.close, ticket plugin-card-open-after-close) — 터미널의 terminals.requestClose 와 같다
 *  (사용자 확정 2026-10-15): 닫기 요청 표시를 켜고(이름을 흐린 이탤릭·취소선으로 — 보존 card 는 보관소 값이라 모든 창에 보이고 남는다, ticket
 *  card-close-request-style) 이 창의 알림 센터에 삭제/거부 항목. 삭제는 card 제거 — 보존 card 는 보관소에서 빠져 모든 자리에서 사라지고 owned
 *  서비스가 끝난다. 거부는 항목만 지우고 표시는 남는다.
 *  같은 card 에 두 번 오면 항목은 하나. 없는 id 면 throw */
export async function requestPluginCardClose(id: string, reason: string): Promise<void> {
  const hit = locateAnywhere(id);
  if (hit === null) throw new Error(`없는 카드: ${id}`);
  const { loc, at } = hit;
  await at.decks.markCloseRequested(loc.groupId, loc.hostTabId ?? loc.tab.id, loc.tab.id);
  if (pluginCardNotices(id).some((n) => n.kind === 'close')) return;
  const remove = async (): Promise<void> => {
    // 누를 때 다시 찾는다 — 그 사이 다른 덱·그룹으로 옮겨졌을 수 있다
    const now = locateAnywhere(id);
    if (now !== null) await now.at.decks.removeCard(now.loc.groupId, now.loc.hostTabId ?? now.loc.tab.id, now.loc.tab.id, true);
  };
  notices.set(id, [...pluginCardNotices(id), {
    id: nextNoticeId++, kind: 'close', title: '삭제 요청', message: reason,
    actions: [{ label: '삭제', danger: true, run: remove }, { label: '거부', run: () => {} }],
  }]);
  noticesCollapsed.delete(id);
}

// ---- 등록 해제 (deactivate) — plugin.ts 와 순환 import 라 모듈 평가 때가 아니라 첫 api 조립 때 붙인다

/** 보고 있던 플러그인 뷰릿이 활성 세션에서 안 보이면 탐색기로 — 재로드면 곧 다시 등록되지만 빈 사이드바를 잠깐이라도 남기지 않는다.
 *  세션을 바꿔 그 머신에 그 플러그인이 없을 때도 같다 */
function leaveHiddenViewlet(): void {
  if (workbench.activeViewlet.startsWith('plugin:') && sidebarEntry(workbench.activeViewlet) === undefined) showViewlet('explorer');
}

let hooked = false;
function ensureHooked(): void {
  if (hooked) return;
  hooked = true;
  onPluginDeactivate((key) => {
    viewRegistry.delete(key);
    for (let i = sidebarItems.length - 1; i >= 0; i--) if (sidebarItems[i].key === key) sidebarItems.splice(i, 1);
    leaveHiddenViewlet();
    // 새 방식 플러그인의 절(store)은 매니페스트에서 오고 pluginMain 이 맞춘다 — renderer 가 내려가도 남는다
    for (let i = settingsSections.length - 1; i >= 0; i--) if (settingsSections[i].key === key && settingsSections[i].store === undefined) settingsSections.splice(i, 1);
    settingsListeners.delete(key);
    settingsLoads.delete(key);
    for (const [id, byKey] of pluginCommands) {
      byKey.delete(key);
      if (byKey.size === 0) {
        pluginCommands.delete(id);
        unregisterCommands((c) => c.id === id);
      }
    }
    folderOpeners.delete(key);
  });
  watch(() => activeMachine(), leaveHiddenViewlet);
  // 대상 card 가 그 세션의 자리에서 사라지면(닫힘·deck 숨김) 숨긴 교체 card 도 끝난다
  // 반응형 Map 의 키는 감싼 값으로 나온다 — staged(일반 Map)는 raw 로 찾는다
  watch(() => [...stagedTabs.keys()].map((k) => toRaw(k)).filter((target) => {
    const s = staged.get(target);
    return s === undefined || toRaw(findTab(target.id, s.at.editors.editors.groups)?.tab) !== target;
  }), (gone) => {
    for (const target of gone) endStaged(target);
  });
  // 창이 내려가면(닫기·새로고침) 숨긴 card 는 돌아오지 않는다 — 데몬은 주인 없는 owned 서비스를 치우지 않아 여기서 release 를 보낸다.
  // ponytail: 내려가는 창의 마지막 전송이라 닿지 않을 수 있다
  if (typeof window !== 'undefined') window.addEventListener('pagehide', () => { for (const target of [...staged.keys()]) endStaged(target); });
}

// ---- api 조립 (plugin.ts createApi)

/** 이 창에서 그 요청자(tmux 터미널 또는 플러그인 탭·카드)가 든 세션 (views.open 의 opener·near) */
function sessionWithOpener(ref: string): SessionCtx | null {
  return allSessionCtxs().find((c) => c.terminals.terminals.list.some((t) => t.tmux?.id === ref) || findTab(ref, c.editors.editors.groups) !== null
    || findServiceCard(ref, c) !== null) ?? null;
}

export function createViewsApi(rec: PluginRecord): PluginViews {
  ensureHooked();
  return {
    register(id, def) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) throw new Error(`invalid view id "${id}"`);
      const views = viewRegistry.get(rec.key) ?? new Map<string, PluginViewDef>();
      views.set(id, def);
      viewRegistry.set(rec.key, views);
    },
    // 대상 세션 (ticket plugin-placement-local-remote, harness 요청) — opener(·near)가 있으면 그 요청자의 세션(그 인스턴스가 켜지는
    // 곳이면, 배경 세션이어도), 아니면 sessionFor(활성 세션이 그 머신이면 활성, 아니면 그 머신의 세션). workspace 인스턴스는 같은 key 의
    // 탭·카드를 그 머신의 세션들에서 찾아 그 자리에서 활성화한다 — near 로 연 뒤 같은 key 로 다시 여는 활성화가 다른 세션에 사본을 만들지
    // 않게. ui 인스턴스는 대상 세션에서만 찾는다
    open(id, state, opts) {
      const ref = opts?.replace ?? opts?.opener ?? opts?.near;
      const near = ref !== undefined ? sessionWithOpener(ref) : null;
      if (opts?.replace !== undefined && (near === null || !inScope(rec.key, near))) throw new Error(`없는 카드: ${opts.replace}`);
      const at = near !== null && inScope(rec.key, near) ? near : sessionFor(rec);
      const others = rec.type === 'workspace' ? scopeSessions(rec.key).filter((c) => c !== at) : [];
      openView(rec.id, id, state, opts, at, others);
    },
    openFor: openViewFor,
    active() {
      const at = activeCtx.value;
      if (at === null || !inScope(rec.key, at)) return null;
      const { groups, activeGroupId } = at.editors.editors;
      const g = groups.find((x) => x.id === activeGroupId);
      let t: Tab | undefined = g?.tabs.find((x) => x.id === g.activeTabId);
      if (t?.kind === 'deck') {
        const cards = t.cards;
        t = cards.tabs.find((x) => x.id === cards.activeTabId);
      }
      if (t?.kind !== 'plugin' || t.pluginId !== rec.id) return null;
      return { tabId: t.id, viewId: t.viewId, card: at.decks.sidOf(t) ?? t.id, state: t.state };
    },
  };
}

export function createSidebarApi(rec: PluginRecord): PluginSidebar {
  ensureHooked();
  const mine = (id: string): PluginSidebarEntry | undefined => sidebarItems.find((s) => s.key === rec.key && s.id === id);
  return {
    register(id, item) {
      const viewletId = `plugin:${rec.id}/${id}` as const;
      const entry: PluginSidebarEntry = { ...item, viewletId, pluginId: rec.id, key: rec.key, id };
      const prev = mine(id);
      if (prev === undefined) sidebarItems.push(entry);
      else sidebarItems[sidebarItems.indexOf(prev)] = { ...entry, badge: prev.badge };
    },
    setBadge(id, badge) {
      const s = mine(id);
      if (s) s.badge = badge;
    },
  };
}

export function createSettingsApi(rec: PluginRecord): PluginSettings {
  ensureHooked();
  const key = rec.key;
  const entryOf = (): PluginSettingsEntry | undefined => settingsSections.find((s) => s.key === key);
  return {
    register(section) {
      const prev = entryOf();
      if (prev !== undefined) {
        prev.section = section;
        return;
      }
      const entry: PluginSettingsEntry = { pluginId: rec.id, key, section, values: {}, loaded: false };
      settingsSections.push(entry);
      settingsLoads.set(key, loadSettings(settingsSections[settingsSections.length - 1]));
    },
    async get<T>(k: string): Promise<T | undefined> {
      await settingsLoads.get(key);
      const entry = entryOf();
      if (entry === undefined) throw new Error('settings.register(section) must be called first');
      return pluginSettingValue(entry, k) as T | undefined;
    },
    onChange(fn) {
      const set = settingsListeners.get(key) ?? new Set();
      set.add(fn);
      settingsListeners.set(key, set);
    },
  };
}

/** 팔레트 명령 id(`<pluginId>.<명령 id>`) → 인스턴스 키 → 실행 — 같은 플러그인의 머신별 인스턴스가 같은 명령을 등록한다. 팔레트에는 하나로
 *  보이고, 실행은 활성 세션에서 켜지는 인스턴스의 것 (없으면 숨는다) */
const pluginCommands = new Map<string, Map<string, () => void>>();

export function createCommandsApi(rec: PluginRecord): PluginCommands {
  ensureHooked();
  return {
    register(cmd) {
      const id = `${rec.id}.${cmd.id}`;
      const byKey = pluginCommands.get(id) ?? new Map<string, () => void>();
      byKey.set(rec.key, cmd.run);
      pluginCommands.set(id, byKey);
      const pick = (): (() => void) | undefined => [...byKey].find(([k]) => inScope(k, activeCtx.value))?.[1];
      registerCommand({ id, title: cmd.title, run: () => pick()?.(), when: () => pick() !== undefined });
    },
  };
}

/** 탐색기 Open 하위 메뉴 항목 (ticket explorer-open-submenu) — 인스턴스 키 → 항목 id → 항목. 메뉴를 열 때 읽으므로 반응형이 아니다 */
const folderOpeners = new Map<string, Map<string, FolderOpenItem>>();

export function createFolderOpenApi(rec: PluginRecord): PluginFolderOpen {
  ensureHooked();
  return {
    register(item) {
      const byId = folderOpeners.get(rec.key) ?? new Map<string, FolderOpenItem>();
      byId.set(item.id, item);
      folderOpeners.set(rec.key, byId);
    },
  };
}

/** 활성 세션에서 보이는 Open 항목 — 그 머신에서 켜지는 인스턴스의 것, 등록 순 (팔레트 명령과 같은 규칙) */
export function visibleFolderOpeners(): FolderOpenItem[] {
  return [...folderOpeners].filter(([k]) => inScope(k, activeCtx.value)).flatMap(([, byId]) => [...byId.values()]);
}

/** 이 PC 에만 설치되어 그 원격 머신의 세션에서 꺼진 workspace 플러그인 — 뷰 슬롯이 Install on <원격> 을 띄운다. 켜져 있는 것만
 *  (꺼짐은 id 단위라 복사해도 꺼져 있다 — 알림·Plugins 뷰와 같은 규칙), 로드 중이면 그 원격의 설치본을 아직 모르므로 없음 */
export function missingOnRemote(pluginId: string, machine: string): PluginRecord | null {
  if (machine === '' || plugins.loading || minimalMachine(machine) || instanceKey(pluginId, machine) !== null) return null;
  return plugins.list.find((p) => p.id === pluginId && p.machine === '' && p.type === 'workspace' && p.status !== 'disabled' && p.status !== 'error') ?? null;
}

/** 뷰 슬롯이 그리는 안내 — 그 머신(뷰의 세션)에서 켜지는 인스턴스의 상태로 사유를 고른다 */
export function missingViewNote(pluginId: string, viewId: string, machine: string): string {
  const key = instanceKey(pluginId, machine);
  const rec = key === null ? undefined : (plugins.list.find((p) => p.key === key) ?? recordOf(key));
  if (plugins.loading) return 'Loading plugins…';
  if (missingOnRemote(pluginId, machine) !== null) return `Plugin "${pluginId}" is not installed on ${machine}.`;
  // Minimal 세션(와이어 v54)은 원격에 아무것도 올리지 않아 그 머신의 workspace 플러그인이 없다
  if (key === null && minimalMachine(machine)) return `Plugin "${pluginId}" does not run in Minimal sessions.`;
  // 어느 머신에도 없으면 유형을 몰라 설치할 머신을 적지 않는다
  if (rec === undefined) return `Plugin "${pluginId}" is not installed.`;
  if (rec.status === 'disabled') return `Plugin "${pluginId}" is disabled. Enable it in the Plugins view.`;
  if (rec.status === 'error') return `Plugin "${pluginId}" failed to load: ${rec.error ?? 'unknown error'}`;
  if (rec.status === 'waiting') return `Plugin "${pluginId}" is waiting for activation.`;
  return `Plugin "${pluginId}" did not register a view "${viewId}".`;
}
