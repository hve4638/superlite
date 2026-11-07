// 기기 송수신 기록 (ticket statusbar-traffic-history) — `node --test front/test/trafficLog.test.ts` (Node 22 타입 스트리핑).
// 여러 창이 같은 localStorage 키에 증분으로 더하고, 날짜별 합계와 이번 세션(마지막 창을 닫기 전까지) 합계를 남긴다
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};
mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: new Date(2026, 10, 8, 12, 0, 0).getTime() });
const { recordTraffic, trafficHistory, trafficRun, startTrafficRun, dayKey } = await import('../src/model/trafficLog.ts');
const stored = () => JSON.parse(store.get('superlite.trafficLog')!);

test('프레임을 날짜별로 더하고 5초 뒤 저장한다', () => {
  recordTraffic('received', 1000);
  recordTraffic('received', 500);
  recordTraffic('sent', 30);
  assert.equal(store.size, 0);
  assert.deepEqual(trafficHistory(), [{ day: '2026-11-08', sent: 30, received: 1500 }]);
  mock.timers.tick(5000);
  assert.deepEqual(stored().days['2026-11-08'], { day: '2026-11-08', sent: 30, received: 1500 });
});

test('다른 창이 쓴 몫과 합친다', () => {
  const v = stored();
  v.days['2026-11-08'].received += 10_000;
  store.set('superlite.trafficLog', JSON.stringify(v));
  recordTraffic('received', 1);
  mock.timers.tick(5000);
  assert.equal(trafficHistory()[0].received, 11_501);
});

test('날짜가 바뀌면 새 줄, 1년 지난 날짜는 저장할 때 지운다', () => {
  const v = stored();
  v.days['2025-01-01'] = { day: '2025-01-01', sent: 1, received: 1 };
  store.set('superlite.trafficLog', JSON.stringify(v));
  mock.timers.tick(24 * 3600_000);
  recordTraffic('sent', 5);
  mock.timers.tick(5000);
  assert.deepEqual(trafficHistory().map((d) => d.day), [dayKey(Date.now()), '2026-11-08']);
});

test('이번 세션 합계 — 창이 2분 안에 이어지면 잇고, 끊겨 있었으면 새로 센다', () => {
  startTrafficRun();
  const { start, received: base } = trafficRun(); // 앞 테스트들의 몫이 같은 세션에 있다
  recordTraffic('received', 100);
  mock.timers.tick(30_000); // alive 저장
  assert.equal(trafficRun().received, base + 100);
  startTrafficRun(); // 새로고침·다른 창 — 이어진다
  recordTraffic('received', 50);
  assert.equal(trafficRun().start, start);
  assert.equal(trafficRun().received, base + 150);
  // 저장분의 alive 를 3분 전으로 — 마지막 창을 닫고 한참 뒤 다시 연 것과 같다
  mock.timers.tick(30_000);
  const v = stored();
  v.run.alive -= 180_000;
  store.set('superlite.trafficLog', JSON.stringify(v));
  startTrafficRun();
  assert.equal(trafficRun().received, 0);
  assert.ok(trafficRun().start > start);
  assert.ok(trafficHistory()[0].received >= 150); // 날짜 기록은 그대로
});
