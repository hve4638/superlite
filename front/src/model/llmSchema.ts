// LLM 구조화된 출력의 스키마 (ticket llm-output-options, 사용자 결정 2026-11-20) — `sl llm --schema` 와 api.llm.experiment.chat 의 schema 를
// 공급자에게 보낼 JSON Schema 로 바꾼다. 글이 올바른 JSON 이면 정식 JSON Schema, 아니면 TypeScript 타입 표기 일부로 읽는다
// (`{ title: string }` 은 칸 이름에 따옴표가 없어 JSON 이 아니므로 둘이 섞이지 않는다). 표기는 string·number·boolean·integer(superlite
// 가 더한 이름)·T[]·{…}·"a" | "b"·k?: T, 칸 설명은 칸의 종류 뒤 주석(// 또는 /* */). 보내기 전에 strict 규칙을 채운다 — 모든 객체에
// additionalProperties:false, 모든 칸이 required (k? 는 칸을 빼는 대신 null 을 허용하는 필수 칸). 창 전체를 끌어오지 않는 순수 모듈이라
// node 단위 테스트가 바로 import 한다 (front/test/llmSchema.test.ts)

type Schema = Record<string, unknown>;

/** 글 → JSON Schema (strict 규칙을 채운 것). 표기 오류는 위치를 담은 Error — 호출자가 `--schema: ` 같은 머리를 붙인다 */
export function schemaFromText(text: string): Schema {
  // BOM — Windows 편집기·PowerShell 이 붙인다. 남기면 JSON.parse 가 실패해 정식 스키마가 TypeScript 표기로 읽힌다
  const t = text.replace(/^\uFEFF/, '');
  let json: unknown;
  try {
    json = JSON.parse(t);
  } catch (e) {
    // 끝 쉼표·주석이 든 JSON Schema 는 따옴표 친 칸 이름과 글자 값 때문에 TypeScript 표기로도 풀린다 — 엉뚱한 스키마를 말없이 보내지
    // 않게, JSON Schema 의 열쇠말이 따옴표 친 칸 이름으로 있으면 JSON 오류를 보인다
    if (/"(type|properties|\$schema)"\s*:/.test(t)) throw new Error(`not valid JSON: ${(e as Error).message}`);
    return parseTypeNotation(t);
  }
  return strictSchema(json);
}

/** 정식 JSON Schema 객체 → strict 규칙을 채운 사본 (원본은 그대로). 판(draft)은 검사하지 않는다 — 서비스가 거부하면 그 오류를 보인다 */
export function strictSchema(schema: unknown): Schema {
  if (!isObject(schema)) throw new Error('a JSON Schema must be an object');
  return fill(structuredClone(schema));
}

function isObject(v: unknown): v is Schema {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 객체 노드마다 빠진 additionalProperties·required 를 채운다. 사용자가 적은 값은 두되 required 는 모든 칸을 담게 늘린다 — required 에
 *  없던 칸은 TypeScript 표기의 k? 와 같이 null 도 받는 필수 칸으로 바꾼다 (사용자 결정 2026-11-20: 두 표기의 "비어도 되는 칸" 을 같게) */
function fill(s: Schema): Schema {
  const types = Array.isArray(s.type) ? s.type : [s.type];
  if (types.includes('object') || isObject(s.properties)) {
    const keys = isObject(s.properties) ? Object.keys(s.properties) : [];
    if (s.additionalProperties === undefined) s.additionalProperties = false;
    const req = Array.isArray(s.required) ? s.required : [];
    const added = keys.filter((k) => !req.includes(k));
    s.required = [...req, ...added];
    const props = s.properties as Record<string, unknown>;
    for (const k of added) if (isObject(props[k])) props[k] = nullable(props[k]);
  }
  for (const key of ['properties', '$defs', 'definitions']) {
    const m = s[key];
    if (isObject(m)) for (const v of Object.values(m)) if (isObject(v)) fill(v);
  }
  for (const key of ['items', 'anyOf', 'oneOf', 'allOf', 'prefixItems']) {
    const v = s[key];
    for (const x of Array.isArray(v) ? v : [v]) if (isObject(x)) fill(x);
  }
  return s;
}

// ---- TypeScript 표기

type Tok =
  | { k: 'ident'; v: string; at: number }
  | { k: 'str'; v: string; at: number }
  | { k: 'punct'; v: string; at: number }
  /** 줄바꿈 — 칸 구분이 될 수 있다 */
  | { k: 'nl'; at: number }
  | { k: 'comment'; v: string; at: number }
  | { k: 'end'; at: number };

/** 오류 위치 — 한 줄이면 (column C), 여러 줄이면 (line L, column C). 1부터 센다 */
function where(text: string, at: number): string {
  const before = text.slice(0, at);
  const line = before.split('\n').length;
  const col = at - (before.lastIndexOf('\n') + 1) + 1;
  return text.trimEnd().includes('\n') ? `(line ${line}, column ${col})` : `(column ${col})`;
}

function tokenize(text: string): Tok[] {
  const out: Tok[] = [];
  const fail = (msg: string, at: number): never => {
    throw new Error(`${msg} ${where(text, at)}`);
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '\n') {
      out.push({ k: 'nl', at: i++ });
    } else if (/\s/.test(c)) {
      i++;
    } else if (text.startsWith('//', i)) {
      const end = text.indexOf('\n', i);
      const stop = end === -1 ? text.length : end;
      out.push({ k: 'comment', v: text.slice(i + 2, stop).trim(), at: i });
      i = stop;
    } else if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) fail('unterminated comment', i);
      out.push({ k: 'comment', v: text.slice(i + 2, end).trim(), at: i });
      i = end + 2;
    } else if (c === '"' || c === "'") {
      const at = i;
      let v = '';
      i++;
      while (i < text.length && text[i] !== c && text[i] !== '\n') {
        if (text[i] === '\\' && i + 1 < text.length && text[i + 1] !== '\n') {
          i++;
          v += ({ n: '\n', t: '\t', r: '\r' } as Record<string, string>)[text[i]] ?? text[i];
          i++;
          continue;
        }
        v += text[i++];
      }
      if (text[i] !== c) fail('unterminated string', at);
      i++;
      out.push({ k: 'str', v, at });
    } else if (/[\p{L}_$]/u.test(c)) {
      const at = i;
      while (i < text.length && /[\p{L}\p{N}_$]/u.test(text[i])) i++;
      out.push({ k: 'ident', v: text.slice(at, i), at });
    } else if ('{}[]:?,;|'.includes(c)) {
      out.push({ k: 'punct', v: c, at: i++ });
    } else {
      fail(`unexpected '${c}'`, i);
    }
  }
  out.push({ k: 'end', at: text.length });
  return out;
}

const COMMENT_PLACE = "comments are only allowed after a field's type (they describe that field)";

const PRIMITIVES = new Set(['string', 'number', 'boolean', 'integer']);

/** TypeScript 표기 → strict 규칙을 채운 JSON Schema. 맨 바깥은 { … } 여야 한다 (OpenAI 가 최상위 객체만 받는다) */
export function parseTypeNotation(text: string): Schema {
  const toks = tokenize(text);
  let p = 0;
  const fail = (msg: string, t: Tok = toks[p]): never => {
    throw new Error(`${msg} ${where(text, t.at)}`);
  };
  const show = (t: Tok): string => (t.k === 'end' ? 'end of input' : t.k === 'nl' ? 'line break' : t.k === 'str' ? `"${t.v}"` : t.k === 'comment' ? 'a comment' : `'${t.v}'`);
  /** 줄바꿈을 건너뛴다. 주석이 이 자리(칸의 종류 뒤가 아닌 곳)에 있으면 오류 — 칸 앞의 주석은 어느 칸의 설명인지 헷갈린다 */
  const skip = (): void => {
    for (;;) {
      const t = toks[p];
      if (t.k === 'nl') p++;
      else if (t.k === 'comment') fail(COMMENT_PLACE, t);
      else return;
    }
  };
  const isPunct = (v: string): boolean => {
    const t = toks[p];
    return t.k === 'punct' && t.v === v;
  };

  function type(): Schema {
    skip();
    const first = toks[p];
    if (first.k === 'str') {
      const values: string[] = [];
      for (;;) {
        skip();
        const t = toks[p];
        if (t.k !== 'str') fail(`expected a quoted value after '|', got ${show(t)}`);
        values.push((t as { v: string }).v);
        p++;
        // `|` 가 다음 줄에 와도 이어진다 — 칸 구분인 줄바꿈과 겹치지 않게 앞을 들여다본다
        let q = p;
        while (toks[q].k === 'nl') q++;
        const n = toks[q];
        if (n.k === 'punct' && n.v === '|') p = q + 1;
        else break;
      }
      if (isPunct('[')) fail('a list of fixed values is not supported; use string[]');
      return { type: 'string', enum: values };
    }
    let s: Schema;
    if (first.k === 'punct' && first.v === '{') {
      s = object();
    } else if (first.k === 'ident') {
      if (!PRIMITIVES.has(first.v)) fail(`unknown type "${first.v}" (use string, number, integer, boolean, T[], { … } or "a" | "b")`, first);
      p++;
      s = { type: first.v };
    } else {
      return fail(`expected a type, got ${show(first)}`, first);
    }
    while (isPunct('[')) {
      p++;
      if (!isPunct(']')) fail(`expected ']' after '['`);
      p++;
      s = { type: 'array', items: s };
    }
    if (isPunct('|')) fail("only quoted values can be joined with '|' (for a field that may be null, write k?: T)");
    return s;
  }

  function object(): Schema {
    const open = toks[p];
    p++; // {
    // 프로토타입 없는 객체 — constructor·__proto__ 같은 칸 이름도 보통 칸이다
    const properties: Record<string, Schema> = Object.create(null);
    const unclosed = (): never => {
      throw new Error(`missing '}' for the '{' ${where(text, open.at)}`);
    };
    for (;;) {
      skip();
      if (isPunct('}')) {
        p++;
        break;
      }
      const name = toks[p];
      if (name.k === 'end') unclosed();
      if (name.k !== 'ident' && name.k !== 'str') fail(`expected a field name, got ${show(name)}`, name);
      const key = (name as { v: string }).v;
      if (Object.hasOwn(properties, key)) fail(`duplicate field "${key}"`, name);
      p++;
      let optional = false;
      if (isPunct('?')) {
        optional = true;
        p++;
      }
      if (!isPunct(':')) fail(`expected ':' after "${key}"`);
      p++;
      let s = type();
      // 칸 설명 — 종류 뒤, 같은 줄의 주석 (구분자 `,` `;` 앞이든 뒤든)
      const notes: string[] = [];
      let sep = false;
      for (;;) {
        const t = toks[p];
        if (t.k === 'comment') {
          // 구분자 뒤의 주석은 그 줄이 거기서 끝날 때만 이 칸의 것이다 — 같은 줄에 다음 칸이 오면 어느 칸의 설명인지 헷갈린다
          const n = toks[p + 1];
          if (sep && !(n.k === 'nl' || n.k === 'end' || (n.k === 'punct' && n.v === '}'))) fail(COMMENT_PLACE, t);
          notes.push(t.v);
          p++;
        } else if (!sep && t.k === 'punct' && (t.v === ',' || t.v === ';')) {
          sep = true;
          p++;
        } else break;
      }
      const t = toks[p];
      if (t.k === 'end') unclosed();
      if (!sep && t.k !== 'nl' && !(t.k === 'punct' && t.v === '}')) fail(`expected ',', ';', a line break or '}' after the type of "${key}", got ${show(t)}`);
      if (optional) s = nullable(s);
      if (notes.length > 0) s.description = notes.join(' ');
      properties[key] = s;
    }
    // 펼치기는 __proto__ 도 자기 칸으로 옮긴다 (CreateDataProperty) — 결과는 보통 객체
    return { type: 'object', properties: { ...properties }, required: Object.keys(properties), additionalProperties: false };
  }

  skip();
  const top = toks[p];
  if (!(top.k === 'punct' && top.v === '{')) fail('the schema must be an object type { … }', top);
  const s = object();
  skip();
  if (toks[p].k !== 'end') fail(`unexpected ${show(toks[p])} after the closing '}'`);
  return s;
}

/** k? — 칸을 빼는 대신 null 도 받는 필수 칸 (OpenAI strict 가 안내하는 방법). enum 이면 값 목록에도 null 이 있어야 한다. 종류(type)가
 *  없는 노드($ref·anyOf 만 있는 것)는 anyOf 에 null 을 더하거나 anyOf 로 감싼다. 이미 null 을 받으면 그대로 */
function nullable(s: Schema): Schema {
  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    const out: Schema = { ...s, type: types.includes('null') ? types : [...types, 'null'] };
    if (Array.isArray(s.enum) && !s.enum.includes(null)) out.enum = [...s.enum, null];
    return out;
  }
  if (Array.isArray(s.anyOf)) return s.anyOf.some((x) => isObject(x) && x.type === 'null') ? s : { ...s, anyOf: [...s.anyOf, { type: 'null' }] };
  return { anyOf: [s, { type: 'null' }] };
}
