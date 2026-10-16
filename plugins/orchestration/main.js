// 오케스트레이션 플러그인 (ticket orchestration-plugin, 2026-09-25 사용자 확정) — 동사 하나.
//
//   superlite orchestrate <브랜치> '{"prompt":"...","task":"high"}'
//
// 요청자 카드의 셸에서 친다. 흐름: `wtree new <브랜치> --no-hooks`(정책·중복 검사는 wtree 가 한다)(훅은 손대지 않는다 — 카드·기동은 여기서)
// → git worktree list 로 새 폴더 경로 → `card new --cwd <경로> --name <브랜치> -- <기동 명령>` (요청자 옆 카드, 부모=요청자,
// lane·그룹 상속, role worker). JSON 의 prompt 는 필수, task 는 선택(기본 high) — task → {agent, model} 배정표는 설정 탭의
// 플러그인 절(JSON)에 있고 모르는 task 는 거부한다. 그 밖의 키는 오류 없이 저장소 `workers` 에 보관한다 (확장 자리).
// 기동 명령은 agent 별 한 줄(LAUNCH) — 자체 하네스로 갈 때 이 줄만 갈린다. 워크트리를 만든 뒤 카드가 실패하면 자동
// destroy 하지 않고 알린다 (정리는 사용자가 wtree destroy 로).
//
// 새 방식 플러그인(plugin.json apiVersion 2, ticket plugin-main-renderer 4단계) — 이 main 은 창이 아니라 세션 머신의 node 에서 돈다.
// 동사·설정은 plugin.json 에 선언하고 여기서는 처리 함수만 붙인다. 셸 요청이 데몬에서 바로 오므로 wtree·git 은 워크트리가 있는
// 세션 머신에서 돌고, 카드 열기(card.new)는 데몬이 그 터미널을 연 창으로 보낸다. 설정값(assign)과 workers 는 세션 머신에 저장된다.
//
// 로드: 앱에 동봉 — Plugins 뷰에서 설치(이 PC), 원격 세션은 원격 머신마다 설치("Install on <원격>" 알림). 개발은 설정 탭 개발 폴더.

/** task → {agent, model} 기본 배정 — 설정 `assign` 이 덮는다 */
const DEFAULT_ASSIGN = {
  high: { agent: 'claude', model: 'opus' },
  low: { agent: 'claude', model: 'sonnet' },
  coordinate: { agent: 'claude', model: 'fable' },
  refactor: { agent: 'claude', model: 'opus' },
  review: { agent: 'claude', model: 'opus' },
};

/** agent → 기동 명령 argv (card.new 가 셸 인용해 한 줄로 타이핑한다) */
const LAUNCH = {
  claude: (model, prompt) => ['claude', '--model', model, prompt],
  codex: (model, prompt) => ['codex', '-m', model, prompt],
};

const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._\/-]*$/;

/** @param {import('@superlite/plugin').MainApi} api */
export function activate(api) {
  api.verbs.handle('orchestrate', async (a, ctx) => {
    const branch = String(a.branch);
    if (!BRANCH_RE.test(branch)) throw new Error(`branch name: ${branch}`);
    const spec = parseSpec(String(a.spec));
    const assign = await loadAssign(api);
    const task = spec.task ?? 'high';
    const target = assign[task];
    if (target === undefined) throw new Error(`unknown task: ${task} (known: ${Object.keys(assign).join(', ')})`);
    const launch = LAUNCH[target.agent];
    if (launch === undefined) throw new Error(`unknown agent for task ${task}: ${target.agent} (known: ${Object.keys(LAUNCH).join(', ')})`);
    // 카드는 요청자 터미널 옆에 연다 — 그 터미널을 연 창이 없으면 워크트리를 만들기 전에 거부한다 (만든 뒤 card.new 가 실패하면 빈 워크트리가 남는다)
    if (ctx.tmux === null) throw new Error('orchestrate needs a superlite terminal running in tmux (the worker card opens next to it)');
    if ((await api.window.main({ tmux: ctx.tmux })) === null) throw new Error('no superlite window has this terminal open — open it in a window and retry');

    // 정책 확인은 wtree new 자신이 한다 — 만들 수 없는 자리·이미 있는 브랜치는 아무것도 만들지 않고 거부 사유를 낸다 (실측 2026-09-25)
    const sh = (cmd) => api.proc.run(cmd, { cwd: ctx.cwd });
    const made = await sh(`wtree new ${q(branch)} --no-hooks`);
    if (made.code !== 0) throw new Error(`wtree new: ${(made.stderr || made.stdout).trim()}`);
    const path = await worktreePath(sh, branch);
    if (path === null) throw new Error(`워크트리는 만들었지만 경로를 찾지 못했다: ${branch}`);

    let card;
    try {
      card = await api.verbs.run('card.new', ['--cwd', path, '--name', branch, '--', ...launch(target.model, spec.prompt)], ctx);
    } catch (e) {
      throw new Error(`워크트리는 생성됨 (${path}) — 카드 실패: ${e instanceof Error ? e.message : String(e)}. 정리는 wtree destroy`);
    }
    const workers = (await api.storage.get('workers')) ?? {};
    workers[branch] = { card, path, task, agent: target.agent, model: target.model, spec, at: Date.now() };
    await api.storage.set('workers', workers);
    return `${card} ${branch} ${path} (${target.agent} ${target.model})`;
  });
}

function parseSpec(text) {
  let spec;
  try {
    spec = JSON.parse(text);
  } catch (e) {
    throw new Error(`spec is not JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('spec must be a JSON object');
  if (typeof spec.prompt !== 'string' || spec.prompt.trim() === '') throw new Error('spec.prompt (string) is required');
  if (spec.task !== undefined && typeof spec.task !== 'string') throw new Error('spec.task must be a string');
  return spec;
}

async function loadAssign(api) {
  const raw = await api.settings.get('assign');
  if (typeof raw !== 'string' || raw.trim() === '') return DEFAULT_ASSIGN;
  let map;
  try {
    map = JSON.parse(raw);
  } catch (e) {
    throw new Error(`setting assign is not JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (map === null || typeof map !== 'object') throw new Error('setting assign must be an object');
  for (const [k, v] of Object.entries(map)) {
    if (v === null || typeof v !== 'object' || typeof v.agent !== 'string' || typeof v.model !== 'string') {
      throw new Error(`setting assign.${k} must be {agent, model}`);
    }
  }
  return map;
}

/** git worktree list --porcelain 에서 그 브랜치의 폴더 — wtree list 의 표 형식보다 안정적이다 */
async function worktreePath(sh, branch) {
  const out = await sh('git worktree list --porcelain');
  if (out.code !== 0) return null;
  let current = null;
  for (const line of out.stdout.split('\n')) {
    if (line.startsWith('worktree ')) current = line.slice('worktree '.length);
    else if (line === `branch refs/heads/${branch}`) return current;
  }
  return null;
}

/** 셸 단일 인용 */
function q(s) {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
