// superlite 플러그인 main 호스트 (ticket plugin-main-renderer 2단계) — 세션 머신의 데몬(backend/daemon/src/pluginhost.rs)이 node 로
// 띄운다. 그 머신에 설치된 새 방식 플러그인(plugin.json apiVersion 2, workspace)의 main 을 이 프로세스 하나에서 켠다 (VS Code
// Extension Host 방식) — 창이 몇 개 붙어 있든 main 은 머신에 한 번. 데몬과는 stdin·stdout 의 JSON 한 줄씩이고, stdout 은 통로라
// console 출력은 stderr(데몬이 로그 파일로 받는다)로 돌린다. stdin 이 닫히면(데몬 종료) 끝난다.
//
// 데몬 → 호스트: load{plugins:[{id, dir, manifest, eager}]} · verb{rid, id, name, argv, cwd, tmux} ·
//               invoke{rid, id, iface, method, args}(창의 renderer·화면이 부르는 main 의 공개 함수, 3단계) ·
//               result{rid, result|error}(호스트 call 의 답) · setting{id, key, value} · service{id, event}(serviceMessage 사건)
// 호스트 → 데몬: state{id, status, error?} · reply{rid, result|error} · call{rid, method, params}
//   call 의 method: data · proc · service · window.main · window.all · window.call · notify · verb.run · folder.fetch
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const out = process.stdout.write.bind(process.stdout);
// main 의 console.log·process.stdout 은 통로를 더럽히지 않게 stderr 로
process.stdout.write = process.stderr.write.bind(process.stderr);
const send = (m) => out(`${JSON.stringify(m)}\n`);

let seq = 0;
const waits = new Map();
/** 데몬에 묻는다 — 답은 result{rid} */
function call(method, params) {
  const rid = ++seq;
  send({ op: 'call', rid, method, params });
  return new Promise((resolve, reject) => waits.set(rid, { resolve, reject }));
}

const errText = (e) => (e instanceof Error ? e.message : String(e));
/** 로그 한 줄 (stderr → 데몬이 그 머신의 plugin-main.log 에 쌓는다) */
const log = (msg) => console.error(`${new Date().toISOString()} ${msg}`);

/** id → {id, dir, manifest, eager, status, error, exports, mod, handlers, exposed, onSetting, onService, activating} */
const plugins = new Map();

function setState(p, status, error) {
  p.status = status;
  p.error = error;
  send({ op: 'state', id: p.id, status, ...(error !== undefined ? { error } : {}) });
}

// ---- 동사 인자 해석 — front/src/model/verbs.ts 의 parseArgs·helpOf 와 같은 규칙 (창의 내장 동사와 같은 사용법)

/** 한 글자 이름은 대시 하나 (`-o`) */
const dashes = (name) => (name.length === 1 ? '-' : '--');

function argSyntax(a) {
  const inner =
    a.kind === 'positional' ? `<${a.name}${a.variadic ? '...' : ''}>`
    : a.kind === 'option' ? `${dashes(a.name)}${a.name} <${a.value ?? a.name}>`
    : a.kind === 'flag' ? `${dashes(a.name)}${a.name}`
    : `-- <${a.name}...>`;
  return a.required ? inner : `[${inner}]`;
}
const usageLine = (e) => ['superlite', e.name.replaceAll('.', ' '), ...(e.args ?? []).map(argSyntax)].join(' ');

function helpOf(e) {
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

function parseArgs(entry, argv) {
  const args = entry.args ?? [];
  const dash = argv.indexOf('--');
  const head = dash === -1 ? argv : argv.slice(0, dash);
  const tail = dash === -1 ? null : argv.slice(dash + 1);
  const res = {};
  const usage = (msg) => new Error(`${msg}\n${helpOf(entry)}`);
  const positional = [];
  for (let i = 0; i < head.length; i++) {
    const tok = head[i];
    const name = tok.startsWith('--') ? tok.slice(2) : /^-[A-Za-z]$/.test(tok) ? tok.slice(1) : null;
    if (name === null) {
      positional.push(tok);
      continue;
    }
    const def = args.find((a) => a.name === name && (a.kind === 'option' || a.kind === 'flag'));
    if (def === undefined) throw usage(`unknown option ${tok}`);
    if (def.kind === 'flag') {
      res[name] = true;
      continue;
    }
    const v = head[i + 1];
    if (v === undefined || v.startsWith('--')) throw usage(`${tok} needs a value`);
    res[name] = v;
    i++;
  }
  for (const a of args) if (a.kind === 'flag' && res[a.name] === undefined) res[a.name] = false;
  let q = positional;
  for (const a of args) {
    if (a.kind !== 'positional') continue;
    if (a.variadic) {
      if (q.length > 0) res[a.name] = q;
      q = [];
    } else if (q.length > 0) {
      res[a.name] = q[0];
      q = q.slice(1);
    }
    if (a.required && res[a.name] === undefined) throw usage(`missing <${a.name}>`);
  }
  const rest = args.find((a) => a.kind === 'rest');
  if (rest !== undefined) {
    const r = tail ?? q;
    if (r.length > 0) res[rest.name] = r;
    else if (rest.required) throw usage(`missing -- <${rest.name}...>`);
    if (tail === null) q = [];
  } else if (tail !== null && tail.length > 0) throw usage('unexpected arguments after --');
  if (q.length > 0) throw usage(`unexpected argument: ${q[0]}`);
  for (const a of args) if (a.kind === 'option' && a.required && res[a.name] === undefined) throw usage(`missing ${dashes(a.name)}${a.name}`);
  return res;
}

/** 이 호스트의 main 동사 — `name.argv[0]` 우선, 아니면 name (창의 resolve 와 같다). [플러그인, 선언, 남은 인자] 또는 null */
function findVerb(name, argv) {
  for (const cand of [argv[0] !== undefined ? `${name}.${argv[0]}` : null, name]) {
    if (cand === null) continue;
    for (const p of plugins.values()) {
      const def = (p.manifest.verbs ?? []).find((v) => v.name === cand);
      if (def !== undefined) return [p, def, cand === name ? argv : argv.slice(1)];
    }
  }
  return null;
}

// env 는 데몬이 고른 그 플러그인의 선언 이름만 (와이어 v49, ticket plugin-verb-env). verbs.run 으로 이어 부르면 넘기지 않는다 — 선언하지 않은 플러그인에 값이 가지 않게
async function runVerb(p, def, argv, cwd, tmux, env = {}) {
  const dash = argv.indexOf('--');
  if ((dash === -1 ? argv : argv.slice(0, dash)).includes('--help')) return helpOf(def);
  await ensureActive(p);
  if (p.status === 'error') throw new Error(`plugin "${p.id}" failed to start: ${p.error}`);
  const run = p.handlers.get(def.name);
  if (run === undefined) throw new Error(`plugin "${p.id}" did not attach a handler to verb "${def.name}" (api.verbs.handle)`);
  const r = await run(parseArgs(def, argv), { cwd, tmux, env });
  return r === undefined ? null : r;
}

// ---- main 이 받는 api

const KIND_OS = { linux: 'linux', darwin: 'macos', win32: 'windows' };
const KIND_ARCH = { x64: 'x86_64', arm64: 'aarch64' };
const READ_MAX = 50 * 1024 * 1024;
const abs = (p) => path.resolve(os.homedir(), p);

/** api.fs — 이 머신의 파일을 직접 (상대 경로는 홈 기준 — main 에는 워크스페이스가 없다) */
const nodeFs = {
  async read(p) {
    const f = abs(p);
    const st = await fs.stat(f);
    if (st.size > READ_MAX) throw new Error(`${p}: too large (${st.size} bytes)`);
    const buf = await fs.readFile(f);
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      throw new Error(`${p}: binary`);
    }
  },
  async write(p, text) {
    await fs.writeFile(abs(p), text);
  },
  async stat(p) {
    const st = await fs.stat(abs(p));
    return { kind: st.isDirectory() ? 'directory' : 'file', size: st.size, etag: `${Math.floor(st.mtimeMs)}-${st.size}` };
  },
  async readDir(p) {
    const d = abs(p);
    return (await fs.readdir(d, { withFileTypes: true })).map((e) => ({ name: e.name, path: path.join(d, e.name), kind: e.isDirectory() ? 'directory' : 'file' }));
  },
  async search() {
    throw new Error('fs.search is not available in main — it searches a workspace, which main does not have');
  },
};

function windowRef(caller, id) {
  return { id, call: (iface, method, ...args) => call('window.call', { id: caller, window: id, iface, method, args }) };
}

function createApi(p) {
  const id = p.id;
  const decl = (name) => (p.manifest.verbs ?? []).some((v) => v.name === name);
  const svc = (sid, opts = {}, start = false) => {
    const d = (p.manifest.services ?? []).find((x) => x.id === sid);
    if (d === undefined) throw new Error(`plugin "${id}" has no service "${sid}" in its manifest`);
    const unit = d.unit ?? 'workspace';
    const ref = { plugin: id, service: sid, unit, owner: opts.owner, root: opts.root ?? os.homedir() };
    if (!start) return ref;
    const cwd = opts.cwd ?? d.cwd ?? (unit === 'machine' ? path.join(p.dir, 'backend') : undefined);
    return { ...ref, command: opts.command ?? d.command, cwd, lifetime: d.lifetime, channel: d.channel, address: d.address, web: d.web, kind: 'service' };
  };
  return {
    plugins: { get: (other) => plugins.get(other)?.exports },
    // 없는 값은 데몬이 null 로 답한다 — api 계약은 undefined
    storage: {
      get: async (key) => (await call('data', { id, area: 'storage', op: 'get', key })) ?? undefined,
      set: (key, value) => call('data', { id, area: 'storage', op: 'set', key, value }),
    },
    settings: {
      get: async (key) => (await call('data', { id, area: 'settings', op: 'get', key })) ?? undefined,
      onChange(fn) {
        p.onSetting.add(fn);
        return () => p.onSetting.delete(fn);
      },
    },
    verbs: {
      handle(name, run) {
        if (!decl(name)) throw new Error(`verb "${name}" is not declared in plugin.json "verbs"`);
        p.handlers.set(name, run);
      },
      async run(name, argv = [], as) {
        const cwd = as?.cwd ?? null;
        const tmux = as?.tmux ?? null;
        const hit = findVerb(name, argv);
        if (hit !== null) return runVerb(hit[0], hit[1], hit[2], cwd ?? os.homedir(), tmux);
        return call('verb.run', { id, name, argv, cwd, tmux });
      },
    },
    // 알림 (ticket notify-options, 와이어 v57) — 옵션 검사는 창이 한다. 틀리면 거부된다
    notify: Object.assign(
      (message, opts) => {
        const { tmux, ...rest } = opts ?? {};
        return call('notify', { id, message, opts: rest, tmux: tmux ?? null });
      },
      { clear: (notice, opts) => call('notify', { id, clear: { id: notice ?? null }, tmux: opts?.tmux ?? null }) },
    ),
    window: {
      async main(unit) {
        const w = await call('window.main', { id, unit: unit ?? null });
        return w === null ? null : windowRef(id, w);
      },
      async all(iface) {
        return (await call('window.all', { id, iface })).map((w) => windowRef(id, w));
      },
    },
    proc: { run: (command, opts) => call('proc', { command, cwd: opts?.cwd }) },
    fs: nodeFs,
    folder: {
      path: p.dir,
      async read(rel) {
        try {
          return await fs.readFile(path.join(p.dir, rel), 'utf8');
        } catch (e) {
          if (e?.code === 'ENOENT') return null;
          throw e;
        }
      },
      // 이 머신의 메인 창이 relay 로 받는다 (데몬 → `$fetch`, 와이어 v45) — 진행(opts.onProgress)은 오지 않는다
      fetch: (url, sub) => call('folder.fetch', { id, url, sub }),
      deploy: async (sub) => path.join(p.dir, sub),
    },
    platform: async () => ({ os: KIND_OS[process.platform] ?? process.platform, arch: KIND_ARCH[process.arch] ?? process.arch }),
    // 창의 renderer·화면이 `api.main.call(name, method, ...args)` 로 부른다 — 같은 플러그인의 창 쪽 코드만 (창이 가른다)
    expose(name, impl) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error(`invalid interface name "${name}"`);
      p.exposed.set(name, impl);
      return () => {
        if (p.exposed.get(name) === impl) p.exposed.delete(name);
      };
    },
    // id 는 데몬이 params.plugin 을 이 플러그인으로 덮는 근거다 (다른 플러그인의 서비스를 건드리지 못하게)
    services: {
      start: (sid, opts) => call('service', { id, method: 'serviceStart', params: svc(sid, opts, true) }),
      stop: (sid, opts) => call('service', { id, method: 'serviceStop', params: svc(sid, opts) }).then(() => undefined),
      list: async () => (await call('service', { id, method: 'serviceList', params: { all: true } })).filter((s) => s.plugin === id && s.kind === 'service'),
      send: (sid, message, opts) => call('service', { id, method: 'serviceSend', params: { ...svc(sid, opts), message } }).then(() => undefined),
      onMessage(sid, cb, opts) {
        const r = svc(sid, opts);
        // machine 단위는 소속이 없고, workspace·card 단위는 그 root 의 것만 (같은 서비스를 다른 워크스페이스의 창 코드가 띄웠을 수 있다)
        const fn = (ev) => {
          if (ev.service !== r.service || ev.unit !== r.unit) return;
          if (r.unit !== 'machine' && path.resolve(ev.root ?? '') !== path.resolve(r.root)) return;
          if (r.unit === 'card' && ev.owner !== r.owner) return;
          cb(ev.message);
        };
        p.onService.add(fn);
        return () => p.onService.delete(fn);
      },
      async connect() {
        throw new Error('services.connect is not available in main — use send and onMessage');
      },
      async open() {
        throw new Error('services.open is not available in main — use start, send and onMessage');
      },
    },
  };
}

// ---- 켜기

// depends 항목 "id" 또는 "id<범위>" — 프론트 front/src/model/pluginVersion.ts 의 parseDep·satisfies 사본이다 (npm semver 범위의 부분집합:
// ^ ~ >= > <= < = 와 연산자 없는 판, 공백은 AND, prerelease 는 semver 우선순위·npm 규칙). 규칙을 고치면 두 곳을 함께 고친다
function semver(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(v ?? '').trim());
  return m ? { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : [] } : null;
}
function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) if (a.nums[i] !== b.nums[i]) return a.nums[i] - b.nums[i];
  if (a.pre.length === 0 || b.pre.length === 0) return b.pre.length - a.pre.length;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny && Number(x) !== Number(y)) return Number(x) - Number(y);
    if (nx !== ny) return nx ? -1 : 1;
    if (!nx && x !== y) return x < y ? -1 : 1;
  }
  return 0;
}
function comparators(range) {
  const out = [];
  for (const tok of range.trim().split(/\s+/).filter(Boolean)) {
    const m = /^(\^|~|>=|<=|>|<|=)?(.*)$/.exec(tok);
    const v = m ? semver(m[2]) : null;
    if (m === null || v === null) return null;
    const op = m[1] ?? '=';
    if (op === '^' || op === '~') {
      const [a, b, c] = v.nums;
      const hi = op === '~' ? [a, b + 1, 0] : a > 0 ? [a + 1, 0, 0] : b > 0 ? [0, b + 1, 0] : [0, 0, c + 1];
      out.push({ op: '>=', v }, { op: '<', v: { nums: hi, pre: ['0'] } });
    } else out.push({ op, v });
  }
  return out;
}
function parseDep(s) {
  const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)(.*)$/.exec(String(s));
  if (m === null) return null;
  const rest = m[2].trim();
  if (rest !== '' && /^[0-9v]/.test(rest) && !/^\s/.test(m[2])) return null;
  if (comparators(rest) === null) return null;
  return { id: m[1], range: rest.split(/\s+/).filter(Boolean).join(' ') };
}
function satisfies(version, range) {
  const cs = comparators(range);
  const v = semver(version);
  if (cs === null || v === null) return false;
  if (v.pre.length > 0 && !cs.some((c) => c.v.pre.length > 0 && c.v.nums.every((n, i) => n === v.nums[i]))) return false;
  return cs.every(({ op, v: w }) => {
    const d = compareSemver(v, w);
    return op === '<' ? d < 0 : op === '<=' ? d <= 0 : op === '>' ? d > 0 : op === '>=' ? d >= 0 : d === 0;
  });
}

async function activate(p) {
  try {
    for (const raw of p.manifest.depends ?? []) {
      const parsed = parseDep(raw);
      if (parsed === null) throw new Error(`invalid depends entry "${raw}"`);
      const { id: dep, range } = parsed;
      const d = plugins.get(dep);
      if (d === undefined) throw new Error(`depends on "${dep}" which is not a main on this machine`);
      if (range !== '' && !satisfies(d.manifest.version, range)) throw new Error(`depends on "${dep}" ${range} (installed ${d.manifest.version})`);
      await ensureActive(d);
      if (d.status !== 'active') throw new Error(`depends on "${dep}" which failed: ${d.error ?? d.status}`);
    }
    const mod = await import(`${pathToFileURL(path.join(p.dir, p.manifest.main)).href}?v=${Date.now()}`);
    if (typeof mod.activate !== 'function') throw new Error(`${p.manifest.main} has no "activate" export`);
    p.mod = mod;
    p.exports = await mod.activate(createApi(p));
    setState(p, 'active');
    log(`[${p.id}] activated (${p.dir})`);
  } catch (e) {
    setState(p, 'error', errText(e));
    log(`[${p.id}] activate failed: ${e?.stack ?? errText(e)}`);
  }
}

/** 한 번만 켠다 — 동시에 온 동사·depends 가 같은 activate 를 기다린다. activating 을 먼저 정하고 다음 틱에 켠다 (activate 안에서 다시
 *  들어와도 같은 약속을 받는다 — depends 고리는 데몬이 훑을 때 막는다) */
function ensureActive(p) {
  if (p.activating === null) p.activating = Promise.resolve().then(() => activate(p));
  return p.activating;
}

async function onMessage(m) {
  switch (m.op) {
    case 'load':
      for (const x of m.plugins) {
        plugins.set(x.id, { ...x, status: 'waiting', error: undefined, exports: undefined, mod: null, handlers: new Map(), exposed: new Map(), onSetting: new Set(), onService: new Set(), activating: null });
      }
      for (const p of plugins.values()) if (p.eager) void ensureActive(p);
      return;
    case 'verb': {
      const p = plugins.get(m.id);
      try {
        const def = p?.manifest.verbs?.find((v) => v.name === m.name);
        if (p === undefined || def === undefined) throw new Error(`unknown verb: ${m.name}`);
        send({ op: 'reply', rid: m.rid, result: await runVerb(p, def, m.argv ?? [], m.cwd ?? os.homedir(), m.tmux ?? null, m.env ?? {}) });
      } catch (e) {
        send({ op: 'reply', rid: m.rid, error: errText(e) });
      }
      return;
    }
    case 'invoke': {
      const p = plugins.get(m.id);
      try {
        if (p === undefined) throw new Error(`plugin "${m.id}" has no main on this machine`);
        // activate 필터로 기다리던 main 도 처음 불릴 때 켠다 (동사와 같다)
        await ensureActive(p);
        if (p.status === 'error') throw new Error(`plugin "${p.id}" failed to start: ${p.error}`);
        const impl = p.exposed.get(m.iface);
        if (impl === undefined) throw new Error(`the main of "${p.id}" does not expose "${m.iface}" (api.expose)`);
        // 공개한 객체(와 그 클래스)의 메서드만 — Object.prototype 의 것(constructor·hasOwnProperty 등)은 아니다
        const fn = typeof m.method === 'string' && m.method in impl && !(m.method in Object.prototype) ? impl[m.method] : undefined;
        if (typeof fn !== 'function') throw new Error(`"${m.iface}" of "${p.id}" has no method "${m.method}"`);
        const r = await fn.apply(impl, Array.isArray(m.args) ? m.args : []);
        send({ op: 'reply', rid: m.rid, result: r === undefined ? null : r });
      } catch (e) {
        send({ op: 'reply', rid: m.rid, error: errText(e) });
      }
      return;
    }
    // 제거 직전 (와이어 v47) — 켜지 않은 main 도 켠 뒤 부른다 (activate 가 받은 api 로 정리한다). 없으면 할 일이 없다
    case 'uninstall': {
      const p = plugins.get(m.id);
      try {
        if (p !== undefined) {
          await ensureActive(p);
          if (p.status === 'error') throw new Error(`plugin "${p.id}" failed to start: ${p.error}`);
          await p.mod?.uninstall?.();
        }
        send({ op: 'reply', rid: m.rid, result: null });
      } catch (e) {
        send({ op: 'reply', rid: m.rid, error: errText(e) });
      }
      return;
    }
    case 'result': {
      const w = waits.get(m.rid);
      if (w === undefined) return;
      waits.delete(m.rid);
      if (m.error !== undefined && m.error !== null) w.reject(new Error(m.error));
      else w.resolve(m.result);
      return;
    }
    case 'setting':
      for (const fn of plugins.get(m.id)?.onSetting ?? []) {
        try {
          fn(m.key, m.value);
        } catch (e) {
          console.error(`[${m.id}] settings.onChange: ${errText(e)}`);
        }
      }
      return;
    case 'service':
      for (const fn of plugins.get(m.id)?.onService ?? []) {
        try {
          fn(m.event);
        } catch (e) {
          console.error(`[${m.id}] services.onMessage: ${errText(e)}`);
        }
      }
      return;
  }
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  void onMessage(m);
});
// 데몬이 사라지면(통로 닫힘) 끝낸다 — deactivate 는 기다리되 짧게
rl.on('close', async () => {
  const t = setTimeout(() => process.exit(0), 2000);
  for (const p of plugins.values()) {
    try {
      await p.mod?.deactivate?.();
    } catch {
      // 끝나는 길이라 무시
    }
  }
  clearTimeout(t);
  process.exit(0);
});
process.on('unhandledRejection', (e) => log(`unhandled rejection: ${e?.stack ?? errText(e)}`));
process.on('uncaughtException', (e) => log(`uncaught exception: ${e?.stack ?? errText(e)}`));
log(`main host ${process.pid} started (Node.js ${process.version})`);
send({ op: 'ready', node: process.version });
