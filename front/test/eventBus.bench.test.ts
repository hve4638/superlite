// 이벤트 버스 bench (ticket plugin-event-bus) — 스파이크 docs/report/plugin-architecture-spike/bench.mjs 를 실제 모듈로 옮긴 것.
// 결정 A 의 판정 기준: 등록 1000 개(20 종류 × 50)에서 디스패치 p99 0.1ms 미만, glob 매칭 10 개 p99 0.5ms 미만. 수치는 stdout 에.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBus, type BusEvent } from '../src/model/eventBus.ts';

type Ev = BusEvent & { tmuxId?: string };
const KINDS = Array.from({ length: 20 }, (_, i) => (i === 0 ? 'file.changed' : `kind${i}`));
const TARGET = 'src/model/agent.ts';
const pct = (a: number[], p: number): number => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
const us = (ms: number): string => `${(ms * 1000).toFixed(1)}µs`;
function timeEach(fn: () => void, iters = 20000, warm = 2000): number[] {
  for (let i = 0; i < warm; i++) fn();
  const out = new Array<number>(iters);
  for (let i = 0; i < iters; i++) { const t = performance.now(); fn(); out[i] = performance.now() - t; }
  return out;
}

test('등록 1000 개 — 디스패치 p99 < 0.1ms, glob 10/50 p99 < 0.5ms', () => {
  const bus = createBus<Ev>();
  let hits = 0;
  const sink = (): void => { hits++; };
  const t0 = performance.now();
  for (const kind of KINDS) {
    for (let j = 0; j < 50; j++) {
      if (kind === 'file.changed') {
        const glob = j < 10 ? ['**/*.ts', 'src/**', 'src/model/*.ts', '**/agent.ts', 'src/*/*.ts'][j % 5] : ['**/*.rs', 'docs/**', 'src/ui/*.vue', '**/*.md', 'test/*/*.mjs'][j % 5];
        bus.on({ kind, glob, pred: j % 2 ? (ev) => (ev.path ?? '').length > 3 : undefined }, sink);
      } else bus.on({ kind, pred: j % 2 ? (ev) => !!ev.tmuxId : undefined }, sink);
    }
  }
  const boot = performance.now() - t0;
  assert.equal(bus.size(), 1000);
  const evNone: Ev = { kind: 'nope' };
  const evAgent: Ev = { kind: 'kind7', tmuxId: '$3' };
  const evFile: Ev = { kind: 'file.changed', path: TARGET };
  hits = 0;
  assert.equal(bus.emit(evFile), 10);
  const none = timeEach(() => bus.emit(evNone));
  const agent = timeEach(() => bus.emit(evAgent));
  const file = timeEach(() => bus.emit(evFile));
  console.log(`  등록 1000 boot ${boot.toFixed(2)}ms`);
  console.log(`  없는 kind      p50 ${us(pct(none, 0.5))} p99 ${us(pct(none, 0.99))}`);
  console.log(`  kind 버킷 50   p50 ${us(pct(agent, 0.5))} p99 ${us(pct(agent, 0.99))}`);
  console.log(`  glob 10/50     p50 ${us(pct(file, 0.5))} p99 ${us(pct(file, 0.99))}`);
  assert.ok(pct(none, 0.99) < 0.1, `디스패치 p99 ${us(pct(none, 0.99))} ≥ 0.1ms`);
  assert.ok(pct(agent, 0.99) < 0.1, `버킷 50 p99 ${us(pct(agent, 0.99))} ≥ 0.1ms`);
  assert.ok(pct(file, 0.99) < 0.5, `glob 10/50 p99 ${us(pct(file, 0.99))} ≥ 0.5ms`);
});
