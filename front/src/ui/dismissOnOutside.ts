import { onBeforeUnmount, watch, type Ref } from 'vue';
import { deepActive } from './editor/hiddenFrameFocus';
import { nativePresses } from './editor/nativePreview';

/**
 * 항목 위로 뜨는 팝오버 — 바깥 클릭·Escape 로 닫는다.
 * iframe(URL 탭·HTML 미리보기·플러그인 카드) 안의 누름은 창에 mousedown 이 오지 않아, 창 blur 때 포커스가 iframe 으로 갔으면 닫는다.
 * 다른 앱·창으로 간 blur 에는 닫지 않는다 (사용자 결정 2026-11-26). 자식 웹뷰(nativeBrowserTab)는 페이지 누름 신호로 닫는다
 */
export function dismissOnOutside(open: Ref<boolean>, item: Ref<HTMLElement | null>): void {
  const onOutside = (e: MouseEvent): void => {
    if (!item.value?.contains(e.target as Node)) open.value = false;
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') open.value = false;
  };
  const onBlur = (): void => {
    if (deepActive() instanceof HTMLIFrameElement) open.value = false;
  };
  const stop = (): void => {
    window.removeEventListener('mousedown', onOutside, true);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('blur', onBlur);
  };
  watch(open, (on) => {
    if (on) {
      window.addEventListener('mousedown', onOutside, true);
      window.addEventListener('keydown', onKey, true);
      window.addEventListener('blur', onBlur);
    } else stop();
  });
  watch(nativePresses, () => { open.value = false; });
  onBeforeUnmount(stop);
}
