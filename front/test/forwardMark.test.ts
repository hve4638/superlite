// 외부 열기 표시 (ticket url-tab-external-forward-mark) — `node --test front/test/forwardMark.test.ts` (Node 22 타입 스트리핑).
// UrlView 는 포워드 포트가 바뀔 때마다 forwardPortChanged 를 부른다 (반납은 null). 표시는 외부 브라우저가 끊길 때 지워진다
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forwardMarked, forwardPortChanged, markExternalOpen } from '../src/model/forwardMark.ts';

test('포워드 주소로 연 탭만 칠한다', () => {
  markExternalOpen('url:a', null); // 로컬 세션·토글 꺼짐·https — 원래 주소로 열었다
  assert.equal(forwardMarked('url:a'), false);
  markExternalOpen('url:a', 40001);
  assert.equal(forwardMarked('url:a'), true);
  forwardPortChanged('url:a', null);
});

test('반납(토글 끔·대상 바뀜·탭 닫힘·재마운트)이면 지운다', () => {
  markExternalOpen('url:b', 40002);
  forwardPortChanged('url:b', null);
  assert.equal(forwardMarked('url:b'), false);
});

test('새로고침이 같은 포트를 받으면 남고, 새 포트면 지운다', () => {
  markExternalOpen('url:c', 40003);
  forwardPortChanged('url:c', 40003);
  assert.equal(forwardMarked('url:c'), true);
  forwardPortChanged('url:c', 40004);
  assert.equal(forwardMarked('url:c'), false);
});

test('새 포트에서 다시 외부로 열면 다시 칠한다', () => {
  markExternalOpen('url:d', 40005);
  forwardPortChanged('url:d', 40006);
  markExternalOpen('url:d', 40006);
  assert.equal(forwardMarked('url:d'), true);
  forwardPortChanged('url:d', null);
});

test('표시는 탭마다 — 같은 대상을 공유하는 다른 탭은 칠하지 않는다', () => {
  markExternalOpen('url:e', 40007);
  forwardPortChanged('url:f', 40007);
  assert.equal(forwardMarked('url:e'), true);
  assert.equal(forwardMarked('url:f'), false);
  forwardPortChanged('url:e', null);
});
