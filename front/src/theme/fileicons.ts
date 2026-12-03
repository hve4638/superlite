// Seti 파일 아이콘 — VS Code 와 같은 순서로 찾는다. 표는 fileicons.seti.ts (생성물).
// 테마가 직접 정한 이름 → 겹친 확장자를 긴 것부터 (a.test.ts 면 test.ts, ts) → 언어 감지(이름 → 패턴 → 확장자).
import { DEFS, DEFAULT, NAMES, EXTS, LANG_NAMES, LANG_PATTERNS, LANG_EXTS } from './fileicons.seti.ts';

interface IconDef {
  char: string;
  color: string;
}

// WHY: 표가 일반 객체라 constructor 같은 파일 이름이 Object.prototype 에 걸리지 않게 자기 키만 본다.
function at(table: Record<string, number>, key: string): number | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

function byExt(table: Record<string, number>, lower: string): number | undefined {
  for (let dot = lower.indexOf('.'); dot >= 0; dot = lower.indexOf('.', dot + 1)) {
    const hit = at(table, lower.slice(dot + 1));
    if (hit !== undefined) return hit;
  }
  return undefined;
}

export function fileIcon(name: string): IconDef {
  const lower = name.toLowerCase();
  const [char, color] =
    DEFS[
      at(NAMES, lower) ??
        byExt(EXTS, lower) ??
        at(LANG_NAMES, lower) ??
        LANG_PATTERNS.find(([re]) => re.test(lower))?.[1] ??
        byExt(LANG_EXTS, lower) ??
        DEFAULT
    ];
  return { char, color };
}
