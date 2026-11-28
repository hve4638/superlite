// 카드 서랍 (ticket card-link-drawer) — 참조 목록의 보관소 값 검증·더하기 규칙, 누름 → 연결 열기 자리
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backToParentItems, isShown, linkedElsewhere, linkedTo, linkModeOf, parentOf, parseRefs, withRefs, type CardRef } from '../src/model/cardDrawer.ts';
import type { Card, OtherCard, Tab } from '../src/model/editors.ts';
import type { SessionCtx } from '../src/model/session.ts';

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

// ---- 창을 넘은 연결 (ticket card-link-cross-window) — 이 창의 그룹과 다른 창 card(editors.otherCards)를 가진 가짜 컨텍스트
type Fake = { groups: unknown[]; others: OtherCard[]; shown: OtherCard[] };
function fakeCtx(f: Fake): SessionCtx {
  return {
    decks: { sidOf: () => undefined },
    editors: {
      editors: { groups: f.groups },
      otherCards: () => f.others,
      showOther: (o: OtherCard) => f.shown.push(o),
    },
  } as unknown as SessionCtx;
}
const term = { kind: 'terminal', id: 'terminal:1', name: 'bash', path: '', dirty: false, preview: false };
const linked = { kind: 'url', id: 'url:a', name: 'a', path: '', dirty: false, preview: false, url: 'http://a/', linkedFrom: 'terminal:1', linkedName: 'bash' };
const other = (o: Partial<OtherCard>): OtherCard => ({ window: 'sub-1', id: 'x', did: 'x', name: 'x', kind: 'url', shown: false, seen: 0, ...o });

test('다른 창에 옮긴 연결 card 도 부모 서랍의 연결이다', () => {
  const f: Fake = { groups: [{ id: 0, tabs: [term], activeTabId: term.id }], others: [other({ id: 'url:a', did: 'url:a', name: 'a', linkedFrom: 'terminal:1' })], shown: [] };
  const ctx = fakeCtx(f);
  assert.equal(linkedTo(ctx, 'terminal:1').length, 0);
  assert.deepEqual(linkedElsewhere(ctx, 'terminal:1').map((o) => o.id), ['url:a']);
});

test('부모가 다른 창에 있으면 Back to 는 열려 있고 그 창에 보이기를 부탁한다', () => {
  const f: Fake = { groups: [{ id: 0, tabs: [linked], activeTabId: linked.id }], others: [other({ id: 'terminal:7', did: 'terminal:1', name: 'bash', kind: 'terminal', shown: true })], shown: [] };
  const ctx = fakeCtx(f);
  const p = parentOf(ctx, linked as Card)!;
  assert.equal(p.card, null);
  assert.equal(p.other?.did, 'terminal:1');
  assert.ok(isShown(ctx, 'terminal:1'));
  const [item] = backToParentItems(ctx, linked as Tab);
  assert.equal(item.label, 'Back to bash');
  assert.equal(item.enabled, true);
  item.run!();
  assert.deepEqual(f.shown.map((o) => o.window), ['sub-1']);
});

test('부모가 어느 창에도 없으면 Back to 는 (closed)', () => {
  const ctx = fakeCtx({ groups: [{ id: 0, tabs: [linked], activeTabId: linked.id }], others: [], shown: [] });
  const [item] = backToParentItems(ctx, linked as Tab);
  assert.equal(item.label, 'Back to bash (closed)');
  assert.equal(item.enabled, false);
  assert.ok(!isShown(ctx, 'terminal:1'));
});
