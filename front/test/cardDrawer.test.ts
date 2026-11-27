// 카드 서랍 (ticket card-link-drawer) — 참조 목록의 보관소 값 검증·더하기 규칙, 누름 → 연결 열기 자리
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkModeOf, parseRefs, withRefs, type CardRef } from '../src/model/cardDrawer.ts';

test('모양이 다른 항목은 버린다', () => {
  const ok = { id: 'a', kind: 'file', target: 'docs/a.html', at: 1, seen: true, note: '보고서' };
  assert.deepEqual(parseRefs([ok, { id: 'b', kind: 'dir', target: 'x' }, null, 'x']), [ok]);
  assert.deepEqual(parseRefs(null), []);
  assert.deepEqual(parseRefs({}), []);
});

test('더한 항목은 안 본 것으로 맨 뒤에, 같은 대상은 새것으로 바꾼다', () => {
  const seen: CardRef = { id: 'a', kind: 'file', target: 'docs/a.html', at: 1, seen: true };
  const other: CardRef = { id: 'b', kind: 'url', target: 'http://127.0.0.1:8797/', at: 2, seen: false };
  const out = withRefs([seen, other], [{ kind: 'file', target: 'docs/a.html', at: 3, note: '다시' }]);
  assert.equal(out.length, 2);
  assert.equal(out[0].id, 'b');
  assert.equal(out[1].target, 'docs/a.html');
  assert.equal(out[1].seen, false);
  assert.equal(out[1].note, '다시');
  assert.notEqual(out[1].id, 'a');
});

test('상한을 넘으면 본 것부터, 없으면 오래된 것부터 버린다', () => {
  const list: CardRef[] = Array.from({ length: 50 }, (_, i) => ({ id: `r${i}`, kind: 'file', target: `f${i}`, at: i, seen: i === 10 }));
  const out = withRefs(list, [{ kind: 'file', target: 'new', at: 99 }]);
  assert.equal(out.length, 50);
  assert.ok(!out.some((r) => r.id === 'r10'));
  const out2 = withRefs(out, [{ kind: 'file', target: 'new2', at: 100 }]);
  assert.ok(!out2.some((r) => r.id === 'r0'));
  assert.equal(out2[out2.length - 1].target, 'new2');
});

test('누름 → 연결 열기 자리: 서랍은 그냥·Ctrl·휠, 터미널은 한 단계씩 민다', () => {
  const ev = (o: Partial<MouseEvent>) => ({ button: 0, ctrlKey: false, metaKey: false, shiftKey: false, ...o }) as MouseEvent;
  assert.equal(linkModeOf(ev({})), 'window');
  assert.equal(linkModeOf(ev({ ctrlKey: true })), 'new');
  assert.equal(linkModeOf(ev({ metaKey: true })), 'new');
  assert.equal(linkModeOf(ev({ button: 1 })), 'deck');
  assert.equal(linkModeOf(ev({}), true), null);
  assert.equal(linkModeOf(ev({ ctrlKey: true }), true), 'window');
  assert.equal(linkModeOf(ev({ ctrlKey: true, shiftKey: true }), true), 'new');
  assert.equal(linkModeOf(ev({ button: 1 }), true), 'deck');
});
