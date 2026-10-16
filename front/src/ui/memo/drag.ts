/**
 * 메모 탭·묶음 끌기 (ticket sticky-memo) — 포인터 이벤트. 놓는 자리는 data-memo-drop(묶음 머리)을
 * elementsFromPoint 로 찾는다. 유령(memo-ghost)은 MemoLayer 가 그린다.
 */
import { reactive } from 'vue';

export const memoDrag = reactive({ active: false, x: 0, y: 0, label: '', over: '' });

/** 포인터 아래의 다른 묶음 머리 — 없으면 '' */
export function dropFrameAt(x: number, y: number, self: string): string {
  for (const el of document.elementsFromPoint(x, y)) {
    const head = (el as HTMLElement).closest?.('[data-memo-drop]') as HTMLElement | null;
    if (head && head.dataset.memoDrop !== self) return head.dataset.memoDrop!;
  }
  return '';
}

/** 4px 넘게 움직이면 끌기 — onMove 는 매 이동, onDrop 은 놓을 때(끌기가 시작된 경우만). 끌기 없이 떼면 onClick */
export function startDrag(
  e: PointerEvent,
  opt: { label: string; from: string; ghost: boolean; onMove?: (dx: number, dy: number) => void; onDrop?: (e: PointerEvent) => void; onClick?: () => void },
): void {
  if (e.button !== 0) return;
  const sx = e.clientX;
  const sy = e.clientY;
  let dragging = false;
  const move = (ev: PointerEvent) => {
    const dx = ev.clientX - sx;
    const dy = ev.clientY - sy;
    if (!dragging && Math.hypot(dx, dy) < 4) return;
    if (!dragging) {
      dragging = true;
      memoDrag.active = opt.ghost;
      memoDrag.label = opt.label;
    }
    memoDrag.x = ev.clientX;
    memoDrag.y = ev.clientY;
    memoDrag.over = opt.from ? dropFrameAt(ev.clientX, ev.clientY, opt.from) : '';
    opt.onMove?.(dx, dy);
  };
  const up = (ev: PointerEvent) => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    memoDrag.active = false;
    memoDrag.over = '';
    if (dragging) opt.onDrop?.(ev);
    else opt.onClick?.();
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}
