// main 다시 띄우기 판정 (plugin.noteMains) — `node --test front/test/pluginMainSig.test.ts` (Node 22 타입 스트리핑).
// src 밖이라 vue-tsc 빌드 대상이 아니다
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mainsReloadNeeded } from '../src/model/pluginMainSig.ts';

test('첫 로드에서 덮은 것이 없으면 다시 띄우지 않는다 — 창을 열 때마다 main 이 끊기지 않게', () => {
  assert.equal(mainsReloadNeeded(undefined, 'a|/p/a|1', false), false);
  assert.equal(mainsReloadNeeded(undefined, '', false), false);
});

test('첫 로드가 동봉판으로 덮었으면 다시 띄운다 — 데몬은 옛 판 main 을 돌리고 있다', () => {
  assert.equal(mainsReloadNeeded(undefined, 'a|/p/a|2', true), true);
});

test('첫 로드가 덮었어도 main 레코드가 없으면 다시 띄우지 않는다', () => {
  assert.equal(mainsReloadNeeded(undefined, '', true), false);
});

test('다시 로드는 서명이 바뀌었을 때만', () => {
  assert.equal(mainsReloadNeeded('a|/p/a|1', 'a|/p/a|1', false), false);
  assert.equal(mainsReloadNeeded('a|/p/a|1', 'a|/p/a|1', true), false);
  assert.equal(mainsReloadNeeded('a|/p/a|1', 'a|/p/a|2', true), true);
  assert.equal(mainsReloadNeeded('a|/p/a|1', '', false), true);
});
