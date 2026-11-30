import { reactive, watch } from '@vue/reactivity';
import type { GitAuthMode, TerminalInfo, TerminalMode, TerminalSession, ThinBackend } from '../backend/types';
import { ctx, viewOf } from './ctx';
import { confirm } from './dialog';
import { errText, notify } from './notifications';
import { EDITOR_ZOOM_MAX, EDITOR_ZOOM_MIN, EDITOR_ZOOM_STEP, editorView, loadWindowZoom, saveWindowZoom, setEditorZoom } from './editors';
import { deckMetaOf, type CardSet, type createEditors, type DeckMeta, type Doc } from './editors';
import { createAgentStatus } from './agent';
import { emitEvent } from './pluginBus';
import { tauri } from './tauri';

/** 새 card 가 보관소에 설 자리 — 주인이 있으면 그 아래(그룹은 주인의 것), 없으면 그 그룹 */
export type CardSeat = { group?: string | null; owner?: string };

export interface TerminalInstance {
  id: number;
  title: string;
  session: TerminalSession;
  /** 다른 창에서 넘어온 xterm 버퍼(직렬화) — TerminalView 가 xterm 을 열 때 먼저 그린다 */
  restoreBuffer?: string;
  /** 붙어 있는 tmux 세션 (와이어 v17 termTmux) — 없으면 plain 터미널 (탭 닫기가 곧 종료) */
  tmux?: { id: string; name: string };
  /** tmux 세션 확정 대기 (ticket superlite-card-control) — termTmux 가 오면 {id,name}, plain 대체·spawn 실패면 reject.
   *  `superlite card new` 가 새 카드의 세션 id 를 알아 등록·초기 명령을 넣는 데 쓴다 (onTmux 슬롯은 register 가 이미 차지) */
  ready: Promise<{ id: string; name: string }>;
  /** 이 창이 새로 만든 터미널이다 (attach·인수가 아니다) — tmux 세션이 확정되면 덱 모델(model/decks)이 보관소에 등록하고 지운다 */
  fresh?: boolean;
  /** 보관소에 등록할 때 함께 실을 자리 (와이어 v62) — 그룹 경로 또는 주인 card 의 id. 등록 뒤에 따로 고치면 그 요청이 등록을 앞질러
   *  "없는 card" 로 거절된다 (데몬이 요청마다 따로 처리한다) */
  seat?: CardSeat;
  /** 바닥 신호 (ticket agent-hooks-status, model/agent) — 보이지 않는 동안 출력이 왔다 / BEL 이 왔다. 보거나 입력하면 지운다 */
  activity?: boolean;
  bell?: boolean;
  /** 하단 패널의 임시 터미널 (ticket scratch-terminal-keys) — plain 셸(와이어 v35), 편집기 탭이 아니라 panel 에 산다.
   *  창 이동·저장·복원에 실리지 않는다 */
  scratch?: true;
  /** 명령 터미널(createPlainCard 의 run)이 끝났다 — 탭을 닫지 않고 마지막 화면을 둔다. code 는 그 명령의 종료 코드 (시작 실패는 null) */
  exited?: { code: number | null };
}

/** 창 이동 핸드오프의 터미널 한 개 — term 은 백엔드(데몬) 쪽 id, buffer 는 xterm 직렬화.
 *  tmux 도 싣는다 — termTmux 는 spawn 때 한 번만 오고 adopt 는 다시 보내지 않아, 받는 창의 인스턴스가
 *  tmux 를 잃으면 워크스페이스 저장이 그 탭을 기록 없이 걷어내 재실행 때 빈 자리만 남았다
 *  (ticket term-restore-missing-again) */
export interface TerminalSnapshot {
  term: number;
  title: string;
  buffer: string;
  /** 카드였으면 붙어 있던 탭 (ticket terminal-tab-panes) — host 는 탭 id(파일 경로 등, 창을 넘어도 같다), 그 탭이 터미널이면
   *  hostTerm(데몬 term id — 인스턴스 id 는 창마다 달라 쓸 수 없다). 받는 쪽 adoptTerminals 가 같은 탭의 카드로 되돌린다 */
  host?: string;
  hostTerm?: number;
  /** 이 터미널 탭에 붙어 있던 터미널 아닌 카드들 — 탭이 걷혀 함께 잃으므로 여기 싣는다 (터미널 카드는 각자 hostTerm 으로) */
  cards?: CardSet;
  /** 덱의 첫 터미널 카드에 — 덱 이름·multi·연동·card 바·이 card 의 자리 (ticket deck-unify-all-tabs) */
  deck?: DeckMeta;
  /** card 표시 이름 (보관소가 없을 때의 원본 — 있으면 보관소 card 이름이 이긴다) */
  label?: string | null;
  /** cards 의 문서 버퍼 (창 이동 — 덱의 미저장 편집을 잃지 않게). 받는 쪽에 같은 문서가 없을 때만 들인다 */
  docs?: [string, Doc][];
  /** tmux 도 싣는다 — termTmux 는 spawn 때 한 번만 오고 adopt 는 다시 보내지 않아, 받는 창의 인스턴스가
   *  tmux 를 잃으면 워크스페이스 저장이 그 탭을 기록 없이 걷어낸다 (ticket term-restore-missing-again) */
  tmux?: { id: string; name: string };
}

// xterm 버퍼 직렬화 seam — terminalHost 가 등록한다 (model 은 xterm 을 모른다).
// 세션 공용 슬롯 — 능력이지 세션 상태가 아니다 (editors 의 applyExternalEdit 과 같은 성격)
let serializeBuffer: ((id: number) => string | null) | null = null;
export function setTerminalSerializer(fn: (id: number) => string | null): void {
  serializeBuffer = fn;
}

// WHY: 페이지 전역 카운터 — 터미널 id 가 세션을 넘어 유일해야 terminalHost 의 xterm
//      바인딩 맵(id 키, 세션 전환에도 살아남는다)이 세션 간에 충돌하지 않는다
let nextId = 1;

/** 탭을 열 자리 — 그룹·index (창 간 드롭 위치), host 면 그 탭(id)의 카드. 없으면 활성 그룹 끝 */
export type TerminalTabAt = { groupId?: number; index?: number; host?: string; quiet?: boolean };

/** 카드 알림의 동작 버튼 하나 — 누르면 항목이 사라지고 run (ticket card-notification-center). primary 는 강조(파랑),
 *  danger 는 되돌릴 수 없는 동작(빨강 — 닫기 요청의 삭제, 사용자 지시 2026-09-23) */
export interface CardNoticeAction {
  label: string;
  primary?: boolean;
  danger?: boolean;
  run: () => void | Promise<void>;
}
/** 카드 알림 항목 — kind 는 종류 식별('close' 닫기 요청, 후속 show 동사가 추가), 동작이 없으면 x 로 지운다.
 *  동작이 있는 항목의 x 는 마지막 동작(거부 성격)과 같다 */
export interface CardNotice {
  id: number;
  kind: string;
  title: string;
  message: string;
  actions: CardNoticeAction[];
}

// 강제 종료 확인창의 "다시 묻지 않기" — 창·세션 무관 전역이라 localStorage
const KILL_NO_CONFIRM_KEY = 'superlite.terminalKillNoConfirm';

/** 세션별 터미널 모듈 — 목록·배압 상태와 backend 이벤트 구독이 세션에 묶인다.
 *  터미널은 편집기 탭에 산다 — 등록이 탭을 열고, 정리가 탭을 닫고, 탭 × 는 훅으로 여기 온다 */
export function createTerminals(backend: ThinBackend, editorsM: ReturnType<typeof createEditors>) {
  const terminals = reactive({
    // 주의: 깊은 reactive 라 list 의 인스턴스와 그 session 핸들도 프록시로 감싸인다. session 은
    //      메서드만 있는 순수 인터페이스라 프록시 경유 호출이 지금은 무해하다 — daemon.ts 처럼
    //      shallowReactive 로 바꾸는 것은 반응성 범위가 달라지므로 별건 (BACKLOG)
    list: [] as TerminalInstance[],
  });

  /** 내장 tmux 상태 (ticket term-list-reconnect) — 데몬의 방식(attach 응답), plain 대체 사유(사이드바
   *  아이콘의 경고 배지), 사이드바 목록. unknown = attach 응답 전 (아이콘 숨김) */
  const state = reactive({
    mode: 'unknown' as TerminalMode | 'unknown',
    error: null as string | null,
    list: [] as TerminalInfo[],
  });
  // 서버 목록은 tmux 서버가 원장 — 활동바 배지가 늘 보이므로 사이드바가 닫혀 있어도 3초마다 다시 읽는다
  // (다른 창·PC 에서 만들거나 죽인 세션). 열기·닫기·종료·이름 바꾸기는 즉시 갱신 (ticket terminal-count-badge)
  let poll: ReturnType<typeof setInterval> | null = null;
  backend.onTerminalMode?.((mode, error) => {
    state.mode = mode;
    state.error = error;
    if (mode === 'tmux' && poll === null) {
      void refreshTerminals();
      poll = setInterval(() => void refreshTerminals(), 3000);
    }
  });

  editorsM.setTerminalCloser((term) => disposeTerminal(term));

  /** 상태 보관소(와이어 v34, ticket deck-card-model)를 쓰는가 — 터미널 소속·순서·그룹·덱 이름의 원본이 보관소다. tmux 를 쓰지 않는
   *  데몬의 터미널은 보존되지 않아(데몬이 등록을 거절한다) 종전 경로 그대로 */
  const storeOn = (): boolean => backend.storeSnapshot !== undefined && state.mode === 'tmux';
  /** tmux 세션이 확정된 인스턴스 — 덱 모델(model/decks)이 덱 열쇠 입양·보관소 등록에 쓴다 (createDecks 가 건다) */
  let tmuxHook: ((inst: TerminalInstance) => void) | null = null;
  function onTmuxReady(fn: (inst: TerminalInstance) => void): void {
    tmuxHook = fn;
  }

  // 에이전트 상태·바닥 신호 (ticket agent-hooks-status) — tmux 세션 id 단위, 표시는 배지뿐
  const agent = createAgentStatus(backend, editorsM, terminals, () => closeRequested);
  /** 이 모듈이 활성 세션의 것인가 — 플러그인 버스에는 활성 세션의 사건만 낸다 */
  function isActiveSession(): boolean {
    try {
      return ctx().terminals.agent === agent;
    } catch {
      return false;
    }
  }

  // 터미널 탭 포커스 이력 (최근이 앞, 인스턴스 id) — 활성 탭이 터미널이 될 때마다 앞으로 옮긴다.
  // "최근" 은 연 시각이 아니라 마지막으로 활성이 된 시각 (VS Code 와 같다, ticket terminal-toggle-keys)
  const focusOrder: number[] = [];
  watch(() => editorsM.activeLeaf(), (t) => {
    if (t?.kind !== 'terminal') return;
    const i = focusOrder.indexOf(t.term);
    if (i >= 0) focusOrder.splice(i, 1);
    focusOrder.unshift(t.term);
  });

  // ---- 하단 패널 (ticket scratch-terminal-keys, 사용자 결정 2026-09-30): 편집기 영역 아래 접이식 패널에 임시 터미널을 둔다.
  //      임시 터미널은 tmux 를 거치지 않는 plain 셸이라 사이드바 목록에 없고, 탭 × 가 곧 셸 종료다. 세션마다 따로 (이 팩토리가
  //      세션 단위). focused 는 패널 안에 포커스가 있는가 — UI 가 적는다 (model 은 DOM 을 모른다). focusSeq 는 포커스 요청 —
  //      UI 가 바뀔 때마다 활성 임시 터미널에 포커스를 준다. height 는 px (null = 기본 높이)
  const panel = reactive({
    open: false,
    terms: [] as number[],
    active: null as number | null,
    focused: false,
    focusSeq: 0,
    height: null as number | null,
    maximized: false,
  });
  let scratchSeq = 1;
  /** 임시 터미널 하나 더 — 패널을 열고 그것에 포커스 (팔레트 Terminal: Create New Scratch Terminal·패널의 +) */
  function createScratch(): TerminalInstance {
    const inst = register(backend.createTerminal(80, 24, undefined, undefined, undefined, true), `Terminal ${scratchSeq++}`, undefined, undefined, undefined, true);
    panel.open = true;
    panel.focusSeq++;
    return inst;
  }
  /** Ctrl+J (View: Toggle Panel) — VS Code 의 Ctrl+` 동작: 패널이 열려 있고 포커스도 그 안이면 닫고 편집기로 포커스를 돌린다.
   *  아니면 열고 활성 임시 터미널에 포커스 — 하나도 없으면 만든다 */
  function togglePanel(): void {
    if (panel.open && panel.focused) {
      hidePanel();
      return;
    }
    if (panel.terms.length === 0) {
      createScratch();
      return;
    }
    panel.open = true;
    panel.focusSeq++;
  }
  /** 패널 숨기기 — 임시 터미널은 산다. 패널 안에 포커스가 있었으면 UI(TerminalPanel)가 그 전 포커스로 돌려준다 */
  function hidePanel(): void {
    panel.open = false;
  }
  function selectScratch(id: number): void {
    if (!panel.terms.includes(id)) return;
    panel.active = id;
    panel.focusSeq++;
  }

  /** opts.cwd (와이어 v25): 새 셸의 작업 폴더 — 카드 생성 동사가 워크트리를 준다. 없으면 root.
   *  카드(at.host)면 그 탭의 터미널이 속한 덱 id 를 넘긴다 (와이어 v29) — 새 세션 환경에 남아 같은 덱의 카드가 된다.
   *  탭이 터미널이 아니면(파일 탭의 카드) 덱이 없어 넘기지 않는다 — 그 세션은 혼자인 새 덱 */
  function createTerminal(at?: TerminalTabAt, opts: { cwd?: string; seat?: CardSeat } = {}): TerminalInstance {
    // 보관소 덱 열쇠가 있는 덱 탭이면 그 열쇠 — 새 세션 환경에 남아 보관소 맞추기(reconcile)도 같은 덱으로 들인다
    const key = at?.host !== undefined ? deckKeyOf(at.host) : undefined;
    const tmuxId = key === undefined && at?.host !== undefined ? tabTmuxOf(at.host) : undefined;
    const deck = key ?? (tmuxId !== undefined ? deckOf(tmuxId) : undefined);
    const inst = register(backend.createTerminal(80, 24, undefined, opts.cwd, deck), 'bash', undefined, at);
    inst.fresh = true;
    if (opts.seat !== undefined) inst.seat = opts.seat;
    if (deck !== undefined && !storeOn()) void inst.ready.then(() => ensureDeck(deck)).catch((e: unknown) => notify('error', `Deck name: ${errText(e)}`));
    // 보관소가 없는 백엔드 — 이름 붙인 single 탭이 이 터미널로 덱이 됐으면 그 이름을 새 tmux 덱에 편다 (목록 폴링이 null 로 덮지 않게)
    const named = deck === undefined && at?.host !== undefined ? editorsM.hostOf(at.host)?.tab : undefined;
    if (named?.kind === 'deck' && named.deckName !== null && !storeOn() && backend.renameDeck) {
      const name = named.deckName;
      void inst.ready.then((t) => renameDeck(t.id, name)).catch(() => {});
    }
    return inst;
  }

  /** tmux 를 거치지 않는 plain 셸을 그 덱의 카드로 (ticket superlite-only-viewer — .slview 의 terminal 칸). 세션 목록·보관소에 없고
   *  카드가 닫히면 셸도 끝난다. run 이 있으면 셸 대신 그 명령을 실행한다 (와이어 v55 command) — 명령이 끝나도 카드는 남아 마지막
   *  화면을 보이고 exited 에 종료 코드가 선다 */
  function createPlainCard(at: TerminalTabAt, opts: { cwd?: string; run?: string } = {}): TerminalInstance {
    return register(backend.createTerminal(80, 24, undefined, opts.cwd, undefined, true, opts.run), 'Terminal', undefined, at, undefined, false, opts.run !== undefined);
  }

  /** 탭 id 의 덱 탭이 가진 보관소 덱 열쇠 — 없으면 undefined */
  function deckKeyOf(tabId: string): string | undefined {
    for (const g of editorsM.editors.groups) {
      const t = g.tabs.find((x) => x.id === tabId);
      if (t) return t.kind === 'deck' ? t.key : undefined;
    }
    return undefined;
  }

  /** 인스턴스의 tmux 세션 id — 확정 전이면 붙는 중인 세션 (attaching) */
  function tmuxIdOf(id: number): string | undefined {
    const inst = terminals.list.find((t) => t.id === id);
    if (inst?.tmux) return inst.tmux.id;
    for (const [tmuxId, i] of attaching) if (i.id === id) return tmuxId;
    return undefined;
  }

  /** 덱 탭 자리에 tmux 세션을 카드로 붙인다 (덱 모델의 맞추기 — 같은 세션이 이 창의 다른 자리에 열려 있어도 새로 붙는다) */
  function attachCard(tmuxId: string, at: TerminalTabAt): TerminalInstance {
    const info = state.list.find((t) => t.id === tmuxId);
    return attachOne(info ?? ({ id: tmuxId, name: tmuxId } as TerminalInfo), at);
  }

  /** 세션의 덱 id — 목록이 모르면(방금 만들어 폴링 전) 자기 id (혼자인 덱은 덱 id 가 곧 세션 id 다) */
  function deckOf(tmuxId: string): string {
    return state.list.find((t) => t.id === tmuxId)?.deck ?? tmuxId;
  }
  function membersOf(deck: string): TerminalInfo[] {
    return state.list.filter((t) => t.deck === deck);
  }

  /** 보관소가 없는 백엔드 — 덱 이름은 구성원 전부의 세션 환경(와이어 v29)에 남는다. 이미 이름이 있는데 새 카드에 아직 없으면 같은
   *  이름을 다시 편다. 자동 이름(`deck N`)은 붙이지 않는다 — 이름이 없으면 첫 card 이름을 따른다 (사용자 결정 2026-10-02) */
  async function ensureDeck(deck: string): Promise<void> {
    if (!backend.renameDeck) return;
    await refreshTerminals();
    const members = membersOf(deck);
    const name = members.find((m) => m.deckName !== null)?.deckName;
    if (members.length < 2 || name === undefined || members.every((m) => m.deckName === name)) return;
    await backend.renameDeck(deck, name);
    await refreshTerminals();
  }

  /** 보관소가 없는 백엔드의 덱 이름 (tmux 세션 환경) — 세션 이름은 그대로, 탭 제목은 syncTitles 가 따라간다. 보관소가 있으면 model/decks */
  async function renameDeck(deck: string, name: string | null): Promise<void> {
    if (!backend.renameDeck) throw new Error('이 세션의 백엔드는 덱 이름을 지원하지 않는다');
    await backend.renameDeck(deck, name);
    await refreshTerminals();
  }

  /** 목록을 읽은 뒤 열린 인스턴스의 이름(카드 = 세션 이름)과 덱 탭의 덱 이름을 목록에 맞춘다 — 다른 창·명령이 바꾼 이름도
   *  다음 폴링에 따라온다. 덱 이름은 탭 제목에만 (deckName ?? 첫 카드 이름, editors.refreshDeckTitle) — 카드 행은 세션 이름 */
  function syncTitles(): void {
    for (const t of terminals.list) {
      if (!t.tmux) continue;
      if (t.title !== t.tmux.name) {
        t.title = t.tmux.name;
        editorsM.renameTerminalTab(t.id, t.title);
      }
      // 보관소 덱 열쇠가 있는 덱 탭의 이름은 덱 모델이 보관소에서 맞춘다
      const seat = hostTabFor(t.id);
      if (seat && deckKeyOf(seat.tabId) === undefined) editorsM.setDeckName(seat.tabId, state.list.find((x) => x.id === t.tmux!.id)?.deckName ?? null);
    }
  }
  /** 탭 id 의 터미널 세션 id — 덱 탭이면 첫 터미널 카드의 세션 (새 카드가 그 덱에 들어간다), 아니면 undefined */
  function tabTmuxOf(tabId: string): string | undefined {
    for (const g of editorsM.editors.groups) {
      const t = g.tabs.find((x) => x.id === tabId);
      if (!t) continue;
      if (t.kind === 'terminal') return terminals.list.find((x) => x.id === t.term)?.tmux?.id;
      // single card 의 탭(파일 등)은 덱이 아직 없다 — 새 카드가 감싸며 덱이 된다
      const first = t.kind === 'deck' ? t.cards.tabs.find((c) => c.kind === 'terminal') : undefined;
      return first?.kind === 'terminal' ? terminals.list.find((x) => x.id === first.term)?.tmux?.id : undefined;
    }
    return undefined;
  }

  /** Ctrl+` — 터미널 탭이 없으면 생성, 있으면 창 전체에서 가장 최근에 활성이었던 터미널 탭으로 (사용자 결정
   *  2026-09-09: 후보 2, 그룹 무관). 이미 그 탭이 활성이면 포커스만 준다 (편집기 ↔ 터미널 왕복) */
  function toggleTerminal(): void {
    // 하단 패널의 임시 터미널은 편집기 탭이 아니라 대상이 아니다
    const tabs = terminals.list.filter((t) => !t.scratch);
    if (tabs.length === 0) {
      createTerminal();
      return;
    }
    const id = focusOrder[0] ?? tabs[tabs.length - 1].id;
    editorsM.focusTerminalTab(id);
    editorsM.requestFocus();
  }

  /** 사이드바 목록의 세션에 붙는다 — 이 창에 이미 열려 있으면 그 탭을 앞으로 (같은 세션을 두 탭으로
   *  보려면 새 탭 옵션 — 컨텍스트 메뉴). tmux 가 다중 attach 를 지원하므로 다른 창·PC 와 동시에 본다 */
  function attachTerminal(info: TerminalInfo, opts: { newTab?: boolean; at?: TerminalTabAt; deck?: boolean } = {}): TerminalInstance | null {
    if (!opts.newTab) {
      const open = openOrOpening(info.id);
      if (open) {
        editorsM.focusTerminalTab(open.id);
        return open;
      }
    }
    const at = opts.at ?? (opts.newTab ? undefined : cardPlaceFor(info));
    // cardPlaceFor 가 호스트를 열며 덱을 통째로 데려왔으면 이 세션도 이미 붙는 중이다 — 두 번 열지 않고 그 카드로 간다
    if (!opts.newTab) {
      const already = openOrOpening(info.id);
      if (already) {
        editorsM.focusTerminalTab(already.id);
        return already;
      }
    }
    const inst = attachOne(info, at);
    // 복원(workspaceState)은 덱까지 스냅샷대로 되돌리므로 deck:false 로 이 길을 끈다 — 켜 두면 같은 카드가 두 번 열린다
    if (opts.deck !== false) attachDeck(info.deck, inst.id);
    return inst;
  }

  /** 이 창에서 그 tmux 세션을 보고 있는(또는 막 붙는 중인) 인스턴스 — tmux 정보는 termTmux 로 늦게 오므로, 방금 만든
   *  것은 attaching 이 기억한다. 이게 없으면 덱을 데려온 직후의 중복 열기를 못 막는다 */
  function openOrOpening(tmuxId: string): TerminalInstance | undefined {
    return terminals.list.find((t) => t.tmux?.id === tmuxId) ?? attaching.get(tmuxId);
  }
  const attaching = new Map<string, TerminalInstance>();
  function attachOne(info: TerminalInfo, at?: TerminalTabAt): TerminalInstance {
    const inst = register(backend.createTerminal(80, 24, info.id), info.name, undefined, at);
    attaching.set(info.id, inst);
    void inst.ready.catch(() => {}).finally(() => attaching.delete(info.id));
    return inst;
  }

  /** 덱은 통째로 — tmux 에서 window 를 붙이면 pane 이 따로 오지 않고 함께 오듯, 덱의 카드 하나를 열면 나머지 카드도 같은 탭에
   *  붙는다 (사용자 결정 2026-09-22). 이미 이 창에 열린 것은 건너뛰고, 다 붙인 뒤 보이는 것은 처음 연 카드로 되돌린다 —
   *  마지막에 붙은 카드가 화면을 가져가지 않게. 복원(workspaceState)도 저장된 카드를 앉힌 뒤 빠진 구성원을 이것으로 채운다 */
  function attachDeck(deck: string, instId: number): void {
    if (storeOn()) return; // 보관소가 있으면 덱 모델의 맞추기가 구성원을 데려온다
    const seat = hostTabFor(instId);
    if (!seat) return;
    let added = false;
    for (const member of membersOf(deck)) {
      if (openOrOpening(member.id)) continue;
      attachOne(member, { groupId: seat.groupId, host: seat.tabId });
      added = true;
    }
    if (added) editorsM.setActiveCard(seat.groupId, seat.tabId, seat.activeCard);
  }

  /** 사이드바에서 자리 없이 붙일 때 — 같은 덱의 카드가 이 창에 이미 앉아 있으면 그 탭의 카드로 연다. 없으면 탭으로 (attachDeck 이
   *  나머지 카드를 데려온다) */
  function cardPlaceFor(info: TerminalInfo): TerminalTabAt | undefined {
    for (const inst of terminals.list) {
      if (inst.tmux === undefined || inst.tmux.id === info.id || deckOf(inst.tmux.id) !== info.deck) continue;
      const h = hostTabFor(inst.id);
      if (h) return { groupId: h.groupId, host: h.tabId };
    }
    return undefined;
  }

  /** 목록 등록 + 탭 열기 — 생성과 인수(adopt)가 공유한다 */
  function register(session: TerminalSession, title: string, restoreBuffer?: string, at?: TerminalTabAt, tmux?: TerminalInstance['tmux'], scratch = false, keep = false): TerminalInstance {
    let ready!: { resolve: (v: { id: string; name: string }) => void; reject: (e: Error) => void };
    const readyP = new Promise<{ id: string; name: string }>((resolve, reject) => { ready = { resolve, reject }; });
    readyP.catch(() => {}); // 기다리는 이가 없을 때(보통 터미널) unhandled rejection 이 되지 않게
    const inst: TerminalInstance = { id: nextId++, title, session, ready: readyP };
    if (restoreBuffer) inst.restoreBuffer = restoreBuffer;
    if (tmux) {
      inst.tmux = tmux;
      ready.resolve(tmux);
    }
    // tmux 세션 정보(와이어 v17) — 탭 제목이 세션 이름이 되고 사이드바가 "열려 있음" 을 대조한다.
    // 실패(null)면 이 터미널은 plain 으로 떴다 — 배지에 사유를 올린다 (데몬 방식은 tmux 인 채로)
    session.onTmux?.((info, error) => {
      const r = terminals.list.find((t) => t.id === inst.id);
      if (!r) return;
      if (info) {
        r.tmux = info;
        r.title = info.name;
        editorsM.renameTerminalTab(inst.id, r.title);
        // tmux 가 다시 되면 이전 실패 배지를 내린다 — 종전엔 onTerminalMode(재접속)만 비워 세션 끝까지 남았다
        state.error = null;
        void refreshTerminals();
        ready.resolve(info);
        tmuxHook?.(r);
      } else {
        state.error = error ?? 'tmux 실패';
        notify('warning', `tmux 를 쓸 수 없어 일반 터미널로 엽니다: ${state.error}`);
        ready.reject(new Error(state.error));
      }
    });
    // 셸이 스스로 종료(exit·crash)하면 탭도 닫는다 (VS Code 기본 동작). 실제 종료 코드가
    // 있으면(≠ null) 셸이 떴다는 뜻이라 코드와 무관하게 닫는다 — exit·Ctrl-D 는 $? 를
    // 물려받으므로 code 0 만 닫으면 실패한 명령 직후의 정상 종료가 유령 탭으로 남는다.
    // WHY: spawn 실패(code null)에 닫아버리면 데몬의 에러 출력("pty 생성 실패" 등)을 읽을 수
    //      없고, 패널 열기→자동 생성→즉시 닫힘 루프로 패널 전체가 고착된다.
    //      그 탭만 유지해 에러를 보이고, 정리는 kill 버튼 몫
    session.onExit((code) => {
      ready.reject(new Error(code === null ? '터미널 생성 실패' : `셸 종료 (${code})`));
      if (isActiveSession()) emitEvent({ kind: 'terminal.exit', term: session.id, code, ...(inst.tmux ? { tmuxId: inst.tmux.id } : {}) });
      // 명령 터미널은 닫지 않는다 — 마지막 화면과 종료 코드를 보인다 (ticket superlite-only-viewer, 사용자 결정 2026-11-16)
      const r = terminals.list.find((t) => t.id === inst.id);
      if (keep && r) r.exited = { code };
      else if (code !== null) disposeTerminal(inst.id);
    });
    if (scratch) {
      inst.scratch = true;
      terminals.list.push(inst);
      panel.terms.push(inst.id);
      panel.active = inst.id;
      return inst;
    }
    terminals.list.push(inst);
    editorsM.openTerminalTab(inst.id, title, at);
    return inst;
  }

  function snapshotOf(t: TerminalInstance): TerminalSnapshot {
    const label = editorsM.locate(`terminal:${t.id}`)?.tab.label;
    return {
      term: t.session.id, title: t.title, buffer: serializeBuffer?.(t.id) ?? '', ...placeOf(t.id), ...(t.tmux ? { tmux: t.tmux } : {}),
      ...(label != null ? { label } : {}),
    };
  }

  /** 이 인스턴스의 자리 — 덱 탭의 첫 터미널 카드면 자리 없이(받는 쪽이 새 덱을 만든다) 그 덱의 터미널 아닌 카드들을, 그 뒤
   *  카드면 hostTerm(첫 터미널 카드의 데몬 id — 인스턴스 id 는 창마다 다르다), 보통 탭의 카드면 host 탭 id.
   *  스냅샷이 실어 받는 쪽이 같은 자리에 되돌린다 (탭이 이미 떼어졌으면 빈 값 — sessions 가 직접 채운다) */
  function placeOf(id: number): Pick<TerminalSnapshot, 'host' | 'hostTerm' | 'cards' | 'deck'> {
    for (const g of editorsM.editors.groups) {
      for (const t of g.tabs) {
        if (t.kind === 'terminal' && t.term === id) return {};
        if (t.kind !== 'deck' || !t.cards.tabs.some((c) => c.kind === 'terminal' && c.term === id)) continue;
        const first = t.cards.tabs.find((c) => c.kind === 'terminal');
        if (first?.kind === 'terminal' && first.term === id) return { ...cardsOf(t.cards), deck: deckMetaOf(t, first) };
        const inst = first?.kind === 'terminal' ? terminals.list.find((x) => x.id === first.term) : undefined;
        return inst ? { hostTerm: inst.session.id } : {};
      }
    }
    return {};
  }
  /** 터미널 아닌 카드만 (JSON 왕복 가능한 사본) — 없으면 빈 객체 */
  function cardsOf(cards: CardSet | undefined): Pick<TerminalSnapshot, 'cards'> {
    const tabs = (cards?.tabs ?? []).filter((c) => c.kind !== 'terminal');
    if (tabs.length === 0) return {};
    const active = cards!.activeTabId !== null && tabs.some((c) => c.id === cards!.activeTabId) ? cards!.activeTabId : null;
    return { cards: JSON.parse(JSON.stringify({ tabs, activeTabId: active })) as CardSet };
  }

  /** 창 이동 핸드오프용 스냅샷 — 데몬 쪽 term id·제목·xterm 버퍼. id 를 주면 그 하나만 */
  function snapshot(id?: number): TerminalSnapshot[] {
    // 임시 터미널은 싣지 않는다 — 창을 옮겨 가지 않는다 (ticket scratch-terminal-keys)
    return terminals.list.filter((t) => !t.scratch && (id === undefined || t.id === id)).map(snapshotOf);
  }

  /** 목록에서 빼되 데몬 터미널은 죽이지 않는다 — 다른 창의 세션이 이어받는다 (release) */
  function releaseTerminal(id: number): void {
    const idx = terminals.list.findIndex((t) => t.id === id);
    if (idx === -1) return;
    terminals.list[idx].session.release?.();
    removeAt(idx);
  }

  /** 목록에서 뺀 뒤의 뒷정리 — 탭 닫기 (release·dispose 공용). 셸 종료·세션 회수·창 이동이
   *  전부 여기를 지난다. 탭 × 경유(훅)면 탭은 이미 없어 no-op */
  function removeAt(idx: number): void {
    // WHY: splice 가 terminalHost 의 sync 워처로 xterm 요소를 즉시 떼어 focusout 이 먼저 panel.focused 를 끈다 — 그 전 값으로 판단
    const panelFocused = panel.focused;
    const [inst] = terminals.list.splice(idx, 1);
    inputBlocked.delete(inst.session.id);
    const fi = focusOrder.indexOf(inst.id);
    if (fi >= 0) focusOrder.splice(fi, 1);
    if (inst.scratch) {
      const pi = panel.terms.indexOf(inst.id);
      panel.terms.splice(pi, 1);
      if (panel.active === inst.id) panel.active = panel.terms[Math.min(pi, panel.terms.length - 1)] ?? null;
      if (panel.terms.length === 0) hidePanel();
      else if (panelFocused) panel.focusSeq++;
      return;
    }
    editorsM.closeTerminalTabs(inst.id);
  }

  /** 다른 창에서 넘어온 터미널 인수 — from 이 없으면 같은 세션(id 재-attach)의 기존 터미널,
   *  있으면 같은 root 의 다른 세션 것을 데몬에서 옮겨 받는다 (와이어 v10). 백엔드가 인수를
   *  지원하지 않으면(mock·empty) 무동작. at 은 탭을 열 그룹·index (드롭 위치).
   *  두 번 돈다 — 탭(카드 아닌 것)을 먼저 열어 옛 데몬 term id → 새 탭 id 대응을 만들고, 카드였던 것을 그 탭(hostTerm)
   *  또는 host 탭 id 의 카드로 붙인다. 탭이 이쪽에 없으면(단독 이동) at 대로 탭으로 연다 */
  function adoptTerminals(snaps: TerminalSnapshot[], from?: string, at?: TerminalTabAt): void {
    if (!backend.adoptTerminal) return;
    const tabIdByTerm = new Map<number, string>();
    const adopt = (s: TerminalSnapshot, place?: TerminalTabAt) => {
      const session = backend.adoptTerminal!(from ? { from: { session: from, term: s.term } } : { term: s.term });
      const inst = register(session, s.title, s.buffer, place, s.tmux);
      const seat = hostTabFor(inst.id)?.tabId ?? `terminal:${inst.id}`; // 덱 탭 id — 카드였던 것이 이 탭으로 온다
      tabIdByTerm.set(s.term, seat);
      if (s.label != null) {
        const c = editorsM.locate(`terminal:${inst.id}`)?.tab;
        if (c) c.label = s.label;
      }
      for (const [p, d] of s.docs ?? []) if (!editorsM.editors.docs.has(p)) editorsM.editors.docs.set(p, d);
      if (s.cards) editorsM.attachCards(seat, s.cards);
      if (s.deck) editorsM.applyDeckMeta(seat, s.deck, `terminal:${inst.id}`);
    };
    for (const s of snaps) if (s.host === undefined && s.hostTerm === undefined) adopt(s, at);
    for (const s of snaps) {
      if (s.host === undefined && s.hostTerm === undefined) continue;
      const host = s.host ?? (s.hostTerm !== undefined ? tabIdByTerm.get(s.hostTerm) : undefined);
      adopt(s, host !== undefined ? { ...at, host } : at);
    }
  }

  /** 인스턴스가 앉은 탭 — 보통 덱 탭, 보통 탭의 카드면 그 탭 (ticket superlite-card-control: `card new` 가 요청자
   *  터미널과 같은 탭에 카드를 붙인다). 이 창에 없으면 null */
  function hostTabFor(id: number): { groupId: number; tabId: string; activeCard: string | null } | null {
    for (const g of editorsM.editors.groups) {
      for (const t of g.tabs) {
        const isSelf = t.kind === 'terminal' && t.term === id;
        if (isSelf || (t.kind === 'deck' && t.cards.tabs.some((c) => c.kind === 'terminal' && c.term === id))) {
          return { groupId: g.id, tabId: t.id, activeCard: t.kind === 'deck' ? t.cards.activeTabId : null };
        }
      }
    }
    return null;
  }

  // ---- 카드 알림 센터 (ticket card-notification-center, 사용자 결정 2026-09-23): 카드(터미널 인스턴스)마다 알림 목록을 두고
  //      TerminalView 가 카드 본문 우측 상단에 그린다 — 알림이 있으면 펼친 목록, 사용자가 접으면 대기 수 배지가 붙은 동그란
  //      아이콘만 (없으면 아무것도 없다). 항목은 동작 버튼 목록(actions)을 싣는다 — 닫기 요청은 삭제/거부, 후속 show 동사는
  //      kind 를 추가해 표시/거부를 싣는다. 동작 없는 알림은 x 로 지운다. 접힘은 카드별로 기억하되 새 알림이 오면 다시 펼친다.
  //      전역 토스트(notifications.ts)와는 별개. 이 창의 상태라 새로고침이면 잊는다. 키는 tmux 세션 id — 인스턴스 id 는 창마다
  //      다르고 detach·재attach 로 바뀌지만 요청의 대상은 세션이다
  const notices = reactive(new Map<string, CardNotice[]>()); // tmux id → 알림 (오래된 것이 앞)
  const noticesCollapsed = reactive(new Set<string>()); // 접어 둔 카드의 tmux id
  let nextNoticeId = 1;
  function pushNotice(tmuxId: string, notice: Omit<CardNotice, 'id'>): number {
    const list = notices.get(tmuxId) ?? [];
    const id = nextNoticeId++;
    list.push({ id, ...notice });
    notices.set(tmuxId, list);
    noticesCollapsed.delete(tmuxId);
    return id;
  }
  function removeNotice(tmuxId: string, pred: (n: CardNotice) => boolean): void {
    const list = notices.get(tmuxId);
    if (!list) return;
    const kept = list.filter((n) => !pred(n));
    if (kept.length === 0) notices.delete(tmuxId);
    else notices.set(tmuxId, kept);
  }
  const tmuxOf = (id: number): string | undefined => terminals.list.find((t) => t.id === id)?.tmux?.id;
  /** 인스턴스(id)의 알림 목록 — 없으면 빈 배열. TerminalView 가 그린다 */
  function noticesOf(id: number): CardNotice[] {
    const tmuxId = tmuxOf(id);
    return tmuxId === undefined ? [] : notices.get(tmuxId) ?? [];
  }
  function isNoticesCollapsed(id: number): boolean {
    const tmuxId = tmuxOf(id);
    return tmuxId !== undefined && noticesCollapsed.has(tmuxId);
  }
  function setNoticesCollapsed(id: number, collapsed: boolean): void {
    const tmuxId = tmuxOf(id);
    if (tmuxId === undefined) return;
    if (collapsed) noticesCollapsed.add(tmuxId);
    else noticesCollapsed.delete(tmuxId);
  }
  /** 인스턴스(id)의 카드에 알림 추가 — 플러그인 api.notify 의 card 대상이 터미널 카드일 때 (ticket plugin-views)·git 자격 ask. 반환은 항목 id
   *  (runNotice(id, noticeId) 로 거둔다), tmux 없는 인스턴스는 null */
  function pushNoticeFor(id: number, notice: Omit<CardNotice, 'id'>): number | null {
    const tmuxId = tmuxOf(id);
    if (tmuxId === undefined) return null;
    return pushNotice(tmuxId, notice);
  }
  /** 항목의 동작 버튼 — 항목을 지우고 run. 동작 없는 항목의 x 는 action 없이 지우기만 */
  async function runNotice(id: number, noticeId: number, action?: CardNoticeAction): Promise<void> {
    const tmuxId = tmuxOf(id);
    if (tmuxId === undefined) return;
    removeNotice(tmuxId, (n) => n.id === noticeId);
    if (action) await action.run();
  }

  // ---- 닫기 요청 (ticket superlite-card-control, 사용자 결정 2026-09-13·14): `superlite card close` 는 즉시 종료가 아니라
  //      요청이다 — 보관소 card 에 닫기 요청 표시를 켜고(이름을 흐린 이탤릭·취소선으로, 와이어 v53, ticket card-close-request-style —
  //      종전엔 세션 이름에 [D] 를 붙였다) 요청을 기록한 뒤 알림 센터에 삭제/거부 항목으로 띄운다. 삭제면 tmux 세션 종료, 거부면 기록만
  //      지우고 표시는 남긴다. 보관소가 모르는 세션은 표시 없이 알림만. closeRequested 는 상태 점(agent.ts, 빨강 우선)이 본다 — 알림 항목과
  //      같이 생기고 같이 사라진다
  const closeRequested = reactive(new Map<string, string>()); // tmux id → 사유
  async function requestClose(tmuxId: string, reason: string): Promise<void> {
    if (storeOn()) await backend.storeCardUpdate!(tmuxId, { closeRequested: true }).catch((e: unknown) => console.warn(`닫기 요청 표시 실패: ${errText(e)}`));
    if (closeRequested.has(tmuxId)) return; // 같은 세션에 두 번 — 항목은 하나만
    closeRequested.set(tmuxId, reason);
    pushNotice(tmuxId, {
      kind: 'close',
      title: '삭제 요청',
      message: reason,
      actions: [
        { label: '삭제', danger: true, run: () => answerClose(tmuxId, true) },
        { label: '거부', run: () => answerClose(tmuxId, false) },
      ],
    });
  }
  /** 닫기 요청의 답 — close 면 세션 종료, 아니면(거부·x) 기록만 지운다 */
  async function answerClose(tmuxId: string, close: boolean): Promise<void> {
    closeRequested.delete(tmuxId);
    removeNotice(tmuxId, (n) => n.kind === 'close');
    if (close) await killListed(tmuxId);
  }

  /** 탭 닫기 = tmux 클라이언트 종료 = detach — 세션은 서버에 남는다 (plain 이면 셸이 죽는다) */
  function disposeTerminal(id: number): void {
    const idx = terminals.list.findIndex((t) => t.id === id);
    if (idx === -1) return;
    terminals.list[idx].session.dispose();
    removeAt(idx);
    void refreshTerminals();
  }

  /** 사이드바 목록 갱신 — 이 워크스페이스의 살아 있는 tmux 세션. 지원 없는 백엔드는 빈 목록 */
  async function refreshTerminals(): Promise<void> {
    if (!backend.listTerminals) {
      state.list = [];
      return;
    }
    state.list = await backend.listTerminals().catch((e: unknown) => {
      console.warn(`listTerminals 실패: ${errText(e)}`);
      return [];
    });
    agent.reconcile(state.list);
    syncTitles();
  }

  /** 복원용 목록 조회 (workspaceState) — 조회가 실패(예외)하면 500ms·1s·2s·4s 백오프로 재시도한다 (약 8초 —
   *  ssh 순간 끊김은 진행 중 요청이 즉시 거절되고 재접속이 1초 이상 걸려, 종전 500ms 1회로는 재접속보다
   *  먼저 포기했다, ticket term-restore-observe). 성공한 결과는 비어 있어도 그대로 반환한다 — 재부팅처럼
   *  세션이 진짜 없어진 경우를 지연 없이 즉시 접기 위함. 끝내 실패하면 throw — 복원이 실패를 빈 목록으로
   *  오인해 저장된 자리를 접지 않게. 받은 목록은 state.list 에도 반영한다 (ticket term-layout-restore-flaky) */
  async function listTerminalsFor(): Promise<TerminalInfo[]> {
    if (!backend.listTerminals) return [];
    const backoff = [500, 1000, 2000, 4000];
    for (let i = 0; ; i++) {
      try {
        state.list = await backend.listTerminals();
        agent.reconcile(state.list);
        syncTitles();
        return state.list;
      } catch (e) {
        if (i >= backoff.length) throw e;
        console.warn(`listTerminals 실패, ${backoff[i]}ms 뒤 재시도: ${errText(e)}`);
        await new Promise((r) => setTimeout(r, backoff[i]));
      }
    }
  }

  /** 강제 종료 확인 (Ctrl+닫기) — tmux 세션이 없는 탭(plain)은 그냥 닫는다. "다시 묻지 않기" 를
   *  체크했으면(localStorage) 확인 없이 바로 종료한다 */
  function requestKill(id: number): void {
    const inst = terminals.list.find((t) => t.id === id);
    if (!inst) return;
    if (!inst.tmux || !backend.killTerminal) {
      disposeTerminal(id);
      return;
    }
    const tmuxId = inst.tmux.id;
    void confirmKill().then((ok) => { if (ok) void killListed(tmuxId); });
  }

  /** tmux 세션 하나 종료 — 이 창의 그 탭·카드도 닫는다 (클라이언트는 어차피 서버가 끊는다). 덱의 다른 카드는 산다 — 탭 자리를
   *  덱의 마지막 카드였으면 덱 탭도 사라진다 (closeTerminalTabs → closeCard) */
  async function killListed(tmuxId: string): Promise<void> {
    try {
      // 보관소의 card 면 card 제거 — 데몬이 tmux 세션을 끝내고 모든 프런트에 cardRemoved 를 방송한다. 보관소가 모르면 종전대로
      const removed = storeOn() ? await backend.storeCardRemove!(tmuxId, 'close') : null;
      if (removed === null) await backend.killTerminal?.(tmuxId);
    } catch (e) {
      notify('error', `Kill terminal: ${errText(e)}`);
    }
    for (const t of terminals.list.filter((t) => t.tmux?.id === tmuxId)) disposeTerminal(t.id);
    void refreshTerminals();
  }

  /** 덱 통째 종료 (와이어 v29, ticket card-hierarchy, 사용자 결정 2026-09-22) — 덱 id 가 같은 세션 전부를 데몬이 죽이고, 이 창의
   *  그 탭·카드도 닫는다. 사이드바 휴지통·Kill Deck 메뉴가 부른다 */
  async function killDeck(deck: string): Promise<void> {
    const gone = new Set(membersOf(deck).map((t) => t.id));
    try {
      // 보관소의 deck 이면 deck 통째 제거 (터미널 아닌 보존 card 포함, 데몬이 tmux 세션도 끝낸다). 보관소가 모르면 종전대로
      const removed = storeOn() ? await backend.storeDeckRemove!(deck) : [];
      if (removed.length === 0) await backend.killDeck?.(deck);
    } catch (e) {
      notify('error', `Kill deck: ${errText(e)}`);
    }
    for (const t of terminals.list.filter((t) => t.tmux !== undefined && gone.has(t.tmux.id))) disposeTerminal(t.id);
    void refreshTerminals();
  }

  /** 카드 그룹 지정·해제 (와이어 v28, ticket card-hierarchy) — `superlite group`·`ungroup`·카드 목록 드래그가 부른다 */
  function groupListed(tmuxId: string, group: string | null): Promise<void> {
    return groupListedMany([{ id: tmuxId, group }]);
  }

  /** 여러 카드의 그룹을 한 번에 (그룹 이름 변경·그룹 통째 해제) — 목록 갱신은 마지막 한 번. 갱신은 세션 수만큼
   *  프로세스를 띄우는 무거운 조회라 카드마다 부르면 그만큼 느려진다 */
  async function groupListedMany(list: { id: string; group: string | null }[]): Promise<void> {
    if (storeOn()) {
      for (const { id, group } of list) await backend.storeCardUpdate!(id, { group });
    } else {
      if (!backend.groupTerminal) throw new Error('이 세션의 백엔드는 카드 그룹을 지원하지 않는다');
      for (const { id, group } of list) await backend.groupTerminal(id, group);
    }
    await refreshTerminals();
  }

  /** 카드의 터미널 git 인증 모드 (와이어 v32, ticket git-auth-link-toggle) — 세션 환경변수에 쓰고 목록을 다시 읽는다 (상태바·메뉴가 목록의 gitAuth 를 본다) */
  async function gitAuthListed(tmuxId: string, mode: GitAuthMode): Promise<void> {
    if (!backend.gitAuthTerminal) throw new Error('이 세션의 백엔드는 터미널 git 인증 모드를 지원하지 않는다');
    await backend.gitAuthTerminal(tmuxId, mode);
    await refreshTerminals();
  }

  /** tmux 세션 이름 바꾸기 — 덱 이름이 있으면 제목은 그쪽이 우선이라 그대로다 (syncTitles). `@` 로 시작하는 이름은
   *  거부(cardNameError — 사이드바·카드 목록의 이름 편집도 여기를 지나므로 UI 와 동사가 같은 규칙) */
  async function renameListed(tmuxId: string, name: string): Promise<void> {
    const bad = cardNameError(name);
    if (bad !== null) {
      notify('error', `Rename terminal: ${bad}`);
      return;
    }
    try {
      await backend.renameTerminal?.(tmuxId, name);
    } catch (e) {
      notify('error', `Rename terminal: ${errText(e)}`);
    }
    for (const t of terminals.list.filter((t) => t.tmux?.id === tmuxId)) {
      t.tmux = { id: tmuxId, name };
      t.title = name;
      editorsM.renameTerminalTab(t.id, t.title);
    }
    void refreshTerminals();
  }

  // 입력 배압 진입 — 입력이 소비되지 않아 이후 입력이 로컬 대기 중임을 알린다.
  // (셸 정체가 보통이지만 장시간 끊김 중에도 도달한다 — 문구는 원인을 단정하지 않는다)
  // 에피소드당 한 번만 (해제 후 재진입하면 다시). 해제 알림은 소음이라 생략
  const inputBlocked = new Set<number>();
  backend.onInputBlocked?.((term, blocked) => {
    if (!blocked) {
      inputBlocked.delete(term);
      return;
    }
    if (inputBlocked.has(term)) return;
    inputBlocked.add(term);
    const title = terminals.list.find((t) => t.session.id === term)?.title ?? 'terminal';
    notify('warning', `Terminal "${title}" is not consuming input — further input is queued`);
  });

  /** 인스턴스가 앉아 있던 자리 — 탭이면 그 그룹·index, 카드면 host 탭. 지우기 직전에 읽어야 한다 */
  function seatOf(id: number): TerminalTabAt | undefined {
    const h = hostTabFor(id);
    if (h === null) return undefined;
    if (h.tabId !== `terminal:${id}`) return { groupId: h.groupId, host: h.tabId };
    const index = editorsM.editors.groups.find((g) => g.id === h.groupId)?.tabs.findIndex((t) => t.id === h.tabId);
    return { groupId: h.groupId, ...(index !== undefined && index >= 0 ? { index } : {}) };
  }

  // 재연결은 됐지만 데몬 세션이 회수된 경우(장기 끊김) — 명단(deadTerms)의 터미널만 죽었다.
  // 끊김 중 만든 터미널은 새 세션에 살아 있으므로 남긴다.
  // 데몬 세션이 회수돼도 tmux 서버는 그보다 오래 살아 세션이 그대로 남는 것이 보통이다
  // (ticket term-unstable-link-no-recover 실측: resumed=false 인 attach 에서도 listTerminals 가
  // 같은 세션을 전부 돌려줬다). 그래서 탭을 버리기 전에 목록으로 생사를 가리고, 살아 있으면
  // 같은 자리에 다시 붙인다. 하나씩 빼고 바로 그 자리에 넣어 다른 탭의 index 가 밀리지 않게 한다
  backend.onSessionLost?.((deadTerms) => void reviveLost(deadTerms));

  async function reviveLost(deadTerms: number[]): Promise<void> {
    const gone = terminals.list.filter((t) => deadTerms.includes(t.session.id));
    if (gone.length === 0) return;
    // 조회가 끝내 실패하면 생사를 모른다 — 종전대로 정리한다 (응답 없는 유령 탭보다 낫다)
    let live: TerminalInfo[];
    try {
      live = await listTerminalsFor();
    } catch {
      for (const t of gone) disposeTerminal(t.id);
      notify('warning', 'Terminal sessions were lost while disconnected');
      return;
    }
    const byTmux = new Map(live.map((t) => [t.id, t]));
    let revived = 0;
    let lost = 0;
    for (const t of gone) {
      const info = t.tmux ? byTmux.get(t.tmux.id) : undefined;
      const at = seatOf(t.id);
      // release — 데몬 쪽 터미널은 이미 회수됐다. disposeTerminal 을 보낼 상대가 없다
      releaseTerminal(t.id);
      if (info === undefined) {
        lost += 1;
        continue;
      }
      attachTerminal(info, { at });
      revived += 1;
    }
    if (revived > 0) notify('info', `Backend session was recycled — reattached ${revived} terminal(s)`);
    if (lost > 0) notify('warning', `${lost} terminal session(s) were lost while disconnected`);
  }

  return {
    terminals, state, agent, storeOn, onTmuxReady, tmuxIdOf, attachCard, createTerminal, createPlainCard, toggleTerminal, attachTerminal, attachDeck, disposeTerminal, snapshot, releaseTerminal, adoptTerminals,
    refreshTerminals, listTerminalsFor, requestKill, killListed, killDeck, renameListed, renameDeck, groupListed, groupListedMany, gitAuthListed, hostTabFor, requestClose,
    noticesOf, isNoticesCollapsed, setNoticesCollapsed, runNotice, pushNoticeFor,
    panel, createScratch, togglePanel, hidePanel, selectScratch,
  };
}

// ---- 터미널 줌 — 편집기 줌과 별개의 값(사용자 결정 2026-09-08: 터미널 개별 배율). 범위·단위는
//      편집기와 같고, 세션 무관·창 단위라 편집기와 같은 방식(loadWindowZoom)으로 기억한다. terminalHost 가
//      지켜보다 열려 있는 모든 xterm 의 fontSize 를 바꾸고 fit 한다
const TERMINAL_ZOOM_KEY = 'superlite.terminalZoom';
function clampTerminalZoom(percent: number): number {
  const snapped = Math.round(percent / EDITOR_ZOOM_STEP) * EDITOR_ZOOM_STEP;
  return Math.min(EDITOR_ZOOM_MAX, Math.max(EDITOR_ZOOM_MIN, snapped));
}
/** 강제 종료 확인 — 탭 닫기는 detach 라 세션이 남지만 이것은 tmux 세션을 죽인다. 보존 card 제거(card x·deck Ctrl+x)도 이 확인을
 *  쓴다 (ticket deck-card-model, 사용자 확정 2026-09-26). "다시 묻지 않기" 를 골랐으면(localStorage) 묻지 않고 true.
 *  보조 버튼 "종료, 다시 묻지 않기" 가 종전 체크박스를 대신한다 (OS 다이얼로그에 체크박스가 없다) */
export async function confirmKill(message = '터미널을 정말 종료하시겠습니까?'): Promise<boolean> {
  if (localStorage.getItem(KILL_NO_CONFIRM_KEY) === '1') return true;
  const choice = await confirm({ message, confirmLabel: '종료', secondaryLabel: '종료, 다시 묻지 않기' });
  if (choice === 'cancel') return false;
  if (choice === 'secondary') localStorage.setItem(KILL_NO_CONFIRM_KEY, '1');
  return true;
}

/** 카드·에이전트 이름 규칙 (사용자 결정 2026-09-24) — `@` 로 시작할 수 없다: `@N`·`@this`·`@parent` 가 동사의 id·지칭이라 이름과
 *  첫 글자로 갈린다 (host.ts pubId·refId). 위반이면 이유 문자열, 아니면 null */
export function cardNameError(name: string): string | null {
  return name.startsWith('@') ? `이름은 @ 로 시작할 수 없다: ${name} (@ 는 카드 id·@this·@parent 지칭)` : null;
}

// 하단 패널의 임시 터미널은 따로 (사용자 요청 2026-09-30, ticket scratch-terminal-keys) — 같은 키(Ctrl+=/-/0)가 포커스 쪽 값만 바꾼다
const PANEL_TERMINAL_ZOOM_KEY = 'superlite.panelTerminalZoom';
export const terminalView = reactive({ zoom: loadWindowZoom(TERMINAL_ZOOM_KEY), panelZoom: loadWindowZoom(PANEL_TERMINAL_ZOOM_KEY) });

/** scratch: 하단 패널의 임시 터미널 쪽 값 (panelZoom) */
export function setTerminalZoom(percent: number, scratch = false): void {
  if (scratch) {
    terminalView.panelZoom = clampTerminalZoom(percent);
    saveWindowZoom(PANEL_TERMINAL_ZOOM_KEY, terminalView.panelZoom);
    return;
  }
  terminalView.zoom = clampTerminalZoom(percent);
  saveWindowZoom(TERMINAL_ZOOM_KEY, terminalView.zoom);
}
export function stepTerminalZoom(dir: 1 | -1, scratch = false): void {
  setTerminalZoom((scratch ? terminalView.panelZoom : terminalView.zoom) + dir * EDITOR_ZOOM_STEP, scratch);
}

/** 창 배율 핸드오프 (ticket zoom-per-window) — 새 창(세션 분리·탭 분리·보조창 복원)이 출처 창의 편집기·터미널
 *  배율을 물려받는 데 쓴다. 출처가 fontZoom() 으로 만들어 핸드오프에 싣고, 새 창이 applyFontZoom 으로 받는다 */
export type FontZoom = { editor: number; terminal: number };
export function fontZoom(): FontZoom {
  return { editor: editorView.zoom, terminal: terminalView.zoom };
}
export function applyFontZoom(z: FontZoom): void {
  setEditorZoom(z.editor);
  setTerminalZoom(z.terminal);
}

// ---- 활성 세션 전달 shim

export const terminals = viewOf(() => ctx().terminals.terminals);
export const terminalState = viewOf(() => ctx().terminals.state);
export const createTerminal = (at?: TerminalTabAt): TerminalInstance => ctx().terminals.createTerminal(at);
export const toggleTerminal = (): void => ctx().terminals.toggleTerminal();
// 하단 패널 임시 터미널 (ticket scratch-terminal-keys)
export const createScratchTerminal = (): TerminalInstance => ctx().terminals.createScratch();
export const togglePanel = (): void => ctx().terminals.togglePanel();
export const disposeTerminal = (id: number): void => ctx().terminals.disposeTerminal(id);
export const attachTerminal = (info: TerminalInfo, opts?: { newTab?: boolean; at?: TerminalTabAt }): TerminalInstance | null =>
  ctx().terminals.attachTerminal(info, opts);
export const refreshTerminals = (): Promise<void> => ctx().terminals.refreshTerminals();
export const requestKillTerminal = (id: number): void => ctx().terminals.requestKill(id);
export const killListedTerminal = (tmuxId: string): Promise<void> => ctx().terminals.killListed(tmuxId);
export const killDeckListed = (deck: string): Promise<void> => ctx().terminals.killDeck(deck);
export const groupListedTerminal = (tmuxId: string, group: string | null): Promise<void> =>
  ctx().terminals.groupListed(tmuxId, group);
export const groupListedTerminals = (list: { id: string; group: string | null }[]): Promise<void> =>
  ctx().terminals.groupListedMany(list);
export const renameListedTerminal = (tmuxId: string, name: string): Promise<void> =>
  ctx().terminals.renameListed(tmuxId, name);
export const gitAuthListedTerminal = (tmuxId: string, mode: GitAuthMode): Promise<void> =>
  ctx().terminals.gitAuthListed(tmuxId, mode);
export const renameDeckTerminal = (deck: string, name: string): Promise<void> =>
  ctx().terminals.renameDeck(deck, name);
// 카드 알림 센터 (ticket card-notification-center) — TerminalView 안의 CardNotices 가 쓴다
export const cardNotices = (id: number): CardNotice[] => ctx().terminals.noticesOf(id);
export const cardNoticesCollapsed = (id: number): boolean => ctx().terminals.isNoticesCollapsed(id);
export const setCardNoticesCollapsed = (id: number, collapsed: boolean): void => ctx().terminals.setNoticesCollapsed(id, collapsed);
export const pushCardNotice = (id: number, notice: Omit<CardNotice, 'id'>): boolean => ctx().terminals.pushNoticeFor(id, notice) !== null;
export const runCardNotice = (id: number, noticeId: number, action?: CardNoticeAction): Promise<void> =>
  ctx().terminals.runNotice(id, noticeId, action);

// ---- IME 진단 (ticket term-ime-toggle-stuck, 임시) — Windows 실기에서 터미널 한/영 키가 먹지 않는 원인을 가르기 위해
//      terminalHost 가 한/영 keydown 때 활성 요소·textarea 위치·버퍼 상태와 native 포커스·IME 열림 상태를 한 줄씩 남긴다.
//      팔레트 'Developer: Copy IME Diagnostics' 가 클립보드로 복사한다. 원인이 확정되면 지운다
//      조합 한 번이 4줄(comp·native·+50·+200)이라 상한은 1000줄(약 250 조합). MARK 줄은 밀려나도 imeMarks 에 남아
//      복사본 첫머리에 실린다 (ticket term-ime-window-topright)
export const imeDiag: string[] = [];
export const imeMarks: string[] = [];
// 임시 (ticket term-ime-window-topright): terminalHost 의 창 포커스 복귀 blur→focus(term-ime-toggle-stuck 워크어라운드)를
//      실기에서 A/B 하는 스위치 — 팔레트 'Developer: Toggle IME Refocus Workaround' 가 바꾼다 (창 단위, 기본 켬)
let refocusEnabled = true;
export function imeRefocusEnabled(): boolean {
  return refocusEnabled;
}
export function setImeRefocusEnabled(on: boolean): boolean {
  refocusEnabled = on;
  return on;
}
// 상시 파일 기록 (ticket term-ime-composition-garbled) — 1초씩 모아 app ime_diag_append 로 덧붙인다. 경로는 첫 성공 뒤
//      imeDiagFile 에 남아 Copy 복사본 첫 줄에 실린다. 웹은 tauri 가 없어 메모리 버퍼만
//      창 여럿이 한 파일에 쓰므로 창마다 첫 묶음 앞에 날짜·창 label 머리줄을 단다
let imeDiagPending: string[] = [];
let imeDiagHead = true;
export let imeDiagFile: string | null = null;
export function pushImeDiag(line: string): void {
  imeDiag.push(line);
  if (imeDiag.length > 1000) imeDiag.shift();
  console.log('[ime]', line);
  if (!tauri) return;
  if (imeDiagPending.push(line) > 1) return;
  setTimeout(() => {
    if (imeDiagHead) imeDiagPending.unshift(`==== window ${tauri?.window.getCurrentWindow().label} ${new Date().toISOString()} ====`);
    imeDiagHead = false;
    const text = imeDiagPending.join('\n') + '\n';
    imeDiagPending = [];
    void tauri?.core.invoke('ime_diag_append', { text }).then((p) => (imeDiagFile = p as string), () => {});
  }, 1000);
}
