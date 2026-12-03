/**
 * 원격 워크스페이스 ↔ 로컬 PC 파일 전송 (ticket explorer-download) — VS Code 원격 탐색기의
 * "Download..." 와 OS 드롭 업로드 파리티. 전용 와이어 메서드 없이 readFile 범위 읽기(v11)와
 * writeFile base64 + append(v14)로 4MB 조각 단위로 나른다 — 큰 파일도 한 메시지에 싣지 않는다.
 * 로컬 저장은 환경별 sink: 앱은 native 저장 dialog + 파일 쓰기(Tauri 커맨드 pick_save_target·
 * local_open·local_append·local_close·local_move·local_mkdir), 웹은 브라우저 Blob 다운로드(폴더는 트리 저장이 불가해 zip).
 * 앱은 받는 동안 파일을 한 번만 열어 <이름>.part 에 쓰고 끝에 최종 이름으로 옮긴다 — 조각마다 다시 열면 그 사이 백신이
 * 새 .exe 를 잡아 Windows 공유 위반(os error 32)이 났다. 실패해도 .part 는 남기고, 같은 DownloadResume 으로 다시 부르면
 * 남은 .part 뒤부터 이어 받는다. 다 받으면 원격과 앱이 각자 sha256 을 구해 대조한다(validating) — 다르면 이어 붙인 .part 가
 * 틀렸거나 받는 사이 원격이 바뀐 것이라 처음부터 한 번 더 받는다 (ticket download-write-sharing-violation).
 * 업로드는 DOM File 내용을 읽으므로 앱·웹 공통 경로다.
 * ponytail: 전송은 한 번에 하나, 취소 없음, 진행은 상태바 항목 하나(transfer.active).
 * 폴더 다운로드는 readDir 기준이라 트리가 숨기는 항목(.git 등 files.exclude)은 빠진다.
 */
import { reactive } from '@vue/reactivity';
import type { ThinBackend } from '../backend/types';
import { ctx } from './ctx';
import { baseName, base64Bytes } from './editors';
import { blobToBase64 } from './fileops';
import { errText, notify, type NotifyAction } from './notifications';
import { sessionsKind } from './sessions';
import { tauri } from './tauri';
import { ZipWriter } from './zip';

/** 조각 크기 — relay 의 payload 상한(64MB)·JSON 한 줄 파싱 비용과 왕복 횟수의 절충 */
const CHUNK = 4 * 1024 * 1024;
/** 폴더 다운로드 재귀 깊이 상한 — readDir 은 심링크를 따라가므로 순환 심링크가 있으면 끝없이 내려간다 */
const MAX_DEPTH = 64;

/** 원격이 준 항목 이름이 로컬 경로 조각으로 안전한가 — 구분자·'..' 은 고른 저장 위치를 벗어난다.
 *  정상 데몬은 실제 디렉터리 항목명만 주지만, 로컬 쓰기 경로에 원격 데이터를 검사 없이 잇지 않는다 */
function checkName(name: string): string {
  if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    throw new Error(`unsafe entry name: '${name}'`);
  }
  return name;
}

export interface TransferProgress {
  label: string;
  done: number;
  total: number;
  /** 다 받은 파일의 해시 대조 중 (앱 Download) */
  validating?: boolean;
}

/** 진행 중인 전송 (없으면 null) — 상태바가 라벨·퍼센트를 그린다 */
export const transfer = reactive({ active: null as TransferProgress | null });

/** 전송 중이면 경고를 띄우고 true — run 과 uploadDropped(대화상자 전 선행 검사)가 같은 문구를 낸다 */
function rejectIfBusy(): boolean {
  if (!transfer.active) return false;
  notify('warning', `A transfer is already in progress: ${transfer.active.label}`);
  return true;
}

/** 전송 하나를 상태바에 걸고 실행 — 동시에 둘은 거절, 실패는 notify. 성공 여부 반환 */
async function run(label: string, body: (progress: (done: number, total: number) => void) => Promise<void>): Promise<boolean> {
  if (rejectIfBusy()) return false;
  try {
    await occupy(label, body);
    return true;
  } catch (e) {
    notify('error', `${label} failed: ${errText(e)}`);
    return false;
  }
}

/** 전송 슬롯을 잡고 상태바에 진행을 건다 — 실패는 호출자에게 던진다 */
async function occupy(label: string, body: (progress: (done: number, total: number) => void) => Promise<void>): Promise<void> {
  transfer.active = { label, done: 0, total: 0 };
  try {
    await body((done, total) => {
      transfer.active = { label, done, total };
    });
  } finally {
    transfer.active = null;
  }
}

// ---- 다운로드

/** 다운로드 결과 — 저장 위치 문구 + 선택 액션 (앱의 "Open Folder"). Download 목록 항목이 보여 준다.
 *  target 은 앱의 저장 위치 — 서브 창이 메인 창의 결과로 같은 알림을 다시 만든다 (savedTo, ticket sub-window-sidebar-remove) */
export interface Downloaded {
  message: string;
  action?: NotifyAction;
  target?: string;
}

/** 앱 저장 완료 결과 — 저장 위치 문구 + OS 파일 관리자로 저장 위치를 드러내는 액션 (파일은 선택 표시, ticket download-conveniences) */
export function savedTo(target: string): Downloaded {
  return {
    message: `Downloaded to ${target}`,
    target,
    action: {
      label: 'Open Folder',
      run: () => void tauri!.core.invoke('reveal_in_folder', { path: target }).catch((e: unknown) => notify('error', `Open folder: ${errText(e)}`)),
    },
  };
}

/** 앱 다운로드의 이어받기 상태 — 실패한 항목의 Retry 가 같은 객체로 downloadEntry 를 다시 부른다.
 *  target 은 처음 고른 저장 위치(Retry 는 대화상자를 다시 띄우지 않는다), etags 는 rel 별 받기 시작한 원격 etag(같으면 남은
 *  .part 뒤에 이어 받고, 다르면 원격이 바뀐 것이라 처음부터), done 은 폴더 Download 에서 다 받아 옮긴 파일 rel */
export interface DownloadResume {
  target: string | null;
  etags: Map<string, string>;
  done: Set<string>;
}

export function newResume(): DownloadResume {
  return { target: null, etags: new Map(), done: new Set() };
}

/** 받는 중인 파일 하나 */
interface SinkFile {
  /** 이미 받아 둔 바이트 수 — 이 offset 부터 원격을 읽는다 */
  have: number;
  /** base64 조각을 끝에 덧붙인다 */
  write(data: string): Promise<void>;
  /** ok 면 마무리(앱은 .part → 최종 이름), 아니면 닫기만 — 받은 데이터는 남긴다 */
  end(ok: boolean): Promise<void>;
  /** 받은 내용의 sha256 (앱만 — 웹은 대조하지 않는다) */
  hash?(): Promise<string>;
}

/** 로컬 저장 대상 — rel 은 다운로드 루트 기준 상대 경로 ('' = 파일 다운로드의 그 파일) */
interface Sink {
  mkdir(rel: string): Promise<void>;
  /** 파일 하나 받기 시작 — etag·size 는 원격 stat (앱의 이어받기 판정), fresh 면 남은 .part 를 버리고 처음부터 */
  open(rel: string, etag: string, size: number, fresh?: boolean): Promise<SinkFile>;
  /** 완료 문구 (+ 선택 액션 — 앱의 "폴더 열기") */
  finish(): Promise<Downloaded>;
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** 브라우저 저장 — a[download] 클릭. 브라우저의 다운로드 폴더로 간다 (저장 위치 선택 없음) */
function saveBlob(name: string, parts: Uint8Array[]): void {
  const url = URL.createObjectURL(new Blob(parts as BlobPart[]));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** 앱 — native dialog 로 위치를 고르고(resume.target 이 있으면 그대로) 파일마다 <이름>.part 를 한 번 열어 받은 뒤
 *  최종 이름으로 옮긴다. 취소면 null */
async function appSink(kind: 'file' | 'directory', name: string, resume: DownloadResume): Promise<Sink | null> {
  const invoke = (cmd: string, args: Record<string, unknown>): Promise<unknown> => tauri!.core.invoke(cmd, args);
  resume.target ??= (await invoke('pick_save_target', { kind, name })) as string | null;
  const target = resume.target;
  if (target === null) return null;
  const local = (rel: string): string => (rel === '' ? target : `${target}/${rel}`);
  type Handle = { id: number; size: number };
  return {
    mkdir: async (rel) => void (await invoke('local_mkdir', { path: local(rel) })),
    open: async (rel, etag, size, fresh) => {
      const part = `${local(rel)}.part`;
      const again = !fresh && resume.etags.get(rel) === etag;
      resume.etags.set(rel, etag);
      let h = (await invoke('local_open', { path: part, resume: again })) as Handle;
      if (h.size > size) {
        // 원격보다 큰 .part — 바깥에서 건드린 것이라 처음부터
        await invoke('local_close', { id: h.id });
        h = (await invoke('local_open', { path: part, resume: false })) as Handle;
      }
      return {
        have: h.size,
        write: async (data) => void (await invoke('local_append', { id: h.id, data })),
        end: async (ok) => {
          await invoke('local_close', { id: h.id });
          if (!ok) return;
          await invoke('local_move', { from: part, to: local(rel) });
          resume.done.add(rel);
        },
        hash: async () => (await invoke('local_hash', { path: part })) as string,
      };
    },
    finish: async () => savedTo(target),
  };
}

/** 웹 파일 — 조각을 모아 Blob 하나로 */
function webFileSink(name: string): Sink {
  const parts: Uint8Array[] = [];
  return {
    mkdir: async () => {},
    open: async () => ({ have: 0, write: async (data) => void parts.push(base64ToBytes(data)), end: async () => {} }),
    finish: async () => {
      saveBlob(name, parts);
      return { message: `Downloaded ${name}` };
    },
  };
}

/** 웹 폴더 — zip 한 파일. 항목은 rel 순서대로 들어오고 같은 rel 의 조각은 연속한다 */
function webZipSink(name: string): Sink {
  const zip = new ZipWriter();
  return {
    mkdir: async (rel) => {
      if (rel !== '') {
        zip.begin(rel, true);
        zip.end();
      }
    },
    open: async (rel) => {
      zip.end();
      zip.begin(rel);
      return { have: 0, write: async (data) => zip.append(base64ToBytes(data)), end: async () => {} };
    },
    finish: async () => {
      saveBlob(`${name}.zip`, zip.finish());
      return { message: `Downloaded ${name}.zip` };
    },
  };
}

/** 원격 파일 하나를 sink 의 rel 로 — stat 크기만큼 범위 읽기, sink 가 이미 받아 둔 곳부터. 빈 파일도 만든다.
 *  sink 가 해시를 주면(앱) 다 받은 뒤 원격과 대조하고, 다르면 처음부터 한 번 더 (fresh) */
async function copyFile(
  backend: ThinBackend,
  path: string,
  rel: string,
  sink: Sink,
  onBytes?: (done: number, total: number) => void,
  onValidate?: (on: boolean) => void,
  fresh = false,
): Promise<void> {
  const { size, etag } = await backend.stat(path);
  const f = await sink.open(rel, etag, size, fresh);
  let same = true;
  try {
    let off = f.have;
    if (off > 0) onBytes?.(off, size);
    while (off < size) {
      const r = await backend.readFile(path, { encoding: 'base64', offset: off, maxBytes: CHUNK });
      if (r.content === undefined) throw new Error(`cannot read '${path}'`);
      const n = base64Bytes(r.content);
      if (n === 0) break; // 읽는 사이 줄어든 파일 — 받은 만큼에서 끝낸다
      await f.write(r.content);
      off += n;
      onBytes?.(off, size);
    }
    if (f.hash) {
      onValidate?.(true);
      try {
        const [remote, mine] = await Promise.all([backend.stat(path, { hash: true }), f.hash()]);
        same = remote.hash === undefined || remote.hash === mine; // 해시를 안 주는 옛 데몬(v38 전)은 대조를 건너뛴다
      } finally {
        onValidate?.(false);
      }
    }
  } catch (e) {
    await f.end(false).catch(() => {}); // 닫기 실패가 원래 오류를 가리지 않게
    throw e;
  }
  if (same) {
    await f.end(true);
    return;
  }
  await f.end(false);
  if (fresh) throw new Error(`'${path}' does not match the remote file after download (is it being changed?)`);
  await copyFile(backend, path, rel, sink, onBytes, onValidate, true);
}

/** 원격 폴더를 재귀로 걷어 파일 목록(경로·rel)을 모으고, 만나는 폴더는 sink 에 바로 만든다 */
async function collectDir(backend: ThinBackend, dir: string, rel: string, sink: Sink, out: Array<{ path: string; rel: string }>, depth = 0): Promise<void> {
  if (depth > MAX_DEPTH) throw new Error(`folder too deep (symlink loop?): '${dir}'`);
  await sink.mkdir(rel);
  for (const e of await backend.readDir(dir)) {
    const r = rel === '' ? checkName(e.name) : `${rel}/${checkName(e.name)}`;
    if (e.kind === 'directory') await collectDir(backend, e.path, r, sink, out, depth + 1);
    else out.push({ path: e.path, rel: r });
  }
}

/**
 * "Download..." 전송 — 원격 파일·폴더를 로컬 PC 로. 파일은 저장 위치(앱)·다운로드 폴더(웹),
 * 폴더는 고른 폴더 안의 같은 이름 하위 폴더(앱)·<이름>.zip(웹). 진행: 파일은 바이트, 폴더는 파일 수.
 * 알림은 내지 않는다 — 진입은 Download 목록(downloads)이고 결과를 받은 그쪽이 항목 상태와 알림을 낸다 (ticket
 * explorer-download-in-sidebar). 저장 대화상자 취소면 null, 실패(다른 전송 중 포함)는 throw.
 * backend 기본은 활성 세션 — 셸 심 요청은 요청한 세션의 것을 넘긴다 (확인 시점에 다른 탭이 활성일 수 있다).
 * resume 은 앱의 이어받기 상태 — 실패 뒤 같은 객체로 다시 부르면 고른 위치·남은 .part·다 받은 파일을 이어 쓴다 (웹은 무시).
 * onValidate 는 앱의 해시 대조 시작·끝 (상태바는 transfer.active.validating 으로 따로 본다) — 파일 다운로드만. 폴더는 퍼센트만 보인다
 */
export async function downloadEntry(
  path: string,
  kind: 'file' | 'directory',
  backend: ThinBackend = ctx().backend,
  onProgress?: (done: number, total: number) => void,
  resume: DownloadResume = newResume(),
  onValidate?: (on: boolean) => void,
): Promise<Downloaded | null> {
  const name = checkName(baseName(path));
  if (transfer.active) throw new Error(`A transfer is already in progress: ${transfer.active.label}`);
  // as — 클로저 안 대입이라 초기값 null 로 좁혀지지 않게
  let done = null as Downloaded | null;
  // dialog 대기도 슬롯 안 — 그 사이 두 번째 Download 가 dialog 를 하나 더 띄우지 않게
  await occupy(`Downloading ${name}`, async (setProgress) => {
    const progress = (d: number, t: number): void => {
      setProgress(d, t);
      onProgress?.(d, t);
    };
    const validating = (on: boolean): void => {
      if (transfer.active) transfer.active = { ...transfer.active, validating: on };
      onValidate?.(on);
    };
    const sink =
      sessionsKind() === 'app' ? await appSink(kind, name, resume) : kind === 'file' ? webFileSink(name) : webZipSink(name);
    if (!sink) return; // dialog 취소
    if (kind === 'file') {
      await copyFile(backend, path, '', sink, progress, validating);
    } else {
      const list: Array<{ path: string; rel: string }> = [];
      await collectDir(backend, path, '', sink, list);
      for (let i = 0; i < list.length; i++) {
        progress(i, list.length);
        if (resume.done.has(list[i].rel)) continue; // 이어받기 — 이미 받아 옮긴 파일
        // 파일별 대조는 하되 validating 은 알리지 않는다 — 작은 파일이 많으면 퍼센트와 번갈아 깜빡였다 (ticket folder-download-validating-flicker)
        await copyFile(backend, list[i].path, list[i].rel, sink);
      }
    }
    done = await sink.finish();
  });
  return done;
}

// ---- 업로드

/** DataTransferItem.webkitGetAsEntry 결과(폴더 재귀 가능) — 드롭 이벤트 안에서 동기로 뽑아 넘겨야
 *  한다. entry 를 못 주는 경우(합성 DataTransfer 등)는 getAsFile 의 File 로 폴백 — 파일 한 장 */
export type DroppedEntry = FileSystemEntry | File;

function entryFile(e: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => e.file(resolve, reject));
}

/** readEntries 는 배치(크롬 100개)로 온다 — 빈 배치까지 반복 */
async function dirEntries(e: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  const reader = e.createReader();
  const out: FileSystemEntry[] = [];
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
    if (batch.length === 0) return out;
    out.push(...batch);
  }
}

/** 드롭된 항목을 재귀로 걷어 파일(File·원격 경로)과 만들 폴더를 모은다 — 폴더는 상위부터 */
async function collectDropped(
  entries: DroppedEntry[],
  dir: string,
  files: Array<{ file: File; path: string }>,
  dirs: string[],
): Promise<void> {
  for (const e of entries) {
    const path = dir === '' ? e.name : `${dir}/${e.name}`;
    if (e instanceof File) {
      files.push({ file: e, path });
    } else if (e.isDirectory) {
      dirs.push(path);
      await collectDropped(await dirEntries(e as FileSystemDirectoryEntry), path, files, dirs);
    } else if (e.isFile) {
      files.push({ file: await entryFile(e as FileSystemFileEntry), path });
    }
  }
}

/** 로컬 File 하나를 원격 path 로 — 4MB 조각, 첫 조각이 파일을 새로 만들고 이후는 append */
async function uploadFile(backend: ThinBackend, file: File, path: string, onBytes: (n: number) => void): Promise<void> {
  if (file.size === 0) {
    await backend.writeFile(path, '', undefined, 'base64');
    return;
  }
  for (let off = 0; off < file.size; off += CHUNK) {
    const data = await blobToBase64(file.slice(off, off + CHUNK));
    await backend.writeFile(path, data, undefined, 'base64', off > 0);
    onBytes(Math.min(CHUNK, file.size - off));
  }
}

/**
 * 탐색기 OS 드롭 업로드 — entries 를 원격 dir 아래로. 같은 이름의 최상위 항목이 이미 있으면
 * confirmReplace 로 묻고(취소면 무동작), 승인 시 덮어쓴다. 끝나면 dir 을 리프레시. 진행은 바이트
 */
export async function uploadDropped(
  dir: string,
  entries: DroppedEntry[],
  confirmReplace: (names: string[]) => Promise<boolean>,
): Promise<void> {
  if (entries.length === 0) return;
  if (rejectIfBusy()) return;
  const { backend, files: filesM, workbench: wbM } = ctx();
  const where = dir === '' ? wbM.workbench.workspaceName : dir;
  let dupes: string[];
  try {
    const existing = new Set((await backend.readDir(dir)).map((e) => e.name));
    dupes = entries.map((e) => e.name).filter((n) => existing.has(n));
  } catch (e) {
    notify('error', `Upload failed: ${errText(e)}`);
    return;
  }
  if (dupes.length > 0 && !(await confirmReplace(dupes))) return;
  const label = entries.length === 1 ? `Uploading ${entries[0].name}` : `Uploading ${entries.length} items`;
  const ok = await run(label, async (progress) => {
    const files: Array<{ file: File; path: string }> = [];
    const dirs: string[] = [];
    await collectDropped(entries, dir, files, dirs);
    const total = files.reduce((s, f) => s + f.file.size, 0);
    let done = 0;
    progress(0, total);
    // 폴더는 이미 있을 수 있다 (덮어쓰기 승인) — createDir 은 배타적이라 실패는 무시하고 파일
    // 쓰기가 진짜 오류(권한 등)를 드러내게 둔다
    for (const d of dirs) await backend.createDir(d).catch(() => {});
    for (const f of files) {
      await uploadFile(backend, f.file, f.path, (n) => progress((done += n), total));
    }
  });
  await filesM.refreshDir(dir);
  filesM.invalidateQuickOpen();
  if (ok) notify('info', `Uploaded ${entries.length === 1 ? `'${entries[0].name}'` : `${entries.length} items`} to '${where}'`);
}
