// 실험 API api.llm.experiment.chat 시험 플러그인 (기존 방식 ui 플러그인) — 사이드바에서 설정(AI Model)의 모델과 대화한다.
// 답으로 받은 결과를 다음 chat 의 past 로 넣어 대화를 잇는다. experiment 아래 API 는 언제든 바뀔 수 있다.
/** @param {import('@superlite/plugin').PluginApi} api */
export function activate(api) {
  api.views.register('chat', { title: 'LLM Hello', icon: 'sparkle', mount: (el) => mountChat(el, api.llm) });
  api.sidebar.register('chat', { icon: 'sparkle', title: 'LLM Hello', view: 'chat' });
}

/** @param {HTMLElement} el @param {import('@superlite/plugin').PluginLlm} llm */
function mountChat(el, llm) {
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
      // past 에 지난 결과를 넣으면 대화가 이어진다
      past = await llm.experiment.chat(input, { past, system: 'You are a helpful assistant inside the superlite editor.' });
      line('', past.text);
    } catch (e) {
      line('err', String(e?.message ?? e));
    } finally {
      $('ask').disabled = false;
    }
  };
  $('ask').onclick = ask;
  $('input').onkeydown = (e) => {
    if (e.key === 'Enter' && e.ctrlKey) ask();
  };
  $('reset').onclick = () => {
    past = null;
    $('log').textContent = '';
  };
}
