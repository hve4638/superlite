// orchestration 의 slcode.new --env 와 옛 slcode 되돌아가기 (ticket orchestration-slcode-agent-plugin) — `node --test front/test/orchestrationEnvFallback.test.ts`.
// 실제 slcode 없이 가짜 api 로 main.js 를 돌린다. slcode.new 인자 해석은 main 끼리 verbs.run 이 거치는 데몬 pluginhost.mjs 의 parseArgs 를
// 소스에서 떼어 와 쓴다 — 옛 slcode 가 --env 를 거절하는 문구가 바뀌면 여기서 깨진다
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { activate } from '../../plugins/orchestration/main.js';

const host = fs.readFileSync(new URL('../../backend/daemon/src/pluginhost.mjs', import.meta.url), 'utf8');
const from = host.indexOf('function argSyntax');
const to = host.indexOf('\n}\n', host.indexOf('function parseArgs')) + 3;
assert.ok(from > 0 && to > from, 'pluginhost.mjs 에서 parseArgs 를 찾지 못했다');
const parseArgs = new Function(`${host.slice(from, to)}; return parseArgs;`)() as (def: unknown, argv: string[]) => Record<string, unknown>;

// slcode plugin.json 의 slcode.new 인자 — 0.5.1 은 env 가 없고, 0.5.2(d293c36)부터 있다
const opt = (name: string) => ({ name, kind: 'option' });
const slcodeNew = (withEnv: boolean) => ({
  name: 'slcode.new',
  args: [...['cwd', 'vendor', 'title', 'mode', 'model', 'effort', 'profile'].map(opt), ...(withEnv ? [opt('env')] : []), opt('prompt'), { name: 'focus', kind: 'flag' }],
});

type Call = Record<string, unknown>;
function harness(withEnv: boolean, failWith: string | null = null) {
  const handlers = new Map<string, (a: Record<string, unknown>, ctx: unknown) => Promise<unknown>>();
  const calls: Call[] = [];
  const store = new Map<string, unknown>();
  const api = {
    settings: { get: async () => '' },
    storage: { get: async (k: string) => store.get(k), set: async (k: string, v: unknown) => void store.set(k, v) },
    window: { main: async () => ({}) },
    proc: {
      run: async (cmd: string) => cmd.startsWith('git worktree list')
        ? { code: 0, stdout: 'worktree /r\nbranch refs/heads/main\n\nworktree /r.wt/feat-x\nbranch refs/heads/feat/x\n', stderr: '' }
        : { code: 0, stdout: '', stderr: '' },
    },
    verbs: {
      handle: (name: string, fn: (a: Record<string, unknown>, ctx: unknown) => Promise<unknown>) => void handlers.set(name, fn),
      run: async (name: string, argv: string[]) => {
        assert.equal(name, 'slcode.new');
        const parsed = parseArgs(slcodeNew(withEnv), argv);
        calls.push(parsed);
        if (failWith !== null) throw new Error(failWith);
        return 'sid1';
      },
    },
    plugins: { get: () => undefined },
  };
  activate(api as never);
  const ctx = { cwd: '/r', tmux: '%1', env: {} };
  return { calls, store, run: (verb: string, a: Record<string, unknown>, c: unknown = ctx) => handlers.get(verb)!(a, c) };
}

test('새 slcode: --env 한 번에 역할·브랜치, 첫 프롬프트는 지시문만', async () => {
  const h = harness(true);
  assert.match(String(await h.run('orchestrate.new-worker', { branch: 'feat/x', prompt: ['do', 'it'] })), /^sid1 feat\/x \/r\.wt\/feat-x/);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].env, 'SUPERLITE_ORCH_ROLE=worker\nSUPERLITE_ORCH_BRANCH=feat/x');
  assert.equal(h.calls[0].prompt, 'do it');
});

test('옛 slcode(0.5.1): unknown option --env 거절을 보고 안내를 붙인 첫 프롬프트로 다시 부른다', async () => {
  const h = harness(false);
  // 가짜 run 은 거절된 호출을 기록하지 않는다 — parseArgs 가 먼저 던진다
  await h.run('orchestrate.new-lead', { branch: 'feat/x', prompt: ['split', 'it'] });
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].env, undefined);
  const p = String(h.calls[0].prompt);
  assert.match(p, /^\[superlite orchestration\] You are a lead orchestrator\. .*\(branch feat\/x\)/);
  assert.ok(p.endsWith('\n\nsplit it'), p);
  assert.equal((h.store.get('workers') as Record<string, { session: string }>)['/r.wt/feat-x'].session, 'sid1');
});

test('다른 실패는 되돌아가지 않고 그대로 알린다', async () => {
  const h = harness(true, 'no superlite window has this terminal open');
  await assert.rejects(h.run('orchestrate.new-worker', { branch: 'feat/x', prompt: ['x'] }), /workspace created \(\/r\.wt\/feat-x\) but the slcode session failed: no superlite window/);
  assert.equal(h.calls.length, 1);
});

test('orchestrate guide: env 가 있으면 그 역할 안내, 없거나 틀리면 빈 출력', async () => {
  const h = harness(true);
  const guide = (env: Record<string, string>) => h.run('orchestrate.guide', {}, { cwd: '/r', tmux: null, env });
  assert.match(String(await guide({ SUPERLITE_ORCH_ROLE: 'worker', SUPERLITE_ORCH_BRANCH: 'feat/x' })), /^\[superlite orchestration\] You are a worker\. .*branch feat\/x/);
  assert.equal(await guide({}), '');
  assert.equal(await guide({ SUPERLITE_ORCH_ROLE: 'toString', SUPERLITE_ORCH_BRANCH: 'feat/x' }), '');
  assert.equal(await guide({ SUPERLITE_ORCH_ROLE: 'worker', SUPERLITE_ORCH_BRANCH: '-x; rm' }), '');
});
