/**
 * 저장한 ssh 비밀번호 목록 (ticket ssh-password-store) — 값은 relay 가 OS 자격 증명 저장소에 두고, 여기는 목록과 지우기만 부른다
 * (비밀번호는 프론트로 오지 않는다). 앱에서만 쓴다: 웹 서빙은 메모리 기억뿐이라 액티비티바에 항목이 없다.
 */
import { shallowReactive } from '@vue/reactivity';
import { backendApiUrl } from './host';
import { errText, notify } from './notifications';

export interface SavedSshPassword {
  host: string;
  /** ssh 질문 문구 — 항목의 키 */
  prompt: string;
  /** 키 암호 질문에는 없다 */
  user: string | null;
  /** 저장 시각 (epoch 초) */
  savedAt: number;
}

export const sshPasswords = shallowReactive({ items: [] as SavedSshPassword[] });

/** 목록 재조회 — 자격 증명 관리자에서 직접 지운 항목은 relay 가 여기서 뺀다 */
export async function refreshSshPasswords(): Promise<void> {
  const url = backendApiUrl('/ssh/passwords');
  if (url === null) return;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`);
    sshPasswords.items = ((await res.json()) as { items: SavedSshPassword[] }).items;
  } catch (e) {
    notify('error', `Failed to load saved SSH passwords: ${errText(e)}`);
  }
}

export async function forgetSshPassword(item: SavedSshPassword): Promise<void> {
  const url = backendApiUrl('/ssh/passwords', { action: 'delete', host: item.host, prompt: item.prompt });
  if (url === null) return;
  try {
    const res = await fetch(url, { method: 'POST' });
    if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`);
  } catch (e) {
    notify('error', `Failed to delete saved SSH password: ${errText(e)}`);
  }
  await refreshSshPasswords();
}
