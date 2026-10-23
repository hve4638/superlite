/**
 * 플러그인 화면 안 srcdoc iframe 의 우선 키 전달 (ticket plugin-srcdoc-frame-keys — harness slcode-card-shortcuts-lost, 형식 ws docs/decision/key-forwarding.md).
 * 플러그인이 만든 주소 없는 iframe(srcdoc)은 relay /svc 를 거치지 않아 전달 스크립트가 들어가지 않는다. 플러그인이 그 iframe 에
 * srcdoc 을 넣으면 앱이 그 앞에 스크립트를 끼운다 — 기존 방식 카드는 PluginView 가 플러그인에 건넨 요소에서(guardFrameKeys), 새 방식
 * 카드는 sandbox 부트가 자기 문서의 srcdoc setter 에서(FRAME_KEYS_BOOT). 플러그인은 이 일을 모른다. 둘 다 iframe 이 로드되기 전에 바꾸므로
 * 한 번만 로드된다.
 * 주소(src)로 띄운 iframe 은 손댈 수 없다 — /svc 주소는 relay 가 넣는다.
 */

/** 넣는 스크립트 — /svc 의 KEYS_SCRIPT(svc.rs)와 같은 일에, 부모가 {t:'keys', chords, codeKeys} 를 보내면 목록을 바꾸는 것을 더했다 */
export const FRAME_KEYS_SCRIPT = `(function(){var s=document.currentScript,o=null;try{o=JSON.parse(s.getAttribute('data-superlite-keys'))}catch(e){}s.remove();if(!o||!Array.isArray(o.chords)||parent===window)return;var c,k;function set(x){c={};k=x.codeKeys||{};for(var i=0;i<x.chords.length;i++)c[x.chords[i]]=1}set(o);addEventListener('message',function(e){var d=e.data;if(e.source===parent&&d&&d.t==='keys'&&Array.isArray(d.chords))set(d)});addEventListener('keydown',function(e){var p=[];if(e.ctrlKey)p.push('ctrl');if(e.shiftKey)p.push('shift');if(e.altKey)p.push('alt');if(e.metaKey)p.push('meta');var n=k[e.code]||String(e.key).toLowerCase();if(['control','shift','alt','meta'].indexOf(n)<0)p.push(n);if(!c[p.join('+')])return;e.preventDefault();e.stopImmediatePropagation();parent.postMessage({t:'key',key:e.key,code:e.code,ctrlKey:e.ctrlKey,shiftKey:e.shiftKey,altKey:e.altKey,metaKey:e.metaKey},'*')},true)})()`;

export interface FrameKeys {
  chords: string[];
  codeKeys: Record<string, string>;
}

const attr = (s: string): string => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** html 에 전달 스크립트를 넣는다 — 자리는 relay inject_keys 와 같다(<head> 뒤, 없으면 <html> 뒤, 없으면 doctype 뒤, 없으면 맨 앞).
 *  doctype 앞에 넣으면 문서가 quirks 모드가 된다 */
export function injectFrameKeys(html: string, keys: FrameKeys): string {
  const tag = `<script data-superlite-keys="${attr(JSON.stringify(keys))}">${FRAME_KEYS_SCRIPT}</script>`;
  const m = /<head(\s[^>]*)?>/i.exec(html) ?? /<html(\s[^>]*)?>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
  const at = m === null ? 0 : m.index + m[0].length;
  return html.slice(0, at) + tag + html.slice(at);
}

/** 기존 방식 화면 — 플러그인 코드가 앱 창에서 돌아 srcdoc setter 를 전역으로 바꿀 수 없다(앱 자신의 iframe 에도 걸린다). 플러그인에 건네는
 *  요소 el 에 자식을 붙이는 메서드만 이 인스턴스에서 감싸, 붙기 전(아직 로드 전)의 하위 iframe srcdoc 을 바꾼다. 이미 붙은 iframe 의
 *  srcdoc 을 바꾸면 Chrome 에서 두 번 로드되고 뒤 문서가 그려지지 않았다 — 그래서 붙은 뒤의 변화(MutationObserver)는 보지 않는다.
 *  el 아래 이미 붙은 요소에 나중에 넣는 iframe 은 대상 밖이다 */
export function guardFrameKeys(el: HTMLElement, keys: () => FrameKeys): void {
  const fix = (n: unknown): void => {
    if (!(n instanceof Element || n instanceof DocumentFragment)) return;
    const fs = n instanceof HTMLIFrameElement ? [n] : n.querySelectorAll('iframe');
    for (const f of fs) {
      const h = f.getAttribute('srcdoc');
      if (h !== null && !h.includes('data-superlite-keys')) f.setAttribute('srcdoc', injectFrameKeys(h, keys()));
    }
  };
  const wrap = <K extends 'appendChild' | 'insertBefore' | 'append' | 'prepend' | 'replaceChildren'>(k: K): void => {
    const orig = el[k] as (...a: unknown[]) => unknown;
    (el as unknown as Record<string, unknown>)[k] = function (this: HTMLElement, ...a: unknown[]) {
      a.forEach(fix);
      return orig.apply(this, a);
    };
  };
  for (const k of ['appendChild', 'insertBefore', 'append', 'prepend', 'replaceChildren'] as const) wrap(k);
}

/** sandbox 부트(pluginFrame.ts BOOT)에 넣는 같은 감시 — 부트는 문자열이라 위 두 함수를 JS 로 한 번 더 적는다.
 *  hookFrameKeys(() => keys) 꼴로 부른다 */
export const FRAME_KEYS_BOOT = String.raw`
  const FRAME_KEYS_SCRIPT = ${JSON.stringify(FRAME_KEYS_SCRIPT)};
  const injectFrameKeys = (html, keys) => {
    const a = JSON.stringify(keys).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
    const tag = '<script data-superlite-keys="' + a + '">' + FRAME_KEYS_SCRIPT + '</scr' + 'ipt>';
    const m = /<head(\s[^>]*)?>/i.exec(html) || /<html(\s[^>]*)?>/i.exec(html) || /<!doctype[^>]*>/i.exec(html);
    const at = m === null ? 0 : m.index + m[0].length;
    return html.slice(0, at) + tag + html.slice(at);
  };
  // sandbox 문서 안의 iframe 은 모두 플러그인 것이다 — srcdoc 을 넣는 순간(속성 setter·setAttribute)에 바꿔 첫 문서부터 스크립트가 든다.
  // 이미 그려진 iframe 의 srcdoc 을 나중에 바꾸면 Chrome 에서 두 번 로드되고 뒤 문서가 그려지지 않았다 (기존 방식 실측)
  const hookFrameKeys = (keys) => {
    const mark = (v) => { const h = String(v); return h.includes('data-superlite-keys') ? h : injectFrameKeys(h, keys()); };
    const d = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'srcdoc');
    Object.defineProperty(HTMLIFrameElement.prototype, 'srcdoc', { configurable: true, enumerable: d.enumerable, get: d.get, set(v) { d.set.call(this, mark(v)); } });
    const sa = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (n, v) { return sa.call(this, n, this instanceof HTMLIFrameElement && String(n).toLowerCase() === 'srcdoc' ? mark(v) : v); };
  };
`;
