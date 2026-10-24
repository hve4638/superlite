// 팔레트 명령 하나 — 서비스 카드를 연다 (card.js)
/** @param {import('@superlite/plugin').RendererApi} api */
export function activate(api) {
  api.commands.register({ id: 'openCard', title: 'Bin Hello: Open Service Card', run: () => api.views.open('card', null, { as: 'card', key: `c${Date.now()}` }) });
}
