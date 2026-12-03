/**
 * 플러그인 sandbox iframe (ticket plugin-main-renderer 3단계, 사용자 확정 2026-10-16) — 새 방식 플러그인의 renderer·화면 코드를
 * `sandbox="allow-scripts"` iframe(srcdoc, allow-same-origin 없음 → 출처 null)에서 돌린다. 그 안의 코드는 창의 변수·세션 연결·
 * relay·Tauri 에 닿지 못하고, 창과는 MessagePort 하나로만 주고받는다. 창은 메시지마다 검사한다 — 부를 수 있는 것은 FrameSpec.calls 에
 * 적은 경로와 이 iframe 에 돌려준 handle 의 메서드뿐이다.
 *
 * 순서: iframe 이 부트 스크립트(BOOT)를 실행하면 창이 load 때 init{kind, entry, code, paths, values, css, chords, priority, codeKeys}와 포트를
 * 넘긴다. iframe 은 DOM 에서 옮겨지면 다시 로드된다(탭 순서 바꾸기 등) — 화면은 새 문서에 다시 잇고(mount 를 다시), renderer 는 숨은
 * 자리에서 옮겨지지 않으므로 다시 로드되면(플러그인이 스스로 옮김) 끝낸다. 부트는 code(창이 플러그인 폴더에서 대신 읽은 진입 파일 — 번들된 ESM 한 파일)를 blob URL 로 import 해 renderer 는
 * activate(api), 화면은 mount(root, ctx) 를 부르고 ready·fail 로 답한다. api·ctx 는 paths 의 함수(부르면 call{p, a} — 늘 Promise)와
 * values(folder.path·slot·tabId 등)로 부트가 짓는다.
 *
 * 함수 주고받기: iframe → 창 인자의 함수는 {$f: n} 이 되고 창은 그것을 부르면 fn{f, a} 를 보내는 함수로 바꾼다(답은 fnret). 창 → iframe
 * 반환값이 함수거나 메서드를 가진 객체(ServiceConnection·해제 함수 등)면 handle {$h, fn | m(메서드 이름), v(나머지 값)} 로 넘기고
 * iframe 은 call{h, m, a} 로 부른다.
 *
 * iframe 이 사라지면(stop·이동·창이 자리를 지움) 그 iframe 에 준 해제 함수(구독)를 부르고 연결(connect·open)을 닫는다.
 *
 * 키: 우선 키(priority)는 부트가 window 의 capture 단계에서 플러그인보다 먼저 받아 iframe 안 기본 동작과 전파를 막고
 * key{key, code, ctrlKey, shiftKey, altKey, metaKey}(KeyboardEvent 와 같은 이름)를 보낸다 (ticket plugin-sandbox-priority-keys). 나머지 창의
 * 단축키(chords)는 버블 단계에서 보고, 플러그인이 preventDefault 하지 않았을 때만 같은 꼴로 보낸다. 안에 든 iframe(서비스 웹)이 parent 로 보낸
 * 같은 꼴의 key 메시지({t: 'key', …})도 이 문서의 자손에서 온 것이면 같은 규칙으로 넘긴다 — 중첩 문서는 늘 parent 로 보내면 된다
 * (maintain ticket plugin-focus-shortcuts-lost 의 /svc 주입 스크립트와 같은 형식). init 에 우선 키(priority)가 오면 플러그인이 만드는
 * srcdoc iframe 에 전달 스크립트를 넣는다 (frameKeys.ts, ticket plugin-srcdoc-frame-keys). 포커스: iframe 창이 focus 를 얻으면 focus.
 * 누름: 부트가 window capture 단계에서 pointerdown 을 받으면 down — 출처 없는 iframe 안의 누름은 창에 mousedown 이 오지 않는다.
 * 포커스와 달리 사람의 누름에서만 생겨 플로팅 사이드바를 접는 데 쓴다 (ticket floating-sidebar-plugin-click-dismiss).
 * 떠 있는 창(init 의 float — ticket plugin-card-hover-popup): 부트가 mousedown 의 기본 동작을 capture 단계에서 막아 누름이 키보드 포커스를
 * 옮기지 않는다 (click 은 그대로 — Chromium 실측 2026-11-09, 터미널에 계속 입력된다). 루트는 내용 크기(max-content, 너비 상한은 창이 준
 * max)이고 그 크기가 바뀔 때마다 size{w, h} 를 보낸다 — 창이 iframe 을 그 크기에 맞추고, 잘리면 문서가 스크롤한다. 눌러 4px 넘게 끌면
 * 그때 drag{x, y, sx, sy}(문서 기준 좌표) 한 번, 놓으면 drop 을 보내고(그 사이의 움직임은 창이 깐 막이 받는다), 끈 누름의 click 은
 * 플러그인에 가지 않게 막는다. 커서가 문서에 들어오고 나가면 hover{on} (창은 출처 없는 iframe 위의 커서를 :hover 로 알 수 없다 — ticket card-corner-placement).
 * 테마: 만들 때 창의 CSS 사용자 변수(--vscode-* 등)를 :root 로, 본문 글꼴을 body 로 넘긴다 — 앱에 실행 중 테마 바꾸기가 없어 다시
 * 넘기지 않는다.
 */

import { FRAME_KEYS_BOOT } from './frameKeys';

/** 창이 받는 키 — 이름은 KeyboardEvent 와 같다 */
export interface FrameKey {
  key: string;
  code: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

type Fn = (...args: unknown[]) => unknown;

export interface FrameSpec {
  kind: 'renderer' | 'view';
  /** 진입 파일 이름 (오류 문장용) */
  entry: string;
  code: string;
  /** 부를 수 있는 경로 → 창 쪽 구현. 이 밖의 경로는 거부 */
  calls: Map<string, Fn>;
  /** 그대로 넘기는 값 — api·ctx 의 함수가 아닌 멤버. 문서를 이을 때마다 다시 읽는다 (다시 로드된 화면은 그때의 state) */
  values: () => Record<string, unknown>;
  chords: string[];
  /** 우선 키 — 플러그인보다 먼저 창으로 넘기고, 이 문서 안 srcdoc iframe 에도 전달 스크립트로 넣는다 (frameKeys.ts). 없으면 둘 다 하지 않는다 */
  priority?: string[];
  codeKeys: Record<string, string>;
  onKey?(k: FrameKey): void;
  onFocus?(): void;
  /** 화면 안을 눌렀다 */
  onDown?(): void;
  /** 떠 있는 창 — 내용 크기가 바뀌었다 (루트의 너비·높이, px) */
  onSize?(w: number, h: number): void;
  /** 떠 있는 창 — 사용자가 끌고 있다. x·y 는 창(window) 좌표, from 은 끌기의 첫 알림에만 오는 누른 자리 */
  onDrag?(x: number, y: number, from?: { x: number; y: number }): void;
  /** 떠 있는 창 — 끌기를 놓았다 */
  onDrop?(): void;
  /** 떠 있는 창 — 커서가 문서에 들어왔다(true)·나갔다(false) */
  onHover?(on: boolean): void;
}

// 부트 — iframe 안에서 돈다. 번들러가 손대지 않게 문자열로 둔다 (함수의 toString 은 개발 서버의 import 변환이 섞일 수 있다)
const BOOT = String.raw`
(() => {
  let port = null, kind = '', mod = null, seq = 0, fseq = 0, chords = new Set(), priority = new Set(), codeKeys = {};
  const waits = new Map(), fns = new Map();
  const root = document.getElementById('root');
${FRAME_KEYS_BOOT}
  const errText = (e) => (e instanceof Error ? e.message : String(e));
  const enc = (v, d) => {
    if (typeof v === 'function') { fns.set(++fseq, v); return { $f: fseq }; }
    if (v === null || typeof v !== 'object' || (d || 0) > 8) return v;
    if (Array.isArray(v)) return v.map((x) => enc(x, (d || 0) + 1));
    if (Object.getPrototypeOf(v) !== Object.prototype) return v;
    const o = {};
    for (const k of Object.keys(v)) o[k] = enc(v[k], (d || 0) + 1);
    return o;
  };
  const send = (m) => new Promise((ok, no) => { const id = ++seq; waits.set(id, { ok, no }); port.postMessage(Object.assign({}, m, { t: 'call', id })); });
  // 해제 함수를 돌려주는 등록은 바로 함수를 준다 — 창의 답(해제 handle)을 기다렸다가 부른다
  const SUBS = new Set(['on', 'onMessage', 'onData', 'onClose', 'onChange', 'onOutside', 'expose']);
  const ret = (name, p) => {
    if (!SUBS.has(name)) return p;
    p.catch((e) => console.error(name + ': ' + errText(e)));
    return () => { p.then((off) => typeof off === 'function' && off(), () => {}); };
  };
  const dec = (v) => {
    if (v === null || typeof v !== 'object' || typeof v.$h !== 'number') return v;
    const h = v.$h;
    if (v.fn) return (...a) => send({ h, a: enc(a) }).then(dec);
    const o = Object.assign({}, v.v);
    for (const m of v.m) o[m] = (...a) => ret(m, send({ h, m, a: enc(a) }).then(dec));
    return o;
  };
  const build = (paths, values) => {
    const api = values;
    for (const p of paths) {
      const ks = p.split('.'), last = ks.pop();
      let o = api;
      for (const k of ks) o = o[k] || (o[k] = {});
      o[last] = (...a) => ret(last, send({ p, a: enc(a) }).then(dec));
    }
    // 사건 필터의 pred 는 창이 동기로 부르므로 넘기지 않고 여기서 거른다
    const on = api.events && api.events.on;
    if (on) api.events.on = (f, h) => {
      if (!f || typeof f.pred !== 'function') return on(f, h);
      const { pred, ...rest } = f;
      return on(rest, (ev) => { if (!Array.isArray(ev)) return pred(ev) ? h(ev) : undefined; const kept = ev.filter(pred); if (kept.length) h(kept); });
    };
    return api;
  };
  const chordOf = (e) => {
    const parts = [];
    if (e.ctrlKey) parts.push('ctrl');
    if (e.shiftKey) parts.push('shift');
    if (e.altKey) parts.push('alt');
    if (e.metaKey) parts.push('meta');
    const key = codeKeys[e.code] || e.key.toLowerCase();
    if (!['control', 'shift', 'alt', 'meta'].includes(key)) parts.push(key);
    return parts.join('+');
  };
  const sendKey = (e) => port.postMessage({ t: 'key', key: e.key, code: e.code, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey });
  // 우선 키는 플러그인보다 먼저 — window 의 capture 리스너 중 부트 것이 가장 먼저 붙어(플러그인 코드는 init 뒤에 돈다) 맨 앞에서 받는다
  addEventListener('keydown', (e) => {
    if (port === null || !priority.has(chordOf(e))) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    sendKey(e);
  }, true);
  addEventListener('keydown', (e) => {
    if (port === null || e.defaultPrevented || !chords.has(chordOf(e))) return;
    e.preventDefault();
    sendKey(e);
  });
  // 안에 든 iframe(서비스 웹 등)이 parent 로 보낸 키도 같은 규칙으로 넘긴다 — 이 문서의 자손에서 온 것만
  addEventListener('message', (ev) => {
    const d = ev.data;
    // 키는 포커스를 가진 문서에서만 생긴다 — 포커스 없이 오는 것(배경의 페이지가 보낸 것)은 버린다
    if (port === null || !d || d.t !== 'key' || typeof d.key !== 'string' || ev.source === null || ev.source === window || !document.hasFocus()) return;
    let w = ev.source;
    while (w !== window) { if (w === w.parent) return; w = w.parent; }
    if (!chords.has(chordOf(d))) return;
    port.postMessage({ t: 'key', key: d.key, code: String(d.code), ctrlKey: d.ctrlKey === true, shiftKey: d.shiftKey === true, altKey: d.altKey === true, metaKey: d.metaKey === true });
  });
  addEventListener('focus', () => { if (port !== null) port.postMessage({ t: 'focus' }); });
  addEventListener('pointerdown', () => { if (port !== null) port.postMessage({ t: 'down' }); }, true);
  // 떠 있는 창: 누름이 포커스를 옮기지 않게 (init 전에도 — 첫 누름이 늦은 init 보다 앞설 수 있다), 내용 크기를 알린다
  let float = false;
  addEventListener('mousedown', (e) => { if (float) e.preventDefault(); }, true);
  // 떠 있는 창: 눌러 4px 넘게 끌면 drag{x, y, sx, sy}(이 문서 기준 좌표 — 창이 iframe 자리를 더한다) 한 번, 놓으면 drop. 끈 누름의
  // click 은 플러그인에 보내지 않는다 (ticket card-corner-placement). 그 뒤의 움직임·놓기는 창이 깐 막이 창 좌표로 받는다 — 포인터를
  // 잡지 않고 끄는 중의 움직임도 보내지 않는다. 잡으면 실제 마우스의 움직임이 막 대신 여기로 와서, 옮겨 가는 iframe 기준 좌표가 창이 받는
  // 때의 iframe 자리와 어긋나고 그 어긋남이 다음 자리에 되먹임되어 창이 떨리다 튄다 (ticket floats-drag-jitter, X 입력 실측 2026-11-11)
  let press = null, eat = false;
  addEventListener('pointerdown', (e) => {
    eat = false;
    press = float && port !== null && e.button === 0 && e.isPrimary ? { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false } : null;
  }, true);
  addEventListener('pointermove', (e) => {
    if (press === null || e.pointerId !== press.id) return;
    // 놓기가 창의 막에서 일어나 여기 pointerup 이 오지 않았다 — 끝난 것으로
    if (e.buttons === 0) { if (press.moved) port.postMessage({ t: 'drop' }); press = null; return; }
    if (press.moved) return;
    if (Math.hypot(e.clientX - press.x, e.clientY - press.y) < 4) return;
    press.moved = true;
    port.postMessage({ t: 'drag', x: e.clientX, y: e.clientY, sx: press.x, sy: press.y });
  }, true);
  const endPress = (e) => {
    if (press === null || e.pointerId !== press.id) return;
    if (press.moved) { eat = e.type === 'pointerup'; port.postMessage({ t: 'drop' }); }
    press = null;
  };
  addEventListener('pointerup', endPress, true);
  addEventListener('pointercancel', endPress, true);
  addEventListener('click', (e) => { if (!eat) return; eat = false; e.preventDefault(); e.stopImmediatePropagation(); }, true);
  // 커서가 이 문서에 들어오고 나감 — 창은 출처 없는 iframe 위의 커서를 :hover 로 알 수 없다 (줄이기 단추)
  document.documentElement.addEventListener('pointerenter', () => { if (float) port.postMessage({ t: 'hover', on: true }); });
  document.documentElement.addEventListener('pointerleave', () => { if (float) port.postMessage({ t: 'hover', on: false }); });
  const floatMax = (w) => { root.style.maxWidth = w + 'px'; };
  const startFloat = (max) => {
    float = true;
    document.documentElement.classList.add('float');
    floatMax(max);
    new ResizeObserver(() => {
      const r = root.getBoundingClientRect();
      port.postMessage({ t: 'size', w: Math.ceil(r.width), h: Math.ceil(r.height) });
    }).observe(root);
  };
  const onMsg = async (m) => {
    if (m.t === 'ret') {
      const w = waits.get(m.id);
      if (!w) return;
      waits.delete(m.id);
      if (m.e !== undefined) w.no(Object.assign(new Error(m.e), m.c === undefined ? {} : { code: m.c })); else w.ok(m.v);
    } else if (m.t === 'fn') {
      try {
        const f = fns.get(m.f);
        if (!f) throw new Error('callback is gone');
        const v = await f(...m.a);
        port.postMessage({ t: 'fnret', id: m.id, v: v === undefined ? null : v });
      } catch (e) {
        port.postMessage({ t: 'fnret', id: m.id, e: errText(e) });
      }
    } else if (m.t === 'max') {
      floatMax(m.w);
    } else if (m.t === 'stop') {
      try {
        if (kind === 'renderer') await (mod && mod.deactivate && mod.deactivate());
        else await (mod && mod.unmount && mod.unmount(root));
      } catch (e) {
        console.error(errText(e));
      }
      port.postMessage({ t: 'fnret', id: m.id, v: null });
    }
  };
  addEventListener('message', async function first(ev) {
    const d = ev.data;
    if (ev.source !== parent || port !== null || !d || d.t !== 'init' || !ev.ports[0]) return;
    removeEventListener('message', first);
    port = ev.ports[0];
    port.onmessage = (e) => { onMsg(e.data); };
    kind = d.kind;
    chords = new Set(d.chords);
    priority = new Set(Array.isArray(d.priority) ? d.priority : []);
    codeKeys = d.codeKeys;
    if (typeof d.float === 'number') startFloat(d.float);
    // 플러그인이 만드는 srcdoc iframe 에 우선 키 전달 스크립트를 넣는다 — mount 전에 지켜보기 시작한다
    if (Array.isArray(d.priority)) { const fk = { chords: d.priority, codeKeys: d.codeKeys }; hookFrameKeys(() => fk); }
    document.getElementById('theme').textContent = d.css;
    try {
      mod = await import(URL.createObjectURL(new Blob([d.code], { type: 'text/javascript' })));
      const api = build(d.paths, d.values);
      const fn = kind === 'renderer' ? 'activate' : 'mount';
      if (typeof mod[fn] !== 'function') throw new Error(d.entry + ' has no "' + fn + '" export');
      await (kind === 'renderer' ? mod.activate(api) : mod.mount(root, api));
      port.postMessage({ t: 'ready' });
    } catch (e) {
      port.postMessage({ t: 'fail', e: errText(e) });
    }
  });
})();
`;

const SRCDOC = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;overflow:hidden}
body{color:var(--vscode-editor-foreground);background:transparent}
#root{height:100%;overflow:auto;box-sizing:border-box}
html.float,html.float body{height:auto;overflow-x:hidden;overflow-y:auto}
html.float #root{display:inline-block;vertical-align:top;height:auto;width:max-content;overflow:visible}
</style><style id="theme"></style></head><body><div id="root"></div><script>${BOOT}</script></body></html>`;

let themeCache: string | null = null;
let themeScheme = 'normal';
/** 창의 CSS 사용자 변수 (계산값 — var() 는 풀려 있다)와 color-scheme(다르면 Chrome 이 다른 출처 iframe 을 불투명 배경으로 칠한다), 본문
 *  글꼴 (앱은 글꼴을 변수가 아니라 body 에 둔다) */
function themeCss(): string {
  if (themeCache !== null) return themeCache;
  const cs = getComputedStyle(document.documentElement);
  const parts: string[] = [];
  for (let i = 0; i < cs.length; i++) {
    const n = cs[i];
    if (n.startsWith('--')) parts.push(`${n}:${cs.getPropertyValue(n)}`);
  }
  const body = getComputedStyle(document.body);
  themeScheme = cs.colorScheme || 'normal';
  themeCache = `:root{color-scheme:${themeScheme};${parts.join(';')}}body{font-family:${body.fontFamily};font-size:${body.fontSize}}`;
  return themeCache;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** 오류의 code (BACKEND_DISCONNECTED) — 문구와 함께 iframe 으로 넘겨 부트가 Error.code 로 다시 붙인다 */
const errCode = (e: unknown): string | undefined => {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === 'string' ? c : undefined;
};

/** 함수 값을 가진 이름 (프로토타입 포함, constructor 제외) */
function methodNames(o: object): string[] {
  const out = new Set<string>();
  for (let p: object | null = o; p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p) as object | null) {
    for (const k of Object.getOwnPropertyNames(p)) {
      if (k === 'constructor') continue;
      const d = Object.getOwnPropertyDescriptor(p, k);
      if (d !== undefined && typeof d.value === 'function') out.add(k);
    }
  }
  return [...out];
}

interface Handle {
  target: unknown;
  /** 객체 handle 이 허용하는 메서드 — 함수 handle 은 null */
  methods: Set<string> | null;
  /** iframe 이 사라질 때 — off 는 해제 함수를 부르고, conn 은 close */
  cleanup: 'off' | 'conn' | null;
}

/** 해제 함수를 돌려주는 등록 (부트의 SUBS 와 같다) */
const OFFS = new Set(['on', 'onMessage', 'onData', 'onClose', 'onChange', 'onOutside', 'expose']);
/** 연결(close 로 닫는다)을 돌려주는 것 */
const CONNS = new Set(['connect', 'open']);

export class PluginFrame {
  readonly el: HTMLIFrameElement;
  /** activate·mount 가 끝나면 풀리고, 실패하면 그 사유로 거부 */
  readonly ready: Promise<void>;
  /** iframe 이 사라지면 풀린다 */
  readonly gone: Promise<void>;
  private ended!: () => void;
  private port: MessagePort | null = null;
  private dead = false;
  /** 문서 세대 — 다시 로드되면 올라간다. 지난 세대의 호출 결과·콜백은 새 문서로 가지 않는다 */
  private gen = 0;
  private handles = new Map<number, Handle>();
  private hseq = 0;
  private waits = new Map<number, { ok: (v: unknown) => void; no: (e: Error) => void }>();
  private seq = 0;
  private settle: { ok: () => void; no: (e: Error) => void } | null = null;
  /** 떠 있는 창의 너비 상한 — 다시 로드된 문서의 init 에도 */
  private floatMax: number | undefined;

  /** floatMax 를 주면 떠 있는 창 (부트가 포커스 옮김을 막고 크기를 onSize 로 알린다) */
  constructor(private spec: FrameSpec, parent: HTMLElement, floatMax?: number) {
    this.floatMax = floatMax;
    const f = document.createElement('iframe');
    f.setAttribute('sandbox', 'allow-scripts');
    f.srcdoc = SRCDOC;
    f.style.cssText = 'display:block;width:100%;height:100%;border:0;background:transparent';
    this.el = f;
    this.ready = new Promise((ok, no) => (this.settle = { ok, no }));
    // 기다리는 쪽이 없어도(버려진 frame) 처리되지 않은 거부로 남지 않게
    this.ready.catch(() => {});
    this.gone = new Promise((r) => (this.ended = r));
    let inited = false;
    f.addEventListener('load', () => {
      if (this.dead) return;
      if (!inited) {
        inited = true;
        this.init();
      } else if (spec.kind === 'view') {
        this.release(new Error(`${spec.entry} was reloaded`));
        this.init();
      } else this.kill(new Error(`${spec.entry} navigated its frame away`));
    });
    parent.append(f);
  }

  private init(): void {
    const ch = new MessageChannel();
    const port = ch.port1;
    const gen = this.gen;
    this.port = port;
    port.onmessage = (ev: MessageEvent) => void this.onMessage(ev.data as Record<string, unknown>, gen, port);
    const { kind, entry, code, calls, values, chords, priority, codeKeys } = this.spec;
    const css = themeCss();
    // iframe 요소의 color-scheme 도 넘긴 값으로 고정한다 — 창의 값이 나중에 바뀌면(늦게 들어온 CSS 의 :root color-scheme 등) 요소는 그것을
    // 물려받아 문서와 어긋나고, Chrome 이 그 iframe 을 불투명 배경으로 칠한다 (다크 모드에서 흰 화면)
    this.el.style.colorScheme = themeScheme;
    const float = this.floatMax;
    this.el.contentWindow?.postMessage({ t: 'init', kind, entry, code, paths: [...calls.keys()], values: values(), css, chords, priority, codeKeys, ...(float !== undefined ? { float } : {}) }, '*', [ch.port2]);
  }

  /** 떠 있는 창의 루트 너비 상한 (px) — card 너비가 바뀔 때 */
  setFloatMax(w: number): void {
    if (this.floatMax === undefined || this.floatMax === w) return;
    this.floatMax = w;
    this.post({ t: 'max', w });
  }

  private post(m: Record<string, unknown>, port: MessagePort | null = this.port): void {
    if (this.dead || port === null) return;
    try {
      port.postMessage(m);
    } catch {
      // 복제할 수 없는 값 — 반응형 프록시(창의 상태)는 JSON 으로 한 번 더, 그래도 안 되면(함수가 든 객체 등) 받는 쪽이 기다리지 않게 오류로
      try {
        port.postMessage(JSON.parse(JSON.stringify(m)) as unknown);
      } catch (e) {
        if (typeof m.id === 'number') port.postMessage({ t: m.t, id: m.id, e: `cannot pass the value: ${errText(e)}` });
      }
    }
  }

  private keep(target: unknown, methods: Set<string> | null, cleanup: Handle['cleanup']): number {
    this.handles.set(++this.hseq, { target, methods, cleanup });
    return this.hseq;
  }

  /** iframe 인자의 {$f: n} → 부르면 iframe 의 그 함수를 부르는 함수 (그 세대의 문서에만). 일반 객체·배열만 풀고 나머지
   *  (Uint8Array·Date·Map 등 구조화 복제로 온 값)는 그대로 */
  private decode(v: unknown, gen: number, d = 0): unknown {
    if (v === null || typeof v !== 'object' || d > 8) return v;
    if (Array.isArray(v)) return v.map((x) => this.decode(x, gen, d + 1));
    if (Object.getPrototypeOf(v) !== Object.prototype) return v;
    const o = v as Record<string, unknown>;
    if (typeof o.$f === 'number' && Object.keys(o).length === 1) {
      const f = o.$f;
      return (...args: unknown[]) => this.callFn(f, args, gen);
    }
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(o)) if (k !== '__proto__') out[k] = this.decode(o[k], gen, d + 1);
    return out;
  }

  /** 창의 반환값 → iframe 으로 — 함수·메서드를 가진 객체는 handle. name 은 부른 함수의 이름 (정리 방식을 가른다) */
  private encode(v: unknown, name: string): unknown {
    if (typeof v === 'function') return { $h: this.keep(v, null, OFFS.has(name) ? 'off' : null), fn: true };
    if (v !== null && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v)) {
      const m = methodNames(v);
      if (m.length > 0) {
        const data: Record<string, unknown> = {};
        for (const k of Object.keys(v)) {
          const x = (v as Record<string, unknown>)[k];
          if (typeof x !== 'function') data[k] = x;
        }
        return { $h: this.keep(v, new Set(m), CONNS.has(name) && m.includes('close') ? 'conn' : null), m, v: data };
      }
    }
    return v;
  }

  /** 받을 문서가 없어진 반환값 — 해제 함수는 부르고 연결은 닫는다 (받았다면 handle 로 정리됐을 것) */
  private discard(v: unknown, name: string): void {
    try {
      if (typeof v === 'function' && OFFS.has(name)) (v as Fn)();
      else if (CONNS.has(name) && v !== null && typeof v === 'object' && typeof (v as { close?: unknown }).close === 'function') {
        void Promise.resolve((v as { close(): unknown }).close()).catch(() => {});
      }
    } catch {
      // 이미 해제됨
    }
  }

  private callFn(f: number, args: unknown[], gen: number): Promise<unknown> {
    const p = this.dead || gen !== this.gen
      ? Promise.reject(new Error(`${this.spec.entry} is no longer running`))
      : new Promise((ok, no) => {
        const id = ++this.seq;
        this.waits.set(id, { ok, no });
        this.post({ t: 'fn', id, f, a: args });
      });
    // 부르는 쪽이 결과를 보지 않아도(명령 실행·사건 전달) 처리되지 않은 거부로 남지 않게 — 기다리는 쪽은 그대로 받는다
    p.catch(() => {});
    return p;
  }

  private async onMessage(m: Record<string, unknown>, gen: number, port: MessagePort): Promise<void> {
    if (this.dead || gen !== this.gen || m === null || typeof m !== 'object') return;
    switch (m.t) {
      case 'ready':
        this.settle?.ok();
        return;
      case 'fail':
        this.settle?.no(new Error(String(m.e)));
        console.error(`${this.spec.entry}: ${String(m.e)}`);
        return;
      case 'call': {
        const id = m.id;
        if (typeof id !== 'number') return;
        const name = typeof m.p === 'string' ? (m.p.split('.').pop() ?? '') : String(m.m ?? '');
        try {
          let fn: Fn | undefined;
          let self: unknown;
          let h: Handle | undefined;
          if (typeof m.p === 'string') fn = this.spec.calls.get(m.p);
          else if (typeof m.h === 'number') {
            h = this.handles.get(m.h);
            if (h?.methods === null && typeof h.target === 'function') fn = h.target as Fn;
            else if (h?.methods && typeof m.m === 'string' && h.methods.has(m.m)) {
              self = h.target;
              fn = (h.target as Record<string, Fn>)[m.m];
            }
          }
          if (fn === undefined) throw new Error(`not allowed: ${String(m.p ?? m.m ?? 'handle')}`);
          const args = Array.isArray(m.a) ? m.a.map((a) => this.decode(a, gen)) : [];
          // 해제 함수를 부르거나 연결을 닫으면 그 handle 은 끝났다
          if (h !== undefined && ((h.cleanup === 'off' && h.methods === null) || (h.cleanup === 'conn' && m.m === 'close'))) this.handles.delete(m.h as number);
          const v: unknown = await fn.apply(self, args);
          if (this.dead || gen !== this.gen) {
            this.discard(v, name);
            return;
          }
          this.post({ t: 'ret', id, v: this.encode(v, name) }, port);
        } catch (e) {
          this.post({ t: 'ret', id, e: errText(e), c: errCode(e) }, port);
        }
        return;
      }
      case 'fnret': {
        const w = typeof m.id === 'number' ? this.waits.get(m.id) : undefined;
        if (w === undefined) return;
        this.waits.delete(m.id as number);
        if (m.e !== undefined) w.no(new Error(String(m.e)));
        else w.ok(m.v);
        return;
      }
      case 'key':
        this.spec.onKey?.({
          key: String(m.key), code: String(m.code), ctrlKey: m.ctrlKey === true, shiftKey: m.shiftKey === true, altKey: m.altKey === true, metaKey: m.metaKey === true,
        });
        return;
      case 'focus':
        this.spec.onFocus?.();
        return;
      case 'down':
        this.spec.onDown?.();
        return;
      case 'size':
        if (typeof m.w === 'number' && typeof m.h === 'number') this.spec.onSize?.(m.w, m.h);
        return;
      case 'drag': {
        if (typeof m.x !== 'number' || typeof m.y !== 'number') return;
        // 부트의 좌표는 그 문서 기준 — iframe 자리를 더한다 (끌기 시작에만 오므로 iframe 은 아직 제자리다)
        const r = this.el.getBoundingClientRect();
        const from = typeof m.sx === 'number' && typeof m.sy === 'number' ? { x: r.left + m.sx, y: r.top + m.sy } : undefined;
        this.spec.onDrag?.(r.left + m.x, r.top + m.y, from);
        return;
      }
      case 'drop':
        this.spec.onDrop?.();
        return;
      case 'hover':
        this.spec.onHover?.(m.on === true);
        return;
    }
  }

  /** 지난 문서에 준 것을 거둔다 — 세대를 올리고, 기다리던 호출은 거부, 해제 함수·연결은 정리 */
  private release(e: Error): void {
    this.gen++;
    for (const w of this.waits.values()) w.no(e);
    this.waits.clear();
    for (const h of this.handles.values()) {
      try {
        if (h.cleanup === 'off') (h.target as Fn)();
        else if (h.cleanup === 'conn') void Promise.resolve((h.target as { close(): unknown }).close()).catch(() => {});
      } catch {
        // 이미 해제됨
      }
    }
    this.handles.clear();
    this.port?.close();
    this.port = null;
  }

  private kill(e: Error): void {
    if (this.dead) return;
    this.dead = true;
    this.settle?.no(e);
    this.release(e);
    this.el.remove();
    this.ended();
  }

  /** deactivate·unmount 를 부르고(최대 1초) iframe 을 지운다. 아직 잇기 전이거나 이미 DOM 에서 빠졌으면 바로 */
  async stop(): Promise<void> {
    if (this.dead) return;
    if (this.port !== null && this.el.isConnected) {
      const id = ++this.seq;
      await Promise.race([
        new Promise<unknown>((ok, no) => {
          this.waits.set(id, { ok, no });
          this.post({ t: 'stop', id });
        }).catch(() => {}),
        new Promise((r) => setTimeout(r, 1000)),
      ]);
    }
    this.kill(new Error(`${this.spec.entry} stopped`));
  }
}
