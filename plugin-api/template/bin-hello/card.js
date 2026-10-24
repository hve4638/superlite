// 서비스 카드 — 카드 단위 stdio 서비스(probe)가 자기 PATH 에서 bin-hello 를 찾아 알린다. Check 를 누르면 같은 서비스가 다시 찾는다
// (이미 떠 있는 서비스도 링크가 바뀐 것을 본다).
/** @param {HTMLElement} el @param {import('@superlite/plugin').ViewCtx} ctx */
export async function mount(el, ctx) {
  el.innerHTML = `
    <style>
      .wrap { padding: 12px 16px; display: grid; gap: 8px; font-size: 13px; }
      .k { color: var(--vscode-descriptionForeground); }
      code { word-break: break-all; }
      button { justify-self: start; padding: 4px 12px; border: 0; border-radius: 2px; cursor: pointer; font: inherit;
        background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
    </style>
    <div class="wrap">
      <div><span class="k">command -v bin-hello:</span> <code data-id="which">…</code></div>
      <div><span class="k">bin-hello:</span> <code data-id="out"></code></div>
      <div><span class="k">PATH:</span> <code data-id="path"></code></div>
      <button data-id="check">Check again</button>
    </div>`;
  const $ = (id) => el.querySelector(`[data-id="${id}"]`);
  const owner = ctx.card ?? undefined;
  ctx.services.onMessage('probe', (m) => {
    $('which').textContent = m.which;
    $('out').textContent = m.out;
    $('path').textContent = m.path;
  }, { owner });
  await ctx.services.open('probe', { owner });
  $('check').onclick = () => ctx.services.send('probe', {}, { owner });
}
