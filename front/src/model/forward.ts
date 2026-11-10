/**
 * 원격 포트 포워드 (ticket remote-port-forward) — URL 탭의 "데몬 위치 기준 접속" 토글이 relay 의 /forward·/forward/close
 * 를 부르는 HTTP 모듈. 데몬 와이어가 아니다 — 포워드는 relay 가 `ssh -N -L 127.0.0.1:N:host:port` 로 relay(=사용자 PC)
 * 안에서 끝낸다. 그래서 앱 모드 + 원격 세션에서만 의미가 있다 (forwardSupported): 웹 모드는 브라우저가 relay 머신 밖일 수
 * 있어 이번 범위 밖(사용자 결정 2026-09-24), 로컬 세션은 포워드 대상이 없다.
 *
 * 수명은 탭이 쥔다 — UrlView 가 켤 때 open, 끌 때·닫힐 때 close. 세션의 마지막 /ws 가 끊기면 relay 가 알아서 거두므로
 * 재접속 뒤에는 다시 open 한다 (포트가 매번 달라도 무방 — 주소칸은 원래 URL 을 유지). 같은 (세션, host, port) 는 relay 가
 * 참조 수로 공유한다. plugin-url-app 등 프로그램 진입로는 editors.openUrl(url, { proxy: true }) — 이 모듈을 직접 부르지 않는다.
 */
import type { RemoteMode } from '../backend/types';
import { backendApiUrl } from './host';
import { tauri } from './tauri';

/** ssh://host/… root 의 host — sessions.remoteHost 와 같은 규칙 (sessions 를 import 하면 window 와 순환) */
function sshHostOf(root: string | null): string | null {
  const m = root === null ? null : /^ssh:\/\/([^/]+)(?:\/|$)/.exec(root);
  return m ? m[1] : null;
}

/** 이 세션에서 토글이 의미 있는가 — 앱(tauri) + 원격 root. 토글 버튼 표시·기본값(켬)·프로그램 열기의 proxy 기본값이 같은 판정.
 *  Minimal 세션(와이어 v54)은 relay 가 /forward 를 거절한다 — 원격 프로세스 없는 포워드는 후속 ticket */
export function forwardSupported(root: string | null, mode: RemoteMode = 'full'): boolean {
  return tauri !== undefined && sshHostOf(root) !== null && mode !== 'minimal';
}

/** URL 의 포워드 대상 (host, port) — http 만 (https 는 인증서 이름 불일치, 후속 ticket). 기본 포트는 80 */
export function forwardTarget(url: string): { host: string; port: number } | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:') return null;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const port = u.port === '' ? 80 : Number(u.port);
  return host === '' || !Number.isInteger(port) ? null : { host, port };
}

/** 포워드된 주소 — origin 만 127.0.0.1:N 으로 바꾸고 경로·쿼리·해시는 그대로 */
export function forwardedUrl(url: string, port: number): string {
  const u = new URL(url);
  u.hostname = '127.0.0.1';
  u.port = String(port);
  return u.href;
}

/** 포워드 열기 → 로컬 포트. session 은 데몬 세션 id (SessionCtx.session). 실패는 relay 사유를 담은 Error */
export async function openForward(session: string, target: { host: string; port: number }): Promise<number> {
  const url = backendApiUrl('/forward', { session, host: target.host, port: String(target.port) });
  if (url === null) throw new Error('relay is not reachable');
  const res = await fetch(url, { method: 'POST' });
  if (!res.ok) throw new Error(await res.text());
  const r = (await res.json()) as { port: number };
  return r.port;
}

/** 포워드 반납 — 마지막 참조면 relay 가 ssh 를 끝낸다. 실패는 무시 (relay 가 /ws 종료로 어차피 거둔다) */
export function closeForward(session: string, target: { host: string; port: number }): void {
  const url = backendApiUrl('/forward/close', { session, host: target.host, port: String(target.port) });
  if (url === null) return;
  void fetch(url, { method: 'POST' }).catch(() => {});
}
