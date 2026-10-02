// 상태 보관소 스모크 (와이어 v34, ticket card-ledger-daemon) — 프런트의 store* 요청이 본 데몬을 거쳐 보관소(별도 프로세스)에 닿고,
// 같은 root 의 다른 프런트가 store 이벤트를 받는다. 터미널 card 는 tmux 세션과 맞춰지고(자동 등록·제거 때 세션 종료·셸 종료의
// exited), card 제거가 종속 서비스를 끝내며, 본 데몬이 내려갔다 다시 떠도 자료가 남는다. 보관소의 주소·파일은 SUPERLITE_SOCK
// 폴더로 격리된다. tmux 서버는 전용 소켓(SUPERLITE_TMUX_SOCK).
//   cargo build -p superlite-backend -p superlite-daemon 후: node backend/relay/check-statestore.mjs [포트]
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const deadline = setTimeout(() => {
  console.error('check timeout (120s)');
  process.exit(1);
}, 120000);

const port = Number(process.argv[2] ?? 18792);
const dir = mkdtempSync(join(tmpdir(), 'sl-store-'));
const wsRoot = join(dir, 'root');
mkdirSync(wsRoot);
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
        if (m.event === 'store') events.push(m);
      };
      const call = (method, params) =>
        new Promise((res, rej) => {
          const id = nextId++;
          pending.set(id, { res, rej });
          ws.send(JSON.stringify({ id, method, params }));
        });
      const send = (method, params) => ws.send(JSON.stringify({ method, params }));
      const info = await attach;
      return { ws, events, call, send, info };
    }
    assert.ok(i < 50, '백엔드 기동 실패 — cargo build -p superlite-backend -p superlite-daemon 먼저');
    await sleep(100);
  }
}
async function until(pred, what, ms = 5000) {
  for (let t = 0; t < ms; t += 50) {
    if (await pred()) return;
    await sleep(50);
  }
  assert.fail(`시간 초과: ${what}`);
}
const types = (c) => c.events.map((e) => e.type);

try {
  let a = await client('store-a');
  const b = await client('store-b');
  const tmux = a.info.terminal?.mode === 'tmux';

  // 1. 빈 보관소 → deck 열쇠 발급 → card 등록. 다른 프런트가 알림을 받고 rev 는 알림마다 1 씩 오른다
  const empty = await a.call('storeSnapshot', {});
  assert.deepStrictEqual([empty.decks, empty.cards, empty.open], [[], [], []]);
  await b.call('storeSnapshot', {}); // b 도 이 root 를 구독하게 한다
  const { key } = await a.call('storeDeckNew', { name: '작업' });
  assert.strictEqual((await a.call('storeSnapshot', {})).decks.length, 0, '빈 deck 은 snapshot 에 없다');
  const plugin = (await a.call('storeCardAdd', { deck: key, card: { kind: 'plugin', desc: { pluginId: 'check', viewId: 'v' } } })).id;
  await until(() => b.events.length >= 2, 'b 가 card·deck 알림을 받는다');
  assert.deepStrictEqual(types(b), ['card', 'deck']);
  assert.strictEqual(b.events[1].rev, b.events[0].rev + 1);
  assert.strictEqual(b.events[0].root, undefined, '프런트 이벤트에는 root 가 없다');
  assert.deepStrictEqual(b.events[1].deck, { key, name: '작업', cards: [plugin] });
  console.log('ok  열쇠 발급·card 등록·다른 프런트 알림');

  // 2. state — 쓰기·읽기·구독
  b.events.length = 0;
  await a.call('storeStateSet', { card: plugin, key: 'k', value: { n: 1 } });
  assert.deepStrictEqual((await b.call('storeStateGet', { card: plugin, key: 'k' })).value, { n: 1 });
  await until(() => b.events.some((e) => e.type === 'state' && e.key === 'k'), 'b 가 state 알림을 받는다');
  console.log('ok  card state 읽기·쓰기·알림');

  // 3. open — 프런트가 연 deck 은 연결이 끊기면 버려진다
  await a.call('storeOpenDecks', { decks: [key] });
  assert.deepStrictEqual((await b.call('storeSnapshot', {})).open, [key]);
  b.events.length = 0;
  a.ws.close();
  await until(() => b.events.some((e) => e.type === 'open' && e.open.length === 0), '끊긴 프런트의 open 이 비워진다');
  a = await client('store-a');
  console.log('ok  open 은 프런트 연결과 함께 사라진다');

  if (tmux) {
    // 4. 터미널 — createTerminal 의 deck 에 열쇠를 주면 등록을 기다리지 않아도 snapshot 이 그 deck 에 넣어 준다
    a.send('createTerminal', { term: 1, cols: 80, rows: 24, deck: key });
    let term;
    await until(async () => (term = (await a.call('listTerminals', {}))[0]?.id), '터미널이 뜬다');
    let snap = await a.call('storeSnapshot', {});
    assert.deepStrictEqual(snap.decks[0].cards, [plugin, term]);
    assert.strictEqual(snap.cards.find((c) => c.id === term).kind, 'terminal');
    // 자리를 정해 다시 등록해도 card 는 하나다
    await a.call('storeCardAdd', { deck: key, index: 0, card: { id: term, kind: 'terminal', desc: {} } });
    snap = await a.call('storeSnapshot', {});
    assert.deepStrictEqual(snap.decks[0].cards, [term, plugin]);
    assert.ok(snap.cards.find((c) => c.id === term).desc.created > 0, '본 데몬이 created 를 채운다');
    // 셸이 스스로 끝나면 exited 로 지워진다
    b.events.length = 0;
    a.send('termWrite', { term: 1, data: 'exit\n' });
    await until(() => b.events.some((e) => e.type === 'cardRemoved' && e.card === term && e.reason === 'exited'), '셸 종료의 exited', 8000);
    // 제거는 tmux 세션도 끝낸다
    a.send('createTerminal', { term: 2, cols: 80, rows: 24, deck: key });
    await until(async () => (term = (await a.call('listTerminals', {}))[0]?.id), '둘째 터미널이 뜬다');
    await a.call('storeSnapshot', {});
    assert.strictEqual((await a.call('storeCardRemove', { card: term, reason: 'close' })).removed.id, term);
    await until(async () => (await a.call('listTerminals', {})).length === 0, '제거된 터미널 card 의 tmux 세션이 끝난다');
    console.log('ok  터미널 card 는 tmux 세션과 맞춰진다');

    // 5. card 제거가 그 card 의 종속(owned) 서비스를 끝낸다
    const svc = { plugin: 'check', service: 's', unit: 'card', owner: plugin };
    await a.call('serviceStart', { ...svc, command: 'sleep 600', lifetime: 'owned', channel: 'tcp', address: '18999' });
    assert.strictEqual((await a.call('serviceList', {})).length, 1);
  }
  b.events.length = 0;
  assert.strictEqual((await a.call('storeCardRemove', { card: plugin, reason: 'close' })).removed.id, plugin);
  assert.strictEqual((await a.call('storeCardRemove', { card: plugin, reason: 'close' })).removed, null, '멱등');
  await until(() => b.events.some((e) => e.type === 'cardRemoved' && e.pluginId === 'check' && e.reason === 'close'), 'b 가 cardRemoved 를 받는다');
  await until(() => b.events.some((e) => e.type === 'deck' && e.deck.removed), '마지막 card 가 빠진 deck 은 사라진다');
  if (tmux) await until(async () => (await a.call('serviceList', {})).length === 0, 'owned 서비스가 끝난다');
  console.log('ok  card 제거 — 알림·빈 deck 소멸·종속 서비스 release');

  // 6. 본 데몬이 내려갔다 다시 떠도 자료가 남는다 (보관소는 별도 프로세스·파일)
  const kept = (await a.call('storeDeckNew', { name: '남는 것' })).key;
  const file = (await a.call('storeCardAdd', { deck: kept, card: { kind: 'file', desc: { path: 'a.txt' } } })).id;
  a.ws.close();
  b.ws.close();
  backend.kill();
  const pidFile = join(dir, 'daemon.pid');
  if (existsSync(pidFile)) {
    const pid = Number(readFileSync(pidFile, 'utf8'));
    await until(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    }, '본 데몬이 유휴로 끝난다', 10000);
  }
  backend = startBackend();
  a = await client('store-a2');
  const after = await a.call('storeSnapshot', {});
  assert.deepStrictEqual(after.decks, [{ key: kept, name: '남는 것', cards: [file] }]);
  assert.strictEqual((await a.call('storeDeckRemove', { deck: kept })).removed.length, 1);
  a.ws.close();
  console.log('ok  본 데몬 교체 뒤에도 남는다');
  console.log('check-statestore: 전부 통과');
} finally {
  clearTimeout(deadline);
  backend.kill();
  await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}
