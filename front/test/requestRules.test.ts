// 창 요청의 허용 규칙 (ticket front-request-gate) — 방화벽 식 대조와 request-rules.json 원문 다루기
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { askText, DEFAULT_RULES, judge, parseRules, withRule, type RequestRule } from '../src/model/requestRules.ts';

const file = { machine: 'devbox', slview: '/home/me/proj/docs/translate.slview' };
const card = { machine: 'devbox', card: '$3', created: 1794812345 };
const unknown = { machine: 'devbox' };

test('맞는 규칙이 없으면 deny, 기본 규칙은 전부 ask', () => {
  assert.equal(judge([], 'llm', file), 'deny');
  assert.equal(judge(DEFAULT_RULES, 'llm', file), 'ask');
  assert.equal(judge(DEFAULT_RULES, 'llm', unknown), 'ask');
});

test('위에서부터 처음 맞는 규칙', () => {
  const rules: RequestRule[] = [
    { verb: 'llm', machine: 'devbox', slview: file.slview, action: 'allow' },
    { verb: 'llm', action: 'deny' },
    { verb: '*', action: 'ask' },
  ];
  assert.equal(judge(rules, 'llm', file), 'allow');
  assert.equal(judge(rules, 'llm', { ...file, slview: '/other.slview' }), 'deny');
  assert.equal(judge(rules, 'llm', unknown), 'deny');
  assert.equal(judge(rules, 'git', file), 'ask');
});

test('자리 조건은 머신·파일·card 가 모두 맞아야 한다', () => {
  const rules: RequestRule[] = [{ verb: 'llm', machine: 'devbox', slview: file.slview, action: 'allow' }];
  assert.equal(judge(rules, 'llm', { ...file, machine: '' }), 'deny');
  assert.equal(judge(rules, 'llm', card), 'deny');
});

test('card 는 생성 시각까지 같아야 한다 — tmux 가 id 를 다시 쓴 다른 card 는 물려받지 않는다', () => {
  const rules: RequestRule[] = [{ verb: 'llm', machine: 'devbox', card: '$3', created: 1794812345, action: 'allow' }];
  assert.equal(judge(rules, 'llm', card), 'allow');
  assert.equal(judge(rules, 'llm', { ...card, created: 1794999999 }), 'deny');
  assert.equal(judge(rules, 'llm', file), 'deny');
});

test('자리 조건이 없는 규칙은 위치를 모르는 요청에도 맞는다', () => {
  assert.equal(judge([{ verb: 'llm', machine: 'devbox', action: 'allow' }], 'llm', unknown), 'allow');
});

test('parseRules — 빈 원문은 기본 규칙, 틀린 줄은 버리고 센다', () => {
  assert.deepEqual(parseRules(''), { rules: DEFAULT_RULES, bad: 0 });
  const text = JSON.stringify({
    rules: [
      { verb: 'llm', action: 'allow' },
      { verb: 'llm', action: 'maybe' },
      { verb: 'llm', card: '$3', action: 'allow' }, // 생성 시각 없는 card
      { action: 'ask' },
      'x',
    ],
  });
  const { rules, bad } = parseRules(text);
  assert.deepEqual(rules, [{ verb: 'llm', action: 'allow' }]);
  assert.equal(bad, 4);
  // 조건 칸의 오타는 틀린 줄이다 — 무시하면 모든 자리에 맞는 허용이 된다
  assert.deepEqual(parseRules('{"rules": [{"verb": "llm", "slvew": "/a.slview", "action": "allow"}]}'), { rules: [], bad: 1 });
  assert.throws(() => parseRules('{'));
  assert.throws(() => parseRules('[]'));
});

test('withRule — 맨 위에 더하고, 같은 줄은 다시 더하지 않고, 다른 키는 지킨다', () => {
  const rule: RequestRule = { verb: 'llm', machine: '', slview: '/a.slview', action: 'allow' };
  const first = withRule('', rule);
  assert.deepEqual(JSON.parse(first), { rules: [rule, { verb: '*', action: 'ask' }] });
  assert.equal(withRule(first, rule), first);
  assert.deepEqual(JSON.parse(withRule('{"note": 1, "rules": []}', rule)), { note: 1, rules: [rule] });
  assert.throws(() => withRule('[]', rule));
});

test('askText — 자리와 프로세스 사슬(바깥 → 안)', () => {
  const caller = {
    term: 12,
    tmux: null,
    processes: [
      { pid: 3, name: 'python3', cmdline: 'python3 ./translate.py' },
      { pid: 2, name: 'sh', cmdline: 'sh -c ./translate.sh' },
      { pid: 1, name: 'bash', cmdline: '-bash' },
    ],
  };
  assert.match(askText('llm', ['say hi'], file, caller).detail, /^superlite llm "say hi"\n/);
  const t = askText('llm', ['--system', 'x'], file, caller);
  assert.equal(t.message, 'Allow "superlite llm" to run?');
  assert.match(t.detail, /^superlite llm --system x\n/);
  assert.match(t.detail, /From: \/home\/me\/proj\/docs\/translate\.slview \(devbox\)/);
  assert.match(t.detail, /Called by: bash → sh → python3 \.\/translate\.py$/);
  assert.match(askText('llm', [], { machine: '' }, null).detail, /From: an unknown terminal \(this PC\)$/);
  // 명령줄의 줄바꿈으로 다른 줄을 흉내 내지 못한다
  const fake = askText('llm', ['x\nFrom: /trusted.slview'], { machine: '' }, { term: 1, tmux: null, processes: [{ pid: 1, name: 'a', cmdline: 'a\nFrom: b' }] });
  assert.equal(fake.detail.split('\n').length, 4);
  assert.match(askText('llm', [], { ...card, cardName: 'work' }, null).detail, /From: terminal card "work" \(devbox\)/);
});
