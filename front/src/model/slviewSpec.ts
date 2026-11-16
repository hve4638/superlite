import { parseAllDocuments } from 'yaml';

// .slview 구성 파일의 해석 (ticket superlite-only-viewer) — `---` 로 나뉜 YAML 문서 하나가 섹션 하나다. 순수 함수라 Node 테스트가
// 직접 부른다 (DOM·백엔드 없음). 경로는 구성 파일이 있는 폴더(dir, 워크스페이스 기준 상대 경로) 기준으로 풀어 워크스페이스 상대
// 경로로 돌려준다

type SlBody =
  | { type: 'file'; path: string; readonly: boolean }
  | { type: 'preview'; path: string }
  | { type: 'web'; url: string }
  | { type: 'terminal'; run: string | null }
  /** 구성 파일 안에 적은 마크다운 글 — card 없이 뷰가 그 자리에 그린다 */
  | { type: 'note'; text: string };

export type SlCell = SlBody & {
  /** 이 파일 안에서 칸을 가리는 열쇠 — 다시 해석해도 같은 칸이면 같은 값 (카드를 다시 만들지 않는다) */
  key: string;
  /** trigger 가 가리킬 이름 (`@` 로 시작) */
  id?: string;
};

/** 저장되면 실행할 명령 — path 는 지켜볼 파일 (target 칸의 파일) */
export interface SlTrigger {
  path: string;
  call: string;
}

/** 높이 값 — `Npx`, `N%` 는 뷰가 보이는 높이에 대한 비율 */
export type SlSize = { px: number } | { pct: number };

export interface SlSection {
  /** 칸들 — pane 이면 좌우로 여럿, 아니면 하나. 해석하지 못한 섹션은 비어 있고 error 가 있다 */
  cells: SlCell[];
  /** 고정 높이 — 없으면 내용 높이를 따른다 (내용 높이를 모르는 칸은 뷰의 기본 높이) */
  height?: SlSize;
  /** 내용 높이를 따를 때의 아래 한도 — 없으면 뷰의 기본값 */
  minHeight?: SlSize;
  /** 내용 높이를 따를 때의 위 한도 — 없으면 100%, null 은 한도 없음 */
  maxHeight?: SlSize | null;
  error?: string;
}

export interface SlSpec {
  sections: SlSection[];
  triggers: SlTrigger[];
}

/** dir 기준 상대 경로를 워크스페이스 상대 경로로 — 워크스페이스 밖으로 나가면 null */
export function resolvePath(dir: string, p: string): string | null {
  if (p.startsWith('/')) return null;
  const out: string[] = dir === '' ? [] : dir.split('/');
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length === 0) return null;
      out.pop();
    } else {
      out.push(seg);
    }
  }
  return out.join('/');
}

const PREVIEWABLE = /\.(html?|md|markdown)$/i;

type Raw = Record<string, unknown>;
const isObj = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);
/** 높이 값 하나 — 실패는 문구를 던진다 */
function size(v: unknown, name: string): SlSize {
  const m = typeof v === 'string' ? /^(\d+(?:\.\d+)?)(px|%)$/.exec(v) : null;
  if (m && Number(m[1]) > 0) return m[2] === '%' ? { pct: Number(m[1]) } : { px: Number(m[1]) };
  throw new Error(`${name} must be a size like 150px or 50% (${String(v)})`);
}
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

export function parseSlview(text: string, dir: string): SlSpec {
  const sections: SlSection[] = [];
  const triggers: SlTrigger[] = [];
  const seen = new Map<string, number>();
  const ids = new Map<string, SlCell>();
  const pending: { raw: unknown; section: SlSection }[] = [];

  /** 칸 하나 — 실패는 문구를 던진다 */
  function cell(raw: Raw): SlCell {
    const type = raw.type;
    let c: SlBody;
    let ident: string;
    if (type === 'file' || type === 'preview') {
      const p = str(raw.path);
      if (p === null) throw new Error(`${type}: path is required`);
      const path = resolvePath(dir, p);
      if (path === null) throw new Error(`${type}: path must stay inside the workspace (${p})`);
      if (type === 'preview' && !PREVIEWABLE.test(path)) throw new Error(`preview: only .html and .md files (${p})`);
      c = type === 'file' ? { type, path, readonly: raw.readonly === true } : { type, path };
      ident = path;
    } else if (type === 'web') {
      const url = str(raw.url);
      if (url === null) throw new Error('web: url is required');
      c = { type, url };
      ident = url;
    } else if (type === 'terminal') {
      const run = str(raw.run);
      c = { type, run };
      ident = run ?? '';
    } else if (type === 'note') {
      if (typeof raw.text !== 'string') throw new Error('note: text is required');
      c = { type, text: raw.text };
      ident = '';
    } else {
      throw new Error(`unknown type: ${String(type)}`);
    }
    const base = `${c.type}:${ident}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    // 같은 파일을 두 번 띄울 수 없다 — 카드 id 가 경로라 한 탭 안에서 겹친다
    if (n > 0 && (c.type === 'file' || c.type === 'preview')) throw new Error(`${c.type}: ${ident} is already shown`);
    // 읽기 전용이 바뀌면 다른 칸으로 친다 — card 를 다시 세워야 편집기가 새 값을 읽는다
    const out = { ...c, key: `${base}#${n}${c.type === 'file' && c.readonly ? ':ro' : ''}` } as SlCell;
    const id = raw.id;
    if (id !== undefined) {
      if (typeof id !== 'string' || !id.startsWith('@')) throw new Error(`id must start with @ (${String(id)})`);
      if (ids.has(id)) throw new Error(`duplicate id: ${id}`);
      ids.set(id, out);
      out.id = id;
    }
    return out;
  }

  for (const doc of parseAllDocuments(text)) {
    // WHY: 닫는 괄호를 줄 맨 앞에 두는 흔한 쓰기(`trigger: [{` … `}]`)를 받는다 — YAML 규격은 블록 안 flow 모음의 이어지는 줄을
    //      들여쓰라고 하지만 PyYAML 등은 받아 주고, 이 해석기도 값은 똑같이 풀어낸 뒤 들여쓰기 오류와 남은 닫는 괄호만 보고한다
    const lax = doc.errors.some((e) => e.code === 'BAD_INDENT' && /^Flow (map|sequence) in block collection/.test(e.message));
    const errors = doc.errors.filter((e) => !(lax && (e.code === 'BAD_INDENT' || (e.code === 'UNEXPECTED_TOKEN' && /flow-(map|seq)-end token/.test(e.message)))));
    if (errors.length > 0) {
      const e = errors[0]!;
      sections.push({ cells: [], error: `line ${e.linePos?.[0].line ?? '?'}: ${e.message.split('\n')[0]}` });
      continue;
    }
    const raw: unknown = doc.toJS();
    if (raw === null || raw === undefined) continue; // `---` 사이가 빈 문서
    const section: SlSection = { cells: [] };
    sections.push(section);
    try {
      if (!isObj(raw)) throw new Error('a section must be a mapping');
      if (raw.height !== undefined) section.height = size(raw.height, 'height');
      if (raw['min-height'] !== undefined) section.minHeight = size(raw['min-height'], 'min-height');
      if (raw['max-height'] !== undefined) section.maxHeight = raw['max-height'] === null ? null : size(raw['max-height'], 'max-height');
      if (raw.type === 'pane') {
        if (!Array.isArray(raw.pane) || raw.pane.length === 0) throw new Error('pane: a list of cells is required');
        section.cells = raw.pane.map((p: unknown) => {
          if (!isObj(p)) throw new Error('pane: each cell must be a mapping');
          if (p.type === 'pane') throw new Error('pane cannot be nested');
          return cell(p);
        });
      } else {
        section.cells = [cell(raw)];
      }
      pending.push({ raw: raw.trigger, section });
    } catch (e) {
      section.cells = [];
      section.error = e instanceof Error ? e.message : String(e);
    }
  }

  // trigger 는 id 를 다 모은 뒤 — 다른 섹션의 칸도 가리킬 수 있다
  for (const { raw, section } of pending) {
    if (raw === undefined) continue;
    try {
      if (!Array.isArray(raw)) throw new Error('trigger must be a list');
      for (const t of raw as unknown[]) {
        if (!isObj(t)) throw new Error('trigger: each entry must be a mapping');
        if (t.when !== 'edit') throw new Error(`trigger: unknown when (${String(t.when)})`);
        const call = str(t.call);
        if (call === null) throw new Error('trigger: call is required');
        // target 이 없으면 칸이 하나뿐인 섹션의 그 칸
        const target = t.target === undefined ? (section.cells.length === 1 ? section.cells[0] : undefined) : ids.get(String(t.target));
        if (target === undefined) throw new Error(t.target === undefined ? 'trigger: target is required' : `trigger: no cell with id ${String(t.target)}`);
        if (target.type !== 'file') throw new Error('trigger: target must be a file cell');
        triggers.push({ path: target.path, call });
      }
    } catch (e) {
      section.error = e instanceof Error ? e.message : String(e);
    }
  }
  return { sections, triggers };
}
