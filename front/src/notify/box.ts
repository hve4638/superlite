/**
 * 알림 상자 (ticket topmost-notify-window) — 항목 목록과 그 조작. 데스크톱 앱은 항상 위 알림 창 페이지(notify/main)가, 웹은 본 창 안의
 * 겹침 층(ui/NotifyOverlay)이 같은 상자를 쓴다. 상자는 자리를 모른다 — 끌기·우클릭·가기는 쓰는 쪽(host)이 처리한다.
 * 줄 휠 클릭은 지우기, 가기가 있는 줄은 누르면 가기 — 끌었으면 가지 않고, 가기 뒤 잠깐은 다시 누르기를 받지 않는다(두 번 누르기가 올라온 다음 줄에
 * 닿지 않게, ticket notify-box-taskbar-hide-sync). 비면 W1(흐린 로고 한 줄).
 * 빛 효과 (ticket notify-box-options-design, 사용자 결정 2026-11-23): 새 항목이 오면 look.effects(상자 — 효과마다 따로 얹는 층이라 여러 개가
 * 겹친다, 색은 그 줄의 색)와 look.rowEffects(그 줄)를 낸다. look.repeatEffects 가 있으면 줄이 남아 있는 동안 repeatSeconds 마다 그것을 맨 위
 * 줄의 색으로, 줄 효과는 남은 줄마다 다시 낸다 — 포인터가 상자 위에 있으면 그 차례는 건너뛴다.
 * 같은 key 의 줄은 덮어쓰고, ttl 이 지난 줄은 저절로 사라진다 — 포인터가 상자 위에 있는 동안은 기다린다 (ticket topmost-notify-window-usage).
 * 숨겼던 상자를 다시 보이면 비운다 — 다시 띄운 상자는 그 뒤의 알림만 담는다 (ticket notify-options).
 * 크기·형태·글자 크기 (ticket notify-box-per-monitor-layouts, 사용자 결정 2026-11-30): layout 이 폭·높이(null 이면 내용에 맞춤)·형태(한 줄·두 줄)·
 * 글자 크기(0 이면 폭을 따라)를 정한다. 치수는 모두 em 이라 글자 크기만 바꾸면 줄·점·여백이 함께 커진다. 높이가 정해진 상자는 비어도 그 크기이고,
 * 줄을 더 쌓아 두되 다 들어가지 않는 줄은 감춘다. 가장자리·모서리를 누르면 끌기 대신 크기 바꾸기다(host.resize 가 있을 때) — 얼마로 바꿀지는 쓰는 쪽이
 * 정해 layout 으로 돌려준다.
 */
import './notify.css';
import {
  autoFont, DEFAULT_LAYOUT, DEFAULT_LOOK, dotHex, EFFECT_PARAMS, effectMs,
  type BoxEffect, type EffectId, type NotifyDrop, type NotifyItem, type NotifyLayout, type NotifyLook, type RowEffect,
} from './shared';

/** 잡은 가장자리 — n 위·s 아래·w 왼쪽·e 오른쪽, 모서리는 둘을 붙인다 */
export type NotifyEdge = 'n' | 's' | 'w' | 'e' | 'nw' | 'ne' | 'sw' | 'se';

export interface NotifyBoxHost {
  /** 왼쪽 단추로 상자를 눌렀다 — 끌기 시작. 포인터는 상자가 잡는다 */
  dragStart(e: PointerEvent): void;
  /** 끄는 중 — 프레임마다 한 번 */
  dragMove(e: PointerEvent): void;
  dragEnd(): void;
  /** 우클릭 — "숨기기" 메뉴 */
  menu(e: MouseEvent): void;
  /** 가기 — 상자에서는 이미 빠졌다 */
  go(it: NotifyItem): void;
  /** 가장자리·모서리를 끌어 크기 바꾸기 — 없으면 가장자리도 끌기다(설정 탭 미리보기). move 는 프레임마다 한 번 */
  resize?: { start(edge: NotifyEdge, e: PointerEvent): void; move(e: PointerEvent): void; end(): void };
}

/** 쌓아 두는 줄 수 — 넘치면 오래된 것부터 버린다(상자가 화면 밖으로 자라지 않게). 높이가 정해진 상자는 FIXED_ROWS 까지 두고 들어가는 만큼만 보인다 */
const MAX_ROWS = 6;
const FIXED_ROWS = 40;
/** 가장자리에서 이만큼(px) 안쪽까지가 크기 바꾸기 자리 */
const EDGE_PX = 6;
/** 누른 채 이만큼(화면 px) 움직여야 끌기다 — 그 전에 떼면 누르기 */
const DRAG_PX = 4;
/** 가기 뒤 이 시간(ms) 동안은 줄을 눌러도 가지 않는다 — 두 번 누르기의 둘째가 올라온 다음 줄로 가지 않게 */
const GO_GUARD_MS = 300;

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}
/** 지난 시간 — 초·분·시간·날 가운데 가장 큰 단위 하나 */
function ago(at: number): string {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`;
}
function row(it: NotifyItem, twoLine: boolean): string {
  const name = `<div class="t2">${esc(it.title)}</div>`;
  return `<div class="row${it.go ? ' go' : ''}" data-id="${esc(it.id)}" style="--k: ${dotHex(it.color)}"><span class="dot" style="background: ${dotHex(it.color)}"></span>` +
    `<div class="txt"><div class="t1">${esc(it.message)}</div>${twoLine ? `<div class="sub">${name}<span class="ago" data-at="${it.at}">${ago(it.at)}</span></div>` : name}</div></div>`;
}
// 빈 상태 로고 — public/strip-icon.svg 의 흰 글리프를 글리프 둘레로 자른 것
const LOGO = '<svg viewBox="80 110 330 340"><defs><linearGradient id="nw-tr" x1="0" y1="0" x2="1" y2="0">' +
  '<stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".6" stop-color="#fff" stop-opacity=".45"/>' +
  '<stop offset="1" stop-color="#fff" stop-opacity=".9"/></linearGradient></defs>' +
  '<rect x="12.3" y="177.8" width="293.1" height="210" rx="6" fill="url(#nw-tr)"/>' +
  '<polygon points="386.5,133.9 100.3,225.8 263.2,222.2" fill="#DEEBF7"/><polygon points="386.5,133.9 263.2,222.2 325.7,431.8" fill="#E7F0F9"/>' +
  '<polygon points="100.3,225.8 325.7,431.8 263.2,222.2" fill="#BFD9F0"/></svg>';

export interface NotifyBox {
  /** 맨 위에 더한다 — 같은 key 의 줄이 있으면 그 줄을 빼고 */
  add(it: NotifyItem): void;
  drop(d: NotifyDrop): void;
  /** 줄을 모두 뺀다 */
  clear(): void;
  look(l: NotifyLook): void;
  /** 크기·형태·글자 크기 */
  layout(l: NotifyLayout): void;
  /** 효과만 낸다 — 상자 효과는 맨 위 줄의 색으로, 줄 효과는 맨 위 줄(allRows 면 모든 줄)에. 설정 탭 미리보기가 쓴다 */
  play(box: readonly BoxEffect[], rows: readonly RowEffect[], allRows: boolean): void;
}

/** root 안에 상자를 그리고 조작을 건다 */
export function mountNotifyBox(root: HTMLElement, host: NotifyBoxHost): NotifyBox {
  const items: NotifyItem[] = [];
  /** 항목 id → 사라질 시각 (ttl 이 있는 것만) */
  const expires = new Map<string, number>();
  let look: NotifyLook = DEFAULT_LOOK;
  let layout: NotifyLayout = DEFAULT_LAYOUT;
  const maxRows = (): number => (layout.height === null ? MAX_ROWS : FIXED_ROWS);

  /** 효과의 세부 옵션을 CSS 변수로 */
  function setVars(el: HTMLElement, id: EffectId): void {
    for (const p of EFFECT_PARAMS[id]) el.style.setProperty(`--fx-${p.key}`, String(look.effectOptions[id][p.key]));
  }
  /** 다시 그리면 돌던 효과는 끊긴다 */
  function render(): void {
    const fixed = layout.height !== null;
    const style = `--nw-a: ${look.opacity / 100}; width: ${layout.width}px; ${fixed ? `height: ${layout.height}px; ` : ''}font-size: ${layout.font || autoFont(layout.width)}px`;
    const two = layout.form === 'twoLine';
    root.innerHTML = `<div class="nw ${look.density} ${layout.form}${fixed ? ' fixed' : ''}${items.length ? '' : ' empty'}" style="${style}">` +
      `${items.length ? items.map((it) => row(it, two)).join('') : LOGO}</div>`;
    if (!fixed) return;
    // 다 들어가지 않는 줄은 감춘다 — 반쯤 잘린 줄을 보이지 않는다. 위 줄이 빠지면 다시 보인다
    const nw = root.firstElementChild as HTMLElement;
    for (const r of nw.querySelectorAll<HTMLElement>('.row')) {
      if (r.offsetTop + r.offsetHeight > nw.clientHeight) r.style.visibility = 'hidden';
    }
  }
  /** 상자 효과 — 효과마다 층 하나를 얹고 끝나면 뗀다. 같은 효과가 돌고 있으면 처음부터 */
  function playBox(fx: readonly BoxEffect[], color: string): void {
    const nw = root.firstElementChild;
    if (!nw) return;
    for (const f of fx) {
      nw.querySelector(`:scope > .fx-${f}`)?.remove();
      const el = document.createElement('span');
      el.className = `fx fx-${f}`;
      el.style.setProperty('--k', color);
      setVars(el, f);
      nw.append(el);
      setTimeout(() => el.remove(), effectMs(f, look.effectOptions) + 100);
    }
  }
  /** 줄 효과 — 줄에 클래스를 다시 붙인다(색은 줄의 --k) */
  function playRows(fx: readonly RowEffect[], rows: Element[]): void {
    for (const r of rows) {
      for (const f of fx) {
        setVars(r as HTMLElement, f);
        r.classList.remove(`rx-${f}`);
        void (r as HTMLElement).offsetWidth;
        r.classList.add(`rx-${f}`);
        setTimeout(() => r.classList.remove(`rx-${f}`), effectMs(f, look.effectOptions) + 100);
      }
    }
  }
  /** 반복 — 마지막 효과에서 repeatSeconds 뒤. 줄이 없으면 멈춘다 */
  let repeatTimer = 0;
  function scheduleRepeat(): void {
    clearTimeout(repeatTimer);
    if (look.repeatEffects.length === 0 || items.length === 0) return;
    repeatTimer = window.setTimeout(() => {
      if (items.length === 0) return;
      if (!hovered) {
        playBox(look.repeatEffects, dotHex(items[0].color));
        playRows(look.rowEffects, [...root.querySelectorAll('.row')]);
      }
      scheduleRepeat();
    }, look.repeatSeconds * 1000);
  }
  function remove(keep: (it: NotifyItem) => boolean): boolean {
    const before = items.length;
    for (let i = items.length - 1; i >= 0; i--) {
      if (!keep(items[i])) expires.delete(items.splice(i, 1)[0].id);
    }
    return items.length !== before;
  }
  function take(id: string | null | undefined): NotifyItem | undefined {
    const it = items.find((x) => x.id === id);
    if (it && remove((x) => x !== it)) render();
    return it;
  }

  // 저절로 사라지기 — 포인터가 상자 위에 있으면 읽는 중이라 기다린다
  let hovered = false;
  root.addEventListener('pointerenter', () => { hovered = true; });
  root.addEventListener('pointerleave', () => { hovered = false; });
  setInterval(() => {
    for (const el of root.querySelectorAll<HTMLElement>('.ago')) el.textContent = ago(Number(el.dataset.at));
    if (hovered || expires.size === 0) return;
    const now = Date.now();
    if (remove((it) => (expires.get(it.id) ?? Infinity) > now)) render();
  }, 1000);

  // 끌기와 누르기 — 포인터를 상자가 잡으므로 click 의 대상은 줄이 아니다. 누른 줄은 pointerdown 에서 기억하고 pointerup 에서 판정한다.
  // 움직임은 화면 좌표로 잰다 — 앱에서는 끄는 동안 창이 커서를 따라와 창 안 좌표가 거의 변하지 않는다
  let press: { x: number; y: number; id: string | null; moved: boolean; resize: boolean } | null = null;
  let guardUntil = 0;
  let queued = false;
  /** 포인터가 상자의 어느 가장자리 위인지 — 크기 바꾸기를 받지 않거나 안쪽이면 null */
  function edgeAt(e: PointerEvent): NotifyEdge | null {
    const nw = root.firstElementChild;
    if (!host.resize || !nw) return null;
    const r = nw.getBoundingClientRect();
    const v = e.clientY - r.top < EDGE_PX ? 'n' : r.bottom - e.clientY < EDGE_PX ? 's' : '';
    const h = e.clientX - r.left < EDGE_PX ? 'w' : r.right - e.clientX < EDGE_PX ? 'e' : '';
    return ((v + h) || null) as NotifyEdge | null;
  }
  root.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    root.setPointerCapture(e.pointerId);
    const edge = edgeAt(e);
    if (edge) {
      press = { x: e.screenX, y: e.screenY, id: null, moved: true, resize: true };
      host.resize!.start(edge, e);
      return;
    }
    const id = (e.target as Element).closest('.row.go')?.getAttribute('data-id') ?? null;
    press = { x: e.screenX, y: e.screenY, id, moved: false, resize: false };
    host.dragStart(e);
  });
  let last: PointerEvent | null = null;
  root.addEventListener('pointermove', (e) => {
    if (!press) {
      // 가장자리 위에서는 크기 바꾸기 커서 — 줄의 커서보다 앞선다(notify.css [data-nw-edge])
      const edge = edgeAt(e);
      if (edge) root.dataset.nwEdge = edge;
      else delete root.dataset.nwEdge;
      return;
    }
    if (!press.moved) {
      if (Math.hypot(e.screenX - press.x, e.screenY - press.y) < DRAG_PX) return;
      press.moved = true;
    }
    last = e;
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      if (!press || !last) return;
      if (press.resize) host.resize!.move(last);
      else host.dragMove(last);
    });
  });
  root.addEventListener('pointerleave', () => { if (!press) delete root.dataset.nwEdge; });
  const endDrag = (): typeof press => {
    const p = press;
    if (!p) return null;
    press = null;
    if (p.resize) host.resize!.end();
    else host.dragEnd();
    return p;
  };
  root.addEventListener('pointerup', () => {
    const p = endDrag();
    if (!p || p.moved || !p.id || Date.now() < guardUntil) return;
    const it = take(p.id);
    if (!it) return;
    guardUntil = Date.now() + GO_GUARD_MS;
    host.go(it);
  });
  root.addEventListener('pointercancel', () => void endDrag());
  root.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    host.menu(e);
  });
  // 휠 클릭으로 줄 지우기 — mousedown 의 기본 동작(자동 스크롤)은 막는다
  root.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
  root.addEventListener('auxclick', (e) => {
    if (e.button === 1) take((e.target as Element).closest('.row')?.getAttribute('data-id'));
  });

  render();
  return {
    add(it) {
      remove((x) => x.key !== it.key);
      items.unshift(it);
      for (const old of items.splice(maxRows())) expires.delete(old.id);
      if (it.ttl) expires.set(it.id, Date.now() + it.ttl);
      render();
      playBox(look.effects, dotHex(it.color));
      const first = root.querySelector('.row');
      if (first) playRows(look.rowEffects, [first]);
      scheduleRepeat();
    },
    drop(d) {
      if (remove((x) => x.key !== d.key)) render();
    },
    clear() {
      if (remove(() => false)) render();
    },
    look(l) {
      // 효과 설정만 바뀌면 다시 그리지 않는다 — 돌던 효과가 끊기지 않게
      const redraw = l.opacity !== look.opacity || l.density !== look.density;
      look = l;
      if (redraw) render();
      scheduleRepeat();
    },
    layout(l) {
      if (l.width === layout.width && l.height === layout.height && l.form === layout.form && l.font === layout.font) return;
      layout = l;
      for (const old of items.splice(maxRows())) expires.delete(old.id);
      render();
    },
    play(fx, rowFx, allRows) {
      if (items.length === 0) return;
      playBox(fx, dotHex(items[0].color));
      playRows(rowFx, allRows ? [...root.querySelectorAll('.row')] : [root.querySelector('.row')!]);
    },
  };
}
