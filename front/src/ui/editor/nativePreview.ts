// URL 탭의 자식 웹뷰 (ticket browser-tab-full) — 실험 설정을 켠 데스크톱 앱에서 URL 탭이 iframe 대신 앱 창에 붙인 별도 웹뷰를
// 쓴다 (Rust app/src/preview.rs). 웹뷰는 앱 화면 위에 따로 그려지므로 이 모듈이 자리 표시 요소(host)의 위치를 따라 옮긴다.
//
// 위치: 매 프레임 host 의 CSS px 사각형을 보고 바뀌었을 때만 Rust 로 보낸다 (Rust 가 창 줌을 곱한다). ResizeObserver 는 크기만
// 보므로 사이드바 접기처럼 위치만 바뀌는 경우를 놓친다. 크기가 0 이면(v-show 로 숨은 탭·다른 세션 탭·접힌 덱 카드) hide.
//
// 가림: 웹뷰는 앱 HTML 보다 늘 위라 팔레트·메뉴·토스트가 그 밑에 깔린다. `data-overlay` 표식이 붙은 요소가 host 와 겹치거나 앱 안
// 끌기(탭·파일 트리)가 진행 중이면 화면을 찍어 host 에 그림으로 두고 웹뷰 전체에 구멍을 낸다 (사용자 결정 2026-11-21). 찍기는
// Windows 만 — 다른 OS 는 빈 바탕. 새 오버레이 요소에는 `data-overlay` 를 단다.
// `data-overlay="clip"` 은 오래 떠 있는 작은 요소(토스트)용이다: 페이지를 그림으로 바꾸지 않고 그 자식 요소 자리에만 구멍을 내
// 페이지는 계속 쓸 수 있다 (2026-11-22 사용자 보고 — 토스트가 떠 있는 동안 페이지가 멈췄다).
// 구멍은 Windows 창 영역(preview_clip)이다. hide 는 다시 보일 때 검게 한 번 비쳐 가림에 쓰지 않고, 보이지 않는 탭에만 쓴다.
import { onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue';
import { tauri } from '../../model/tauri';
import { windowLabel } from '../../model/window';
import { settings } from '../../model/settings';
import { CODE_KEYS, keybindingChords, priorityChords } from '../../model/commands';

/** 이 창에서 URL 탭이 자식 웹뷰를 쓰는가 — 데스크톱 앱 + 실험 설정 */
export function nativeBrowserOn(): boolean {
  return tauri !== undefined && settings.experimental.nativeBrowserTab;
}

export type PreviewEvent =
  | { kind: 'url'; url: string }
  | { kind: 'load'; loading: boolean; url: string }
  | { kind: 'title'; title: string }
  | { kind: 'newTab'; url: string }
  | { kind: 'key'; key: { key: string; code: string; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean } }
  | { kind: 'focus' };

export type PreviewAction = 'back' | 'forward' | 'reload' | 'hardReload' | 'stop' | 'devtools' | 'focus' | 'go';

// 앱 안 끌기 — 끌기 중에는 놓을 자리(분할 영역 등)가 웹뷰 밑에 깔리므로 모든 미리보기를 숨긴다. 창 바깥 OS 파일 끌기는 dragstart 가
// 오지 않아 해당 없다 (미리보기 위에 놓으면 페이지가 받는다)
const dragging = ref(false);
let dragHooked = false;
function hookDrag(): void {
  if (dragHooked) return;
  dragHooked = true;
  const end = (): void => { dragging.value = false; };
  document.addEventListener('dragstart', () => { dragging.value = true; }, true);
  document.addEventListener('dragend', end, true);
  document.addEventListener('drop', end, true);
}

let seq = 0;

/** 어느 자식 웹뷰의 페이지가 눌릴 때마다 오른다 — 창 문서에는 그 누름의 mousedown 이 오지 않는다 (상태 표시줄 팝오버 닫기) */
export const nativePresses = ref(0);

const hits = (o: DOMRect, r: DOMRect): boolean =>
  o.width > 0 && o.height > 0 && o.left < r.right && o.right > r.left && o.top < r.bottom && o.bottom > r.top;

/** host 와 겹친 오버레이 — cover: 페이지 전체를 가릴 것이 있다. holes: clip 요소의 자식 자리(host 기준 CSS px) */
function overlays(r: DOMRect): { cover: boolean; holes: number[][] } {
  const holes: number[][] = [];
  for (const el of document.querySelectorAll('[data-overlay]')) {
    if (el.getAttribute('data-overlay') !== 'clip') {
      if (hits(el.getBoundingClientRect(), r)) return { cover: true, holes };
      continue;
    }
    for (const c of el.children) {
      const o = c.getBoundingClientRect();
      if (hits(o, r)) holes.push([o.left - r.left, o.top - r.top, o.width, o.height]);
    }
  }
  return { cover: false, holes };
}

/** 웹뷰 전체를 덮는 구멍 — 가린 동안 host 가 움직여도 덮이게 넉넉히 */
const ALL = [[-100000, -100000, 200000, 200000]];

/**
 * host 자리에 자식 웹뷰를 띄운다. url 이 '' 이면 닫는다(오류·빈 탭). 오류는 onError 로 — 호출 측이 iframe 과 같은 오류 칸에 보인다.
 * snapshot 은 가린 동안 host 에 둘 그림 주소(blob:)다.
 */
export function useNativePreview(opts: {
  host: Ref<HTMLElement | null>;
  url: () => string;
  onEvent: (e: PreviewEvent) => void;
  onError: (msg: string) => void;
}) {
  const t = tauri!;
  const label = `preview-${++seq}-${Math.random().toString(36).slice(2, 8)}`;
  const invoke = (cmd: string, args: Record<string, unknown>): Promise<unknown> => t.core.invoke(cmd, { label, ...args });
  const snapshot = ref('');
  /** 웹뷰가 있다 (만드는 중 포함) */
  let opened = false;
  /** 만들기가 끝나면 true(성공)·false — 그 전에 온 이동·닫기는 이것을 기다린다 */
  let ready: Promise<boolean> = Promise.resolve(false);
  let unmounted = false;
  /** 마지막으로 보낸 위치 — 같으면 보내지 않는다. '' = 숨김 */
  let sent = '';
  /** 마지막으로 보낸 구멍 (JSON) */
  let clipped = '[]';
  /** 가림 처리 중 (찍는 동안 다음 프레임이 다시 시작하지 않게) */
  let covering = false;
  let covered = false;
  let raf = 0;
  let off: (() => void) | null = null;

  const fail = (e: unknown): void => opts.onError(e instanceof Error ? e.message : String(e));

  function rect(): DOMRect | null {
    const r = opts.host.value?.getBoundingClientRect();
    return r !== undefined && r.width >= 1 && r.height >= 1 ? r : null;
  }

  function open(r: DOMRect): void {
    opened = true;
    sent = key(r);
    clipped = '[]';
    ready = invoke('preview_open', {
      url: opts.url(), x: r.left, y: r.top, w: r.width, h: r.height,
      priority: priorityChords(), chords: keybindingChords(), codeKeys: CODE_KEYS,
    }).then(() => true, (e: unknown) => {
      opened = false;
      sent = '';
      fail(e);
      return false;
    });
  }

  /** 만드는 중에 닫혀도(탭 닫기·빈 주소) 만들기가 끝난 뒤 닫는다 — 안 그러면 주인 없는 웹뷰가 화면에 남는다 */
  function close(): void {
    if (!opened) return;
    opened = false;
    sent = '';
    covered = false;
    setSnapshot('');
    void ready.then((ok) => { if (ok) void invoke('preview_close', {}).catch(() => {}); });
  }

  const key = (r: DOMRect): string => `${r.left},${r.top},${r.width},${r.height}`;

  function setSnapshot(u: string): void {
    if (snapshot.value.startsWith('blob:')) URL.revokeObjectURL(snapshot.value);
    snapshot.value = u;
  }

  function place(r: DOMRect | null): void {
    const k = r === null ? '' : key(r);
    if (k === sent) return;
    sent = k;
    const a = r === null ? { x: 0, y: 0, w: 0, h: 0, visible: false } : { x: r.left, y: r.top, w: r.width, h: r.height, visible: true };
    void invoke('preview_bounds', a).catch(() => {});
  }

  function clip(holes: number[][]): void {
    const k = JSON.stringify(holes);
    if (k === clipped) return;
    clipped = k;
    void invoke('preview_clip', { holes }).catch(() => {});
  }

  /** 가리기 — 찍은 그림이 host 에 그려진 뒤 웹뷰 전체에 구멍을 낸다 (그림보다 먼저 내면 빈 바탕이 검게 한 번 비친다).
   *  찍기 실패(Windows 밖·시간 초과)는 빈 바탕 */
  async function cover(): Promise<void> {
    covering = true;
    try {
      const buf = (await invoke('preview_capture', {})) as ArrayBuffer;
      const u = URL.createObjectURL(new Blob([buf], { type: 'image/jpeg' }));
      const img = new Image();
      img.src = u;
      await img.decode();
      setSnapshot(u);
      await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
    } catch {
      setSnapshot('');
    }
    covered = true;
    covering = false;
    if (opened) clip(ALL);
  }

  function frame(): void {
    raf = requestAnimationFrame(frame);
    if (covering) return;
    const r = rect();
    if (opts.url() === '') return close();
    if (!opened) {
      if (r !== null) open(r);
      return;
    }
    const o = r === null ? { cover: false, holes: [] } : overlays(r);
    const cover_ = r !== null && (dragging.value || o.cover);
    if (cover_ && !covered) {
      // 숨은 탭(r 없음)은 찍을 것이 없다 — cover_ 는 r 이 있을 때만 참
      return void cover();
    }
    if (!cover_ && covered) {
      covered = false;
      place(r);
      clip(o.holes);
      // 웹뷰가 다시 그려질 틈을 두고 그림을 걷는다 (먼저 걷으면 빈 바탕이 한 번 비친다)
      window.setTimeout(() => { if (!covered) setSnapshot(''); }, 100);
      return;
    }
    if (!covered) {
      place(r);
      clip(o.holes);
    }
  }

  function nav(action: PreviewAction, url: string | null = null): void {
    if (!opened) return;
    void ready.then((ok) => { if (ok && opened) void invoke('preview_nav', { action, url }).catch(fail); });
  }

  function go(u: string): void {
    nav('go', u);
  }

  // 주소가 바뀌면 떠 있는 웹뷰는 이동. 웹뷰가 없으면 다음 프레임이 연다
  watch(opts.url, (u) => { if (u !== '') go(u); });

  onMounted(() => {
    hookDrag();
    const here = windowLabel !== null ? { target: windowLabel } : undefined;
    void t.event.listen('preview', (e) => {
      const p = e.payload as PreviewEvent & { label: string };
      if (p.label !== label) return;
      if (p.kind === 'focus') nativePresses.value++;
      opts.onEvent(p);
    }, here).then((f) => {
      if (unmounted) f();
      else off = f;
    });
    raf = requestAnimationFrame(frame);
  });
  onBeforeUnmount(() => {
    cancelAnimationFrame(raf);
    unmounted = true;
    off?.();
    close();
  });

  return { snapshot, nav, go };
}
