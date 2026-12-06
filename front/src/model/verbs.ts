// 동사 레지스트리 (ticket plugin-verbs, decision/plugin-architecture D·cli-control). 셸 심 `superlite <동사> [인자…]` 가
// 보낸 요청을 이름으로 찾아 args 스키마로 인자를 해석하고 run 을 부른다 — 종전 host.ts handleRequest 의 switch 셋(최상위 +
// agent·card 서브동사)과 손으로 쓴 파싱 헬퍼·사용법 문자열을 대체한다. 내장 동사(host.ts 가 registerVerb 로 등록)와 플러그인
// 동사(api.verbs.register)가 같은 항목 형식 {name, args, run} 이다. 이름은 점 구분(`card.send`)이고 심 argv `card send` 두 토큰도
// 같은 항목으로 해석한다. 사용법은 스키마에서 만든다 — `superlite --help`(심이 method 'help' 로 보낸다)·`superlite card`(그룹의
// 하위 동사 목록)·`superlite card send --help`. 이름 충돌은 throw — 내장은 플러그인이 덮을 수 없고 플러그인끼리도 먼저 등록한
// 쪽이 이긴다 (사용자 확정 2026-09-24). 플러그인 동사는 그 플러그인이 deactivate 될 때 함께 지운다 (onPluginDeactivate 훅).
// 지연 활성화: 이름이 없으면 `verb:<이름>` 필터로 대기 중인 플러그인을 pluginBus.wakePlugins 로 깨운 뒤 한 번 더 찾는다. 응답 없이 흘리는 동사(agent-event)는 데몬 직행이라 레지스트리 밖이다.
// 머신별 인스턴스 (ticket plugin-placement-local-remote): 같은 플러그인의 이 PC 판과 원격 판이 같은 이름을 함께 등록한다. 요청은 보낸
// 터미널의 세션에서 켜지는 인스턴스의 것으로 간다 (plugin.instanceKey). 다른 플러그인끼리는 켜지는 세션이 겹칠 때만 충돌이다.
import type { PluginVerbs, VerbArg, VerbArgs, VerbContext, VerbDef } from '../../../plugin-api';
import { inScope, instanceKey, machineOf, onPluginDeactivate, plugins, type PluginRecord } from './plugin';
import { wakePlugins } from './pluginBus';
import { gate } from './requestGate';
import type { SessionCtx } from './session';
import { activeSessionCtx, sessions, type SessionTab } from './sessions';

/** 내장 동사가 받는 요청자 정보 — 플러그인 VerbContext 에 세션 탭·컨텍스트·심 params 원본을 더한 것 */
export interface VerbCtx extends VerbContext {
  tab: SessionTab;
  ctx: SessionCtx;
  /** 심 params 원본 — args 스키마 밖의 키(credential 의 action·protocol 등)를 쓰는 동사용 */
  raw: Record<string, unknown>;
  /** 요청한 card 의 탭 id — 플러그인 card 화면의 ctx.verbs.run 이 자기 card 로 채운다 (ticket plugin-open-requester). 셸 요청은 null.
   *  요청자 card 는 tmux 가 먼저다 (host.requesterCard) */
  card: string | null;
}

/** 내장 동사 정의 — run 이 VerbCtx 를 받는다는 점과 hidden 만 VerbDef 와 다르다 */
export interface BuiltinVerbDef extends Omit<VerbDef, 'run'> {
  /** 사용법 목록(--help·그룹 사용법)에서 뺀다 — `<동사> --help` 로 직접 물으면 보인다. 데몬 표 verbs.json 의 hidden 과 같아야 한다
   *  (front/test/builtinVerbTable.test.ts) */
  hidden?: boolean;
  /** 허용 판정 대상 (ticket front-request-gate) — dispatch 가 run 앞에서 model/requestGate 의 gate 를 거친다: 요청이 온 자리와
   *  request-rules.json 의 규칙으로 allow·ask·deny. 사용자의 자격 증명·요금을 쓰는 동사에 건다 */
  gated?: boolean;
  /** 표준 입력을 원하는가 (와이어 v55) — true 인데 심이 아직 넘기지 않았으면 dispatch 가 `{$stdin: true}` 를 돌려주고 심이 읽어 다시
   *  보낸다. 판정(gated)보다 앞이다 — 그래야 같은 요청을 두 번 묻지 않는다 */
  stdin?(args: VerbArgs, raw: Record<string, unknown>): boolean;
  run(args: VerbArgs, ctx: VerbCtx): unknown | Promise<unknown>;
}

/** 등록한 플러그인 인스턴스 — 내장은 null */
interface Owner {
  key: string;
  id: string;
  machine: string;
  /** 이 PC 의 ui 플러그인 — 모든 세션에서 켜진다 */
  everywhere: boolean;
}

interface Entry extends BuiltinVerbDef {
  owner: Owner | null;
}

/** 이름 → 그 이름을 등록한 항목들 (내장이면 하나, 플러그인이면 머신별 인스턴스마다) */
const registry = new Map<string, Entry[]>();

/** 내장 동사 등록 (host.ts·이후 repo 안 모듈). 이름이 이미 있으면 throw */
export function registerVerb(def: BuiltinVerbDef): void {
  register(def, null);
}

/** 이름 충돌 — 내장은 무엇과도, 다른 플러그인끼리는 켜지는 세션이 겹칠 때(한쪽이 이 PC 의 ui 이거나 같은 머신). 같은 플러그인의 다른
 *  머신 인스턴스는 충돌이 아니다 (요청 세션으로 고른다) */
function clash(a: Owner | null, b: Owner | null): boolean {
  if (a === null || b === null) return true;
  if (a.id === b.id) return false;
  return a.everywhere || b.everywhere || a.machine === b.machine;
}

function register(def: BuiltinVerbDef, owner: Owner | null): void {
  if (!/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/.test(def.name)) throw new Error(`invalid verb name "${def.name}"`);
  const list = registry.get(def.name) ?? [];
  const prev = list.find((e) => clash(e.owner, owner));
  if (prev !== undefined) {
    throw new Error(`verb "${def.name}" is already registered${prev.owner === null ? ' (built-in)' : ` by plugin "${prev.owner.id}"`}`);
  }
  registry.set(def.name, [...list, { ...def, owner }]);
}

function unregisterVerbs(key: string): void {
  for (const [name, list] of registry) {
    const kept = list.filter((e) => e.owner?.key !== key);
    if (kept.length === 0) registry.delete(name);
    else registry.set(name, kept);
  }
}
onPluginDeactivate(unregisterVerbs);

/** 그 머신의 세션에서 켜지는 항목 — 내장, 또는 그 머신에서 켜지는 인스턴스의 것 */
function entryAt(name: string, machine: string): Entry | undefined {
  return registry.get(name)?.find((e) => e.owner === null || instanceKey(e.owner.id, machine) === e.owner.key);
}

/** 그 머신에서 보이는 항목 전부 (사용법 목록) */
function entriesAt(machine: string): Entry[] {
  return [...registry.keys()].map((n) => entryAt(n, machine)).filter((e): e is Entry => e !== undefined && e.hidden !== true);
}

/** 플러그인 api.verbs (plugin.ts createApi 의 조립 지점이 부른다) */
export function createVerbsApi(rec: PluginRecord): PluginVerbs {
  const owner: Owner = { key: rec.key, id: rec.id, machine: rec.machine, everywhere: rec.machine === '' && rec.type === 'ui' };
  return {
    register(def) {
      register({ ...def, run: (a, c) => def.run(a, c) }, owner);
    },
    run: (name, argv, as) => runVerb(name, argv, as, null),
  };
}

/** 플러그인의 verbs.run — 활성 세션으로 dispatch. as 가 있으면 그 요청자(자기 동사의 run 이 받은 VerbContext)로 — card.new 처럼 요청자
 *  tmux 가 필요한 동사를 플러그인 동사가 이어 부를 수 있다 (ticket orchestration-plugin: orchestrate 가 요청자 옆에 카드를 만든다). 없으면
 *  워크스페이스 루트·tmux null. card 는 요청한 card 의 탭 id — card 화면의 ctx.verbs.run 이 자기 card 로 부른다 (pluginRenderer,
 *  ticket plugin-open-requester: open·ref 가 그 card 의 연결 card·서랍으로) */
export function runVerb(name: string, argv: string[] = [], as: VerbContext | undefined, card: string | null): Promise<unknown> {
  const ctx = activeSessionCtx();
  const tab = sessions.list.find((t) => t.id === sessions.activeId);
  if (ctx === null || tab === undefined) throw new Error('no active session');
  return dispatch(tab, ctx, name, { args: argv, cwd: as?.cwd ?? ctx.workbench.workbench.rootPath, tmux: as?.tmux ?? undefined }, card);
}

/**
 * 요청 하나의 처리 — host.ts handleRequest 가 부른다. method 가 'help' 면 전체 목록. `method args[0]` 이 등록된 이름이면 그
 * 서브동사(두 토큰 → 점 이름), 아니면 method 그대로. 없으면 `verb:` 필터의 대기 플러그인을 깨워 다시 찾고, 그래도 없으면
 * 그룹(`card.*` 가 있는 `card`)이면 그룹 사용법을, 아니면 미지 동사 에러. `--` 앞에 `--help` 가 있으면 사용법을 답한다
 */
export async function dispatch(tab: SessionTab, ctx: SessionCtx, method: string, p: Record<string, unknown>, card: string | null = null): Promise<unknown> {
  const argv = (Array.isArray(p.args) ? p.args : []).filter((a): a is string => typeof a === 'string');
  const machine = machineOf(ctx); // 요청한 터미널의 세션 — 그 머신에서 켜지는 인스턴스의 동사
  if (method === 'help') return helpAll(machine);
  let found = resolve(method, argv, machine);
  if (found === null) {
    const here = (key: string): boolean => inScope(key, ctx);
    await wakePlugins(`verb:${method}`, here);
    if (argv[0] !== undefined) await wakePlugins(`verb:${method}.${argv[0]}`, here);
    found = resolve(method, argv, machine);
  }
  if (found === null) {
    const group = helpGroup(method, machine);
    if (group !== null) throw new Error(group);
    // 데몬은 켜진 main 의 동사만 main 으로 보낸다 — 꺼진 main 의 동사는 여기로 온다
    const off = plugins.list.find((r) => r.main && r.machine === machine && r.status === 'disabled' && (r.manifest.verbs ?? []).some((v) => v.name === method || v.name === `${method}.${argv[0]}`));
    if (off !== undefined) throw new Error(`plugin "${off.id}" is disabled on this machine`);
    throw new Error(`unknown verb: ${method} — see superlite --help`);
  }
  const [entry, rest] = found;
  const dash = rest.indexOf('--');
  if ((dash === -1 ? rest : rest.slice(0, dash)).includes('--help')) return helpOf(entry);
  const parsed = parseArgs(entry, rest);
  if (entry.stdin !== undefined) {
    if (!('stdin' in p)) throw new Error(`this superlite CLI is too old for ${entry.name} — update the CLI next to the daemon`);
    if (typeof p.stdin !== 'string' && entry.stdin(parsed, p)) return { $stdin: true };
  }
  // 허용 판정 (ticket front-request-gate) — 모든 판정 대상 동사가 거치는 공통 단계. 해석한 인자가 여기 있으므로 동사별로 인자를 보는
  // 판정도 이 자리에 더한다 (사용자 결정 2026-11-16: 자리만 만든다)
  if (entry.gated) await gate(ctx, entry.name, rest, p.caller);
  return entry.run(parsed, {
    tab,
    ctx,
    cwd: typeof p.cwd === 'string' ? p.cwd : '',
    tmux: typeof p.tmux === 'string' ? p.tmux : null,
    raw: p,
    card,
  });
}

function resolve(method: string, argv: string[], machine: string): [Entry, string[]] | null {
  const sub = argv[0] !== undefined ? entryAt(`${method}.${argv[0]}`, machine) : undefined;
  if (sub !== undefined) return [sub, argv.slice(1)];
  const top = entryAt(method, machine);
  return top !== undefined ? [top, argv] : null;
}

/** 스키마로 argv 해석 — `--` 앞은 `--name [값]` 과 위치 인자, 뒤는 rest. 미지 옵션·값 없는 option·모자란 required·남는 위치 인자는
 *  사용법을 담은 에러 */
export function parseArgs(entry: BuiltinVerbDef, argv: string[]): VerbArgs {
  const args = entry.args ?? [];
  const dash = argv.indexOf('--');
  const head = dash === -1 ? argv : argv.slice(0, dash);
  const tail = dash === -1 ? null : argv.slice(dash + 1);
  const out: VerbArgs = {};
  const usage = (msg: string): Error => new Error(`${msg}\n${helpOf(entry)}`);
  const positional: string[] = [];
  for (let i = 0; i < head.length; i++) {
    const tok = head[i];
    // 한 글자 이름은 `-o` 로도 쓴다 (ticket notify-options)
    const name = tok.startsWith('--') ? tok.slice(2) : /^-[A-Za-z]$/.test(tok) ? tok.slice(1) : null;
    if (name === null) {
      positional.push(tok);
      continue;
    }
    const def = args.find((a) => a.name === name && (a.kind === 'option' || a.kind === 'flag'));
    if (def === undefined) throw usage(`unknown option ${tok}`);
    if (def.kind === 'flag') {
      out[name] = true;
      continue;
    }
    const v = head[i + 1];
    if (v === undefined || v.startsWith('--')) throw usage(`${tok} needs a value`);
    out[name] = v;
    i++;
  }
  for (const a of args) if (a.kind === 'flag' && out[a.name] === undefined) out[a.name] = false;
  let q = positional;
  for (const a of args) {
    if (a.kind !== 'positional') continue;
    if (a.variadic) {
      if (q.length > 0) out[a.name] = q;
      q = [];
    } else if (q.length > 0) {
      out[a.name] = q[0];
      q = q.slice(1);
    }
    if (a.required && out[a.name] === undefined) throw usage(`missing <${a.name}>`);
  }
  const rest = args.find((a) => a.kind === 'rest');
  if (rest !== undefined) {
    const r = tail ?? q;
    if (r.length > 0) out[rest.name] = r;
    else if (rest.required) throw usage(`missing -- <${rest.name}...>`);
    if (tail === null) q = [];
  } else if (tail !== null && tail.length > 0) throw usage(`unexpected arguments after --`);
  if (q.length > 0) throw usage(`unexpected argument: ${q[0]}`);
  for (const a of args) if (a.kind === 'option' && a.required && out[a.name] === undefined) throw usage(`missing ${dashes(a.name)}${a.name}`);
  return out;
}

/** 한 글자 이름은 대시 하나 */
const dashes = (name: string): string => (name.length === 1 ? '-' : '--');

function argSyntax(a: VerbArg): string {
  const inner =
    a.kind === 'positional' ? `<${a.name}${a.variadic ? '...' : ''}>`
    : a.kind === 'option' ? `${dashes(a.name)}${a.name} <${a.value ?? a.name}>`
    : a.kind === 'flag' ? `${dashes(a.name)}${a.name}`
    : `-- <${a.name}...>`;
  return a.required ? inner : `[${inner}]`;
}

/** 한 줄 사용법 — `superlite card send <target> [--no-enter] -- <text...>` (점 이름은 공백으로) */
function usageLine(e: Omit<BuiltinVerbDef, 'run'>): string {
  return ['superlite', e.name.replaceAll('.', ' '), ...(e.args ?? []).map(argSyntax)].join(' ');
}

/** `<동사> --help` — 사용법 한 줄, 설명, 인자별 help */
function helpOf(e: BuiltinVerbDef): string {
  const lines = [`Usage: ${usageLine(e)}`];
  if (e.help) lines.push(`  ${e.help}`);
  const documented = (e.args ?? []).filter((a) => a.help);
  if (documented.length > 0) {
    lines.push('');
    const w = Math.max(...documented.map((a) => argSyntax(a).length));
    for (const a of documented) lines.push(`  ${argSyntax(a).padEnd(w)}  ${a.help}`);
  }
  return lines.join('\n');
}

/** `superlite card` — 그룹의 하위 동사 사용법 (한 줄씩, 좁은 터미널에서 접히지 않게). 하위가 없으면 null */
function helpGroup(prefix: string, machine: string): string | null {
  const subs = [...entriesAt(machine), ...mainVerbsAt(machine)].filter((e) => e.name.startsWith(`${prefix}.`));
  if (subs.length === 0) return null;
  return ['Usage:', ...subs.map((e) => `  ${usageLine(e)}`)].join('\n');
}

/** 그 머신의 새 방식 플러그인이 매니페스트에 선언한 동사 (ticket plugin-main-renderer 2단계) — 데몬이 창을 거치지 않고 main 으로
 *  보내므로 여기서는 사용법 목록에만 쓴다. 숨김(hidden)·꺼진 플러그인은 목록에 없다 */
function mainVerbsAt(machine: string): Omit<BuiltinVerbDef, 'run'>[] {
  return plugins.list
    .filter((r) => r.main && r.machine === machine && r.status !== 'disabled' && !r.mainBad)
    .flatMap((r) => r.manifest.verbs ?? [])
    .filter((v) => v.visibility !== 'hidden');
}

/** `superlite --help` — 등록된 동사 전부, 이름순, 사용법 한 줄 + 설명 */
function helpAll(machine: string): string {
  const all = [...entriesAt(machine), ...mainVerbsAt(machine)].sort((a, b) => a.name.localeCompare(b.name));
  const lines = ['Usage: superlite <verb> [args...]', '       superlite <verb> --help', ''];
  for (const e of all) {
    lines.push(`  ${usageLine(e)}`);
    if (e.help) lines.push(`      ${e.help}`);
  }
  return lines.join('\n');
}
