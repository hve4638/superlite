// card 그룹 경로·묶음 나무 (model/cardGroup, ticket card-group-anonymous-nested)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cardTree, groupNameError, inGroup, parentGroup, resolveGroup, type Bundle, type GroupNode } from '../src/model/cardGroup.ts';

test('resolveGroup — 절대·상대 경로', () => {
  assert.equal(resolveGroup('BACKEND', 'X/Y'), 'BACKEND');
  assert.equal(resolveGroup('BACKEND/REVIEW', null), 'BACKEND/REVIEW');
  assert.equal(resolveGroup('BACKEND/', null), 'BACKEND');
  assert.equal(resolveGroup('.', 'A/B'), 'A/B');
  assert.equal(resolveGroup('.', null), null);
  assert.equal(resolveGroup('..', 'A/B'), 'A');
  assert.equal(resolveGroup('..', 'A'), null);
  assert.equal(resolveGroup('../..', 'A'), null, '맨 위를 넘는 .. 은 그룹 없음');
  assert.equal(resolveGroup('./C', 'A/B'), 'A/B/C');
  assert.equal(resolveGroup('./C', null), 'C');
  assert.equal(resolveGroup('../C', 'A/B'), 'A/C');
  // 상대 표기는 맨 앞에서만 — 중간의 . 과 .. 은 이름이 될 수 없어 거절
  assert.throws(() => resolveGroup('a/../b', null));
  assert.throws(() => resolveGroup('a//b', null));
  assert.throws(() => resolveGroup('', null));
  assert.throws(() => resolveGroup(' a', null));
});

test('groupNameError·parentGroup·inGroup', () => {
  assert.equal(groupNameError('REVIEW'), null);
  for (const bad of ['', ' ', 'a/b', '.', '..', 'a ']) assert.notEqual(groupNameError(bad), null, JSON.stringify(bad));
  assert.equal(parentGroup('A/B/C'), 'A/B');
  assert.equal(parentGroup('A'), null);
  assert.equal(parentGroup(null), null);
  assert.equal(inGroup('A/B', 'A'), true);
  assert.equal(inGroup('A', 'A'), true);
  assert.equal(inGroup('AB', 'A'), false, '이름이 앞부분만 같은 그룹은 안쪽이 아니다');
  assert.equal(inGroup(null, 'A'), false);
});

type C = { id: string; group: string | null; owner?: string; pinned?: boolean };
function show(cards: C[]): string {
  const tree = cardTree(cards, (c) => c.group, (c) => cards.find((x) => x.id === c.owner), (c) => c.pinned === true);
  const bundle = (b: Bundle<C>): string => (b.kids.length > 0 ? `${b.card.id}{${b.kids.map(bundle).join(' ')}}` : b.card.id);
  const group = (g: GroupNode<C>): string => `[${g.path}:${g.size} ${[...g.items.map(bundle), ...g.groups.map(group)].join(' ')}]`;
  return [...tree.items.map(bundle), ...tree.groups.map(group)].join(' ');
}

test('cardTree — 그룹 밖이 앞, 그룹은 첫 구성원 순서, 고정된 것이 구역의 앞', () => {
  assert.equal(show([
    { id: 'a', group: 'G' }, { id: 'b', group: null }, { id: 'c', group: 'G', pinned: true }, { id: 'd', group: 'H' }, { id: 'e', group: null, pinned: true },
  ]), 'e b [G:2 c a] [H:1 d]');
});

test('cardTree — 안쪽 그룹과 card 없는 중간 그룹', () => {
  assert.equal(show([{ id: 'a', group: 'A/B' }, { id: 'b', group: 'A' }, { id: 'c', group: 'X/Y/Z' }]), '[A:2 b [A/B:1 a]] [X:1 [X/Y:1 [X/Y/Z:1 c]]]');
});

test('cardTree — 아래 card 는 덱 순서와 무관하게 주인의 묶음에 서고 그룹은 주인을 따른다', () => {
  assert.equal(show([
    { id: 'w1', group: 'OLD', owner: 'lead' }, { id: 'x', group: null }, { id: 'lead', group: 'G', owner: 'orch' }, { id: 'orch', group: 'G' },
    { id: 'w2', group: 'G', owner: 'lead', pinned: true },
  ]), 'x [G:4 orch{lead{w2 w1}}]');
});

test('cardTree — 목록에 없는 주인·순환은 주인 없는 것으로', () => {
  assert.equal(show([{ id: 'a', group: null, owner: 'gone' }, { id: 'b', group: null, owner: 'c' }, { id: 'c', group: null, owner: 'b' }]).includes('a'), true);
  const s = show([{ id: 'b', group: null, owner: 'c' }, { id: 'c', group: null, owner: 'b' }]);
  assert.equal(['b{c}', 'c{b}'].includes(s), true, s);
});
