// 플러그인 env 이름 수준 (ticket plugin-verb-env, 사용자 확정 2026-10-22) — `node --test front/test/pluginEnv.test.ts` (Node 22 타입 스트리핑).
// src 밖이라 vue-tsc 빌드 대상이 아니다
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { declaredEnv, envLevel, envLevelOf } from '../src/model/pluginEnv.ts';

test('안전 목록은 경고 없음', () => {
  for (const n of ['SLCODE_SESSION_ID', 'SUPERLITE_SERVICE_OWNER', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID']) assert.equal(envLevelOf(n), 'none', n);
});

test('비밀값으로 보이는 이름은 strong — 안전 목록보다 먼저', () => {
  for (const n of ['GITHUB_TOKEN', 'OPENAI_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'PGPASSWORD', 'DB_PW', 'SSH_AUTH_SOCK', 'GIT_CREDENTIALS', 'MY_APIKEY', 'SLCODE_API_KEY', 'npm_token']) {
    assert.equal(envLevelOf(n), 'strong', n);
  }
});

test('짧은 말은 조각으로만 — PWD·GIT_AUTHOR_NAME·KEYBOARD 는 weak', () => {
  for (const n of ['PWD', 'GIT_AUTHOR_NAME', 'KEYBOARD_LAYOUT', 'HOME', 'TERM']) assert.equal(envLevelOf(n), 'weak', n);
});

test('목록은 가장 높은 수준', () => {
  assert.equal(envLevel([]), 'none');
  assert.equal(envLevel(['SLCODE_SESSION_ID']), 'none');
  assert.equal(envLevel(['SLCODE_SESSION_ID', 'HOME']), 'weak');
  assert.equal(envLevel(['HOME', 'GITHUB_TOKEN']), 'strong');
});

test('ctx.env 를 받는 것은 새 방식 main 플러그인뿐', () => {
  assert.deepEqual(declaredEnv({ apiVersion: 2, env: ['A', 'B'] }), ['A', 'B']);
  assert.deepEqual(declaredEnv({ env: ['A'] }), [], '기존 방식');
  assert.deepEqual(declaredEnv({ apiVersion: 2, type: 'ui', env: ['A'] }), [], 'ui');
  assert.deepEqual(declaredEnv({ apiVersion: 2 }), []);
});
