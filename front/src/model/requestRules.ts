// 창 요청의 허용 규칙 (ticket front-request-gate) — request-rules.json 의 형식과 대조. 순수 함수만 둔다 (Node 로 바로 검증한다 —
// test/requestRules.test.ts). 읽기·쓰기·ask 창은 model/requestGate.
// 규칙은 방화벽 식이다: 위에서부터 보고 처음 맞는 규칙의 action(allow·ask·deny), 맞는 규칙이 없으면 deny (사용자 결정 2026-11-16)

export type RuleAction = 'allow' | 'ask' | 'deny';

/** request-rules.json 의 한 줄 — slview·card 가 없으면 모든 자리에 맞는다 */
export interface RequestRule {
  /** 동사 이름(점 구분), `*` 는 판정 대상인 모든 동사 */
  verb: string;
  /** 요청이 온 머신 — '' 는 이 PC, 원격이면 ssh 접속 이름. 없으면 모든 머신 */
  machine?: string;
  /** 그 머신에서의 .slview 파일 절대 경로 */
  slview?: string;
  /** 보존 터미널 card 의 tmux 세션 id 와 생성 시각 — tmux 서버가 다시 뜨면 id 가 다른 card 에 다시 쓰이므로 둘을 함께 대조한다
   *  (보관소가 재사용된 id 를 가려내는 것과 같은 값) */
  card?: string;
  created?: number;
  action: RuleAction;
}

/** 데몬이 조사한 요청자 (와이어 v56 request params.caller) — 조사하지 못하면 null (Windows·macOS 의 데몬, 터미널 밖 프로세스) */
export interface Caller {
  /** tmux 를 거치지 않는 터미널의 id (.slview 의 터미널 칸·trigger 실행) */
  term: number | null;
  /** tmux 세션 id (보존 터미널 card) */
  tmux: string | null;
  /** sl 을 실행한 프로세스부터 터미널의 첫 프로세스까지 */
  processes: { pid: number; name: string; cmdline: string }[];
}

/** 요청이 온 자리 — slview 도 card 도 없으면 위치를 모르는 요청이다 */
export interface Place {
  machine: string;
  slview?: string;
  card?: string;
  created?: number;
  /** ask 창에 보일 card 이름 */
  cardName?: string;
}

export const DEFAULT_RULES: RequestRule[] = [{ verb: '*', action: 'ask' }];
/** 파일이 없을 때 원문 탭이 보이는 내용 */
export const DEFAULT_RULES_TEXT = `${JSON.stringify({ rules: DEFAULT_RULES }, null, 2)}\n`;

/** 위에서부터 처음 맞는 규칙의 action — 없으면 deny */
export function judge(rules: RequestRule[], verb: string, place: Place): RuleAction {
  for (const r of rules) {
    if (r.verb !== '*' && r.verb !== verb) continue;
    if (r.machine !== undefined && r.machine !== place.machine) continue;
    if (r.slview !== undefined && r.slview !== place.slview) continue;
    if (r.card !== undefined && (r.card !== place.card || r.created !== place.created)) continue;
    return r.action;
  }
  return 'deny';
}

const RULE_KEYS = ['verb', 'machine', 'slview', 'card', 'created', 'action'];

function ruleOf(v: unknown): RequestRule | null {
  if (v === null || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.verb !== 'string' || (o.action !== 'allow' && o.action !== 'ask' && o.action !== 'deny')) return null;
  // 모르는 칸이 있으면 틀린 줄이다 — 조건 칸의 오타(`slvew`)를 무시하면 그 줄이 모든 자리에 맞는 허용이 된다
  if (Object.keys(o).some((k) => !RULE_KEYS.includes(k))) return null;
  const opt = (k: string, t: 'string' | 'number'): boolean => o[k] === undefined || typeof o[k] === t;
  if (!opt('machine', 'string') || !opt('slview', 'string') || !opt('card', 'string') || !opt('created', 'number')) return null;
  // card 는 생성 시각 없이 쓸 수 없다 — id 만으로는 다시 쓰인 id 의 다른 card 에 맞는다
  if ((o.card === undefined) !== (o.created === undefined)) return null;
  return o as unknown as RequestRule;
}

/** 원문 → 규칙. 빈 원문(파일 없음)은 기본 규칙. 틀린 줄은 버리고 그 수를 돌려준다. JSON 이 아니거나 rules 배열이 없으면 throw */
export function parseRules(text: string): { rules: RequestRule[]; bad: number } {
  if (text.trim() === '') return { rules: DEFAULT_RULES, bad: 0 };
  const list = (JSON.parse(text) as { rules?: unknown } | null)?.rules;
  if (!Array.isArray(list)) throw new Error('expected {"rules": [...]}');
  const rules = list.map(ruleOf).filter((r): r is RequestRule => r !== null);
  return { rules, bad: list.length - rules.length };
}

/** 원문에 규칙 한 줄을 맨 위에 더한 새 원문 — 같은 줄이 이미 있으면 그대로. rules 밖의 키는 지킨다 */
export function withRule(text: string, rule: RequestRule): string {
  const doc = (text.trim() === '' ? { rules: DEFAULT_RULES } : JSON.parse(text)) as { rules?: unknown[] } | null;
  // 객체가 아닌 원문(배열 등)에 더하면 그 줄이 저장되지 않고 사라진다 — 호출자가 저장 실패로 알린다
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('expected {"rules": [...]}');
  const list = Array.isArray(doc.rules) ? doc.rules : [];
  const same = JSON.stringify(rule);
  if (!list.some((r) => JSON.stringify(r) === same)) doc.rules = [rule, ...list];
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** 한 줄로 — 줄바꿈·제어 문자를 공백으로 바꾸고 n 자에서 자른다. 원격의 프로세스가 명령줄에 줄바꿈을 넣어 ask 창의 다른 줄(From 등)을
 *  흉내 내지 못하게 */
const clip = (s: string, n: number): string => {
  const one = s.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ');
  return one.length > n ? `${one.slice(0, n)}…` : one;
};

/** ask 창의 글 — 무엇을(명령줄), 어디서(자리), 누가(프로세스 사슬: 바깥 → 안, 가장 안쪽만 명령줄) */
export function askText(verb: string, argv: string[], place: Place, caller: Caller | null): { message: string; detail: string } {
  const where = place.slview !== undefined ? clip(place.slview, 300)
    : place.card !== undefined ? `terminal card "${clip(place.cardName ?? place.card, 80)}"`
    : 'an unknown terminal';
  const on = place.machine === '' ? 'this PC' : place.machine;
  // 공백이 든 인자는 따옴표로 — 인자의 경계가 보이게
  const shown = argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : JSON.stringify(a)));
  const lines = [clip(['superlite', ...verb.split('.'), ...shown].join(' '), 300), '', `From: ${where} (${on})`];
  const procs = caller?.processes ?? [];
  if (procs.length > 0) {
    const chain = procs.map((p, i) => (i === 0 ? clip(p.cmdline || p.name, 120) : clip(p.name, 40))).reverse();
    lines.push(`Called by: ${chain.join(' → ')}`);
  }
  return { message: `Allow "superlite ${verb.split('.').join(' ')}" to run?`, detail: lines.join('\n') };
}
