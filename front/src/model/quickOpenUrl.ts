// Ctrl+P 의 주소 입력 (ticket quickopen-url) — 파일 모드 입력이 http:// · https:// 로 시작하면 파일 찾기 대신
// 그 주소를 URL 탭으로 여는 항목 하나를 보인다. 순수 함수 — Node 로 바로 검증한다 (front/test/quickOpenUrl.test.ts).
// 스킴 없는 주소(localhost:3000, www.…)는 파일 이름과 겹치므로 받지 않는다.

/** 입력이 가리키는 주소 — 앞뒤 공백은 떼고, 스킴 뒤에 한 글자라도 있어야 한다. 주소가 아니면 null */
export function urlOfQuery(query: string): string | null {
  const q = query.trim();
  return /^https?:\/\/\S/i.test(q) ? q : null;
}
