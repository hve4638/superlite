// 화면 (plugin.json views[].entry) — 탭·카드·사이드바 자리마다 sandbox iframe 이 하나 생겨 이 파일의 mount 를 부른다. el 은 그 iframe
// 문서의 빈 요소이고, 창의 테마 CSS 변수(--vscode-*)를 쓸 수 있다. ctx 는 그 자리의 세션에 묶인 api 와 renderer·main 과의 통로.
// 타입은 @superlite/plugin 의 ViewCtx.
/** @param {HTMLElement} el @param {import('@superlite/plugin').ViewCtx} ctx */
export async function mount(el, ctx) {
  const text = ctx.state?.text ?? (ctx.slot === 'sidebar' ? 'sidebar' : 'hello');
  el.innerHTML = `
    <style>
      .wrap { padding: 12px 16px; display: grid; gap: 10px; max-width: 520px; }
      h2 { margin: 0; font-size: 15px; font-weight: 600; }
      .muted { color: var(--vscode-descriptionForeground); }
      button { justify-self: start; padding: 4px 12px; border: 0; border-radius: 2px; cursor: pointer; font: inherit;
        background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
      button:hover { background: var(--vscode-button-hoverBackground); }
      input { padding: 4px 6px; font: inherit; color: var(--vscode-input-foreground); background: var(--vscode-input-background);
        border: 1px solid var(--vscode-input-border, transparent); }
      .row { display: flex; gap: 8px; align-items: center; }
    </style>
    <div class="wrap">
      <h2></h2>
      <div class="muted" data-id="where"></div>
      <div class="row"><button data-id="count">Count on main</button><span data-id="n"></span></div>
      <div class="row"><input data-id="say" placeholder="message to the renderer"><button data-id="send">Send</button></div>
      <div class="muted" data-id="heard"></div>
    </div>`;
  const $ = (id) => el.querySelector(`[data-id="${id}"]`);
  el.querySelector('h2').textContent = text;
  if (ctx.tabId !== null) ctx.setTitle(`Hello: ${text}`);

  const p = await ctx.platform();
  $('where').textContent = `${ctx.slot} on ${p.os}/${p.arch}`;
  // 마지막 수는 state 에 — 다시 열거나 화면이 다시 로드되어도(탭 순서 바꾸기) mount 가 그 값을 받는다
  const show = (n) => ($('n').textContent = n === undefined ? '' : `count ${n}`);
  show(ctx.state?.count);
  $('count').onclick = async () => {
    const n = await ctx.main.call('counter', 'next');
    show(n);
    if (ctx.tabId !== null) ctx.setState({ ...ctx.state, count: n });
  };
  $('send').onclick = () => ctx.post({ type: 'say', text: $('say').value || '(empty)' });
  $('say').onkeydown = (e) => {
    if (e.key === 'Enter') $('send').click();
  };
  ctx.onMessage((msg) => {
    if (msg?.type === 'heard') $('heard').textContent = `renderer heard ${msg.count} message(s)`;
  });
}
