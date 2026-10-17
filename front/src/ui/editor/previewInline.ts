/**
 * HTML 프리뷰의 상대 경로 리소스 인라인 (ticket html-preview-relative-assets) — srcdoc 문서에는 기준 URL 이
 * 없어 `images/x.png` 가 앱 페이지 주소로 풀린다. 그리기 전에 문서를 파싱해 상대 경로를 readFile 로 읽어
 * 이진은 data URL, css·js 는 텍스트로 문서 안에 넣는다.
 *
 * WHY: relay 서빙 + base href 를 두지 않는 이유 — sandbox iframe 에서 나가는 서브리소스 요청은 교차 사이트로
 *      분류되어 인증 쿠키가 실리지 않는다 (Chrome 실측 2026-09-15, WebView2 실기도 같음 —
 *      docs/report/url-tab-samesite-auth.md). 쿠키 대신 경로에 열쇠를 심는 설계는 서빙 끝점과 원격 세션용
 *      데몬 중계까지 필요해 별건이다 (ticket html-live-server). blob URL 은 opaque origin 에서 아예 로드되지
 *      않아(같은 실측) data URL 을 쓴다.
 *
 * ponytail: 문서 스크립트가 실행 중에 만드는 요청(fetch·동적 img)은 잡지 못한다 — 그런 문서는 실서빙 경로
 * (ticket html-live-server)가 맡는다. css @import·style 속성의 url()·module script 의 상대 import 도 범위 밖이고,
 * `/` 로 시작하는 경로는 건드리지 않는다 (로컬 문서에 사이트 루트가 정의되지 않았다). 인라인한 script 는
 * defer·async 의 실행 순서를 잃는다.
 */
import type { ThinBackend } from '../../backend/types';

/** 파일 하나당 상한 — 넘으면 원래 경로를 남긴다 (그림 하나가 깨지는 편이 문서 전체가 무거워지는 것보다 낫다) */
const MAX_FILE = 10 * 1024 * 1024;
/** 문서 하나에 실어 넣는 총량 상한 — 그림이 많은 문서가 프레임을 밀어내지 않게. 넘으면 남은 것은 경로로 둔다 */
const MAX_TOTAL = 64 * 1024 * 1024;

/**
 * data URL 에 실을 mime — 문서가 참조하는 리소스 기준이다.
 * WHY: model/editors 의 imageMime 을 쓰지 않는다 — 그쪽은 "이미지 뷰어로 열 확장자"(svg 는 VS Code 파리티로
 *      텍스트라 일부러 제외)라는 다른 판단이고, 여기는 폰트·미디어까지 실어야 한다. 끌어오면 부팅 순서에
 *      얽힌 model 그래프가 따라와 이 모듈만 떼어 검증할 수도 없다
 */
const MIMES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif', svg: 'image/svg+xml',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  mp4: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4',
};

export function mimeOf(path: string): string {
  const dot = path.lastIndexOf('.');
  const ext = dot > 0 ? path.slice(dot + 1).toLowerCase() : '';
  return MIMES[ext] ?? 'application/octet-stream';
}

/** 경로가 있는 폴더 — 와이어 경로 규약대로 구분자는 '/' */
export function dirOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

/**
 * 문서(또는 css) 기준 참조를 읽을 경로로. 인라인 대상이 아니면 null — 스킴 붙은 절대 URL·프로토콜 상대(`//`)·
 * 앵커·빈 값, 그리고 `/` 로 시작하는 경로. 쿼리·앵커는 떼고 퍼센트 인코딩은 푼다 (한글 파일명 등)
 */
export function resolveRef(baseDir: string, ref: string): string | null {
  const raw = ref.trim();
  if (raw === '' || raw.startsWith('#') || raw.startsWith('/')) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return null;
  const clean = raw.split('#')[0].split('?')[0];
  if (clean === '') return null;
  let rel: string;
  try {
    rel = decodeURIComponent(clean);
  } catch {
    rel = clean; // 인코딩이 깨진 참조는 원문 그대로 시도
  }
  const parts = baseDir === '' ? [] : baseDir.split('/');
  for (const seg of rel.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (parts.length === 0) return null; // 기준 위로는 올라가지 않는다
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  return parts.length === 0 ? null : parts.join('/');
}

interface Reader {
  /** base64 본문 — 못 읽거나 상한을 넘으면 null */
  bin(path: string): Promise<string | null>;
  /** 텍스트 본문 — 이진·크기 초과(unopenable)도 null */
  text(path: string): Promise<string | null>;
}

/** 같은 경로를 두 번 읽지 않는 읽기 묶음 — 총량도 여기서 센다 (문서 하나 단위) */
function makeReader(backend: ThinBackend): Reader {
  const cache = new Map<string, Promise<string | null>>();
  let total = 0;
  const read = (path: string, base64: boolean): Promise<string | null> => {
    const key = `${base64 ? 'b' : 't'}:${path}`;
    let p = cache.get(key);
    if (p === undefined) {
      p = (async () => {
        if (total >= MAX_TOTAL) return null;
        try {
          const opts = base64 ? { maxBytes: MAX_FILE, encoding: 'base64' as const } : { maxBytes: MAX_FILE };
          const r = await backend.readFile(path, opts);
          if (r.content === undefined) return null; // unopenable — 크기 초과·이진(텍스트로 읽은 경우)
          total += r.content.length;
          return r.content;
        } catch {
          return null; // 없는 파일·권한 — 원래 경로를 남긴다
        }
      })();
      cache.set(key, p);
    }
    return p;
  };
  return { bin: (p) => read(p, true), text: (p) => read(p, false) };
}

const URL_RE = /url\(\s*(["']?)([^"')]+)\1\s*\)/gi;

/** css 안의 url() 을 data URL 로 — 기준은 그 css 가 있는 폴더다 (문서 폴더가 아니다) */
async function inlineCssUrls(css: string, baseDir: string, reader: Reader): Promise<string> {
  /** 참조 원문 → 바꿀 data URL. 값이 '' 면 읽기 실패로 원문을 남긴다는 뜻 */
  const done = new Map<string, string>();
  const jobs: Promise<void>[] = [];
  for (const m of css.matchAll(URL_RE)) {
    const ref = m[2];
    if (done.has(ref)) continue;
    const path = resolveRef(baseDir, ref);
    if (path === null) continue;
    done.set(ref, '');
    jobs.push(reader.bin(path).then((b64) => {
      if (b64 !== null) done.set(ref, `data:${mimeOf(path)};base64,${b64}`);
    }));
  }
  if (jobs.length === 0) return css;
  await Promise.all(jobs);
  return css.replace(URL_RE, (whole, _quote, ref: string) => {
    const url = done.get(ref);
    return url === undefined || url === '' ? whole : `url("${url}")`;
  });
}

/**
 * 문서의 상대 경로 리소스를 인라인한 HTML. docPath 는 그 문서의 경로(상대 경로 해석 기준),
 * 실패한 리소스는 원래 경로가 남는다 — 그 리소스만 종전처럼 깨진다
 */
export async function inlineRelativeAssets(html: string, docPath: string, backend: ThinBackend): Promise<string> {
  const baseDir = dirOf(docPath);
  const reader = makeReader(backend);
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const jobs: Promise<void>[] = [];

  const toDataUrl = (el: Element, attr: string): void => {
    const ref = el.getAttribute(attr);
    if (ref === null) return;
    const path = resolveRef(baseDir, ref);
    if (path === null) return;
    jobs.push(reader.bin(path).then((b64) => {
      if (b64 !== null) el.setAttribute(attr, `data:${mimeOf(path)};base64,${b64}`);
    }));
  };

  doc.querySelectorAll('img[src], source[src], audio[src], video[src], embed[src]').forEach((el) => toDataUrl(el, 'src'));
  doc.querySelectorAll('video[poster]').forEach((el) => toDataUrl(el, 'poster'));

  // srcset 은 src 와 같이 바꿔야 한다 — 남겨 두면 브라우저가 그쪽 후보를 골라 바꾼 src 가 무시된다.
  // ponytail: URL 에 콤마가 든 후보는 다루지 않는다
  doc.querySelectorAll('img[srcset], source[srcset]').forEach((el) => {
    const raw = el.getAttribute('srcset');
    if (raw === null) return;
    const items = raw.split(',');
    const out = [...items];
    const sub: Promise<void>[] = [];
    items.forEach((item, i) => {
      const m = /^(\s*)(\S+)([\s\S]*)$/.exec(item);
      if (m === null) return;
      const path = resolveRef(baseDir, m[2]);
      if (path === null) return;
      sub.push(reader.bin(path).then((b64) => {
        if (b64 !== null) out[i] = `${m[1]}data:${mimeOf(path)};base64,${b64}${m[3]}`;
      }));
    });
    if (sub.length === 0) return;
    jobs.push(Promise.all(sub).then(() => { el.setAttribute('srcset', out.join(',')); }));
  });

  // 스타일시트는 data URL 이 아니라 <style> 로 갈아 넣는다 — data URL 로 두면 그 css 안 상대 url() 의 기준이 사라진다.
  // 아래 style 수집은 동기라 여기서 새로 만드는 <style>(이미 인라인을 거친 것)을 다시 훑지 않는다
  doc.querySelectorAll('link[rel~="stylesheet"][href]').forEach((el) => {
    const ref = el.getAttribute('href');
    if (ref === null) return;
    const path = resolveRef(baseDir, ref);
    if (path === null) return;
    jobs.push(reader.text(path).then(async (css) => {
      if (css === null) return;
      const style = doc.createElement('style');
      style.textContent = await inlineCssUrls(css, dirOf(path), reader);
      const media = el.getAttribute('media');
      if (media !== null) style.setAttribute('media', media);
      el.replaceWith(style);
    }));
  });

  doc.querySelectorAll('style').forEach((el) => {
    const css = el.textContent;
    if (css === null || css === '') return;
    jobs.push(inlineCssUrls(css, baseDir, reader).then((out) => { el.textContent = out; }));
  });

  // script 는 본문을 태그 안에 넣는다 — data URL 스크립트는 sandbox·CSP 에 막힐 수 있고, 인라인 스크립트는
  // 스크롤 보존 스크립트로 이미 통하는 것이 확인된 통로다. 본문의 `</script` 는 문서를 끊으므로 이스케이프한다
  doc.querySelectorAll('script[src]').forEach((el) => {
    if (el.getAttribute('type') === 'module') return; // 인라인하면 상대 import 가 다시 깨진다 — 범위 밖
    const ref = el.getAttribute('src');
    if (ref === null) return;
    const path = resolveRef(baseDir, ref);
    if (path === null) return;
    jobs.push(reader.text(path).then((js) => {
      if (js === null) return;
      el.removeAttribute('src');
      el.textContent = js.replace(/<\/script/gi, '<\\/script');
    }));
  });

  if (jobs.length === 0) return html; // 바꿀 것이 없으면 원문 그대로 (파서를 거친 재직렬화도 하지 않는다)
  await Promise.all(jobs);
  const dt = doc.doctype;
  return (dt === null ? '' : `<!DOCTYPE ${dt.name}>\n`) + doc.documentElement.outerHTML;
}
