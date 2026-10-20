// 화면 (sandbox iframe) — ctx.llm.experiment.chat 은 창이 대신 relay 에 묻는다. 결과는 JSON 값이라 그대로 다음 past 로 넣는다.
// 화면이 다시 로드되면 대화가 지워진다 (이어 가려면 결과를 ctx.setState 나 storage 에 두면 된다)
/** @param {HTMLElement} el @param {import('@superlite/plugin').ViewCtx} ctx */
export function mount(el, ctx) {
  el.innerHTML = `
    <style>
      .wrap { padding: 8px 12px; display: grid; gap: 8px; }
      .log { display: grid; gap: 6px; white-space: pre-wrap; }
      .me { color: var(--vscode-descriptionForeground); }
      .err { color: var(--vscode-errorForeground); }
      textarea { font: inherit; padding: 4px 6px; color: var(--vscode-input-foreground); background: var(--vscode-input-background);
        border: 1px solid var(--vscode-input-border, transparent); resize: vertical; }
      .row { display: flex; gap: 8px; }
      button { padding: 4px 12px; border: 0; border-radius: 2px; cursor: pointer; font: inherit;
        background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
    </style>
    <div class="wrap">
      <div class="log" data-id="log"></div>
      <textarea data-id="input" rows="3" placeholder="Ask the model (Ctrl+Enter)"></textarea>
      <div class="row"><button data-id="ask">Ask</button><button data-id="reset">New chat</button></div>
    </div>`;
  const $ = (id) => el.querySelector(`[data-id="${id}"]`);
  const line = (cls, text) => {
    const d = document.createElement('div');
    d.className = cls;
    d.textContent = text;
    $('log').append(d);
  };
  let past = null;
  const ask = async () => {
    const input = $('input').value.trim();
    if (!input) return;
    $('input').value = '';
    line('me', `> ${input}`);
    $('ask').disabled = true;
    try {
      past = await ctx.llm.experiment.chat(input, { past });
      line('', past.text);
    } catch (e) {
      line('err', String(e?.message ?? e));
    } finally {
      $('ask').disabled = false;
    }
  };
  $('ask').onclick = ask;
  // Ctrl+Enter 는 창 단축키일 수 있어 document 에서 막는다 (index.d.ts 새 방식 절)
  $('input').onkeydown = (e) => {
    if (e.key === 'Enter' && e.ctrlKey) {
      e.preventDefault();
      ask();
    }
  };
  $('reset').onclick = () => {
    past = null;
    $('log').textContent = '';
  };
}
