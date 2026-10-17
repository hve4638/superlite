import type { DirEntry } from '../../backend/types';

// 폴더 탭 자세히 보기·아이콘 보기의 표시 서식 — 순수 함수 (Windows 탐색기 열 근사)

/** 수정한 날짜 — 로컬 'YYYY-MM-DD HH:mm'. mtime 없으면 빈 문자열 */
export function fmtDate(ms: number | undefined): string {
  if (ms === undefined) return '';
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 크기 — KB 단위 올림 (Windows 탐색기 동일: 1 byte 도 '1 KB'). 없으면 빈 문자열 */
export function fmtSize(bytes: number | undefined): string {
  if (bytes === undefined) return '';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.ceil(bytes / 1024)).toLocaleString()} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** 유형 — 폴더 / '<EXT> File' / 'File' */
export function typeOf(e: DirEntry): string {
  if (e.kind === 'directory') return 'File folder';
  const dot = e.name.lastIndexOf('.');
  return dot > 0 ? `${e.name.slice(dot + 1).toUpperCase()} File` : 'File';
}

/** 열 수 없는 큰 파일의 안내용 크기 — 소수 둘째 자리 MB (EditorGroupView 안내·FolderPreview 공통) */
export function fmtMB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)}MB`;
}

/** Download 링크의 크기 — 1MB 미만은 소수 둘째 자리 KB, 그 위는 fmtMB (작은 이진 파일이 0.00MB 로 보이지 않게, 사용자 요청 2026-10-17) */
export function fmtDownloadSize(bytes: number): string {
  return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(2)}KB` : fmtMB(bytes);
}
