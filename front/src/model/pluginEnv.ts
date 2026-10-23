/**
 * 플러그인이 읽는 셸 env 의 경고 (ticket plugin-verb-env, 사용자 확정 2026-10-22). 새 방식(apiVersion 2, ui 아님) 플러그인은
 * plugin.json `env` 에 환경변수 이름을 적고, 그 main 동사의 ctx.env 에 그 이름의 값만 온다 — 거르는 쪽은 세션 머신의 데몬
 * (pluginhost run_verb)이라 값은 그 머신 밖으로 나가지 않는다. 창은 선언만 보고 Install 을 누르는 순간 모달로 묻는다.
 * 묻는 창은 앱·웹 같은 내장 모달이다 — OS 다이얼로그(model/dialog)에는 스크롤 상자가 없다.
 */
import { shallowReactive } from '@vue/reactivity';
import type { PluginManifest } from '../../../plugin-api';

export type EnvLevel = 'none' | 'weak' | 'strong';

// 이름에 들어 있으면 strong
const STRONG_PART = ['TOKEN', 'SECRET', 'PASS', 'CRED', 'APIKEY'];
// 영숫자 아닌 글자로 나눈 조각이 이것이면 strong — 짧은 말은 조각으로만 본다 (PWD 가 PW 에, GIT_AUTHOR_NAME 이 AUTH 에 걸리지 않게)
const STRONG_SEGMENT = ['API', 'KEY', 'PW', 'AUTH'];
const SAFE = ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID'];
const SAFE_PREFIX = ['SLCODE_', 'SUPERLITE_'];

/** 그 매니페스트에서 동사 ctx.env 로 갈 이름 — 기존 방식·ui 플러그인은 받지 않아 빈 목록 */
export function declaredEnv(m: Partial<PluginManifest>): string[] {
  if (m.apiVersion !== 2 || m.type === 'ui' || !Array.isArray(m.env)) return [];
  return m.env.filter((n): n is string => typeof n === 'string');
}

/** 이름 하나의 수준 — strong 이 안전 목록보다 먼저 (SLCODE_API_KEY 는 strong) */
export function envLevelOf(name: string): EnvLevel {
  const up = name.toUpperCase();
  if (STRONG_PART.some((w) => up.includes(w)) || up.split(/[^A-Z0-9]+/).some((s) => STRONG_SEGMENT.includes(s))) return 'strong';
  if (SAFE.includes(up) || SAFE_PREFIX.some((p) => up.startsWith(p))) return 'none';
  return 'weak';
}

/** 목록의 수준 — 가장 높은 것 */
export function envLevel(names: string[]): EnvLevel {
  const levels = names.map(envLevelOf);
  return levels.includes('strong') ? 'strong' : levels.includes('weak') ? 'weak' : 'none';
}

/** 묻는 중인 요청 — 있으면 Workbench 가 PluginEnvDialog 를 띄운다 */
export const envAsk = shallowReactive({
  pending: null as { id: string; names: string[]; level: EnvLevel; resolve: (ok: boolean) => void } | null,
});

/** Install 직전에 부른다 — 수준이 none 이면 묻지 않는다. 이미 떠 있으면 false */
export async function confirmPluginEnv(id: string, names: string[]): Promise<boolean> {
  const level = envLevel(names);
  if (level === 'none') return true;
  if (envAsk.pending !== null) return false;
  return new Promise((resolve) => {
    envAsk.pending = { id, names, level, resolve };
  });
}

/** 모달의 답 (Continue·Cancel) */
export function answerPluginEnv(ok: boolean): void {
  const p = envAsk.pending;
  envAsk.pending = null;
  p?.resolve(ok);
}
