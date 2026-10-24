// 플러그인 명령 템플릿 (ticket plugin-command-path) — plugin.json "bin" 의 명령은 superlite 터미널 카드·서비스 카드의 PATH 에 들어간다.
// 가리키는 파일은 설치 뒤에 생겨도 된다: 여기서는 bin-hello.make 동사가 바이너리 받기를 대신해 그 자리에 스크립트를 쓴다.
// 바깥 셸의 PATH 는 그대로다.
/** @param {import('@superlite/plugin').MainApi} api */
export async function activate(api) {
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  api.verbs.handle('bin-hello.make', async () => {
    const m = JSON.parse((await api.folder.read('plugin.json')) ?? '{}');
    const file = `${api.folder.path}/${m.bin['bin-hello']}`;
    const body = `#!/bin/sh\necho "hello from bin-hello ${m.version}"\n`;
    const r = await api.proc.run(`mkdir -p "$(dirname ${q(file)})" && printf %s ${q(body)} > ${q(file)} && chmod +x ${q(file)}`);
    if (r.code !== 0) throw new Error(r.stderr.trim() || `exit ${r.code}`);
    return `wrote ${file}`;
  });
}
