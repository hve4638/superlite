// 사용자가 이 세션의 역할을 정한다 — 처음 역할을 직접 지정하는 입구. 안내는 다음 턴에 붙고, 압축·resume 뒤에는 세션 시작 훅이 다시 넣는다
import { slcode } from 'slcode/api';

slcode.command({
  description: 'Set the orchestration role of this session',
  argumentHint: '<role>',
  complete: (c) => (c.index > 0 ? [] : ((c.state.roles ?? []) as string[]).filter((r) => r.startsWith(c.value))),
  run: async (cmd) => {
    const r = await cmd.exec('superlite', ['orchestrate', 'enter', '--role', cmd.args], { env: { SLCODE_SESSION_ID: cmd.session.id } });
    if (r.code !== 0) throw new Error(r.stderr.trim() || `exit ${r.code}`);
    const { roles, guide } = JSON.parse(r.stdout);
    cmd.state.roles = roles;
    if (!guide) throw new Error(`role must be one of: ${roles.join(', ')}`);
    cmd.state.role = cmd.args;
    cmd.context(guide);
    cmd.message(`Role: ${cmd.args}`, { icon: 'flag' });
  },
});
