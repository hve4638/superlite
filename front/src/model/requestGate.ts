// 창 요청의 허용 판정 (ticket front-request-gate, 와이어 v56) — 원격의 프로그램이 `sl <동사>` 로 창에 맡기는 요청 가운데 판정 대상
// 동사(registerVerb 의 gated — 지금은 llm)를 실행 전에 가린다. 사용자의 자격 증명은 이 PC 에만 있어 허용 여부를 정할 수 있는 곳이
// 창뿐이다. 규칙은 방화벽 식이다: 위에서부터 보고 처음 맞는 규칙의 action(allow·ask·deny), 맞는 규칙이 없으면 deny. 허용의 단위는
// 요청이 온 자리 — 특정 .slview 파일과 특정 보존 터미널 card (사용자 결정 2026-11-16·17).
// 규칙의 원본은 이 PC 설정 폴더의 request-rules.json (relay /request-rules — 파일 IO 만). 판정마다 새로 읽는다 — 창이 여럿이어도 다른
// 창이 더한 규칙을 바로 보고, 기억해 둔 사본이 없어 어긋날 일이 없다 (요청 하나에 이 PC 안의 GET 한 번).
// 자리는 데몬이 조사한 caller 로만 정한다 (심이 적어 보낸 tty·tmux 는 쓰지 않는다). 프로세스 사슬은 ask 창의 표시용이고 규칙의
// 기준이 아니다 — 이름과 명령줄은 프로세스가 스스로 바꿀 수 있다.
import { trackRequest } from './cardDrawer';
import { confirm, confirming } from './dialog';
import { backendApiUrl } from './host';
import { errText, notify } from './notifications';
import { machineOf } from './plugin';
import type { SessionCtx } from './session';
import { askText, DEFAULT_RULES, judge, parseRules, withRule, type Caller, type Place, type RequestRule } from './requestRules';

async function readText(): Promise<string> {
  const url = backendApiUrl('/request-rules');
  if (url === null) return '';
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return res.text();
}

/** 지금의 규칙 — 읽지 못하거나 원문이 틀리면 기본 규칙(전부 ask)으로 떨어진다: 허용 쪽으로도 말없는 거부 쪽으로도 실패하지 않게 */
async function currentRules(): Promise<RequestRule[]> {
  try {
    const { rules, bad } = parseRules(await readText());
    if (bad > 0) notify('warning', `request-rules.json: ${bad} invalid rule(s) ignored`);
    return rules;
  } catch (e) {
    notify('warning', `request-rules.json is not usable, asking for every request: ${errText(e)}`);
    return DEFAULT_RULES;
  }
}

/** 규칙을 더한 뒤 훅 — configfiles 가 등록해 열린 원문 탭을 새 원문으로 맞춘다 (settings 의 setSettingsSaved 와 같은 방식) */
let onSaved: ((text: string) => void) | null = null;
export function setRulesSaved(fn: (text: string) => void): void {
  onSaved = fn;
}

async function addRule(rule: RequestRule): Promise<void> {
  const url = backendApiUrl('/request-rules');
  if (url === null) throw new Error('request rules cannot be saved in this window');
  const text = withRule(await readText(), rule);
  const res = await fetch(url, { method: 'PUT', body: text });
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  onSaved?.(text);
}

/** caller → 자리. term 은 그 터미널을 띄운 .slview 파일(터미널 칸·trigger 실행), tmux 는 보존 터미널 card */
async function placeOf(ctx: SessionCtx, caller: Caller | null): Promise<Place> {
  const machine = machineOf(ctx);
  if (caller === null) return { machine };
  if (caller.term !== null) {
    const slview = await ctx.slviews.fileOfTerm(caller.term);
    return slview !== null ? { machine, slview } : { machine };
  }
  if (caller.tmux !== null) {
    const find = () => ctx.terminals.state.list.find((t) => t.id === caller.tmux);
    let info = find();
    if (info === undefined) {
      // 방금 만든 card 는 목록에 아직 없을 수 있다
      await ctx.terminals.refreshTerminals().catch(() => undefined);
      info = find();
    }
    // 서비스의 tmux 세션(slcode card 등 — 목록 행에 service 선언이 실린다)은 터미널 card 가 아니다. 이번에는 위치를 모르는 요청으로
    // 다룬다 (사용자 결정 2026-11-17 — card 를 찾는 방법이 ticket admin-verb-permission 과 겹친다)
    if (info !== undefined && (info as { service?: unknown }).service == null) return { machine, card: info.id, created: info.created, cardName: info.name };
  }
  return { machine };
}

function callerOf(v: unknown): Caller | null {
  if (v === null || typeof v !== 'object') return null;
  const o = v as { term?: unknown; tmux?: unknown; processes?: unknown };
  const processes = (Array.isArray(o.processes) ? o.processes : []).filter(
    (p): p is Caller['processes'][number] => typeof p?.pid === 'number' && typeof p.name === 'string' && typeof p.cmdline === 'string',
  );
  return { term: typeof o.term === 'number' ? o.term : null, tmux: typeof o.tmux === 'string' ? o.tmux : null, processes };
}

// ask 창은 한 번에 하나 — trigger 여럿이 함께 요청해도 차례로 묻는다 (웹의 확인 창은 겹치면 뒤의 것이 바로 cancel 이 된다)
let asking: Promise<unknown> = Promise.resolve();

/**
 * 판정 대상 동사의 실행 직전에 dispatch 가 부른다 — 통과하면 돌아오고, 거부면 throw (요청자에게 에러로 간다).
 * ask 는 "이번만 허용 / 이 파일·card 는 항상 허용 / 거부". 자리를 모르면 "항상 허용" 이 없다. 묻는 동안 요청자는 기다린다
 */
export async function gate(ctx: SessionCtx, verb: string, argv: string[], rawCaller: unknown): Promise<void> {
  const caller = callerOf(rawCaller);
  const place = await placeOf(ctx, caller);
  // 거부 사유는 요청자에게 알리지 않는다 — 규칙으로 거부됐는지 사용자가 거부했는지 같은 문구다 (사용자 결정 2026-11-17)
  const denied = (): Error => new Error(`${verb.split('.').join(' ')}: denied`);
  const action = judge(await currentRules(), verb, place);
  if (action === 'allow') return;
  if (action === 'deny') throw denied();
  const known = place.slview !== undefined || place.card !== undefined;
  // 그 card 의 서랍 요청 목록에도 (ticket card-link-drawer) — 확인 창은 그대로, 서랍은 보이기만
  const done = trackRequest(ctx, place.card ?? null, { kind: 'gate', title: `sl ${verb.split('.').join(' ')}`, detail: argv.join(' ') });
  const turn = asking.then(async () => {
    // 기다리는 사이 앞의 답이 규칙을 더했을 수 있다 — 같은 자리의 요청을 두 번 묻지 않는다
    const again = judge(await currentRules(), verb, place);
    if (again !== 'ask') return again;
    // 다른 확인 창(미저장 닫기 등)이 떠 있으면 닫힐 때까지 기다린다 — 웹의 확인 창은 하나뿐이라 겹치면 이 물음이 보이지도 않고 거부된다
    while (confirming()) await new Promise((r) => setTimeout(r, 200));
    const choice = await confirm({
      ...askText(verb, argv, place, caller),
      confirmLabel: 'Allow Once',
      ...(known ? { secondaryLabel: place.slview !== undefined ? 'Always Allow This File' : 'Always Allow This Card' } : {}),
      cancelLabel: 'Deny',
      // 원격이 고른 시점에 뜨는 창이다 — 터미널에 치던 Enter 가 허용이 되지 않게 기본 버튼을 Deny 로
      defaultCancel: true,
    });
    if (choice === 'cancel') return 'deny';
    if (choice === 'secondary') {
      const rule: RequestRule = place.slview !== undefined
        ? { verb, machine: place.machine, slview: place.slview, action: 'allow' }
        : { verb, machine: place.machine, card: place.card!, created: place.created!, action: 'allow' };
      // 저장에 실패해도 이번 요청은 허용한다 — 사용자가 허용을 골랐다
      await addRule(rule).catch((e: unknown) => notify('error', `Failed to save the request rule: ${errText(e)}`));
    }
    return 'allow';
  });
  asking = turn.catch(() => undefined);
  const result = await turn.catch((e: unknown) => {
    done(false);
    throw e;
  });
  done(result === 'allow');
  if (result !== 'allow') throw denied();
}
