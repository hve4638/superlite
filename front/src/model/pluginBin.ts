/**
 * 플러그인 명령의 이름 겹침 (ticket plugin-command-path, 사용자 확정 2026-10-24). 새 방식(apiVersion 2, ui 아님) 플러그인은 plugin.json
 * `bin` 에 명령 이름 → 플러그인 폴더 기준 경로를 적고, 세션 머신의 데몬(pluginhost sync_bin)이 터미널·서비스 카드 PATH 의 플러그인 명령
 * 폴더에 링크를 둔다. 한 머신에서 한 이름은 한 플러그인만 — 창은 설치 전에 막고, 그래도 겹치면(개발 폴더·손으로 복사) 데몬이 어느
 * 쪽도 링크하지 않으므로 Plugins 뷰 행에 사유를 보인다.
 */
import type { PluginManifest } from '../../../plugin-api';
import type { PluginRecord } from './plugin';

type Rec = Pick<PluginRecord, 'id' | 'machine' | 'manifest' | 'status' | 'main' | 'mainBad'>;

/** 그 매니페스트가 PATH 에 넣을 명령 이름 — 기존 방식·ui 플러그인은 빈 목록 */
export function declaredBin(m: Partial<PluginManifest>): string[] {
  if (m.apiVersion !== 2 || m.type === 'ui' || m.bin === null || typeof m.bin !== 'object') return [];
  return Object.keys(m.bin);
}

/** 설치 전 검사 — 그 머신에 설치된 다른 플러그인(꺼진 것 포함 — 켜면 겹친다)이 이미 쓰는 이름이면 사유, 아니면 null. id 가 같은 설치본(같은
 *  플러그인의 다른 버전)은 견주지 않는다 */
export function binTaken(list: readonly Rec[], id: string, names: string[], machine: string): string | null {
  for (const r of list) {
    if (r.machine !== machine || r.id === id) continue;
    const hit = names.find((n) => declaredBin(r.manifest).includes(n));
    if (hit !== undefined) return `the command "${hit}" is already provided by ${r.id}${machine !== '' ? ` on ${machine}` : ''}`;
  }
  return null;
}

/** 이미 겹친 경우의 행 사유 — 같은 머신의 켜진 다른 main 이 같은 이름을 선언하면 (데몬은 둘 다 링크하지 않는다) */
export function binClash(list: readonly Rec[], rec: Rec): string | undefined {
  const on = (r: Rec): boolean => r.main === true && r.status !== 'disabled' && r.mainBad !== true;
  if (!on(rec)) return undefined;
  for (const r of list) {
    if (r === rec || r.machine !== rec.machine || !on(r)) continue;
    const hit = declaredBin(rec.manifest).find((n) => declaredBin(r.manifest).includes(n));
    if (hit !== undefined) return `Command "${hit}" is not on the terminal PATH: ${r.id} also declares it`;
  }
  return undefined;
}
