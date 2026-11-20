// LLM 모델 연결 (ticket llm-model-config, 사용자 확정 2026-10-19) — 설정의 OpenAI 호환 Chat Completions 끝점 하나에 relay
// /llm/chat 으로 묻는다. 주소·모델은 settings.llm(settings.json), API 키는 relay 가 이 머신의 OS 자격 증명 저장소(없으면 relay 메모리)에
// 둔다 — 창은 키를 받지 않고 저장 여부만 본다. 요청도 relay 가 보내므로 원격 세션이어도 키가 원격 머신에 가지 않는다.
// 플러그인 api.llm.experiment.chat 이 이 모듈의 chat 이다 — 정식 API 가 아니라 언제든 바뀔 수 있다. 스트리밍 없음.
import { reactive } from '@vue/reactivity';
import type { LlmChatOptions, LlmChatResult, LlmMessage } from '../../../plugin-api';
import { backendApiUrl } from './host';
import { schemaFromText, strictSchema } from './llmSchema';

/** 키 저장 상태 — keychain 은 OS 저장소 사용 가능 여부, stored 는 키가 있는 자리 (memory 면 relay 가 다시 뜨면 지워진다) */
export const llmKey = reactive<{ keychain: boolean; stored: 'keychain' | 'memory' | null; loaded: boolean }>({ keychain: false, stored: null, loaded: false });

async function call(path: string, query: Record<string, string>, init?: RequestInit): Promise<string> {
  const url = backendApiUrl(path, query);
  if (url === null) throw new Error('LLM is not available in this window');
  const res = await fetch(url, init);
  const text = await res.text();
  if (!res.ok) throw new Error(text || `${res.status}`);
  return text;
}

export async function refreshLlmKey(): Promise<void> {
  const v = JSON.parse(await call('/llm/key', {})) as { keychain: boolean; stored: 'keychain' | 'memory' | null };
  Object.assign(llmKey, { keychain: v.keychain, stored: v.stored, loaded: true });
}

/** 빈 문자열이면 지운다 */
export async function setLlmKey(key: string): Promise<void> {
  if (key.trim() === '') await call('/llm/key', { action: 'delete' }, { method: 'POST' });
  else await call('/llm/key', { action: 'set' }, { method: 'POST', body: key });
  await refreshLlmKey();
}

function isMessage(m: unknown): m is LlmMessage {
  const r = (m as { role?: unknown } | null)?.role;
  return (r === 'system' || r === 'user' || r === 'assistant') && typeof (m as { content?: unknown }).content === 'string';
}

/** 스키마 답이 토큰 상한에 걸려 JSON 이 끝나지 않았다 — 동사 llm 이 --max-tokens 를 붙여 다시 쓴다 */
export class LlmTruncatedJson extends Error {
  constructor() {
    super('the answer hit the token limit before the JSON was complete');
  }
}

/** input 을 user 메시지로 붙여 묻는다. past 가 있으면 그 대화에 이어서. schema 가 있으면 답은 그 꼴의 JSON 글 (ticket llm-output-options) */
export async function chat(input: string, opts: LlmChatOptions = {}): Promise<LlmChatResult> {
  if (typeof input !== 'string') throw new Error('chat(input): input must be a string');
  const past = opts.past?.messages;
  if (past !== undefined && !(Array.isArray(past) && past.every(isMessage))) throw new Error('chat: past.messages must be {role, content} messages');
  // null 은 없는 것 (past 와 같다)
  const maxTokens = opts.maxTokens ?? undefined;
  if (maxTokens !== undefined && !(Number.isInteger(maxTokens) && maxTokens > 0)) throw new Error('chat: maxTokens must be a positive integer');
  let schema: Record<string, unknown> | undefined;
  if (opts.schema != null) {
    try {
      schema = typeof opts.schema === 'string' ? schemaFromText(opts.schema) : strictSchema(opts.schema);
    } catch (e) {
      throw new Error(`chat: schema: ${(e as Error).message}`);
    }
  }
  const head = past !== undefined ? past.map(({ role, content }) => ({ role, content })) : opts.system ? [{ role: 'system' as const, content: opts.system }] : [];
  const messages: LlmMessage[] = [...head, { role: 'user', content: input }];
  // text/plain 본문 — 앱(tauri.localhost 출처)에서도 preflight 없이 간다 (gitauth 와 같다)
  const body = JSON.stringify({ messages, schema, maxTokens });
  const res = JSON.parse(await call('/llm/chat', {}, { method: 'POST', body })) as { choices?: { message?: { content?: unknown }; finish_reason?: unknown }[] };
  const content = res.choices?.[0]?.message?.content;
  if (typeof content !== 'string') throw new Error('LLM response has no choices[0].message.content');
  // length 만 잘림으로 본다 — 다른 값을 내는 끝점에서는 잘림을 놓친다
  const truncated = res.choices?.[0]?.finish_reason === 'length';
  if (schema !== undefined) {
    if (truncated) throw new LlmTruncatedJson();
    try {
      JSON.parse(content);
    } catch {
      // finish_reason 이 length 가 아닌 끝점에서는 잘림이 여기로 온다
      throw new Error(`the answer is not JSON${maxTokens !== undefined ? ' (it may have hit the token limit)' : ''}: ${content.slice(0, 200)}`);
    }
  }
  return { text: content, messages: [...messages, { role: 'assistant', content }], truncated };
}
