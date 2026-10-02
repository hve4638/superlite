/**
 * 에디터 영역의 세션 소속 (ticket session-tab-editor-persist) — Workbench 가 세션마다 EditorArea 를 두고 v-show 로
 * 바꿔 보이므로, 영역 안의 컴포넌트는 활성 세션 전달 shim(model/editors 의 editors 등)이 아니라 자기 세션의 ctx 를
 * 읽어야 한다 (배경 세션의 영역이 활성 세션의 탭·문서를 그리면 안 된다). EditorArea 가 provide 하고 하위가 inject 한다.
 * active 는 이 세션이 활성인가 — 포커스·커서 보고는 활성 세션의 활성 그룹만 한다.
 */
import { inject, provide, type InjectionKey } from 'vue';
import type { SessionCtx } from '../../model/session';
import { sessions } from '../../model/sessions';

export interface SessionScope {
  id: string;
  ctx: SessionCtx;
  /** 이 세션이 활성 세션인가 (반응형 — sessions.activeId 읽기) */
  active(): boolean;
}

const KEY: InjectionKey<SessionScope> = Symbol('sessionScope');

export function provideSessionScope(id: string, ctx: SessionCtx): SessionScope {
  const scope: SessionScope = { id, ctx, active: () => sessions.activeId === id };
  provide(KEY, scope);
  return scope;
}

export function useSessionScope(): SessionScope {
  const s = inject(KEY, null);
  if (!s) throw new Error('세션 scope 가 없다 — EditorArea 바깥에서 에디터 영역 컴포넌트를 썼다');
  return s;
}

/** 에디터 영역 밖(사이드바 뷰릿)에서도 쓰이는 컴포넌트용 — 없으면 null */
export function maybeSessionScope(): SessionScope | null {
  return inject(KEY, null);
}
