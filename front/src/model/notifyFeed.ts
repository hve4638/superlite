/**
 * 알림 (ticket topmost-notify-window-usage → notify-options) — `sl notify`·플러그인 notify(카드 화면 ctx.notify, renderer·main 의 api.notify)와
 * 터미널 에이전트의 옛 상태 경로(끝남·입력 대기, agent-state-retire 가 걷을 때까지)를 받아 이 창의 종 뷰 기록에 쌓고, 설정이 허락하면 알림
 * 상자(model/notifyWindow)에 올리며, 카드·탭·세션 탭의 동그라미를 정한다. 토스트는 띄우지 않는다.
 *
 * - 알림은 활성·비활성 둘. 끄는 동작(그 카드를 봄, duration, yield, clear)은 모두 비활성으로 — 종 뷰에 흐리게 남는다. 아예 지워지는 것은
 *   같은 id 덮어쓰기와 사용자의 지우기, 삭제 정책(비활성이 settings.notifyWindow.keepInactive 를 넘으면 오래된 비활성부터)뿐이다.
 * - 보낸 쪽(src)은 카드면 그 카드의 열쇠(터미널은 tmux 세션 id, 플러그인 카드는 보관소 card id — 비보존이면 탭 id), 카드가 아니면
 *   `plugin:<id>`·`session:<세션 탭 id>`. 알림 id 는 보낸 쪽 안에서만 고유하다.
 * - 거르기 (ticket notify-box-options-design): 알림마다 보통·silent·hide 셋 중 하나다. 색(colors)이나 우선순위 기준(hidePriority)에
 *   걸리면 hide, 아니면 보낸 쪽의 silent·색·우선순위 기준(silentPriority)에 걸리면 silent. hide 는 종 뷰의 "Hidden" 에만, silent 는
 *   종 뷰 목록에만 보인다. 둘 다 안 읽은 수에 세지 않고 동그라미에는 영향이 없다 (사용자 2026-11-22).
 * - 보통 알림이 그 카드를 지금 보고 있지 않을 때 오면: 상자가 켜져 있으면 상자에 올리고, 소리를 내고(1.5초 안에 몰리면 창들을 통틀어
 *   한 번), 이 창이 포커스가 없으면 작업 표시줄 아이콘을 깜빡인다(앱). 소리·깜빡임은 상자 켜기와 따로다. 살아 있는 같은 id 를 덮어쓰면
 *   상자 줄만 바꾸고 소리·깜빡임은 없다. 상자의 사라지는 시간(dismissSeconds)은 상자에서만 내린다. 비활성이 되면 상자에서도 내린다.
 * - 동그라미: 그 카드(탭·세션이면 그 안의 카드들)의 활성 알림 가운데 최고 우선순위의 색. 여럿이면 색을 나눠 그리고 effect 는 끈다.
 *   활성 알림이 없으면 옛 에이전트 상태 점(model/agent)을 그린다.
 * - 기록은 창마다, 메모리에만 있다 (앱을 끄면 비워진다, 사용자 2026-11-22).
 */
import { reactive, watch } from '@vue/reactivity';
import type { AgentStatus } from '../backend/types';
import { setAgentNotices, type AgentModule } from './agent';
import { cardLabel, type Tab } from './editors';
import { activateSession, sessionCtxOf, sessions, type SessionTab } from './sessions';
import { settings, saveSettings, type NotifyThreshold, type Settings } from './settings';
import type { SessionCtx } from './session';
import { workbench, sideBarShown } from './workbench';
import {
  dropFromNotifyWindow, forwardToNotifyWindow, hideNotifyWindow, notifyOverlay, setNotifyFullscreenHide, setNotifyLook, showNotifyWindow,
} from './notifyWindow';
import { tauri } from './tauri';
import { HIDDEN_EVENT, NOTIFY_COLORS, priorityRank, type DotColor, type DotSpec, type NotifyLook } from '../notify/shared';
import { playNotifySound } from '../notify/sound';
import { resolveNotifyOpts, type NotifyOpts } from './notifyOptions';

export interface Notice {
  /** 종 뷰 줄 열쇠 */
  seq: number;
  /** 상자 줄 열쇠 — 보낸 쪽 + 알림 id (id 가 없으면 이 창에서 고유한 값) */
  key: string;
  src: string;
  /** 보낸 카드 — 동그라미와 "카드를 봄" 의 단위. 카드가 아닌 곳에서 온 알림은 없다 */
  card?: string;
  title: string;
  message: string;
  at: number;
  opts: NotifyOpts;
  active: boolean;
  /** duration 이 끝나는 시각 */
  until?: number;
  go?: () => void;
}

/** 사이드바 종 뷰 — items 는 새것이 앞, unread 는 종 뷰를 보지 않는 동안 온 수 (액티비티 바 배지) */
export const notifyFeed = reactive({ items: [] as Notice[], unread: 0 });
let seq = 0;
const win = tauri ? tauri.window.getCurrentWindow().label : '';

function bellViewShown(): boolean {
  return sideBarShown() && workbench.activeViewlet === 'notifications';
}

/** 우선순위 기준 — 그 우선순위와 그 아래면 걸린다. 'off' 는 아무것도 걸리지 않는다 */
function atOrBelow(n: Notice, t: NotifyThreshold): boolean {
  return t !== 'off' && priorityRank(n.opts.priority) <= priorityRank(t);
}

/** 알림 설정의 Hide — 종 뷰의 "Hidden" 에만 */
export function noticeHidden(n: Notice): boolean {
  const s = settings.notifyWindow;
  return s.colors[n.opts.color ?? 'none'] === 'hide' || atOrBelow(n, s.hidePriority);
}

/** 보통 알림 — hide 도 silent 도 아니다. 상자·소리·깜빡임·안 읽은 수의 대상 */
function loud(n: Notice): boolean {
  const s = settings.notifyWindow;
  return !noticeHidden(n) && !n.opts.silent && s.colors[n.opts.color ?? 'none'] !== 'silent' && !atOrBelow(n, s.silentPriority);
}

/** 소리를 낸 시각 — 창들이 같은 출처라 localStorage 를 함께 본다. 같은 알림을 여러 창이 받아도, 몰려 와도 1.5초에 한 번 */
const SOUND_KEY = 'superlite.notifySoundAt';
const SOUND_GAP_MS = 1500;

/** Tauri UserAttentionType.Informational */
const USER_ATTENTION_INFORMATIONAL = 2;

/** 소리와 작업 표시줄 깜빡임 — 상자 켜기와 따로다 */
function ring(): void {
  const s = settings.notifyWindow;
  if (s.soundEnabled) {
    const now = Date.now();
    if (now - Number(localStorage.getItem(SOUND_KEY) ?? 0) >= SOUND_GAP_MS) {
      localStorage.setItem(SOUND_KEY, String(now));
      playNotifySound(s.sound, s.soundVolume);
    }
  }
  // 깜빡임은 포커스를 받을 때까지 남는다(Windows 는 네 번 깜빡인 뒤 강조가 남는다) — 보고 있는 창은 깜빡이지 않는다
  if (s.taskbarFlash && tauri && !document.hasFocus()) void tauri.window.getCurrentWindow().requestUserAttention(USER_ATTENTION_INFORMATIONAL);
}

function deactivate(n: Notice): void {
  if (!n.active) return;
  n.active = false;
  delete n.until;
  dropFromNotifyWindow({ key: n.key });
}

/** 삭제 정책 — 비활성이 keepInactive 를 넘으면 오래된 비활성부터. 활성은 지우지 않는다 */
function prune(): void {
  let inactive = notifyFeed.items.filter((n) => !n.active).length - settings.notifyWindow.keepInactive;
  for (let i = notifyFeed.items.length - 1; i >= 0 && inactive > 0; i--) {
    if (notifyFeed.items[i].active) continue;
    notifyFeed.items.splice(i, 1);
    inactive--;
  }
}

interface Post {
  src: string;
  card?: string;
  title: string;
  message: string;
  opts: NotifyOpts;
  /** 그 카드를 지금 보고 있다 — 상자에 올리지 않고, keep 이 아니면 처음부터 비활성 */
  watching: boolean;
  go?: () => void;
}

function post(p: Post): void {
  const now = Date.now();
  const key = p.opts.id !== undefined ? `${p.src}\n${p.opts.id}` : `${p.src}\n#${win}:${seq + 1}`;
  const items = notifyFeed.items;
  // 같은 id 는 덮어쓴다 — 상자의 줄은 같은 key 라 상자가 덮어쓴다
  const old = items.findIndex((n) => n.key === key);
  const replaced = old !== -1;
  const replacedLive = replaced && items[old].active;
  if (replaced) items.splice(old, 1);
  // yield — 같은 보낸 쪽에 우선순위가 같거나 높은 알림이 오면 비활성
  const rank = priorityRank(p.opts.priority);
  for (const n of items) if (n.src === p.src && n.active && n.opts.yield && rank >= priorityRank(n.opts.priority)) deactivate(n);
  const n: Notice = {
    seq: ++seq, key, src: p.src, card: p.card, title: p.title, message: p.message, at: now, opts: p.opts,
    active: !p.watching || p.opts.keep,
    ...(p.opts.duration !== null ? { until: now + p.opts.duration * 1000 } : {}),
  };
  // 가기는 상자의 줄 누르기와 종 뷰의 줄 클릭이 같이 쓴다 — keep 이 아니면 비활성. reactive 목록에 넣은 뒤의 프록시를 고쳐야 화면이 따라온다
  if (p.go) {
    const go = p.go;
    n.go = () => {
      const it = notifyFeed.items.find((x) => x.seq === n.seq);
      if (it && !it.opts.keep) deactivate(it);
      go();
    };
  }
  items.unshift(n);
  prune();
  const shown = loud(n);
  if (!bellViewShown() && shown) notifyFeed.unread++;
  const fresh = n.active && !p.watching && shown;
  if (fresh && !replacedLive) ring();
  if (fresh && settings.notifyWindow.enabled) {
    const s = settings.notifyWindow;
    forwardToNotifyWindow({
      color: n.opts.color, title: n.title, message: n.message, key, go: n.go, at: n.at,
      ...(s.dismissSeconds > 0 ? { ttl: s.dismissSeconds * 1000 } : {}),
    });
  } else if (replaced) {
    dropFromNotifyWindow({ key });
  }
}

/** clean — 그 보낸 쪽의 알림(id 를 주면 그 알림만)을 비활성으로 */
function clearFrom(src: string, id: string | undefined): void {
  for (const n of notifyFeed.items) if (n.src === src && (id === undefined || n.opts.id === id)) deactivate(n);
}

/** duration — 1초마다 */
function expire(): void {
  const now = Date.now();
  for (const n of notifyFeed.items) if (n.until !== undefined && n.until <= now) deactivate(n);
}

/** 그 세션 모듈의 세션 탭과 컨텍스트 */
function sessionOf(m: AgentModule): { tab: SessionTab; ctx: SessionCtx } | null {
  for (const tab of sessions.list) {
    const ctx = sessionCtxOf(tab.id);
    if (ctx?.terminals.agent === m) return { tab, ctx };
  }
  return null;
}

/** 카드(tmux 세션)의 이름과 그 카드로 가는 동작 — 이 창에 열려 있지 않으면 세션 이름, 가기는 세션 탭까지만 */
function cardOf(tab: SessionTab, ctx: SessionCtx, tmuxId: string): { title: string; go: () => void } {
  const inst = ctx.terminals.terminals.list.find((t) => t.tmux?.id === tmuxId);
  let label: string | undefined;
  if (inst) {
    for (const g of ctx.editors.editors.groups) {
      for (const t of g.tabs) {
        const cards: Tab[] = t.kind === 'deck' ? t.cards.tabs : [t];
        const c = cards.find((c) => c.kind === 'terminal' && c.term === inst.id);
        if (c) label = cardLabel(c);
      }
    }
  }
  const title = label ?? ctx.terminals.state.list.find((t) => t.id === tmuxId)?.name ?? inst?.tmux?.name ?? tab.name;
  return {
    title,
    go: () => {
      activateSession(tab.id);
      if (inst && ctx.editors.focusTerminalTab(inst.id)) ctx.editors.requestFocus();
    },
  };
}

// 옛 에이전트 상태 경로 (agent-state-retire 가 걷는다) — 끝남·입력 대기를 그 카드의 id 'agent' 알림으로. 여러 창이 같은 카드를 보내도
// 상자의 key 가 같아 한 줄이다. 다시 돌면 비활성으로
const AGENT_ID = 'agent';
function agentChanged(m: AgentModule, tmuxId: string, status: AgentStatus, prev: AgentStatus | null, watching: boolean): void {
  // 다시 돌면 끝남·입력 대기 알림은 낡았다 — 다른 창에서 답했을 수도 있다
  if (status.state === 'running' && prev?.state !== 'running') clearFrom(tmuxId, AGENT_ID);
  // 부팅·재접속 때 처음 받는 상태(prev 없음)는 지난 일이라 올리지 않는다
  if (prev === null || prev.state === status.state) return;
  const input = status.state === 'needsInput';
  if (!input && !(status.state === 'idle' && prev.state === 'running')) return;
  const s = sessionOf(m);
  if (!s) return;
  const { title, go } = cardOf(s.tab, s.ctx, tmuxId);
  post({
    src: tmuxId, card: tmuxId, title, message: input ? (status.detail.message ?? 'Waiting for input') : 'Finished',
    opts: resolveNotifyOpts(undefined, input ? 'yellow' : 'green', { id: AGENT_ID }), watching, go,
  });
}

/** 그 카드를 봤다 — keep 이 아닌 활성 알림을 비활성으로 */
function cardSeen(card: string): void {
  for (const n of notifyFeed.items) if (n.card === card && n.active && !n.opts.keep) deactivate(n);
}

/** 셸·main 의 보낸 쪽 — 요청자 카드(tmux)가 있으면 그 카드, 없으면 세션 */
const shellSrc = (tab: SessionTab, tmux: string | null): string => tmux ?? `session:${tab.id}`;

/** `sl notify` 와 main 의 api.notify({tmux}) — 요청자 카드(tmux)가 있으면 그 카드 이름·가기로, 없으면 세션 이름·세션 탭으로 */
export function noticeFromShell(tab: SessionTab, ctx: SessionCtx, tmux: string | null, opts: NotifyOpts, message: string): void {
  const card = tmux === null ? null : cardOf(tab, ctx, tmux);
  post({
    src: shellSrc(tab, tmux), card: tmux ?? undefined, message, opts,
    title: card?.title ?? tab.name,
    watching: tmux !== null && ctx.terminals.agent.watchingTmux(tmux),
    go: card?.go ?? (() => activateSession(tab.id)),
  });
}

/** `sl notify --clear [id]` */
export function clearFromShell(tab: SessionTab, tmux: string | null, id: string | undefined): void {
  clearFrom(shellSrc(tab, tmux), id);
}

/** 카드가 아닌 곳의 플러그인 알림 — renderer·main 의 api.notify(tmux 없이), 사이드바·떠 있는 창 자리의 ctx.notify. 줄 제목은 플러그인 id */
export function noticeFromPlugin(pluginId: string, opts: NotifyOpts, message: string): void {
  post({ src: `plugin:${pluginId}`, title: pluginId, message, opts, watching: false });
}

export function clearFromPlugin(pluginId: string, id: string | undefined): void {
  clearFrom(`plugin:${pluginId}`, id);
}

/** 플러그인 카드의 열쇠 — 보관소 id 라 다른 창의 같은 카드와 같고 카드를 옮겨도 그대로다 */
function cardKey(at: SessionCtx, t: Tab): string {
  return (t.kind === 'plugin' ? at.decks.sidOf(t) : undefined) ?? t.id;
}

/** 이 세션에서 본문에 보이는 탭·카드 — 그룹마다 활성 탭(덱이면 활성 카드) */
function visibleLeaves(at: SessionCtx): Tab[] {
  return at.editors.editors.groups.flatMap((g) => {
    const t = g.tabs.find((t) => t.id === g.activeTabId);
    if (!t) return [];
    return [t.kind === 'deck' ? t.cards.tabs.find((c) => c.id === t.cards.activeTabId) ?? t : t];
  });
}

/** 카드 화면의 ctx.notify — at 은 그 화면이 든 세션(배경이어도), tabId 는 그 탭·카드. 줄 제목은 그 카드 이름, 가기는 그 세션 탭 + 그 카드.
 *  그 카드를 보고 있으면(창 포커스 + 활성 세션 + 보이는 카드) 상자에 올리지 않는다 */
export function noticeFromView(at: SessionCtx, tabId: string, opts: NotifyOpts, message: string): void {
  const tab = sessions.list.find((t) => sessionCtxOf(t.id) === at);
  const leaf = at.editors.locate(tabId)?.tab;
  if (!tab || !leaf) return;
  const card = cardKey(at, leaf);
  post({
    src: card, card, message, opts,
    title: cardLabel(leaf),
    watching: document.hasFocus() && sessions.activeId === tab.id && visibleLeaves(at).includes(leaf),
    go: () => {
      activateSession(tab.id);
      // 누를 때 다시 찾는다 — 그 사이 다른 덱·그룹으로 옮겨졌을 수 있다
      const now = at.editors.locate(tabId);
      if (!now) return;
      if (now.deck) at.editors.setActiveCard(now.group.id, now.deck.id, tabId);
      else at.editors.setActiveTab(now.group.id, tabId);
      at.editors.requestFocus();
    },
  });
}

/** 카드 화면의 ctx.notify.clear */
export function clearFromView(at: SessionCtx, tabId: string, id: string | undefined): void {
  const leaf = at.editors.locate(tabId)?.tab;
  if (leaf) clearFrom(cardKey(at, leaf), id);
}

/** 이 창의 세션 탭들에서 그 플러그인의 그 카드(cardKey) — 배경 세션 포함, 숨긴 deck 은 보지 않는다 (동그라미도 세지 않는다) */
function pluginCard(pluginId: string, card: string): { at: SessionCtx; tabId: string } | null {
  for (const s of sessions.list) {
    const at = sessionCtxOf(s.id);
    if (!at) continue;
    for (const g of at.editors.editors.groups) {
      for (const t of g.tabs) {
        for (const c of t.kind === 'deck' ? t.cards.tabs : [t]) {
          if (c.kind === 'plugin' && c.pluginId === pluginId && cardKey(at, c) === card) return { at, tabId: c.id };
        }
      }
    }
  }
  return null;
}

/** renderer 의 api.notify({card}) (ticket notify-background-session-cards) — 화면이 아직 없는 카드(누르지 않은 배경 세션 탭)의 알림.
 *  그 카드 화면의 ctx.notify 와 같은 자리라 화면이 뜨면 같은 id 로 덮어쓴다. 이 창에 그 카드가 없으면 무동작 (다른 창의 카드일 수 있다) */
export function noticeFromCard(pluginId: string, card: string, opts: NotifyOpts, message: string): void {
  const c = pluginCard(pluginId, card);
  if (c) noticeFromView(c.at, c.tabId, opts, message);
}

/** renderer 의 api.notify.clear(id, {card}) */
export function clearFromCard(pluginId: string, card: string, id: string | undefined): void {
  if (pluginCard(pluginId, card)) clearFrom(card, id);
}

/** 그 플러그인 카드를 봤다 — 화면 안을 눌렀을 때 (PluginView) */
export function viewSeen(at: SessionCtx, tabId: string): void {
  const leaf = at.editors.locate(tabId)?.tab;
  if (leaf) cardSeen(cardKey(at, leaf));
}

/** 보이는 플러그인 카드는 본 것 — 보이는 카드가 바뀌거나 창이 포커스를 받을 때. 터미널 카드는 model/agent 의 seenVisible 이 한다 */
function seenVisibleViews(): void {
  const at = sessionCtxOf(sessions.activeId);
  if (!at || !document.hasFocus()) return;
  for (const t of visibleLeaves(at)) if (t.kind === 'plugin') cardSeen(cardKey(at, t));
}

// ---- 동그라미

const COLOR_ORDER: DotColor[] = [...NOTIFY_COLORS, 'none'];

/** 그 카드들의 활성 알림 가운데 최고 우선순위 — 색이 여럿이면 나눠 그리고 effect 는 끈다. 활성 알림이 없으면 null */
function noticeDot(cards: string[]): DotSpec | null {
  if (cards.length === 0) return null;
  const set = new Set(cards);
  const live = notifyFeed.items.filter((n) => n.active && n.card !== undefined && set.has(n.card));
  if (live.length === 0) return null;
  const top = Math.max(...live.map((n) => priorityRank(n.opts.priority)));
  const tops = live.filter((n) => priorityRank(n.opts.priority) === top);
  const have = new Set(tops.map((n) => n.opts.color ?? 'none'));
  const colors = COLOR_ORDER.filter((c) => have.has(c));
  return {
    colors,
    effect: colors.length === 1 && tops.every((n) => n.opts.effect === 'breathe') ? 'breathe' : 'none',
    label: tops.map((n) => n.message).join('\n'),
  };
}

function tmuxOfTerm(at: SessionCtx, term: number): string | undefined {
  return at.terminals.terminals.list.find((i) => i.id === term)?.tmux?.id;
}
/** 탭·카드 하나의 알림 열쇠 — 터미널은 tmux 세션 id, 플러그인은 cardKey. 그 밖은 없다 */
function leafCard(at: SessionCtx, t: Tab): string | undefined {
  if (t.kind === 'terminal') return tmuxOfTerm(at, t.term);
  return t.kind === 'plugin' ? cardKey(at, t) : undefined;
}

/** 터미널 하나(카드 행·사이드바 행) — 닫기 요청이면 빨강이 먼저, 다음은 알림, 없으면 옛 에이전트 상태 */
export function terminalDot(at: SessionCtx, tmuxId: string | undefined): DotSpec | null {
  if (tmuxId === undefined) return null;
  const agent = at.terminals.agent;
  if (agent.closing(tmuxId)) return agent.dotOfTmux(tmuxId);
  return noticeDot([tmuxId]) ?? agent.dotOfTmux(tmuxId);
}
/** 카드 행 — 터미널 카드와 플러그인 카드 */
export function cardDot(at: SessionCtx, t: Tab): DotSpec | null {
  if (t.kind === 'terminal') return terminalDot(at, tmuxOfTerm(at, t.term));
  const c = leafCard(at, t);
  return c === undefined ? null : noticeDot([c]);
}
/** 에디터 탭 — 탭 자신과 덱의 카드들 */
export function tabDot(at: SessionCtx, tab: Tab): DotSpec | null {
  const leaves = tab.kind === 'deck' ? tab.cards.tabs : [tab];
  return noticeDot(leaves.flatMap((t) => leafCard(at, t) ?? [])) ?? at.terminals.agent.dotOfTab(tab);
}
/** 세션 탭 — 그 세션의 모든 터미널과 플러그인 카드 */
export function sessionDot(at: SessionCtx): DotSpec | null {
  const cards = at.terminals.terminals.list.flatMap((i) => (i.tmux ? [i.tmux.id] : []));
  for (const g of at.editors.editors.groups) {
    for (const t of g.tabs) for (const c of t.kind === 'deck' ? t.cards.tabs : [t]) if (c.kind === 'plugin') cards.push(cardKey(at, c));
  }
  return noticeDot(cards) ?? at.terminals.agent.dotOfSession();
}
/** 사이드바 Terminals 행·모바일 세션 목록 — 활성 세션의 tmux 세션 하나 */
export function listedDot(tmuxId: string): DotSpec | null {
  const at = sessionCtxOf(sessions.activeId);
  return at ? terminalDot(at, tmuxId) : null;
}

// ---- 종 뷰

/** 종 뷰를 열면 다 읽은 것 */
export function markNoticesRead(): void {
  notifyFeed.unread = 0;
}

function removeWhere(pred: (n: Notice) => boolean): void {
  const keep: Notice[] = [];
  for (const n of notifyFeed.items) {
    if (!pred(n)) keep.push(n);
    else if (n.active) dropFromNotifyWindow({ key: n.key });
  }
  notifyFeed.items.splice(0, notifyFeed.items.length, ...keep);
}

export function clearNotices(): void {
  removeWhere(() => true);
  notifyFeed.unread = 0;
}

/** 비활성 알림만 지운다 (종 뷰 제목 줄) */
export function clearInactiveNotices(): void {
  removeWhere((n) => !n.active);
}

export function removeNotice(seq: number): void {
  removeWhere((n) => n.seq === seq);
}

/** 알림 설정 한 칸(설정 탭 Notifications 분류·종 뷰 아래 막대) — 바꾸고 settings.json 에 남긴다. 켜기·끄기는 상자를 바로 보이거나 감춘다 */
export function setNotifySetting<K extends keyof Settings['notifyWindow']>(key: K, value: Settings['notifyWindow'][K]): void {
  settings.notifyWindow[key] = value;
  void saveSettings();
  if (key === 'enabled') (value ? showNotifyWindow : hideNotifyWindow)();
  if (key === 'keepInactive') prune();
}

/** 상자 모양·빛 효과 — 설정의 사본 (상자와 설정 탭의 미리보기가 받는다) */
export function notifyLook(): NotifyLook {
  const s = settings.notifyWindow;
  return {
    opacity: s.opacity, density: s.density,
    effects: [...s.effects], repeatEffects: [...s.repeatEffects], repeatSeconds: s.repeatSeconds, rowEffects: [...s.rowEffects],
    effectOptions: JSON.parse(JSON.stringify(s.effectOptions)) as NotifyLook['effectOptions'],
  };
}

/** 부팅 때 한 번, 설정이 도착한 뒤 — 켜져 있으면 상자를 띄운다(앱은 창이 이미 있으면 그대로 둔다 — 다른 창이 띄웠거나 사용자가 숨겼다) */
export function initNotifyFeed(): void {
  setAgentNotices({ changed: agentChanged, seen: cardSeen });
  watch(notifyLook, setNotifyLook, { immediate: true, deep: true });
  watch(() => settings.notifyWindow.hideInFullscreen, setNotifyFullscreenHide, { immediate: true });
  watch(bellViewShown, (on) => { if (on) markNoticesRead(); });
  watch(() => {
    const at = sessionCtxOf(sessions.activeId);
    return at ? visibleLeaves(at).map((t) => t.id).join(',') : '';
  }, seenVisibleViews);
  window.addEventListener('focus', seenVisibleViews);
  setInterval(expire, 1000);
  // 상자 우클릭 "숨기기" = 이 설정 끄기 (ticket notify-box-taskbar-hide-sync) — 앱은 알림 창 메뉴를 Rust 가 띄우므로 이벤트로 받는다
  if (tauri) void tauri.event.listen(HIDDEN_EVENT, () => setNotifySetting('enabled', false), { target: win });
  if (!settings.notifyWindow.enabled) return;
  if (tauri) void tauri.core.invoke('notify_window_open', { reveal: false });
  else notifyOverlay.shown = true;
}
