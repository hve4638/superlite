// 플러그인 버전 높낮이 검증 (Plugins 뷰 Upgrade·Older·Other) — `node --test front/test/pluginVersion.test.ts` (Node 22 타입 스트리핑).
// src 밖이라 vue-tsc 빌드 대상이 아니다
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { versionStep } from '../src/model/pluginVersion.ts';

test('사용자 결정 예시 (2026-10-06)', () => {
  assert.equal(versionStep('1.1.0', '1.1.1'), 'upgrade');
  assert.equal(versionStep('1.1.0', '1.1.1-dev'), 'other');
  assert.equal(versionStep('1.1.0-alpha', '1.1.1'), 'upgrade');
  assert.equal(versionStep('1.1.0', '1.1.0-dev'), 'other');
  assert.equal(versionStep('1.1.0-dev', '1.1.0'), 'other');
});

test('숫자로 비교한다 — 자리마다, 앞자리 우선', () => {
  assert.equal(versionStep('1.9.0', '1.10.0'), 'upgrade');
  assert.equal(versionStep('2.0.0', '1.99.99'), 'older');
  assert.equal(versionStep('0.3.0', '0.2.9'), 'older');
  assert.equal(versionStep('1.2.0-alpha', '1.1.0'), 'older');
});

test('같은 버전·꼴이 아닌 버전은 other', () => {
  assert.equal(versionStep('1.1.0', '1.1.0'), 'other');
  assert.equal(versionStep('1.1', '1.2.0'), 'other');
  assert.equal(versionStep('', '1.0.0'), 'other');
  assert.equal(versionStep('1.0.0', 'v1.1.0'), 'other');
});
