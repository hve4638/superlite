// WsBackend 재연결 스모크 (ticket relay-conn-fixes) — relay 없이 가짜 WS 서버로 close 코드별 동작을 잰다.
// 원격 접속 실패(4502)는 백오프로 자동 재시도하고(ticket term-unstable-link-no-recover), 인증 거부
// (4401)·미등록 세션(4403)은 영구 포기해 reconnect() 를 기다린다. 어느 쪽이든 요청은 큐에 남아
// 다시 열리면 나간다.
// 급단절(코드 없는 close) 은 진행 중 요청만 실패시키고 1초 뒤 자동 재연결 — 큐는 그때 나간다.
//   node front/check-ws.mjs   (Node 22 — .ts 는 타입 제거만으로 import 된다)
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const deadline = setTimeout(() => {
  console.error('check timeout (50s)');
  process.exit(1);
}, 50000);

// Node(undici) 의 WebSocket 은 핸드셰이크 실패에 error 만 내고 close 를 안 낸다 — 브라우저는 error 뒤
// close(1006) 이 따라온다. ws.ts 는 onclose 만 보므로 브라우저 순서를 흉내 낸다
const NodeWebSocket = globalThis.WebSocket;
globalThis.WebSocket = class extends NodeWebSocket {
  constructor(...args) {
    super(...args);
    let closed = false;
    this.addEventListener('close', () => (closed = true));
    this.addEventListener('error', () => setTimeout(() => {
      if (closed) return;
      closed = true;
      this.dispatchEvent(Object.assign(new Event('close'), { code: 1006, reason: '', wasClean: false }));
    }, 0));
  }
};

const { WsBackend } = await import(fileURLToPath(new URL('./src/backend/ws.ts', import.meta.url)));

// ---- 최소 WS 서버: upgrade 수락, 텍스트 프레임 수신·송신, close 프레임 — 이 검사에 필요한 만큼만
function frame(opcode, payload) {
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x80 | opcode, len]) : Buffer.from([0x80 | opcode, 126, len >> 8, len & 0xff]);
  return Buffer.concat([head, payload]);
}
function parseFrames(buf) {
  const out = [];
  let i = 0;
  while (i + 2 <= buf.length) {
    const opcode = buf[i] & 0x0f;
    const masked = (buf[i + 1] & 0x80) !== 0;
    let len = buf[i + 1] & 0x7f;
    let j = i + 2;
    if (len === 126) { len = buf.readUInt16BE(j); j += 2; }
    else if (len === 127) { len = Number(buf.readBigUInt64BE(j)); j += 8; }
    const mask = masked ? buf.subarray(j, j + 4) : null;
    if (masked) j += 4;
    if (j + len > buf.length) break;
    const payload = Buffer.from(buf.subarray(j, j + len));
    if (mask) for (let k = 0; k < len; k++) payload[k] ^= mask[k & 3];
    out.push({ opcode, payload });
    i = j + len;
  }
  return { frames: out, rest: buf.subarray(i) };
}

/** 접속마다 policy(n, url) 이 정한 대로: {close:{code,reason}} 이면 열자마자 닫고, 아니면 attach 응답 후 요청을 에코 */
const state = { conns: 0, received: [] };
let policy = () => null;
const sockets = new Set();
const server = createServer();
server.on('upgrade', (req, sock) => {
  const n = ++state.conns;
  const p = policy(n, req.url);
  // reject: 101 전에 끊는다 — 브라우저 기준 onopen 없이 onerror + close 1006
  if (p?.reject) {
    sock.destroy();
    return;
  }
  sockets.add(sock);
  sock.on('close', () => sockets.delete(sock));
  sock.on('error', () => {}); // 정리 중 닫힌 소켓에 쓰는 EPIPE
  const key = req.headers['sec-websocket-key'];
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  let buf = Buffer.alloc(0);
  const sendJson = (o) => sock.write(frame(1, Buffer.from(JSON.stringify(o))));
  const sendClose = (code, reason) => sock.write(frame(8, Buffer.concat([Buffer.from([code >> 8, code & 0xff]), Buffer.from(reason)])));
  if (p?.close) {
    sendClose(p.close.code, p.close.reason ?? '');
  } else {
    sendJson({ id: 0, result: { resumed: n > 1, ...(p?.mode ? { mode: p.mode } : {}) } });
  }
  sock.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    const { frames, rest } = parseFrames(buf);
    buf = rest;
    for (const f of frames) {
      if (f.opcode === 8) { sock.end(); return; }
      if (f.opcode !== 1) continue;
      const m = JSON.parse(f.payload.toString());
      state.received.push({ conn: n, ...m });
      // /hold 는 답하지 않는다 — 진행 중인 채 끊기는 요청을 만든다
      if (typeof m.id !== 'number' || m.params?.path === '/hold') continue;
      sendJson({ id: m.id, result: m.method === 'serviceConnect' ? { conn: 7, channel: 'stdio' } : { echo: m.method } });
    }
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `ws://127.0.0.1:${server.address().port}/ws`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** promise 의 현재 상태 — 미해결 판정용 */
const settled = (p) => Promise.race([p.then(() => 'resolved', () => 'rejected'), sleep(50).then(() => 'pending')]);

const backends = [];
try {
  // ---- 1) 4502(원격 접속 실패) — 사유를 알리되 스스로 다시 붙는다. reconnect() 를 부르지 않아도
  //         백오프 대기(2초) 뒤의 재연결에서 큐가 나간다. 종전에는 여기서 영구히 얼어붙었다
  policy = (n) => (n === 1 ? { close: { code: 4502, reason: 'ssh 실패' } } : null);
  const b1 = new WsBackend(url, 's1');
  backends.push(b1);
  const conn1 = [];
  b1.onConnection((ok, err) => conn1.push([ok, err]));
  await sleep(300);
  assert.deepStrictEqual(conn1.at(-1), [false, 'ssh 실패'], `4502 통보: ${JSON.stringify(conn1)}`);
  const req1 = b1.workspace();
  await sleep(100);
  assert.strictEqual(await settled(req1), 'pending', '접속 실패 뒤 요청은 실패 통보 없이 대기해야 한다');
  assert.strictEqual(state.received.length, 0, '닫힌 소켓으로 보내지 않는다');
  const res1 = await Promise.race([req1, sleep(4000).then(() => 'timeout')]);
  assert.deepStrictEqual(res1, { echo: 'workspace' }, `4502 → 자동 재연결 뒤 큐 전송: ${JSON.stringify(res1)} (received=${JSON.stringify(state.received)})`);
  assert.deepStrictEqual(conn1.at(-1), [true, undefined], '재접속 성공 통보');

  // ---- 2) 4403(미등록 세션)만 영구 포기 — 스스로 다시 붙지 않고 reconnect() 를 기다린다
  state.conns = 0;
  state.received.length = 0;
  policy = (n) => (n === 1 ? { close: { code: 4403, reason: 'unknown session' } } : null);
  const b2 = new WsBackend(url, 's2');
  backends.push(b2);
  await sleep(300);
  const req2 = b2.stat('/x');
  await sleep(2500); // 4502 였다면 이 사이에 자동 재연결이 붙었을 시간
  assert.strictEqual(await settled(req2), 'pending', '4403 뒤 요청 대기');
  assert.strictEqual(state.conns, 1, `4403 뒤 자동 재연결이 없어야 한다 (conns=${state.conns})`);
  b2.reconnect();
  const res2 = await Promise.race([req2, sleep(1500).then(() => 'timeout')]);
  assert.deepStrictEqual(res2, { echo: 'stat' }, `4403 → reconnect 뒤 큐 전송: ${JSON.stringify(res2)}`);

  // ---- 2a) 4503(ssh 인증 거부) — 사유를 알리고 멈춘다. Retry(reconnect())로만 다시 붙는다 (ticket remote-ssh-robust)
  state.conns = 0;
  state.received.length = 0;
  policy = (n) => (n === 1 ? { close: { code: 4503, reason: 'Permission denied (publickey)' } } : null);
  const b2d = new WsBackend(url, 's2d');
  backends.push(b2d);
  const conn2d = [];
  b2d.onConnection((ok, err) => conn2d.push([ok, err]));
  await sleep(2500); // 4502 였다면 이 사이에 자동 재연결이 붙었을 시간
  assert.deepStrictEqual(conn2d.at(-1), [false, 'Permission denied (publickey)'], `4503 통보: ${JSON.stringify(conn2d)}`);
  assert.strictEqual(state.conns, 1, `4503 뒤 자동 재연결이 없어야 한다 (conns=${state.conns})`);
  const req2d = b2d.stat('/d');
  b2d.reconnect();
  assert.deepStrictEqual(await Promise.race([req2d, sleep(1500).then(() => 'timeout')]), { echo: 'stat' }, '4503 → reconnect 뒤 큐 전송');

  // ---- 2a'') 4504(헬퍼를 원격에 둘 수 없다, 와이어 v54) — 4503 처럼 멈추고 placeFailed 로 알린다. reconnect() 로 다시 붙으면
  //           attach 응답의 mode 가 onRemoteMode 로 온다 (없으면 full)
  state.conns = 0;
  state.received.length = 0;
  policy = (n) => (n === 1 ? { close: { code: 4504, reason: 'no helper for linux-riscv64' } } : { mode: 'minimal' });
  const b2f = new WsBackend(url, 's2f');
  backends.push(b2f);
  const conn2f = [];
  const mode2f = [];
  b2f.onConnection((ok, err, placeFailed) => conn2f.push([ok, err, placeFailed]));
  b2f.onRemoteMode((m) => mode2f.push(m));
  await sleep(2500); // 4502 였다면 이 사이에 자동 재연결이 붙었을 시간
  assert.deepStrictEqual(conn2f.at(-1), [false, 'no helper for linux-riscv64', true], `4504 통보: ${JSON.stringify(conn2f)}`);
  assert.strictEqual(state.conns, 1, `4504 뒤 자동 재연결이 없어야 한다 (conns=${state.conns})`);
  const req2f = b2f.stat('/f');
  b2f.reconnect();
  assert.deepStrictEqual(await Promise.race([req2f, sleep(1500).then(() => 'timeout')]), { echo: 'stat' }, '4504 → reconnect 뒤 큐 전송');
  assert.deepStrictEqual(mode2f, ['minimal'], `attach mode 통보: ${JSON.stringify(mode2f)}`);
  const mode2g = [];
  policy = () => null;
  const b2g = new WsBackend(url, 's2g');
  backends.push(b2g);
  b2g.onRemoteMode((m) => mode2g.push(m));
  await b2g.stat('/g');
  assert.deepStrictEqual(mode2g, ['full'], `mode 없는 attach 는 full: ${JSON.stringify(mode2g)}`);

  // ---- 2a') linkState — 소켓은 열린 채 불안정을 알리고 되돌린다. 연결 상태 통보는 일어나지 않는다 (ticket remote-ssh-robust)
  state.conns = 0;
  policy = () => null;
  const b2e = new WsBackend(url, 's2e');
  backends.push(b2e);
  const link2e = [];
  const conn2e = [];
  b2e.onLinkState((u) => link2e.push(u));
  b2e.onConnection((ok) => conn2e.push(ok));
  await b2e.stat('/e');
  for (const s of sockets) s.write(frame(1, Buffer.from(JSON.stringify({ event: 'linkState', unstable: true }))));
  for (const s of sockets) s.write(frame(1, Buffer.from(JSON.stringify({ event: 'linkState', unstable: false }))));
  await sleep(200);
  assert.deepStrictEqual(link2e, [true, false], `linkState 통보: ${JSON.stringify(link2e)}`);
  assert.deepStrictEqual(conn2e, [], 'linkState 는 연결 상태를 바꾸지 않는다');

  // ---- 2b) 4401(인증 거부)도 영구 포기 — 구독자(onAuthRequired)에게 알리고 reconnect() 를 기다린다
  //          (ticket ws-auth-reject-reconnect-storm). 4502 의 백오프가 이 정지를 덮지 않아야 한다
  state.conns = 0;
  state.received.length = 0;
  policy = (n) => (n === 1 ? { close: { code: 4401, reason: 'auth required' } } : null);
  const b2a = new WsBackend(url, 's2a');
  backends.push(b2a);
  let authAsked = 0;
  b2a.onAuthRequired(() => (authAsked += 1));
  await sleep(2500); // 4502 였다면 이 사이에 자동 재연결이 붙었을 시간
  assert.strictEqual(authAsked, 1, `4401 은 onAuthRequired 로 한 번 알려야 한다 (${authAsked})`);
  assert.strictEqual(state.conns, 1, `4401 뒤 자동 재연결이 없어야 한다 (conns=${state.conns})`);
  const req2a = b2a.stat('/y');
  b2a.reconnect();
  assert.deepStrictEqual(
    await Promise.race([req2a, sleep(1500).then(() => 'timeout')]),
    { echo: 'stat' },
    '4401 → reconnect 뒤 큐 전송',
  );

  // ---- 3) 접속 실패 → 이어지는 재연결이 급단절(1006) 로 실패해도 미전송 큐는 살아남고,
  //         다음 자동 재연결 때 나간다. 종전에는 낡은 opened=true 로 큐까지 실패 처리됐다
  state.conns = 0;
  state.received.length = 0;
  policy = (n) => (n === 1 ? { close: { code: 4502, reason: 'x' } } : n === 2 ? { reject: true } : null);
  const b3 = new WsBackend(url, 's3');
  backends.push(b3);
  const conn3 = [];
  b3.onConnection((ok, err) => conn3.push([ok, err]));
  await sleep(300);
  const req3 = b3.workspace();
  // 2번째 접속은 upgrade 전에 거부 → 1006 — 큐(req3)는 아직 미전송이라 살아 있어야 한다
  b3.reconnect();
  await sleep(300);
  assert.strictEqual(await settled(req3), 'pending', `급단절 뒤 미전송 큐가 실패 처리됐다 (received=${JSON.stringify(state.received)})`);
  const res3 = await Promise.race([req3, sleep(4000).then(() => 'timeout')]);
  assert.deepStrictEqual(res3, { echo: 'workspace' }, `자동 재연결 뒤 큐 전송: ${JSON.stringify(res3)} conns=${state.conns} received=${JSON.stringify(state.received)} conn3=${JSON.stringify(conn3)}`);

  // ---- 4) 열린 연결의 급단절 — 진행 중 요청만 실패, 이후 요청은 큐 → 자동 재연결 뒤 전송 (기존 계약 회귀)
  state.conns = 0;
  state.received.length = 0;
  policy = () => null;
  const b4 = new WsBackend(url, 's4');
  backends.push(b4);
  await sleep(200);
  assert.deepStrictEqual(await b4.workspace(), { echo: 'workspace' }, '정상 요청');
  const req4 = b4.stat('/after');
  await sleep(50);
  assert.strictEqual(await settled(req4), 'resolved', '정상 요청 2');
  // 서버가 임의로 끊는다 (코드 없는 close)
  for (const s of sockets) s.destroy();
  await sleep(200);
  const req5 = b4.readDir('/q');
  assert.strictEqual(await settled(req5), 'pending', '끊김 중 요청은 큐에');
  const res5 = await Promise.race([req5, sleep(2500).then(() => 'timeout')]);
  assert.deepStrictEqual(res5, { echo: 'readDir' }, `재연결 뒤 큐 전송: ${JSON.stringify(res5)}`);

  // ---- 5) 끊겨서 실패한 요청과 닫힌 서비스 연결에는 code BACKEND_DISCONNECTED 가 붙는다 — 플러그인이 기동 실패와 가르는 식별자
  //         (ticket plugin-backend-disconnected-code). 다시 붙다 4502 로 실패해도 같다
  // 소켓을 끊으면 앞 절의 백엔드들도 다시 붙는다 — 접속 순번 대신 이 세션의 접속만 센다
  let conns5 = 0;
  policy = (_n, u) => (u.includes('=s5') && ++conns5 === 2 ? { close: { code: 4502, reason: '통로가 끊겼다' } } : null);
  const b5 = new WsBackend(url, 's5');
  backends.push(b5);
  const svc5 = [];
  b5.onServiceEvent((ev) => svc5.push(ev));
  await b5.serviceConnect({ plugin: 'p', service: 's' });
  const held5 = b5.stat('/hold').catch((e) => e);
  await sleep(100);
  for (const s of sockets) s.destroy();
  const err5 = await held5;
  assert.deepStrictEqual([err5.message, err5.code], ['백엔드 연결이 끊겼다', 'BACKEND_DISCONNECTED'], '끊김으로 실패한 요청의 code');
  assert.deepStrictEqual(svc5, [{ kind: 'closed', conn: 7, error: '백엔드 연결이 끊겼다', code: 'BACKEND_DISCONNECTED' }], `끊김으로 닫힌 서비스 연결의 code: ${JSON.stringify(svc5)}`);
  // 끊긴 동안 부른 요청은 큐에 있다가 다시 열리면 나간다 — 그 연결이 4502 로 닫히면 실패한다
  const again5 = await b5.stat('/hold').catch((e) => e);
  assert.deepStrictEqual([again5.message, again5.code], ['통로가 끊겼다', 'BACKEND_DISCONNECTED'], '4502 로 실패한 요청의 code');

  // ---- 5a) 자동 재시도를 멈추는 close(4503 등)와 데몬이 알린 닫힘에는 code 가 없다
  policy = (_n, u) => (u.includes('=s5a') ? { close: { code: 4503, reason: 'Permission denied' } } : null);
  const b5a = new WsBackend(url, 's5a');
  backends.push(b5a);
  const err5a = await b5a.stat('/hold').catch((e) => e);
  assert.deepStrictEqual([err5a.message, err5a.code], ['Permission denied', undefined], '4503 으로 실패한 요청에는 code 가 없다');
  policy = () => null;
  const b5b = new WsBackend(url, 's5b');
  backends.push(b5b);
  const svc5b = [];
  b5b.onServiceEvent((ev) => svc5b.push(ev));
  await b5b.serviceConnect({ plugin: 'p', service: 's' });
  for (const s of sockets) s.write(frame(1, Buffer.from(JSON.stringify({ event: 'serviceClosed', conn: 7, error: 'exited' }))));
  await sleep(200);
  assert.deepStrictEqual(svc5b, [{ kind: 'closed', conn: 7, error: 'exited' }], `데몬이 알린 닫힘: ${JSON.stringify(svc5b)}`);

  console.log('ws check: OK');
} finally {
  clearTimeout(deadline);
  for (const b of backends) b.dispose();
  server.close();
  for (const s of sockets) s.destroy();
}
