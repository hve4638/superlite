// 플러그인 이벤트 버스 (ticket plugin-event-bus, decision/plugin-architecture A). 페이지 전역 버스 하나(eventBus.createBus)에
// 코어 model 이 emitEvent 로 사건을 넣고, api.events.on(filter, handler) 이 구독한다. 활성 세션의 사건만 준다 (사용자 확정 2026-09-24
// — api.fs·api.editor 가 활성 세션에 묶여 있어 배경 세션의 파일 변경을 받아 fs.read 를 부르면 다른 워크스페이스를 읽는다): 세션
// 모듈(watch·agent·terminal)은 자기가 활성일 때만 emitEvent 를 부르고, editor.* 는 여기서 activeCtx 의 편집기 상태를 reactive
// watch 로 지켜봐 낸다 (세션 전환도 열림·닫힘 차이로 보인다). 디바운스는 구독 옵션 debounce(ms) — 생략하면 file.changed 만 100ms
// 기본 배치, 나머지 종류는 즉시. 지연 활성화: 매니페스트 activate 필터(`file:<glob>`·`event:<kind>`·`verb:<이름>`·`app:<id>`)가
// 처음 맞을 때 status waiting 인 플러그인을 plugin.activateOne 으로 깨운다 — file: 은 맞는 파일 탭이 열릴 때(editor.opened),
// event: 는 그 종류의 첫 사건 때(그 사건 자체는 못 받는다 — 구독이 activate 뒤에 생긴다), verb:·app: 은 verbs·apps 모듈이
// wakePlugins 로 부른다. 플러그인의 구독은 id 별 원장에 두고 onPluginDeactivate 훅에서 전부 해제한다. 이 모듈은 plugin.ts 를 import
// 하지 않는다 — 세션 모듈(watch·agent·terminal)이 이 모듈을 plugin.ts 보다 먼저 끌어오므로 순환이 생기면 verbs.ts 의 모듈 평가가
// 초기화 전의 plugin.ts 를 만진다 (2026-09-24 실측 TDZ). 대신 plugin.ts 가 모듈 끝에서 bindLoader 로 목록·깨우기·훅을 넘긴다.
import { watch } from '@vue/reactivity';
import type { PluginEvent, PluginEventKind, PluginEvents } from '../../../plugin-api';
import { activeCtx } from './ctx';
import { createBus } from './eventBus';
import { globToRegExp } from './glob';
import type { PluginRecord } from './plugin';

/** 플러그인이 생략했을 때 file.changed 의 배치 창 (ms) — watch.ts 편집기 재로드와 같은 값 */
const FILE_DEBOUNCE_MS = 100;

const bus = createBus<PluginEvent>();

/** 코어가 사건을 넣는 자리 — 활성 세션의 사건만 (호출측이 보장). event: 필터의 대기 플러그인을 먼저 깨운다 (비동기, 기다리지 않음) */
export function emitEvent(ev: PluginEvent): void {
  void wakePlugins(`event:${ev.kind}`);
  if (ev.kind === 'editor.opened') void wakePlugins(`file:${ev.path}`);
  bus.emit(ev);
}

// ---- 로더 seam — plugin.ts 가 붙인다 (순환 import 회피)

/** 플러그인 인스턴스 키 → 살아 있는 구독의 해제 함수들 */
const subs = new Map<string, Set<() => void>>();

interface Loader {
  list(): PluginRecord[];
  activateOne(rec: PluginRecord): Promise<void>;
  onPluginDeactivate(fn: (key: string) => void): void;
  /** 그 인스턴스가 활성 세션에서 켜지는가 (ticket plugin-placement-local-remote — 원격 설치본은 그 머신의 세션에서만) */
  visible(key: string): boolean;
}
let loader: Loader | null = null;

/** plugin.ts 가 모듈 끝에서 부른다 — 깨우기·구독 해제가 로더에 닿는 유일한 길 */
export function bindLoader(l: Loader): void {
  loader = l;
  l.onPluginDeactivate((key) => {
    for (const off of subs.get(key) ?? []) off();
    subs.delete(key);
  });
}

// ---- 지연 활성화

/** 깨우는 중인 플러그인 — 같은 필터가 연달아 맞아도 activate 는 한 번 */
const waking = new Map<string, Promise<void>>();

function activateMatches(rec: PluginRecord, filter: string): boolean {
  const list = rec.manifest.activate ?? [];
  if (!filter.startsWith('file:')) return list.includes(filter);
  const path = filter.slice('file:'.length);
  return list.some((f) => f.startsWith('file:') && globToRegExp(f.slice('file:'.length)).test(path));
}

/** 매니페스트 activate 문자열과 같은 꼴의 필터로 waiting 플러그인을 깨운다. `file:<경로>` 는 각 플러그인의 `file:<glob>` 에 glob 대응,
 *  나머지(`verb:`·`app:`·`event:`)는 문자열 일치. 맞는 것을 전부 activate 한 뒤 resolve — verbs 는 깨운 뒤 레지스트리를 다시 찾는다.
 *  인스턴스는 visible(기본 활성 세션에서 켜지는 것)만 — 동사는 요청한 터미널의 세션으로 고른다 */
export async function wakePlugins(filter: string, visible: (key: string) => boolean = (k) => loader?.visible(k) ?? false): Promise<void> {
  if (loader === null) return;
  const jobs: Promise<void>[] = [];
  for (const rec of loader.list()) {
    // main 레코드(새 방식)는 창이 깨우지 않는다 — main 은 세션 머신에서 돈다 (ticket plugin-main-renderer 2단계)
    if (rec.status !== 'waiting' || rec.main || !activateMatches(rec, filter) || !visible(rec.key)) continue;
    let p = waking.get(rec.key);
    if (p === undefined) {
      p = loader.activateOne(rec).finally(() => waking.delete(rec.key));
      waking.set(rec.key, p);
    }
    jobs.push(p);
  }
  await Promise.all(jobs);
}

// ---- api.events

/** key 는 인스턴스 키 — 사건은 그 인스턴스가 활성 세션에서 켜질 때만 (ticket plugin-placement-local-remote: 원격 X 의 설치본은 X 세션의 사건만) */
export function createEvents(key: string): PluginEvents {
  const mine = subs.get(key) ?? new Set<() => void>();
  subs.set(key, mine);
  return {
    // 타입 좁히기는 index.d.ts 의 오버로드가 맡는다 — 구현은 어느 종류든 받는 넓은 시그니처
    on(filter: { kind: PluginEventKind; glob?: string; pred?: (ev: never) => boolean; debounce?: number }, handler: (arg: never) => void): () => void {
      const debounce = filter.debounce ?? (filter.kind === 'file.changed' ? FILE_DEBOUNCE_MS : undefined);
      const h = (arg: never): void => {
        if (loader?.visible(key)) handler(arg);
      };
      const off = debounce !== undefined
        ? bus.on({ ...filter, debounce } as never, h as (evs: PluginEvent[]) => void)
        : bus.on({ ...filter, debounce: undefined } as never, h as (ev: PluginEvent) => void);
      const wrapped = (): void => {
        off();
        mine.delete(wrapped);
      };
      mine.add(wrapped);
      return wrapped;
    },
  };
}

// ---- editor.* — 활성 세션의 편집기 상태를 지켜본다 (파일 탭 집합의 차이 = opened/closed, 활성 leaf 의 경로 변화 = active)

function openFilePaths(): Set<string> {
  const out = new Set<string>();
  const c = activeCtx.value;
  if (c === null) return out;
  for (const g of c.editors.editors.groups) {
    for (const t of g.tabs) {
      if (t.kind === 'file') out.add(t.path);
      for (const card of t.kind === 'deck' ? t.cards.tabs : []) if (card.kind === 'file') out.add(card.path);
    }
  }
  return out;
}
function activeFilePath(): string | null {
  const leaf = activeCtx.value?.editors.activeLeaf() ?? null;
  return leaf !== null && leaf.kind === 'file' ? leaf.path : null;
}

let prevOpen = new Set<string>();
let prevActive: string | null = null;
watch(
  () => [openFilePaths(), activeFilePath()] as const,
  ([open, active]) => {
    for (const p of open) if (!prevOpen.has(p)) bus.emit({ kind: 'editor.opened', path: p });
    for (const p of prevOpen) if (!open.has(p)) bus.emit({ kind: 'editor.closed', path: p });
    // opened 는 file: 지연 활성화도 깨운다 — emitEvent 를 거친다
    for (const p of open) if (!prevOpen.has(p)) void wakePlugins(`file:${p}`);
    if (active !== prevActive) bus.emit({ kind: 'editor.active', path: active });
    prevOpen = open;
    prevActive = active;
  },
);
