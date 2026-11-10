<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import type { RemoteMode } from '../../backend/types';
import {
  remote, refreshHosts, connectHost, openRecent, recentOf, togglePin, forgetItem, setHostState, setHostExpanded, setPaneOpen,
  type RemoteHost,
} from '../../model/remote';
import { openContextMenu, type ContextMenuItem } from '../../model/workbench';
import { sessions } from '../../model/sessions';
import Sash from '../widgets/Sash.vue';

// 뷰를 보일 때마다 다시 읽는다 — 최근 폴더는 relay 가 attach 시 기록하므로 목록이 뒤처진다.
// 뷰가 열린 채로 원격 폴더가 열리는 경우는 세션 탭 변화로 잡는다: 탭 이름은 워크스페이스
// 정보가 온 뒤(= attach 응답·최근 기록 이후) 채워지므로 root|name 변화가 곧 갱신 시점
onMounted(() => void refreshHosts());
watch(
  () => sessions.list.map((t) => `${t.root}|${t.name}`).join('\n'),
  () => void refreshHosts(),
);

type Pane = 'favorite' | 'all';

// ALL pane 높이 — FAVORITE 도 열려 있을 때만 의미 (아니면 ALL 이 남은 공간을 다 쓴다).
// 세션 중에만 유지 (VS Code 도 뷰 pane 크기는 창 상태). 접힘은 전역 지속 (remote.panes)
const allHeight = ref(160);
const ALL_MIN = 44;
let allStart = 0;
function resizeAll(dy: number) {
  // 위쪽 경계를 끄므로 위로(dy<0) 갈수록 커진다
  allHeight.value = Math.max(ALL_MIN, allStart - dy);
}

// 펼친 호스트(최근 폴더 표시) — 호스트별 지속 (remote.collapsed, 기본 펼침). 같은 host 가 두 pane 에
// 있으면 함께 움직인다
function isExpanded(h: RemoteHost): boolean {
  return !remote.collapsed.includes(h.name);
}
function toggleHost(pane: Pane, h: RemoteHost): void {
  selected.value = `${pane}:${h.name}`;
  if (recentOf(h.name).length === 0) return;
  setHostExpanded(h.name, !isExpanded(h));
}

// 선택된 행 (호스트 또는 최근 폴더) — 클릭은 선택만, 접속은 hover 액션으로 (VS Code Remote Explorer)
const selected = ref<string | null>(null);
function recentKey(pane: Pane, h: RemoteHost, p: string): string {
  return `${pane}:${h.name}:${p}`;
}

function menuFor(pane: Pane, h: RemoteHost): ContextMenuItem[] {
  const items: ContextMenuItem[] = [
    h.favorite
      ? { label: '즐겨찾기 제거', run: () => void setHostState('unfav', h.name) }
      : { label: '즐겨찾기 추가', run: () => void setHostState('fav', h.name) },
  ];
  // 고정(fix)은 즐겨찾기에서만 (사용자 결정) — ALL 의 즐겨찾기 항목도 FAVORITE 쪽에서 다룬다
  if (pane === 'favorite') {
    items.push(
      h.pinned
        ? { label: '고정 해제', run: () => void setHostState('unpin', h.name) }
        : { label: '상태 고정 (F)', key: 'f', enabled: !h.missing, run: () => void setHostState('pin', h.name) },
    );
    if (h.drift) {
      items.push(
        { separator: true },
        { label: '이 경고 숨김', run: () => void setHostState('ack', h.name) },
        { label: '최신 상태로 갱신', run: () => void setHostState('refresh', h.name) },
      );
    }
  }
  // 접속 모드 (와이어 v54, ticket remote-mode-shell) — 새로 여는 세션부터. Lite 는 remote-mode-lite 가 합류할 때까지 비활성
  const modeItem = (mode: RemoteMode, label: string, enabled = true): ContextMenuItem => ({
    label,
    enabled,
    checked: h.mode === mode,
    run: () => void setHostState('mode', h.name, { mode }),
  });
  items.push({ separator: true }, { label: 'Connection Mode', submenu: [modeItem('full', 'Full'), modeItem('lite', 'Lite', false), modeItem('minimal', 'Minimal')] });
  return items;
}

function onRowContextMenu(e: MouseEvent, pane: Pane, h: RemoteHost): void {
  e.preventDefault();
  openContextMenu(e.clientX, e.clientY, menuFor(pane, h));
}

function onRecentContextMenu(e: MouseEvent, h: RemoteHost, path: string, pinned: boolean): void {
  e.preventDefault();
  openContextMenu(e.clientX, e.clientY, [
    pinned
      ? { label: '고정 해제', run: () => void togglePin(h.name, path) }
      : { label: '상단에 고정 (P)', key: 'p', run: () => void togglePin(h.name, path) },
    { label: '최근 목록에서 제거', run: () => void forgetItem(h.name, path) },
  ]);
}

function rowTitle(h: RemoteHost): string {
  if (h.missing) return `${h.name} — ~/.ssh/config 에 없습니다`;
  return h.drift ? `${h.name} — 고정 저장본이 ~/.ssh/config 와 다릅니다` : h.name;
}

function iconOf(pane: Pane, h: RemoteHost): string {
  if (h.pinned) return 'codicon-pinned';
  if (pane === 'all' && h.favorite) return 'codicon-star-full';
  return 'codicon-vm';
}

/** Full 이 아닌 행의 모드 표식 — 모드 이름을 작은 칸에 쓴다 (아이콘 후보 일곱 중 사용자 결정 2026-11-10).
 *  Lite 는 실행 파일 하나만 올리고, Minimal 은 아무것도 올리지 않는다 (ssh 위 bash 로만) */
function modeBadge(h: RemoteHost): { label: string; title: string } | null {
  if (h.mode === 'lite') return { label: 'Lite', title: 'Connection Mode: Lite — only one executable is placed on the remote machine' };
  if (h.mode === 'minimal') return { label: 'Minimal', title: 'Connection Mode: Minimal — nothing is placed on the remote machine' };
  return null;
}

function basename(path: string): string {
  return path.split('/').filter((s) => s !== '').pop() ?? path;
}
</script>

<template>
  <div class="remote-view">
    <div v-if="remote.error" class="empty-note">{{ remote.error }}</div>
    <!-- 두 pane (SCM 의 GRAPH 와 같은 섹션 헤더). FAVORITE 가 남은 공간, ALL 은 위 경계 sash 로
         높이 조절 — FAVORITE 가 닫히면 ALL 이 남은 공간을 쓴다 -->
    <section
      v-for="pane in (['favorite', 'all'] as Pane[])"
      :key="pane"
      class="pane"
      :class="{ open: remote.panes[pane], fill: pane === 'favorite' || !remote.panes.favorite }"
      :style="pane === 'all' && remote.panes.all && remote.panes.favorite ? { height: `${allHeight}px` } : undefined"
    >
      <Sash
        v-if="pane === 'all' && remote.panes.all && remote.panes.favorite"
        direction="horizontal"
        class="all-sash"
        @dragstart="allStart = allHeight"
        @resize="resizeAll"
      />
      <div class="pane-header" @click="setPaneOpen(pane, !remote.panes[pane])">
        <span class="twisty codicon" :class="remote.panes[pane] ? 'codicon-chevron-down' : 'codicon-chevron-right'" />
        <span class="pane-title">{{ pane }}</span>
        <span v-if="(pane === 'favorite' ? remote.favorites : remote.all).length" class="pane-count">
          {{ (pane === 'favorite' ? remote.favorites : remote.all).length }}
        </span>
      </div>
      <div v-if="remote.panes[pane]" class="pane-body">
        <div v-if="pane === 'favorite' && remote.favorites.length === 0" class="empty-note">
          No favorites. Right-click a host in ALL to add one.
        </div>
        <div v-else-if="pane === 'all' && remote.loaded && remote.all.length === 0" class="empty-note">
          No hosts in ~/.ssh/config on the backend machine.
        </div>
        <template v-for="h in pane === 'favorite' ? remote.favorites : remote.all" :key="h.name">
          <div
            class="row"
            :class="{ drift: h.drift || h.missing, selected: selected === `${pane}:${h.name}` }"
            :title="rowTitle(h)"
            @click="toggleHost(pane, h)"
            @contextmenu="onRowContextMenu($event, pane, h)"
          >
            <span
              class="twistie codicon"
              :class="recentOf(h.name).length ? (isExpanded(h) ? 'codicon-chevron-down' : 'codicon-chevron-right') : ''"
            />
            <span class="codicon type-icon" :class="iconOf(pane, h)" />
            <span class="row-name">{{ h.name }}</span>
            <span v-if="modeBadge(h)" class="mode-badge" :title="modeBadge(h)!.title">{{ modeBadge(h)!.label }}</span>
            <!-- VS Code Remote-SSH 관례: arrow-right = 현재 창(탭)에 연결, empty-window = 새 창(탭) -->
            <div v-if="!h.missing" class="row-actions">
              <span
                class="action codicon codicon-arrow-right"
                title="Connect in Current Tab"
                @click.stop="connectHost(h.name, 'replace')"
              />
              <span
                class="action codicon codicon-empty-window"
                title="Connect in New Tab"
                @click.stop="connectHost(h.name, 'new')"
              />
            </div>
          </div>
          <!-- 최근 연 폴더 (VS Code Remote Explorer 의 호스트 하위 항목) — 이름 + 흐린 전체 경로 한 줄.
               클릭은 선택, 접속은 호스트 행과 같은 hover 액션 (→ 현재 탭 대체 / 새 탭). 상단 고정(pin)은
               우클릭 토글 — 아이콘만 pinned 로 바뀌고 자리는 relay 가 위로 -->
          <template v-if="isExpanded(h)">
            <div
              v-for="{ path: p, pinned } in recentOf(h.name)"
              :key="p"
              class="row recent"
              :class="{ selected: selected === recentKey(pane, h, p) }"
              :title="p"
              @click.stop="selected = recentKey(pane, h, p)"
              @contextmenu="onRecentContextMenu($event, h, p, pinned)"
            >
              <span class="codicon type-icon" :class="pinned ? 'codicon-pinned' : 'codicon-folder'" />
              <span class="row-name">{{ basename(p) }}</span>
              <span class="row-desc">{{ p }}</span>
              <div class="row-actions">
                <span
                  class="action codicon codicon-arrow-right"
                  title="Open in Current Tab"
                  @click.stop="openRecent(h.name, p, 'replace')"
                />
                <span
                  class="action codicon codicon-empty-window"
                  title="Open in New Tab"
                  @click.stop="openRecent(h.name, p, 'new')"
                />
              </div>
            </div>
          </template>
        </template>
      </div>
    </section>
  </div>
</template>

<style scoped>
.remote-view {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  font-size: 13px;
}
.empty-note {
  padding: 8px 12px;
  color: var(--vscode-descriptionForeground);
  word-break: break-all;
}
/* VS Code 트리 행 — 22px 한 줄, 들여쓰기·트위스티·아이콘 (2026-09-11 카드형에서 되돌림) */
.row {
  display: flex;
  align-items: center;
  height: 22px;
  padding-left: 4px;
  white-space: nowrap;
  cursor: pointer;
}
.row:hover {
  background: var(--vscode-list-hoverBackground);
}
.row.selected {
  background: var(--vscode-list-inactiveSelectionBackground);
}
/* drift·missing: 고정 저장본이 현재 config 와 다름 / config 에 없음 */
.row.drift .row-name {
  font-style: italic;
  color: var(--vscode-descriptionForeground);
}
.row.recent {
  padding-left: 28px;
}
.twistie {
  flex: none;
  width: 16px;
  font-size: 16px;
  margin-right: 2px;
  color: var(--vscode-icon-foreground);
}
.type-icon {
  flex: none;
  font-size: 16px;
  margin-right: 6px;
  color: var(--vscode-icon-foreground);
}
.row-name {
  flex: none;
  overflow: hidden;
  text-overflow: ellipsis;
}
.mode-badge {
  flex: none;
  margin-left: 6px;
  padding: 0 4px;
  font-size: 10px;
  line-height: 14px;
  border: 1px solid var(--vscode-input-border, var(--vscode-editorWidget-border));
  border-radius: 3px;
  color: var(--vscode-descriptionForeground);
}
.row-desc {
  min-width: 0;
  margin-left: 6px;
  font-size: 0.9em;
  color: var(--vscode-descriptionForeground);
  overflow: hidden;
  text-overflow: ellipsis;
}
.row-actions {
  display: none;
  margin-left: auto;
  margin-right: 6px;
  align-items: center;
  flex: none;
}
.row:hover .row-actions {
  display: flex;
}
.action {
  font-size: 16px;
  padding: 2px;
  border-radius: 5px;
  cursor: pointer;
  color: var(--vscode-icon-foreground);
}
.action:hover {
  background: var(--vscode-toolbar-hoverBackground);
}

/* ── pane (ScmView 의 pane 헤더 규격: 22px / 11px bold uppercase) ── */
.pane {
  position: relative;
  flex: none;
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.pane.open.fill {
  flex: 1;
}
.all-sash {
  top: -2px;
}
.pane-header {
  flex: none;
  height: 22px;
  display: flex;
  align-items: center;
  padding-left: 2px;
  font-size: 11px;
  font-weight: 700;
  cursor: pointer;
  border-top: 1px solid var(--vscode-sideBarSectionHeader-border);
  background: var(--vscode-sideBarSectionHeader-background);
  color: var(--vscode-sideBarSectionHeader-foreground);
}
.pane:first-of-type .pane-header {
  border-top: none;
}
.pane-header .twisty {
  font-size: 16px;
  margin: 0 2px;
}
.pane-title {
  margin-left: 2px;
  text-transform: uppercase;
  white-space: nowrap;
}
.pane-count {
  margin-left: 8px;
  padding: 0 6px;
  border-radius: 9px;
  font-size: 11px;
  font-weight: 400;
  background: var(--vscode-badge-background);
  color: var(--vscode-badge-foreground);
}
.pane-body {
  flex: 1;
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;
}
</style>
