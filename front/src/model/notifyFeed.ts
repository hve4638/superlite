/**
 * 알림 상자에 무엇을 올리는가 (ticket topmost-notify-window-usage) — 에이전트 끝남(running → idle)·입력 대기(needsInput)·`sl notify`,
 * 그리고 플러그인 카드 화면의 ctx.notifyBox (ticket plugin-card-agent-notify — sl notify 와 같되 토스트 없이).
 * 받은 알림은 모두 이 창의 보관 목록(사이드바 종 뷰)에 쌓이고, 설정(settings.notifyWindow)이 허락하면 상자(model/notifyWindow)에도 오른다.
 *
 * - 줄에는 보낸 카드 이름이 붙는다. 그 카드를 보고 있으면(창 포커스 + 보이는 카드) 상자에 올리지 않는다.
 * - 그 카드를 보면(model/agent 의 markSeen — 카드로 옮기거나 입력할 때) 그 카드의 줄이 상자에서 사라진다. 설정의 시간이 지나도 사라진다.
 * - 같은 카드의 에이전트 상태는 한 줄 — 여러 창이 같은 카드를 보내도 key 가 같아 덮어쓴다. 에이전트가 다시 돌면 그 줄을 지운다.
 * - 보관 목록은 창마다, 메모리에만 있다 (앱을 끄면 비워진다). 본 알림(seen — 상자의 가기를 눌렀거나 그 카드를 봤거나 처음부터 보고 있던 것)은
 *   종 뷰에서 흐리게 그리고 한꺼번에 지울 수 있다. 상자에서 휠 클릭으로 지웠거나 시간이 지나 사라진 것은 본 것이 아니다 (사용자 지시 2026-11-21).
 */
import { reactive, watch } from '@vue/reactivity';
import type { AgentStatus } from '../backend/types';
import { setAgentNotices, type AgentModule } from './agent';
import { cardLabel, type Tab } from './editors';
import { activateSession, sessionCtxOf, sessions, type SessionTab } from './sessions';
import { settings, saveSettings, type Settings } from './settings';
import type { SessionCtx } from './session';
import { workbench, sideBarShown } from './workbench';
import {
  dropFromNotifyWindow, forwardToNotifyWindow, hideNotifyWindow, notifyOverlay, setNotifyFullscreenHide, setNotifyLook, showNotifyWindow,
} from './notifyWindow';
import { tauri } from './tauri';
import { NOTIFY_COLORS, type NotifyColor } from '../notify/shared';

/** 알림 종류 — 거르기(settings.notifyWindow.show)와 다시 띄우기(reshow)의 단위 */
export type NoticeKind = 'done' | 'input' | 'notify';

export interface Notice {
  id: number;
  kind: NoticeKind;
  /** 없으면 색 없음 (회색으로 그린다) */
  color?: NotifyColor;
  title: string;
  message: string;
  at: number;
  /** 보낸 카드의 보관소 id (터미널은 tmux 세션 id, 플러그인 카드는 card id — 비보존이면 탭 id) — 그 카드를 보면 seen */
  card?: string;
  seen: boolean;
  go?: () => void;
}

/** 보관 목록이 넘치면 오래된 것부터 버린다 */
const MAX_ARCHIVE = 200;

/** 사이드바 종 뷰 — items 는 새것이 앞, unread 는 종 뷰를 보지 않는 동안 온 수 (액티비티 바 배지) */
export const notifyFeed = reactive({ items: [] as Notice[], unread: 0 });
let seq = 0;
/** 이 창이 상자에 올린 줄이 있는 카드 — 볼 때마다(입력 한 번마다) 지우기를 보내지 않게 */
const alive = new Set<string>();

function bellViewShown(): boolean {
  return sideBarShown() && workbench.activeViewlet === 'notifications';
}

interface Post {
  kind: NoticeKind;
  color?: NotifyColor;
  title: string;
  message: string;
  card?: string;
  key?: string;
  /** 그 카드를 지금 보고 있다 — 보관만 하고 상자에는 올리지 않는다 */
  watching: boolean;
  go?: () => void;
}

function post(p: Post): void {
  const n: Notice = { id: ++seq, kind: p.kind, color: p.color, title: p.title, message: p.message, at: Date.now(), card: p.card, seen: p.watching };
  // 가기는 상자의 체크와 종 뷰의 줄 클릭이 같이 쓴다 — 누르면 본 것. reactive 목록에 넣은 뒤의 프록시를 고쳐야 화면이 따라온다
  if (p.go) {
    const go = p.go;
    n.go = () => {
      const it = notifyFeed.items.find((x) => x.id === n.id);
      if (it) it.seen = true;
      go();
    };
  }
  notifyFeed.items.unshift(n);
  notifyFeed.items.splice(MAX_ARCHIVE);
  if (!bellViewShown()) notifyFeed.unread++;
  const s = settings.notifyWindow;
  if (!s.enabled || !s.show[p.kind] || p.watching) return;
  forwardToNotifyWindow({
    color: p.color, title: p.title, message: p.message, card: p.card, key: p.key, go: n.go,
    ...(s.dismissSeconds > 0 ? { ttl: s.dismissSeconds * 1000 } : {}),
  });
  if (p.card !== undefined) alive.add(p.card);
  if (s.reshow === 'all' || (s.reshow === 'input' && p.kind === 'input')) showNotifyWindow();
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

function agentChanged(m: AgentModule, tmuxId: string, status: AgentStatus, prev: AgentStatus | null, watching: boolean): void {
  const key = `agent:${tmuxId}`;
  // 다시 돌면 끝남·입력 대기 줄은 낡았다 — 다른 창에서 답했을 수도 있다
  if (status.state === 'running' && prev?.state !== 'running') dropFromNotifyWindow({ key });
  // 부팅·재접속 때 처음 받는 상태(prev 없음)는 지난 일이라 올리지 않는다
  if (prev === null || prev.state === status.state) return;
  const kind: NoticeKind | null = status.state === 'needsInput' ? 'input' : status.state === 'idle' && prev.state === 'running' ? 'done' : null;
  if (kind === null) return;
  const s = sessionOf(m);
  if (!s) return;
  const { title, go } = cardOf(s.tab, s.ctx, tmuxId);
  const message = kind === 'input' ? (status.detail.message ?? 'Waiting for input') : 'Finished';
  post({ kind, color: kind === 'input' ? 'yellow' : 'green', title, message, card: tmuxId, key, watching, go });
}

function cardSeen(tmuxId: string): void {
  for (const n of notifyFeed.items) if (!n.seen && n.card === tmuxId) n.seen = true;
  if (!alive.delete(tmuxId)) return;
  dropFromNotifyWindow({ card: tmuxId });
}

/** `sl notify [--color C] 메시지` — 요청자 카드(tmux)가 있으면 그 카드 이름으로, 없으면 세션 이름으로 */
export function noticeFromShell(tab: SessionTab, ctx: SessionCtx, tmux: string | null, color: NotifyColor | undefined, message: string): void {
  const card = tmux === null ? null : cardOf(tab, ctx, tmux);
  post({
    kind: 'notify', color, message,
    title: card?.title ?? tab.name,
    card: tmux ?? undefined,
    watching: tmux !== null && ctx.terminals.agent.watchingTmux(tmux),
    go: card?.go ?? (() => activateSession(tab.id)),
  });
}

/** 플러그인 카드의 줄 열쇠 — 보관소 id 라 다른 창의 같은 카드와 같고 카드를 옮겨도 그대로다 */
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

/** ctx.notifyBox — at 은 그 화면이 든 세션(배경이어도), tabId 는 그 탭·카드. 줄 제목은 그 카드 이름, 가기는 그 세션 탭 + 그 카드.
 *  그 카드를 보고 있으면(창 포커스 + 활성 세션 + 보이는 카드) 보관만 한다. 색을 빼면 색 없음 */
export function noticeFromView(at: SessionCtx, tabId: string, color: NotifyColor | undefined, message: string): void {
  if (color !== undefined && !NOTIFY_COLORS.includes(color)) throw new Error(`unknown color: ${String(color)} (${NOTIFY_COLORS.join(', ')})`);
  const tab = sessions.list.find((t) => sessionCtxOf(t.id) === at);
  const leaf = at.editors.locate(tabId)?.tab;
  if (!tab || !leaf) return;
  post({
    kind: 'notify', color, message,
    title: cardLabel(leaf),
    card: cardKey(at, leaf),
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

/** 종 뷰를 열면 다 읽은 것 */
export function markNoticesRead(): void {
  notifyFeed.unread = 0;
}

export function clearNotices(): void {
  notifyFeed.items.splice(0);
  notifyFeed.unread = 0;
}

/** 본 알림만 지운다 (종 뷰 제목 줄) */
export function clearSeenNotices(): void {
  const keep = notifyFeed.items.filter((n) => !n.seen);
  notifyFeed.items.splice(0, notifyFeed.items.length, ...keep);
}

export function removeNotice(id: number): void {
  const i = notifyFeed.items.findIndex((n) => n.id === id);
  if (i !== -1) notifyFeed.items.splice(i, 1);
}

/** 종 뷰의 설정 한 칸 — 바꾸고 settings.json 에 남긴다. 켜기·끄기는 상자를 바로 보이거나 감춘다 */
export function setNotifySetting<K extends keyof Settings['notifyWindow']>(key: K, value: Settings['notifyWindow'][K]): void {
  settings.notifyWindow[key] = value;
  void saveSettings();
  if (key === 'enabled') (value ? showNotifyWindow : hideNotifyWindow)();
}

/** 부팅 때 한 번, 설정이 도착한 뒤 — 켜져 있으면 상자를 띄운다(앱은 창이 이미 있으면 그대로 둔다 — 다른 창이 띄웠거나 사용자가 숨겼다) */
export function initNotifyFeed(): void {
  setAgentNotices({ changed: agentChanged, seen: cardSeen });
  watch(() => {
    const s = settings.notifyWindow;
    return { opacity: s.opacity, width: s.width, density: s.density };
  }, setNotifyLook, { immediate: true, deep: true });
  watch(() => settings.notifyWindow.hideInFullscreen, setNotifyFullscreenHide, { immediate: true });
  watch(bellViewShown, (on) => { if (on) markNoticesRead(); });
  watch(() => {
    const at = sessionCtxOf(sessions.activeId);
    return at ? visibleLeaves(at).map((t) => t.id).join(',') : '';
  }, seenVisibleViews);
  window.addEventListener('focus', seenVisibleViews);
  if (!settings.notifyWindow.enabled) return;
  if (tauri) void tauri.core.invoke('notify_window_open', { reveal: false });
  else notifyOverlay.shown = true;
}
