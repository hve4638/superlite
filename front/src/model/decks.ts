// 덱 모델 (ticket deck-card-model, 사용자 결정 2026-09-30). deck 은 보여 주는 방식이라 프런트의 것이고, 보존 card(터미널 — tmux 를 쓰는
// 데몬일 때, 플러그인 card 중 preserve 를 켠 것)와 그 deck 안 순서는 상태 보관소(statestore, 와이어 v34)가 원본이다. 덱 탭(DeckTab)은
// 보관소 덱 열쇠(key)를 들고 "그 deck 을 여는 자리" 가 된다 — 같은 열쇠의 자리가 같은 창 분할·보조 창·다른 브라우저 탭에 여럿일 수
// 있고, 자리마다 보이는 card(포커스)는 독립이다. 이 모듈은 보관소의 snapshot·알림을 거울로 들고 이 세션의 자리들을 맞춘다: 보관소에
// 없는 보존 card 는 빼고, 없는 것은 붙이고(터미널은 tmux attach, 플러그인은 desc 로 탭을 만든다), 보존 card 순서를 보관소대로 둔다.
// 비보존 card(편집기·웹·preserve 없는 플러그인 card)는 그 자리의 것이라 보관소에 보내지 않고, 순서 맞추기에서는 바로 앞 보존 card 에
// 붙어 따라간다 (완벽하지 않아도 된다 — 사용자 결정).
//
// 제거 (ticket "card 제거 판정과 알림"): 보존 card 는 보관소가 판정하고 데몬이 tmux 세션 종료·owned 서비스 release 를 한 뒤
// cardRemoved 를 방송한다 — 여기서는 받은 알림으로 자리에서 빼고 onCardRemoved 훅·pluginBus card.removed 를 낸다. 비보존 card 는 이
// 프런트가 판정한다 (card x = close, deck Ctrl+x = deck-close, deck x 로 그 자리가 닫힐 때 = cleanup) — 훅을 받은 services 가
// releaseCardServices 를 부른다. 창·ws 탭 닫기와 창 이동은 정리가 아니라 내지 않는다.
// card.hidden·shown: 보관소 open(모든 프런트가 연 deck 열쇠의 합)에서 deck 이 빠지고 들어올 때 그 deck 의 보존 card 마다.
import { reactive, toRaw, watch } from '@vue/reactivity';
import type { RemoteMode, StoreCard, StoreDeck, StoreEvent, ThinBackend } from '../backend/types';
import { cardsOf, type Card, type DeckTab, type PluginTab, type createEditors } from './editors';
import { confirmKill, type CardSeat, type TerminalInstance, type createTerminals } from './terminal';
import { emitEvent } from './pluginBus';
import { ctx } from './ctx';
import { errText, notify } from './notifications';

export type CardRemoveReason = 'close' | 'deck-close' | 'cleanup' | 'exited' | 'replaced' | 'cancelled';

/** card 제거 알림 — card 는 창과 무관한 id(서비스 owner: 보존 card 는 보관소 id·터미널은 tmux 세션 id, 비보존은 탭 id), deck 은 보관소
 *  열쇠(비보존 card 만 든 덱은 덱 탭 id). preserved 면 데몬이 이미 owned 서비스를 release 했다 */
export interface CardRemoved {
  card: string;
  deck: string;
  cardKind: string;
  pluginId?: string;
  reason: CardRemoveReason;
  /** cancelled — 끝난 숨긴 교체 card 의 대상 card id (ticket plugin-card-replace) */
  replacing?: string;
  preserved: boolean;
}

type RemovedHook = (ev: CardRemoved, backend: ThinBackend) => void;
const removedHooks = new Set<RemovedHook>();

/** 코어 훅 — 모든 세션(배경 포함)의 card 제거. 버스(card.removed)는 활성 세션 것만이라 놓치는 제거가 없게 이것을 쓴다 (두 워커 합의,
 *  사용자 2026-09-30). 반환은 해제 함수 */
export function onCardRemoved(fn: RemovedHook): () => void {
  removedHooks.add(fn);
  return () => removedHooks.delete(fn);
}

/** 보존 card 의 state 공유 (plugin-api PluginViewCtx.shared) — 같은 card 를 연 모든 자리가 같은 값을 본다 */
export interface SharedState {
  get(key: string): Promise<unknown>;
  all(): Promise<Record<string, unknown>>;
  set(key: string, value: unknown): Promise<void>;
  on(cb: (key: string, value: unknown) => void): () => void;
}

type Place = { groupId: number; tab: DeckTab };

/** 보존 플러그인 card 의 보관소 id — 프런트가 만든다 (보관소 알림이 등록 응답보다 먼저 와도 같은 card 로 알아보게) */
export function freshCardId(): string {
  return `c${Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export function createDecks(
  backend: ThinBackend,
  editorsM: ReturnType<typeof createEditors>,
  termsM: ReturnType<typeof createTerminals>,
  isActive: () => boolean,
  remoteMode: () => RemoteMode,
) {
  /** 보관소 거울 — live 는 snapshot 을 한 번이라도 받았는가 (보관소가 없는 백엔드·닿지 못한 동안 false: 종전 동작) */
  const store = reactive({
    live: false,
    rev: 0,
    decks: new Map<string, StoreDeck>(),
    cards: new Map<string, StoreCard>(),
    open: [] as string[],
  });
  /** 이 프런트가 deckNew 로 받았으나 아직 첫 card 가 들어가지 않은 열쇠 — 보관소는 빈 deck 을 알리지 않아 맞추기가 열쇠를 지우지 않게 */
  const pendingKeys = new Set<string>();

  // ---- 보관소 거울

  let loading: Promise<void> | null = null;
  /** snapshot 을 받는 동안 온 알림 — 받은 뒤 rev 로 걸러 적용한다 */
  let queued: StoreEvent[] = [];
  /** 보관소에 닿지 못했다는 알림을 이미 띄웠다 — 다시 받기에 성공할 때까지 되풀이하지 않는다 */
  let unreachableShown = false;
  function load(): Promise<void> {
    // WHY: Minimal 데몬은 보관소를 일부러 두지 않는다 (원격에 아무것도 두지 않는 모드) — 묻지 않고 보관소 없는 경로로 돈다. 물으면
    //      아래 "닿지 못함" 오류 알림이 고장처럼 뜬다 (ticket minimal-statestore-unreachable-notice, 사용자 결정 2026-11-19). 모드는
    //      attach 응답에서 resync 보다 먼저 정해진다 (ws.ts)
    if (!backend.storeSnapshot || remoteMode() === 'minimal') return Promise.resolve();
    loading ??= (async () => {
      try {
        const s = await backend.storeSnapshot!();
        store.rev = s.rev;
        store.decks = new Map(s.decks.map((d) => [d.key, d]));
        store.cards = new Map(s.cards.map((c) => [c.id, c]));
        setOpen(s.open, !store.live);
        store.live = true;
        sentOpen = null;
        pushOpen();
        unreachableShown = false;
      } catch (e) {
        console.warn(`storeSnapshot 실패: ${errText(e)}`);
        // WHY: 콘솔에만 남기면 터미널이 멀쩡히 열려 보여 보관소 없이 도는 줄 모른다 — 새로 고친 뒤에야 탭이 사라진다
        //      (ticket demo-statestore-long-socket-path, 사용자 결정 2026-11-09)
        if (!unreachableShown) {
          unreachableShown = true;
          notify('error', `State store unreachable — terminals and cards will not be restored after reload: ${errText(e)}`);
        }
      } finally {
        loading = null;
      }
      const q = queued;
      queued = [];
      for (const ev of q) apply(ev);
      syncAll();
    })();
    return loading;
  }

  backend.onStoreEvent?.((ev) => {
    if (ev.type === 'resync') return void load();
    if (ev.type === 'state') return emitState(ev.card, ev.key, ev.value);
    if (loading !== null) {
      queued.push(ev);
      return;
    }
    apply(ev);
  });

  function apply(ev: StoreEvent): void {
    if (!store.live || ev.type === 'resync' || ev.type === 'state') return;
    if (ev.type === 'open') return setOpen(ev.open);
    if (ev.rev <= store.rev) return; // snapshot 에 이미 담겼다
    if (ev.rev !== store.rev + 1) return void load(); // 건너뛰었다 — 다시 받는다
    store.rev = ev.rev;
    if (ev.type === 'deck') {
      if ('removed' in ev.deck) {
        store.decks.delete(ev.deck.key);
      } else {
        store.decks.set(ev.deck.key, ev.deck);
        pendingKeys.delete(ev.deck.key);
      }
      syncKey(ev.deck.key);
    } else if (ev.type === 'card') {
      store.cards.set(ev.card.id, ev.card);
      registering.delete(ev.card.id);
      if (moving.get(ev.card.id) === ev.card.deck) moving.delete(ev.card.id);
      syncKey(ev.card.deck);
    } else if (ev.type === 'cardRemoved') {
      const card = store.cards.get(ev.card);
      store.cards.delete(ev.card);
      moving.delete(ev.card);
      replaced.delete(ev.card);
      sharedLocal.delete(ev.card);
      for (const p of places()) for (const c of [...p.tab.cards.tabs]) if (sidOf(c) === ev.card) dropCard(p, c);
      if (ev.reason !== 'unpreserve') {
        emitRemoved({ card: ev.card, deck: ev.deck, cardKind: ev.cardKind, ...(ev.pluginId !== undefined ? { pluginId: ev.pluginId } : card?.desc.pluginId !== undefined ? { pluginId: String(card.desc.pluginId) } : {}), reason: ev.reason as CardRemoveReason, preserved: true });
      }
    }
  }

  /** open 집합 교체 — 빠지고 들어온 deck 의 보존 card 마다 card.hidden·shown (처음 받을 때는 내지 않는다) */
  function setOpen(open: string[], first = false): void {
    const prev = new Set(store.open);
    store.open = open;
    if (first || !isActive()) return;
    const next = new Set(open);
    for (const d of store.decks.values()) {
      if (prev.has(d.key) === next.has(d.key)) continue;
      for (const id of d.cards) {
        const c = store.cards.get(id);
        if (!c) continue;
        emitEvent({ kind: next.has(d.key) ? 'card.shown' : 'card.hidden', card: id, deck: d.key, cardKind: c.kind, ...pluginIdOf(c) });
      }
    }
  }

  // ---- 이 프런트가 연 deck (보관소 open) — 자리의 열쇠가 바뀔 때마다 통째로 보낸다. 닫힌 창의 것은 데몬이 비운다

  let sentOpen: string | null = null;
  let openTimer: ReturnType<typeof setTimeout> | null = null;
  function myKeys(): string[] {
    return [...new Set(places().map((p) => p.tab.key!))].sort();
  }
  function pushOpen(): void {
    if (!store.live || !backend.storeOpenDecks) return;
    const keys = myKeys();
    const sig = keys.join('\0');
    if (sig === sentOpen) return;
    sentOpen = sig;
    void backend.storeOpenDecks(keys).catch((e: unknown) => {
      sentOpen = null;
      console.warn(`storeOpenDecks 실패: ${errText(e)}`);
    });
  }
  watch(() => myKeys().join('\0'), () => {
    if (openTimer !== null) clearTimeout(openTimer);
    openTimer = setTimeout(() => {
      openTimer = null;
      pushOpen();
    }, 100);
  });

  // ---- 자리와 card

  /** 보관소 열쇠가 있는 덱 탭 전부 (이 세션) */
  function places(key?: string): Place[] {
    const out: Place[] = [];
    for (const g of editorsM.editors.groups) {
      for (const t of g.tabs) if (t.kind === 'deck' && t.key !== undefined && (key === undefined || t.key === key)) out.push({ groupId: g.id, tab: t });
    }
    return out;
  }

  /** card 의 보관소 id — 터미널은 tmux 세션 id(붙는 중이면 그 세션), 플러그인은 등록된 id. 비보존이면 undefined */
  function sidOf(c: Card): string | undefined {
    if (c.kind === 'terminal') return termsM.storeOn() ? termsM.tmuxIdOf(c.term) : undefined;
    if (c.kind === 'plugin') return c.card;
    return undefined;
  }
  /** 보존 card 인가 — 보관소에 등록되었거나 등록될 것 (터미널은 tmux 일 때, 플러그인은 preserve) */
  function preserved(c: Card): boolean {
    if (c.kind === 'terminal') return termsM.storeOn() && termsM.tmuxIdOf(c.term) !== undefined;
    return c.kind === 'plugin' && c.preserve === true;
  }
  function pluginIdOf(c: StoreCard): { pluginId?: string } {
    return typeof c.desc.pluginId === 'string' ? { pluginId: c.desc.pluginId } : {};
  }

  /** 자리에서 card 하나를 뺀다 — 부작용 없음 (터미널은 detach, 그 밖은 탭만). 마지막 card 면 덱 탭도 사라진다 */
  function dropCard(p: Place, c: Card): void {
    if (c.kind === 'terminal') termsM.disposeTerminal(c.term);
    else editorsM.closeCard(p.groupId, p.tab.id, c.id, true);
  }

  function syncAll(): void {
    if (!store.live) return;
    for (const p of places()) syncPlace(p);
    adoptAll();
  }
  function syncKey(key: string): void {
    for (const p of places(key)) syncPlace(p);
  }

  /** 자리 하나를 보관소에 맞춘다 — 없는 보존 card 빼기, 없는 것 붙이기, 순서, 덱 이름. 보관소에서 deck 이 사라졌으면 열쇠를 떼고
   *  비보존 card 만 남긴다 (남은 것이 없으면 덱 탭이 사라진다) */
  function syncPlace(p: Place): void {
    const key = p.tab.key!;
    const deck = store.decks.get(key);
    if (!deck && pendingKeys.has(key)) return;
    const want = deck?.cards ?? [];
    for (const c of [...p.tab.cards.tabs]) {
      const sid = sidOf(c);
      // 이 deck 에 없는 보존 card 를 뺀다 — 등록 중인 것(방금 만든 터미널·플러그인 card)은 남긴다
      if (sid !== undefined && !want.includes(sid) && !registering.has(sid) && moving.get(sid) !== key && (!store.cards.has(sid) || store.cards.get(sid)!.deck !== key)) dropCard(p, c);
    }
    if (!alive(p)) return;
    if (!deck) {
      delete p.tab.key;
      return;
    }
    // 다른 deck 으로 옮기는 중인 card 는 알림이 올 때까지 옛 deck 의 자리에 다시 붙이지 않는다
    for (const id of want) {
      if (p.tab.cards.tabs.some((c) => sidOf(c) === id) || (moving.get(id) ?? key) !== key || replaced.has(id)) continue;
      // 다른 자리가 교체로 등록한 card 는 그 대상 자리에 (replaceCard — desc.replaces)
      const rep = store.cards.get(id)?.desc.replaces;
      const old = typeof rep === 'string' ? p.tab.cards.tabs.find((c) => sidOf(c) === rep) : undefined;
      const tab = old !== undefined ? pluginTabFromStore(id) : null;
      if (old !== undefined && tab !== null && editorsM.swapCard(p.groupId, p.tab.id, old.id, tab) !== null) {
        replaced.add(rep as string);
        if (old.kind === 'terminal') termsM.disposeTerminal(old.term);
      } else addFromStore(p, id);
    }
    reorder(p.tab, want);
    // 이름·multi·연동 (와이어 v36) — 보존 card 의 표시 이름은 보관소 것. multi·unlinked 는 켜기만 (일방향)
    p.tab.deckName = deck.name;
    if (deck.multi) p.tab.multi = true;
    if (deck.unlinked) p.tab.unlinked = true;
    for (const c of p.tab.cards.tabs) {
      const sc = store.cards.get(sidOf(c) ?? '');
      if (sc && sc.deck === key && (c.label ?? null) !== (sc.name ?? null)) c.label = sc.name ?? null;
      if (sc && sc.deck === key && sc.closeRequested === true && c.closeRequested !== true) c.closeRequested = true;
    }
    editorsM.refreshDeckTitle(p.tab);
    if (p.tab.cards.tabs.length === 0) editorsM.closeTab(p.groupId, p.tab.id, true);
  }
  /** 이 세션이 보관소에 등록 중인 card id — 응답·알림 전에 맞추기가 돌아도 빼지 않게 */
  const registering = new Set<string>();
  /** 이 세션이 다른 deck 으로 옮기는 중인 card id → 목적 deck 열쇠 ('' = 열쇠를 받는 중). 그 deck 으로 옮겨졌다는 card 알림이 올 때
   *  내린다 — 그 사이의 맞추기가 목적 자리에서 빼거나 옛 deck 의 자리에 다시 붙이지 않게 (다른 사유의 card 알림에는 내리지 않는다) */
  const moving = new Map<string, string>();
  /** 교체로 자리에서 빠진 보존 card id — 'replaced' 제거 알림이 올 때까지 맞추기가 다시 붙이지 않게 (ticket plugin-card-replace) */
  const replaced = new Set<string>();

  function alive(p: Place): boolean {
    return editorsM.editors.groups.some((g) => g.tabs.includes(p.tab));
  }

  /** 보관소의 card 를 자리에 붙인다 — 보는 카드·그룹은 바꾸지 않는다 (quiet) */
  function addFromStore(p: Place, id: string): void {
    const c = store.cards.get(id);
    if (!c) return;
    if (c.kind === 'terminal') {
      if (termsM.storeOn()) termsM.attachCard(id, { groupId: p.groupId, host: p.tab.id, quiet: true });
      return;
    }
    const tab = pluginTabFromStore(id);
    if (tab !== null) editorsM.addCard(p.tab.id, tab, { groupId: p.groupId, quiet: true });
    // 그 밖의 종류(file·url — 보존 켜기 후속)는 아직 만들 줄 모른다
  }
  /** 보관소의 플러그인 card 로 탭을 만든다 — 플러그인 card 가 아니면 null */
  function pluginTabFromStore(id: string): PluginTab | null {
    const c = store.cards.get(id);
    if (c?.kind !== 'plugin' || typeof c.desc.pluginId !== 'string' || typeof c.desc.viewId !== 'string') return null;
    const key = typeof c.desc.key === 'string' ? c.desc.key : undefined;
    return {
      kind: 'plugin', id: `plugin:${c.desc.pluginId}/${c.desc.viewId}${key !== undefined ? `:${key}` : ''}`, path: '',
      name: typeof c.desc.title === 'string' ? c.desc.title : c.desc.viewId, dirty: false, preview: false,
      pluginId: c.desc.pluginId, viewId: c.desc.viewId, preserve: true, card: id,
      ...(c.desc.state !== undefined ? { state: c.desc.state } : {}), ...(typeof c.desc.icon === 'string' ? { icon: c.desc.icon } : {}),
    };
  }

  /** 보존 card 를 보관소 순서로 — 비보존 card 는 바로 앞 보존 card 에 붙어 따라간다 (앞에 보존 card 가 없으면 맨 앞) */
  function reorder(tab: DeckTab, want: string[]): void {
    const lead: Card[] = [];
    const after = new Map<string, Card[]>();
    const pres = new Map<string, Card>();
    let anchor: string | null = null;
    for (const c of tab.cards.tabs) {
      const sid = sidOf(c);
      if (sid !== undefined && want.includes(sid) && !pres.has(sid)) {
        pres.set(sid, c);
        anchor = sid;
      } else if (anchor === null) {
        lead.push(c);
      } else {
        after.set(anchor, [...(after.get(anchor) ?? []), c]);
      }
    }
    const next = [...lead];
    for (const id of want) {
      const c = pres.get(id);
      if (c) next.push(c, ...(after.get(id) ?? []));
    }
    if (next.length === tab.cards.tabs.length && next.every((c, i) => c === tab.cards.tabs[i])) return;
    tab.cards.tabs = next;
    editorsM.refreshDeckTitle(tab);
  }

  // ---- 이 프런트가 만든 보존 card 의 등록

  /** 덱 탭의 열쇠 — 없으면 보관소에서 받는다 (같은 탭의 동시 요청은 하나로) */
  const keyWaits = new Map<DeckTab, Promise<string>>();
  function keyOf(tab: DeckTab): Promise<string> {
    if (tab.key !== undefined) return Promise.resolve(tab.key);
    let w = keyWaits.get(tab);
    if (w === undefined) {
      // 덱 이름·연동은 열쇠와 함께 보관소로 — single 탭에 붙였던 이름이 감싸진 뒤 첫 맞추기에서 지워지지 않게
      w = backend.storeDeckNew!(tab.deckName ?? undefined).then(async (key) => {
        pendingKeys.add(key);
        tab.key = key;
        if (tab.unlinked && backend.storeDeckUpdate) await backend.storeDeckUpdate(key, { unlinked: true }).catch(() => {});
        return key;
      }).finally(() => keyWaits.delete(tab));
      keyWaits.set(tab, w);
    }
    return w;
  }

  /** card 를 보관소에 등록한다 — 자리에서의 보존 card 순서대로 index. deck 이름은 붙이지 않는다 (null = 첫 card 이름, `deck N` 자동 이름은
   *  폐기 — 사용자 결정 2026-10-02). multi 는 아래 watch 가 보관소에 올린다 */
  function register(p: Place, c: Card, id: string, kind: string, desc: Record<string, unknown>, seat: CardSeat = {}): Promise<void> {
    const done = registerNow(p, c, id, kind, desc, seat).finally(() => registrations.delete(id));
    registrations.set(id, done);
    return done;
  }
  /** 등록이 끝나기를 기다린다 — 등록 중이 아니면 바로. 새 card 를 만든 직후 그 card 를 고치는 쪽(sl card new)이 쓴다: 보관소 요청은
   *  데몬이 따로따로 처리해 등록보다 먼저 닿을 수 있다 */
  async function whenRegistered(id: string): Promise<void> {
    await registrations.get(id);
  }
  const registrations = new Map<string, Promise<void>>();
  async function registerNow(p: Place, c: Card, id: string, kind: string, desc: Record<string, unknown>, seat: CardSeat): Promise<void> {
    const key = await keyOf(p.tab);
    const pres = p.tab.cards.tabs.filter((x) => x === c || (preserved(x) && store.cards.get(sidOf(x) ?? '')?.deck === key));
    // 등록 중 표시는 그 card 의 알림이 올 때 내린다 — 응답이 알림보다 먼저 와도 그 사이의 맞추기가 빼지 않게
    registering.add(id);
    try {
      await backend.storeCardAdd!(key, { id, kind, desc, ...seat }, Math.max(0, pres.indexOf(c)));
    } catch (e) {
      registering.delete(id);
      throw e;
    }
  }

  // multi 는 이 자리에서 card 를 더하며 생긴다 (비보존 card 를 더해도) — 보관소 deck 에 올려 다른 자리·창·Sessions 뷰가 같은 상태를 본다
  const multiPushing = new Set<string>();
  watch(() => places().filter((p) => p.tab.multi && store.decks.has(p.tab.key!) && !store.decks.get(p.tab.key!)!.multi).map((p) => p.tab.key!).join('\0'), (sig: string) => {
    if (!backend.storeDeckUpdate || sig === '') return;
    for (const key of new Set(sig.split('\0'))) {
      if (multiPushing.has(key)) continue;
      multiPushing.add(key);
      void backend.storeDeckUpdate(key, { multi: true })
        .catch((e: unknown) => console.warn(`storeDeckUpdate 실패: ${errText(e)}`))
        .finally(() => multiPushing.delete(key));
    }
  });

  /** tmux 세션이 확정된 터미널 — 이 창이 만든 것이면 그 자리의 deck 에 등록, 아니면(복원·창 이동·attach) 열쇠 없는 덱 탭이 그 card 의
   *  deck 열쇠를 입양한다 */
  termsM.onTmuxReady((inst: TerminalInstance) => {
    const fresh = inst.fresh === true;
    delete inst.fresh;
    if (!store.live || !termsM.storeOn() || !inst.tmux) return;
    const p = placeOfTerm(inst.id);
    if (!p) return;
    if (fresh) {
      void register(p, p.tab.cards.tabs.find((c) => c.kind === 'terminal' && c.term === inst.id)!, inst.tmux.id, 'terminal', {}, inst.seat)
        .catch((e: unknown) => notify('error', `Register terminal card: ${errText(e)}`));
    } else {
      adopt(p);
    }
  });
  function placeOfTerm(instId: number): Place | null {
    for (const g of editorsM.editors.groups) {
      for (const t of g.tabs) if (t.kind === 'deck' && t.cards.tabs.some((c) => c.kind === 'terminal' && c.term === instId)) return { groupId: g.id, tab: t };
    }
    return null;
  }
  /** 열쇠 없는 덱 탭 — 보관소에 있는 보존 card 의 deck 을 열쇠로 삼고 맞춘다 */
  function adopt(p: Place | { groupId: number; tab: DeckTab }): void {
    if (p.tab.key !== undefined) return;
    for (const c of p.tab.cards.tabs) {
      const sc = store.cards.get(sidOf(c) ?? '');
      if (!sc) continue;
      p.tab.key = sc.deck;
      syncPlace(p);
      return;
    }
  }
  function adoptAll(): void {
    for (const g of editorsM.editors.groups) for (const t of g.tabs) if (t.kind === 'deck' && t.key === undefined) adopt({ groupId: g.id, tab: t });
  }

  /** 플러그인 보존 card 등록 (views.open preserve — card.added 로 들어온 아직 id 없는 card) — id 를 여기서 만들어 먼저 탭에 적는다: 보관소
   *  알림이 응답보다 먼저 와도 맞추기가 같은 card 로 알아본다. 뷰 key 는 탭 id(pluginTabId 꼴)의 꼬리 */
  function preservePluginCard(p: Place, card: PluginTab): void {
    if (!store.live || !backend.storeCardAdd) return;
    const id = freshCardId();
    card.card = id;
    const seat = seats.get(toRaw(card));
    seats.delete(toRaw(card));
    void register(p, card, id, 'plugin', pluginDesc(card), seat).catch((e: unknown) => notify('error', `Register card: ${errText(e)}`));
  }
  /** 곧 덱에 앉을 플러그인 보존 card 의 자리 (views.open 의 child·group, 와이어 v62) — 등록 요청에 함께 싣는다 */
  const seats = new WeakMap<object, CardSeat>();
  function seatNext(card: PluginTab, seat: CardSeat): void {
    seats.set(toRaw(card), seat);
  }
  function pluginDesc(card: PluginTab): Record<string, unknown> {
    const base = `plugin:${card.pluginId}/${card.viewId}`;
    const key = card.id.length > base.length ? card.id.slice(base.length + 1) : undefined;
    return {
      pluginId: card.pluginId, viewId: card.viewId, title: card.name,
      ...(key !== undefined ? { key } : {}), ...(card.state !== undefined ? { state: card.state } : {}), ...(card.icon !== undefined ? { icon: card.icon } : {}),
    };
  }
  /** 보존 플러그인 card 의 state·제목·아이콘을 보관소 desc 에 (ctx.setState·setTitle·setIcon) — Sessions 뷰로 다시 열거나 다른 자리에서 붙여도 마지막
   *  값으로 선다. desc 는 통째로 교체되어 합쳐 보낸다. ponytail: 등록 응답 전의 바꿈은 등록 desc 에 실린 값까지만 남는다 */
  function updatePluginDesc(card: PluginTab, patch: { state?: unknown; title?: string; icon?: string }): void {
    const sid = sidOf(card);
    const sc = sid !== undefined ? store.cards.get(sid) : undefined;
    if (!store.live || sid === undefined || !sc || !backend.storeCardUpdate) return;
    if (Object.entries(patch).every(([k, v]) => JSON.stringify(sc.desc[k]) === JSON.stringify(v))) return; // 같은 값이면 RPC 를 내지 않는다
    void backend.storeCardUpdate(sid, { desc: { ...sc.desc, ...patch } }).catch((e: unknown) => console.warn(`storeCardUpdate 실패: ${errText(e)}`));
  }

  // ---- 사용자 동작

  function emitRemoved(ev: CardRemoved): void {
    for (const fn of removedHooks) {
      try {
        fn(ev, backend);
      } catch (e) {
        console.warn(`onCardRemoved 훅 실패: ${errText(e)}`);
      }
    }
    if (!isActive()) return;
    const { preserved: _p, ...payload } = ev;
    emitEvent({ kind: 'card.removed', ...payload });
  }
  /** 비보존 card 의 제거 알림 — card id 는 탭 id (서비스 owner), deck 은 보관소 열쇠 또는 덱 탭 id */
  function emitLocal(c: Card, deck: string, reason: CardRemoveReason): void {
    sharedLocal.delete(c.id);
    emitRemoved({ card: c.id, deck, cardKind: c.kind, ...(c.kind === 'plugin' ? { pluginId: c.pluginId } : {}), reason, preserved: false });
  }
  function gone(groupId: number, tabId: string): boolean {
    return !editorsM.editors.groups.find((g) => g.id === groupId)?.tabs.some((t) => t.id === tabId);
  }
  function stillIn(groupId: number, hostTabId: string, cardId: string): boolean {
    const host = editorsM.hostOf(hostTabId, groupId)?.tab;
    return host !== undefined && cardsOf(host).some((c) => c.id === cardId);
  }

  /** card x (카드 목록) — 보존 card 는 확인창 뒤 보관소에서 제거 (데몬이 tmux 세션·owned 서비스를 끝내고 모든 자리에서 빠진다), 비보존은
   *  확인 없이 이 자리에서 뺀다. 보관소가 없는 백엔드의 터미널은 종전 종료 경로. single card 의 card 바(토글로 연 것)의 x 는 그 탭 닫기.
   *  confirmed 면 확인창을 건너뛴다 — 플러그인 card 닫기 요청의 삭제 버튼이 이미 확인이다 (pluginViews.requestPluginCardClose) */
  async function removeCard(groupId: number, hostTabId: string, cardId: string, confirmed = false): Promise<void> {
    const host = editorsM.hostOf(hostTabId, groupId)?.tab;
    const c = host ? cardsOf(host).find((x) => x.id === cardId) : undefined;
    if (!host || !c) return;
    if (host.kind !== 'deck') {
      if (c.kind === 'terminal') return termsM.requestKill(c.term);
      editorsM.closeTab(groupId, host.id);
      if (gone(groupId, host.id)) emitLocal(c, host.id, 'close');
      return;
    }
    const sid = sidOf(c);
    if (store.live && sid !== undefined && preserved(c) && store.cards.has(sid)) {
      if (!confirmed && !(await confirmKill(c.kind === 'terminal' ? undefined : `'${c.name}' 카드를 정말 제거하시겠습니까?`))) return;
      try {
        await backend.storeCardRemove!(sid, 'close');
      } catch (e) {
        notify('error', `Remove card: ${errText(e)}`);
      }
      return;
    }
    if (c.kind === 'terminal') return termsM.requestKill(c.term);
    const deck = host.key ?? host.id;
    editorsM.closeCard(groupId, hostTabId, cardId);
    if (!stillIn(groupId, hostTabId, cardId)) emitLocal(c, deck, 'close');
  }

  /** deck x (hide) — 이 자리를 닫는다: 보존 card 는 보관소에 남고(터미널은 detach), 비보존 card 는 제거(cleanup). Ctrl+x (remove) — deck
   *  과 card 전부 제거: 보존 card 가 있으면 확인창 뒤 보관소 deck 통째 제거, 비보존은 deck-close */
  async function closeDeck(groupId: number, tabId: string, mode: 'hide' | 'remove'): Promise<void> {
    const tab = editorsM.hostOf(tabId, groupId)?.tab;
    if (!tab) return;
    if (tab.kind !== 'deck') {
      // single card 의 탭 — 그 card 하나짜리 덱이라 닫기가 곧 card 제거다 (비보존: x = cleanup, Ctrl+x = deck-close). 고정 탭·옛 터미널 탭은 알리지 않는다
      editorsM.closeTab(groupId, tabId);
      if (tab.kind !== 'settings' && tab.kind !== 'downloads' && tab.kind !== 'terminal' && gone(groupId, tabId)) emitLocal(tab, tab.id, mode === 'remove' ? 'deck-close' : 'cleanup');
      return;
    }
    const local = tab.cards.tabs.filter((c) => !preserved(c));
    const deck = tab.key ?? tab.id;
    if (mode === 'remove') {
      const key = tab.key;
      if (store.live && key !== undefined && (store.decks.get(key)?.cards.length ?? 0) > 0) {
        if (!(await confirmKill('덱과 그 카드를 모두 제거하시겠습니까?'))) return;
        try {
          await backend.storeDeckRemove!(key);
        } catch (e) {
          notify('error', `Remove deck: ${errText(e)}`);
          return;
        }
      } else if (!store.live) {
        // 보관소가 없는 백엔드 — 종전 덱 통째 종료 (tmux 덱 id)
        const term = tab.cards.tabs.find((c) => c.kind === 'terminal');
        const info = term?.kind === 'terminal' ? termsM.state.list.find((t) => t.id === termsM.tmuxIdOf(term.term)) : undefined;
        if (info) {
          if (!(await confirmKill('덱과 그 카드를 모두 제거하시겠습니까?'))) return;
          await termsM.killDeck(info.deck);
        }
      }
    }
    if (!gone(groupId, tabId)) editorsM.closeTab(groupId, tabId);
    if (!gone(groupId, tabId)) return; // 저장 확인에서 취소
    for (const c of local) emitLocal(c, deck, mode === 'remove' ? 'deck-close' : 'cleanup');
  }

  // ---- card 이벤트 (ticket deck-card-membership-events, 사용자 결정 2026-10-10) — card 를 넣고 옮기는 쪽(views.open·card 바 끌기)은
  //      보관소를 따로 고치지 않는다. 보존 플러그인 card 가 새로 들어오면 등록하고, card 가 옮겨지면 옮겨 간 자리의 보존 card 소속·순서를
  //      보관소에 올린다. 터미널 등록은 tmux 세션이 확정돼야 id 가 있어 onTmuxReady 가 맡는다. 서비스 owner·ctx.card·shared 는 card id 라
  //      덱을 옮겨도 바꿀 것이 없다
  editorsM.onCardEvent((ev) => {
    if (ev.kind === 'card.moved') return void pushPlace(ev.to.deck, ev.cards, ev.from.deck !== ev.to.deck);
    if (ev.card.kind === 'plugin' && ev.card.preserve === true && ev.card.card === undefined) preservePluginCard({ groupId: ev.groupId, tab: ev.deck }, ev.card);
  });

  /** card 가 이 자리로 옮겨졌다 (같은 덱 안 순서 또는 다른 덱에서 — cross) — 보관소 deck 을 이 자리의 보존 card 순서로 고친다. 다른
   *  deck 에서 온 보존 card 는 이 deck 으로 옮긴다 (열쇠가 없는 자리면 열쇠를 받는다. 데몬이 tmux 세션 환경의 덱 id 를 따라 적는다).
   *  같은 덱 안 순서는 열쇠가 있는 자리만 (종전 pushOrder 그대로 — 입양 전 자리를 새 deck 으로 만들지 않게) */
  async function pushPlace(tab: DeckTab, moved: Card[], cross: boolean): Promise<void> {
    if (!store.live || !backend.storeCardMove || (!cross && tab.key === undefined)) return;
    if (tab.key === undefined) {
      // 입양 전의 자리 — 옮겨 오지 않은 보존 card 가 있으면 그 deck 이 이 자리의 열쇠다
      const other = tab.cards.tabs.find((c) => !moved.includes(c) && store.cards.has(sidOf(c) ?? ''));
      if (other) tab.key = store.cards.get(sidOf(other)!)!.deck;
    }
    const joining = cross ? moved.map(sidOf).filter((id): id is string => id !== undefined && store.cards.has(id) && store.cards.get(id)!.deck !== tab.key) : [];
    if (tab.key === undefined && joining.length === 0) return;
    const initial = tab.key ?? '';
    for (const id of joining) moving.set(id, initial);
    let key = initial;
    const sent = new Set<string>();
    try {
      key = await keyOf(tab);
      // 그 사이 다시 옮겨졌으면(목적이 바뀌었으면) 건드리지 않는다
      for (const id of joining) if (moving.get(id) === initial) moving.set(id, key);
      const want = [...(store.decks.get(key)?.cards ?? [])];
      // 같은 card 의 자리가 둘이면(같은 열쇠의 다른 자리에서 온 인스턴스) 한 번만 센다
      const local = [...new Set(tab.cards.tabs.map(sidOf).filter((id): id is string => id !== undefined && (want.includes(id) || joining.includes(id))))];
      for (let i = 0; i < local.length; i++) {
        if (want[i] === local[i]) continue;
        await backend.storeCardMove(local[i]!, key, i);
        sent.add(local[i]!);
        const j = want.indexOf(local[i]!);
        if (j >= 0) want.splice(j, 1);
        want.splice(i, 0, local[i]!);
      }
    } catch (e) {
      notify('error', `Move card: ${errText(e)}`);
      void load(); // 자리를 보관소대로 되돌린다 (옮긴 card 는 옛 deck 의 자리로 — 그 자리가 닫혔으면 Sessions 뷰에 남는다)
    } finally {
      // 이동 알림이 오지 않을 card(보내지 못함·실패)는 표시를 내린다
      for (const id of joining) if (!sent.has(id) && (moving.get(id) === key || moving.get(id) === initial)) moving.delete(id);
    }
  }

  // ---- 교체 (ticket plugin-card-replace, 사용자 확정 2026-11-02) — views.open replace·숨긴 교체 card 의 확정

  /** 덱의 oldId 자리에 플러그인 card 를 넣고 옛 card 를 끝낸다 — 같은 자리·순서, 보이던 card 면 새 card 가 보인다(editors.swapCard). 새 card 가
   *  보존이면 desc.replaces 를 실어 등록한 뒤 옛 보존 card 를 'replaced' 로 제거한다: 다른 자리는 등록 알림을 받아 옛 card 자리에서 바꾸고
   *  (syncPlace), 데몬이 옛 card 의 tmux 세션·owned 서비스를 끝낸다. 옛 card 가 비보존이면 이 프런트가 끝낸다 — 터미널은 tmux 세션 종료,
   *  그 밖은 card.removed 'replaced'(services 훅이 release). 덱이 아니거나 oldId 가 없으면 throw */
  async function replaceCard(groupId: number, hostTabId: string, oldId: string, card: PluginTab): Promise<void> {
    const host = editorsM.hostOf(hostTabId, groupId)?.tab;
    const old = host?.kind === 'deck' ? host.cards.tabs.find((c) => c.id === oldId) : undefined;
    if (host?.kind !== 'deck' || old === undefined) throw new Error(`없는 카드: ${oldId}`);
    const oldSid = sidOf(old);
    const storeOld = store.live && oldSid !== undefined && preserved(old) && store.cards.has(oldSid) ? oldSid : undefined;
    const tmux = old.kind === 'terminal' ? termsM.tmuxIdOf(old.term) : undefined;
    if (storeOld !== undefined) replaced.add(storeOld);
    const placed = editorsM.swapCard(groupId, host.id, oldId, card) as PluginTab;
    if (old.kind === 'terminal') termsM.disposeTerminal(old.term);
    if (placed.preserve === true && store.live && backend.storeCardAdd) {
      placed.card ??= freshCardId();
      await register({ groupId, tab: host }, placed, placed.card, 'plugin', { ...pluginDesc(placed), ...(storeOld !== undefined ? { replaces: storeOld } : {}) })
        .catch((e: unknown) => notify('error', `Register card: ${errText(e)}`));
    }
    if (storeOld !== undefined) {
      await backend.storeCardRemove!(storeOld, 'replaced').catch((e: unknown) => notify('error', `Remove card: ${errText(e)}`));
    } else if (old.kind === 'terminal') {
      if (tmux !== undefined) await backend.killTerminal?.(tmux).catch((e: unknown) => notify('error', `Kill terminal: ${errText(e)}`));
    } else {
      emitLocal(old, host.key ?? host.id, 'replaced');
    }
  }

  /** 숨긴 교체 card 가 확정 없이 끝났다 — card.removed 'cancelled' (owned 서비스는 services 훅이 release). deck 은 대상 card 의 자리 */
  function endStaged(card: PluginTab, deck: string, replacing: string): void {
    sharedLocal.delete(card.card ?? card.id);
    emitRemoved({ card: card.card ?? card.id, deck, cardKind: 'plugin', pluginId: card.pluginId, reason: 'cancelled', replacing, preserved: false });
  }

  /** 보관소 deck 을 이 창에 연다 (Sessions 뷰) — 이미 열린 자리가 있으면 그 자리로(newPlace 면 오른쪽 새 그룹에 자리 하나 더). focus 는
   *  보일 card 의 보관소 id */
  function openDeck(key: string, opts: { focus?: string; newPlace?: boolean } = {}): void {
    const deck = store.decks.get(key);
    if (!deck) return;
    let p = opts.newPlace ? undefined : places(key)[0];
    if (!p) {
      const groupId = opts.newPlace ? editorsM.addGroupBeside(editorsM.activeGroup().id, 'right') ?? undefined : undefined;
      const tabId = editorsM.openDeckTab(key, deck.name, groupId !== undefined ? { groupId } : undefined);
      const found = editorsM.hostOf(tabId);
      if (found?.tab.kind !== 'deck') return;
      p = { groupId: found.group.id, tab: found.tab };
      syncPlace(p);
      if (!alive(p)) return;
    }
    const target = p.tab.cards.tabs.find((c) => sidOf(c) === (opts.focus ?? deck.cards[0])) ?? p.tab.cards.tabs[0];
    if (target) editorsM.setActiveCard(p.groupId, p.tab.id, target.id);
  }

  // ---- 보존 card state 공유 (PluginViewCtx.shared)

  const stateSubs = new Map<string, Set<(key: string, value: unknown) => void>>();
  /** 비보존 card 의 shared — 이 세션 메모리 (같은 창의 같은 card 끼리, card 제거·창 닫기에 사라진다) */
  const sharedLocal = new Map<string, Map<string, unknown>>();
  function emitState(card: string, key: string, value: unknown): void {
    for (const cb of stateSubs.get(card) ?? []) cb(key, value);
  }
  /** card 의 shared — id 는 보존이면 보관소 id, 아니면 탭 id */
  function sharedFor(c: Card): SharedState {
    const id = (): string => sidOf(c) ?? c.id;
    const remote = (): boolean => store.live && preserved(c) && store.cards.has(id());
    const local = (): Map<string, unknown> => {
      let m = sharedLocal.get(id());
      if (!m) sharedLocal.set(id(), (m = new Map()));
      return m;
    };
    return {
      get: async (key) => (remote() ? backend.storeStateGet!(id(), key) : local().get(key) ?? null),
      all: async () => (remote() ? backend.storeStateAll!(id()) : Object.fromEntries(local())),
      set: async (key, value) => {
        if (remote()) return backend.storeStateSet!(id(), key, value);
        if (value === null) local().delete(key);
        else local().set(key, value);
        emitState(id(), key, value);
      },
      on: (cb) => {
        const cid = id();
        let set = stateSubs.get(cid);
        if (!set) stateSubs.set(cid, (set = new Set()));
        set.add(cb);
        return () => set!.delete(cb);
      },
    };
  }

  // ---- 이름 (ticket deck-unify-all-tabs, 사용자 결정 2026-10-02) — 덱·card 이름은 표시 이름뿐이고 null 이면 기본 이름을 따른다. single 이고
  //      연동 중이면 덱 이름을 바꿀 때 첫 card 이름도 따라간다. single 에서 card 이름을 따로 고치면 연동이 깨진다. 보관소 열쇠가 있는 덱은
  //      보관소가 원본이라 요청만 보내고 알림의 맞추기(syncPlace)가 자리에 반영한다 — 응답을 기다리는 동안도 보이게 자리에 먼저 적는다

  /** 보관소 deck 이 multi 인가 — 보관소 상태, 이 창의 자리가 먼저 multi 가 됐으면 그것도 (올리는 중) */
  function deckMulti(key: string): boolean {
    return store.decks.get(key)?.multi === true || places(key).some((p) => p.tab.multi === true);
  }

  /** 보관소 deck 이름 (Sessions 뷰 deck 행·덱 탭 더블클릭) */
  async function renameStoreDeck(key: string, name: string | null): Promise<void> {
    const d = store.decks.get(key);
    if (!d) return;
    const v = name?.trim() || null;
    for (const p of places(key)) editorsM.renameDeck(p.groupId, p.tab.id, v);
    try {
      await backend.storeDeckRename!(key, v);
      const first = d.cards[0];
      if (!deckMulti(key) && !d.unlinked && first !== undefined) await backend.storeCardUpdate!(first, { name: v });
    } catch (e) {
      notify('error', `Rename deck: ${errText(e)}`);
    }
  }

  /** 보관소 card 이름 (Sessions 뷰 평탄 보기 card 행) — single deck 이면 연동이 깨진다 */
  async function renameStoreCard(id: string, name: string | null): Promise<void> {
    const sc = store.cards.get(id);
    if (!sc) return;
    const v = name?.trim() || null;
    for (const p of places(sc.deck)) {
      const c = p.tab.cards.tabs.find((x) => sidOf(x) === id);
      if (c) editorsM.renameCard(p.groupId, p.tab.id, c.id, v);
    }
    try {
      await backend.storeCardUpdate!(id, { name: v });
      if (!deckMulti(sc.deck) && backend.storeDeckUpdate) await backend.storeDeckUpdate(sc.deck, { unlinked: true });
    } catch (e) {
      notify('error', `Rename card: ${errText(e)}`);
    }
  }

  /** 덱 이름 (탭 더블클릭) — 보관소 열쇠가 있으면 보관소로, 없으면 이 자리만. 보관소가 없는 백엔드의 터미널 덱은 tmux 세션 환경(종전 덱 이름)에도 */
  async function renameDeck(groupId: number, tabId: string, name: string | null): Promise<void> {
    const t = editorsM.hostOf(tabId, groupId)?.tab;
    if (!t) return;
    if (t.kind === 'deck' && t.key !== undefined && store.live && store.decks.has(t.key)) return renameStoreDeck(t.key, name);
    editorsM.renameDeck(groupId, t.id, name);
    const term = t.kind === 'deck' && !store.live ? t.cards.tabs.find((c) => c.kind === 'terminal') : undefined;
    const tmux = term?.kind === 'terminal' ? termsM.tmuxIdOf(term.term) : undefined;
    if (tmux !== undefined && backend.renameDeck) {
      const info = termsM.state.list.find((x) => x.id === tmux);
      await termsM.renameDeck(info?.deck ?? tmux, name?.trim() || null).catch((e: unknown) => notify('error', `Rename deck: ${errText(e)}`));
    }
  }

  /** card 이름 (card 바 더블클릭·Rename) — 보존 card 는 보관소로 (single 이면 연동 깨짐도), 비보존은 이 자리만 */
  async function renameCard(groupId: number, hostTabId: string, cardId: string, name: string | null): Promise<void> {
    const host = editorsM.hostOf(hostTabId, groupId)?.tab;
    const c = host ? cardsOf(host).find((x) => x.id === cardId) : undefined;
    if (!host || !c) return;
    const sid = sidOf(c);
    if (store.live && sid !== undefined && store.cards.has(sid)) return renameStoreCard(sid, name);
    editorsM.renameCard(groupId, host.id, cardId, name);
  }

  /** 닫기 요청 표시 (ticket card-close-request-style, 와이어 v53) — 보존 card 는 보관소로(모든 창·새로고침에 남는다), 비보존은 이 자리만.
   *  켜기만 한다 — 거부해도 남는다 (사용자 결정 2026-09-13·10-15) */
  async function markCloseRequested(groupId: number, hostTabId: string, cardId: string): Promise<void> {
    const host = editorsM.hostOf(hostTabId, groupId)?.tab;
    const c = host ? cardsOf(host).find((x) => x.id === cardId) : undefined;
    if (!c) return;
    c.closeRequested = true;
    const sid = sidOf(c);
    if (store.live && sid !== undefined && store.cards.has(sid)) {
      await backend.storeCardUpdate!(sid, { closeRequested: true }).catch((e: unknown) => console.warn(`닫기 요청 표시 실패: ${errText(e)}`));
    }
  }

  // ---- 고정 (ticket card-group-demo-review, 사용자 결정 2026-11-23, 와이어 v59) — 보관소 card 의 pinned. 고정된 card 는 자기 그룹의 맨 위에
  //      모인다 (model/cardGroup 의 cardTree — 덱의 card 순서는 그대로 두고 그리는 곳이 가른다). 보관소에 없는 card(파일·폴더·비보존)는 고정할 수 없다

  /** 고정된 card 인가 */
  function pinned(c: Card): boolean {
    const sid = sidOf(c);
    return sid !== undefined && store.cards.get(sid)?.pinned === true;
  }
  /** 보관소 card 를 고정·해제 — 없는 card 는 보관소가 거절한다 */
  async function setPinned(id: string, on: boolean): Promise<void> {
    if (!backend.storeCardUpdate) throw new Error('이 세션의 백엔드는 card 고정을 지원하지 않는다');
    await backend.storeCardUpdate(id, { pinned: on });
  }

  // ---- 주인 (ticket card-group-anonymous-nested, 사용자 결정 2026-11-30, 와이어 v62) — 보관소 card 의 owner. 아래 card 가 있는 card 는 자기를
  //      맨 위로 한 묶음으로 그려진다 (model/cardGroup 의 cardTree). 접힌 상태는 이 창의 것이라 보관소에 적지 않는다

  /** 보관소 card 를 주인 아래로 넣거나(그룹도 주인의 것이 된다) 떼어 낸다 (null) — 없는 card·순환은 보관소가 거절한다 */
  async function setOwner(id: string, owner: string | null): Promise<void> {
    if (!backend.storeCardUpdate) throw new Error('이 세션의 백엔드는 card 묶음을 지원하지 않는다');
    await backend.storeCardUpdate(id, { owner });
  }
  /** 접힌 것들 — `<덱 열쇠>\0g:<그룹 경로>` 또는 `<덱 열쇠>\0c:<주인 card id>` */
  const folded = reactive(new Set<string>());

  return {
    store, load, places, sidOf, preserved, removeCard, closeDeck, openDeck, updatePluginDesc, sharedFor, replaceCard, endStaged,
    deckMulti, renameDeck, renameCard, renameStoreDeck, renameStoreCard, markCloseRequested, pinned, setPinned,
    setOwner, folded, whenRegistered, seatNext,
  };
}

// ---- 활성 세션 전달 shim

/** 탭 닫기 — 덱 탭이면 deck x(hide)·Ctrl+x(remove) 규칙, 그 밖은 보통 닫기 (Ctrl+W·모바일) */
export const closeTabOrDeck = (groupId: number, tabId: string, mode: 'hide' | 'remove' = 'hide'): Promise<void> => ctx().decks.closeDeck(groupId, tabId, mode);
/** card x — 보존 card 는 확인창 뒤 보관소에서, 비보존은 이 자리에서 (모바일 card 줄) */
export const removeCardAt = (groupId: number, hostTabId: string, cardId: string): Promise<void> => ctx().decks.removeCard(groupId, hostTabId, cardId);
