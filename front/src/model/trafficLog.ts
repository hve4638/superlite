/**
 * 이 기기(브라우저·앱)의 네트워크 송수신 기록 (ticket statusbar-traffic-history). 네트워크를 타는 세션(웹 세션, 앱의 ssh 세션)의
 * WebSocket 바이트를 세션 구분 없이 날짜별로 합쳐 localStorage 에 둔다 — 새로고침·재실행 뒤에도 남고, 기기마다 따로다 (사용자 결정 2026-11-08).
 * 네트워크 종류(셀룰러·Wi-Fi)는 구분하지 않는다 (같은 결정). 최대 초당 값은 회선 용량이 아니라 쓸모가 없어 남기지 않고, 지우기 수단도 두지 않는다 (같은 날).
 * 여러 창이 같은 키를 쓰므로 쓸 때마다 읽어서 더한다 (증분 병합).
 * "이번 세션" 합계(run)는 superlite 를 처음 열고 마지막 창을 닫기 전까지다 (사용자 2026-11-08). 실행 시점을 알려 주는 값이 없어, 열린 창이 30초마다
 * alive 시각을 남기고 창이 뜰 때 2분 넘게 끊겨 있었으면 새 세션으로 본다 — 새로고침은 이어지고, 닫았다 2분 안에 다시 열어도 이어진다.
 */

const KEY = 'superlite.trafficLog';
/** 날짜 기록 보존 일수 — 하루 한 항목이라 1년치도 수십 KB 다 */
const KEEP_DAYS = 366;
const FLUSH_MS = 5000;
const ALIVE_MS = 30_000;
/** 배경 창 타이머는 분 단위까지 늦춰진다 (Chrome 집중 스로틀링) — 그보다 넉넉히 */
const RUN_GAP_MS = 120_000;

export type TrafficDay = { day: string; sent: number; received: number };
export type TrafficRun = { start: number; alive: number; sent: number; received: number };
type Stored = { days: Record<string, TrafficDay>; run?: TrafficRun };

/** 로컬 날짜 'YYYY-MM-DD' */
export function dayKey(t: number): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const pending = new Map<string, TrafficDay>();
const pendingRun = { sent: 0, received: 0 };
let timer: ReturnType<typeof setTimeout> | null = null;

function read(): Stored {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '') as Partial<Stored>;
    return { days: v.days ?? {}, run: v.run };
  } catch {
    return { days: {} };
  }
}

function write(v: Stored): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(v));
  } catch {
    // ponytail: 저장소가 가득 차면 이번 몫은 버린다 — 기록은 진단용이다
  }
}

const newRun = (now: number): TrafficRun => ({ start: now, alive: now, sent: 0, received: 0 });

function addPending(days: Record<string, TrafficDay>): void {
  for (const d of pending.values()) {
    const o = days[d.day];
    days[d.day] = { day: d.day, sent: (o?.sent ?? 0) + d.sent, received: (o?.received ?? 0) + d.received };
  }
}

function flush(): void {
  if (timer !== null) clearTimeout(timer);
  timer = null;
  const v = read();
  addPending(v.days);
  pending.clear();
  const now = Date.now();
  const run = v.run ?? newRun(now);
  v.run = { ...run, alive: now, sent: run.sent + pendingRun.sent, received: run.received + pendingRun.received };
  pendingRun.sent = 0;
  pendingRun.received = 0;
  const cut = dayKey(now - KEEP_DAYS * 86400_000);
  for (const k of Object.keys(v.days)) if (k < cut) delete v.days[k];
  write(v);
}

/** 창이 뜰 때 한 번 — 다른 창이 최근까지 살아 있었으면 그 세션을 잇고, 아니면 새로 시작한다. 이후 alive 를 주기적으로 남긴다 */
export function startTrafficRun(): void {
  const v = read();
  const now = Date.now();
  if (!v.run || now - v.run.alive > RUN_GAP_MS) v.run = newRun(now);
  else v.run.alive = now;
  write(v);
  setInterval(flush, ALIVE_MS);
}

/** WsBackend 의 프레임마다 (host.ts 가 네트워크 세션에만 연결). 타이머는 쌓인 몫이 있을 때만 한 번 건다 */
export function recordTraffic(kind: 'sent' | 'received', bytes: number): void {
  const day = dayKey(Date.now());
  let d = pending.get(day);
  if (!d) {
    d = { day, sent: 0, received: 0 };
    pending.set(day, d);
  }
  d[kind] += bytes;
  pendingRun[kind] += bytes;
  timer ??= setTimeout(flush, FLUSH_MS);
}

/** 저장분 + 아직 안 쓴 몫, 최근 날짜가 앞 */
export function trafficHistory(): TrafficDay[] {
  const { days } = read();
  addPending(days);
  return Object.values(days).sort((a, b) => (a.day < b.day ? 1 : -1));
}

/** 이번 세션(처음 연 창부터 마지막 창을 닫기 전까지)의 합계 — 아직 안 쓴 몫 포함 */
export function trafficRun(): TrafficRun {
  const run = read().run ?? newRun(Date.now());
  return { ...run, sent: run.sent + pendingRun.sent, received: run.received + pendingRun.received };
}

// 창을 닫거나 숨길 때 남은 몫을 쓴다 — 앱 종료·새로고침에서 최대 5초치를 잃지 않게
if (typeof window !== 'undefined') {
  startTrafficRun();
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush();
  });
}
