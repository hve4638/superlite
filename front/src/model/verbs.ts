// 동사 레지스트리 (ticket plugin-verbs, decision/plugin-architecture D·cli-control). 셸 심 `superlite <동사> [인자…]` 가
// 보낸 요청을 이름으로 찾아 args 스키마로 인자를 해석하고 run 을 부른다 — 종전 host.ts handleRequest 의 switch 셋(최상위 +
// agent·card 서브동사)과 손으로 쓴 파싱 헬퍼·사용법 문자열을 대체한다. 내장 동사(host.ts 가 registerVerb 로 등록)와 플러그인
// 동사(api.verbs.register)가 같은 항목 형식 {name, args, run} 이다. 이름은 점 구분(`card.send`)이고 심 argv `card send` 두 토큰도
// 같은 항목으로 해석한다. 사용법은 스키마에서 만든다 — `superlite --help`(심이 method 'help' 로 보낸다)·`superlite card`(그룹의
// 하위 동사 목록)·`superlite card send --help`. 이름 충돌은 throw — 내장은 플러그인이 덮을 수 없고 플러그인끼리도 먼저 등록한
// 쪽이 이긴다 (사용자 확정 2026-09-24). 플러그인 동사는 그 플러그인이 deactivate 될 때 함께 지운다 (onPluginDeactivate 훅).
// 지연 활성화: 이름이 없으면 `verb:<이름>` 필터로 대기 중인 플러그인을 깨운 뒤 한 번 더 찾는다 — plugin-event-bus 가 합류하면
// wakePlugins 를 그쪽 것으로 바꾼다. 응답 없이 흘리는 동사(agent-event)는 데몬 직행이라 레지스트리 밖이다.
import type { PluginVerbs, VerbArg, VerbArgs, VerbContext, VerbDef } from '../../../plugin-api';
import { activateOne, onPluginDeactivate, plugins } from './plugin';
import type { SessionCtx } from './session';
import { activeSessionCtx, sessions, type SessionTab } from './sessions';

/** 내장 동사가 받는 요청자 정보 — 플러그인 VerbContext 에 세션 탭·컨텍스트·심 params 원본을 더한 것 */
export interface VerbCtx extends VerbContext {
  tab: SessionTab;
  ctx: SessionCtx;
  /** 심 params 원본 — args 스키마 밖의 키(credential 의 action·protocol 등)를 쓰는 동사용 */
  raw: Record<string, unknown>;
}

/** 내장 동사 정의 — run 이 VerbCtx 를 받는다는 점만 VerbDef 와 다르다 */
export interface BuiltinVerbDef extends Omit<VerbDef, 'run'> {
  run(args: VerbArgs, ctx: VerbCtx): unknown | Promise<unknown>;
}

interface Entry extends BuiltinVerbDef {
  /** 등록한 플러그인 id — 내장은 null */
  owner: string | null;
}

const registry = new Map<string, Entry>();

/** 내장 동사 등록 (host.ts·이후 repo 안 모듈). 이름이 이미 있으면 throw */
export function registerVerb(def: BuiltinVerbDef): void {
  register(def, null);
}

function register(def: BuiltinVerbDef, owner: string | null): void {
  if (!/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/.test(def.name)) throw new Error(`invalid verb name "${def.name}"`);
  const prev = registry.get(def.name);
  if (prev !== undefined) {
    throw new Error(`verb "${def.name}" is already registered${prev.owner === null ? ' (built-in)' : ` by plugin "${prev.owner}"`}`);
  }
  registry.set(def.name, { ...def, owner });
}

function unregisterVerbs(owner: string): void {
  for (const [name, e] of registry) if (e.owner === owner) registry.delete(name);
}
onPluginDeactivate(unregisterVerbs);

/** 플러그인 api.verbs (plugin.ts createApi 의 조립 지점이 부른다) */
export function createVerbsApi(id: string): PluginVerbs {
  return {
    register(def) {
      register({ ...def, run: (a, c) => def.run(a, c) }, id);
    },
    run(name, argv = []) {
      const ctx = activeSessionCtx();
      const tab = sessions.list.find((t) => t.id === sessions.activeId);
      if (ctx === null || tab === undefined) throw new Error('no active session');
      return dispatch(tab, ctx, name, { args: argv, cwd: ctx.workbench.workbench.rootPath });
    },
  };
}

/**
 * 요청 하나의 처리 — host.ts handleRequest 가 부른다. method 가 'help' 면 전체 목록. `method args[0]` 이 등록된 이름이면 그
 * 서브동사(두 토큰 → 점 이름), 아니면 method 그대로. 없으면 `verb:` 필터의 대기 플러그인을 깨워 다시 찾고, 그래도 없으면
 * 그룹(`card.*` 가 있는 `card`)이면 그룹 사용법을, 아니면 미지 동사 에러. `--` 앞에 `--help` 가 있으면 사용법을 답한다
 */
export async function dispatch(tab: SessionTab, ctx: SessionCtx, method: string, p: Record<string, unknown>): Promise<unknown> {
  const argv = (Array.isArray(p.args) ? p.args : []).filter((a): a is string => typeof a === 'string');
  if (method === 'help') return helpAll();
  let found = resolve(method, argv);
  if (found === null) {
    await wakePlugins(`verb:${method}`);
    if (argv[0] !== undefined) await wakePlugins(`verb:${method}.${argv[0]}`);
    found = resolve(method, argv);
  }
  if (found === null) {
    const group = helpGroup(method);
    if (group !== null) throw new Error(group);
    throw new Error(`unknown verb: ${method} — see superlite --help`);
  }
  const [entry, rest] = found;
  const dash = rest.indexOf('--');
  if ((dash === -1 ? rest : rest.slice(0, dash)).includes('--help')) return helpOf(entry);
  const parsed = parseArgs(entry, rest);
  return entry.run(parsed, {
    tab,
    ctx,
    cwd: typeof p.cwd === 'string' ? p.cwd : '',
    tmux: typeof p.tmux === 'string' ? p.tmux : null,
    raw: p,
  });
}

function resolve(method: string, argv: string[]): [Entry, string[]] | null {
  const sub = argv[0] !== undefined ? registry.get(`${method}.${argv[0]}`) : undefined;
  if (sub !== undefined) return [sub, argv.slice(1)];
  const top = registry.get(method);
  return top !== undefined ? [top, argv] : null;
}

/** 임시 — plugin-event-bus 합류 전까지: activate 필터에 그 문자열을 가진 waiting 플러그인을 activateOne 으로 깨운다 */
async function wakePlugins(filter: string): Promise<void> {
  for (const rec of plugins.list) {
    if (rec.status === 'waiting' && rec.manifest.activate?.includes(filter)) await activateOne(rec);
  }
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
    if (!tok.startsWith('--')) {
      positional.push(tok);
      continue;
    }
    const name = tok.slice(2);
    const def = args.find((a) => a.name === name && (a.kind === 'option' || a.kind === 'flag'));
    if (def === undefined) throw usage(`unknown option --${name}`);
    if (def.kind === 'flag') {
      out[name] = true;
      continue;
    }
    const v = head[i + 1];
    if (v === undefined || v.startsWith('--')) throw usage(`--${name} needs a value`);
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
  for (const a of args) if (a.kind === 'option' && a.required && out[a.name] === undefined) throw usage(`missing --${a.name}`);
  return out;
}

function argSyntax(a: VerbArg): string {
  const inner =
    a.kind === 'positional' ? `<${a.name}${a.variadic ? '...' : ''}>`
    : a.kind === 'option' ? `--${a.name} <${a.value ?? a.name}>`
    : a.kind === 'flag' ? `--${a.name}`
    : `-- <${a.name}...>`;
  return a.required ? inner : `[${inner}]`;
}

/** 한 줄 사용법 — `superlite card send <target> [--no-enter] -- <text...>` (점 이름은 공백으로) */
function usageLine(e: BuiltinVerbDef): string {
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
function helpGroup(prefix: string): string | null {
  const subs = [...registry.values()].filter((e) => e.name.startsWith(`${prefix}.`));
  if (subs.length === 0) return null;
  return ['Usage:', ...subs.map((e) => `  ${usageLine(e)}`)].join('\n');
}

/** `superlite --help` — 등록된 동사 전부, 이름순, 사용법 한 줄 + 설명 */
function helpAll(): string {
  const all = [...registry.values()].sort((a, b) => a.name.localeCompare(b.name));
  const lines = ['Usage: superlite <verb> [args...]', '       superlite <verb> --help', ''];
  for (const e of all) {
    lines.push(`  ${usageLine(e)}`);
    if (e.help) lines.push(`      ${e.help}`);
  }
  return lines.join('\n');
}
