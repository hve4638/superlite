import { test } from 'node:test';
import assert from 'node:assert/strict';
import { schemaFromText, strictSchema } from '../src/model/llmSchema.ts';

const err = (text: string): string => {
  try {
    schemaFromText(text);
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error(`no error for ${text}`);
};

test('one-line notation with types, lists, optional and comments', () => {
  assert.deepEqual(schemaFromText('{ title: string, tags: string[], n: integer; ok: boolean, x: number[][], summary?: string /* 세 문장 이내 */ }'), {
    type: 'object',
    properties: {
      title: { type: 'string' },
      tags: { type: 'array', items: { type: 'string' } },
      n: { type: 'integer' },
      ok: { type: 'boolean' },
      x: { type: 'array', items: { type: 'array', items: { type: 'number' } } },
      summary: { type: ['string', 'null'], description: '세 문장 이내' },
    },
    required: ['title', 'tags', 'n', 'ok', 'x', 'summary'],
    additionalProperties: false,
  });
});

test('multi-line notation: line breaks separate, // after the comma describes the field', () => {
  const s = schemaFromText(`{
  title: string,
  summary: string,  // 세 문장 이내
  status: "todo" | "done"  // 글에 완료 표시가 있으면 done
  "quoted key": { inner?: 'a' | 'b' } // nested
  제목: string
}`);
  assert.deepEqual(s.properties, {
    title: { type: 'string' },
    summary: { type: 'string', description: '세 문장 이내' },
    status: { type: 'string', enum: ['todo', 'done'], description: '글에 완료 표시가 있으면 done' },
    'quoted key': {
      type: 'object',
      properties: { inner: { type: ['string', 'null'], enum: ['a', 'b', null] } },
      required: ['inner'],
      additionalProperties: false,
      description: 'nested',
    },
    제목: { type: 'string' },
  });
  assert.deepEqual(s.required, ['title', 'summary', 'status', 'quoted key', '제목']);
});

test('union continues on the next line', () => {
  assert.deepEqual(schemaFromText('{\n  s: "a"\n    | "b"\n  t: string\n}').properties, { s: { type: 'string', enum: ['a', 'b'] }, t: { type: 'string' } });
});

test('notation errors carry the position', () => {
  assert.equal(err('{ title string }'), `expected ':' after "title" (column 9)`);
  assert.equal(err('{ a: strin }'), 'unknown type "strin" (use string, number, integer, boolean, T[], { … } or "a" | "b") (column 6)');
  assert.equal(err('{\n  a: string\n  b string\n}'), `expected ':' after "b" (line 3, column 5)`);
  assert.equal(err('{ a: string b: string }'), `expected ',', ';', a line break or '}' after the type of "a", got 'b' (column 13)`);
  assert.equal(err('{ a: string, a: number }'), 'duplicate field "a" (column 14)');
  assert.equal(err('string'), 'the schema must be an object type { … } (column 1)');
  // 파일 끝 줄바꿈은 여러 줄로 치지 않는다
  assert.equal(err('{ a string }\n'), `expected ':' after "a" (column 5)`);
  assert.equal(err('{ a: string } x'), `unexpected 'x' after the closing '}' (column 15)`);
  assert.equal(err('{ a: string'), `missing '}' for the '{' (column 1)`);
  assert.equal(err('{\n  a: {\n    b: string,\n'), `missing '}' for the '{' (line 2, column 6)`);
  assert.match(err('{ /** doc */ a: string }'), /^comments are only allowed after a field's type/);
  // 같은 줄에 다음 칸이 오는 구분자 뒤 주석은 어느 칸의 설명인지 헷갈린다
  assert.equal(err('{ a: string, /* about b */ b: number }'), `comments are only allowed after a field's type (they describe that field) (column 14)`);
  assert.match(err('// header\n{ a: string }'), /^comments are only allowed/);
  assert.match(err('{ a: string | null }'), /^only quoted values can be joined with '\|' \(for a field that may be null, write k\?: T\)/);
  assert.match(err('{ a: "x" | string }'), /^expected a quoted value after '\|'/);
  assert.match(err('{ a: string /* open }'), /^unterminated comment/);
  assert.match(err('{ a: "x }'), /^unterminated string/);
  assert.match(err('{ a: string[ }'), /^expected '\]' after '\['/);
  // JSON 짧은 표기·간결 문법은 받지 않는다 — 짧은 표기는 JSON 이라 정식 스키마로 가고, 간결 문법은 표기 오류
  assert.match(err('title, age int'), /^the schema must be an object type/);
});

test('valid JSON is a JSON Schema; strict rules are filled without touching the original', () => {
  const orig = {
    type: 'object',
    properties: {
      a: { type: 'string' },
      b: { type: 'array', items: { type: 'object', properties: { c: { type: 'integer' } } } },
      d: { anyOf: [{ type: 'object', properties: { e: { type: 'string' } } }, { type: 'null' }] },
      f: { $ref: '#/$defs/g' },
    },
    required: ['b'],
    $defs: { g: { type: 'object', properties: { h: { type: 'string' } }, additionalProperties: true } },
  };
  const before = structuredClone(orig);
  const s = strictSchema(orig);
  assert.deepEqual(orig, before);
  assert.equal(s.additionalProperties, false);
  assert.deepEqual(s.required, ['b', 'a', 'd', 'f']);
  // required 에 없던 칸은 null 도 받는 필수 칸 (k? 와 같다) — 종류가 없는 노드는 anyOf 로
  assert.deepEqual((s.properties as Record<string, unknown>).a, { type: ['string', 'null'] });
  assert.deepEqual(((s.properties as Record<string, Record<string, unknown>>).d.anyOf as unknown[]).at(-1), { type: 'null' });
  assert.deepEqual((s.properties as Record<string, unknown>).f, { anyOf: [{ $ref: '#/$defs/g' }, { type: 'null' }] });
  const p = s.properties as Record<string, Record<string, unknown>>;
  assert.deepEqual(p.b.items, { type: 'object', properties: { c: { type: ['integer', 'null'] } }, additionalProperties: false, required: ['c'] });
  assert.deepEqual((p.d.anyOf as unknown[])[0], { type: 'object', properties: { e: { type: ['string', 'null'] } }, additionalProperties: false, required: ['e'] });
  // 사용자가 적은 additionalProperties 는 그대로 둔다
  assert.equal(((s.$defs as Record<string, Record<string, unknown>>).g).additionalProperties, true);
  assert.deepEqual(schemaFromText(JSON.stringify(orig)), s);
  assert.equal(err('"string"'), 'a JSON Schema must be an object');
  assert.equal(err('[1]'), 'a JSON Schema must be an object');
});

test('field names that live on Object.prototype are ordinary fields', () => {
  const s = schemaFromText('{ constructor: string, __proto__: number, toString: boolean }');
  assert.deepEqual(Object.keys(s.properties as object), ['constructor', '__proto__', 'toString']);
  assert.deepEqual(s.required, ['constructor', '__proto__', 'toString']);
  assert.equal(JSON.stringify(s.properties), '{"constructor":{"type":"string"},"__proto__":{"type":"number"},"toString":{"type":"boolean"}}');
});

test('string escapes in quoted values', () => {
  assert.deepEqual((schemaFromText('{ s: "a\\nb" | \'it\\\'s\' }').properties as Record<string, unknown>).s, { type: 'string', enum: ['a\nb', "it's"] });
  assert.match(err('{ s: "a\\\nb" }'), /^unterminated string/);
});

test('almost-JSON is reported as JSON, a BOM is ignored', () => {
  assert.match(err('{"type":"object","properties":{"a":{"type":"string"}},}'), /^not valid JSON: /);
  const s = schemaFromText('\uFEFF{"type":"object","properties":{"a":{"type":"string"}}}');
  assert.deepEqual(s.required, ['a']);
  // 따옴표 친 칸 이름은 TypeScript 표기에서도 된다
  assert.deepEqual(schemaFromText('{ "a b": string }').required, ['a b']);
});

test('a JSON Schema field outside required becomes nullable like k?', () => {
  const s = strictSchema({ type: 'object', properties: { s: { type: 'string', enum: ['x'] }, n: { type: ['integer', 'null'] }, r: { type: 'string' } }, required: ['r'] });
  assert.deepEqual(s.properties, { s: { type: ['string', 'null'], enum: ['x', null] }, n: { type: ['integer', 'null'] }, r: { type: 'string' } });
  assert.deepEqual(s.required, ['r', 's', 'n']);
  // 같은 스키마를 TypeScript 표기로 적은 것과 같다
  assert.deepEqual(schemaFromText('{ r: string, s?: "x" }').properties, strictSchema({ type: 'object', properties: { r: { type: 'string' }, s: { type: 'string', enum: ['x'] } }, required: ['r'] }).properties);
});
