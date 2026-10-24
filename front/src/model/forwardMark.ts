/**
 * 외부 열기 표시 (ticket url-tab-external-forward-mark) — 포워드 주소(127.0.0.1:N)로 외부 브라우저를 연 URL 탭은 탭바 지구본과
 * 툴바의 Open in External Browser 버튼을 칠한다. 외부 브라우저는 그 탭이 쥔 포워드에 기대므로, 탭을 정리하다 닫아 끊는 일을 막는다.
 *
 * 탭 id → 외부로 열 때의 로컬 포트. 탭의 포워드 포트가 그 값이 아니게 되면 외부 브라우저는 끊긴 것이라 지운다 — 반납(토글 끔·대상
 * 바뀜·탭 닫힘·재접속·탭 이동의 재마운트)과 새로고침이 새 포트를 받은 경우. 저장하지 않는다 (앱을 다시 띄우면 포워드가 없다).
 * 창마다 하나 — URL 탭 id 는 'url:'+난수라 세션끼리 겹치지 않는다
 */
import { reactive } from 'vue';

const marks = reactive(new Map<string, number>());

export function forwardMarked(tabId: string): boolean {
  return marks.has(tabId);
}

/** 외부 열기 — port 는 포워드 주소로 열었으면 그 로컬 포트, 원래 주소로 열었으면 null (칠하지 않는다) */
export function markExternalOpen(tabId: string, port: number | null): void {
  if (port !== null) marks.set(tabId, port);
}

/** 탭의 포워드 포트가 바뀌었다 (null = 반납) */
export function forwardPortChanged(tabId: string, port: number | null): void {
  if (marks.has(tabId) && marks.get(tabId) !== port) marks.delete(tabId);
}
