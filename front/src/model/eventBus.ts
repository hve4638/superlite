// 이벤트 버스 코어 (ticket plugin-event-bus, decision/plugin-architecture A). 구독은 선언적 필터 {kind, glob?, pred?, debounce?} —
// 코어가 kind 별 버킷에서 glob 까지 거른 뒤 맞은 구독만 깨우고, pred 는 그 뒤 구독자가 더 거르는 자리다. 방송형(구독자 전원
// 호출, 각자 필터)은 등록 수에 비례해 느려져 버렸다 — 실측은 docs/report/plugin-architecture.md. glob 은 사건에 path 가 있으면
// 그 경로에, changes 배열이 있으면(file.changed 배치) 원소의 path 에 대응해 맞는 원소만 남긴 사본을 준다 (하나도 없으면 건너뛰되
// overflow 배치는 그대로 준다). debounce 는 watch.ts 소비자와 같은 고정 창 — 첫 사건에서 ms 뒤 한 번 flush, 연장 없음 (폭주 중에도
// 주기 반영), 핸들러는 창에 모인 사건 배열을 받는다. 프론트 의존이 없어 `node --test front/test/` 의 bench 가 그대로 import 한다.
// 세션·플러그인 원장은 여기 없다 — 세션마다(watch.ts) 또는 페이지 전역(pluginBus.ts)으로 인스턴스를 만든다.
import { globToRegExp } from './glob.ts'; // 확장자 — node --test 가 이 모듈을 그대로 import 한다

/** 사건의 최소 모양 — kind 필수, glob 대응 대상은 path 또는 changes[].path */
export interface BusEvent {
  kind: string;
  path?: string | null;
  changes?: { path: string }[];
  overflow?: boolean;
}

export interface BusFilter<E extends BusEvent> {
  kind: string;
  glob?: string;
  pred?: (ev: E) => boolean;
  /** ms — 있으면 고정 창 배치, 핸들러가 E[] 를 받는다 */
  debounce?: number;
}

interface Entry<E extends BusEvent> {
  glob: RegExp | null;
  pred: ((ev: E) => boolean) | null;
  deliver: (ev: E) => void;
}

export interface Bus<E extends BusEvent> {
  on(filter: BusFilter<E> & { debounce: number }, handler: (evs: E[]) => void): () => void;
  on(filter: BusFilter<E> & { debounce?: undefined }, handler: (ev: E) => void): () => void;
  /** 맞은 구독 수를 돌려준다 (디바운스 구독은 누적만 하고도 센다) */
  emit(ev: E): number;
  size(): number;
}

export function createBus<E extends BusEvent>(): Bus<E> {
  const byKind = new Map<string, Entry<E>[]>();
  let count = 0;

  function on(filter: BusFilter<E>, handler: ((ev: E) => void) | ((evs: E[]) => void)): () => void {
    let deliver: (ev: E) => void;
    if (filter.debounce !== undefined) {
      const ms = filter.debounce;
      const flush = handler as (evs: E[]) => void;
      let acc: E[] = [];
      let timer: ReturnType<typeof setTimeout> | null = null;
      deliver = (ev) => {
        acc.push(ev);
        timer ??= setTimeout(() => {
          timer = null;
          const batch = acc;
          acc = [];
          flush(batch);
        }, ms);
      };
    } else deliver = handler as (ev: E) => void;
    const entry: Entry<E> = { glob: filter.glob !== undefined ? globToRegExp(filter.glob) : null, pred: filter.pred ?? null, deliver };
    let arr = byKind.get(filter.kind);
    if (arr === undefined) byKind.set(filter.kind, (arr = []));
    arr.push(entry);
    count++;
    return () => {
      const i = arr.indexOf(entry);
      if (i >= 0) {
        arr.splice(i, 1);
        count--;
      }
    };
  }

  function emit(ev: E): number {
    const arr = byKind.get(ev.kind);
    if (arr === undefined) return 0;
    let n = 0;
    // 핸들러 안의 해제·등록이 순회를 흔들지 않게 사본으로 돈다
    for (const e of [...arr]) {
      let out = ev;
      if (e.glob !== null) {
        if (ev.changes !== undefined) {
          const sub = ev.changes.filter((c) => e.glob!.test(c.path));
          if (sub.length === 0 && ev.overflow !== true) continue;
          out = { ...ev, changes: sub };
        } else if (ev.path === undefined || ev.path === null || !e.glob.test(ev.path)) continue;
      }
      if (e.pred !== null && !e.pred(out)) continue;
      e.deliver(out);
      n++;
    }
    return n;
  }

  return { on: on as Bus<E>['on'], emit, size: () => count };
}
