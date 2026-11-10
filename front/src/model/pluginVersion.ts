// 플러그인 버전의 높낮이 (사용자 결정 2026-10-06) — Plugins 뷰 검색 결과가 설치본과 같은 자리의 다른 버전일 때 Upgrade·Older·Other 를
// 가른다. plugin.json 의 version 만 본다 (커밋 앞뒤는 GitHub 에서 API 없이 알 수 없다). major.minor.patch 를 숫자로 비교하고, 뒤에 무엇이
// 붙은 버전(1.2.3-alpha)은 받을 쪽이면 비교하지 않고, 설치본 쪽이면 숫자 부분이 다를 때만 비교한다:
// 1.1.0 → 1.1.1 upgrade, 1.1.0 → 1.1.1-dev other, 1.1.0-alpha → 1.1.1 upgrade, 1.1.0 ↔ 1.1.0-dev other

export type VersionStep = 'upgrade' | 'older' | 'other';

function parts(v: string): { nums: number[]; tail: boolean } | null {
  const m = /^(\d+)\.(\d+)\.(\d+)(.*)$/.exec(v.trim());
  return m ? { nums: [m[1], m[2], m[3]].map(Number), tail: m[4] !== '' } : null;
}

// ---- depends 의 버전 범위 (사용자 결정 2026-11-08 — npm semver 범위의 부분집합을 같은 뜻으로)
// 항목은 "id" 또는 "id<범위>". 범위는 공백으로 이은 비교식이 모두 맞아야 한다: ^x.y.z ~x.y.z >=x.y.z >x.y.z <=x.y.z <x.y.z =x.y.z, 연산자
// 없는 x.y.z 는 = (id 와 공백으로 띄운다). ^ 는 왼쪽에서 처음 나오는 0 아닌 자리를 고정한다(^1.4.0 = >=1.4.0 <2.0.0, ^0.5.1 = >=0.5.1 <0.6.0,
// ^0.0.3 = >=0.0.3 <0.0.4), ~ 는 minor 를 고정한다(~1.4.2 = >=1.4.2 <1.5.0). ||·하이픈 범위·x 자리·부분 판(1.4)은 받지 않는다. 비교는 semver 2.0
// 우선순위(prerelease 는 같은 판보다 낮다)이고, prerelease 판은 같은 major.minor.patch 의 prerelease 를 적은 비교식이 있을 때만 맞는다(npm 규칙).
// 데몬 main 호스트(backend/daemon/src/pluginhost.mjs)가 같은 규칙을 따로 갖는다

interface SemVer {
  nums: [number, number, number];
  pre: string[];
}
type Op = '<' | '<=' | '>' | '>=' | '=';

function semver(v: string): SemVer | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v.trim());
  return m ? { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : [] } : null;
}

/** semver 2.0 우선순위 — 음수면 a 가 낮다 */
function compare(a: SemVer, b: SemVer): number {
  for (let i = 0; i < 3; i++) if (a.nums[i] !== b.nums[i]) return a.nums[i] - b.nums[i];
  if (a.pre.length === 0 || b.pre.length === 0) return b.pre.length - a.pre.length; // prerelease 가 없는 쪽이 높다
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny && Number(x) !== Number(y)) return Number(x) - Number(y);
    if (nx !== ny) return nx ? -1 : 1; // 숫자 식별자가 낮다
    if (!nx && x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** 범위 → 비교식들. 꼴이 아니면 null (빈 범위는 []) */
function comparators(range: string): { op: Op; v: SemVer }[] | null {
  const out: { op: Op; v: SemVer }[] = [];
  for (const tok of range.trim().split(/\s+/).filter(Boolean)) {
    const m = /^(\^|~|>=|<=|>|<|=)?(.*)$/.exec(tok);
    const v = m ? semver(m[2]) : null;
    if (m === null || v === null) return null;
    const op = m[1] ?? '=';
    if (op === '^' || op === '~') {
      const [a, b, c] = v.nums;
      const hi: [number, number, number] = op === '~' ? [a, b + 1, 0] : a > 0 ? [a + 1, 0, 0] : b > 0 ? [0, b + 1, 0] : [0, 0, c + 1];
      out.push({ op: '>=', v }, { op: '<', v: { nums: hi, pre: ['0'] } }); // 상한의 -0: 그 판의 prerelease 도 넣지 않는다 (npm)
    } else out.push({ op: op as Op, v });
  }
  return out;
}

/** depends 항목 → id·범위(정규화한 글, 빈 값 = 아무 판). 꼴이 아니면 null */
export function parseDep(s: string): { id: string; range: string } | null {
  const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)(.*)$/.exec(s);
  if (m === null) return null;
  const rest = m[2].trim();
  if (rest !== '' && /^[0-9v]/.test(rest) && !/^\s/.test(m[2])) return null; // 연산자 없는 판은 id 와 띄운다
  if (comparators(rest) === null) return null;
  return { id: m[1], range: rest.split(/\s+/).filter(Boolean).join(' ') };
}

/** 판이 범위에 맞는가 — 판을 읽지 못하면 맞지 않는다 */
export function satisfies(version: string, range: string): boolean {
  const cs = comparators(range);
  const v = semver(version);
  if (cs === null || v === null) return false;
  if (v.pre.length > 0 && !cs.some((c) => c.v.pre.length > 0 && c.v.nums.every((n, i) => n === v.nums[i]))) return false;
  return cs.every(({ op, v: w }) => {
    const d = compare(v, w);
    return op === '<' ? d < 0 : op === '<=' ? d <= 0 : op === '>' ? d > 0 : op === '>=' ? d >= 0 : d === 0;
  });
}

/** 설치본 버전 → 받을 버전의 방향. 꼴이 아니거나 숫자 부분이 같으면 other */
export function versionStep(installed: string, found: string): VersionStep {
  const a = parts(installed);
  const b = parts(found);
  if (!a || !b || b.tail) return 'other';
  for (let i = 0; i < 3; i++) {
    if (b.nums[i] !== a.nums[i]) return b.nums[i] > a.nums[i] ? 'upgrade' : 'older';
  }
  return 'other';
}
