// 플러그인 버전 높낮이 검증 (Plugins 뷰 Upgrade·Older·Other) — `node --test front/test/pluginVersion.test.ts` (Node 22 타입 스트리핑).
// src 밖이라 vue-tsc 빌드 대상이 아니다. depends 의 버전 범위(사용자 결정 2026-11-08)는 npm semver 의 satisfies 와 같은 기대값이다 — 데몬 main 호스트
// (backend/daemon/src/pluginhost.mjs)의 사본도 같은 표를 따른다
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDep, satisfies, versionStep } from '../src/model/pluginVersion.ts';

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

test('항목은 id 와 범위로 나뉜다', () => {
  assert.deepEqual(parseDep('slcode-plugin'), { id: 'slcode-plugin', range: '' });
  assert.deepEqual(parseDep('slcode-plugin^1.4.0'), { id: 'slcode-plugin', range: '^1.4.0' });
  assert.deepEqual(parseDep('a >=1.4.0   <2.0.0 '), { id: 'a', range: '>=1.4.0 <2.0.0' });
  assert.deepEqual(parseDep('a 1.2.3'), { id: 'a', range: '1.2.3' }, '연산자 없는 판은 띄워 쓴다');
  assert.deepEqual(parseDep('a1.2.3'), { id: 'a1.2.3', range: '' }, '붙이면 id 의 일부');
  for (const bad of ['', '^1.0.0', 'a^1.0', 'a>=1.x', 'a 1.0.0 || 2.0.0', 'a^', 'a-1.0.0 - 2.0.0']) assert.equal(parseDep(bad), null, bad);
});

test('^ 는 왼쪽에서 처음 나오는 0 아닌 자리를 고정한다', () => {
  const table: [string, string, boolean][] = [
    ['^1.4.0', '1.4.0', true],
    ['^1.4.0', '1.9.9', true],
    ['^1.4.0', '2.0.0', false],
    ['^1.4.0', '1.3.9', false],
    ['^0.5.1', '0.5.9', true],
    ['^0.5.1', '0.6.0', false],
    ['^0.5.1', '0.5.0', false],
    ['^0.0.3', '0.0.3', true],
    ['^0.0.3', '0.0.4', false],
    ['~1.4.2', '1.4.9', true],
    ['~1.4.2', '1.5.0', false],
    ['~0.5.1', '0.5.3', true],
    ['>=1.4.0 <2.0.0', '1.9.0', true],
    ['>=1.4.0 <2.0.0', '2.0.0', false],
    ['>1.0.0', '1.0.0', false],
    ['<=1.0.0', '1.0.0', true],
    ['1.2.3', '1.2.3', true],
    ['=1.2.3', '1.2.4', false],
    ['', 'anything', false],
  ];
  for (const [range, v, want] of table) assert.equal(satisfies(v, range), want, `${v} in ${range}`);
});

test('prerelease 는 semver 우선순위와 npm 규칙을 따른다', () => {
  assert.equal(satisfies('2.0.0-alpha', '^1.4.0'), false, '상한 판의 prerelease 도 넣지 않는다');
  assert.equal(satisfies('1.5.0-beta', '^1.4.0'), false, '다른 판의 prerelease 는 맞지 않는다');
  assert.equal(satisfies('1.4.0-beta.2', '^1.4.0-beta.1'), true, '같은 판의 prerelease 를 적었으면 비교한다');
  assert.equal(satisfies('1.4.0-beta.1', '^1.4.0-beta.2'), false);
  assert.equal(satisfies('1.4.0-beta.11', '>=1.4.0-beta.2'), true, '숫자 식별자는 숫자로');
  assert.equal(satisfies('1.4.0-alpha', '>=1.4.0-1'), true, '숫자 식별자가 문자보다 낮다');
  assert.equal(satisfies('1.4.0', '<1.4.0-rc.1'), false, 'prerelease 는 같은 판보다 낮다');
  assert.equal(satisfies('1.4.0+build.5', '1.4.0'), true, '빌드 메타데이터는 보지 않는다');
});
