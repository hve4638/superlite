// 플러그인 버전의 높낮이 (사용자 결정 2026-10-06) — Plugins 뷰 검색 결과가 설치본과 같은 자리의 다른 버전일 때 Upgrade·Older·Other 를
// 가른다. plugin.json 의 version 만 본다 (커밋 앞뒤는 GitHub 에서 API 없이 알 수 없다). major.minor.patch 를 숫자로 비교하고, 뒤에 무엇이
// 붙은 버전(1.2.3-alpha)은 받을 쪽이면 비교하지 않고, 설치본 쪽이면 숫자 부분이 다를 때만 비교한다:
// 1.1.0 → 1.1.1 upgrade, 1.1.0 → 1.1.1-dev other, 1.1.0-alpha → 1.1.1 upgrade, 1.1.0 ↔ 1.1.0-dev other

export type VersionStep = 'upgrade' | 'older' | 'other';

function parts(v: string): { nums: number[]; tail: boolean } | null {
  const m = /^(\d+)\.(\d+)\.(\d+)(.*)$/.exec(v.trim());
  return m ? { nums: [m[1], m[2], m[3]].map(Number), tail: m[4] !== '' } : null;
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
