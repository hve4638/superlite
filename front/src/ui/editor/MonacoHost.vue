<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { Eol, TabHolder } from '../../model/editors';
import { editorView, wordWrapOf } from '../../model/editors';
import { openQuickInput } from '../../model/workbench';
import { useSessionScope } from './sessionScope';
import { EDITOR_OPTIONS, modelFor, monaco, originalModelFor, revisionModelFor } from './monaco';
import { EDITOR_FONT_SIZE } from '../../theme/fonts';
import { bindVim } from './vim';
import { trackEditorKeys } from './keyDiag';

// holder 는 그룹 또는 덱(카드 목록) — active 는 이 목록이 포커스·커서를 소유하는가 (TabBody 가 계산, ticket terminal-tab-panes)
// fit 은 부모가 본문 높이를 내용에 맞추는가 (.slview 칸) — 마지막 줄 아래 여백을 두지 않고, 더 굴릴 데가 없으면 휠을 페이지에 넘긴다
const props = defineProps<{ holder: TabHolder; active: boolean; fit?: boolean }>();
// contentHeight 는 코드 편집기 본문의 높이(px) — .slview 칸이 내용만큼 높이를 잡는다 (ticket superlite-only-viewer)
const emit = defineEmits<{ contentHeight: [px: number] }>();
// 자기 세션의 editors·scm·모델 캐시 (ticket session-tab-editor-persist) — 세션 전환에도 인스턴스가 살아 있으므로
// 활성 세션 shim 을 읽으면 배경 세션의 편집기가 활성 세션의 문서를 올린다
const scope = useSessionScope();
const { ctx } = scope;
const { editors } = ctx.editors;
const scm = ctx.scm.scm;

const codeHost = ref<HTMLElement | null>(null);
const diffHost = ref<HTMLElement | null>(null);

const active = computed(() => props.holder.tabs.find((t) => t.id === props.holder.activeTabId) ?? null);
// 삭제 파일 탭(diff.deleted)은 diff 편집기가 아니라 코드 편집기에 HEAD 모델을 읽기 전용으로 올린다
const mode = computed(() => (active.value?.kind === 'diff' && !active.value.deleted ? 'diff' : 'file'));

let codeEditor: monaco.editor.IStandaloneCodeEditor | null = null;
let diffEditor: monaco.editor.IStandaloneDiffEditor | null = null;
// vim 모드(ticket editor-vim-mode) — 코드 편집기만, diff 는 대상 밖. 해제는 언마운트에서
let unbindVim: (() => void) | null = null;
// 임시 진단 (ticket monaco-keyboard-dead) — 키 입력 무반응 감지(keyDiag). 해제는 언마운트에서
const keyDiags: { dispose(): void }[] = [];

// 뷰 옵션 — 자동 줄바꿈은 활성 탭 단위(탭 override 또는 언어별 설정 기본값, editors.wordWrapOf — ticket user-settings),
// 편집기 줌은 공통(상태바 배율 — 기본 14px 에 퍼센트 적용, lineHeight 는 미지정이라 monaco 가 글꼴에 맞춰 다시 계산한다).
// editContext 는 임시 입력 방식 A/B (ticket monaco-keyboard-dead, editors.toggleEditorEditContext)
const wrapOn = computed(() => {
  const t = active.value;
  return t !== null && (t.kind === 'file' || t.kind === 'diff') ? wordWrapOf(t) : false;
});
const wrapOpt = () => ({
  wordWrap: wrapOn.value ? 'on' : 'off',
  fontSize: Math.round((EDITOR_FONT_SIZE * editorView.zoom) / 100),
  editContext: editorView.editContext,
} as const);
// 변경을 이 그룹의 편집기 둘에 반영 — 생성 시점 값은 각 ensure 가 넣는다
watch(() => [wrapOn.value, editorView.zoom, editorView.editContext], () => {
  codeEditor?.updateOptions(wrapOpt());
  diffEditor?.updateOptions(wrapOpt());
});

/** diff 가운데의 블록 되돌리기 화살표 — 비교 탭은 끈다 (사용자 요청 2026-10-17: 클릭 한 번으로 반대쪽 파일에 반영되지 않게).
 *  git 워킹트리 diff 는 HEAD 로 되돌리는 VS Code 동작 그대로 */
function revertOpt(compare: boolean) {
  return { renderMarginRevertIcon: !compare, renderGutterMenu: !compare } as const;
}

/** 편집기에 올라 있는 파일 모델의 path — file 스킴만 (삭제 파일 탭의 git-original 모델은 null) */
function modelPath(ed: monaco.editor.ICodeEditor): string | null {
  const uri = ed.getModel()?.uri;
  return uri && uri.scheme === 'file' ? uri.path.slice(1) : null;
}

/** 커서·스크롤을 파일별 뷰 상태에 적는다 — 탭 전환·세션 전환·워크스페이스 저장이 여기서 읽는다 */
function noteViewState(ed: monaco.editor.IStandaloneCodeEditor) {
  const path = modelPath(ed);
  if (path !== null) editors.viewStates.set(path, ed.saveViewState());
}

function ensureCodeEditor(): monaco.editor.IStandaloneCodeEditor {
  if (!codeEditor) {
    codeEditor = monaco.editor.create(codeHost.value!, {
      ...EDITOR_OPTIONS, ...wrapOpt(), model: null,
      ...(props.fit ? { scrollBeyondLastLine: false, scrollbar: { alwaysConsumeMouseWheel: false } } : {}),
    });
    const ed = codeEditor;
    codeEditor.onDidChangeCursorPosition((e) => {
      if (props.active) {
        editors.cursor = { line: e.position.lineNumber, col: e.position.column };
      }
      noteViewState(ed);
    });
    codeEditor.onDidScrollChange(() => noteViewState(ed));
    // WHY: getContentHeight 는 마지막 줄 아래 여백(scrollBeyondLastLine = 화면 높이)을 포함한다 — 그 값으로 칸 높이를 잡으면 칸이
    //      커질수록 값도 커져 끝없이 늘어난다. 마지막 줄의 아래 끝을 직접 잰다 (줄바꿈·접힘 반영)
    const noteHeight = () => {
      const model = ed.getModel();
      if (model) emit('contentHeight', ed.getTopForLineNumber(model.getLineCount()) + ed.getOption(monaco.editor.EditorOption.lineHeight));
    };
    codeEditor.onDidContentSizeChange(noteHeight);
    codeEditor.onDidChangeModel(noteHeight);
    // 줄 끝 (ticket editor-eol-crlf) — 메뉴 바꾸기·undo·외부 재로드가 모두 내용 변경으로 온다
    codeEditor.onDidChangeModelContent((e) => {
      if (props.active) editors.eol = e.eol as Eol;
    });
    codeEditor.onDidChangeModelOptions(() => {
      const model = ed.getModel();
      if (props.active && model) noteIndent(model);
    });
    // WHY: monaco 는 F1 을 자체 커맨드 팔레트에 바인딩한다 — 워크벤치 팔레트로 대체
    codeEditor.addCommand(monaco.KeyCode.F1, () => openQuickInput('commands'));
    unbindVim = bindVim(() => codeEditor);
    keyDiags.push(trackEditorKeys(codeEditor, 'code'));
  }
  return codeEditor;
}

// 상태 표시줄의 줄 끝·들여쓰기는 활성 모델의 실제 값이다
function noteModelStatus(model: monaco.editor.ITextModel): void {
  editors.eol = model.getEOL() as Eol;
  noteIndent(model);
}
function noteIndent(model: monaco.editor.ITextModel): void {
  const { tabSize, insertSpaces } = model.getOptions();
  editors.indent = { tabSize, insertSpaces };
}

function ensureDiffEditor(): monaco.editor.IStandaloneDiffEditor {
  if (!diffEditor) {
    diffEditor = monaco.editor.createDiffEditor(diffHost.value!, { ...EDITOR_OPTIONS, ...wrapOpt(), automaticLayout: true, ...revertOpt(false) });
    const modified = diffEditor.getModifiedEditor();
    modified.onDidChangeCursorPosition((e) => {
      if (props.active) {
        editors.cursor = { line: e.position.lineNumber, col: e.position.column };
      }
    });
    // 비교 탭(against)은 original 쪽도 편집된다 — 커서 표시와 저장 대상(커서 있는 쪽)을 따라간다
    const original = diffEditor.getOriginalEditor();
    original.onDidChangeCursorPosition((e) => {
      if (props.active && original.hasTextFocus()) editors.cursor = { line: e.position.lineNumber, col: e.position.column };
    });
    original.onDidFocusEditorText(() => { editors.diffOriginalFocused = true; });
    modified.onDidFocusEditorText(() => { editors.diffOriginalFocused = false; });
    modified.onDidChangeModelContent((e) => {
      if (props.active) editors.eol = e.eol as Eol;
    });
    modified.onDidChangeModelOptions(() => {
      const model = modified.getModel();
      if (props.active && model) noteIndent(model);
    });
    modified.addCommand(monaco.KeyCode.F1, () => openQuickInput('commands'));
    keyDiags.push(trackEditorKeys(modified, 'diff'));
  }
  return diffEditor;
}

/** 포커스를 다음 tick 으로 — WHY: 이 sync 는 post 워처인데 부모(EditorGroupView)의 v-show="!overlay"
 *  반영이 그 뒤에 온다. 터미널·hex·프리뷰 탭에서 파일 탭으로 옮길 때 호스트가 아직 display:none 이라
 *  focus() 가 무시된다. 요청(pendingFocus)은 호출측이 이미 소비했다 */
function focusLater(ed: monaco.editor.ICodeEditor) {
  void nextTick(() => ed.focus());
}

/** pendingReveal(검색 결과 클릭 등)을 이 그룹의 활성 파일이 소유하면 소비한다 */
function consumeReveal(ed: monaco.editor.IStandaloneCodeEditor, path: string) {
  const req = editors.pendingReveal;
  if (!req || req.path !== path || !props.active) return;
  ed.revealLineInCenter(req.line);
  ed.setPosition({ lineNumber: req.line, column: 1 });
  editors.pendingReveal = null;
}

async function sync() {
  const tab = active.value;
  if (!tab) return;
  // 열 수 없는 문서(크기 초과·이진)·이미지 문서는 모델을 만들지 않는다 — 안내 화면·이미지
  // 뷰어(EditorGroupView)가 편집기를 가리고 있고, diff 쪽은 이진의 gitOriginalContent 요청
  // 자체를 피해야 한다
  // hex·preview·terminal 탭도 모델 없음 — 전용 뷰가 편집기를 가린다
  if (tab.kind === 'hex' || tab.kind === 'preview' || tab.kind === 'terminal' || tab.kind === 'deck' || tab.kind === 'folder' || tab.kind === 'url' || tab.kind === 'settings') return;
  if (tab.kind === 'diff' && tab.commit) {
    // 커밋 diff — 양쪽 다 git 내용 (문서 없음). 이름 변경이면 original 은 옛 경로(from)
    const ed = ensureDiffEditor();
    const original = await revisionModelFor(ctx, tab.from ?? tab.path, `${tab.commit}^`);
    const modified = await revisionModelFor(ctx, tab.path, tab.commit);
    if (active.value?.id !== tab.id) return; // WHY: await 사이에 탭이 바뀌었을 수 있다
    ed.updateOptions({ readOnly: true, originalEditable: false, ...revertOpt(false) });
    const cur = ed.getModel();
    if (!cur || cur.modified !== modified || cur.original !== original) ed.setModel({ original, modified });
    if (props.active) noteModelStatus(modified);
    if (props.active && editors.pendingFocus) {
      editors.pendingFocus = false;
      focusLater(ed.getModifiedEditor());
    }
    return;
  }
  const doc = editors.docs.get(tab.path);
  if (doc?.unopenable !== undefined || doc?.image !== undefined) return;
  // 비교 탭 — 양쪽 문서가 다 읽혀야 모델을 세운다. 복원 중이면 '' 로 굳히지 않고 기다린다 (아래 docs 워처가 다시 부른다)
  if (tab.kind === 'diff' && tab.against !== undefined) {
    const left = editors.docs.get(tab.against);
    if (doc === undefined || left === undefined || left.unopenable !== undefined || left.image !== undefined) return;
  }
  // 아직 안 읽힌 파일 탭 — 모델을 만들면 '' 로 굳는다. docs 워처가 도착 시 다시 sync 한다
  if (tab.kind === 'file' && doc === undefined) return;
  if (tab.kind === 'diff' && tab.deleted) {
    const ed = ensureCodeEditor();
    const model = await originalModelFor(ctx, tab.path);
    if (active.value?.id !== tab.id) return; // WHY: await 사이에 탭이 바뀌었을 수 있다
    ed.updateOptions({ readOnly: true });
    if (ed.getModel() !== model) ed.setModel(model);
    if (props.active) noteModelStatus(model);
    if (props.active && editors.pendingFocus) {
      editors.pendingFocus = false;
      focusLater(ed);
    }
    return;
  }
  if (tab.kind === 'file') {
    const ed = ensureCodeEditor();
    const model = modelFor(ctx, tab.path);
    ed.updateOptions({ readOnly: doc?.readOnly === true || tab.readOnly === true }); // 삭제 파일 탭에서 돌아오는 경우 false 로 복귀, 내장 default 프로필은 true
    if (ed.getModel() !== model) {
      ed.setModel(model);
      // 저장해 둔 커서·스크롤로 (ticket workspace-state-restore) — 없으면 monaco 기본(맨 위)
      const vs = editors.viewStates.get(tab.path) as monaco.editor.ICodeEditorViewState | undefined;
      if (vs) ed.restoreViewState(vs);
    }
    consumeReveal(ed, tab.path);
    if (props.active) {
      const pos = ed.getPosition();
      if (pos) editors.cursor = { line: pos.lineNumber, col: pos.column };
      noteModelStatus(model);
      // WHY: 포커스는 요청된 경우만 — 트리 단일 클릭(preview)은 포커스가 트리에 남아야
      //      Delete 가 파일 삭제로 이어진다 (VS Code 동일). scm.head 갱신 sync 도 포커스를 안 뺏는다
      if (editors.pendingFocus) {
        editors.pendingFocus = false;
        focusLater(ed);
      }
    }
  } else {
    const ed = ensureDiffEditor();
    const against = tab.kind === 'diff' ? tab.against : undefined;
    // 이름 변경(from)은 HEAD 에 옛 경로로 있다
    const from = tab.kind === 'diff' ? tab.from : undefined;
    const modified = modelFor(ctx, tab.path);
    const original = against !== undefined ? modelFor(ctx, against) : await originalModelFor(ctx, from ?? tab.path);
    if (active.value?.id !== tab.id) return; // WHY: await 사이에 탭이 바뀌었을 수 있다
    // 커밋 diff 탭에서 돌아오는 경우. 비교 탭은 양쪽 다 워킹트리 문서라 original 도 편집된다
    ed.updateOptions({ readOnly: false, originalEditable: against !== undefined, ...revertOpt(against !== undefined) });
    const cur = ed.getModel();
    if (!cur || cur.modified !== modified || cur.original !== original) {
      ed.setModel({ original, modified });
    }
    if (props.active) noteModelStatus(modified);
    if (props.active && editors.pendingFocus) {
      editors.pendingFocus = false;
      focusLater(ed.getModifiedEditor());
    }
  }
}

onMounted(() => {
  void sync();
  watch(() => props.holder.activeTabId, () => void sync(), { flush: 'post' });
  // 카드에서 탭 자신으로 돌아올 때(활성 탭은 그대로, 이 목록이 다시 활성) 포커스 요청을 소비하려면 active 변화도 sync 감이다
  // (ticket terminal-tab-panes)
  watch(() => props.active, (on) => { if (on) void sync(); }, { flush: 'post' });
  // 이미 활성인 탭에 다시 온 포커스 요청(사이드바 더블클릭 등)도 바로 소비한다 — 남겨 두면 다음 탭 전환이 뒤늦게 포커스를
  // 가져간다 (UrlView·FolderView·TerminalView 의 pendingFocus 워처와 같은 몫)
  watch(() => editors.pendingFocus && props.active, (want) => { if (want) void sync(); }, { flush: 'post' });
  // 세션 탭 전환으로 이 세션이 다시 활성이 되면 보이는 편집기에 포커스 — TerminalView 의 같은 감시와 짝 (ticket session-switch-terminal-focus).
  // 편집기는 세션 전환을 넘어 살아 있어(v-show) 재마운트도 포커스 요청도 없다. 오버레이(터미널·URL·이미지 등)가 가린 동안은
  // 컨테이너가 보이지 않으므로 건너뛴다 — 그쪽 뷰의 몫이다
  watch(
    () => scope.active() && props.active,
    (on) => {
      if (!on) return;
      void nextTick(() => {
        const ed = mode.value === 'diff' ? diffEditor?.getModifiedEditor() : codeEditor;
        if (ed && ed.getContainerDomNode().getClientRects().length > 0) ed.focus();
      });
    },
  );
  // HEAD 가 움직이면(앱 밖 커밋 포함) 열려 있는 diff 탭의 original 도 갈아끼운다 —
  // 탭 재활성화를 기다리지 않는다. 파일 탭이면 sync 는 모델 동일성 검사로 no-op
  watch(() => scm.head, () => void sync(), { flush: 'post' });
  // 열린 채 외부 변경으로 열 수 있게 된 파일(이진→텍스트 등) — 탭 전환 없이 모델을 세워야 한다.
  // 문서 도착(탭이 읽기보다 먼저 뜬다)도 같은 경로 — 없음 → 있음 전이가 sync 를 부른다
  watch(
    () => {
      const t = active.value;
      const state = (p: string) => {
        const doc = editors.docs.get(p);
        return doc === undefined ? null : !!doc.unopenable;
      };
      // 비교 탭은 왼쪽 문서도 — 문자열로 묶어 둘 중 하나의 전이만 sync 를 부른다
      return t === null ? null : t.kind === 'diff' && t.against !== undefined ? `${state(t.path)}|${state(t.against)}` : state(t.path);
    },
    () => void sync(),
    { flush: 'post' },
  );
  watch(
    () => editors.pendingReveal,
    (req) => {
      if (!req || !codeEditor) return;
      const tab = active.value;
      if (!tab || tab.kind !== 'file') return;
      consumeReveal(codeEditor, tab.path);
    },
    { flush: 'post' },
  );
});

onBeforeUnmount(() => {
  // WHY: 모델은 모듈 캐시(다른 그룹과 공유)라 남기고, 에디터 인스턴스만 정리한다
  unbindVim?.();
  for (const d of keyDiags) d.dispose();
  codeEditor?.dispose();
  diffEditor?.dispose();
});
</script>

<template>
  <div class="monaco-host">
    <div v-show="mode === 'file'" ref="codeHost" class="editor-mount" />
    <div v-show="mode === 'diff'" ref="diffHost" class="editor-mount" />
  </div>
</template>

<style scoped>
.monaco-host {
  flex: 1;
  min-height: 0;
  position: relative;
  background: var(--vscode-editor-background);
}
.editor-mount {
  position: absolute;
  inset: 0;
}
</style>
