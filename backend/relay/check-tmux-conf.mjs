// /tmux-conf 교차 오리진 스모크 (ticket relay-conn-fixes) — Tauri 앱은 프론트 오리진(tauri.localhost)과
// relay 가 달라 PUT 앞에 브라우저가 OPTIONS preflight 를 보낸다. relay 가 이를 2xx + allow-methods 로
// 받아야 저장이 된다 (종전 405 → "Failed to fetch"). 브라우저 없이 preflight 요청을 그대로 보내 헤더를
// 확인하고, PUT → GET 왕복으로 파일 저장까지 본다. 앱과 같이 토큰 모드로 띄운다.
//   cargo build -p superlite-backend -p superlite-daemon 후: node backend/relay/check-tmux-conf.mjs
import assert from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startBackend } from './check-backend.mjs';

const deadline = setTimeout(() => {
  console.error('check timeout (20s)');
  process.exit(1);
}, 20000);

const dir = mkdtempSync(join(tmpdir(), 'sl-tmuxconf-'));
const wsRoot = join(dir, 'root');
mkdirSync(wsRoot);
const TOKEN = 'check-secret-3';
// 포트는 OS 가 고른다 — 고정 포트는 다른 워크트리의 백엔드와 충돌한다 (check-backend.mjs 머리말)
const { backend, http: HTTP } = await startBackend(dir, wsRoot, {
  SUPERLITE_GRACE_SECS: '2',
  SUPERLITE_PASSWORD: TOKEN,
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const url = `${HTTP}/tmux-conf`;
const AUTH = { authorization: `Bearer ${TOKEN}` };
const ORIGIN = 'http://tauri.localhost';

try {
  for (let i = 0; ; i++) {
    const ok = await fetch(`${HTTP}/version`, { headers: AUTH }).then((r) => r.ok, () => false);
    if (ok) break;
    assert.ok(i < 50, '백엔드 기동 실패 — cargo build -p superlite-backend -p superlite-daemon 먼저');
    await sleep(100);
  }

  // 1) preflight — 브라우저가 PUT 앞에 보내는 것과 같은 요청. 2xx + PUT 허용 + 오리진 허용
  const pre = await fetch(url, {
    method: 'OPTIONS',
    headers: { origin: ORIGIN, 'access-control-request-method': 'PUT', 'access-control-request-headers': 'content-type' },
  });
  assert.ok(pre.status >= 200 && pre.status < 300, `preflight status ${pre.status} (종전 405)`);
  assert.ok(/\bPUT\b/.test(pre.headers.get('access-control-allow-methods') ?? ''), `allow-methods: ${pre.headers.get('access-control-allow-methods')}`);
  assert.ok(/content-type/i.test(pre.headers.get('access-control-allow-headers') ?? ''), `allow-headers: ${pre.headers.get('access-control-allow-headers')}`);
  assert.strictEqual(pre.headers.get('access-control-allow-origin'), '*', 'allow-origin');

  // 2) PUT → 파일 → GET 왕복 (교차 오리진 헤더 그대로). 편집 대상은 새로 만든 프로필이다 —
  //    default 는 읽기 전용(아래 3)이고, ?profile= 를 명시해야 활성 프로필이 무엇이든 결과가 같다
  const PROFILE = 'check';
  const made = await fetch(`${url}/profiles?op=create&name=${PROFILE}`, { method: 'POST', headers: { origin: ORIGIN, ...AUTH } });
  assert.strictEqual(made.status, 200, `프로필 생성 ${made.status}`);
  assert.ok((await made.json()).names.includes(PROFILE), '생성한 프로필이 목록에');
  const profUrl = `${url}?profile=${PROFILE}`;
  const body = 'set -g mouse on\n# check\n';
  const put = await fetch(profUrl, { method: 'PUT', headers: { origin: ORIGIN, ...AUTH }, body });
  assert.strictEqual(put.status, 204, `PUT status ${put.status}`);
  assert.strictEqual(put.headers.get('access-control-allow-origin'), '*', 'PUT 응답 allow-origin');
  const got = await fetch(profUrl, { headers: { origin: ORIGIN, ...AUTH } });
  assert.strictEqual(await got.text(), body, 'GET 이 PUT 본문을 돌려준다');

  // 2-1) default 프로필은 읽기 전용 — 쓰기 거부가 계약이다 (ticket check-tmux-conf-broken).
  //      409(자원 상태와 충돌)이지 500 이 아니다 — 서버 고장이 아니라 거부된 요청이다.
  //      profile 생략도 같다: 이 스크립트는 HOME 을 격리해 띄워 활성 프로필이 default 다
  for (const target of [`${url}?profile=default`, url]) {
    const ro = await fetch(target, { method: 'PUT', headers: { origin: ORIGIN, ...AUTH }, body: 'x' });
    assert.strictEqual(ro.status, 409, `default 쓰기 거부 ${ro.status} (${target})`);
    assert.match(await ro.text(), /읽기 전용/, 'default 거부 사유');
  }

  // 3) 토큰 없는 PUT 은 여전히 403 — preflight 응답이 권한을 넓히지 않는다
  const noTkn = await fetch(profUrl, { method: 'PUT', headers: { origin: ORIGIN }, body: 'x' });
  assert.strictEqual(noTkn.status, 403, `토큰 없는 PUT ${noTkn.status}`);

  console.log('tmux-conf check: OK');
} finally {
  clearTimeout(deadline);
  backend.kill();
  rmSync(dir, { recursive: true, force: true });
}
