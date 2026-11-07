import { onBeforeUnmount, watch, type Ref } from 'vue';

/** 항목 위로 뜨는 팝오버 — 바깥 클릭·Escape 로 닫는다 */
export function dismissOnOutside(open: Ref<boolean>, item: Ref<HTMLElement | null>): void {
  const onOutside = (e: MouseEvent): void => {
    if (!item.value?.contains(e.target as Node)) open.value = false;
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') open.value = false;
  };
  const stop = (): void => {
    window.removeEventListener('mousedown', onOutside, true);
    window.removeEventListener('keydown', onKey, true);
  };
  watch(open, (on) => {
    if (on) {
      window.addEventListener('mousedown', onOutside, true);
      window.addEventListener('keydown', onKey, true);
    } else stop();
  });
  onBeforeUnmount(stop);
}
