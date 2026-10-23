// 요청자 env 템플릿 (ticket plugin-verb-env) — plugin.json "env" 에 적은 이름만 동사의 ctx.env 로 온다. 여기 세 이름은 superlite 가 아는
// 안전한 이름이라 Install 때 묻지 않는다. 다른 이름을 적으면 Install 을 누를 때 목록을 보이고 확인을 받는다.
// env 는 셸이 마음대로 바꿀 수 있으므로 "누가 불렀나" 를 보여 주는 정보로만 쓰고 권한 판단에 쓰지 않는다.
/** @param {import('@superlite/plugin').MainApi} api */
export async function activate(api) {
  api.verbs.handle('env-hello', (_a, ctx) => {
    const env = ctx.env ?? {};
    if (env.SLCODE_SESSION_ID) return `slcode session ${env.SLCODE_SESSION_ID}`;
    if (env.CLAUDE_CODE_SESSION_ID) return `Claude Code session ${env.CLAUDE_CODE_SESSION_ID}`;
    if (env.CODEX_THREAD_ID) return `Codex thread ${env.CODEX_THREAD_ID}`;
    return 'not run by an agent session';
  });
}
