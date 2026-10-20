// 새 방식 판 시험 플러그인 — renderer 는 사이드바 자리만 등록하고, 대화는 chat.js 화면(sandbox iframe)이 ctx.llm 으로 한다
/** @param {import('@superlite/plugin').RendererApi} api */
export function activate(api) {
  api.sidebar.register('chat', { icon: 'sparkle', title: 'LLM Hello v2', view: 'chat' });
}
