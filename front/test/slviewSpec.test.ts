import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSlview, resolvePath } from '../src/model/slviewSpec.ts';

const SAMPLE = `---
type: pane
pane: [
  { id: '@original', type: file, path: './list.md' },
  { type: preview, path: './list.ko.md' }
]
trigger: [{
  when: 'edit', target: '@original', call: './translate.sh'
}]
---
type: web
url: http://localhost:8080
height: 400px
---
type: terminal
run: npm run dev
---
type: file
path: ../text.pdf
readonly: true
---
`;

test('구상 예시를 섹션·칸·trigger 로 푼다', () => {
  const s = parseSlview(SAMPLE, 'docs/demo');
  assert.equal(s.sections.length, 4);
  assert.deepEqual(s.sections.map((x) => x.error), [undefined, undefined, undefined, undefined]);
  assert.deepEqual(s.sections[0]!.cells, [
    { type: 'file', path: 'docs/demo/list.md', readonly: false, key: 'file:docs/demo/list.md#0', id: '@original' },
    { type: 'preview', path: 'docs/demo/list.ko.md', key: 'preview:docs/demo/list.ko.md#0' },
  ]);
  assert.deepEqual(s.sections[1], { cells: [{ type: 'web', url: 'http://localhost:8080', key: 'web:http://localhost:8080#0' }], height: { px: 400 } });
  assert.deepEqual(s.sections[2]!.cells, [{ type: 'terminal', run: 'npm run dev', key: 'terminal:npm run dev#0' }]);
  assert.deepEqual(s.sections[3]!.cells, [{ type: 'file', path: 'docs/text.pdf', readonly: true, key: 'file:docs/text.pdf#0:ro' }]);
  assert.deepEqual(s.triggers, [{ path: 'docs/demo/list.md', call: './translate.sh' }]);
});

test('target 이 없으면 칸 하나짜리 섹션의 그 칸', () => {
  const s = parseSlview('type: file\npath: a.md\ntrigger:\n  - { when: edit, call: make }\n', '');
  assert.deepEqual(s.triggers, [{ path: 'a.md', call: 'make' }]);
});

test('틀린 섹션은 그 섹션만 error 로, 나머지는 그대로', () => {
  const s = parseSlview('type: nope\n---\ntype: file\npath: a.md\n---\ntype: file\npath: ../../x\n---\ntype: preview\npath: a.txt\n---\ntype: file\npath: a.md\n---\n{ type: file\n', 'd');
  assert.match(s.sections[0]!.error!, /unknown type/);
  assert.equal(s.sections[1]!.error, undefined);
  assert.match(s.sections[2]!.error!, /inside the workspace/);
  assert.match(s.sections[3]!.error!, /only \.html and \.md/);
  assert.match(s.sections[4]!.error!, /already shown/);
  assert.match(s.sections[5]!.error!, /^line \d+:/);
});

test('trigger 오류는 칸을 지우지 않는다', () => {
  const s = parseSlview("type: file\npath: a.md\ntrigger:\n  - { when: edit, target: '@none', call: x }\n", '');
  assert.equal(s.sections[0]!.cells.length, 1);
  assert.match(s.sections[0]!.error!, /no cell with id @none/);
  assert.deepEqual(s.triggers, []);
});

test('같은 터미널·주소는 여러 번 — 열쇠가 순번으로 갈린다', () => {
  const s = parseSlview('type: terminal\n---\ntype: terminal\n', '');
  assert.deepEqual(s.sections.map((x) => x.cells[0]!.key), ['terminal:#0', 'terminal:#1']);
});

test('resolvePath', () => {
  assert.equal(resolvePath('a/b', './c.md'), 'a/b/c.md');
  assert.equal(resolvePath('a/b', '../c.md'), 'a/c.md');
  assert.equal(resolvePath('', 'c.md'), 'c.md');
  assert.equal(resolvePath('a', '../../c.md'), null);
  assert.equal(resolvePath('a', '/etc/passwd'), null);
});

test('note 는 구성 파일 안의 글 — pane 안에도', () => {
  const s = parseSlview('type: note\ntext: |\n  ## 제목\n  본문\n---\ntype: pane\npane:\n  - { type: note, text: hi }\n  - { type: terminal }\n---\ntype: note\n', '');
  assert.deepEqual(s.sections[0]!.cells, [{ type: 'note', text: '## 제목\n본문\n', key: 'note:#0' }]);
  assert.deepEqual(s.sections[1]!.cells.map((c) => c.type), ['note', 'terminal']);
  assert.match(s.sections[2]!.error!, /text is required/);
});

test('높이 — 숫자는 픽셀, N% 는 비율, max-height null 은 한도 없음', () => {
  const s = parseSlview('type: terminal\nheight: 50%\n---\ntype: terminal\nmin-height: 100px\nmax-height: null\n---\ntype: terminal\nmax-height: 80%\n---\ntype: terminal\nmax-height: tall\n---\ntype: terminal\nheight: 400\n', '');
  assert.deepEqual(s.sections[0]!.height, { pct: 50 });
  assert.deepEqual([s.sections[1]!.minHeight, s.sections[1]!.maxHeight], [{ px: 100 }, null]);
  assert.deepEqual(s.sections[2]!.maxHeight, { pct: 80 });
  assert.equal(s.sections[2]!.minHeight, undefined);
  assert.match(s.sections[3]!.error!, /max-height must be/);
  assert.match(s.sections[4]!.error!, /height must be/);
});
