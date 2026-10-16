// 창 쪽 코드 (plugin.json renderer) — 창마다 보이지 않는 sandbox iframe 하나에서 한 번 돈다. 명령·사이드바·인터페이스 공개를 맡고,
// 화면은 card.js 가 카드마다 따로 그린다 (메모리를 함께 쓰지 않는다 — views.post·onMessage 로 주고받는다). api 의 함수는 모두
// Promise 다. 타입은 @superlite/plugin 의 RendererApi.
/** @param {import('@superlite/plugin').RendererApi} api */
export function activate(api) {
  let opened = 0;
  const open = (text, opener) =>
    api.views.open('card', { text }, { as: 'card', key: `c${Date.now()}-${++opened}`, ...(opener ? { opener, focus: true } : {}) });

  api.commands.register({ id: 'openCard', title: 'Main Hello: Open Card', run: () => open('from the command palette') });
  api.sidebar.register('panel', { icon: 'smiley', title: 'Main Hello', view: 'card' });

  // main 의 hello.card 가 부른다 — scope own 이라 다른 플러그인의 main 은 부르지 못한다
  api.expose('cards', { open: (text, tmux) => open(text, tmux ?? undefined) }, { scope: 'own' });

  // 카드가 보낸 메시지 — 알림을 띄우고 모든 카드에 "몇 번째 메시지" 를 돌려준다
  let heard = 0;
  api.views.onMessage((msg, from) => {
    if (msg?.type !== 'say') return;
    heard++;
    api.notify('info', `Main Hello (${from.slot}): ${msg.text}`);
    api.views.post({ type: 'heard', count: heard });
  });
}
