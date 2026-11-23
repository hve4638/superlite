// URL 탭 주소칸의 방문 기록 (ticket browser-tab-full, Codex 내장 브라우저의 주소칸 기록) — 자식 웹뷰 URL 탭이 페이지를 다 읽을 때마다
// 주소·제목을 남기고, 주소칸에 입력하면 맞는 항목을 보인다. 이 PC 의 앱 저장소(localStorage)에 둔다 — 창·세션 공통, 최근이 앞.
// 주소는 표시용(포워드 주소를 원래 주소로 되돌린 것)이다
import { reactive } from '@vue/reactivity';

export interface UrlVisit {
  url: string;
  title: string;
}

const KEY = 'superlite.urlHistory';
const MAX = 200;

function load(): UrlVisit[] {
  try {
    const p = JSON.parse(localStorage.getItem(KEY) ?? '') as unknown;
    return Array.isArray(p) ? p.filter((x): x is UrlVisit => typeof x?.url === 'string' && typeof x?.title === 'string') : [];
  } catch {
    return [];
  }
}

const history = reactive({ list: load() });

/** 방문 기록 — 같은 주소는 앞으로 옮긴다. 제목이 비면 전에 알던 제목을 둔다 */
export function recordVisit(url: string, title: string): void {
  if (!/^https?:/i.test(url)) return;
  const old = history.list.find((v) => v.url === url);
  const list = history.list.filter((v) => v.url !== url);
  list.unshift({ url, title: title || old?.title || '' });
  history.list = list.slice(0, MAX);
  localStorage.setItem(KEY, JSON.stringify(history.list));
}

/** 제목만 바뀌었을 때 (페이지가 읽힌 뒤 제목을 바꾼다) — 순서는 그대로 */
export function retitleVisit(url: string, title: string): void {
  const v = history.list.find((x) => x.url === url);
  if (v === undefined || title === '' || v.title === title) return;
  v.title = title;
  localStorage.setItem(KEY, JSON.stringify(history.list));
}

/** 입력과 맞는 기록 — 주소나 제목에 입력이 들어 있으면 (대소문자 무시). 입력이 비면 최근 것 */
export function searchVisits(q: string, limit = 8): UrlVisit[] {
  const s = q.trim().toLowerCase();
  const hit = s === '' ? history.list : history.list.filter((v) => v.url.toLowerCase().includes(s) || v.title.toLowerCase().includes(s));
  return hit.slice(0, limit);
}
