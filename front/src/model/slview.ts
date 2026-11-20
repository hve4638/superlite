import { reactive } from '@vue/reactivity';
import type { ThinBackend } from '../backend/types';
import { tabIdOf, tabNameOf, urlTabName, type Card, type DeckTab, type createEditors } from './editors';
import type { createTerminals } from './terminal';
import { errText } from './notifications';
import { parseSlview, type SlCell, type SlSpec } from './slviewSpec';

// .slview 덱 (ticket superlite-only-viewer) — 구성 파일이 정한 화면들을 덱의 card 로 세우고 파일이 바뀌면 맞춘다. card 로 두는 까닭은
// 저장·미저장 확인·터미널 정리가 덱의 것을 그대로 타기 때문이다. 화면 배치는 SlviewView 가 state 의 spec 을 읽어 그린다

/** trigger 명령 한 번의 실행 — 성공하면 목록에서 빠지고 실패는 사용자가 닫을 때까지 남는다 */
export interface SlRun {
  call: string;
  state: 'running' | 'failed';
  /** 실패했을 때 출력의 끝부분 */
  output: string;
  /** 도는 중에 다시 저장됐다 — 끝나면 한 번 더 */
  again: boolean;
}

export interface SlviewState {
  /** 해석한 구성 — 아직 읽지 못했으면 null */
  spec: SlSpec | null;
  /** 구성 파일을 읽지 못한 사유 */
  error: string | null;
  /** 칸 열쇠(SlCell.key) → 그 칸의 card id. 없는 칸은 card 가 없다 (제한된 모드의 터미널·끝난 터미널) */
  cards: Record<string, string>;
  /** 제한된 모드 — 구성 파일에 trigger 나 터미널이 있고 사용자가 아직 일반 모드로 바꾸지 않았다 */
  restricted: boolean;
  runs: SlRun[];
}

const TRUST_KEY = 'superlite.slviewTrusted';
function loadTrusted(): Set<string> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(TRUST_KEY) ?? '[]');
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

const dirOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
/** 터미널 출력에서 제어열을 걷고 끝 20줄 */
function tailOf(out: string): string {
  const text = out.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-_]|\r/g, '');
  return text.split('\n').filter((l) => l.trim() !== '').slice(-20).join('\n');
}

export function createSlviews(
  backend: ThinBackend, editorsM: ReturnType<typeof createEditors>, termsM: ReturnType<typeof createTerminals>, root: string | null,
) {
  const states = reactive(new Map<string, SlviewState>());
  /** 도는 trigger 명령의 터미널 id → 그 덱 — fileOfTerm 이 요청자를 구성 파일로 잇는다 */
  const runTerms = new Map<number, DeckTab>();
  const queues = new Map<string, Promise<void>>();
  const trustKey = (path: string) => `${root ?? ''}\n${path}`;

  let rootPathP: Promise<string> | null = null;
  /** 구성 파일이 있는 폴더의 절대 경로 — 터미널·trigger 명령의 작업 폴더 */
  async function cwdOf(path: string): Promise<string> {
    rootPathP ??= backend.workspace().then((w) => w.rootPath);
    const dir = dirOf(path);
    const rootPath = (await rootPathP).replace(/\/$/, '');
    return dir === '' ? rootPath : `${rootPath}/${dir}`;
  }

  function stateOf(deck: DeckTab): SlviewState {
    let st = states.get(deck.id);
    if (!st) {
      states.set(deck.id, { spec: null, error: null, cards: {}, restricted: false, runs: [] });
      st = states.get(deck.id)!;
    }
    return st;
  }

  /** 열려 있는 .slview 덱 전부 */
  function decks(): { groupId: number; deck: DeckTab }[] {
    return editorsM.editors.groups.flatMap((g) => g.tabs.filter((t): t is DeckTab => t.kind === 'deck' && t.slview !== undefined).map((deck) => ({ groupId: g.id, deck })));
  }

  /** 구성 파일을 다시 해석해 덱의 card 를 맞춘다 — SlviewView 가 마운트·구성 파일 저장분 변경·터미널 다시 시작에 부른다. 같은 덱의
   *  맞추기는 줄 세워 겹치지 않는다 */
  function sync(deckId: string): Promise<void> {
    const next = (queues.get(deckId) ?? Promise.resolve()).then(() => doSync(deckId)).catch((e: unknown) => console.warn(`slview 맞추기 실패: ${errText(e)}`));
    queues.set(deckId, next);
    return next;
  }

  async function doSync(deckId: string): Promise<void> {
    // 닫힌 덱의 상태를 치운다
    const open = decks();
    for (const id of [...states.keys()]) {
      if (!open.some((o) => o.deck.id === id)) {
        states.delete(id);
        queues.delete(id);
      }
    }
    const found = open.find((o) => o.deck.id === deckId);
    if (!found) return;
    const { groupId, deck } = found;
    const path = deck.slview!;
    const st = stateOf(deck);
    let text: string;
    let cwd: string;
    try {
      const doc = editorsM.editors.docs.get(path) ?? (await editorsM.ensureDoc(path));
      if (doc.unopenable !== undefined) throw new Error('not a text file');
      text = doc.savedContent;
      cwd = await cwdOf(path);
    } catch (e) {
      st.error = errText(e);
      return;
    }
    if (!decks().some((o) => o.deck === deck)) return; // 읽는 사이 닫혔다
    st.error = null;
    const spec = parseSlview(text, dirOf(path));
    const cells = spec.sections.flatMap((s) => s.cells);
    // 터미널은 시작 명령이 없어도 센다 — 제한된 모드는 보기만 되고 실행·호출은 아무것도 일어나지 않는다 (사용자 결정 2026-11-16)
    const hasCommands = spec.triggers.length > 0 || cells.some((c) => c.type === 'terminal');
    st.restricted = hasCommands && !loadTrusted().has(trustKey(path));
    st.spec = spec;

    // 제한된 모드에서는 터미널을 띄우지 않는다
    const want = new Map<string, SlCell>();
    for (const c of cells) if (c.type !== 'note' && !(st.restricted && c.type === 'terminal')) want.set(c.key, c);

    const has = (id: string) => deck.cards.tabs.some((c) => c.id === id);
    for (const [key, cardId] of Object.entries(st.cards)) {
      if (want.has(key) && has(cardId)) continue;
      delete st.cards[key];
    }
    // 구성에 없는 card 는 닫는다. 파일 card 는 닫기 확인을 거친다 — 미저장 편집이 있는 칸을 구성에서 뺐을 때 버퍼를 말없이 버리지 않게
    const kept = new Set(Object.values(st.cards));
    for (const c of [...deck.cards.tabs]) {
      if (!kept.has(c.id)) editorsM.closeCard(groupId, deck.id, c.id, c.kind !== 'file');
    }
    for (const [key, c] of want) {
      if (st.cards[key] !== undefined) continue;
      if (c.type === 'terminal') {
        const inst = termsM.createPlainCard({ host: deck.id, groupId, quiet: true }, { cwd, ...(c.run !== null ? { run: c.run } : {}) });
        st.cards[key] = `terminal:${inst.id}`;
        continue;
      }
      let card: Card;
      if (c.type === 'file') {
        const doc = editorsM.editors.docs.get(c.path);
        card = {
          kind: 'file', id: tabIdOf('file', c.path), path: c.path, name: tabNameOf('file', c.path),
          dirty: doc !== undefined && doc.content !== doc.savedContent, preview: false, ...(c.readonly ? { readOnly: true } : {}),
        };
      } else if (c.type === 'preview') {
        card = { kind: 'preview', id: tabIdOf('preview', c.path), path: c.path, name: tabNameOf('preview', c.path), dirty: false, preview: false };
      } else if (c.type === 'web') {
        card = { kind: 'url', id: `url:${Math.random().toString(36).slice(2, 10)}`, path: '', name: urlTabName(c.url), dirty: false, preview: false, url: c.url };
      } else {
        continue;
      }
      // 닫기 확인에서 취소된 옛 card 가 같은 id 로 남아 있으면 그것을 그 칸으로 쓴다
      if (has(card.id) || editorsM.addCard(deck.id, card, { groupId, quiet: true })) st.cards[key] = card.id;
    }
  }

  /** 일반 모드로 — 이 구성 파일의 명령을 실행해도 된다고 기억한다. 한 번 바꾸면 파일 내용이 바뀌어도 돌아가지 않는다 (사용자 결정
   *  2026-11-15). 기억은 이 브라우저·앱의 localStorage */
  function trust(deck: DeckTab): Promise<void> {
    const set = loadTrusted();
    set.add(trustKey(deck.slview!));
    localStorage.setItem(TRUST_KEY, JSON.stringify([...set]));
    return sync(deck.id);
  }

  // trigger — 지켜보는 파일이 저장되면 그 명령을 구성 파일의 폴더에서 실행한다. 제한된 모드의 덱은 실행하지 않는다
  editorsM.onDocSaved((path) => {
    for (const { deck } of decks()) {
      const st = states.get(deck.id);
      if (!st?.spec || st.restricted) continue;
      for (const t of st.spec.triggers) if (t.path === path) void run(deck, st, t.call);
    }
  });

  /** 화면에 보이지 않는 명령 터미널에서 실행한다 (와이어 v55 command) — 출력의 끝과 종료 코드를 얻는다 */
  async function run(deck: DeckTab, st: SlviewState, call: string): Promise<void> {
    const running = st.runs.find((r) => r.call === call && r.state === 'running');
    if (running) {
      running.again = true;
      return;
    }
    st.runs = st.runs.filter((r) => r.call !== call);
    st.runs.push({ call, state: 'running', output: '', again: false });
    const r = st.runs[st.runs.length - 1]!;
    let cwd: string;
    try {
      cwd = await cwdOf(deck.slview!);
    } catch (e) {
      r.state = 'failed';
      r.output = errText(e);
      return;
    }
    const session = backend.createTerminal(200, 50, undefined, cwd, undefined, true, call);
    runTerms.set(session.id, deck);
    let out = '';
    session.onData((d, done) => {
      out = (out + d).slice(-20000);
      done?.();
    });
    session.onExit((code) => {
      session.dispose();
      runTerms.delete(session.id);
      if (code === 0) st.runs = st.runs.filter((x) => x !== r);
      else {
        r.state = 'failed';
        r.output = tailOf(out) || (code === null ? 'failed to start' : `exit ${code}`);
      }
      if (r.again && states.get(deck.id) === st && !st.restricted) void run(deck, st, call);
    });
  }

  /** 끝난 명령 터미널 칸을 다시 실행한다 — 그 card 를 닫고 맞추기가 새로 세운다 */
  function rerun(groupId: number, deck: DeckTab, key: string): Promise<void> {
    const id = states.get(deck.id)?.cards[key];
    if (id !== undefined) editorsM.closeCard(groupId, deck.id, id, true);
    return sync(deck.id);
  }

  function dismissRun(deck: DeckTab, run: SlRun): void {
    const st = states.get(deck.id);
    if (st) st.runs = st.runs.filter((r) => r !== run);
  }

  /** 그 터미널(데몬의 term id)을 띄운 구성 파일의 절대 경로 — 터미널 칸이거나 trigger 실행이면. 아니면 null. 창 요청의 허용 판정
   *  (model/requestGate)이 요청이 온 자리를 정하는 데 쓴다: trigger 의 요청도 그 파일의 요청이다 (사용자 결정 2026-11-17) */
  async function fileOfTerm(term: number): Promise<string | null> {
    let deck = runTerms.get(term);
    if (deck === undefined) {
      const inst = termsM.terminals.list.find((t) => t.session.id === term && t.tmux === undefined);
      if (inst !== undefined) deck = decks().find((o) => Object.values(states.get(o.deck.id)?.cards ?? {}).includes(`terminal:${inst.id}`))?.deck;
    }
    if (deck === undefined) return null;
    const path = deck.slview!;
    return `${await cwdOf(path)}/${path.slice(path.lastIndexOf('/') + 1)}`;
  }

  return { stateOf, sync, trust, rerun, dismissRun, fileOfTerm };
}
