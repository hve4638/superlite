// 내장 동사의 첫 이름은 데몬의 RESERVED (backend/daemon/src/pluginhost.rs) 에 다 있어야 한다 — 데몬은 창이 없어도 셸 동사를 main 으로
// 보낼지 가르므로, 새 내장 동사를 더하고 RESERVED 를 잊으면 그 이름의 main 동사가 내장을 가린다 (ticket plugin-main-renderer 2단계).
// 소스를 읽어 대조한다 — verbs 모듈은 창 전체를 끌어와 node 에서 import 할 수 없다
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..', '..');

test('built-in verb names are reserved in the daemon', () => {
  const rs = readFileSync(join(root, 'backend/daemon/src/pluginhost.rs'), 'utf8');
  const block = rs.match(/const RESERVED: &\[&str\] = &\[([\s\S]*?)\];/);
  assert.ok(block, 'RESERVED not found');
  const reserved = new Set([...block[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]));
  const model = join(root, 'front/src/model');
  const tops = new Set<string>();
  for (const f of readdirSync(model).filter((f) => f.endsWith('.ts'))) {
    const src = readFileSync(join(model, f), 'utf8');
    for (const m of src.matchAll(/registerVerb\(\{\s*name:\s*'([^']+)'/g)) tops.add(m[1].split('.')[0]);
  }
  assert.ok(tops.size >= 10, `found only ${tops.size} built-in verbs`);
  const missing = [...tops].filter((t) => !reserved.has(t));
  assert.deepEqual(missing, [], `add to RESERVED in pluginhost.rs: ${missing.join(', ')}`);
});
