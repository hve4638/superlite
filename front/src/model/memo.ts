/**
 * 스티커 메모 (ticket sticky-memo) — Ctrl+M 으로 메모 층을 띄우고 숨긴다. 메모는 화면 위 자유 자리에 떠 있는 묶음(탭)이다.
 *
 * 장소 셋 (사용자 결정 2026-10-12) — 메모 한 장 = 그 장소 폴더의 `<id>.md` 파일 하나, 내용은 본문만:
 *   작업 공간 = 세션 root 의 `.superlite/memos` (데몬 memoList{scope:'workspace'}, 와이어 v41 — 원격이면 원격)
 *   환경     = 세션 데몬 머신 홈의 `~/.superlite/memos` (memoList{scope:'machine'})
 *   로컬     = 이 PC 홈의 `~/.superlite/memos` (앱 네이티브 memo_list — 원격 세션에서도 이 PC). 곧 이 PC 의 환경 메모라
 *             로컬 세션에서는 환경과 로컬이 하나(This PC)로 보인다. 브라우저 접속은 로컬이 없다.
 * 자리·크기·묶음·숨김·색·아크릴 정도는 이 PC 에만 기억한다 (localStorage — 다른 PC 에서는 기본값, 숨김도 PC 마다).
 * 같은 PC 의 창·탭은 BroadcastChannel 로 본문을, storage 이벤트로 배치를 맞춘다.
 * 바깥 변경(파일을 직접 고침·다른 PC)은 Ctrl+M 으로 열 때 전부 다시 읽고, 열려 있는 동안은 메모마다 수정 시각·크기만 확인해
 * 바뀌었을 때만 내용을 받는다 (memoCheck, 사용자 결정 2026-10-15): 포커스 없는 메모는 2초에 한 장씩 돌아가며, 포커스 중인 메모는
 * 따로 1초마다(포커스가 가는 순간에도 한 번). 아직 쓰지 않은 이 창의 입력이 있으면 이 창이 이긴다.
 * ponytail: 바깥에서 새로 생긴 파일은 열 때만 보인다. 파일 쓰기는 마지막 쓴 쪽이 이긴다 (etag 검사 없음).
 */
import { reactive } from '@vue/reactivity';
import type { MemoCheck, MemoFile, MemoStamp } from '../backend/types';
import { activeSessionCtx, isRemoteEmpty, remoteHost } from './sessions';
import { tauri } from './tauri';
import { notify } from './notifications';
import { confirm } from './dialog';

export type MemoScope = 'workspace' | 'machine' | 'local';

/** 지금 상황에서 쓸 수 있는 장소 하나 */
export interface MemoPlace {
  /** 장소 열쇠 — 창끼리 같은 장소를 알아보는 값 (w:<root> · m:<host> · l:) */
  key: string;
  scope: MemoScope;
  label: string;
  /** 짧은 이름 — 메모 아래 장소 표시는 아이콘 + 이것만 (사용자 결정 2026-10-15): ./폴더(루트면 그대로 /), 머신 이름, PC */
  detail: string;
}

interface PlaceIO {
  list(): Promise<MemoFile[]>;
  write(id: string, text: string): Promise<MemoStamp>;
  remove(id: string): Promise<void>;
  check(id: string, stamp: MemoStamp): Promise<MemoCheck>;
}

export interface Memo {
  /** `<장소 열쇠>::<id>` — 배치(묶음·숨김·색)가 이 열쇠로 메모를 가리킨다 */
  key: string;
  place: string;
  id: string;
  text: string;
  /** 마지막으로 고친 시각(unix ms) — 파일의 mtime, 이 창에서 고치면 지금. 숨긴 메모 목록의 날짜·순서 */
  mtime: number;
  /** 디스크에서 마지막으로 본 파일의 수정 시각·크기 — 바깥 변경 확인(checkMemo)의 기준. 아직 파일이 없으면 없다 */
  stamp?: MemoStamp;
}

/** 탭 묶음 하나 — 화면 위 자리·크기 */
export interface MemoFrame {
  id: string;
  memos: string[];
  active: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** 겹침 순서 — 클수록 위. 마지막에 만진 묶음이 맨 위 (raiseFrame) */
  z?: number;
}

type Rect = Pick<MemoFrame, 'x' | 'y' | 'w' | 'h'>;

interface MemoMeta {
  color: number;
  hidden?: boolean;
  /** 숨길 때의 묶음 자리 — 다시 보일 때 그 자리에 (이 PC 에만, 사용자 결정 2026-10-15) */
  rect?: Rect;
}

/** 0 = 회색이 기본 (사용자 결정 2026-10-15) — 배치에는 이 번호로 기억한다 */
export const MEMO_COLORS = ['#8a8a8a', '#e81123', '#f7630c', '#fff100', '#16c60c', '#3a96dd', '#8764b8'];
export const MEMO_COLOR_NAMES = ['Gray', 'Red', 'Orange', 'Yellow', 'Green', 'Blue', 'Purple'];

const LAYOUT_KEY = 'superlite.memo.layout';
/** 아크릴 정도 0~100 — 0 은 불투명(흐림 없음), 클수록 비치고 뒤가 흐려진다 */
const ACRYLIC_DEFAULT = 30;

export const memo = reactive({
  shown: false,
  memos: [] as Memo[],
  frames: [] as MemoFrame[],
  meta: {} as Record<string, MemoMeta>,
  /** 마지막으로 만진 묶음 — 다시 열 때 그 메모에 포커스 */
  focusFrame: '',
  acrylic: ACRYLIC_DEFAULT,
});

// ---- 장소

const ios = new Map<string, PlaceIO>();
/** 디스크에 아직 없는 메모 — 빈 새 메모는 글자가 생길 때 처음 쓴다 */
const unsaved = new Set<string>();

/** 지금 세션에서 쓸 수 있는 장소 — 쓸 수 없는 것은 뺀다 (로컬 세션은 환경 = 로컬, 브라우저는 로컬 없음, 빈 세션은 작업 공간·환경 없음) */
export function memoPlaces(): MemoPlace[] {
  const c = activeSessionCtx();
  const root = c?.root ?? null;
  const b = c?.backend;
  const out: MemoPlace[] = [];
  // Minimal 세션(와이어 v54)은 원격에 파일을 만들지 않는다 — 작업 공간·환경 메모가 없다
  const connected = root !== null && !isRemoteEmpty(root) && b?.memoList !== undefined && c?.watch.connection.mode !== 'minimal';
  const host = root !== null ? remoteHost(root) : null;
  if (connected && b) {
    const path = host ? root.replace(/^ssh:\/\/[^/]+/, '') || '/' : root;
    const name = path.split(/[/\\]/).filter(Boolean).pop() ?? '';
    const detail = name === '' || /^[A-Za-z]:$/.test(name) ? path : name === '~' ? '~' : `./${name}`;
    const ws: MemoPlace = { key: `w:${root}`, scope: 'workspace', label: 'Workspace', detail };
    ios.set(ws.key, {
      list: () => b.memoList!('workspace'),
      write: (id, text) => b.memoWrite!('workspace', id, text),
      remove: (id) => b.memoDelete!('workspace', id),
      check: (id, st) => b.memoCheck!('workspace', id, st),
    });
    out.push(ws);
    // 로컬 세션의 앱에서는 데몬 머신 = 이 PC — 환경은 아래 로컬(This PC) 하나로 보인다
    if (!(tauri && host === null)) {
      const mc: MemoPlace = { key: `m:${host ?? `@${location.host}`}`, scope: 'machine', label: 'Environment', detail: host ?? location.hostname };
      ios.set(mc.key, {
        list: () => b.memoList!('machine'),
        write: (id, text) => b.memoWrite!('machine', id, text),
        remove: (id) => b.memoDelete!('machine', id),
        check: (id, st) => b.memoCheck!('machine', id, st),
      });
      out.push(mc);
    }
  }
  if (tauri) {
    const t = tauri;
    const lc: MemoPlace = { key: 'l:', scope: 'local', label: host ? 'Local' : 'This PC', detail: 'PC' };
    ios.set(lc.key, {
      list: async () => (await t.core.invoke('memo_list')) as MemoFile[],
      write: async (id, text) => (await t.core.invoke('memo_write', { id, text })) as MemoStamp,
      remove: async (id) => void (await t.core.invoke('memo_delete', { id })),
      check: async (id, st) => (await t.core.invoke('memo_check', { id, mtime: st.mtime, size: st.size })) as MemoCheck,
    });
    out.push(lc);
  }
  return out;
}

export function placeOf(m: Memo): MemoPlace | undefined {
  return memoPlaces().find((p) => p.key === m.place);
}

export function memoByKey(key: string): Memo | undefined {
  return memo.memos.find((m) => m.key === key);
}

/** 지금 세션에서 보이는 장소의 메모 (숨긴 것 포함) */
export function visibleMemos(): Memo[] {
  const keys = new Set(memoPlaces().map((p) => p.key));
  return memo.memos.filter((m) => keys.has(m.place));
}

/** 숨긴 메모 — 최근에 고친 것부터 */
export function hiddenMemos(): Memo[] {
  return visibleMemos()
    .filter((m) => memo.meta[m.key]?.hidden)
    .sort((a, b) => b.mtime - a.mtime);
}

/** 묶음의 지금 보이는 탭 — 다른 작업 공간·머신의 메모는 그 세션에서만 */
export function frameTabs(f: MemoFrame): Memo[] {
  const vis = new Map(visibleMemos().filter((m) => !memo.meta[m.key]?.hidden).map((m) => [m.key, m]));
  return f.memos.flatMap((k) => vis.get(k) ?? []);
}

export function memoTitle(m: Memo): string {
  const line = m.text.split('\n').find((l) => l.trim() !== '');
  return line ? line.trim().slice(0, 40) : 'Untitled';
}

export function memoColor(m: Memo): string {
  return MEMO_COLORS[memo.meta[m.key]?.color ?? 0];
}

// ---- 배치 (이 PC 에만)

function loadLayout(): void {
  try {
    const s = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? '') as { frames?: MemoFrame[]; meta?: Record<string, MemoMeta>; acrylic?: number };
    memo.frames = s.frames ?? [];
    memo.meta = s.meta ?? {};
    memo.acrylic = s.acrylic ?? ACRYLIC_DEFAULT;
  } catch {
    /* 첫 실행 */
  }
}

let layoutTimer: ReturnType<typeof setTimeout> | undefined;
function saveLayout(): void {
  clearTimeout(layoutTimer);
  layoutTimer = setTimeout(() => {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify({ frames: memo.frames, meta: memo.meta, acrylic: memo.acrylic }));
  }, 200);
}

// ---- 같은 PC 의 다른 창·탭

type Msg = { t: 'text'; key: string; place: string; id: string; text: string } | { t: 'del'; key: string };
const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('superlite.memo');
const loaded = new Set<string>();

function onMessage(msg: Msg): void {
  if (msg.t === 'del') {
    forget(msg.key);
    return;
  }
  const m = memoByKey(msg.key);
  if (m) {
    m.text = msg.text;
    m.mtime = Date.now();
  } else if (loaded.has(msg.place)) {
    memo.memos.push({ key: msg.key, place: msg.place, id: msg.id, text: msg.text, mtime: Date.now() });
    ensureFrames();
  }
  unsaved.delete(msg.key);
}

/** 모듈 로드 때 한 번 (host.ts 부팅 뒤) — 배치를 읽고 다른 창의 변경을 듣는다 */
export function setupMemos(): void {
  loadLayout();
  window.addEventListener('storage', (e) => {
    if (e.key !== LAYOUT_KEY) return;
    loadLayout();
    // 다른 창의 배치가 이 창에서 막 만든(아직 배치 저장 전) 메모의 묶음을 덮었으면 되살린다
    ensureFrames();
  });
  if (channel) channel.onmessage = (e: MessageEvent<Msg>) => onMessage(e.data);
  window.addEventListener('beforeunload', () => void flushAll());
}

// ---- 읽기·쓰기

const writeTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** 쓰는 중(응답 대기)인 메모 — 그동안 받은 바깥 변경은 버린다 */
const writing = new Set<string>();
let warned = false;

function reportError(what: string, e: unknown): void {
  // 같은 실패가 글자마다 쌓이지 않게 메모 층을 열 동안 한 번만
  if (warned) return;
  warned = true;
  notify('warning', `Sticky memo ${what} failed: ${e instanceof Error ? e.message : String(e)}`);
}

async function writeNow(key: string): Promise<void> {
  clearTimeout(writeTimers.get(key));
  writeTimers.delete(key);
  const m = memoByKey(key);
  const io = m && ios.get(m.place);
  if (!m || !io) return;
  writing.add(key);
  try {
    m.stamp = await io.write(m.id, m.text);
    unsaved.delete(key);
  } catch (e) {
    reportError('save', e);
  } finally {
    writing.delete(key);
  }
}

async function flushAll(): Promise<void> {
  await Promise.all([...writeTimers.keys()].map(writeNow));
}

/** 지금 장소들의 메모를 다시 읽는다 — 디스크가 원본. 쓰기 대기 중인 메모는 이 창의 내용을 지킨다 */
export async function loadMemos(): Promise<void> {
  const places = memoPlaces();
  await Promise.all(
    places.map(async (p) => {
      const io = ios.get(p.key)!;
      let files: MemoFile[];
      try {
        files = await io.list();
      } catch (e) {
        reportError(`loading (${p.label})`, e);
        return;
      }
      loaded.add(p.key);
      const onDisk = new Map(files.map((f) => [`${p.key}::${f.id}`, f]));
      memo.memos = memo.memos.filter((m) => m.place !== p.key || onDisk.has(m.key) || unsaved.has(m.key) || writeTimers.has(m.key));
      for (const [key, f] of onDisk) {
        const m = memoByKey(key);
        const stamp = { mtime: f.mtime, size: f.size };
        if (!m) memo.memos.push({ key, place: p.key, id: f.id, text: f.text, mtime: f.mtime, stamp });
        else if (!writeTimers.has(key)) {
          m.text = f.text;
          m.mtime = f.mtime;
          m.stamp = stamp;
        }
      }
      // 배치에서 사라진 메모 걷기 (이 장소 몫만)
      const alive = new Set(memo.memos.filter((m) => m.place === p.key).map((m) => m.key));
      for (const f of memo.frames) f.memos = f.memos.filter((k) => !k.startsWith(`${p.key}::`) || alive.has(k));
      memo.frames = memo.frames.filter((f) => f.memos.length > 0);
      for (const k of Object.keys(memo.meta)) if (k.startsWith(`${p.key}::`) && !alive.has(k)) delete memo.meta[k];
    }),
  );
  ensureFrames();
}

/** 묶음도 숨김도 아닌 메모(다른 PC 에서 생겼거나 처음 보는 것)에 새 묶음을 준다 */
function ensureFrames(): void {
  const inFrame = new Set(memo.frames.flatMap((f) => f.memos));
  let changed = false;
  for (const m of visibleMemos()) {
    if (inFrame.has(m.key) || memo.meta[m.key]?.hidden) continue;
    memo.meta[m.key] ??= { color: 0 };
    addFrame([m.key]);
    changed = true;
  }
  if (changed) saveLayout();
}

// ---- Ctrl+M

let lastFocus: HTMLElement | null = null;

export function toggleMemos(): void {
  if (memo.shown) {
    hideMemos();
    return;
  }
  if (memoPlaces().length === 0) {
    notify('info', 'Sticky memos need a folder or the desktop app — this session has no place to keep them.');
    return;
  }
  lastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  memo.shown = true;
  warned = false;
  startWatch();
  focusSomeFrame();
  void loadMemos().then(() => {
    if (!memo.shown) return;
    if (!visibleMemos().some((m) => !memo.meta[m.key]?.hidden)) newMemo();
    else focusSomeFrame();
  });
}

/** 마지막으로 만진 묶음이 지금 안 보이면 보이는 첫 묶음에 포커스 — 열자마자 칠 수 있게 (터미널로 새지 않게) */
function focusSomeFrame(): void {
  const vis = memo.frames.filter((f) => frameTabs(f).length > 0);
  if (!vis.some((f) => f.id === memo.focusFrame)) {
    if (vis[0]) raiseFrame(vis[0].id);
    else memo.focusFrame = '';
  }
}

export function hideMemos(): void {
  memo.shown = false;
  stopWatch();
  void flushAll();
  // 열기 전 포커스(터미널·편집기)로 돌아간다 — 짧게 적고 Ctrl+M 으로 하던 일로
  const el = lastFocus;
  lastFocus = null;
  if (el?.isConnected) el.focus();
}

// ---- 바깥 변경 확인 (열려 있는 동안)

const ROTATE_MS = 2000;
const FOCUS_MS = 1000;
let rotateTimer: ReturnType<typeof setInterval> | undefined;
let focusTimer: ReturnType<typeof setInterval> | undefined;
/** 돌아가며 확인할 때 마지막으로 본 메모 — 다음 차례는 그 다음 메모 */
let rotateLast = '';
const checking = new Set<string>();
/** 한 번 없다고 나온 메모 — 다시 확인해도 없을 때 뺀다 (지우고 새로 쓰는 편집기의 저장 틈에 사라지지 않게) */
const goneOnce = new Set<string>();

/** 포커스 중인 메모 — 글자 칸이 data-memo-key 를 단다 */
function focusedMemoKey(): string | undefined {
  const el = document.activeElement;
  return el instanceof HTMLElement ? el.dataset.memoKey : undefined;
}

function startWatch(): void {
  stopWatch();
  rotateTimer = setInterval(() => {
    const focused = focusedMemoKey();
    const list = visibleMemos().filter((m) => !memo.meta[m.key]?.hidden && m.key !== focused && m.stamp);
    if (list.length === 0) return;
    const next = list[(list.findIndex((m) => m.key === rotateLast) + 1) % list.length];
    rotateLast = next.key;
    void checkMemo(next.key);
  }, ROTATE_MS);
  focusTimer = setInterval(() => {
    const key = focusedMemoKey();
    if (key) void checkMemo(key);
  }, FOCUS_MS);
}

function stopWatch(): void {
  clearInterval(rotateTimer);
  clearInterval(focusTimer);
}

/** 메모 한 장의 바깥 변경 확인 — 수정 시각·크기가 같으면 내용을 받지 않는다. 확인하는 사이 이 창에서 고쳤거나 쓰는 중이면
 *  이 창이 이긴다 (다음 차례에 다시 본다). 연결이 끊긴 동안 등의 실패는 조용히 다음 차례로 */
export async function checkMemo(key: string): Promise<void> {
  const m = memoByKey(key);
  const io = m && ios.get(m.place);
  if (!m?.stamp || !io || checking.has(key) || writeTimers.has(key) || writing.has(key)) return;
  checking.add(key);
  const before = m.text;
  try {
    const r = await io.check(m.id, m.stamp);
    if ('same' in r) {
      goneOnce.delete(key);
      return;
    }
    const now = memoByKey(key);
    if (!now || now.text !== before || writeTimers.has(key) || writing.has(key)) return;
    if ('gone' in r) {
      if (!goneOnce.delete(key)) {
        goneOnce.add(key);
        return;
      }
      forget(key);
      saveLayout();
      return;
    }
    goneOnce.delete(key);
    now.stamp = { mtime: r.mtime, size: r.size };
    if (now.text !== r.text) {
      now.text = r.text;
      now.mtime = r.mtime;
    }
  } catch {
    /* 다음 차례에 다시 */
  } finally {
    checking.delete(key);
  }
}

// ---- 메모·묶음 조작

const FRAME_W = 320;
const FRAME_H = 240;
/** 이어 띄울 때 비켜 놓는 거리 — Windows 의 창 겹쳐 띄우기처럼 */
const CASCADE = 28;

/** 창 안으로 당긴 자리 — 창보다 크면 줄이고(최소 200×120), 밖으로 나간 만큼 안으로 (해상도·창 크기가 바뀐 뒤 기억한 자리) */
function fitRect(r: Rect): Rect {
  const w = Math.max(200, Math.min(r.w, window.innerWidth));
  const h = Math.max(120, Math.min(r.h, window.innerHeight));
  return {
    x: Math.max(0, Math.min(r.x, window.innerWidth - w)),
    y: Math.max(0, Math.min(r.y, window.innerHeight - h)),
    w,
    h,
  };
}

/** 새 묶음 자리 — 마지막에 만진(맨 위) 묶음에서 오른쪽 아래로 조금, 묶음이 없거나 그 자리가 창을 벗어나면 화면 가운데 */
function defaultFrameRect(): Rect {
  const top = memo.frames
    .filter((f) => frameTabs(f).length > 0)
    .reduce<MemoFrame | undefined>((a, f) => (!a || (f.z ?? 0) >= (a.z ?? 0) ? f : a), undefined);
  const next = top && { x: top.x + CASCADE, y: top.y + CASCADE, w: FRAME_W, h: FRAME_H };
  if (next && next.x + next.w <= window.innerWidth && next.y + next.h <= window.innerHeight) return next;
  return fitRect({ x: (window.innerWidth - FRAME_W) / 2, y: (window.innerHeight - FRAME_H) / 2, w: FRAME_W, h: FRAME_H });
}

/** 묶음에 포커스를 주고 맨 위로 올린다 — 순서는 0..n-1 로 다시 매겨 숫자가 커지지 않게 */
export function raiseFrame(id: string): void {
  memo.focusFrame = id;
  const f = memo.frames.find((x) => x.id === id);
  if (!f) return;
  const rest = memo.frames.filter((x) => x !== f).sort((a, b) => (a.z ?? 0) - (b.z ?? 0));
  if (f.z === rest.length && rest.every((x, i) => x.z === i)) return;
  rest.forEach((x, i) => (x.z = i));
  f.z = rest.length;
  saveLayout();
}

/** 새 묶음 — 자리를 주지 않으면 defaultFrameRect, 겹침 순서는 맨 위 (이어 만드는 묶음이 차례로 비켜 놓이게) */
function addFrame(keys: string[], at?: { x: number; y: number } | Rect): MemoFrame {
  const r = at ? { w: FRAME_W, h: FRAME_H, ...at } : defaultFrameRect();
  const z = memo.frames.reduce((n, f) => Math.max(n, (f.z ?? 0) + 1), 0);
  const f: MemoFrame = { id: `f${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, memos: keys, active: keys[0], ...r, z };
  memo.frames.push(f);
  return f;
}

function genId(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${Math.random().toString(36).slice(2, 6)}`;
}

/** 새 메모 — 장소를 주지 않으면 첫 장소(작업 공간이 있으면 그것). 글자가 생길 때 파일이 생긴다 */
export function newMemo(placeKey?: string, frameId?: string): void {
  const places = memoPlaces();
  const p = places.find((x) => x.key === placeKey) ?? places[0];
  if (!p) return;
  const id = genId();
  const m: Memo = { key: `${p.key}::${id}`, place: p.key, id, text: '', mtime: Date.now() };
  memo.memos.push(m);
  unsaved.add(m.key);
  memo.meta[m.key] = { color: 0 };
  const f = frameId ? memo.frames.find((x) => x.id === frameId) : undefined;
  if (f) {
    f.memos.push(m.key);
    f.active = m.key;
    raiseFrame(f.id);
  } else {
    raiseFrame(addFrame([m.key]).id);
  }
  saveLayout();
}

export function setMemoText(key: string, text: string): void {
  const m = memoByKey(key);
  if (!m) return;
  m.text = text;
  m.mtime = Date.now();
  channel?.postMessage({ t: 'text', key, place: m.place, id: m.id, text } satisfies Msg);
  if (unsaved.has(key) && text === '') return;
  clearTimeout(writeTimers.get(key));
  writeTimers.set(key, setTimeout(() => void writeNow(key), 400));
}

function forget(key: string): void {
  clearTimeout(writeTimers.get(key));
  writeTimers.delete(key);
  unsaved.delete(key);
  memo.memos = memo.memos.filter((m) => m.key !== key);
  for (const f of memo.frames) {
    f.memos = f.memos.filter((k) => k !== key);
    if (f.active === key) f.active = f.memos[0] ?? '';
  }
  memo.frames = memo.frames.filter((f) => f.memos.length > 0);
  delete memo.meta[key];
}

/** 메모 지우기 — 글자가 있으면 묻는다. 파일도 지운다 */
export async function deleteMemo(key: string, ask = true): Promise<void> {
  const m = memoByKey(key);
  if (!m) return;
  if (ask && m.text.trim() !== '') {
    const where = placeOf(m);
    const r = await confirm({
      message: `Delete the memo "${memoTitle(m)}"?`,
      detail: `Its file is removed from ${where ? `${where.label} (${where.detail})` : 'its place'}.`,
      confirmLabel: 'Delete',
    });
    if (r !== 'confirm') return;
  }
  const io = ios.get(m.place);
  if (!unsaved.has(key) && io) {
    try {
      await io.remove(m.id);
    } catch (e) {
      reportError('delete', e);
      return;
    }
  }
  forget(key);
  channel?.postMessage({ t: 'del', key } satisfies Msg);
  saveLayout();
}

/** 한 장 숨기기 — 묶음에서 빠지고 숨긴 목록으로. 빈 새 메모도 버리지 않고 지금 파일을 만든다
 *  (사용자 지적 2026-10-15: 빈 메모가 숨기자마자 사라져 Hidden 에서 꺼낼 길이 없었다) */
export function hideMemo(key: string): void {
  const m = memoByKey(key);
  if (!m) return;
  if (unsaved.has(key)) {
    channel?.postMessage({ t: 'text', key, place: m.place, id: m.id, text: m.text } satisfies Msg);
    void writeNow(key);
  }
  const meta = (memo.meta[key] ??= { color: 0 });
  meta.hidden = true;
  const at = memo.frames.find((f) => f.memos.includes(key));
  if (at) meta.rect = { x: at.x, y: at.y, w: at.w, h: at.h };
  for (const f of memo.frames) {
    f.memos = f.memos.filter((k) => k !== key);
    if (f.active === key) f.active = frameTabs(f)[0]?.key ?? f.memos[0] ?? '';
  }
  memo.frames = memo.frames.filter((f) => f.memos.length > 0);
  saveLayout();
}

/** 숨긴 메모 다시 보이기 — 새 묶음으로, 숨길 때의 자리에 (창을 벗어나면 안으로 당긴다). 기억한 자리가 없으면 defaultFrameRect */
export function unhideMemo(key: string): void {
  const meta = memo.meta[key];
  if (meta) meta.hidden = false;
  raiseFrame(addFrame([key], meta?.rect && fitRect(meta.rect)).id);
  saveLayout();
}

/** 메모 목록에서 고른 메모를 앞으로 — 숨긴 것은 다시 보이고, 보이는 것은 그 탭을 펴고 묶음을 맨 위로 */
export function showMemo(key: string): void {
  if (memo.meta[key]?.hidden) {
    unhideMemo(key);
    return;
  }
  const f = memo.frames.find((x) => x.memos.includes(key));
  if (f) activateTab(f.id, key);
}

/** 다른 장소로 옮기기 — 새 장소에 쓰고 옛 파일을 지운다. 배치는 새 열쇠로 잇는다 */
export async function moveMemoToPlace(key: string, placeKey: string): Promise<void> {
  const m = memoByKey(key);
  const to = ios.get(placeKey);
  const from = m && ios.get(m.place);
  if (!m || !to || !from || m.place === placeKey) return;
  const fresh = unsaved.has(key);
  const nkey = `${placeKey}::${m.id}`;
  let stamp: MemoStamp | undefined;
  try {
    if (!fresh) {
      stamp = await to.write(m.id, m.text);
      await from.remove(m.id);
    }
  } catch (e) {
    reportError('move', e);
    return;
  }
  clearTimeout(writeTimers.get(key));
  writeTimers.delete(key);
  unsaved.delete(key);
  if (fresh) unsaved.add(nkey);
  channel?.postMessage({ t: 'del', key } satisfies Msg);
  m.key = nkey;
  m.place = placeKey;
  m.stamp = stamp;
  if (!fresh) channel?.postMessage({ t: 'text', key: nkey, place: placeKey, id: m.id, text: m.text } satisfies Msg);
  for (const f of memo.frames) {
    f.memos = f.memos.map((k) => (k === key ? nkey : k));
    if (f.active === key) f.active = nkey;
  }
  memo.meta[nkey] = memo.meta[key] ?? { color: 0 };
  delete memo.meta[key];
  saveLayout();
}

export function setMemoAcrylic(value: number): void {
  memo.acrylic = Math.max(0, Math.min(100, value));
  saveLayout();
}

export function setMemoColor(key: string, color: number): void {
  (memo.meta[key] ??= { color }).color = color;
  saveLayout();
}

export function activateTab(frameId: string, key: string): void {
  const f = memo.frames.find((x) => x.id === frameId);
  if (!f) return;
  f.active = key;
  raiseFrame(f.id);
  saveLayout();
}

function dropFromFrame(key: string): void {
  const f = memo.frames.find((x) => x.memos.includes(key));
  if (!f) return;
  f.memos = f.memos.filter((k) => k !== key);
  if (f.active === key) f.active = frameTabs(f)[0]?.key ?? f.memos[0] ?? '';
  if (f.memos.length === 0) memo.frames = memo.frames.filter((x) => x !== f);
}

/** 탭 하나를 다른 묶음으로 (탭 묶기) */
export function moveMemoToFrame(key: string, frameId: string): void {
  const to = memo.frames.find((x) => x.id === frameId);
  if (!to || to.memos.includes(key)) return;
  dropFromFrame(key);
  to.memos.push(key);
  to.active = key;
  raiseFrame(to.id);
  saveLayout();
}

/** 묶음 통째로 다른 묶음에 합치기 */
export function mergeFrame(fromId: string, toId: string): void {
  const from = memo.frames.find((x) => x.id === fromId);
  const to = memo.frames.find((x) => x.id === toId);
  if (!from || !to || from === to) return;
  to.memos.push(...from.memos);
  to.active = from.active;
  memo.frames = memo.frames.filter((x) => x !== from);
  raiseFrame(to.id);
  saveLayout();
}

/** 탭을 묶음에서 떼어 새 묶음으로 */
export function detachMemo(key: string, at?: { x: number; y: number }): void {
  dropFromFrame(key);
  raiseFrame(addFrame([key], at).id);
  saveLayout();
}

export function setFrameRect(frameId: string, r: Partial<Pick<MemoFrame, 'x' | 'y' | 'w' | 'h'>>): void {
  const f = memo.frames.find((x) => x.id === frameId);
  if (!f) return;
  Object.assign(f, r);
  saveLayout();
}
