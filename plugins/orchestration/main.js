// 오케스트레이션 플러그인 (ticket orchestration-plugin, 2026-09-25 사용자 확정; orchestration-plugin-apply 2026-10-23·24 개정).
//
//   superlite orchestrate new-worker <브랜치> [--preset <이름>] -- <지시문>   (오케스트레이터가 친다)
//   superlite orchestrate new-lead   <브랜치> [--preset <이름>] -- <지시문>
//   superlite worker sync                                                    (워커가 자기 워크트리에서 친다)
//   superlite worker done --submit [--close] --message <m> | --close | --abandon <키>
//
// 앞머리가 치는 쪽이다 — orchestrate 는 아래로(워커를 만든다), worker 는 위로(자기 일을 넘긴다). 최상위 오케스트레이터는 사용자가
// /roleas:... 로 직접 띄우므로 동사가 없다. new-worker·new-lead 는 동작이 같고 세션에 들어가는 역할·동사 안내(GUIDE)만 다르다.
// 흐름: `wtree new <브랜치> --no-hooks`(정책·중복 검사는 wtree 가 한다, 훅은 손대지 않는다) → git worktree list 로 새 폴더 →
// slcode 플러그인의 slcode.new 로 그 폴더에 slcode 세션 카드(요청자 옆)를 열고 지시문을 첫 턴으로 넣는다(안내는 GUIDE 주석).
// preset → model 배정표는 설정 탭의 플러그인 절(JSON, 키 이름은 저장값 보존을 위해 assign 그대로)에 있고 모르는 preset 은 거부한다.
// model 은 slcode 의 `<공급자>:<모델>` 꼴이라 벤더도 그 앞머리로 정해진다 (anthropic:·openai:, 사용자 2026-10-24).
// wtree 는 에이전트에게 보이지 않게 내부에서만 쓴다 (사용자 2026-10-24) — 안내·오류는 superlite 동사로 말한다. 동봉하지 않으므로
// 세션 머신에 설치돼 있어야 한다.
// worker done: --submit=merge, --close=키 없는 destroy(남은 것이 있으면 wtree 가 거부), 둘 다=land, --abandon <키>=그 키를 넘긴
// destroy. 끝나면 자기를 만든 세션(new-* 때 ctx.env.SLCODE_SESSION_ID)에 slcode.mail 로 알리고, 자리를 정리했으면 자기 세션을
// slcode.close 로 닫는다 — 닫기는 맨 마지막, 이 동사의 결과가 셸에 돌아간 뒤 (slcode v0.4.0 exports, 데몬 쪽 main 이라 PATH 무관).
// done 은 나중에 ticket 자동 처리를 붙일 입구라 merge·land 동사를 따로 두지 않는다.
//
// 새 방식 플러그인(plugin.json apiVersion 2) — 이 main 은 창이 아니라 세션 머신의 node 에서 돈다. wtree·git 은 워크트리가 있는
// 세션 머신에서 돌고, 카드 열기·닫기는 slcode main 이 그 터미널을 연 창에 맡긴다. 설정값(assign)과 workers 는 세션 머신에 저장된다.

/** preset → model 기본 배정 — 설정 `assign` 이 덮는다 */
const DEFAULT_ASSIGN = {
  high: 'anthropic:opus',
  low: 'anthropic:sonnet',
  coordinate: 'anthropic:fable',
  refactor: 'anthropic:opus',
  review: 'anthropic:opus',
};

const ENV_ROLE = 'SUPERLITE_ORCH_ROLE';
const ENV_BRANCH = 'SUPERLITE_ORCH_BRANCH';

const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._\/-]*$/;

const WORKER_VERBS = `- Catch up with the parent branch: superlite worker sync
- Hand in your work (merge into the parent, keep this workspace): superlite worker done --submit --message "<commit title>"
- Hand in and remove this workspace, closing this session: superlite worker done --submit --close --message "<commit title>"
- Remove this workspace when nothing is left unmerged: superlite worker done --close
- Discard unmerged work and remove the workspace (only after the user confirms): superlite worker done --abandon <key> (the key is shown when --close refuses)
- The session that started you gets a message when you run worker done. Manage this branch only through these superlite commands.`;

/** 역할 → 안내. slcode 세션이 시작될 때마다(startup·resume·압축 뒤) sfa 에이전트 플러그인의 orchestration part 훅이 orchestrate guide 로
 *  받아 넣는다 — 역할·브랜치는 slcode.new --env 로 세션에 남긴 아래 두 env 에서 (ticket orchestration-slcode-agent-plugin, 사용자 2026-11-01).
 *  옛 slcode(--env 없음)에는 예전처럼 첫 프롬프트 앞에 붙인다. Codex 워커는 이번 범위 밖이다 — slcode 안 Codex 세션은 아직 훅을 싣지 않아
 *  안내가 없다 (사용자 2026-11-01: 분배 대상은 나중에 설정으로) */
const GUIDE = {
  worker: (branch) => `[superlite orchestration] You are a worker. This folder is your own workspace (branch ${branch}), made for your task.
${WORKER_VERBS}`,
  lead: (branch) => `[superlite orchestration] You are a lead orchestrator. This folder is your lane workspace (branch ${branch}). Split your task and delegate it to workers.
- Start a worker in a new workspace under this branch: superlite orchestrate new-worker <branch> [--preset <name>] -- <instruction>
- Workers message you when they run worker done. Check their result before handing in yours.
For your own lane:
${WORKER_VERBS}`,
};

/** @param {import('@superlite/plugin').MainApi} api */
export function activate(api) {
  const spawn = (role) => async (a, ctx) => {
    const branch = String(a.branch);
    if (!BRANCH_RE.test(branch)) throw new Error(`branch name: ${branch}`);
    const prompt = /** @type {string[]} */ (a.prompt).join(' ');
    if (prompt.trim() === '') throw new Error('prompt is empty');
    const assign = await loadAssign(api);
    const preset = typeof a.preset === 'string' ? a.preset : role === 'lead' ? 'coordinate' : 'high';
    const model = assign[preset];
    if (model === undefined) throw new Error(`unknown preset: ${preset} (known: ${Object.keys(assign).join(', ')})`);
    // 카드는 요청자 터미널 옆에 연다 — 그 터미널을 연 창이 없으면 워크트리를 만들기 전에 거부한다 (만든 뒤 slcode.new 가 실패하면 빈 워크트리가 남는다)
    if (ctx.tmux === null) throw new Error('orchestrate needs a superlite terminal running in tmux (the worker card opens next to it)');
    if ((await api.window.main({ tmux: ctx.tmux })) === null) throw new Error('no superlite window has this terminal open — open it in a window and retry');

    // 정책 확인은 wtree new 자신이 한다 — 만들 수 없는 자리·이미 있는 브랜치는 아무것도 만들지 않고 거부 사유를 낸다 (실측 2026-09-25)
    const sh = (cmd) => api.proc.run(cmd, { cwd: ctx.cwd });
    const made = await sh(`wtree new ${q(branch)} --no-hooks`);
    if (made.code === 127) throw new Error(NO_WTREE);
    if (made.code !== 0) throw new Error(`cannot create workspace ${branch}: ${(made.stderr || made.stdout).trim()}`);
    const path = await worktreePath(sh, branch);
    if (path === null) throw new Error(`workspace created but its folder was not found: ${branch}`);

    // --env 는 한 번만 — 동사 해석은 같은 option 을 반복하면 마지막 값만 남긴다 (여러 쌍은 줄바꿈으로)
    const base = ['--cwd', path, '--model', model, '--title', branch];
    const legacy = [...base, '--prompt', `${GUIDE[role](branch)}\n\n${prompt}`];
    const newSession = (args) => api.verbs.run('slcode.new', args, ctx);
    let session;
    try {
      try {
        session = await newSession([...base, '--env', `${ENV_ROLE}=${role}\n${ENV_BRANCH}=${branch}`, '--prompt', prompt]);
      } catch (e) {
        // slcode 0.5.1 이하 — 동사 해석이 카드를 열기 전에 거절한다
        if (!/unknown option --env/.test(e instanceof Error ? e.message : String(e))) throw e;
        session = await newSession(legacy);
      }
    } catch (e) {
      throw new Error(`workspace created (${path}) but the slcode session failed: ${e instanceof Error ? e.message : String(e)}. Remove it from there with: superlite worker done --close`);
    }
    const workers = (await api.storage.get('workers')) ?? {};
    workers[path] = { session, branch, role, preset, model, parent: ctx.env.SLCODE_SESSION_ID ?? null, prompt, at: Date.now() };
    await api.storage.set('workers', workers);
    return `${session} ${branch} ${path} (${role}, ${model})`;
  };
  api.verbs.handle('orchestrate.new-worker', spawn('worker'));
  api.verbs.handle('orchestrate.new-lead', spawn('lead'));

  // 세션 시작 훅이 부른다 — orchestrate 로 연 세션이 아니면(env 없음) 빈 출력
  api.verbs.handle('orchestrate.guide', async (a, ctx) => {
    const role = ctx.env[ENV_ROLE], branch = ctx.env[ENV_BRANCH];
    if (!Object.hasOwn(GUIDE, role ?? '') || typeof branch !== 'string' || !BRANCH_RE.test(branch)) return '';
    return GUIDE[role](branch);
  });

  api.verbs.handle('worker.sync', async (a, ctx) => {
    const r = await api.proc.run('wtree sync', { cwd: ctx.cwd });
    if (r.code === 127) throw new Error(NO_WTREE);
    if (r.code !== 0) throw new Error(`sync failed: ${(r.stderr || r.stdout).trim()}`);
    return quiet(`${r.stdout}${r.stderr}`);
  });

  api.verbs.handle('worker.done', async (a, ctx) => {
    const submit = a.submit === true, close = a.close === true, key = typeof a.abandon === 'string' ? a.abandon : null;
    const message = typeof a.message === 'string' ? a.message : null;
    if (!submit && !close && key === null) {
      throw new Error(`choose how to finish:
  --submit --message <m>          merge into the parent, keep this workspace
  --close                         remove this workspace (refused if anything is left unmerged)
  --submit --close --message <m>  merge, then remove this workspace
  --abandon <key>                 discard what is left and remove this workspace (key from a refused --close)`);
    }
    if (key !== null && (submit || close)) throw new Error('--abandon cannot be combined with --submit or --close');
    if (submit && (message === null || message.trim() === '')) throw new Error('--submit needs --message <commit message>');
    if (!submit && message !== null) throw new Error('--message is only for --submit');

    const sh = (cmd) => api.proc.run(cmd, { cwd: ctx.cwd });
    const top = await sh('git rev-parse --show-toplevel');
    if (top.code !== 0) throw new Error('worker done must run inside a workspace (git worktree)');
    const path = top.stdout.trim();
    const branch = (await sh('git rev-parse --abbrev-ref HEAD')).stdout.trim();

    const outcome = submit && close ? 'landed' : submit ? 'submitted' : close ? 'closed' : 'abandoned';
    const cmd = submit && close ? `wtree land --squash -m ${q(message)}`
      : submit ? `wtree merge --squash -m ${q(message)}`
      : close ? 'wtree destroy'
      : `wtree destroy --key ${q(key)}`;
    const r = await sh(cmd);
    if (r.code === 127) throw new Error(NO_WTREE);
    const out = `${r.stdout}${r.stderr}`.trim();
    if (r.code !== 0) {
      // 남은 것이 있어 거부된 destroy — 무엇이 남았는지와 키를 superlite 동사로 다시 말한다 (키는 상태가 바뀌면 바뀐다, 실측 2026-10-24)
      const risk = /work-loss risk: (.*)/.exec(out)?.[1];
      const k = /--key ([0-9a-f]+)/.exec(out)?.[1];
      if (risk && k) {
        throw new Error(key === null
          ? `not removed — ${risk}. Hand it in with --submit, or discard it (after the user confirms) with: superlite worker done --abandon ${k}`
          : `not removed — the key does not match the current state (${risk}). The current key is ${k}: superlite worker done --abandon ${k}`);
      }
      throw new Error(`worker done --${outcome === 'abandoned' ? 'abandon' : submit ? 'submit' : 'close'} failed:\n${out}`);
    }

    const workers = (await api.storage.get('workers')) ?? {};
    const rec = workers[path];
    const self = ctx.env.SLCODE_SESSION_ID ?? null;
    const removed = outcome !== 'submitted';
    if (removed && rec !== undefined) {
      delete workers[path];
      await api.storage.set('workers', workers);
    }
    const lines = [`${branch}: ${outcome}`, quiet(out)];

    // 자기를 만든 세션에 알린다 — 그 세션이 꺼졌거나 slcode 가 v0.4.0 보다 낮으면 알리지 못한 까닭만 출력에 남긴다
    const slcode = api.plugins.get('slcode');
    const parent = rec?.parent ?? null;
    if (parent !== null) {
      if (typeof slcode?.mail !== 'function') lines.push('not reported: the slcode plugin is older than 0.4.0 (update it)');
      else {
        try {
          await slcode.mail({ to: parent, text: `[worker done] ${branch}: ${outcome}${submit ? ` — ${message.split('\n')[0]}` : ''}`, from: self ?? undefined });
          lines.push(`reported to ${parent}`);
        } catch (e) {
          lines.push(`not reported to ${parent}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
    // 자리를 정리했으면 자기 세션을 닫는다 — 이 결과가 셸에 돌아간 뒤에 (먼저 닫으면 출력이 셸에 닿기 전에 세션이 끊긴다)
    if (removed && self !== null) {
      if (typeof slcode?.close !== 'function') lines.push('close this session card yourself: the slcode plugin is older than 0.4.0');
      else {
        lines.push('this session closes now');
        setTimeout(() => { slcode.close(self).catch((e) => console.error(`orchestration: close ${self}: ${e instanceof Error ? e.message : e}`)); }, 1000);
      }
    }
    return lines.filter((l) => l !== '').join('\n');
  });
}

/** 성공 출력에서 wtree 명령을 권하는 줄을 뺀다 — 에이전트는 superlite 동사만 쓴다 (실패 출력은 진단용으로 그대로) */
const quiet = (out) => out.split('\n').filter((l) => !/\bwtree\b/.test(l)).join('\n').trim();

const NO_WTREE = 'this needs wtree on the session machine (not found in PATH) — install wtree and retry';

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
    if (typeof v !== 'string' || v === '') throw new Error(`setting assign.${k} must be a model string like anthropic:opus`);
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
