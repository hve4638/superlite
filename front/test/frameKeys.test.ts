// 플러그인 srcdoc iframe 의 우선 키 전달 (ticket plugin-srcdoc-frame-keys) — `node --test front/test/frameKeys.test.ts` (Node 22 타입 스트리핑).
// src 밖이라 vue-tsc 빌드 대상이 아니다
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FRAME_KEYS_BOOT, FRAME_KEYS_SCRIPT, injectFrameKeys } from '../src/model/frameKeys.ts';

const keys = { chords: ['ctrl+shift+p', 'ctrl+`'], codeKeys: { Backquote: '`' } };
const tagAt = (html: string): number => html.indexOf('<script data-superlite-keys=');

test('자리는 relay inject_keys 와 같다 — head 뒤, html 뒤, doctype 뒤, 맨 앞', () => {
  assert.equal(tagAt(injectFrameKeys('<!doctype html><html><head><title>x</title></head></html>', keys)), '<!doctype html><html><head>'.length);
  assert.equal(tagAt(injectFrameKeys('<!DOCTYPE html><HTML lang="ko"><body></body></HTML>', keys)), '<!DOCTYPE html><HTML lang="ko">'.length);
  assert.equal(tagAt(injectFrameKeys('<!doctype html><body>x</body>', keys)), '<!doctype html>'.length);
  assert.equal(tagAt(injectFrameKeys('<p>x</p>', keys)), 0);
});

test('목록은 속성으로 — 따옴표·& 를 이스케이프해 되읽힌다', () => {
  const k = { chords: ['a"b', 'c&d', '<x>'], codeKeys: {} };
  const html = injectFrameKeys('<head></head>', k);
  const m = /data-superlite-keys="([^"]*)"/.exec(html);
  assert.ok(m);
  const back = m[1].replace(/&lt;/g, '<').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  assert.deepEqual(JSON.parse(back), k);
  assert.ok(html.includes(FRAME_KEYS_SCRIPT));
});

test('부트 문자열은 스크립트를 닫는 태그를 품지 않는다 — sandbox srcdoc 의 <script> 안에 들어간다', () => {
  assert.ok(!/<\/script/i.test(FRAME_KEYS_BOOT));
  assert.ok(!/<\/script/i.test(FRAME_KEYS_SCRIPT));
});
