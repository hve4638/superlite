// 백그라운드 서비스 스모크 (와이어 v33, ticket background-service) — 머신 단위 UDS echo 서비스를 두 연결이 동시에 attach-or-start
// 해도 하나만 뜨고, 붙은 쪽이 떨어져도 살고, 데몬이 내려갔다 다시 떠도 목록에 남아 다시 붙으며, stop 이 죽인다. 준비 대기(늦게
// listen 하는 서비스)·대기 상한 초과·stdio 통로·transient 수명도 본다. tmux 서버는 전용 소켓(SUPERLITE_TMUX_SOCK) — 사용자
// tmux 서버를 건드리지 않고, 정리는 서비스 stop 으로만 (exit-empty 로 서버가 스스로 내려간다).
//   cargo build -p superlite-backend -p superlite-daemon 후: node backend/relay/check-service.mjs [포트]
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';

const deadline = setTimeout(() => {
  console.error('check timeout (120s)');
  process.exit(1);
}, 120000);

const port = Number(process.argv[2] ?? 18791);
const dir = mkdtempSync(join(tmpdir(), 'sl-svc-'));
const wsRoot = join(dir, 'root');
const svcDir = join(dir, 'svc');
mkdirSync(wsRoot);
mkdirSync(svcDir);
// echo 서비스 — SUPERLITE_SERVICE_ADDRESS 에서 DELAY ms 뒤 listen, 받은 바이트를 그대로 돌려준다. 기동마다 pid 한 줄
writeFileSync(
  join(svcDir, 'echo.mjs'),
  `import net from 'node:net'; import fs from 'node:fs';
fs.appendFileSync('starts.log', process.pid + '\\n');
const addr = process.env.SUPERLITE_SERVICE_ADDRESS;
setTimeout(() => { try { fs.unlinkSync(addr); } catch {} net.createServer((s) => s.pipe(s)).listen(addr); }, Number(process.env.DELAY || 0));
`,
);
// stdio 서비스 — JSON 한 줄을 받으면 {echo} 로 돌려준다
writeFileSync(
  join(svcDir, 'stdio.mjs'),
  `import readline from 'node:readline';
console.log('not json — pane log');
readline.createInterface({ input: process.stdin }).on('line', (l) => console.log(JSON.stringify({ echo: JSON.parse(l) })));
`,
);
// 기동 즉시 JSON 한 줄(hello) — 첫 줄이 링크 경합에 사라지지 않는지 (slcode --stdio resume 프록시가 이 꼴)
writeFileSync(join(svcDir, 'hello.mjs'), `setTimeout(() => console.log(JSON.stringify({ hello: process.pid })), Number(process.env.DELAY || 0)); setInterval(() => {}, 1000);\n`);
// 웹 서비스 (ticket plugin-service-web) — 데몬이 정한 SUPERLITE_SERVICE_WEB 에 HTTP. 본문은 받은 경로와 쿠키 유무, Upgrade 는 101 뒤 echo
writeFileSync(
  join(svcDir, 'web.mjs'),
  `import http from 'node:http'; import fs from 'node:fs';
const addr = process.env.SUPERLITE_SERVICE_WEB; try { fs.unlinkSync(addr); } catch {}
const s = http.createServer((q, r) => r.end('path:' + q.url + ' cookie:' + (q.headers.cookie ? 'yes' : 'no')));
s.on('upgrade', (q, sock) => { sock.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: echo\\r\\nConnection: Upgrade\\r\\n\\r\\n'); sock.pipe(sock); });
s.listen(addr);
`,
);
const env = {
  ...process.env,
  SUPERLITE_SOCK: join(dir, 'daemon.sock'),
  SUPERLITE_TMUX_SOCK: join(dir, 'tmux.sock'),
  SUPERLITE_HTTP: `127.0.0.1:${port}`,
  SUPERLITE_GRACE_SECS: '2',
  SUPERLITE_SESSION_GRACE_SECS: '2',
  HOME: dir,
};
delete env.SUPERLITE_TMUX;
const bin = fileURLToPath(new URL('../../target/debug/superlite-backend', import.meta.url));
const startBackend = () => {
  const b = spawn(bin, [wsRoot], { env, stdio: 'ignore' });
  b.on('error', () => {});
  return b;
};
let backend = startBackend();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function client(session) {
  for (let i = 0; ; i++) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?session=${session}`);
    const ok = await new Promise((res) => {
      ws.onopen = () => res(true);
      ws.onerror = () => res(false);
    });
    if (ok) {
      const events = [];
      const pending = new Map();
      let nextId = 1;
      let attachRes;
      const attach = new Promise((r) => (attachRes = r));
      ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.id === 0) attachRes(m.result);
        else if (m.id !== undefined && pending.has(m.id)) {
          const { res, rej } = pending.get(m.id);
          pending.delete(m.id);
          m.error !== undefined ? rej(new Error(m.error)) : res(m.result);
        }
        if (typeof m.event === 'string' && m.event.startsWith('service')) events.push(m);
      };
      const call = (method, params) =>
        new Promise((res, rej) => {
          const id = nextId++;
          pending.set(id, { res, rej });
          ws.send(JSON.stringify({ id, method, params }));
        });
      await attach;
      return { ws, events, call };
    }
    assert.ok(i < 50, '백엔드 기동 실패 — cargo build -p superlite-backend -p superlite-daemon 먼저');
    await sleep(100);
  }
}
const b64 = (s) => Buffer.from(s).toString('base64');
const dataOf = (c, conn) => c.events.filter((e) => e.event === 'serviceData' && e.conn === conn).map((e) => Buffer.from(e.data, 'base64').toString()).join('');
async function until(pred, what, ms = 5000) {
  for (let t = 0; t < ms; t += 50) {
    if (await pred()) return;
    await sleep(50);
  }
  assert.fail(`시간 초과: ${what}`);
}
const starts = () => (existsSync(join(svcDir, 'starts.log')) ? readFileSync(join(svcDir, 'starts.log'), 'utf8').trim().split('\n').filter(Boolean) : []);
const alive = (pid) => {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
};
const echo = { plugin: 'check', service: 'echo', unit: 'machine' };
const echoStart = { ...echo, command: 'DELAY=700 node echo.mjs', cwd: svcDir, lifetime: 'persistent', channel: 'uds', address: 'echo.sock' };

try {
  let a = await client('svc-a');
  const b = await client('svc-b');

  // 1. attach-or-start 동시 두 번 → 하나만 뜬다
  const [ra, rb] = await Promise.all([a.call('serviceStart', echoStart), b.call('serviceStart', echoStart)]);
  assert.deepStrictEqual([ra.started, rb.started].sort(), [false, true], '하나만 started');
  assert.strictEqual(ra.id, rb.id, '같은 tmux 세션');
  await sleep(300);
  assert.strictEqual(starts().length, 1, '프로세스는 하나');
  console.log('ok  attach-or-start: 동시 두 번 → 하나');

  // 2. 준비 대기 — 서비스는 700ms 뒤 listen, connect 는 그때까지 기다린다
  const t0 = Date.now();
  const { conn } = await a.call('serviceConnect', { ...echo });
  assert.ok(Date.now() - t0 >= 300, `준비 전에 붙었다 (${Date.now() - t0}ms)`);
  await a.call('serviceWrite', { conn, data: b64('hello\n') });
  await until(() => dataOf(a, conn) === 'hello\n', 'echo 응답');
  console.log(`ok  준비 대기 ${Date.now() - t0}ms 뒤 연결, 바이트 중계`);

  // 3. detach — 연결을 끊고 클라이언트를 닫아도 산다
  await a.call('serviceDisconnect', { conn });
  a.ws.close();
  await sleep(500);
  const list1 = await b.call('serviceList', {});
  assert.strictEqual(list1.filter((s) => s.service === 'echo').length, 1, '목록에 남는다');
  assert.ok(alive(starts()[0]), '프로세스가 산다');
  console.log('ok  detach 뒤에도 산다');

  // 4. 데몬 재시작 — 백엔드를 내려 데몬이 유휴 종료(grace 2s·세션 grace 2s)한 뒤 새 백엔드가 새 데몬을 띄운다
  b.ws.close();
  backend.kill();
  await until(() => !existsSync(env.SUPERLITE_SOCK), '데몬 유휴 종료', 15000);
  backend = startBackend();
  a = await client('svc-c');
  await until(async () => (await a.call('serviceList', {})).some((s) => s.service === 'echo' && s.connected), '새 데몬이 헬퍼에 다시 붙는다');
  const { conn: c2 } = await a.call('serviceConnect', { ...echo });
  await a.call('serviceWrite', { conn: c2, data: b64('again\n') });
  await until(() => dataOf(a, c2) === 'again\n', '재시작 뒤 echo');
  assert.strictEqual(starts().length, 1, '다시 띄우지 않았다');
  console.log('ok  데몬 재시작 뒤 목록에 남고 다시 붙는다');

  // 5. stop — 죽이고, 연결에 serviceClosed, 목록에서 빠진다
  const pid = starts()[0];
  await a.call('serviceStop', { ...echo });
  await until(() => a.events.some((e) => e.event === 'serviceClosed' && e.conn === c2), '연결 닫힘 통지');
  await until(() => !alive(pid), '프로세스 종료');
  assert.strictEqual((await a.call('serviceList', {})).filter((s) => s.service === 'echo').length, 0);
  console.log('ok  stop 이 죽인다');

  // 6. 대기 상한 — listen 하지 않는 서비스
  const slow = { plugin: 'check', service: 'slow', unit: 'workspace' };
  await a.call('serviceStart', { ...slow, command: 'DELAY=600000 node echo.mjs', cwd: svcDir, channel: 'uds', address: 'slow.sock' });
  await assert.rejects(a.call('serviceConnect', { ...slow, timeout: 500 }), /시간 초과/);
  await a.call('serviceStop', { ...slow });
  console.log('ok  대기 상한 초과는 에러');

  // 7. stdio 통로 — JSON 한 줄 왕복, JSON 아닌 줄은 메시지가 아니다
  const st = { plugin: 'check', service: 'stdio', unit: 'workspace' };
  await a.call('serviceStart', { ...st, command: 'node stdio.mjs', cwd: svcDir, kind: 'app' });
  await a.call('serviceConnect', { ...st });
  await a.call('serviceSend', { ...st, message: { x: 1 } });
  await until(() => a.events.some((e) => e.event === 'serviceMessage' && e.message?.echo?.x === 1), 'stdio echo');
  assert.ok(!a.events.some((e) => e.event === 'serviceMessage' && typeof e.message === 'string'), 'JSON 아닌 줄은 pane 로그');
  const listed = (await a.call('serviceList', {})).find((s) => s.service === 'stdio');
  assert.strictEqual(listed.kind, 'app');
  assert.strictEqual(listed.channel, 'stdio');
  await a.call('serviceStop', { ...st });
  console.log('ok  stdio 통로');

  // 7b. 기동 즉시 나온 첫 줄 — start 의 링크 태스크와 connect 가 동시에 붙어도 잃지 않는다 (링크 경합으로 hello 가 사라졌다)
  // 프런트처럼 connect 와 serviceList(모든 서비스에 링크 시도)를 겹쳐 보낸다 — 헬퍼가 listen 을 연 순간 두 링크가 겹치도록 10ms 간격으로. 첫 줄은 기동 뒤 0~300ms
  for (let i = 0; i < 12; i++) {
    const hs = { plugin: 'check', service: `hello${i}`, unit: 'workspace' };
    await a.call('serviceStart', { ...hs, command: `DELAY=${(i % 6) * 60} node hello.mjs`, cwd: svcDir });
    const spam = (async () => { for (let t = 0; t < 60; t++) { void a.call('serviceList', {}); await sleep(10); } })();
    await Promise.all([a.call('serviceConnect', { ...hs }), spam]);
    await until(() => a.events.some((e) => e.event === 'serviceMessage' && e.service === hs.service && e.message?.hello), `hello${i} 첫 줄`, 5000);
    await a.call('serviceStop', { ...hs });
  }
  console.log('ok  기동 즉시 나온 첫 줄도 도착');

  // 8. transient — 마지막 연결이 끊기고 유예(10s) 뒤 끝난다
  const tr = { plugin: 'check', service: 'tr', unit: 'workspace' };
  await a.call('serviceStart', { ...tr, command: 'node echo.mjs', cwd: svcDir, lifetime: 'transient', channel: 'uds', address: 'tr.sock' });
  const { conn: c3 } = await a.call('serviceConnect', { ...tr });
  await a.call('serviceDisconnect', { conn: c3 });
  await sleep(2000);
  assert.ok((await a.call('serviceList', {})).some((s) => s.service === 'tr'), '유예 중에는 산다');
  await until(async () => !(await a.call('serviceList', {})).some((s) => s.service === 'tr'), 'transient 종료', 15000);
  console.log('ok  transient 는 연결이 없으면 유예 뒤 끝난다');

  // 9. card 단위 owned — serviceRelease(owner) 가 그 카드의 것만 끝낸다
  const card = (owner) => ({ plugin: 'check', service: 'c', unit: 'card', owner });
  for (const o of ['%1', '%2']) await a.call('serviceStart', { ...card(o), command: 'node echo.mjs', cwd: svcDir, lifetime: 'owned', channel: 'uds', address: `c${o.slice(1)}.sock` });
  assert.strictEqual((await a.call('serviceRelease', { owner: '%1' })).stopped, 1);
  const left = (await a.call('serviceList', {})).filter((s) => s.service === 'c');
  assert.deepStrictEqual(left.map((s) => s.owner), ['%2']);
  await a.call('serviceStop', card('%2'));
  console.log('ok  card 단위 owned 는 release 로 끝난다');

  // 10. 서비스 웹 입구 /svc (ticket plugin-service-web) — web 서비스는 데몬이 정한 소켓에 HTTP 를 열고, relay 가 세션 /ws 를 타고 잇는다
  const web = { plugin: 'check', service: 'web', unit: 'workspace' };
  const rw = await a.call('serviceStart', { ...web, command: 'node web.mjs', cwd: svcDir, web: true });
  assert.strictEqual(rw.web, true, '목록에 web');
  const base = `http://127.0.0.1:${port}`;
  const open = await fetch(`${base}/svc/open?session=svc-c&plugin=check&service=web&unit=workspace`, { method: 'POST' });
  const { path } = await open.json();
  assert.match(path, /^\/svc\/[0-9a-f]{48}\/$/);
  let got;
  await until(async () => (got = await fetch(`${base}${path}x/y?q=1`, { headers: { cookie: 'superlite_auth=z' } })).ok, '웹 서비스 응답', 10000);
  assert.strictEqual(await got.text(), 'path:/x/y?q=1 cookie:no', '접두사를 떼고 쿼리는 두며 쿠키는 넘기지 않는다');
  assert.strictEqual(got.headers.get('referrer-policy'), 'no-referrer');
  const echoed = await new Promise((res, rej) => {
    const req = (http).request(`${base}${path}ws`, { headers: { connection: 'Upgrade', upgrade: 'echo' } });
    req.on('upgrade', (_r, sock) => { sock.once('data', (d) => { res(d.toString()); sock.destroy(); }); sock.write('ping'); });
    req.on('error', rej);
    req.end();
  });
  assert.strictEqual(echoed, 'ping', 'Upgrade 뒤 양방향');
  assert.strictEqual((await fetch(`${base}/svc/${'0'.repeat(48)}/`)).status, 404, '모르는 토큰');
  await a.call('serviceStop', { ...web });
  await until(async () => (await fetch(`${base}${path}`)).status === 404, 'stop 뒤 토큰 폐기', 5000);
  console.log('ok  서비스 웹 입구 /svc');

  a.ws.close();
  console.log('check-service: 전부 통과');
} finally {
  clearTimeout(deadline);
  // 실패로 남은 서비스 정리 — stop 만 쓴다 (tmux 서버는 마지막 세션이 끝나면 스스로 내려간다)
  try {
    const c = await client('svc-cleanup');
    for (const s of await c.call('serviceList', { all: true })) await c.call('serviceStop', { plugin: s.plugin, service: s.service, unit: s.unit, owner: s.owner }).catch(() => {});
    c.ws.close();
  } catch {}
  backend.kill();
  await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}
