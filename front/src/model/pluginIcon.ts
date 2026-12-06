/**
 * 플러그인 card·탭 아이콘 (ticket plugin-svg-icon, 사용자 확정 2026-12-05). 값(ViewDecl.icon·ctx.setIcon)이 `.svg` 로 끝나면 플러그인 폴더
 * 기준 SVG 파일, 아니면 codicon 이름이다. SVG 는 문서에 넣지 않고 img·CSS mask 로만 그린다 — 브라우저가 이미지 SVG 의 스크립트·외부 참조를
 * 돌리지 않으므로 정제하지 않는다. 색은 SVG 가 정한다: currentColor 가 있으면 글자색 한 색(mask, 테마·활성 탭을 따른다), 없으면 자체 색(img).
 * 그래서 처음 볼 때 파일을 한 번 읽어 판정하고 주소별로 기억한다 (주소에 mtime 이 있어 플러그인이 바뀌면 다시 읽는다).
 */
import { reactive } from 'vue';
import { fileUrl, instanceKey, plugins } from './plugin';

export type PluginIconLook = { kind: 'codicon'; name: string } | { kind: 'img' | 'mask'; url: string };

const FALLBACK: PluginIconLook = { kind: 'codicon', name: 'package' };

/** SVG 파일 주소 → 그리는 방식 ('bad' 는 읽지 못함). 읽기 시작한 주소는 asked 에 — 그리는 중(computed)에 반응형 값을 바꾸지 않게 따로 둔다 */
const modes = reactive(new Map<string, 'img' | 'mask' | 'bad'>());
const asked = new Set<string>();

export function isSvgIcon(icon: string): boolean {
  return /\.svg$/i.test(icon);
}

/** 플러그인 아이콘을 어떻게 그릴지 — 그 머신에서 켜지는 인스턴스의 폴더에서 찾는다. 판정 전이면 null(빈 칸), 아이콘이 없거나 파일을 못 읽으면
 *  package. 반응형 (plugins.list·판정 결과를 읽는다) */
export function pluginIconLook(pluginId: string, machine: string, icon: string | undefined): PluginIconLook | null {
  if (icon === undefined || icon === '') return FALLBACK;
  if (!isSvgIcon(icon)) return { kind: 'codicon', name: icon };
  const key = instanceKey(pluginId, machine);
  const rec = key === null ? undefined : plugins.list.find((r) => r.key === key);
  const url = rec === undefined ? '' : fileUrl(rec, icon);
  if (url === '') return FALLBACK;
  const mode = modes.get(url);
  if (!asked.has(url)) probe(url, `${pluginId}: ${icon}`);
  if (mode === 'bad') return FALLBACK;
  if (mode === 'img' || mode === 'mask') return { kind: mode, url };
  return null;
}

// 주소에는 relay 토큰이 있어 로그에는 플러그인과 경로만 적는다
function probe(url: string, label: string): void {
  asked.add(url);
  fetch(url)
    .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
    .then((t) => modes.set(url, /currentcolor/i.test(t) ? 'mask' : 'img'))
    .catch((e: unknown) => {
      console.warn(`plugin icon ${label}: ${String(e)}`);
      modes.set(url, 'bad');
    });
}
