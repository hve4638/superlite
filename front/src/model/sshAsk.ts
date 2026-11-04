/**
 * 원격 접속 중 ssh 가 묻는 질문 (ticket ssh-password-prompt, 사용자 결정 2026-11-02) — 비밀번호·호스트 키 확인·2FA 코드.
 * relay 가 재접속을 기다리는 모든 창의 WebSocket 으로 보낸 sshAsk 를 세션마다(watch.initConnection) 여기 줄 세우고, Workbench 가 맨 앞
 * 하나를 SshAskDialog 로 띄운다. 비밀번호 기억은 relay 메모리 몫이라 창은 답을 들고 있지 않는다. 앱·웹 같은 내장 모달
 * (OS 다이얼로그에는 입력란이 없다 — model/dialog 와 별개).
 */
import { shallowReactive } from '@vue/reactivity';
import type { SshAsk } from '../backend/types';

interface Item extends SshAsk {
  /** 질문을 낸 백엔드 — 그 연결이 닫히면 함께 거둔다 */
  owner: object;
}

/** 줄 선 질문 — 맨 앞이 떠 있는 대화상자 */
export const sshAsk = shallowReactive({ queue: [] as Item[] });

export function pushSshAsk(owner: object, ask: SshAsk): void {
  sshAsk.queue = [...sshAsk.queue, { ...ask, owner }];
}

/** 그 백엔드의 질문을 모두 거둔다 — 연결이 닫혀 답할 곳이 없다 */
export function dropSshAsks(owner: object): void {
  if (sshAsk.queue.some((a) => a.owner === owner)) sshAsk.queue = sshAsk.queue.filter((a) => a.owner !== owner);
}

/** 떠 있는 대화상자의 답 — null 은 취소 */
export function answerSshAsk(answer: string | null): void {
  const [head, ...rest] = sshAsk.queue;
  if (!head) return;
  // 같은 원격을 기다리는 다른 세션에도 같은 질문이 줄 서 있다 — 답이 그쪽에 sshAskDone 으로 닿기 전에 대화상자가 한 번 더 뜨지 않게 함께 거둔다
  sshAsk.queue = rest.filter((a) => a.host !== head.host || a.prompt !== head.prompt);
  head.reply(answer);
}
