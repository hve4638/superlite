/**
 * 보이지 않는 iframe 이 포커스를 쥐지 못하게 한다 (ticket session-switch-terminal-focus).
 * WebView2 실기: slcode 카드에서 작업하다 세션 탭을 옮기면 새 세션의 터미널·편집기가 포커스를 받고 6ms 뒤 배경 세션(v-show 로 숨음)의
 * 카드 iframe 이 포커스를 다시 가져가, 치는 키가 보이지 않는 카드로 갔다. 웹(Chromium)에서는 그 되가져감이 일어나지 않는다.
 * 포커스가 창 문서에서 iframe 으로 넘어갔는데 그 iframe 이 보이지 않으면 직전에 포커스를 가졌던 보이는 자리로 되돌리고, 그런 자리가
 * 없으면 iframe 에서 빼기만 한다(창 단축키는 다시 받는다). 다른 창·다른 앱으로 간 것(document.hasFocus() false)은 건드리지 않는다.
 */

/** 마지막으로 포커스를 가졌던 보이는 자리 — 창 문서의 요소 또는 보이는 iframe */
let last: HTMLElement | null = null;

const visible = (el: Element): boolean => el.isConnected && el.getClientRects().length > 0;

/** Shadow DOM(기존 방식 PluginView) 안까지 내려간 포커스 요소 */
export function deepActive(): Element | null {
  let ae = document.activeElement;
  while (ae?.shadowRoot?.activeElement) ae = ae.shadowRoot.activeElement;
  return ae;
}

document.addEventListener(
  'focusin',
  (e) => {
    if (e.target instanceof HTMLElement && !(e.target instanceof HTMLIFrameElement)) last = e.target;
  },
  true,
);

// 창 문서가 포커스를 잃은 직후 — activeElement 가 새 자리를 가리킨 뒤에 본다
window.addEventListener('blur', () =>
  setTimeout(() => {
    if (!document.hasFocus()) return;
    const ae = deepActive();
    if (!(ae instanceof HTMLIFrameElement)) return;
    if (visible(ae)) {
      last = ae;
      return;
    }
    if (last !== null && last !== ae && visible(last)) last.focus({ preventScroll: true });
    else ae.blur();
  }),
);
