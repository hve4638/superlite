/**
 * 알림 상자 (ticket topmost-notify-window) — 항목 목록과 그 조작. 데스크톱 앱은 항상 위 알림 창 페이지(notify/main)가, 웹은 본 창 안의
 * 겹침 층(ui/NotifyOverlay)이 같은 상자를 쓴다. 상자는 자리를 모른다 — 끌기·우클릭·가기는 쓰는 쪽(host)이 처리한다.
 * 줄 휠 클릭은 지우기, 올린 줄에만 보이는 끝 체크는 가기. 새 항목은 상자 안쪽 빛 E6-35, 비면 W1(흐린 로고 한 줄).
 * 같은 key 의 줄은 덮어쓰고, ttl 이 지난 줄은 저절로 사라진다 — 포인터가 상자 위에 있는 동안은 기다린다 (ticket topmost-notify-window-usage).
 * 숨겼던 상자를 다시 보이면 비운다 — 다시 띄운 상자는 그 뒤의 알림만 담는다 (ticket notify-options).
 */
import './notify.css';
import { dotHex, type NotifyDrop, type NotifyItem, type NotifyLook } from './shared';

export interface NotifyBoxHost {
  /** 왼쪽 단추로 상자(단추 밖)를 눌렀다 — 끌기 시작. 포인터는 상자가 잡는다 */
  dragStart(e: PointerEvent): void;
  /** 끄는 중 — 프레임마다 한 번 */
  dragMove(e: PointerEvent): void;
  dragEnd(): void;
  /** 우클릭 — "숨기기" 메뉴 */
  menu(e: MouseEvent): void;
  /** 가기 — 상자에서는 이미 빠졌다 */
  go(it: NotifyItem): void;
}

/** 쌓아 두는 줄 수 — 넘치면 오래된 것부터 버린다(상자가 화면 밖으로 자라지 않게) */
const MAX_ROWS = 6;

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}
const CHECK = '<svg viewBox="0 0 12 12" width="12" height="12"><path d="M2.5 6.5l2.5 2.5 4.5-5" fill="none" stroke="currentColor" ' +
  'stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
function row(it: NotifyItem): string {
  return `<div class="row" data-id="${esc(it.id)}"><span class="dot" style="background: ${dotHex(it.color)}"></span>` +
    `<div class="txt"><div class="t1">${esc(it.message)}</div><div class="t2">${esc(it.title)}</div></div>` +
    (it.go ? `<button class="go" data-go="${esc(it.id)}" title="가기">${CHECK}</button>` : '') + '</div>';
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
}

/** root 안에 상자를 그리고 조작을 건다 */
export function mountNotifyBox(root: HTMLElement, host: NotifyBoxHost): NotifyBox {
  const items: NotifyItem[] = [];
  /** 항목 id → 사라질 시각 (ttl 이 있는 것만) */
  const expires = new Map<string, number>();
  let look: NotifyLook = { opacity: 80, width: 280, density: 'normal' };

  /** glow = 새 항목의 점 색(hex) — 상자를 새로 그리므로 안쪽 빛 애니메이션이 처음부터 돈다 */
  function render(glow?: string): void {
    const style = `--nw-a: ${look.opacity / 100}; --nw-w: ${look.width}px${glow ? `; --k: ${glow}` : ''}`;
    const cls = `nw ${look.density}${items.length ? '' : ' empty'}${glow ? ' glow' : ''}`;
    root.innerHTML = `<div class="${cls}" style="${style}">${items.length ? items.map(row).join('') : LOGO}</div>`;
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
    if (hovered || expires.size === 0) return;
    const now = Date.now();
    if (remove((it) => (expires.get(it.id) ?? Infinity) > now)) render();
  }, 1000);

  let dragging = false;
  let queued = false;
  root.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || (e.target as Element).closest('button')) return;
    root.setPointerCapture(e.pointerId);
    dragging = true;
    host.dragStart(e);
  });
  let last: PointerEvent | null = null;
  root.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    last = e;
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      if (dragging && last) host.dragMove(last);
    });
  });
  const endDrag = (): void => {
    if (!dragging) return;
    dragging = false;
    host.dragEnd();
  };
  root.addEventListener('pointerup', endDrag);
  root.addEventListener('pointercancel', endDrag);
  root.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    host.menu(e);
  });
  root.addEventListener('click', (e) => {
    const it = take((e.target as Element).closest('button')?.getAttribute('data-go'));
    if (it) host.go(it);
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
      for (const old of items.splice(MAX_ROWS)) expires.delete(old.id);
      if (it.ttl) expires.set(it.id, Date.now() + it.ttl);
      render(dotHex(it.color));
    },
    drop(d) {
      if (remove((x) => x.key !== d.key)) render();
    },
    clear() {
      if (remove(() => false)) render();
    },
    look(l) {
      look = l;
      render();
    },
  };
}
