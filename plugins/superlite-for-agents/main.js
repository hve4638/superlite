// 에이전트 연동 플러그인 (ticket superlite-agent-skills, 사용자 확정 2026-10-10) — superlite 와 에이전트 CLI(Claude Code·Codex)를
// 잇는 바탕. 에이전트 쪽에 넣을 것(훅·나중의 스킬)은 모두 이 플러그인의 marketplace/ 폴더에 두고, 각 에이전트의 플러그인 CLI 로
// 설치한다 — superlite 는 에이전트 설정 파일(~/.claude/settings.json·~/.codex/config.toml)을 직접 열지 않는다.
//
//   marketplace/.claude-plugin/marketplace.json → claude/  (Claude: 상태 훅 8종 + SessionStart 초기 안내)
//   marketplace/.agents/plugins/marketplace.json → codex/   (Codex: SessionStart 초기 안내만 — Codex 가 .agents 쪽을 먼저 읽는다)
//
// 훅 명령은 SUPERLITE_SOCK 이 있을 때만 `superlite agent-event`·`superlite agents.md --brief` 를 부른다 — superlite 밖 세션에는 아무 일도
// 없다. 안내문·가이드는 심(superlite) 바이너리에 내장돼 심과 함께 갱신되고, 훅 정의는 고정이라 Codex 의 훅 신뢰(내용 해시)가
// 업데이트마다 풀리지 않는다. Codex 는 처음 한 번 TUI 에서 훅을 승인해야 실행한다 (신뢰 등록 CLI 가 없다).
//
// 설치 시점: main 이 켜질 때(데몬 시작) 확인 창 없이 (사용자 확정 2026-10-10). 새 방식 플러그인(plugin.json apiVersion 2)이라 main 은
// 창이 아니라 세션 머신의 node 에서 머신마다 한 번 돈다 — 원격 머신의 에이전트는 그 원격에 이 플러그인을 설치(Install on <원격>)했을
// 때 깔린다. storage 가 그 머신에 있어 같은 폴더·같은 버전이면 다시 돌지 않는다 (데몬 시작마다 에이전트 설정을 다시 쓰지 않게).
// Claude 는 디렉터리 marketplace 를 그 자리에서 읽어 폴더 내용 변경이 다음 세션부터 반영되고, Codex 는 캐시 사본을 쓰므로 버전·경로가
// 바뀔 때 다시 add 해 사본을 갱신한다. 팔레트의 Install·Remove 명령(renderer.js)은 지운 뒤 다시 깔 때 쓴다 — expose 'agents' 를 부른다.
//
// 제거: Plugins 뷰에서 이 플러그인을 지우면 그 직전에 uninstall 이 불려 그 머신의 에이전트에서도 뺀다 (사용자 결정 2026-10-17, 와이어
// v47). 설치 기록도 지워서, 다시 설치하면 또 자동으로 깔린다. 팔레트의 Remove 는 기록을 남긴다 — 다음 데몬 시작에 되살리지 않는다.

const MARKETPLACE = 'superlite';
const PLUGIN = 'superlite@superlite';

/** @type {import('@superlite/plugin').MainApi | null} */
let host = null;

/** @param {import('@superlite/plugin').MainApi} api */
export function activate(api) {
  host = api;
  api.expose('agents', { install: () => install(api, false), remove: () => remove(api) });
  void install(api, true);
}

export async function uninstall() {
  if (host === null) return;
  await remove(host);
  await host.storage.set('installed', null);
}

/** quiet(main 이 켜질 때)는 이미 한 자리면 건너뛰고, 결과는 실패만 알린다 */
async function install(api, quiet) {
  let dir;
  let win;
  try {
    win = (await api.platform()).os === 'windows';
    dir = await api.folder.deploy('marketplace');
  } catch (e) {
    if (!quiet) api.notify('error', `Superlite for Agents: ${e.message ?? e}`);
    return;
  }
  const run = (cmd) => api.proc.run(cmd);
  const q = (s) => (win ? `"${s}"` : `'${s.replaceAll("'", "'\\''")}'`);
  const manifest = JSON.parse((await api.folder.read('plugin.json')) ?? '{}');
  const mark = `${dir}|${manifest.version}`;
  if (quiet && (await api.storage.get('installed')) === mark) return;

  const done = [];
  const failed = [];
  if (await present(run, 'claude')) {
    const r = (await ok(run, `claude plugin marketplace add ${q(dir)}`)) ?? (await ok(run, `claude plugin install ${PLUGIN}`));
    (r ? failed : done).push(r ? `claude: ${r}` : 'Claude Code');
  }
  if (await present(run, 'codex')) {
    let r = await ok(run, `codex plugin marketplace add ${q(dir)}`);
    // 경로가 바뀌면(설치 폴더 이동, 옛 판의 원격 해시 경로 사본) Codex 는 거부한다 — 지우고 다시
    if (r?.includes('different source')) r = (await ok(run, `codex plugin marketplace remove ${MARKETPLACE}`)) ?? (await ok(run, `codex plugin marketplace add ${q(dir)}`));
    r ??= await ok(run, `codex plugin add ${PLUGIN}`);
    (r ? failed : done).push(r ? `codex: ${r}` : 'Codex');
  }
  if (failed.length > 0) api.notify('error', `Superlite for Agents: install failed — ${failed.join('; ')}`);
  else await api.storage.set('installed', mark);
  if (!quiet && failed.length === 0) {
    api.notify('info', done.length > 0 ? `Superlite for Agents: installed for ${done.join(', ')}` : 'Superlite for Agents: neither claude nor codex was found on this machine');
  }
  if (!win && done.includes('Claude Code')) await warnLegacy(api, run);
}

async function remove(api) {
  const run = (cmd) => api.proc.run(cmd);
  const failed = [];
  if (await present(run, 'claude')) {
    const r = (await ok(run, `claude plugin uninstall ${PLUGIN}`)) ?? (await ok(run, `claude plugin marketplace remove ${MARKETPLACE}`));
    if (r) failed.push(`claude: ${r}`);
  }
  if (await present(run, 'codex')) {
    const r = (await ok(run, `codex plugin remove ${PLUGIN}`)) ?? (await ok(run, `codex plugin marketplace remove ${MARKETPLACE}`));
    if (r) failed.push(`codex: ${r}`);
  }
  if (failed.length > 0) api.notify('error', `Superlite for Agents: remove failed — ${failed.join('; ')}`);
  else api.notify('info', 'Superlite for Agents: removed from Claude Code and Codex on this machine');
}

/** agent-hooks-status 시절 settings.json 에 병합한 훅이 남아 있으면 — 상태 사건이 두 번 간다 */
async function warnLegacy(api, run) {
  const r = await run(`grep -qs 'superlite agent-event' "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json"`);
  if (r.code === 0) api.notify('warning', 'Superlite for Agents: old superlite hooks remain in ~/.claude/settings.json. Run "Agent: Remove Legacy Claude Code Hooks" to remove them.');
}

async function present(run, bin) {
  return (await run(`${bin} --version`)).code === 0;
}

/** 성공이면 null, 실패면 사유 한 줄 */
async function ok(run, cmd) {
  const r = await run(cmd);
  if (r.code === 0) return null;
  const lines = `${r.stderr}\n${r.stdout}`.split('\n').filter((l) => l.trim() && !l.startsWith('WARNING'));
  return lines.slice(-1)[0]?.trim() ?? `exit ${r.code}`;
}
