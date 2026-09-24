// 순수 DOM 플러그인 예시 (ticket plugin-views) — .csv 를 표로 보는 뷰. 프레임워크 없음.
// 보여 주는 것: views.register 의 files(확장자 대응), 탭·카드·사이드바 세 자리, ctx.setState/setTitle/setBadge, settings 절,
// commands 팔레트 명령, notify 의 카드 대상. 이 폴더를 설정 탭의 개발 폴더에 적으면 로드된다.
/** @param {import('@superlite/plugin').PluginApi} api */
export function activate(api) {
  api.settings.register({
    title: 'CSV View',
    description: 'How CSV files are parsed in the table view.',
    items: [
      { key: 'delimiter', label: 'Delimiter', type: 'enum', options: ['auto', ',', ';', 'tab'], default: 'auto' },
      { key: 'header', label: 'First row is a header', type: 'boolean', default: true },
      { key: 'maxRows', label: 'Max rows', type: 'number', default: 500, description: 'Rows beyond this are not rendered.' },
    ],
  });

  const opened = new Set(); // 이 세션에서 연 파일 — 사이드바 뷰릿이 나열
  const sidebars = new Set(); // 사이드바 뷰의 다시 그리기 함수

  async function parse(text) {
    const d = await api.settings.get('delimiter');
    const header = (await api.settings.get('header')) !== false;
    const maxRows = Number(await api.settings.get('maxRows')) || 500;
    const first = text.split('\n')[0] ?? '';
    const sep = d === 'tab' ? '\t' : d === ',' || d === ';' ? d : first.includes(';') && !first.includes(',') ? ';' : first.includes('\t') ? '\t' : ',';
    const rows = text.split(/\r?\n/).filter((l) => l !== '').map((l) => l.split(sep));
    return { head: header ? rows[0] ?? [] : [], body: (header ? rows.slice(1) : rows).slice(0, maxRows), total: header ? rows.length - 1 : rows.length };
  }

  api.views.register('table', {
    title: 'CSV',
    icon: 'table',
    files: ['**/*.csv'],
    async mount(el, ctx) {
      const state = ctx.state ?? {};
      el.innerHTML = `<style>
        .wrap{padding:8px 12px;font-family:var(--vscode-editor-font-family,monospace);font-size:13px}
        .bar{display:flex;gap:8px;align-items:center;margin-bottom:8px;color:var(--vscode-descriptionForeground)}
        button{font:inherit;padding:2px 8px;background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:0;border-radius:2px;cursor:pointer}
        table{border-collapse:collapse}
        th,td{border:1px solid var(--vscode-panel-border,#444);padding:2px 8px;text-align:left}
        th{background:var(--vscode-editorGroupHeader-tabsBackground)}
        tr.sel td{background:var(--vscode-list-activeSelectionBackground);color:var(--vscode-list-activeSelectionForeground)}
      </style><div class="wrap"><div class="bar"></div><table><thead></thead><tbody></tbody></table></div>`;
      const bar = el.querySelector('.bar');
      const thead = el.querySelector('thead');
      const tbody = el.querySelector('tbody');
      let selected = typeof state.selected === 'number' ? state.selected : -1;

      async function render() {
        let text = '';
        try {
          text = state.path ? await api.fs.read(state.path) : state.text ?? '';
        } catch (e) {
          bar.textContent = `Cannot read ${state.path}: ${e.message ?? e}`;
          return;
        }
        const { head, body, total } = await parse(text);
        bar.innerHTML = '';
        const info = document.createElement('span');
        info.textContent = `${state.path ?? 'inline'} — ${total} rows (${ctx.slot})`;
        const btn = document.createElement('button');
        btn.textContent = 'Notify here';
        btn.onclick = () => api.notify('info', `Selected row: ${selected < 0 ? 'none' : selected + 1}`, { label: 'Clear', run: () => { selected = -1; ctx.setState({ ...state, selected }); void render(); } }, { card: ctx.tabId ?? undefined });
        bar.append(info, btn);
        thead.innerHTML = '';
        if (head.length) {
          const tr = document.createElement('tr');
          for (const h of head) { const th = document.createElement('th'); th.textContent = h; tr.append(th); }
          thead.append(tr);
        }
        tbody.innerHTML = '';
        body.forEach((cells, i) => {
          const tr = document.createElement('tr');
          if (i === selected) tr.className = 'sel';
          for (const c of cells) { const td = document.createElement('td'); td.textContent = c; tr.append(td); }
          tr.onclick = () => { selected = i; ctx.setState({ ...state, selected }); void render(); };
          tbody.append(tr);
        });
        ctx.setBadge(total);
        if (state.path) { opened.add(state.path); for (const fn of sidebars) fn(); }
      }
      if (state.path) ctx.setTitle(state.path.split('/').pop());
      ctx.setState({ ...state, selected });
      await render();
      el._rerender = render;
    },
    unmount(el) {
      delete el._rerender;
    },
  });

  // 사이드바 뷰릿 — 이 세션에서 연 CSV 목록, 클릭하면 탭으로, 버튼으로 카드로
  api.views.register('recent', {
    mount(el) {
      el.innerHTML = '<style>ul{list-style:none;margin:0;padding:6px 0}li{display:flex;gap:6px;padding:3px 12px;cursor:pointer}li:hover{background:var(--vscode-list-hoverBackground)}button{font:inherit;font-size:11px;padding:0 6px;background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);border:0;border-radius:2px;cursor:pointer}.empty{padding:8px 12px;color:var(--vscode-descriptionForeground)}</style><ul></ul>';
      const ul = el.querySelector('ul');
      const draw = () => {
        ul.innerHTML = '';
        if (opened.size === 0) { ul.innerHTML = '<li class="empty">Open a .csv file from the explorer.</li>'; return; }
        for (const p of opened) {
          const li = document.createElement('li');
          const name = document.createElement('span');
          name.textContent = p;
          name.style.flex = '1';
          name.onclick = () => void api.views.openFor(p);
          const card = document.createElement('button');
          card.textContent = 'as card';
          card.onclick = () => api.views.open('table', { path: p }, { as: 'card', key: `card:${p}`, title: p.split('/').pop() });
          li.append(name, card);
          ul.append(li);
        }
      };
      sidebars.add(draw);
      draw();
      el._draw = draw;
    },
    unmount(el) {
      sidebars.delete(el._draw);
    },
  });
  api.sidebar.register('csv', { icon: 'table', title: 'CSV Files', view: 'recent' });

  api.commands.register({
    id: 'openSampleCard',
    title: 'CSV: Open Sample Table as Card',
    run: () => api.views.open('table', { text: 'a,b,c\n1,2,3\n4,5,6' }, { as: 'card', key: 'sample', title: 'sample.csv' }),
  });
  api.commands.register({
    id: 'openActive',
    title: 'CSV: Open Active File as Table',
    run: () => {
      const p = api.editor.active();
      if (p) api.views.open('table', { path: p }, { key: p, title: p.split('/').pop() });
      else api.notify('warning', 'No active file tab');
    },
  });
  api.settings.onChange(() => {
    // 설정이 바뀌면 열린 표를 다시 그린다 — 각 mount 가 el._rerender 를 남겼다
    for (const host of document.querySelectorAll('.plugin-host')) {
      const root = host.shadowRoot?.children[1];
      if (root?._rerender) void root._rerender();
    }
  });
}
