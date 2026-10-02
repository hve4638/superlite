// 접속 인증 스모크 (ticket web-remote-access) — SUPERLITE_PASSWORD 설정 시:
//   무인증·오답·?tkn= 쿼리(단독 bin 은 거부)의 /ws 는 upgrade 뒤 close 4401, Authorization: Bearer 와
//   /auth/login 이 심은 쿠키는 정상 동작. 비밀번호 없는 백엔드의 Origin 불일치는 handshake 거부 그대로.
//   /auth 는 인증 여부를 204/401 로, /auth/login 은 오답 403·정답 204+Set-Cookie. attach 의 grace(와이어 v26)도 여기서.
//   cargo build -p superlite-backend -p superlite-daemon 후: node backend/relay/check-auth.mjs
import assert from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startBackend } from './check-backend.mjs';

const deadline = setTimeout(() => {
  console.error('check timeout (40s)');
  process.exit(1);
}, 40000);

const dir = mkdtempSync(join(tmpdir(), 'sl-auth-'));
const wsRoot = join(dir, 'root');
mkdirSync(wsRoot);
writeFileSync(join(wsRoot, 'a.txt'), 'hello\n');

const TOKEN = 'check-secret-1';
const BEARER = { authorization: `Bearer ${TOKEN}` };
// 포트는 OS 가 고른다 — 고정 포트는 다른 워크트리의 백엔드와 충돌한다 (check-backend.mjs 머리말)
const { backend, ws: WS, http: HTTP } = await startBackend(dir, wsRoot, {
  SUPERLITE_GRACE_SECS: '2',
  SUPERLITE_SESSION_GRACE_SECS: '1',
  SUPERLITE_PASSWORD: TOKEN,
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 연결 시도 → 'open' | 'rejected'. headers 는 Node 22+ WebSocket 의 undici 옵션 */
function tryConnect(url, headers) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    ws.onopen = () => resolve({ ws, outcome: 'open' });
    ws.onerror = () => resolve({ ws, outcome: 'rejected' });
  });
}

/** 거부의 형태 — close code(숫자) 또는 'handshake' (upgrade 자체가 막혀 close frame 이 없다).
 *  undici 는 handshake 실패에 onclose 를 내지 않고 onerror 만 낸다 (memory ws-backend-node-smoke) */
function rejection(url, headers) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    ws.onclose = (ev) => resolve(ev.code);
    ws.onerror = () => resolve('handshake');
  });
}

try {
  // 기동 대기 — 올바른 토큰으로 열릴 때까지
  let good;
  for (let i = 0; ; i++) {
    good = await tryConnect(`${WS}/ws`, BEARER);
    if (good.outcome === 'open') break;
    assert.ok(i < 50, '백엔드 기동 실패 — cargo build -p superlite-backend -p superlite-daemon 먼저');
    await sleep(100);
  }

  // 토큰 없음 / 오답은 거부돼야 하고, 거부는 upgrade 뒤 close 4401 로 온다 —
  // handshake 403 은 브라우저가 앱에 status 를 주지 않아 백엔드 다운과 구분되지 않고, 프론트가
  // 1초 간격 무한 재연결에 빠진 채 로그인 화면도 못 띄운다 (ticket ws-auth-reject-reconnect-storm).
  // 오답은 정답과 같은 길이 — 길이 가드가 아니라 XOR 비교 루프 자체를 태운다
  assert.strictEqual(await rejection(`${WS}/ws`), 4401, '무인증 거부는 close 4401');
  assert.strictEqual(
    await rejection(`${WS}/ws`, { authorization: 'Bearer check-secret-2' }),
    4401,
    '오답 거부는 close 4401',
  );
  // 단독 bin 은 ?tkn= 쿼리를 받지 않는다 — 비밀이 URL·북마크에 남던 경로 (Tauri 앱의 Registry 모드만 허용)
  assert.strictEqual(await rejection(`${WS}/ws?tkn=${TOKEN}`), 4401, '쿼리 토큰 거부는 close 4401');

  // 올바른 토큰 연결은 실제로 동작해야 한다 (관문만 열리고 중계가 죽는 회귀 방지)
  const result = await new Promise((resolve, reject) => {
    good.ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id === 1) (m.error ? reject(new Error(m.error)) : resolve(m.result));
    };
    good.ws.send(JSON.stringify({ id: 1, method: 'readFile', params: { path: 'a.txt' } }));
  });
  assert.strictEqual(result.content, 'hello\n', 'readFile via token');
  good.ws.close();

  // relay 자체 HTTP(/version)도 같은 인증 — 오답 403, 정답은 버전 JSON (release-versioning)
  assert.strictEqual(
    (await fetch(`${HTTP}/version`, { headers: { authorization: 'Bearer check-secret-2' } })).status,
    403,
    '/version 오답 거부',
  );
  const ver = await (await fetch(`${HTTP}/version`, { headers: BEARER })).json();
  assert.ok(/^\d+\.\d+\.\d+$/.test(ver.version) && typeof ver.daemonBuild === 'string', '/version 응답 형태');

  // 브라우저 경로: /auth 401 → /auth/login 오답 403, 정답 204 + 쿠키 → 쿠키로 /auth 204·/ws 연결
  assert.strictEqual((await fetch(`${HTTP}/auth`)).status, 401, '/auth 무인증 401');
  assert.strictEqual((await fetch(`${HTTP}/auth`, { headers: BEARER })).status, 204, '/auth Bearer 204');
  assert.strictEqual(
    (await fetch(`${HTTP}/auth/login`, { method: 'POST', body: 'check-secret-2' })).status,
    403,
    '/auth/login 오답 403',
  );
  const loginRes = await fetch(`${HTTP}/auth/login`, { method: 'POST', body: TOKEN });
  assert.strictEqual(loginRes.status, 204, '/auth/login 정답 204');
  const setCookie = loginRes.headers.get('set-cookie') ?? '';
  assert.ok(/^superlite_auth=[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/.test(setCookie), `쿠키 형태: ${setCookie}`);
  const COOKIE = { cookie: setCookie.split(';')[0] };
  assert.strictEqual((await fetch(`${HTTP}/auth`, { headers: COOKIE })).status, 204, '/auth 쿠키 204');
  assert.strictEqual((await fetch(`${HTTP}/auth`, { headers: { cookie: 'superlite_auth=deadbeef' } })).status, 401, '/auth 오답 쿠키 401');
  const viaCookie = await tryConnect(`${WS}/ws`, COOKIE);
  assert.strictEqual(viaCookie.outcome, 'open', '/ws 쿠키 연결');
  viaCookie.ws.close();

  // 쿠키 요청의 same-origin 관문 (ticket relay-csrf-origin-check) — 쿠키는 포트를 구분하지 않아 같은 호스트의
  // 다른 포트 페이지가 보내는 form POST·WebSocket 에도 실린다. 쿠키만으로 온 요청은 Origin = Host 여야 한다
  {
    const OTHER = 'http://127.0.0.1:1';
    const post = (path, headers) =>
      fetch(`${HTTP}${path}`, { method: 'POST', body: 'a=b', headers: { 'content-type': 'text/plain', ...headers } });
    const unfav = '/ssh/state?op=unfav&host=csrf-check';
    assert.strictEqual((await post(unfav, { ...COOKIE, origin: OTHER })).status, 403, '쿠키 + 다른 포트 Origin 의 POST 거부');
    assert.strictEqual((await post(unfav, { ...COOKIE, origin: 'null' })).status, 403, '쿠키 + Origin null 의 POST 거부');
    assert.strictEqual((await post(unfav, COOKIE)).status, 403, '쿠키 + Origin 없는 POST 거부 (브라우저는 항상 붙인다)');
    assert.strictEqual((await post(unfav, { ...COOKIE, origin: HTTP })).status, 200, '쿠키 + 같은 오리진 POST 통과');
    assert.strictEqual((await post(unfav, BEARER)).status, 200, 'Bearer + Origin 없는 POST 통과');
    assert.strictEqual((await post(unfav, { ...BEARER, origin: OTHER })).status, 200, 'Bearer 는 Origin 과 무관');
    // 새 상태 변경 라우트도 같은 관문 — 통과하면 인자 검사(400)까지 간다
    for (const path of ['/forward', '/forward/close', '/plugins/install', '/plugins/uninstall', '/plugins/deploy', '/daemon/clean', '/tmux-conf/profiles?op=delete&name=x', '/git/credentials?action=delete&host=x', '/github/oauth']) {
      assert.strictEqual((await post(path, { ...COOKIE, origin: OTHER })).status, 403, `${path} 교차 오리진 거부`);
    }
    assert.strictEqual((await post('/forward', { ...COOKIE, origin: HTTP })).status, 400, '/forward 같은 오리진은 인자 검사까지');
    assert.strictEqual(
      (await fetch(`${HTTP}/settings`, { method: 'PUT', body: '{}', headers: { ...COOKIE, origin: OTHER } })).status,
      403,
      'PUT 도 같은 관문',
    );
    // 읽기는 그대로 — 브라우저의 same-origin GET 은 Origin 이 없다
    assert.strictEqual((await fetch(`${HTTP}/plugins`, { headers: COOKIE })).status, 200, '쿠키 GET 통과');
    // WebSocket 은 CORS 밖이고 Sec-Fetch-Site 도 없다 — 교차 오리진은 소켓을 열지 않는다 (4401 이 아니다)
    assert.strictEqual(await rejection(`${WS}/ws`, { ...COOKIE, origin: OTHER }), 'handshake', '쿠키 + 다른 포트 Origin 의 /ws 거부');
    const sameWs = await tryConnect(`${WS}/ws`, { ...COOKIE, origin: HTTP });
    assert.strictEqual(sameWs.outcome, 'open', '쿠키 + 같은 오리진 /ws 연결');
    sameWs.ws.close();
  }

  // 세션 grace (와이어 v26): 단독 bin 은 attach 에 grace 를 실어 데몬 기본(300)이 아니라 자기 값으로 회수되게 한다.
  // 데몬 기본 대신 1초로 띄웠으니 세션 연결을 끊고 잠시 뒤 재접속하면 resumed=false 여야 한다
  {
    const attachOf = (headers) =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`${WS}/ws?session=grace-check`, { headers });
        ws.onmessage = (ev) => {
          const m = JSON.parse(ev.data);
          if (m.id === 0) (m.error ? reject(new Error(m.error)) : resolve({ ws, resumed: m.result.resumed }));
        };
        ws.onerror = () => reject(new Error('연결 실패'));
      });
    const first = await attachOf(BEARER);
    assert.strictEqual(first.resumed, false, '첫 attach');
    first.ws.close();
    await sleep(300);
    const second = await attachOf(BEARER);
    assert.strictEqual(second.resumed, true, 'grace 안 재접속은 resumed');
    second.ws.close();
    await sleep(7000); // grace 1초 + reaper 주기 5초
    const third = await attachOf(BEARER);
    assert.strictEqual(third.resumed, false, 'grace 뒤 재접속은 회수됨');
    third.ws.close();
  }

  // 계약의 나머지 절반: 비밀번호 미설정이면 무인증 연결이 여전히 붙고 /auth 도 204 (로컬 기본 회귀 방지)
  // 비밀번호만 뺀 두 번째 백엔드 — 같은 dir 이라 데몬 소켓은 첫 백엔드와 공유한다 (종전과 같다)
  const { backend: backend2, ws: WS2, http: HTTP2 } = await startBackend(dir, wsRoot, {
    SUPERLITE_GRACE_SECS: '2',
    SUPERLITE_SESSION_GRACE_SECS: '1',
  });
  try {
    const open = await tryConnect(`${WS2}/ws`);
    assert.strictEqual(open.outcome, 'open', '무토큰 백엔드 연결');
    open.ws.close();
    assert.strictEqual((await fetch(`${HTTP2}/auth`)).status, 204, '무인증 /auth 204');
    // 비밀번호 없는 백엔드의 유일한 관문은 Origin 검증이고, 그 탈락은 close 4401 이 아니라 handshake
    // 거부로 남는다 — 4401 은 "로그인하면 된다" 는 신호라 CSRF 시도에 줄 것이 아니고, 정당한 프론트는
    // Origin 이 어긋날 일이 없다 (ticket ws-auth-reject-reconnect-storm)
    assert.strictEqual(
      await rejection(`${WS2}/ws`, { origin: 'http://evil.example' }),
      'handshake',
      'Origin 불일치는 handshake 거부',
    );
  } finally {
    backend2.kill();
  }

  console.log('auth check: OK');
} finally {
  clearTimeout(deadline);
  backend.kill();
  rmSync(dir, { recursive: true, force: true });
}
