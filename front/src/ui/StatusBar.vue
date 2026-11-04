<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { EDITOR_ZOOM_MAX, EDITOR_ZOOM_MIN, EDITOR_ZOOM_STEP, activeLeaf, base64Bytes, changeEol, editorView, editors, eolOf, indentOf, sessionEol, setEditorZoom, isHtml, isPdf, toggleViewerAutoReload, viewerAutoReload, type Eol } from '../model/editors';
import { languageLabel } from '../model/languages';
import { activeRepo } from '../model/scm';
import { transfer } from '../model/transfer';
import { connection, stageLabel, failureLabel } from '../model/watch';
import { cmdlineKey, inputText, toggleVimMode, vimMode, vimModeLabel } from '../model/nvim';
import { gitAuthListedTerminal, setTerminalZoom, terminalState, terminalView, terminals } from '../model/terminal';
import { settings, saveSettings } from '../model/settings';
import { openContextMenu, workbench } from '../model/workbench';
import { errText, notify } from '../model/notifications';
import type { GitAuthMode } from '../backend/types';
import { afk, mainWindow, pinMenuItems } from '../model/mainWindow';

// diff 탭도 path 를 가지므로 kind 무관하게 파일 정보를 표시한다 (VS Code 동일). 활성 카드가 있으면 그 카드 (activeLeaf)
const fileTab = computed(() => activeLeaf());

// 활성 터미널 카드의 git 인증 모드 (ticket git-auth-link-toggle, 사용자 결정 2026-09-24: 탭·카드에 배지 대신 여기서만 보인다).
// 목록(terminalState.list)의 gitAuth 가 원장 — 세션 환경변수라 다른 창·새로고침 뒤에도 같다. 전역 off 면 모드 대신 Off.
// plain 터미널(tmux 없음)은 카드 단위가 없어 숨긴다
const gitAuthCard = computed(() => {
  const t = fileTab.value;
  if (!t || t.kind !== 'terminal') return null;
  const tmux = terminals.list.find((i) => i.id === t.term)?.tmux;
  if (!tmux) return null;
  return { id: tmux.id, name: tmux.name, mode: (terminalState.list.find((x) => x.id === tmux.id)?.gitAuth ?? 'allow') as GitAuthMode };
});
const GIT_AUTH_LABEL: Record<GitAuthMode, string> = { allow: 'Allow', deny: 'Deny', ask: 'Ask' };
const gitAuthLabel = computed(() => (settings.gitAuth.terminal ? GIT_AUTH_LABEL[gitAuthCard.value?.mode ?? 'allow'] : 'Off'));
function gitAuthMenu(e: MouseEvent): void {
  const card = gitAuthCard.value;
  if (!card) return;
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
  const item = (mode: GitAuthMode) => ({
    label: `Git Auth: ${GIT_AUTH_LABEL[mode]}`,
    checked: card.mode === mode,
    run: () => void gitAuthListedTerminal(card.id, mode).catch((err) => notify('error', `Git auth: ${errText(err)}`)),
  });
  openContextMenu(rect.left, rect.top - 4, [
    item('allow'), item('deny'), item('ask'),
    { separator: true },
    { label: 'Terminal Git Auth (all terminals)', checked: settings.gitAuth.terminal, run: () => { settings.gitAuth.terminal = !settings.gitAuth.terminal; void saveSettings(); } },
  ]);
}
// 줄 끝 (ticket editor-eol-crlf) — 활성 편집기 모델의 실제 값. 세션 머신 기준(Windows 데몬은 CRLF, 그 외 LF)과 다르거나
// 디스크 원문이 섞여 있으면 작은 노란 점만 띄우고, 누르면 LF/CRLF 메뉴. CRLF 가 의도일 수 있어 자동 변환은 하지 않는다
// (사용자 결정 2026-10-10)
const EOL_LABEL: Record<Eol, string> = { '\n': 'LF', '\r\n': 'CRLF' };
/** 메뉴로 바꿀 수 있는 문서 — 파일 탭·워킹트리 diff 의 쓰기 가능한 문서. 커밋 diff·삭제 파일 탭·읽기 전용은 표시만 */
const eolDoc = computed(() => {
  const t = fileTab.value;
  if (!t || !(t.kind === 'file' || (t.kind === 'diff' && !t.commit && !t.deleted))) return null;
  const doc = editors.docs.get(t.path);
  return doc && !doc.readOnly ? doc : null;
});
// 저장분 기준 — monaco 는 열 때 통일해 버려서 섞임은 디스크 원문에만 남는다. 통일한 내용을 저장하면 꺼진다
const eolMixed = computed(() => eolDoc.value !== null && eolOf(eolDoc.value.savedContent).mixed);
const eolBase = computed(() => sessionEol(workbench.rootPath));
const eolWarn = computed(() => eolDoc.value !== null && (editors.eol !== eolBase.value || eolMixed.value));
const eolTitle = computed(() => {
  if (eolDoc.value === null) return undefined;
  if (eolMixed.value) return `Line endings are mixed on disk — the editor unified them to ${EOL_LABEL[editors.eol]}, which the next save writes. Click to select End of Line Sequence`;
  if (eolWarn.value) return `${EOL_LABEL[editors.eol]} differs from the session machine (${EOL_LABEL[eolBase.value]}). Click to select End of Line Sequence`;
  return 'Select End of Line Sequence';
});
function eolMenu(e: MouseEvent): void {
  const t = fileTab.value;
  if (eolDoc.value === null || !t) return;
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
  const item = (eol: Eol) => ({ label: EOL_LABEL[eol], checked: editors.eol === eol, run: () => changeEol(t.path, eol) });
  openContextMenu(rect.left, rect.top - 4, [item('\n'), item('\r\n')]);
}
// 활성 카드의 메인 창 표시 (ticket plugin-main-renderer, 사용자 결정 2026-10-16: 상태 표시줄, 그 카드를 연 창이 둘 이상일 때만).
// 데몬이 민 값(mainWindow 이벤트) — 셸 동사·git 인증 요청이 메인 창으로 간다. 클릭 메뉴는 고정·해제. 터미널 카드와 서비스 카드
// (플러그인 카드가 연 서비스의 tmux 세션, 와이어 v48)
const mainCard = computed(() => {
  const t = fileTab.value;
  const unit = mainWindow.unitOf(t);
  const info = unit ? mainWindow.info.get(unit) : undefined;
  if (!t || !info || info.windows < 2) return null;
  const name = t.kind === 'terminal' ? (gitAuthCard.value?.name ?? t.name) : t.name;
  return { ...info, name, terminal: t.kind === 'terminal' };
});
const mainTitle = computed(() => {
  const m = mainCard.value;
  if (!m) return '';
  const who = m.main ? `This window is the main connection${m.pinned ? ' (pinned)' : ''}` : 'Another window is the main connection';
  const away = afk.value ? ' This window is away (no input for a while), so it is picked last among the remaining windows.' : '';
  const what = m.terminal ? 'shell commands and git credential prompts' : 'superlite commands';
  return `${m.windows} windows have ${m.terminal ? 'terminal' : 'card'} '${m.name}' open. ${who}: ${what} from it go there.${away} Click to pin or unpin`;
});
function mainMenu(e: MouseEvent): void {
  const m = mainCard.value;
  if (!m) return;
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
  openContextMenu(rect.left, rect.top - 4, pinMenuItems(mainWindow, m.tmux));
}
// 활성 편집기 파일이 속한 저장소의 브랜치 (VS Code 동일 — 다중 저장소면 파일을 따라 바뀐다)
const repo = computed(() => activeRepo());
const branchLabel = computed(() => (repo.value ? (repo.value.dirty ? `${repo.value.branch}*` : repo.value.branch) : ''));

// 이미지 탭이면 텍스트 항목(Ln/Col·Spaces·인코딩·언어) 대신 해상도·크기·배율을 표시한다
// (VS Code 이미지 프리뷰 동일 — 해상도는 로드 전이면 아직 없다)
/** 텍스트 편집기가 아닌 전용 뷰 탭 — 이 종류에는 Ln/Col·언어 같은 텍스트 항목을 그리지 않는다. 종류가 늘면 여기 한 곳 */
const viewerTab = computed(() => {
  const t = fileTab.value;
  return t !== null && (t.kind === 'hex' || t.kind === 'preview' || t.kind === 'terminal' || t.kind === 'deck' || t.kind === 'folder' || t.kind === 'url' || t.kind === 'settings' || t.kind === 'downloads' || t.kind === 'plugin');
});
const image = computed(() => {
  const t = fileTab.value;
  if (!t || viewerTab.value) return null;
  const data = editors.docs.get(t.path)?.image;
  if (data === undefined) return null;
  return { view: editors.imageView.get(t.path), size: base64Bytes(data), pdf: isPdf(t.path) };
});
// hex 탭은 바이트 수만 — 로드 전이면 null (텍스트 항목도 이미지 항목도 아니다)
const hexSize = computed(() => {
  const t = fileTab.value;
  return t && t.kind === 'hex' ? editors.hex.get(t.path)?.size ?? null : null;
});

// 접속 진행 중 경과 시간 힌트 — 1초 틱 (헬퍼 업로드처럼 오래 걸리는 단계용)
const now = ref(Date.now());
let tick: ReturnType<typeof setInterval> | null = null;
onMounted(() => {
  tick = setInterval(() => (now.value = Date.now()), 1000);
});
onBeforeUnmount(() => {
  if (tick !== null) clearInterval(tick);
});
/** 원격 표시등 라벨 — 접속 단계 진행 중 / 영구 실패(단계 구분) / 실제 재연결 */
const remoteLabel = computed(() => {
  if (connection.stage !== null) {
    const secs = Math.max(0, Math.floor((now.value - connection.stageSince) / 1000));
    return `${stageLabel(connection.stage, connection.uploadBytes)}${secs >= 3 ? ` ${secs}s` : ''}`;
  }
  if (connection.error !== null) return failureLabel(connection.failedStage);
  return connection.ok && connection.unstable ? 'Connection unstable' : 'Reconnecting…';
});

// 편집기 줌 팝오버 — 배율 항목 클릭으로 열고, 바깥 클릭·Escape 로 닫는다. 슬라이더는 10% 단위(step).
// WHY: 상태바가 overflow hidden 이라 항목 안의 absolute 는 위로 잘린다 — fixed 로 띄우고 항목의
//      오른쪽 끝에 맞춘다 (열 때 한 번 계산; 상태바는 창 맨 아래 고정이라 bottom 은 상수)
/** 상태바 줌 항목이 다루는 값 — 텍스트 편집기 탭은 편집기 줌, 터미널 탭은 터미널 줌, 그 외(hex·preview·folder·없음)는 항목 없음.
 *  두 줌은 범위(EDITOR_ZOOM_*)만 같고 값은 서로 다른 상태다 */
const zoom = computed(() => {
  const t = fileTab.value;
  if (!t) return null;
  if (t.kind === 'terminal') return { title: 'Terminal Zoom', value: terminalView.zoom, set: setTerminalZoom };
  if (viewerTab.value || image.value) return null; // 이미지 탭은 해상도·배율 항목이 대신 선다
  return { title: 'Editor Zoom', value: editorView.zoom, set: setEditorZoom };
});
const zoomOpen = ref(false);
const zoomItem = ref<HTMLElement | null>(null);
const zoomRight = ref(0);
function toggleZoom(): void {
  if (!zoomOpen.value && zoomItem.value) {
    zoomRight.value = Math.round(window.innerWidth - zoomItem.value.getBoundingClientRect().right);
  }
  zoomOpen.value = !zoomOpen.value;
}
function onZoomOutside(e: MouseEvent): void {
  if (!zoomItem.value?.contains(e.target as Node)) zoomOpen.value = false;
}
function onZoomKey(e: KeyboardEvent): void {
  if (e.key === 'Escape') zoomOpen.value = false;
}
watch(zoomOpen, (open) => {
  if (open) {
    window.addEventListener('mousedown', onZoomOutside, true);
    window.addEventListener('keydown', onZoomKey, true);
  } else {
    window.removeEventListener('mousedown', onZoomOutside, true);
    window.removeEventListener('keydown', onZoomKey, true);
  }
});
onBeforeUnmount(() => (zoomOpen.value = false));

// vim 명령줄(: / ?) 이 열리면 상태바의 보이지 않는 입력창으로 포커스를 옮긴다 — normal 모드의
// 편집기는 readOnly 라 IME 조합이 시작되지 않아 한글 검색을 칠 수 없다. 이 입력창은 IME 대상일
// 뿐 값은 쓰지 않는다: 일반 키는 keydown 에서 nvim 으로, 조합 텍스트는 compositionend 에서
const vimInput = ref<HTMLInputElement | null>(null);
watch(() => vimMode.cmdline !== null, (open) => {
  if (open) void nextTick(() => vimInput.value?.focus());
});
function onVimInputKey(e: KeyboardEvent): void {
  if (e.isComposing) return;
  if (cmdlineKey(e)) e.preventDefault();
}
function onVimCompose(e: CompositionEvent): void {
  if (e.data) inputText(e.data);
  (e.target as HTMLInputElement).value = '';
}
// 조합 없이 들어온 텍스트(붙여넣기·insertText) — 조합 중(isComposing)은 compositionend 가 보낸다
function onVimInput(e: Event): void {
  const el = e.target as HTMLInputElement;
  if ((e as InputEvent).isComposing || !el.value) return;
  inputText(el.value);
  el.value = '';
}

/** 전송 진행 라벨 — "Downloading x 42%" (총량을 아직 모르면 퍼센트 없이) */
const transferLabel = computed(() => {
  const t = transfer.active;
  if (!t) return '';
  if (t.validating) return `${t.label} validating...`;
  return t.total > 0 ? `${t.label} ${Math.floor((t.done / t.total) * 100)}%` : t.label;
});

/** 파일 크기 표기 — VS Code 상태바와 같은 단위 자동 선택 */
function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)}MB`;
}
</script>

<template>
  <div class="statusbar">
    <div class="statusbar-left">
      <!-- 끊김 중엔 VS Code 원격 표시등처럼 offline 색 + 라벨 (재연결은 WsBackend 가 자동으로) -->
      <!-- 접속 단계 진행 중(초기 접속)은 Reconnecting 이 아니라 단계 라벨 — 초기 접속과 실제 재연결을 구분한다 -->
      <!-- 진행 중은 오류색이 아니라 원격 표시등 기본색 + 회전 아이콘 — 빨간색은 실패·끊김에만 -->
      <div
        class="statusbar-item remote"
        :class="{ offline: !connection.ok && connection.stage === null, connecting: connection.stage !== null, unstable: connection.ok && connection.stage === null && connection.unstable }"
        :title="connection.stage !== null ? remoteLabel : !connection.ok ? connection.error ?? 'Reconnecting…' : connection.unstable ? 'The remote machine has not answered for a few seconds. Input may be delayed. Superlite reconnects on its own if it does not come back.' : 'Open a Remote Window'"
      >
        <span v-if="connection.stage !== null" class="codicon codicon-loading codicon-modifier-spin" />
        <span v-else class="codicon codicon-remote" />
        <!-- 영구 실패(원격 ssh)는 재연결하지 않는다 — Reconnecting 대신 실패 단계 표시 -->
        <span v-if="!connection.ok || connection.stage !== null || connection.unstable">{{ remoteLabel }}</span>
      </div>
      <!-- 원격 파일 전송(다운로드·업로드) 진행 — 한 번에 하나 (ticket explorer-download) -->
      <div v-if="transfer.active" class="statusbar-item" :title="transferLabel">
        <span class="codicon codicon-loading codicon-modifier-spin" />
        <span>{{ transferLabel }}</span>
      </div>
      <div v-if="branchLabel" class="statusbar-item" :title="`${repo!.branch} (Git)`">
        <span class="codicon codicon-source-control" />
        <span>{{ branchLabel }}</span>
      </div>
      <!-- 활성 터미널 카드의 git 인증 모드 (ticket git-auth-link-toggle) — 클릭하면 allow/deny/ask 와 전역 스위치 메뉴 -->
      <div
        v-if="gitAuthCard"
        class="statusbar-item"
        :class="{ 'git-auth-off': gitAuthLabel !== 'Allow' }"
        :title="`Git credentials for terminal '${gitAuthCard.name}': ${gitAuthLabel} — click to change`"
        @click="gitAuthMenu"
      >
        <span class="codicon" :class="gitAuthLabel === 'Allow' ? 'codicon-key' : 'codicon-lock'" />
        <span>Git Auth: {{ gitAuthLabel }}</span>
      </div>
      <!-- 활성 터미널 카드의 메인 창 (ticket plugin-main-renderer) — 그 카드를 연 창이 둘 이상일 때만. 클릭하면 고정·해제 메뉴 -->
      <div v-if="mainCard" class="statusbar-item" :title="mainTitle" @click="mainMenu">
        <span class="codicon codicon-multiple-windows" />
        <span>{{ mainCard.windows }}<template v-if="mainCard.main"> · Main</template><template v-if="afk"> · Away</template></span>
        <span v-if="mainCard.pinned" class="codicon codicon-pinned" />
      </div>
      <!-- vim 모드(임베드 nvim, ticket editor-vim-mode) — 켜져 있을 때만. 모드 + 명령줄(: / ?) + 입력 중 키 + 메시지.
           클릭 = 끄기 (켜기는 팔레트 'View: Toggle Vim Mode'). starting 은 접속·초기화 중 -->
      <div v-if="vimMode.enabled" class="statusbar-item vim" title="Vim mode — click to turn off" @click="toggleVimMode">
        <span v-if="vimMode.status !== 'ready'" class="codicon codicon-loading codicon-modifier-spin" />
        <span v-else-if="vimMode.cmdline" class="vim-cmdline" @click.stop>
          {{ vimMode.cmdline.prompt }}{{ vimMode.cmdline.firstc }}{{ vimMode.cmdline.content }}
          <input ref="vimInput" class="vim-cmdline-input" @keydown="onVimInputKey" @compositionend="onVimCompose" @input="onVimInput" @click.stop />
        </span>
        <span v-else>-- {{ vimModeLabel(vimMode.mode) }} --</span>
        <span v-if="vimMode.showcmd" class="vim-showcmd">{{ vimMode.showcmd }}</span>
        <span v-if="vimMode.message && !vimMode.cmdline" class="vim-message">{{ vimMode.message }}</span>
      </div>
      <div class="statusbar-item" title="No Problems">
        <span class="codicon codicon-error" />
        <span>0</span>
        <span class="codicon codicon-warning" />
        <span>0</span>
      </div>
    </div>
    <div class="statusbar-right">
      <!-- PDF 뷰어 탭 — 크기와 자동 갱신 토글 (ticket viewer-pdf, 기본 off). 페이지·배율은 뷰어 툴바 몫 -->
      <template v-if="fileTab && image?.pdf">
        <div class="statusbar-item"><span>{{ fmtSize(image.size) }}</span></div>
        <div
          class="statusbar-item"
          :title="viewerAutoReload.pdf ? 'Auto Reload is on — click to turn off' : 'Auto Reload is off — click to turn on'"
          @click="toggleViewerAutoReload('pdf')"
        >
          <span class="codicon" :class="viewerAutoReload.pdf ? 'codicon-sync' : 'codicon-sync-ignored'" />
          <span>Auto Reload: {{ viewerAutoReload.pdf ? 'On' : 'Off' }}</span>
        </div>
      </template>
      <template v-else-if="fileTab && image">
        <div v-if="image.view" class="statusbar-item">
          <span>{{ image.view.w }}x{{ image.view.h }}</span>
        </div>
        <div class="statusbar-item"><span>{{ fmtSize(image.size) }}</span></div>
        <div class="statusbar-item">
          <span>{{
            image.view === undefined || image.view.zoom === 'fit'
              ? 'Fit'
              : `${Math.round(image.view.zoom * 100)}%`
          }}</span>
        </div>
      </template>
      <div v-else-if="hexSize !== null" class="statusbar-item"><span>{{ fmtSize(hexSize) }}</span></div>
      <!-- HTML 프리뷰 탭이면 자동 갱신 토글 — viewerAutoReload 는 뷰어 종류별 스위치라 다른 뷰어가 생기면 같은 자리.
           마크다운 프리뷰는 편집 버퍼를 늘 따라가 토글이 없다 (ticket markdown-preview) -->
      <div
        v-else-if="fileTab?.kind === 'preview' && isHtml(fileTab.path)"
        class="statusbar-item"
        :title="viewerAutoReload.html ? 'Auto Reload is on — click to turn off' : 'Auto Reload is off — click to turn on'"
        @click="toggleViewerAutoReload('html')"
      >
        <span class="codicon" :class="viewerAutoReload.html ? 'codicon-sync' : 'codicon-sync-ignored'" />
        <span>Auto Reload: {{ viewerAutoReload.html ? 'On' : 'Off' }}</span>
      </div>
      <template v-else-if="fileTab && !viewerTab">
        <div class="statusbar-item">
          <span>Ln {{ editors.cursor.line }}, Col {{ editors.cursor.col }}</span>
        </div>
        <div class="statusbar-item">
          <span>Spaces: {{ indentOf(fileTab.path) }}</span>
        </div>
        <div class="statusbar-item"><span>UTF-8</span></div>
        <div class="statusbar-item" :title="eolTitle" @click="eolMenu">
          <span>{{ EOL_LABEL[editors.eol] }}</span>
          <span v-if="eolWarn" class="eol-dot" />
        </div>
        <div class="statusbar-item"><span>{{ languageLabel(fileTab.path) }}</span></div>
      </template>
      <!-- 줌 — 편집기 탭이면 편집기 글꼴 줌(웹뷰 줌 Ctrl+= 와 별개), 터미널 탭이면 터미널 줌(별개의 값, Ctrl+=/-/0 은
           터미널 포커스 중 이쪽). 어느 쪽인지는 zoom computed 가 고른다. 팝오버는 항목 위로 열린다 -->
      <div v-if="zoom" ref="zoomItem" class="statusbar-item zoom" :class="{ open: zoomOpen }" :title="zoom.title" @click="toggleZoom">
        <span>{{ zoom.value }}%</span>
        <!-- 슬라이더 하나뿐 — 값은 상태바 항목이 보여준다. 채워진 구간은 트랙 그라디언트로 (ends 는 0~100% 비율) -->
        <div v-if="zoomOpen" class="zoom-popover" :style="{ right: `${zoomRight}px` }" @click.stop>
          <input
            type="range"
            :min="EDITOR_ZOOM_MIN"
            :max="EDITOR_ZOOM_MAX"
            :step="EDITOR_ZOOM_STEP"
            :value="zoom.value"
            :style="{ '--fill': `${((zoom.value - EDITOR_ZOOM_MIN) / (EDITOR_ZOOM_MAX - EDITOR_ZOOM_MIN)) * 100}%` }"
            @input="zoom.set(Number(($event.target as HTMLInputElement).value))"
          />
        </div>
      </div>
      <!-- ponytail: 알림 센터(벨) 없음 — 정적 아이콘. 지난 알림을 다시 볼 필요가 생기면 model/notifications 의 표식과 함께 올린다 -->
      <div class="statusbar-item" title="No Notifications">
        <span class="codicon codicon-bell" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.statusbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 22px;
  background: var(--vscode-statusBar-background);
  color: var(--vscode-statusBar-foreground);
  font-size: 12px;
  flex-shrink: 0;
  overflow: hidden;
}
.statusbar-left,
.statusbar-right {
  display: flex;
  align-items: center;
  height: 100%;
}
.statusbar-left {
  padding-left: 2px;
}
.statusbar-right {
  padding-right: 2px;
}
.statusbar-item {
  display: flex;
  align-items: center;
  gap: 3px;
  height: 100%;
  padding: 0 5px;
  cursor: pointer;
  white-space: nowrap;
}
.statusbar-item:hover {
  background: var(--vscode-statusBarItem-hoverBackground);
}
.statusbar-item .codicon {
  font-size: 14px;
}
.statusbar-item.git-auth-off {
  color: var(--vscode-statusBarItem-warningForeground, var(--vscode-editorWarning-foreground));
}
/* 줄 끝이 세션 기준과 다르거나 섞였을 때 — 눈에 띄지 않게 작은 점만 (ticket editor-eol-crlf) */
.eol-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--vscode-editorWarning-foreground, #cca700);
}
.statusbar-item.unstable {
  background: #a16207;
  color: var(--vscode-statusBarItem-warningForeground);
}
.statusbar-item.connecting {
  background: var(--vscode-statusBarItem-remoteBackground);
  color: var(--vscode-statusBarItem-remoteForeground);
}
.statusbar-item.zoom.open {
  background: var(--vscode-statusBarItem-hoverBackground);
}
.zoom-popover {
  position: fixed;
  bottom: 26px;
  width: 180px;
  padding: 10px 12px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  background: var(--vscode-editorWidget-background);
  border: 1px solid var(--vscode-editorWidget-border);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.36);
  cursor: default;
  z-index: 100;
}
/* VS Code 톤의 슬라이더 — 얇은 트랙, 채워진 구간은 focusBorder 파랑, 작은 둥근 손잡이 */
.zoom-popover input[type='range'] {
  -webkit-appearance: none;
  appearance: none;
  width: 100%;
  height: 12px;
  margin: 0;
  background: transparent;
  cursor: pointer;
  --track: var(--vscode-scrollbarSlider-background);
  --accent: var(--vscode-focusBorder);
}
.zoom-popover input[type='range']::-webkit-slider-runnable-track {
  height: 3px;
  border-radius: 2px;
  background: linear-gradient(to right, var(--accent) var(--fill), var(--track) var(--fill));
}
.zoom-popover input[type='range']::-webkit-slider-thumb {
  -webkit-appearance: none;
  width: 11px;
  height: 11px;
  margin-top: -4px;
  border-radius: 50%;
  border: none;
  background: var(--accent);
}
.zoom-popover input[type='range']:focus {
  outline: none;
}
.statusbar-item.vim {
  gap: 8px;
}
.statusbar-item.vim .vim-cmdline {
  font-family: monospace;
}
.statusbar-item.vim .vim-cmdline-input {
  width: 1px;
  border: none;
  outline: none;
  padding: 0;
  background: transparent;
  color: transparent;
  caret-color: transparent;
}
.statusbar-item.vim .vim-showcmd {
  opacity: 0.7;
}
.statusbar-item.vim .vim-message {
  max-width: 40vw;
  overflow: hidden;
  text-overflow: ellipsis;
}
.statusbar-item.offline {
  background: var(--vscode-statusBarItem-offlineBackground);
  color: var(--vscode-statusBarItem-offlineForeground);
}
</style>
