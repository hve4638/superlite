/**
 * 메인 창 (ticket plugin-main-renderer 1단계, 와이어 v42) — 이 창(페이지)의 id·포커스·AFK 를 세션마다 데몬에 알리고, 데몬이
 * 미는 카드의 메인 창 표시를 받는다. 데몬은 셸 동사·git 인증 요청을 그 카드를 연 창 가운데 메인 창(고정 > 그 카드의
 * 마지막 포커스 > 남은 창, AFK 는 맨 뒤)으로 보낸다 (backend/daemon/src/mainwin.rs). 카드의 단위는 tmux 세션 id 다 — 터미널
 * 카드는 그 터미널의 것, 서비스 카드(플러그인 카드가 연 card 서비스)는 그 서비스의 것 (와이어 v48).
 *
 * 포커스는 두 때에 알린다 (ticket 결정): 창이 포커스를 되찾았을 때, 창이 포커스를 가진 상태에서 카드를 앞으로 꺼냈을 때 —
 * 활성 세션의 활성 그룹 카드(그 카드의 tmux 세션 id, 없으면 null). AFK 는 키·포인터 입력이 settings.mainWindow.afkMinutes
 * 동안 없을 때 켜지고 입력이 생기면 바로 꺼진다. iframe(URL 탭·플러그인 뷰) 안의 입력은 이 문서에 오지 않아서, iframe 에
 * 포커스가 있는 동안은 입력이 있는 것으로 본다.
 */
import { reactive, ref, watch } from '@vue/reactivity';
import type { MainWindowInfo, ThinBackend } from '../backend/types';
import { ctx, viewOf } from './ctx';
import type { createEditors, Tab } from './editors';
import type { createDecks } from './decks';
import { serviceTmuxOf } from './services';
import type { TerminalInstance } from './terminal';
import { settings } from './settings';

/** 이 페이지의 창 id — 새로고침·복제 탭은 새 창이다 (sessionStorage 에 두면 복제 탭이 같은 id 를 가진다) */
export const windowId: string =
  crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

/** 이 창의 AFK — 페이지 하나에 하나, 세션마다의 모듈이 지켜보고 데몬에 알린다. 상태 표시줄이 'Away' 로 보인다 (사용자 결정 2026-10-16) */
export const afk = ref(false);
let lastInput = Date.now();
let tracking = false;

/** 포커스가 iframe 안에 있는가 — Shadow DOM(플러그인 뷰) 안의 iframe 까지 */
function iframeFocused(): boolean {
  if (!document.hasFocus()) return false;
  let el: Element | null = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el?.tagName === 'IFRAME';
}

function noteInput(): void {
  lastInput = Date.now();
  if (afk.value) afk.value = false;
}

/** 입력 감시는 첫 세션이 만들어질 때 한 번 (모듈 최상위 부작용을 두지 않는다 — 노드 테스트·plugin 모듈 순환) */
function trackInput(): void {
  if (tracking) return;
  tracking = true;
  for (const ev of ['keydown', 'pointerdown', 'pointermove', 'wheel']) {
    window.addEventListener(ev, noteInput, { capture: true, passive: true });
  }
  setInterval(() => {
    if (iframeFocused()) lastInput = Date.now();
    if (!afk.value && Date.now() - lastInput >= settings.mainWindow.afkMinutes * 60_000) afk.value = true;
  }, 30_000);
}

/** 세션 하나의 메인 창 모듈 — createSessionCtx 가 만든다. info 는 tmux 세션 id → 데몬이 민 표시 */
export function createMainWindow(
  backend: ThinBackend,
  editorsM: ReturnType<typeof createEditors>,
  terminals: { list: TerminalInstance[] },
  decks: Pick<ReturnType<typeof createDecks>, 'sidOf'>,
  isActive: () => boolean,
) {
  const info = reactive(new Map<string, MainWindowInfo>());
  /** 카드의 단위 — 터미널은 그 tmux 세션, 플러그인 카드는 그 카드(ctx.card 와 같은 id)가 연 서비스의 tmux 세션 */
  function unitOf(t: Tab | null | undefined): string | null {
    if (t?.kind === 'terminal') return terminals.list.find((i) => i.id === t.term)?.tmux?.id ?? null;
    if (t?.kind === 'plugin') return serviceTmuxOf(backend, decks.sidOf(t) ?? t.id);
    return null;
  }
  if (!backend.winBind) return { info, unitOf, pin: (_tmux: string, _on: boolean) => {} };
  trackInput();
  backend.winBind(windowId);
  backend.onMainWindow?.((i) => info.set(i.tmux, i));
  if (afk.value) backend.winAfk?.(true);
  watch(afk, (v) => backend.winAfk?.(v));

  /** 활성 그룹의 앞 카드의 단위 */
  function front(): string | null {
    return unitOf(editorsM.activeLeaf());
  }
  function report(): void {
    if (isActive() && document.hasFocus()) backend.winFocus?.(front());
  }
  // 앞 카드가 바뀌었거나 이 세션 탭이 활성이 됐다 — 창이 포커스를 가진 때만 (report 가 거른다).
  // WHY: isActive 는 세션 컨텍스트가 완성된 뒤에야 부를 수 있다 (session.ts 의 지연 평가 클로저) — watch 는 등록 때 getter 를
  //      바로 한 번 돌리므로 등록을 다음 틱으로 미룬다 (createSessionCtx 안에서 부르면 TDZ 로 부팅이 깨졌다)
  queueMicrotask(() => watch(() => [isActive(), editorsM.activeLeaf()?.id, front()], report));
  window.addEventListener('focus', report);

  return {
    info,
    unitOf,
    /** 그 카드(tmux 세션)의 고정을 이 창으로 옮긴다(on) / 이 창의 고정을 푼다(off) */
    pin: (tmux: string, on: boolean) => backend.winPin?.(tmux, on),
  };
}

export type MainWindow = ReturnType<typeof createMainWindow>;

/** 활성 세션의 메인 창 모듈 (상태 표시줄) */
export const mainWindow = viewOf(() => ctx().mainWindow);

/** 카드 메뉴의 고정 항목 둘 — 상태 표시줄 클릭 메뉴와 카드 우클릭 메뉴가 같이 쓴다. tmux 가 없으면(plain) 비활성 */
export function pinMenuItems(mw: MainWindow, tmux: string | null): { label: string; icon: string; enabled: boolean; run: () => void }[] {
  const pinned = tmux !== null && mw.info.get(tmux)?.pinned === true;
  return [
    { label: 'Pin Main Connection', icon: 'pin', enabled: tmux !== null && !pinned, run: () => tmux !== null && mw.pin(tmux, true) },
    { label: 'Unpin Main Connection', icon: 'unpin', enabled: pinned, run: () => tmux !== null && mw.pin(tmux, false) },
  ];
}
