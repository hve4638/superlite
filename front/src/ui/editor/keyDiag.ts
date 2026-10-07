/**
 * 임시 진단 (ticket monaco-keyboard-dead) — Windows 실기에서 모나코 키 입력이 통째로 죽는 상태(타이핑·방향키·Ctrl+A
 * 무반응, 클릭 커서 이동·Ctrl+V 는 됨, 다른 창·탭에 갔다 오면 풀림)의 진입·탈출 순간을 잡는다.
 *
 * 평소에는 최근 키·포커스·편집기 생성/폐기 이벤트를 메모리 링에만 둔다. 편집기를 향한 keydown 이 효과(커서·선택·내용·
 * 조합 변화) 없이 잇따르면 DEAD, 다시 효과가 나면 RECOVERED 로 보고 그 링과 상태 스냅샷을 imeDiag(→ ime-diag.log)
 * 에 남긴다. DEAD 동안의 이벤트는 바로바로 남긴다. 키 값은 남기지 않는다 (수식 없는 글자는 'char').
 * 스냅샷은 Monaco 내부(포커스 추적기·EditContext·전역 IME 플래그)를 읽는다 — 0.56 기준, 바뀌면 '?' 로 나온다.
 * 원인 확정 뒤 지운다.
 */
import { editor as monacoEditor, type IDisposable } from 'monaco-editor';
import { IME } from 'monaco-editor/base/common/ime';
import { NativeEditContextRegistry } from 'monaco-editor/editor/browser/controller/editContext/native/nativeEditContextRegistry';
import { pushImeDiag } from '../../model/terminal';
import { imeProbe } from '../../model/window';

type Ed = monacoEditor.ICodeEditor;

/** 추적 중인 편집기 → 마지막 효과 시각(performance.now) */
const tracked = new Map<Ed, { last: number }>();
/** 최근 이벤트 — 키와 그 밖(포커스·생성/폐기)을 따로 둔다: 키가 많아도 진입 계기(탭 전환 등)가 밀려나지 않게 */
const keyRing: [number, string][] = [];
const otherRing: [number, string][] = [];
let dead = false;
/** 효과 없이 잇따른 키 수·그중 글자 수 */
let misses = 0;
let missChars = 0;
/** 마지막 mousedown 이 편집기 안이었으면 그 편집기 — 포커스가 body 로 빠진 채 친 키도 그 편집기 몫으로 본다 */
let pointerEd: Ed | null = null;
/** window bubble 단계까지 올라온 keydown */
const bubbled = new WeakSet<Event>();

const now = (): string => new Date().toISOString().slice(11, 23);

function note(ring: [number, string][], cap: number, line: string): void {
  const l = `${now()} ${line}`;
  ring.push([performance.now(), l]);
  if (ring.length > cap) ring.shift();
  if (dead) pushImeDiag(`  ${l}`);
}
const noteKey = (line: string): void => note(keyRing, 24, line);
const noteOther = (line: string): void => note(otherRing, 40, line);

function edId(ed: Ed): string {
  return ed.getId().split(':').pop() ?? '?';
}
function edOf(el: EventTarget | null): Ed | null {
  if (!(el instanceof Node)) return null;
  for (const ed of tracked.keys()) if (ed.getContainerDomNode().contains(el)) return ed;
  return null;
}
function desc(el: EventTarget | null): string {
  if (el === null) return 'null';
  if (el === window) return 'window';
  if (!(el instanceof Element)) return String(el);
  if (el === document.body) return 'body';
  const cls = typeof el.className === 'string' && el.className ? `.${el.className.split(' ')[0]}` : '';
  const ed = edOf(el);
  return `${el.tagName.toLowerCase()}${cls}${ed ? `@ed${edId(ed)}` : ''}`;
}
function keyClass(e: KeyboardEvent): string {
  const mods = `${e.ctrlKey ? 'C' : ''}${e.altKey ? 'A' : ''}${e.shiftKey ? 'S' : ''}${e.metaKey ? 'M' : ''}`;
  const k = e.key.length === 1 ? (e.ctrlKey || e.metaKey || e.altKey ? e.key.toLowerCase() : 'char') : e.key;
  return `${mods ? `${mods}+` : ''}${k}/${e.keyCode}${e.isComposing ? '/comp' : ''}`;
}
/** 편집 가능한 편집기에서 반드시 무언가를 바꾸는 키인가 — 글자·조합(Process)·이동·지우기·Ctrl+A */
function expectsEffect(e: KeyboardEvent): 'char' | 'other' | null {
  if (e.ctrlKey || e.metaKey) return !e.altKey && e.key.toLowerCase() === 'a' ? 'other' : null;
  if (e.altKey) return null;
  if (e.key.length === 1 || e.key === 'Process') return 'char';
  return ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Backspace', 'Enter', 'Delete', 'Home', 'End'].includes(e.key) ? 'other' : null;
}

/** 편집기 안의 다른 입력창(찾기·이름 바꾸기 위젯 등) — 편집기 본문에 효과가 없는 게 정상이라 판정에서 뺀다 */
function inWidget(el: EventTarget | null): boolean {
  if (!(el instanceof Element)) return false;
  if (el.matches('.native-edit-context, .ime-text-area, textarea.inputarea')) return false;
  return el.matches('input, textarea, [contenteditable]') || el.closest('.overlayWidgets, .find-widget') !== null;
}

function snapshot(ed: Ed | null): string {
  const a = document.activeElement;
  const parts = [`hasFocus=${document.hasFocus()}`, `vis=${document.visibilityState}`, `ae=${desc(a)}`, `IME.enabled=${IME.enabled}`];
  if (ed) {
    parts.push(
      `ed${edId(ed)} textFocus=${ed.hasTextFocus()} widgetFocus=${ed.hasWidgetFocus()} ro=${ed.getOption(monacoEditor.EditorOption.readOnly)} editContext=${ed.getOption(monacoEditor.EditorOption.effectiveEditContext)}`,
    );
    try {
      // NativeEditContext 내부 (monaco 0.56) — textarea 방식이면 등록이 없다
      const nec = NativeEditContextRegistry.get(ed.getId()) as unknown as
        | { _focusTracker?: { _isFocused?: boolean; _isPaused?: boolean }; _editContext?: unknown; domNode?: { domNode: HTMLElement & { editContext?: unknown } }; _imeTextArea?: { domNode: HTMLElement } }
        | undefined;
      if (nec) {
        const dn = nec.domNode?.domNode;
        parts.push(
          `tracker=${nec._focusTracker?._isFocused ?? '?'}/${nec._focusTracker?._isPaused ? 'paused' : 'run'} ecAttached=${dn ? dn.editContext === nec._editContext : '?'} aeIsEc=${dn === a} aeIsImeTA=${nec._imeTextArea?.domNode === a}`,
        );
      } else parts.push('nec=none');
    } catch (err) {
      parts.push(`nec=? ${String(err)}`);
    }
  }
  parts.push(`editors=[${[...tracked.keys()].map((x) => `${edId(x)}${x.getContainerDomNode().offsetParent === null ? 'h' : ''}`).join(',')}]`);
  return parts.join(' ');
}

function flush(title: string, ed: Ed | null): void {
  pushImeDiag(`==== ${title} ${now()} ====`);
  pushImeDiag(`  state ${snapshot(ed)}`);
  for (const [, l] of [...otherRing, ...keyRing].sort((x, y) => x[0] - y[0])) pushImeDiag(`  ${l}`);
  void imeProbe().then((p) => p !== null && pushImeDiag(`  native ${p}`));
}

function onEffect(ed: Ed): void {
  misses = 0;
  missChars = 0;
  if (!dead) return;
  // 탈출 — 스냅샷부터 찍고(복구 직후 상태) 끈다. DEAD 동안의 이벤트는 이미 바로바로 남겼다
  pushImeDiag(`==== EDITOR KEYS RECOVERED ${now()} ====`);
  pushImeDiag(`  state ${snapshot(ed)}`);
  void imeProbe().then((p) => p !== null && pushImeDiag(`  native ${p}`));
  dead = false;
}
function onMiss(ed: Ed, kind: 'char' | 'other'): void {
  misses++;
  if (kind === 'char') missChars++;
  if (dead || misses < 3 || missChars === 0) return;
  flush('EDITOR KEYS DEAD', ed);
  dead = true;
}

let installed = false;
function install(): void {
  if (installed) return;
  installed = true;
  window.addEventListener('keydown', (e) => {
    if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;
    const target = e.target;
    const inEd = edOf(target);
    // 포커스가 body 로 빠진 채 친 키 — 마지막으로 누른 곳이 편집기면 그 편집기 몫
    const ed = inEd ?? (target === document.body ? pointerEd : null);
    const at = performance.now();
    // 처리 뒤 상태(preventDefault·bubble 도달)를 읽으려고 한 틱 미룬다
    setTimeout(() => {
      noteKey(`kd ${keyClass(e)} t=${desc(target)} dp=${e.defaultPrevented ? 1 : 0} bub=${bubbled.has(e) ? 1 : 0}${ed && !inEd ? ` via-pointer@ed${edId(ed)}` : ''}`);
    }, 0);
    const kind = expectsEffect(e);
    if (!ed || !kind || ed.getOption(monacoEditor.EditorOption.readOnly) || inWidget(target)) return;
    setTimeout(() => {
      const st = tracked.get(ed);
      if (!st) return;
      if (st.last >= at) onEffect(ed);
      else onMiss(ed, kind);
    }, 300);
  }, true);
  window.addEventListener('keydown', (e) => bubbled.add(e));
  window.addEventListener('beforeinput', (e) => { if (edOf(e.target)) noteKey(`bi ${e.inputType} t=${desc(e.target)}`); }, true);
  window.addEventListener('paste', (e) => noteKey(`paste t=${desc(e.target)}`), true);
  window.addEventListener('mousedown', (e) => {
    pointerEd = edOf(e.target);
    noteOther(`md t=${desc(e.target)}`);
  }, true);
  window.addEventListener('focusin', (e) => noteOther(`fin ${desc(e.target)} from=${desc(e.relatedTarget)}`), true);
  window.addEventListener('focusout', (e) => noteOther(`fout ${desc(e.target)} to=${desc(e.relatedTarget)}`), true);
  window.addEventListener('focus', (e) => { if (e.target === window) noteOther(`wfocus ae=${desc(document.activeElement)}`); });
  window.addEventListener('blur', (e) => { if (e.target === window) noteOther(`wblur ae=${desc(document.activeElement)}`); });
  document.addEventListener('visibilitychange', () => noteOther(`vis ${document.visibilityState}`));
  IME.onDidChange(() => noteOther(`IME.enabled=${IME.enabled}`));
}

/** 편집기 하나를 추적에 넣는다 — MonacoHost 가 만들 때 부르고 dispose 를 언마운트에 */
export function trackEditorKeys(ed: Ed, label: string): IDisposable {
  install();
  const st = { last: 0 };
  tracked.set(ed, st);
  const bump = () => {
    st.last = performance.now();
  };
  const subs: IDisposable[] = [
    ed.onDidChangeCursorSelection(bump),
    ed.onDidChangeModelContent(bump),
    ed.onDidCompositionStart(() => {
      bump();
      noteKey(`cs @ed${edId(ed)}`);
    }),
    ed.onDidCompositionEnd(() => {
      bump();
      noteKey(`ce @ed${edId(ed)}`);
    }),
    ed.onDidChangeModel((e) => noteOther(`model @ed${edId(ed)} ${e.newModelUrl?.path ?? 'null'}`)),
    ed.onDidFocusEditorText(() => noteOther(`edfocus @ed${edId(ed)}`)),
    ed.onDidBlurEditorText(() => noteOther(`edblur @ed${edId(ed)}`)),
  ];
  noteOther(`ed+ ${edId(ed)} ${label}`);
  return {
    dispose: () => {
      noteOther(`ed- ${edId(ed)} ${label} hadTextFocus=${ed.hasTextFocus()}`);
      for (const s of subs) s.dispose();
      tracked.delete(ed);
      if (pointerEd === ed) pointerEd = null;
    },
  };
}
