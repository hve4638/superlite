// 새 방식 플러그인 템플릿 (plugin.json apiVersion 2) — main 은 창이 아니라 세션 머신의 node 에서 한 번 돈다. 동사와 설정은
// plugin.json 에 선언하고, 여기서는 처리 함수만 붙인다. 이 폴더를 세션 머신의 ~/.config/superlite[-<채널>]/plugins/main-hello/ 에
// 두면 그 머신의 데몬이 켠다. 타입은 @superlite/plugin 의 MainApi. 창 쪽 코드는 renderer.js(창마다 하나)와 card.js(카드마다 하나)다.
/** @param {import('@superlite/plugin').MainApi} api */
export async function activate(api) {
  let greeting = await api.settings.get('greeting');
  api.settings.onChange((key, value) => {
    if (key === 'greeting') greeting = value;
  });

  api.verbs.handle('hello', async (a) => {
    await api.storage.set('count', ((await api.storage.get('count')) ?? 0) + 1);
    return `${greeting}, ${a.who ?? 'world'}!`;
  });
  api.verbs.handle('hello.count', async () => String((await api.storage.get('count')) ?? 0));
  api.verbs.handle('hello.pid', () => String(process.pid));

  // 창의 renderer·화면이 api.main.call('counter', …) 로 부른다 — 이 머신에 하나라 어느 PC 의 카드에서 눌러도 같은 수를 센다
  api.expose('counter', {
    async next() {
      const n = ((await api.storage.get('count')) ?? 0) + 1;
      await api.storage.set('count', n);
      return n;
    },
    pid: () => process.pid,
  });

  // 카드 열기는 창 일이다 — 메인 창의 이 플러그인 renderer 가 공개한 인터페이스를 부른다 (scope own 이라 이 main 만 부를 수 있다)
  api.verbs.handle('hello.card', async (a, ctx) => {
    const win = await api.window.main({ tmux: ctx.tmux ?? undefined });
    if (win === null) throw new Error('no window is showing this terminal');
    await win.call('main-hello/cards', 'open', (a.text ?? ['from main']).join(' '), ctx.tmux);
    return `opened in window ${win.id}`;
  });

  // 화면 일은 창이 공개한 인터페이스로 — 이 터미널을 연 창 가운데 메인 창의 main-hello-ui 가 그린다
  api.verbs.handle('hello.window', async (a, ctx) => {
    const win = await api.window.main({ tmux: ctx.tmux ?? undefined });
    if (win === null) throw new Error('no window is showing this terminal');
    await win.call('main-hello-ui/greeter', 'show', `${greeting}: ${(a.text ?? ['from main']).join(' ')}`);
    return `sent to window ${win.id}`;
  });
}
