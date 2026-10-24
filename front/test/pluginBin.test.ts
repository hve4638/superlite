// 플러그인 명령 이름 겹침 (ticket plugin-command-path, 사용자 확정 2026-10-24) — `node --test front/test/pluginBin.test.ts` (Node 22 타입 스트리핑).
// src 밖이라 vue-tsc 빌드 대상이 아니다
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { binClash, binTaken, declaredBin } from '../src/model/pluginBin.ts';

const rec = (id: string, bin: Record<string, string>, extra: Record<string, unknown> = {}) =>
  ({ id, machine: '', manifest: { id, version: '1', main: 'm.js', apiVersion: 2, bin }, status: 'active', main: true, mainBad: false, ...extra }) as never;

test('새 방식 workspace 만 선언을 읽는다', () => {
  assert.deepEqual(declaredBin({ apiVersion: 2, bin: { slcode: 'bin/slcode' } }), ['slcode']);
  assert.deepEqual(declaredBin({ bin: { slcode: 'bin/slcode' } }), [], '기존 방식');
  assert.deepEqual(declaredBin({ apiVersion: 2, type: 'ui', bin: { slcode: 'x' } }), [], 'ui');
});

test('같은 머신의 다른 플러그인이 쓰는 이름은 설치 불가 — 꺼진 것도, 같은 id 는 견주지 않는다', () => {
  const list = [rec('slcode', { slcode: 'bin/slcode' }, { status: 'disabled' }), rec('r', { tool: 'x' }, { machine: 'devbox' })];
  assert.match(binTaken(list, 'other', ['slcode'], '') ?? '', /already provided by slcode/);
  assert.equal(binTaken(list, 'slcode', ['slcode'], ''), null, '같은 플러그인의 다른 버전');
  assert.equal(binTaken(list, 'other', ['tool'], ''), null, '다른 머신의 이름');
  assert.match(binTaken(list, 'other', ['tool'], 'devbox') ?? '', /on devbox/);
});

test('이미 겹친 두 켜진 플러그인은 행 사유 — 한쪽이 꺼지면 없다', () => {
  const a = rec('a', { dup: 'x' });
  const b = rec('b', { dup: 'y' });
  assert.match(binClash([a, b], a) ?? '', /"dup".*b also declares/);
  const off = rec('b', { dup: 'y' }, { status: 'disabled' });
  assert.equal(binClash([a, off], a), undefined);
});
