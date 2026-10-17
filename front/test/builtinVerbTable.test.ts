// 데몬의 내장 동사 표 (backend/daemon/src/verbs.json) 는 창의 registerVerb 와 이름·help·args·숨김이 같아야 한다 — 셸 심의 `agents.md` 는
// 창을 거치지 않고 데몬의 표로 사용법을 만든다 (ticket superlite-agent-skills, 사용자 결정 2026-10-16). advertise·normal 구분과
// description 은 표에만 있다. 소스를 읽어 대조한다 — verbs 모듈은 창 전체를 끌어와 node 에서 import 할 수 없다 (reservedVerbs.test.ts 와 같은 방식)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..', '..');

interface Arg {
  name: string;
  kind: string;
  value?: string;
  variadic?: boolean;
  required?: boolean;
}

/** registerVerb({ name, help, hidden?, args?, run }) — 인자 객체는 한 줄씩이고 name·kind 가 앞에 온다. 인자의 help 는 표에 없다 */
function frontVerbs(): Map<string, { help: string; hidden: boolean; args: Arg[] }> {
  const model = join(root, 'front/src/model');
  const out = new Map<string, { help: string; hidden: boolean; args: Arg[] }>();
  for (const f of readdirSync(model).filter((f) => f.endsWith('.ts'))) {
    const src = readFileSync(join(model, f), 'utf8');
    const re = /registerVerb\(\{\s*name:\s*'([^']+)',\s*help:\s*'((?:[^'\\]|\\.)*)',([\s\S]*?)\n\s*(?:async\s+)?run[(:]/g;
    for (const m of src.matchAll(re)) {
      const args: Arg[] = [];
      const block = m[3].match(/args:\s*\[([\s\S]*)\]/);
      for (const o of block?.[1].matchAll(/\{\s*name:\s*'([^']+)',\s*kind:\s*'([^']+)'([^}]*)\}/g) ?? []) {
        const a: Arg = { name: o[1], kind: o[2] };
        const v = o[3].match(/value:\s*'([^']+)'/);
        if (v) a.value = v[1];
        if (/variadic:\s*true/.test(o[3])) a.variadic = true;
        if (/required:\s*true/.test(o[3])) a.required = true;
        args.push(a);
      }
      out.set(m[1], { help: m[2].replace(/\\(.)/g, '$1'), hidden: /^\s*hidden:\s*true,/m.test(m[3]), args });
    }
  }
  return out;
}

test('the daemon verb table matches the built-in verbs', () => {
  const front = frontVerbs();
  assert.ok(front.size >= 15, `found only ${front.size} built-in verbs`);
  const table = JSON.parse(readFileSync(join(root, 'backend/daemon/src/verbs.json'), 'utf8')) as ({ name: string; help: string; visibility: string; args: Arg[] })[];
  const names = table.map((v) => v.name);
  assert.deepEqual([...front.keys()].filter((n) => !names.includes(n)), [], 'add these verbs to verbs.json');
  assert.deepEqual(names.filter((n) => !front.has(n)), [], 'these verbs.json entries have no registerVerb');
  for (const v of table) {
    const f = front.get(v.name)!;
    assert.equal(v.help, f.help, `${v.name}: help differs`);
    assert.equal(v.visibility === 'hidden', f.hidden, `${v.name}: hidden differs`);
    assert.deepEqual(v.args, f.args, `${v.name}: args differ`);
  }
});
