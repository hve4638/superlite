/**
 * 마크다운 미리보기의 렌더 (ticket markdown-preview) — markdown-it 이 만든 HTML 을 DOM 으로 손봐 본문 HTML 을 낸다:
 * 제목 id(문서 안 #링크), GFM 체크박스, 코드 블록 색(monaco colorize — 편집기와 같은 색), 상대 경로 이미지(data URL).
 * 결과는 MarkdownPreview 가 sandbox iframe 에 넣는다. 문서 안 raw HTML 은 그대로 두고 스크립트는 그쪽 CSP 가 막는다.
 *
 * ponytail: 표·취소선·자동 링크는 markdown-it 기본(GFM 상당), 각주·수식·mermaid 는 범위 밖.
 */
import MarkdownIt from 'markdown-it';
import * as monaco from 'monaco-editor';
import type { ThinBackend } from '../../backend/types';
import { dirOf, mimeOf, resolveRef } from './previewInline';

const md = new MarkdownIt({ html: true, linkify: true });

/** 이미지 하나당 상한 — previewInline 과 같다 */
const MAX_IMAGE = 10 * 1024 * 1024;

/** 상대 경로 이미지의 data URL 묶음 — 미리보기 탭 하나 단위. 입력마다 다시 그리므로 같은 그림을 매번 읽지 않는다.
 *  값이 null 이면 못 읽은 것(원래 경로를 남긴다). 수동 갱신(Reload Preview)이 비운다 */
export type ImageCache = Map<string, Promise<string | null>>;

function readImage(path: string, backend: ThinBackend, cache: ImageCache): Promise<string | null> {
  let p = cache.get(path);
  if (p === undefined) {
    p = backend.readFile(path, { maxBytes: MAX_IMAGE, encoding: 'base64' })
      .then((r) => (r.content === undefined ? null : `data:${mimeOf(path)};base64,${r.content}`))
      .catch(() => null);
    cache.set(path, p);
  }
  return p;
}

/** 코드 블록 정보 문자열(```ts 의 ts) → monaco 언어 id. 모르는 이름이면 null (색 없이 둔다) */
function languageIdOf(info: string): string | null {
  const name = info.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  if (name === '') return null;
  for (const l of monaco.languages.getLanguages()) {
    if (l.id === name || l.aliases?.some((a) => a.toLowerCase() === name) || l.extensions?.includes(`.${name}`)) return l.id;
  }
  return null;
}

/** colorize 결과 — 입력마다 다시 그려도 바뀌지 않은 블록은 다시 칠하지 않는다. 오래된 것부터 버린다 */
const colored = new Map<string, string>();
const COLORED_CAP = 200;

async function colorize(code: string, lang: string): Promise<string> {
  const key = `${lang}\0${code}`;
  const hit = colored.get(key);
  if (hit !== undefined) return hit;
  const html = await monaco.editor.colorize(code, lang, { tabSize: 4 });
  colored.set(key, html);
  if (colored.size > COLORED_CAP) colored.delete(colored.keys().next().value as string);
  return html;
}

/** GitHub 식 제목 슬러그 — 소문자, 글자·숫자·공백·-·_ 만 남기고 공백은 - */
function slugOf(text: string): string {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
}

/** `- [ ] 할 일` 의 첫 글자를 체크박스로 — li 바로 안 글자, 또는 느슨한 목록의 첫 p 안 글자 */
function markTask(li: HTMLLIElement): void {
  let first = li.firstChild;
  if (first?.nodeType === Node.TEXT_NODE && (first.textContent ?? '').trim() === '') first = first.nextSibling;
  if (first instanceof HTMLParagraphElement) first = first.firstChild;
  if (first === null || first.nodeType !== Node.TEXT_NODE) return;
  const m = /^\[([ xX])\]\s/.exec(first.textContent ?? '');
  if (m === null) return;
  first.textContent = (first.textContent ?? '').slice(m[0].length);
  const box = li.ownerDocument.createElement('input');
  // 속성(attribute)으로 — 결과는 innerHTML 로 직렬화되어 프레임에 가므로 property(.checked)는 실리지 않는다
  box.setAttribute('type', 'checkbox');
  box.setAttribute('disabled', '');
  if (m[1] !== ' ') box.setAttribute('checked', '');
  first.parentNode?.insertBefore(box, first);
  li.classList.add('task-list-item');
  li.parentElement?.classList.add('contains-task-list');
}

/** 마크다운 원문 → 본문 HTML. docPath 는 상대 경로 이미지의 기준 */
export async function renderMarkdown(text: string, docPath: string, backend: ThinBackend, images: ImageCache): Promise<string> {
  const doc = new DOMParser().parseFromString(md.render(text), 'text/html');
  const body = doc.body;
  const jobs: Promise<void>[] = [];

  const seen = new Map<string, number>();
  body.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach((h) => {
    if (h.id !== '') return;
    const base = slugOf(h.textContent ?? '');
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    h.id = n === 0 ? base : `${base}-${n}`;
  });

  body.querySelectorAll('li').forEach(markTask);

  body.querySelectorAll('pre > code').forEach((code) => {
    const info = [...code.classList].find((c) => c.startsWith('language-'))?.slice('language-'.length) ?? '';
    const lang = languageIdOf(info);
    if (lang === null) return;
    const src = (code.textContent ?? '').replace(/\n$/, '');
    jobs.push(colorize(src, lang).then((html) => { code.innerHTML = html; }).catch(() => {}));
  });

  const baseDir = dirOf(docPath);
  body.querySelectorAll('img[src]').forEach((img) => {
    const path = resolveRef(baseDir, img.getAttribute('src') ?? '');
    if (path === null) return;
    jobs.push(readImage(path, backend, images).then((url) => { if (url !== null) img.setAttribute('src', url); }));
  });

  await Promise.all(jobs);
  return body.innerHTML;
}
