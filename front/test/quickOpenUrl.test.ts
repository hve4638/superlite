// Ctrl+P 의 주소 입력 (ticket quickopen-url) — `node --test front/test/quickOpenUrl.test.ts` (Node 22 타입 스트리핑).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { urlOfQuery } from '../src/model/quickOpenUrl.ts';

test('http:// · https:// 로 시작하면 그 주소', () => {
  assert.equal(urlOfQuery('http://localhost:3000/a?b=1'), 'http://localhost:3000/a?b=1');
  assert.equal(urlOfQuery('https://example.com'), 'https://example.com');
});

test('스킴은 대소문자를 가리지 않고, 주소의 대소문자는 그대로 둔다', () => {
  assert.equal(urlOfQuery('HTTPS://Example.com/Path'), 'HTTPS://Example.com/Path');
  assert.equal(urlOfQuery('Http://a'), 'Http://a');
});

test('앞뒤 공백은 뗀다', () => {
  assert.equal(urlOfQuery('  https://example.com \n'), 'https://example.com');
});

test('스킴만 있거나 덜 친 입력은 주소가 아니다', () => {
  for (const q of ['', 'h', 'http', 'https:', 'https:/', 'https://', 'https://  ']) assert.equal(urlOfQuery(q), null, q);
});

test('스킴 없는 주소·다른 스킴·파일 이름은 주소가 아니다', () => {
  for (const q of ['localhost:3000', 'www.example.com', 'ftp://a', 'file:///tmp/a', 'src/http.ts', 'xhttps://a', '>https://a']) {
    assert.equal(urlOfQuery(q), null, q);
  }
});
