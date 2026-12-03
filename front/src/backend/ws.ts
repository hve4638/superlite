/**
 * WsBackend — 백엔드(backend/)의 /ws 에 붙는 ThinBackend 구현. 백엔드가 데몬으로 중계한다.
 *
 * 프로토콜: {id,method,params} 요청/응답 (JSON, 대형 readFile 응답은 바이너리 payload 프레임) +
 * 이벤트 프레임 {event,…} — connectStage·fsChanges·watchLimited(v50)·request·termData·termTmux·termAgent(v24)·mainWindow(v42)·mainPlugins·mainSetting(v43)·termInputAck·termExit.
 * 프론트·relay·데몬은 한 빌드로 배포되고 데몬 IPC 주소가 데몬 빌드 해시로 갈려 빌드 불일치 자체가
 * 막힌다 (backend/common socket_path) — 메서드 목록의 TS 사영은 ./types.ts 의 ThinBackend, rust
 * 쪽은 backend/daemon/src.
 *
 * 재연결: 끊기면 1초 뒤 재시도, 무한. 원격 접속 실패(close 4502)만 대기를 2배씩 늘려
 * 15초까지 (attach 성공이 1초로 되돌린다) — 불안정한 링크에서 ssh 를 1초마다 난타하지
 * 않으면서도 링크가 돌아오면 스스로 붙는다. 서버가 인증을 거부하거나(close 4503) 헬퍼를 원격에 둘 수 없으면(close 4504) 멈추고 Retry 를 기다린다. WS URL 의 session id 로 데몬이 같은 세션
 * (터미널·끊김 중 출력 버퍼)을 이어 붙인다. 끊김 중 요청은 큐에 남아 재연결 후 전송되고,
 * 끊기는 순간 진행 중이던 요청만 실패한다 (실행 여부 불명 — 네트워크 실패의 본질).
 */
import type {
  BackendErrorCode,
  AgentInfo, AgentStatus, IfaceDecl, MainHostState, MainWindowInfo,
  ConnectStage, SshAsk, DirEntry, FileContent, FileSearchResult, FileStat, FsChange, GitAuthMode, GitCommitFile, GitLogItem, GitStatus, MemoCheck, MemoFile, MemoScope, MemoStamp, ProcResult, QuickOpenResult, RemoteMode, ReplaceResult, ServiceChannel, ServiceEvent, ServiceInfo, ServiceRef, ServiceSpec, StoreCard, StoreEvent, StoreRemoveReason, StoreSnapshot, TerminalInfo, TerminalSelf, TermCwd, TerminalMode, TerminalSession, ThinBackend, WorkspaceInfo, WriteResult,
  SystemStats, TrafficSecond, TrafficStats,
} from './types';

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

/** deflate-raw 해제 — 데몬이 압축한 대형 텍스트 payload 용 (브라우저 내장, 워커 불필요) */
async function inflateRaw(b: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([b as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** bytes → base64 — 이미지 payload 의 종전 계약(content=base64 문자열) 복원.
 *  btoa 는 문자열 인자라 청크로 나눈다 (fromCharCode 의 인자 개수 한계 회피) */
function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

/** 재연결 대기 — 기본값과 상한. 원격 접속 실패(4502)마다 2배로 늘고 attach 성공이 기본값으로 되돌린다 */
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 15_000;
/** 백엔드 연결이 끊겨 실패한 호출과 닫힌 서비스 연결에 다는 식별자 (plugin-api ErrorCode) — 받는 쪽(플러그인)이 기동 실패 같은 다른 실패와
 *  가른다. 문구는 사람이 읽을 것이라 바뀔 수 있다. 다시 붙으면 다시 하면 되는 실패에만 단다 — 일반 끊김과 4502 */
const BACKEND_DISCONNECTED: BackendErrorCode = 'BACKEND_DISCONNECTED';
const disconnected = (message: string): Error => Object.assign(new Error(message), { code: BACKEND_DISCONNECTED });

/** base64 → bytes — 서비스 소켓 연결의 serviceData (와이어 v33) */
function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** 터미널 flow control — 수신 5k 자마다 ack, 데몬은 미ack 300k 에서 읽기를 멈춘다 (term.rs 수위) */
const CHAR_COUNT_ACK_SIZE = 5000;

/** 입력 배압 창 — 미소화(termInputAck 미수신) 전송량이 이 값을 넘으면 termWrite 를
 *  로컬 큐에 대기시킨다. 셸이 입력을 읽지 않는 채 대량 붙여넣기가 반복될 때 데몬 입력
 *  큐가 무한히 크는 것을 막는다 (일반 붙여넣기 규모는 걸리지 않는 크기) */
const INPUT_WINDOW_CHARS = 1_000_000;

const utf8 = new TextEncoder();

export class WsBackend implements ThinBackend {
  private ws!: WebSocket;
  private readonly url: string;
  private opened = false;
  /** 한 번이라도 연결됐는가 — 첫 연결은 부팅 로드가 담당하므로 onConnection 을 쏘지 않는다 */
  private everOpened = false;
  /** 연결 전·끊김 중에 만들어진 요청 — 연결되면 순서대로 전송 */
  private queue: string[] = [];
  private nextId = 1;
  private nextTerm = 1;
  private pending = new Map<number, Pending>();
  private termHandlers = new Map<number, (data: string, done?: () => void) => void>();
  private termExitHandlers = new Map<number, (code: number | null) => void>();
  private termTmuxHandlers = new Map<number, (info: { id: string; name: string } | null, error?: string) => void>();
  private terminalModeHandler: ((mode: TerminalMode, error: string | null) => void) | null = null;
  private remoteModeHandler: ((mode: RemoteMode) => void) | null = null;
  private termAgentHandler: ((tmuxId: string, status: AgentStatus) => void) | null = null;
  private mainWindowHandler: ((info: MainWindowInfo) => void) | null = null;
  /** 메인 창 (와이어 v42) — 데몬이 연결마다 잊는 이 창의 id·AFK. attach 응답마다 다시 보낸다 */
  private win: { window: string | null; afk: boolean } = { window: null, afk: false };
  /** 플러그인 main 런타임 (와이어 v43) — 공개 인터페이스는 데몬이 연결마다 잊어 attach 응답마다 다시 보낸다 */
  private ifaces: IfaceDecl[] | null = null;
  private mainPluginsHandler: ((s: MainHostState) => void) | null = null;
  private mainSettingHandler: ((id: string, key: string, value: unknown) => void) | null = null;
  private serviceEventHandler: ((ev: ServiceEvent) => void) | null = null;
  private storeEventHandler: ((ev: StoreEvent) => void) | null = null;
  /** 이 백엔드가 연 서비스 연결 (와이어 v33) — 백엔드 연결이 끊기면 전부 closed 로 알린다 */
  private serviceConns = new Set<number>();
  /** 터미널별 미ack 수신량 — CHAR_COUNT_ACK_SIZE 를 넘으면 termAck 로 비운다 */
  private termRecv = new Map<number, number>();
  /** 연결 세대 — 성공한 연결(onopen)마다 1 증가. 터미널의 생사 판별 기준 */
  private connEpoch = 0;
  /** 터미널별 생성 세대 — createTerminal 이 어느 연결에서 데몬에 전달되(었/는)지.
   *  끊김 중 생성분은 다음 연결의 큐 flush 로 전달되므로 현재 세대 + 1 로 기록한다 */
  private termEpoch = new Map<number, number>();
  /** 터미널별 미소화 전송량 — INPUT_WINDOW_CHARS 초과 시 전송을 멈춘다 */
  private termSent = new Map<number, number>();
  /** 창 초과로 대기 중인 입력 — termInputAck 로 창이 열리면 순서대로 전송 */
  private termInputQueue = new Map<number, string[]>();
  private inputBlockedHandler: ((term: number, blocked: boolean) => void) | null = null;
  private fsHandler: ((changes: FsChange[], overflow: boolean) => void) | null = null;
  private watchLimitedHandler: ((watched: number, reason: 'cap' | 'os') => void) | null = null;
  /** 구독 전에 온 watchLimited — attach 직후 등록이 곧바로 한도에 닿으면 initWatch 보다 먼저 온다 */
  private watchLimitedPending: [number, 'cap' | 'os'] | null = null;
  private connHandler: ((connected: boolean, error?: string, placeFailed?: boolean) => void) | null = null;
  private stageHandler: ((stage: ConnectStage | null, bytes?: number) => void) | null = null;
  private askHandler: ((ask: SshAsk | null) => void) | null = null;
  private linkHandler: ((unstable: boolean) => void) | null = null;
  private traffic = { sent: 0, received: 0 };
  private trafficSeconds: TrafficSecond[] = [];
  private trafficHandler: ((kind: 'sent' | 'received', bytes: number) => void) | null = null;
  /** 이 연결에서 사용자가 ssh 질문을 취소했다 — 이어지는 close 4502 는 자동 재시도하지 않는다 (2초 뒤 같은 대화상자가 다시 뜬다).
   *  연결마다 onopen 이 푼다 — 다시 붙는 길은 reconnect()(Retry) 뿐이다 */
  private askCancelled = false;
  /** reconnect() 로 다시 여는 중 — 첫 연결이 실패했던 경우에도 onopen 이 연결 회복을 알리게 */
  private retrying = false;
  private sessionLostHandler: ((deadTerms: number[]) => void) | null = null;
  private requestHandler: ((method: string, params: unknown) => Promise<unknown>) | null = null;
  /** 이번 연결이 재연결인가 — attach 응답(id 0)의 resumed 해석에 쓴다 */
  private isReconnect = false;
  /** dispose 됨 — 의도적 종료(세션 탭 닫기). 되돌리지 않는다 */
  private disposed = false;
  /** 영구 실패(close 4401·4403)로 재연결을 포기함 — reconnect() 만이 되돌린다 */
  private gaveUp = false;
  /** 인증 거부(close 4401) 통보 — 구독자(host.ts)가 로그인 화면을 띄우고 reconnect() 한다 */
  private authHandler: (() => void) | null = null;
  /** 다음 재연결까지의 대기 (ms) — 원격 접속 실패마다 2배, attach 응답이 기본값으로 되돌린다 */
  private retryDelay = RECONNECT_BASE_MS;
  /** 이번 소켓을 연 시각 — 재시도 간격은 시작부터 시작까지로 잰다. 망이 끊겨 수십 초 걸린 시도 뒤에 또 기다리면 복구가 그만큼 늦는다 */
  private connectAt = 0;
  /** 예약된 재연결 타이머 — reconnect()(사용자 Retry)가 대기를 건너뛰고 즉시 붙을 때 취소한다 */
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** 열려 있던 소켓의 close 진단 (ticket app-ws-reconnect-blip) — 앱이 app.log 에 남긴다 */
  private closeDiagHandler: ((code: number, reason: string, wasClean: boolean) => void) | null = null;

  /** session: 재접속 시 데몬이 같은 세션(터미널)을 이어 붙이는 키 — 앱은 native 레지스트리가,
   *  웹은 sessions.genSessionId 가 발급한다 (페이지 수명 단위 — 새로고침은 새 세션) */
  constructor(url: string, session: string) {
    this.url = `${url}${url.includes('?') ? '&' : '?'}session=${session}`;
    this.connect();
  }

  private connect(): void {
    if (this.disposed || this.gaveUp) return; // dispose·포기 후 도착한 재시도 타이머
    this.connectAt = Date.now();
    this.ws = new WebSocket(this.url);
    // 대형 payload 바이너리 프레임 (와이어 v6) — 기본 Blob 은 비동기 읽기가 한 겹 더 든다
    this.ws.binaryType = 'arraybuffer';
    this.ws.onopen = () => {
      this.opened = true;
      this.isReconnect = this.everOpened;
      this.connEpoch += 1;
      // 데몬이 attach 에서 배압 카운터를 리셋한다 — 수신 카운터도 0 에서 다시.
      // (끊김 중 큐에 남은 stale ack 는 데몬 쪽에서 0 으로 포화될 뿐 — 무해)
      this.termRecv.clear();
      // 입력 창도 0 에서 — 소화 통지(termInputAck)는 끊김 중 유실될 수 있다
      // (stale 통지가 늦게 오면 0 으로 포화 — 무해)
      this.termSent.clear();
      for (const m of this.queue) this.sendFrame(this.ws, m);
      this.queue.length = 0;
      // 창 초과로 대기하던 입력 재전송 — 리셋된 카운터로 다시 창 검사를 거친다
      // (재차 막히면 writeTerm 이 다시 대기시키고 blocked 를 알린다)
      for (const [term, q] of [...this.termInputQueue]) {
        this.termInputQueue.delete(term);
        for (const data of q) this.writeTerm(term, data);
      }
      // WHY: 재연결 알림은 큐 flush 뒤 — 구독자의 재동기화 요청이 밀린 요청을 앞지르지 않게
      if (this.everOpened || this.retrying) this.connHandler?.(true);
      this.retrying = false;
      this.everOpened = true;
      this.askCancelled = false;
    };
    this.ws.onmessage = (ev) => {
      this.countTraffic('received', ev.data instanceof ArrayBuffer ? ev.data.byteLength : utf8.encode(String(ev.data)).length);
      if (ev.data instanceof ArrayBuffer) {
        void this.handleBinary(ev.data);
        return;
      }
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return; // 깨진 프레임 하나가 onmessage 를 터뜨리지 않게
      }
      if (msg.event === 'connectStage') {
        this.stageHandler?.(msg.stage, typeof msg.bytes === 'number' ? msg.bytes : undefined);
        return;
      }
      if (msg.event === 'sshAsk') {
        const ws = this.ws;
        const id = msg.id;
        this.askHandler?.({
          host: String(msg.host), prompt: String(msg.prompt), secret: msg.secret !== false, retry: msg.retry === true,
          reply: (answer) => {
            if (answer === null) this.askCancelled = true;
            // 접속 중(attach 전)에만 의미가 있다 — 소켓이 바뀌었으면 버린다. relay 가 이 줄을 가로채 데몬에 보내지 않는다
            if (ws === this.ws && ws.readyState === WebSocket.OPEN) {
              this.sendFrame(ws, JSON.stringify({ method: 'sshAskReply', params: answer === null ? { id } : { id, answer } }));
            }
          },
        });
        return;
      }
      if (msg.event === 'sshAskDone') {
        // 같은 질문이 기다리는 모든 창·세션에 간다 (ticket remote-ssh-robust) — 어딘가에서 답했으니 이쪽 대화상자를 거둔다. 취소였다면 이쪽도 자동 재시도하지 않는다
        if (msg.cancelled === true) this.askCancelled = true;
        this.askHandler?.(null);
        return;
      }
      if (msg.event === 'linkState') {
        // 원격 통로가 잠시 답이 없다 (ticket remote-ssh-robust) — 끊김 판정 전의 상태. 소켓은 그대로 열려 있다
        this.linkHandler?.(msg.unstable === true);
        return;
      }
      if (msg.event === 'termData') {
        // ack 는 렌더러가 이 청크를 실제로 처리한 뒤(done) — 도착 즉시 ack 하면 xterm
        // 처리 속도와 무관하게 데몬이 계속 보내, 못 그린 데이터가 xterm 내부 버퍼에
        // 무한정 쌓인다 (데몬 flow control 이 네트워크 구간만 제한하게 된다)
        let acked = false;
        const done = () => {
          if (acked) return;
          acked = true;
          // 정리(dispose·termExit)된 터미널의 늦은 done — 카운터 항목을 되살리지 않는다
          if (!this.termEpoch.has(msg.term)) return;
          const n = (this.termRecv.get(msg.term) ?? 0) + msg.data.length;
          if (n >= CHAR_COUNT_ACK_SIZE) {
            this.send({ method: 'termAck', params: { term: msg.term, chars: n } });
            this.termRecv.set(msg.term, 0);
          } else {
            this.termRecv.set(msg.term, n);
          }
        };
        const handler = this.termHandlers.get(msg.term);
        // 구독자 없음(정리 직후 도착한 잔류 청크) — 받은 것으로 친다
        if (!handler) {
          done();
          return;
        }
        try {
          handler(msg.data, done);
        } catch (e) {
          // 핸들러가 던져도 이 청크 몫이 미ack 로 새서 고수위에 영구히 걸리지 않게
          done();
          throw e;
        }
        return;
      }
      if (msg.event === 'termInputAck') {
        // 정리된 터미널의 늦은 통지 — 카운터 항목을 되살리지 않는다
        if (!this.termEpoch.has(msg.term)) return;
        // 데몬 쓰기 스레드가 셸에 실제로 쓴 몫 — 창이 열린 만큼 대기 입력을 이어 보낸다
        let sent = Math.max(0, (this.termSent.get(msg.term) ?? 0) - msg.chars);
        const q = this.termInputQueue.get(msg.term);
        if (q) {
          while (q.length > 0 && sent < INPUT_WINDOW_CHARS) {
            const data = q.shift()!;
            sent += data.length;
            this.send({ method: 'termWrite', params: { term: msg.term, data } });
          }
          if (q.length === 0) {
            this.termInputQueue.delete(msg.term);
            this.inputBlockedHandler?.(msg.term, false);
          }
        }
        this.termSent.set(msg.term, sent);
        return;
      }
      if (msg.event === 'fsChanges') {
        this.fsHandler?.(msg.changes ?? [], msg.overflow === true);
        return;
      }
      if (msg.event === 'watchLimited') {
        // 와이어 v50: 감시 한도에 닿아 일부 폴더만 감시 중 — 연결마다 한 번
        const args: [number, 'cap' | 'os'] = [Number(msg.watched) || 0, msg.reason === 'os' ? 'os' : 'cap'];
        if (this.watchLimitedHandler) this.watchLimitedHandler(...args);
        else this.watchLimitedPending = args;
        return;
      }
      if (msg.event === 'request') {
        void this.handleRequest(msg.rid, String(msg.method ?? ''), msg.params);
        return;
      }
      if (msg.event === 'termTmux') {
        // 와이어 v17: 붙은 tmux 세션 (id·name) 또는 plain 대체 사유(error). 첫 출력보다 먼저 온다
        const cb = this.termTmuxHandlers.get(msg.term);
        if (typeof msg.id === 'string') cb?.({ id: msg.id, name: String(msg.name ?? msg.id) });
        else cb?.(null, String(msg.error ?? 'tmux 실패'));
        return;
      }
      if (msg.event === 'termAgent') {
        // 와이어 v24: 에이전트 상태 방송 — tmux 세션 id 단위, 이 세션이 열지 않은 것도 온다
        if (typeof msg.tmuxId === 'string' && typeof msg.state === 'string') {
          this.termAgentHandler?.(msg.tmuxId, { agent: String(msg.agent ?? 'unknown'), state: msg.state, detail: msg.detail ?? {}, at: Number(msg.at) || Date.now() });
        }
        return;
      }
      if (msg.event === 'mainWindow') {
        // 와이어 v42: 이 세션이 연 터미널 카드의 메인 창 표시 — 바뀔 때만 온다 (winBind 마다 전부 다시)
        if (typeof msg.tmux === 'string') {
          this.mainWindowHandler?.({ tmux: msg.tmux, windows: Number(msg.windows) || 0, main: msg.main === true, pinned: msg.pinned === true });
        }
        return;
      }
      if (msg.event === 'mainPlugins') {
        // 와이어 v43: 이 데몬 머신의 플러그인 main 런타임 상태 — 바뀔 때만 온다
        const { event: _e, ...st } = msg;
        this.mainPluginsHandler?.(st as MainHostState);
        return;
      }
      if (msg.event === 'mainSetting') {
        if (typeof msg.id === 'string' && typeof msg.key === 'string') this.mainSettingHandler?.(msg.id, msg.key, msg.value);
        return;
      }
      if (msg.event === 'serviceState' || msg.event === 'serviceMessage') {
        // 와이어 v33: 서비스 상태·메시지 — 이 세션에 보이는 서비스만 온다 (machine 은 전부, 그 밖은 이 root)
        if (typeof msg.plugin === 'string' && typeof msg.service === 'string') {
          const at = { plugin: msg.plugin, service: msg.service, unit: msg.unit, owner: msg.owner ?? null, root: String(msg.root ?? '') };
          this.serviceEventHandler?.(
            msg.event === 'serviceState'
              ? { kind: 'state', ...at, serviceKind: msg.kind === 'app' ? 'app' : 'service', state: msg.state, code: typeof msg.code === 'number' ? msg.code : null }
              : { kind: 'message', ...at, message: msg.message },
          );
        }
        return;
      }
      if (msg.event === 'store') {
        // 와이어 v34: 상태 보관소 알림 — event 칸만 떼면 StoreEvent 다
        const { event: _e, ...ev } = msg;
        if (typeof ev.type === 'string') this.storeEventHandler?.(ev as StoreEvent);
        return;
      }
      if (msg.event === 'serviceData') {
        if (typeof msg.conn === 'number' && this.serviceConns.has(msg.conn)) this.serviceEventHandler?.({ kind: 'data', conn: msg.conn, data: base64ToBytes(String(msg.data ?? '')) });
        return;
      }
      if (msg.event === 'serviceClosed') {
        if (typeof msg.conn === 'number' && this.serviceConns.delete(msg.conn)) this.serviceEventHandler?.({ kind: 'closed', conn: msg.conn, error: msg.error ?? null });
        return;
      }
      if (msg.event === 'termExit') {
        // WHY: 콜백을 정리보다 먼저 — dispose(사용자 kill)가 지운 뒤 도착한 termExit 는
        //      맵에 없어 조용히 끝난다 (자연 종료에만 발화하는 계약)
        const onExit = this.termExitHandlers.get(msg.term);
        this.forgetTerm(msg.term);
        // code 부재 = 비정상 종료(spawn 실패 등) — null 로 구분해 전달
        onExit?.(typeof msg.code === 'number' ? msg.code : null);
        return;
      }
      if (msg.event) return;
      // id 0 = 백엔드가 대신 보낸 attach 의 응답. 재연결인데 resumed 가 아니면
      // 데몬이 세션을 회수한 것 — 끊김 이전 세대의 터미널만 죽었다.
      // 끊김 중 만든 터미널(현재 세대)은 큐 flush 로 새 세션에 살아 있으므로 제외
      if (msg.id === 0) {
        // mode (와이어 v54) — 접속 모드. Full 데몬은 늘 full, 옛 데몬은 필드가 없다 (full 취급).
        // WHY: 단계 완료(stageHandler null → attached)보다 먼저 — attached 를 지켜보는 플러그인 머신 동기화가 모드를 보기 전에 원격 폴더를 읽는다
        const m = msg.result?.mode;
        this.remoteModeHandler?.(m === 'lite' || m === 'minimal' ? m : 'full');
        this.stageHandler?.(null); // attach 응답 = 접속 단계 완료
        // 이 연결은 원격까지 닿았다 — 백오프를 되돌린다. onopen 이 아니라 여기서 — 4502 는
        // upgrade 뒤에 오는 close 라 onopen 만으로는 "접속이 된다" 를 뜻하지 않는다
        this.retryDelay = RECONNECT_BASE_MS;
        // terminal (와이어 v17) — 데몬의 터미널 방식. 구버전 데몬은 필드가 없다 (unsupported 취급 않음)
        const t = msg.result?.terminal;
        if (t && typeof t.mode === 'string') this.terminalModeHandler?.(t.mode, typeof t.error === 'string' ? t.error : null);
        // attach 마다 (재접속 포함) — 데몬은 끊긴 프런트의 open 을 비웠고 그사이 알림을 놓쳤다. 보관소 구독자가 snapshot·open 을 다시 보낸다
        this.storeEventHandler?.({ type: 'resync' });
        // 메인 창 (와이어 v42) — 데몬은 연결이 끊기면 이 창을 잊는다. 창 id·AFK 를 다시 알린다
        if (this.win.window !== null) {
          this.send({ method: 'winBind', params: { window: this.win.window } });
          if (this.win.afk) this.send({ method: 'winAfk', params: { afk: true } });
        }
        // 플러그인 main (와이어 v43) — 공개 인터페이스를 다시 알리고, 데몬이 바뀌었을 수 있으니 상태를 다시 묻는다
        if (this.ifaces !== null) this.send({ method: 'winIfaces', params: { list: this.ifaces } });
        if (this.mainPluginsHandler !== null) {
          const h = this.mainPluginsHandler;
          this.call<MainHostState>('mainList').then(h, () => {}); // 옛 데몬은 모르는 메서드 — 조용히
        }
        // terms (와이어 v22): 데몬 세션에 이미 살아 있는 터미널 id. 같은 session id 로 새 페이지가 붙으면(창
        // 새로고침·세션 탭 창 분리) 이 인스턴스의 카운터는 1 부터라 옛 PTY 번호와 겹친다 — 데몬은 같은 번호의
        // createTerminal 을 받지 않으므로 새 탭이 옛 PTY(다른 tmux 세션)에 묶여 입력이 엉뚱한 셸로 들어갔다
        // (ticket multi-client-terminal-crosstalk). 카운터를 그 위로 올린다. 구버전 데몬은 필드가 없다
        const live = msg.result?.terms;
        if (Array.isArray(live)) {
          for (const id of live) if (typeof id === 'number' && id >= this.nextTerm) this.nextTerm = id + 1;
        }
        if (this.isReconnect && msg.result?.resumed !== true) {
          const dead = [...this.termEpoch]
            .filter(([, epoch]) => epoch < this.connEpoch)
            .map(([term]) => term);
          for (const term of dead) this.termEpoch.delete(term);
          if (dead.length > 0) this.sessionLostHandler?.(dead);
        }
        return;
      }
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error !== undefined) p.reject(new Error(msg.error));
      else p.resolve(msg.result);
    };
    this.ws.onclose = (ev) => {
      if (this.disposed) return; // 의도적 종료 — 실패 통보·재연결 모두 없음 (dispose 가 정리했다)
      this.askHandler?.(null); // 떠 있던 ssh 질문은 이 연결의 것 — 답할 곳이 없다
      if (this.opened) this.closeDiagHandler?.(ev.code, ev.reason, ev.wasClean); // 재시도 실패(열리기 전 close)는 빼고
      // relay 의 close 4403 = 미등록 세션. 레지스트리에서 빠진 세션은 재연결해도 다시
      // 거부되므로 재시도를 영구히 멈춘다 (종전에는 1초 간격 무한 재연결에 빠졌다).
      // 연결 표시는 끊김으로 남긴다 — 앱이라면 곧 reconcile 이 이 백엔드째로 dispose 한다.
      // relay 의 close 4401 = 인증 거부(비밀번호 백엔드에 쿠키 없이 붙었다 — 쿠키 만료·비밀번호
      // 변경). 같은 쿠키로 재연결해야 또 거부되므로 자동 재시도는 멈추지만, 4403 과 달리 되살릴
      // 방법이 있다 — 구독자가 로그인 화면을 띄우고 통과하면 reconnect() 가 포기를 푼다.
      // WHY: 4401·4403·4502 는 opened 를 여기서 내린다 — 셋 다 upgrade 뒤의 close 라 onopen 이
      //      이미 true 로 만든 상태다. 안 내리면 이후 요청이 큐 대신 닫힌 소켓으로 나가 영원히
      //      미해결이고 (CLOSED 소켓의 send 는 조용히 버려진다), reconnect() 의 CONNECTING 중
      //      send 가 던지며, 그 시도가 1006 으로 실패하면 아래 wasOpen 이 낡은 true 를 읽어
      //      미전송 큐까지 실패 처리한다 (ticket relay-conn-fixes)
      if (ev.code === 4401) {
        this.gaveUp = true;
        this.opened = false;
        for (const p of this.pending.values()) p.reject(new Error('인증이 필요하다'));
        this.pending.clear();
        this.queue.length = 0;
        this.connHandler?.(false, '인증이 필요하다');
        this.authHandler?.();
        return;
      }
      if (ev.code === 4403) {
        this.gaveUp = true;
        this.opened = false;
        for (const p of this.pending.values()) p.reject(new Error('세션이 등록되어 있지 않다'));
        this.pending.clear();
        this.queue.length = 0;
        this.connHandler?.(false);
        return;
      }
      // 4503 = 서버가 인증을 거부했다 (ticket remote-ssh-robust, 사용자 결정 2026-11-03). 다시 시도하면 서버에 실패만 쌓여 차단될 수 있다 — 자동 재시도를 멈추고
      // Retry(reconnect())를 기다린다. 큐는 4502 처럼 남긴다
      if (ev.code === 4503) {
        this.gaveUp = true;
        this.opened = false;
        const reason = ev.reason || '인증이 거부됐다';
        for (const p of this.pending.values()) p.reject(new Error(reason));
        this.pending.clear();
        this.connHandler?.(false, reason);
        return;
      }
      // 4504 = 헬퍼를 원격에 둘 수 없다 (와이어 v54 — OS·arch 바이너리 없음·업로드 실패·noexec). 다시 해도 같은 자리에서 실패하므로 4503 처럼
      // 자동 재시도를 멈춘다. 구독자(model/watch)가 Minimal 로 다시 열기를 권하고, 그 길과 Retry 가 reconnect() 로 다시 연다
      if (ev.code === 4504) {
        this.gaveUp = true;
        this.opened = false;
        const reason = ev.reason || '헬퍼를 원격에 둘 수 없다';
        for (const p of this.pending.values()) p.reject(new Error(reason));
        this.pending.clear();
        this.connHandler?.(false, reason, true);
        return;
      }
      // 4502 = relay 의 접속 실패. 원인이 영구적일 수도(공개키 거부·바이너리 부재) 일시적일 수도
      // (링크 단절) 있는데, 종전에는 한 번에 영구 포기라 불안정한 링크에서 첫 1초 재시도가
      // 끊김 구간에 걸리면 그대로 얼어붙었다 — 앱 재시작 말고는 복구가 없었다
      // (ticket term-unstable-link-no-recover). 사유는 그대로 UI 에 넘기되 백오프로 다시 붙는다.
      // 진행 중 요청은 실패 처리 — upgrade 는 됐으므로 send 가 소켓으로 나간 뒤 버려졌다.
      // 큐(미전송)는 남긴다 — 일반 끊김과 같은 계약이다
      if (ev.code === 4502) {
        this.opened = false;
        const reason = ev.reason || '접속 실패';
        for (const p of this.pending.values()) p.reject(disconnected(reason));
        this.pending.clear();
        this.connHandler?.(false, reason);
        if (this.askCancelled) {
          this.gaveUp = true;
          return;
        }
        this.retryDelay = Math.min(this.retryDelay * 2, RECONNECT_MAX_MS);
        this.scheduleRetry();
        return;
      }
      // WHY: 재시도 실패도 close 를 쏜다(브라우저 1006) — 열렸던 연결의 close 일 때만
      //      reject 해야 한다. 안 그러면 끊김 중 만들어져 큐(미전송)에 있는 요청이
      //      "실패" 통보 후 재연결 때 조용히 전송돼 유령 쓰기가 된다 (응답은 버려져
      //      etag 미갱신 → 다음 저장이 스퓨리어스 충돌).
      const wasOpen = this.opened;
      this.opened = false;
      if (wasOpen) {
        // 전송돼 진행 중이던 요청만 실패 처리 — 큐는 남아 재연결 후 나간다
        for (const p of this.pending.values()) p.reject(disconnected('백엔드 연결이 끊겼다'));
        this.pending.clear();
      }
      this.closeServiceConns('백엔드 연결이 끊겼다');
      this.connHandler?.(false);
      this.scheduleRetry();
    };
  }

  /**
   * 바이너리 payload 프레임 (와이어 v6): 4B BE 헤더 길이 + 헤더 JSON + 본문 바이트.
   * 헤더는 content 없는 응답 봉투(id·result 메타·payload 명세)이고, 본문을 명세대로
   * 복원해 content 로 합친 뒤 일반 응답과 동일하게 resolve 한다 — 호출측(ThinBackend
   * 표면)은 전송 표현을 모른다. 대형 응답만 이 통로를 타므로 배압 계약과 무관하다.
   */
  private async handleBinary(buf: ArrayBuffer): Promise<void> {
    let id: number | undefined;
    try {
      const hlen = new DataView(buf).getUint32(0);
      const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, hlen)));
      id = header.id;
      const body = new Uint8Array(buf, 4 + hlen);
      const spec = header.result?.payload ?? {};
      const bytes = spec.enc === 'deflate-raw' ? await inflateRaw(body) : body;
      const result = header.result ?? {};
      delete result.payload;
      result.content = spec.type === 'base64' ? bytesToBase64(bytes) : new TextDecoder().decode(bytes);
      const p = typeof id === 'number' ? this.pending.get(id) : undefined;
      if (!p || typeof id !== 'number') return;
      this.pending.delete(id);
      p.resolve(result);
    } catch (e) {
      // 해석 실패 — 해당 요청만 실패시킨다 (id 를 못 읽었으면 타임아웃 없이 pending 에
      // 남지만, 연결 종료 시 일괄 reject 되는 기존 안전망을 따른다)
      const p = typeof id === 'number' ? this.pending.get(id) : undefined;
      if (p && typeof id === 'number') {
        this.pending.delete(id);
        p.reject(new Error(`payload 프레임 해석 실패: ${e instanceof Error ? e.message : e}`));
      }
    }
  }

  /**
   * 데몬→프론트 요청 (와이어 v9) — 구독자 결과를 requestReply 로 되돌린다. 구독자 부재·throw
   * 는 error 로. 끊김 중 답은 큐로 가는데, 데몬은 끊김 시점에 요청자에게 이미 에러를 돌려
   * 늦은 답은 무시된다 (rid 미대응)
   */
  private async handleRequest(rid: unknown, method: string, params: unknown): Promise<void> {
    let reply: Record<string, unknown>;
    try {
      if (!this.requestHandler) throw new Error('요청 처리기 없음');
      reply = { rid, result: (await this.requestHandler(method, params)) ?? null };
    } catch (e) {
      reply = { rid, error: e instanceof Error ? e.message : String(e) };
    }
    this.send({ method: 'requestReply', params: reply });
  }

  /** 영구 실패(4401·4403·4502) 뒤 사용자 주도 재접속 — 포기를 풀고 다시 연다. 포기 상태가
   *  아니거나 이미 dispose 된 뒤(세션 탭이 없다)면 무동작 */
  /** 다음 재연결 예약 — 대기는 retryDelay (일반 끊김은 1초 그대로, 4502 만 늘어나 있다) */
  private scheduleRetry(): void {
    if (this.retryTimer !== null) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, Math.max(RECONNECT_BASE_MS, this.retryDelay - (Date.now() - this.connectAt)));
  }

  /** 사용자 주도 재접속 (Retry·로그인 통과) — 영구 포기(4401·4403)를 되돌리고, 백오프 대기 중이면 기다리지 않고 지금 붙는다 */
  reconnect(): void {
    if (this.disposed) return;
    if (!this.gaveUp && this.retryTimer === null) return; // 이미 붙어 있거나 붙는 중
    this.gaveUp = false;
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.retryDelay = RECONNECT_BASE_MS;
    this.retrying = true;
    this.connect();
  }

  /** 열려 있던 소켓이 닫힐 때 (dispose 제외) — 브라우저가 준 close code·reason·wasClean */
  onCloseDiag(cb: (code: number, reason: string, wasClean: boolean) => void): void {
    this.closeDiagHandler = cb;
  }

  /** 세션 탭 닫기 등 의도적 종료 — 재연결을 멈추고 연결·대기 요청을 정리한다 */
  dispose(): void {
    this.disposed = true;
    this.askHandler?.(null);
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    for (const p of this.pending.values()) p.reject(new Error('세션이 닫혔다'));
    this.pending.clear();
    this.queue.length = 0;
    this.ws.close();
  }

  private send(obj: unknown): void {
    const s = JSON.stringify(obj);
    if (this.opened) this.sendFrame(this.ws, s);
    else this.queue.push(s);
  }

  private sendFrame(ws: WebSocket, s: string): void {
    this.countTraffic('sent', utf8.encode(s).length);
    ws.send(s);
  }

  /** 타이머 없이 프레임이 올 때만 쌓는다 — 배경 세션과 유휴 연결에 비용이 없다 */
  private countTraffic(kind: 'sent' | 'received', bytes: number): void {
    this.traffic[kind] += bytes;
    const sec = Math.floor(Date.now() / 1000);
    let cur = this.trafficSeconds[this.trafficSeconds.length - 1];
    if (cur?.sec !== sec) {
      cur = { sec, sent: 0, received: 0 };
      this.trafficSeconds.push(cur);
      if (this.trafficSeconds.length > 61) this.trafficSeconds.shift();
    }
    cur[kind] += bytes;
    this.trafficHandler?.(kind, bytes);
  }

  /** 프레임마다 바이트 수를 넘긴다 — 기기 송수신 기록(model/trafficLog)용, host.ts 가 네트워크 세션에만 건다 */
  onTraffic(cb: (kind: 'sent' | 'received', bytes: number) => void): void {
    this.trafficHandler = cb;
  }

  systemStats(): Promise<SystemStats> {
    return this.call('systemStats');
  }

  trafficBytes(): TrafficStats {
    return { ...this.traffic, history: [...this.trafficSeconds] };
  }

  /** 터미널 입력 전송 — 미소화량이 창을 넘으면 로컬 큐에 대기 (입력 배압의 프론트 반쪽) */
  private writeTerm(term: number, data: string): void {
    const q = this.termInputQueue.get(term);
    // 이미 대기 중이면 뒤에 붙인다 — 순서 보장 (창이 열려도 큐부터 나간다)
    if (q) {
      q.push(data);
      return;
    }
    const sent = this.termSent.get(term) ?? 0;
    if (sent >= INPUT_WINDOW_CHARS) {
      this.termInputQueue.set(term, [data]);
      this.inputBlockedHandler?.(term, true);
      return;
    }
    this.termSent.set(term, sent + data.length);
    this.send({ method: 'termWrite', params: { term, data } });
  }

  private call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.send({ id, method, params });
    });
  }

  workspace(): Promise<WorkspaceInfo> {
    return this.call('workspace');
  }
  readDir(path: string): Promise<DirEntry[]> {
    return this.call('readDir', { path });
  }
  readFile(path: string, opts?: { maxBytes?: number; encoding?: 'base64'; offset?: number }): Promise<FileContent> {
    return this.call('readFile', { path, maxBytes: opts?.maxBytes, encoding: opts?.encoding, offset: opts?.offset });
  }
  stat(path: string, opts?: { dir?: boolean; hash?: boolean }): Promise<FileStat> {
    return this.call('stat', { path, dir: opts?.dir, hash: opts?.hash });
  }
  writeFile(path: string, content: string, etag?: string, encoding?: 'base64', append?: boolean): Promise<WriteResult> {
    // etag/encoding 이 undefined 면 JSON.stringify 가 키를 떨군다 — 데몬은 부재로 본다
    return this.call('writeFile', { path, content, etag, encoding, append });
  }
  createFile(path: string): Promise<void> {
    return this.call('createFile', { path });
  }
  createDir(path: string): Promise<void> {
    return this.call('createDir', { path });
  }
  rename(from: string, to: string): Promise<void> {
    return this.call('rename', { from, to });
  }
  replaceFile(from: string, to: string, etag?: string): Promise<ReplaceResult> {
    return this.call('rename', { from, to, overwrite: true, etag });
  }
  watchPaths(paths: string[]): Promise<void> {
    return this.call('watchPaths', { paths });
  }
  copy(from: string, to: string): Promise<void> {
    return this.call('copy', { from, to });
  }
  delete(path: string): Promise<void> {
    return this.call('delete', { path });
  }
  quickOpen(pattern: string, fresh?: boolean): Promise<QuickOpenResult> {
    return this.call('quickOpen', { pattern, fresh });
  }
  browseDir(path: string): Promise<string[]> {
    return this.call('browseDir', { path });
  }
  search(query: string, opts?: { caseSensitive?: boolean }): Promise<FileSearchResult[]> {
    return this.call('search', { query, opts: opts ?? {} });
  }
  gitRepos(): Promise<string[]> {
    return this.call('gitRepos');
  }
  gitStatus(repo: string): Promise<GitStatus> {
    return this.call('gitStatus', { repo });
  }
  gitOriginalContent(repo: string, path: string, rev?: string): Promise<string> {
    return this.call('gitOriginalContent', { repo, path, rev });
  }
  gitCommit(repo: string, message: string): Promise<void> {
    return this.call('gitCommit', { repo, message });
  }
  gitStage(repo: string, paths: string[]): Promise<void> {
    return this.call('gitStage', { repo, paths });
  }
  gitUnstage(repo: string, paths: string[]): Promise<void> {
    return this.call('gitUnstage', { repo, paths });
  }
  gitDiscard(repo: string, paths: string[], untracked: string[]): Promise<void> {
    return this.call('gitDiscard', { repo, paths, untracked });
  }
  gitLog(repo: string, limit: number): Promise<GitLogItem[]> {
    return this.call('gitLog', { repo, limit });
  }
  gitCommitFiles(repo: string, hash: string): Promise<GitCommitFile[]> {
    return this.call('gitCommitFiles', { repo, hash });
  }
  gitBranches(repo: string): Promise<string[]> {
    return this.call('gitBranches', { repo });
  }
  gitCheckout(repo: string, branch: string): Promise<void> {
    return this.call('gitCheckout', { repo, branch });
  }
  gitFetch(repo: string): Promise<void> {
    return this.call('gitFetch', { repo });
  }
  gitPull(repo: string): Promise<void> {
    return this.call('gitPull', { repo });
  }
  gitPush(repo: string): Promise<void> {
    return this.call('gitPush', { repo });
  }

  onFsChanges(cb: (changes: FsChange[], overflow: boolean) => void): void {
    this.fsHandler = cb;
  }

  onWatchLimited(cb: (watched: number, reason: 'cap' | 'os') => void): void {
    this.watchLimitedHandler = cb;
    if (this.watchLimitedPending) cb(...this.watchLimitedPending);
    this.watchLimitedPending = null;
  }

  onConnectStage(cb: (stage: ConnectStage | null, bytes?: number) => void): void {
    this.stageHandler = cb;
  }

  onSshAsk(cb: (ask: SshAsk | null) => void): void {
    this.askHandler = cb;
  }

  onLinkState(cb: (unstable: boolean) => void): void {
    this.linkHandler = cb;
  }

  /** 인증 거부(close 4401) 구독 — 웹 셸만 붙인다 (host.ts). 앱은 주입 토큰이라 이 경로가
   *  로그인 화면으로 이어지지 않고, 구독자가 없으면 연결 끊김 표시에 사유만 남는다 */
  onAuthRequired(cb: () => void): void {
    this.authHandler = cb;
  }

  onConnection(cb: (connected: boolean, error?: string, placeFailed?: boolean) => void): void {
    this.connHandler = cb;
  }

  onInputBlocked(cb: (term: number, blocked: boolean) => void): void {
    this.inputBlockedHandler = cb;
  }

  onSessionLost(cb: (deadTerms: number[]) => void): void {
    this.sessionLostHandler = cb;
  }

  onRequest(cb: (method: string, params: unknown) => Promise<unknown>): void {
    this.requestHandler = cb;
  }

  createTerminal(cols: number, rows: number, attach?: string, cwd?: string, deck?: string, plain?: boolean, command?: string): TerminalSession {
    // WHY: 계약이 동기 반환이라 term id 는 클라이언트가 발급하고 생성은 fire-and-forget
    const term = this.nextTerm++;
    this.markTermEpoch(term);
    // attach·cwd·deck·plain 이 undefined 면 JSON.stringify 가 키를 떨군다 — 데몬은 새 세션·root·혼자인 새 덱·tmux 방식으로 본다
    this.send({ method: 'createTerminal', params: { term, cols, rows, attach, cwd, deck, plain, command } });
    return this.termHandle(term);
  }

  listTerminals(all?: boolean): Promise<TerminalInfo[]> {
    return this.call('listTerminals', { all });
  }
  termCwd(term: number): Promise<TermCwd> {
    return this.call('termCwd', { term });
  }
  listAgents(): Promise<AgentInfo[]> {
    return this.call('listAgents', {});
  }
  async registerAgent(reg: { id: string; name: string; role?: string; lane?: string; parent?: string }): Promise<void> {
    await this.call('agentRegister', reg);
  }
  async captureTerminal(id: string, lines?: number): Promise<string> {
    const r = await this.call<{ text?: string }>('tmuxCapture', { id, lines });
    return r?.text ?? '';
  }
  async sendTerminal(id: string, text: string, enter: boolean): Promise<void> {
    await this.call('tmuxSend', { id, text, enter });
  }
  async pasteImage(name: string, content: string): Promise<string> {
    const r = await this.call<{ path: string }>('pasteImage', { name, content });
    return r.path;
  }
  memoList(scope: MemoScope): Promise<MemoFile[]> {
    return this.call('memoList', { scope });
  }
  memoWrite(scope: MemoScope, id: string, text: string): Promise<MemoStamp> {
    return this.call('memoWrite', { scope, id, text });
  }
  memoDelete(scope: MemoScope, id: string): Promise<void> {
    return this.call('memoDelete', { scope, id });
  }
  memoCheck(scope: MemoScope, id: string, stamp: MemoStamp): Promise<MemoCheck> {
    return this.call('memoCheck', { scope, id, mtime: stamp.mtime, size: stamp.size });
  }
  killTerminal(id: string): Promise<void> {
    return this.call('killTerminal', { id });
  }
  killDeck(deck: string): Promise<void> {
    return this.call('killDeck', { deck });
  }
  renameTerminal(id: string, name: string): Promise<void> {
    return this.call('renameTerminal', { id, name });
  }
  terminalInfo(id: string): Promise<TerminalSelf> {
    return this.call('terminalInfo', { id });
  }
  async groupTerminal(id: string, group: string | null): Promise<void> {
    await this.call('groupTerminal', { id, group: group ?? undefined });
  }
  async gitAuthTerminal(id: string, mode: GitAuthMode): Promise<void> {
    await this.call('gitAuthTerminal', { id, mode: mode === 'allow' ? undefined : mode });
  }
  async renameDeck(deck: string, name: string | null): Promise<void> {
    await this.call('renameDeck', { deck, name: name ?? undefined });
  }
  async applyTmuxConf(content: string): Promise<string> {
    const r = await this.call<{ message?: string }>('tmuxConf', { content });
    return r?.message ?? '';
  }
  onTerminalMode(cb: (mode: TerminalMode, error: string | null) => void): void {
    this.terminalModeHandler = cb;
  }
  onRemoteMode(cb: (mode: RemoteMode) => void): void {
    this.remoteModeHandler = cb;
  }
  onTermAgent(cb: (tmuxId: string, status: AgentStatus) => void): void {
    this.termAgentHandler = cb;
  }
  // 메인 창 (와이어 v42) — 연결 전·끊김 중에는 큐에 쌓지 않는다. 창 id·AFK 는 attach 응답 때 다시 보내고, 포커스·고정은 지난 일이다
  winBind(window: string): void {
    this.win.window = window;
    if (this.opened) this.send({ method: 'winBind', params: { window } });
  }
  winAfk(afk: boolean): void {
    this.win.afk = afk;
    if (this.opened && this.win.window !== null) this.send({ method: 'winAfk', params: { afk } });
  }
  winFocus(tmux: string | null): void {
    if (this.opened) this.send({ method: 'winFocus', params: { tmux } });
  }
  winPin(tmux: string, on: boolean): void {
    if (this.opened) this.send({ method: 'winPin', params: { tmux, on } });
  }
  onMainWindow(cb: (info: MainWindowInfo) => void): void {
    this.mainWindowHandler = cb;
  }
  // 플러그인 main 런타임 (와이어 v43)
  mainList(): Promise<MainHostState> {
    return this.call('mainList');
  }
  mainReload(): Promise<MainHostState> {
    return this.call('mainReload');
  }
  mainEnable(id: string, on: boolean): Promise<MainHostState> {
    return this.call('mainEnable', { id, on });
  }
  mainData(id: string, area: 'storage' | 'settings', op: 'get' | 'set' | 'all', key?: string, value?: unknown): Promise<unknown> {
    return this.call('mainData', { id, area, op, key, value: value === undefined ? null : value });
  }
  // 와이어 v44
  mainCall(id: string, iface: string, method: string, args: unknown[]): Promise<unknown> {
    return this.call('mainCall', { id, iface, method, args });
  }
  // 와이어 v47
  mainUninstall(id: string): Promise<null> {
    return this.call('mainUninstall', { id });
  }
  onMainPlugins(cb: (s: MainHostState) => void): void {
    this.mainPluginsHandler = cb;
  }
  onMainSetting(cb: (id: string, key: string, value: unknown) => void): void {
    this.mainSettingHandler = cb;
  }
  winIfaces(list: IfaceDecl[]): void {
    this.ifaces = list;
    if (this.opened) this.send({ method: 'winIfaces', params: { list } });
  }
  agentHooks(agent: 'claude', action: 'install' | 'uninstall'): Promise<{ path: string; installed: boolean }> {
    return this.call('agentHooks', { agent, action });
  }
  serviceStart(spec: ServiceSpec): Promise<ServiceInfo & { started: boolean }> {
    return this.call('serviceStart', { ...spec });
  }
  async serviceStop(ref: ServiceRef): Promise<void> {
    await this.call('serviceStop', { ...ref });
  }
  async serviceRelease(owner: string): Promise<number> {
    return (await this.call<{ stopped: number }>('serviceRelease', { owner })).stopped;
  }
  serviceList(all?: boolean): Promise<ServiceInfo[]> {
    return this.call('serviceList', { all });
  }
  async serviceSend(ref: ServiceRef, message: unknown): Promise<void> {
    await this.call('serviceSend', { ...ref, message });
  }
  async serviceConnect(ref: ServiceRef, timeoutMs?: number): Promise<{ conn: number; channel: ServiceChannel; tmux?: string | null }> {
    const r = await this.call<{ conn: number; channel: ServiceChannel; tmux?: string | null }>('serviceConnect', { ...ref, timeout: timeoutMs });
    this.serviceConns.add(r.conn);
    return r;
  }
  async serviceWrite(conn: number, data: Uint8Array): Promise<void> {
    await this.call('serviceWrite', { conn, data: bytesToBase64(data) });
  }
  async serviceDisconnect(conn: number): Promise<void> {
    this.serviceConns.delete(conn);
    await this.call('serviceDisconnect', { conn });
  }
  procRun(command: string, cwd?: string): Promise<ProcResult> {
    return this.call('procRun', { command, cwd });
  }
  onServiceEvent(cb: (ev: ServiceEvent) => void): void {
    this.serviceEventHandler = cb;
  }
  storeSnapshot(): Promise<StoreSnapshot> {
    return this.call('storeSnapshot', {});
  }
  async storeDeckNew(name?: string): Promise<string> {
    return (await this.call<{ key: string }>('storeDeckNew', { name })).key;
  }
  async storeDeckRename(deck: string, name: string | null): Promise<void> {
    await this.call('storeDeckRename', { deck, name });
  }
  async storeCardAdd(deck: string, card: { id?: string; kind: string; desc?: Record<string, unknown>; group?: string | null; owner?: string }, index?: number): Promise<string> {
    return (await this.call<{ id: string }>('storeCardAdd', { deck, index, card: { ...card, desc: card.desc ?? {} } })).id;
  }
  async storeCardMove(card: string, deck: string, index: number): Promise<void> {
    await this.call('storeCardMove', { card, deck, index });
  }
  async storeDeckUpdate(deck: string, patch: { multi?: true; unlinked?: true }): Promise<void> {
    await this.call('storeDeckUpdate', { deck, ...patch });
  }
  async storeCardUpdate(card: string, patch: { desc?: Record<string, unknown>; group?: string | null; name?: string | null; closeRequested?: true; pinned?: boolean; owner?: string | null }): Promise<void> {
    await this.call('storeCardUpdate', { card, ...patch });
  }
  async storeCardRemove(card: string, reason: StoreRemoveReason): Promise<StoreCard | null> {
    return (await this.call<{ removed: StoreCard | null }>('storeCardRemove', { card, reason })).removed;
  }
  async storeDeckRemove(deck: string): Promise<StoreCard[]> {
    return (await this.call<{ removed: StoreCard[] }>('storeDeckRemove', { deck })).removed;
  }
  async storeOpenDecks(decks: string[]): Promise<void> {
    await this.call('storeOpenDecks', { decks });
  }
  async storeStateGet(card: string, key: string): Promise<unknown> {
    return (await this.call<{ value: unknown }>('storeStateGet', { card, key })).value;
  }
  async storeStateAll(card: string): Promise<Record<string, unknown>> {
    return (await this.call<{ values: Record<string, unknown> }>('storeStateGet', { card })).values;
  }
  async storeStateSet(card: string, key: string, value: unknown): Promise<void> {
    await this.call('storeStateSet', { card, key, value });
  }
  onStoreEvent(cb: (ev: StoreEvent) => void): void {
    this.storeEventHandler = cb;
  }

  /** 백엔드 연결이 끊겼다 — 연 서비스 연결을 전부 closed 로 알린다. 데몬 쪽 연결이 relay 에 남아 있을 수 있어 재연결 뒤 나갈
   *  serviceDisconnect 를 큐에 넣는다 (이미 없는 conn 이면 데몬이 무시한다) */
  private closeServiceConns(error: string): void {
    for (const conn of this.serviceConns) {
      this.serviceEventHandler?.({ kind: 'closed', conn, error, code: BACKEND_DISCONNECTED });
      this.call('serviceDisconnect', { conn }).catch(() => {});
    }
    this.serviceConns.clear();
  }

  /** 터미널 하나의 로컬 상태 전부 정리 — termExit 수신·dispose·release 가 같은 집합을 지운다 */
  private forgetTerm(term: number): void {
    this.termHandlers.delete(term);
    this.termExitHandlers.delete(term);
    this.termTmuxHandlers.delete(term);
    this.termRecv.delete(term);
    this.termEpoch.delete(term);
    this.termSent.delete(term);
    this.termInputQueue.delete(term);
  }

  /** 새 터미널의 연결 세대 기록 — 끊김 중 생성분은 다음 연결에서 데몬에 전달되므로 다음 세대로
   *  기록해야 세션 회수 재연결에서 산 터미널로 분류된다 */
  private markTermEpoch(term: number): void {
    this.termEpoch.set(term, this.opened ? this.connEpoch : this.connEpoch + 1);
  }

  /** 로컬 핸들 — createTerminal·adoptTerminal 이 공유한다 (id 만 다르다) */
  private termHandle(term: number): TerminalSession {
    const forget = () => this.forgetTerm(term);
    return {
      id: term,
      write: (data) => this.writeTerm(term, data),
      onData: (cb) => this.termHandlers.set(term, cb),
      onExit: (cb) => this.termExitHandlers.set(term, cb),
      onTmux: (cb) => this.termTmuxHandlers.set(term, cb),
      resize: (c, r) => this.send({ method: 'termResize', params: { term, cols: c, rows: r } }),
      dispose: () => {
        this.send({ method: 'disposeTerminal', params: { term } });
        forget();
      },
      release: forget,
    };
  }

  adoptTerminal(opts: { term?: number; from?: { session: string; term: number } }): TerminalSession {
    // 같은 세션의 기존 터미널 (세션 탭이 창을 옮겨 같은 id 로 재-attach) — 데몬에 보낼 것이
    // 없다. 로컬 id 카운터를 그 위로 올려 새 터미널과 충돌하지 않게 한다
    if (opts.from === undefined) {
      const term = opts.term ?? this.nextTerm;
      this.nextTerm = Math.max(this.nextTerm, term + 1);
      this.markTermEpoch(term);
      return this.termHandle(term);
    }
    // 다른 세션(같은 root)의 터미널 — 데몬이 소유를 옮긴다 (와이어 v10). 새 로컬 id 를 발급해
    // 이 세션의 기존 id 와 충돌하지 않게 한다. 실패(출처 세션 회수·root 불일치)는 onExit(null)
    // 로 드러내 탭이 에러 상태로 남게 한다 (spawn 실패와 같은 표현)
    const term = this.nextTerm++;
    this.markTermEpoch(term);
    const handle = this.termHandle(term);
    void this.call('adoptTerminal', { from: opts.from.session, fromTerm: opts.from.term, term }).catch((e) => {
      this.termHandlers.get(term)?.(`\r\n[superlite: 터미널 이동 실패 — ${String((e as Error).message ?? e)}]\r\n`);
      this.termExitHandlers.get(term)?.(null);
    });
    return handle;
  }
}
