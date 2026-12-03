// 백그라운드 서비스의 프론트 쪽 (와이어 v33, ticket background-service — 사용자 결정 2026-09-25). 데몬이 tmux 세션 안에서 띄우는
// 상주 프로세스를 켜고(attach-or-start)·끄고·나열하고·붙는다. 플러그인 앱(pluginApps)은 이 모듈 위에서 "workspace·stdio·persistent,
// kind app" 서비스로 돈다. 대상은 활성 세션의 데몬(원격이면 원격 — 소켓 연결도 원격 데몬이 중계한다). 마지막 인자로 세션을 주면
// 그 세션의 데몬 — 플러그인 뷰 ctx 의 services 가 뷰의 세션을 넘긴다 (ticket plugin-api-card-session, 배경 세션의 카드).
// 이벤트: 백엔드의 onServiceEvent 는 단일 슬롯이라 이 모듈이 백엔드마다 한 번 받아(watchServiceEvents) 나눠 준다 — 상태는
// onServiceState 구독자에게, stdio 메시지는 `<plugin>/<service>` 키 구독자에게, 소켓 data·closed 는 그 연결(connectService)에게.
// 이 모듈은 최상위 부작용이 없다 — host.ts 가 부팅 끝에 initServices 를 부른다 (pluginApps 와 같은 순환 TDZ 규칙)
import { reactive, shallowReactive, watch } from '@vue/reactivity';
import type { BackendErrorCode, ServiceChannel, ServiceEvent, ServiceInfo, ServiceRef, ServiceSpec, TerminalInfo, ThinBackend } from '../backend/types';
import { activeCtx, ctx } from './ctx';
import type { SessionCtx } from './session';
import { attachTerminal } from './terminal';
import { onCardRemoved } from './decks';
import { backendApiUrl } from './host';
import { registerVerb } from './verbs';
import { CODE_KEYS, priorityChords } from './commands';

type ServiceBackend = ThinBackend &
  Required<Pick<ThinBackend, 'serviceStart' | 'serviceStop' | 'serviceRelease' | 'serviceList' | 'serviceSend' | 'serviceConnect' | 'serviceWrite' | 'serviceDisconnect'>>;

function serviceBackend(backend: ThinBackend = ctx().backend): ServiceBackend {
  const be = backend;
  if (!be.serviceStart || !be.serviceStop || !be.serviceRelease || !be.serviceList || !be.serviceSend || !be.serviceConnect || !be.serviceWrite || !be.serviceDisconnect) {
    throw new Error("this session's backend does not support background services");
  }
  return be as ServiceBackend;
}

export const keyOf = (plugin: string, service: string): string => `${plugin}/${service}`;

/** attach-or-start — 같은 좌표가 이미 돌면 그것(started false), 없으면 띄운다 */
export function startService(spec: ServiceSpec, s: SessionCtx = ctx()): Promise<ServiceInfo & { started: boolean }> {
  return serviceBackend(s.backend).serviceStart(spec);
}

export function stopService(ref: ServiceRef, s: SessionCtx = ctx()): Promise<void> {
  return serviceBackend(s.backend).serviceStop(ref);
}

/** 카드 제거 때 — 그 카드의 owned 서비스를 전부 끝낸다 (deck-card-model 의 card 제거 이벤트가 부른다) */
export function releaseCardServices(owner: string, backend?: ThinBackend): Promise<number> {
  return serviceBackend(backend).serviceRelease(owner);
}

/** 살아 있는 서비스 — 이 세션에 보이는 것 (all 이면 그 데몬 서버 전부) */
export function listServices(all = false, s: SessionCtx = ctx()): Promise<ServiceInfo[]> {
  return serviceBackend(s.backend).serviceList(all);
}

export function sendService(ref: ServiceRef, message: unknown, s: SessionCtx = ctx()): Promise<void> {
  return serviceBackend(s.backend).serviceSend(ref, message);
}

// ---- Sessions 뷰 others 절의 원장 — 활성 세션에 보이는 서비스(앱 포함). 갱신은 refreshServices: 뷰가 열릴 때·뷰가 열려 있는 동안
//      3초 폴링·serviceState 이벤트·활성 세션 전환. 서비스를 지원하지 않는 백엔드(mock)면 빈 목록
export const servicesState = reactive({ list: [] as ServiceInfo[] });

export async function refreshServices(): Promise<void> {
  const be = activeCtx.value?.backend;
  // Minimal 세션(와이어 v54)에는 백그라운드 서비스가 없다 — 3초 폴링이 오류 왕복만 쌓지 않게 묻지 않는다
  if (!be?.serviceList || activeCtx.value?.watch.connection.mode === 'minimal') {
    servicesState.list = [];
    return;
  }
  try {
    servicesState.list = await be.serviceList();
  } catch {
    servicesState.list = [];
  }
}

/** 서비스 세션을 터미널 목록 항목 모양으로 — attachTerminal 이 tmux 세션 id·이름·덱만 본다 (혼자인 덱) */
export function serviceAsTerminal(info: ServiceInfo): TerminalInfo {
  return {
    id: info.id, name: info.name, root: info.root, attached: 0, activity: info.created, created: info.created, command: '', cwd: '',
    deck: info.id, deckName: null, group: null,
  };
}

/** 서비스의 tmux pane 을 터미널 탭으로 — 로그 보기. 폴백 "pid:N"(Windows·plain) 은 pane 이 없다 */
export function openServiceLog(info: ServiceInfo): void {
  if (info.id.startsWith('pid:')) throw new Error('this service has no tmux pane to show (fallback mode)');
  attachTerminal(serviceAsTerminal(info));
}

// ---- 이벤트 배분
type StateEvent = Extract<ServiceEvent, { kind: 'state' }>;
type MessageEvent = Extract<ServiceEvent, { kind: 'message' }>;
const stateListeners = new Set<(ev: StateEvent, backend: ThinBackend) => void>();
const messageListeners = new Set<(ev: MessageEvent, backend: ThinBackend) => void>();
/** 소켓·stdio 연결 — 백엔드별 conn → 핸들러 */
/** 이 페이지가 연 카드 서비스 연결 — 카드(owner)가 보여 주는 서비스의 tmux 세션 id (와이어 v48). 메인 창 단위 (model/mainWindow) */
const cardConns = shallowReactive(new Set<{ backend: ThinBackend; owner: string; tmux: string }>());

/** 그 카드가 연 서비스의 tmux 세션 id — 연결이 없거나 tmux 가 아닌 서비스면 null */
export function serviceTmuxOf(backend: ThinBackend, owner: string): string | null {
  for (const c of cardConns) if (c.backend === backend && c.owner === owner) return c.tmux;
  return null;
}

const connHandlers = new WeakMap<ThinBackend, Map<number, { data(d: Uint8Array): void; closed(error: string | null, code?: BackendErrorCode): void }>>();

/** 서비스 상태 변화 구독 (started·connected·disconnected·stopped) — 해제 함수 반환 */
export function onServiceState(cb: (ev: StateEvent, backend: ThinBackend) => void): () => void {
  stateListeners.add(cb);
  return () => stateListeners.delete(cb);
}

/** stdio 서비스 메시지 구독 (모든 서비스) — 해제 함수 반환 */
export function onServiceMessage(cb: (ev: MessageEvent, backend: ThinBackend) => void): () => void {
  messageListeners.add(cb);
  return () => messageListeners.delete(cb);
}

const hooked = new WeakSet<ThinBackend>();

/** 세션 백엔드의 서비스 이벤트를 받는다 — 백엔드마다 한 번 (onServiceEvent 는 단일 슬롯) */
export function watchServiceEvents(backend: ThinBackend): void {
  if (hooked.has(backend)) return;
  hooked.add(backend);
  backend.onServiceEvent?.((ev) => {
    if (ev.kind === 'data' || ev.kind === 'closed') {
      const h = connHandlers.get(backend)?.get(ev.conn);
      if (ev.kind === 'data') h?.data(ev.data);
      else {
        connHandlers.get(backend)?.delete(ev.conn);
        h?.closed(ev.error, ev.code);
      }
      return;
    }
    const listeners = ev.kind === 'state' ? stateListeners : messageListeners;
    for (const cb of listeners) {
      try {
        (cb as (e: ServiceEvent, b: ThinBackend) => void)(ev, backend);
      } catch (e) {
        console.error(`service ${ev.plugin}/${ev.service} ${ev.kind} listener:`, e);
      }
    }
    if (ev.kind === 'state') void refreshServices();
  });
}

/** 서비스 연결 한 벌 — 소켓 통로면 write·onData, stdio 통로면 send·onMessage. close 는 detach (서비스는 산다).
 *  onClose 는 서비스 종료·소켓 닫힘·백엔드 연결 끊김 때 한 번 (code 는 백엔드 연결 끊김이면 BACKEND_DISCONNECTED). 이미 닫힌 연결에 걸면
 *  곧바로 한 번 불린다 */
export interface ServiceConnection {
  readonly channel: ServiceChannel;
  write(data: Uint8Array | string): Promise<void>;
  send(message: unknown): Promise<void>;
  onData(cb: (data: Uint8Array) => void): () => void;
  onMessage(cb: (message: unknown) => void): () => void;
  onClose(cb: (error: string | null, code?: BackendErrorCode) => void): () => void;
  close(): Promise<void>;
  webUrl(): Promise<string>;
}

/** relay /svc 입구 (ticket plugin-service-web) — 이 세션·서비스 좌표의 토큰을 받아 iframe 주소로. 앱은 relay 오리진을 붙이고
 *  ?tkn= 은 떼어 낸다 (backendApiUrl 이 붙이는 비밀이 iframe 주소에 남지 않게). keys 는 relay 가 그 문서에 넣는 키 전달 스크립트의
 *  우선 키 (ticket plugin-focus-shortcuts-lost) */
async function openWeb(session: string, ref: ServiceRef, reuse?: string): Promise<{ url: string; token: string }> {
  const keys = JSON.stringify({ chords: priorityChords(), codeKeys: CODE_KEYS });
  const q: Record<string, string> = { session, plugin: ref.plugin, service: ref.service, unit: ref.unit ?? 'workspace', keys };
  if (ref.owner !== undefined) q.owner = ref.owner;
  if (reuse !== undefined) q.reuse = reuse;
  const api = backendApiUrl('/svc/open', q);
  if (api === null) throw new Error('relay is not reachable');
  const res = await fetch(api, { method: 'POST' });
  if (!res.ok) throw new Error(await res.text());
  const { path } = (await res.json()) as { path: string };
  const u = new URL(backendApiUrl(path) ?? path, location.href);
  u.search = '';
  return { url: u.href, token: path.split('/')[2] ?? '' };
}

function closeWeb(token: string): void {
  const api = backendApiUrl('/svc/close', { token });
  if (api !== null) void fetch(api, { method: 'POST' }).catch(() => {});
}

/** 짧은 끊김 뒤 같은 iframe 주소 (ticket app-ws-reconnect-blip, 사용자 결정 2026-10-18 — 30초, 서비스 웹 카드 전부). 스스로 닫지 않은
 *  연결(백엔드 끊김·서비스 쪽 닫힘)의 웹 토큰은 바로 폐기하지 않고 좌표별로 LINGER_MS 동안 남긴다. 같은 좌표의 다음 연결이 webUrl 에서
 *  relay 에 reuse 로 넘기고, relay 는 살아 있는 같은 세션·좌표의 토큰이면 그대로 돌려준다 — 주소가 같으면 카드가 iframe 을 다시 만들지
 *  않는다. 서비스가 stopped 됐거나 relay 가 다시 떴으면 새 토큰이 온다. relay 도 같은 시간 동안 세션 토큰을 거두지 않는다 (svc.rs LINGER) */
const LINGER_MS = 30_000;
const lingering = new Map<string, string[]>();
const lingerKey = (session: string, ref: ServiceRef): string => [session, ref.plugin, ref.service, ref.unit ?? 'workspace', ref.owner ?? ''].join('\n');

function linger(key: string, token: string): void {
  let list = lingering.get(key);
  if (!list) lingering.set(key, (list = []));
  list.push(token);
  setTimeout(() => {
    const l = lingering.get(key);
    const i = l?.indexOf(token) ?? -1;
    if (i < 0) return; // 다음 연결이 가져갔다
    l!.splice(i, 1);
    if (l!.length === 0) lingering.delete(key);
    closeWeb(token);
  }, LINGER_MS);
}

function takeLingering(key: string): string | undefined {
  const list = lingering.get(key);
  const t = list?.shift();
  if (list?.length === 0) lingering.delete(key);
  return t;
}

/** 준비될 때까지 기다려 붙는다 (stdio 는 헬퍼 링크, 소켓은 접속 성공 — timeoutMs 기본 10초). s 의 백엔드 (기본 활성 세션) */
export async function connectService(ref: ServiceRef, timeoutMs?: number, s: SessionCtx = ctx()): Promise<ServiceConnection> {
  const { backend, session } = s;
  const be = serviceBackend(backend);
  watchServiceEvents(backend);
  // 좌표만 보낸다 — openService 가 넘기는 기동 spec 의 web(웹 소켓을 마련해 달라)은 serviceConnect 에선 "기본 통로 대신 웹 소켓에
  // 붙어라"(relay /svc 용)라서, 카드 연결이 서비스 웹 서버의 빈 HTTP 연결이 되어 서버의 요청 타임아웃(Node 60~90초)마다 끊겼다
  // (ticket slcode-card-periodic-reload)
  const at: ServiceRef = { plugin: ref.plugin, service: ref.service, unit: ref.unit, owner: ref.owner };
  const { conn, channel, tmux } = await be.serviceConnect(at, timeoutMs);
  const card = tmux && ref.owner ? { backend, owner: ref.owner, tmux } : null;
  if (card) cardConns.add(card);
  const data = new Set<(d: Uint8Array) => void>();
  const closers = new Set<(e: string | null, code?: BackendErrorCode) => void>();
  // 닫혔으면 그 사유 — 닫힌 뒤에 건 onClose 에 넘긴다
  let end: { error: string | null; code?: BackendErrorCode } | null = null;
  let map = connHandlers.get(backend);
  if (!map) connHandlers.set(backend, (map = new Map()));
  // 웹 입구 토큰 — 이 연결 하나에 하나. close() 면 바로 폐기, 그 밖의 끝은 다음 연결에 넘기려고 남긴다 (linger — relay 도 서비스
  // stopped·세션 /ws 종료 뒤 유예에 거둔다)
  let web: Promise<{ url: string; token: string }> | null = null;
  const lk = lingerKey(session, ref);
  const finish = (error: string | null, own: boolean, code?: BackendErrorCode) => {
    if (end) return;
    end = { error, code };
    if (card) cardConns.delete(card);
    if (web) void web.then((w) => (own ? closeWeb(w.token) : linger(lk, w.token)), () => {});
    for (const cb of closers) cb(error, code);
  };
  map.set(conn, { data: (d) => data.forEach((cb) => cb(d)), closed: (e, code) => finish(e, false, code) });
  const key = keyOf(ref.plugin, ref.service);
  return {
    channel,
    write: (d) => be.serviceWrite(conn, typeof d === 'string' ? new TextEncoder().encode(d) : d),
    send: (message) => be.serviceSend(ref, message),
    onData(cb) {
      data.add(cb);
      return () => data.delete(cb);
    },
    onMessage(cb) {
      return onServiceMessage((ev, b) => {
        if (b === backend && keyOf(ev.plugin, ev.service) === key && ev.unit === (ref.unit ?? 'workspace') && (ref.unit !== 'card' || ev.owner === ref.owner)) cb(ev.message);
      });
    },
    onClose(cb) {
      closers.add(cb);
      // 이미 닫혔으면 바로 알린다 — iframe 뷰는 open 의 결과를 받은 뒤에야 onClose 를 걸어, 그 사이 백엔드가 끊기면 닫힘을 영영 몰랐다
      // (ticket plugin-backend-disconnected-code: slcode card 가 "연결 끊김" 에서 멈췄다)
      const at = end;
      if (at) queueMicrotask(() => closers.has(cb) && cb(at.error, at.code));
      return () => closers.delete(cb);
    },
    async close() {
      if (end) return;
      connHandlers.get(backend)?.delete(conn);
      finish(null, true);
      await be.serviceDisconnect(conn);
    },
    async webUrl() {
      if (end) throw new Error('service connection is closed');
      web ??= openWeb(session, ref, takeLingering(lk));
      try {
        return (await web).url;
      } catch (e) {
        web = null;
        throw e;
      }
    },
  };
}

/** attach-or-start 뒤 연결 — 카드 하나의 입구 (없으면 띄우고, 있으면 붙는다). 기존 것에 붙으려던 사이 그것이 끝났으면(종료
 *  직후의 틈) 한 번 더 띄워 붙는다. 세션은 부른 때 한 번 정한다 — 도중에 활성 세션이 바뀌어도 start·connect 가 같은 데몬으로 */
export async function openService(spec: ServiceSpec, timeoutMs?: number, s: SessionCtx = ctx()): Promise<ServiceConnection> {
  const r = await startService(spec, s);
  try {
    return await connectService(spec, timeoutMs, s);
  } catch (e) {
    if (r.started) throw e;
    await startService(spec, s);
    return connectService(spec, timeoutMs, s);
  }
}

/** 부팅 끝(host.ts)에 한 번 — 활성 세션 백엔드 훅과 심 동사 */
export function initServices(): void {
  watch(
    () => activeCtx.value?.backend,
    (be) => {
      if (be) watchServiceEvents(be);
      void refreshServices();
    },
    { immediate: true },
  );
  registerServiceVerbs();
  // 비보존 card 의 제거 — 프런트가 판정하므로 여기서 owned 서비스를 끝낸다. 보존 card 는 데몬이 cardRemoved 때 이미 release 했다
  // (ticket deck-card-model). 미지원 백엔드(mock)는 serviceBackend 가 동기로 던진다 — then 안에서 불러 조용히 넘긴다
  onCardRemoved((ev, be) => {
    if (!ev.preserved) Promise.resolve().then(() => releaseCardServices(ev.card, be)).catch(() => {});
  });
}

/** `<plugin>/<service>` → [plugin, service] */
function splitRef(id: string): [string, string] {
  const i = id.indexOf('/');
  if (i <= 0) throw new Error(`service id must be <plugin>/<service>: ${id}`);
  return [id.slice(0, i), id.slice(i + 1)];
}

const unitOf = (u: unknown): ServiceSpec['unit'] => (u === undefined ? undefined : (String(u) as ServiceSpec['unit']));

// ---- 심 동사 service.start|stop|list
function registerServiceVerbs(): void {
  registerVerb({
    name: 'service.start',
    help: 'Start a background service, or attach to it when already running (in a tmux session on this session\'s daemon)',
    args: [
      { name: 'id', kind: 'positional', required: true, help: '<plugin>/<service>' },
      { name: 'command', kind: 'option', required: true, value: 'cmd', help: 'shell command (login shell)' },
      { name: 'cwd', kind: 'option', value: 'dir', help: 'working folder on the daemon machine (default: workspace root)' },
      { name: 'unit', kind: 'option', value: 'machine|workspace|card' },
      { name: 'owner', kind: 'option', value: 'card', help: 'card id — card unit only' },
      { name: 'lifetime', kind: 'option', value: 'persistent|transient|owned' },
      { name: 'channel', kind: 'option', value: 'stdio|uds|tcp' },
      { name: 'address', kind: 'option', value: 'path|port', help: 'socket path (uds) or port / host:port (tcp)' },
    ],
    async run(a) {
      const [plugin, service] = splitRef(a.id as string);
      const r = await startService({
        plugin, service, command: a.command as string, cwd: a.cwd as string | undefined,
        unit: unitOf(a.unit), owner: a.owner as string | undefined, lifetime: a.lifetime as ServiceSpec['lifetime'],
        channel: a.channel as ServiceSpec['channel'], address: a.address as string | undefined,
      });
      return `${r.started ? 'started' : 'already running'} ${keyOf(r.plugin, r.service)} (${r.name})`;
    },
  });
  registerVerb({
    name: 'service.stop',
    help: 'Stop a running background service',
    args: [
      { name: 'id', kind: 'positional', required: true, help: '<plugin>/<service>' },
      { name: 'unit', kind: 'option', value: 'machine|workspace|card' },
      { name: 'owner', kind: 'option', value: 'card' },
    ],
    async run(a) {
      const [plugin, service] = splitRef(a.id as string);
      await stopService({ plugin, service, unit: unitOf(a.unit), owner: a.owner as string | undefined });
      return `stopped ${plugin}/${service}`;
    },
  });
  registerVerb({
    name: 'service.list',
    help: 'List running background services (apps included)',
    args: [{ name: 'all', kind: 'flag', help: 'every workspace on this daemon' }],
    async run(a) {
      const list = await listServices(a.all === true);
      if (list.length === 0) return '(no services)';
      return list
        .map((s) => `${keyOf(s.plugin, s.service)}\t${s.kind} ${s.unit}${s.owner ? `:${s.owner}` : ''} ${s.lifetime} ${s.channel}${s.address ? ` ${s.address}` : ''}\t${s.id} (${s.name})${s.connected ? '' : ', not connected'}`)
        .join('\n');
    },
  });
}
