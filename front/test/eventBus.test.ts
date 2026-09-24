// 이벤트 버스 코어 단위 검증 (ticket plugin-event-bus) — `node --test front/test/` (Node 22 타입 스트리핑)
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createBus, type BusEvent } from '../src/model/eventBus.ts';

type Ev = BusEvent & { kind: string; tmuxId?: string };

test('kind 버킷 — 다른 종류는 부르지 않고 맞은 수를 돌려준다', () => {
  const bus = createBus<Ev>();
  const hits: string[] = [];
  bus.on({ kind: 'a' }, (ev) => hits.push(ev.kind));
  bus.on({ kind: 'b' }, (ev) => hits.push(ev.kind));
  assert.equal(bus.emit({ kind: 'a' }), 1);
  assert.equal(bus.emit({ kind: 'nope' }), 0);
  assert.deepEqual(hits, ['a']);
  assert.equal(bus.size(), 2);
});

test('glob 은 path 에, pred 는 그 뒤에 — 해제 뒤엔 오지 않는다', () => {
  const bus = createBus<Ev>();
  const got: (string | null | undefined)[] = [];
  const off = bus.on({ kind: 'editor.opened', glob: '**/*.csv', pred: (ev) => ev.path !== 'skip.csv' }, (ev) => got.push(ev.path));
  bus.emit({ kind: 'editor.opened', path: 'data/a.csv' });
  bus.emit({ kind: 'editor.opened', path: 'a.ts' });
  bus.emit({ kind: 'editor.opened', path: 'skip.csv' });
  bus.emit({ kind: 'editor.opened', path: null }); // editor.active 꼴 — glob 구독은 못 받는다
  off();
  bus.emit({ kind: 'editor.opened', path: 'b.csv' });
  assert.deepEqual(got, ['data/a.csv']);
  assert.equal(bus.size(), 0);
});

test('배치 사건의 glob 은 changes 를 걸러 사본으로 준다 — 빈 배치는 건너뛰되 overflow 는 준다', () => {
  const bus = createBus<Ev>();
  const got: Ev[] = [];
  bus.on({ kind: 'file.changed', glob: 'src/**' }, (ev) => got.push(ev));
  const ev: Ev = { kind: 'file.changed', changes: [{ path: 'src/a.ts' }, { path: 'docs/x.md' }], overflow: false };
  bus.emit(ev);
  bus.emit({ kind: 'file.changed', changes: [{ path: 'docs/y.md' }], overflow: false });
  bus.emit({ kind: 'file.changed', changes: [], overflow: true });
  assert.equal(got.length, 2);
  assert.deepEqual(got[0].changes, [{ path: 'src/a.ts' }]);
  assert.deepEqual(ev.changes!.length, 2); // 원본은 그대로
  assert.equal(got[1].overflow, true);
});

test('debounce 는 첫 사건에서 ms 뒤 한 번, 창에 모인 배열로 — 연장 없음', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const bus = createBus<Ev>();
    const batches: Ev[][] = [];
    bus.on({ kind: 'k', debounce: 100 }, (evs) => batches.push(evs));
    bus.emit({ kind: 'k', path: '1' });
    mock.timers.tick(60);
    bus.emit({ kind: 'k', path: '2' });
    mock.timers.tick(39);
    assert.equal(batches.length, 0);
    mock.timers.tick(1); // 첫 사건 기준 100ms — 두 번째가 창을 늘리지 않는다
    assert.equal(batches.length, 1);
    assert.deepEqual(batches[0].map((e) => e.path), ['1', '2']);
    bus.emit({ kind: 'k', path: '3' });
    mock.timers.tick(100);
    assert.deepEqual(batches[1].map((e) => e.path), ['3']);
  } finally {
    mock.timers.reset();
  }
});

test('핸들러 안에서 해제해도 같은 emit 의 다른 구독은 온다', () => {
  const bus = createBus<Ev>();
  const hits: number[] = [];
  const off1 = bus.on({ kind: 'k' }, () => { hits.push(1); off1(); });
  bus.on({ kind: 'k' }, () => hits.push(2));
  bus.emit({ kind: 'k' });
  bus.emit({ kind: 'k' });
  assert.deepEqual(hits, [1, 2, 2]);
});
