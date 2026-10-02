// check-*.mjs 공통 기동 하니스 (ticket check-tmux-conf-broken).
//
// 종전에는 스크립트마다 고정 포트(18788~18799)를 박아 두고 "그 주소가 응답하면 기동 성공" 으로 봤다.
// 이 머신처럼 워크트리가 여럿이면 다른 세션의 백엔드가 같은 포트를 먼저 잡는다. 그러면 이쪽 백엔드는
// bind 실패로 즉시 죽는데 스크립트는 그것을 보지 않고 남의 백엔드에 붙어 검사를 계속했다 — 남의
// 워크스페이스를 대상으로 파일을 쓰고 지웠고, 상대 경로 조회가 엉뚱한 곳을 봐 원인 모를 실패로 남았다
// (check-etag 의 `stat 디렉토리 → ENOENT` 가 그 사례).
//
// 그래서 포트를 고정하지 않는다. SUPERLITE_HTTP 의 포트를 0 으로 주면 OS 가 빈 포트를 고르고, 백엔드가
// 기동 줄에 실제 주소를 찍는다 (main.rs). 그 줄을 읽어 주소를 얻으므로 충돌 자체가 성립하지 않는다.
// 백엔드가 기동 줄을 내기 전에 죽으면 그 사실이 바로 에러가 된다.
//
// 홈·설정·tmux 소켓도 여기서 임시 폴더로 돌린다 — 검사가 이 머신의 daemon.log 를 불리고 공유 tmux
// 서버에 세션을 남기던 문제(3.4GB 로그의 한 축)를 한 자리에서 막는다.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 검사용 백엔드 하나를 띄우고 주소를 돌려준다.
 *
 * @param dir  이 검사의 임시 루트 (mkdtempSync 결과) — 소켓·홈·설정·tmux 소켓이 전부 이 아래로 간다
 * @param wsRoot  백엔드에 넘길 워크스페이스 루트
 * @param extraEnv  검사별 추가 env (SUPERLITE_PASSWORD·SUPERLITE_TMUX·SHELL·GRACE 류). 같은 키면 이쪽이 이긴다
 * @returns {Promise<{backend, port, http, ws, env}>} http='http://127.0.0.1:<포트>', ws='ws://127.0.0.1:<포트>'
 */
export async function startBackend(dir, wsRoot, extraEnv = {}) {
  const env = {
    ...process.env,
    SUPERLITE_SOCK: join(dir, 'daemon.sock'),
    SUPERLITE_HTTP: '127.0.0.1:0', // OS 가 빈 포트를 고른다 — 실제 값은 기동 줄에서 읽는다
    // 이 머신의 홈을 건드리지 않는다 — cache_dir 은 HOME 만 보므로 daemon.log 가 여기로 오고,
    // config_dir 은 XDG_CONFIG_HOME 이 우선이다. tmux 소켓을 주지 않으면 -L <슬러그> 공유 서버에
    // 붙어 검사 세션이 남는다
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, 'config'),
    SUPERLITE_TMUX_SOCK: join(dir, 'tmux.sock'),
    ...extraEnv,
  };
  // extraEnv 가 undefined 를 주면 그 키를 지운다 — 상속한 process.env 값을 비우는 통로
  // (check-tmux 의 SUPERLITE_TMUX 처럼 "설정되어 있지 않아야" 하는 변수)
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  const bin = fileURLToPath(new URL('../../target/debug/superlite-backend', import.meta.url));
  const backend = spawn(bin, [wsRoot], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  backend.on('error', () => {}); // ENOENT 는 아래 타임아웃 에러가 안내한다

  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`백엔드 기동 줄이 5초 안에 안 나왔다 (cargo build -p superlite-backend -p superlite-daemon 먼저?)\n${seen}`)),
      5000,
    );
    let seen = '';
    const done = (fn, arg) => {
      clearTimeout(timer);
      backend.stderr.removeAllListeners('data');
      fn(arg);
    };
    backend.stderr.on('data', (b) => {
      seen += b.toString();
      // 기동 줄: `superlite-backend: http://127.0.0.1:<포트> root=… dist=… auth=…`
      const m = seen.match(/superlite-backend: http:\/\/[^\s:]+:(\d+)\s/);
      if (m) done(resolve, Number(m[1]));
    });
    backend.once('exit', (code) =>
      done(reject, new Error(`백엔드가 기동 전에 종료됐다 (code ${code})\n${seen}`)),
    );
  });

  return { backend, port, http: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}`, env };
}
