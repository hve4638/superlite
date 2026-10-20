<script setup lang="ts">
import { sideBarPinned, toggleSideBarPinned, workbench } from '../model/workbench';

// 사이드바 제목 줄 — SideBar 가 제목·액션을 계산해 넘긴다. 별도 컴포넌트인 이유: 플로팅 탐색기는 카드가 섹션별로
// 나뉘어 제목 줄이 첫 카드(ExplorerView 의 title 슬롯) 안에 들어가고, 그 외에는 SideBar 가 직접 그린다
// (ticket sidebar-ui-cleanup)
defineProps<{
  title: string;
  actions: { icon: string; label: string; run: () => void }[];
}>();

/** 헤더 더블클릭 = 고정/해제 (사용자 결정 2026-09-22) — 액션 아이콘 위는 제외한다 (두 번 실행되므로).
 *  하위 섹션 헤더(추가 탐색기·Download·SCM·Remote pane)는 대상이 아니다 — 거기는 접기/펴기 그대로 */
function onDblClick(e: MouseEvent): void {
  if ((e.target as HTMLElement).closest('.title-actions')) return;
  toggleSideBarPinned();
}
</script>

<template>
  <div class="composite-title" @dblclick="onDblClick">
    <div class="title-label">{{ title }}</div>
    <div class="title-actions">
      <span
        v-for="a in actions"
        :key="a.icon"
        class="codicon"
        :class="a.icon"
        :title="a.label"
        @click="a.run()"
      />
      <!-- 고정/해제 — 플로팅(기본)은 편집기 위에 떠 있고, 고정하면 자리를 나눠 쓴다 (ticket floating-sidebar) -->
      <span
        class="codicon"
        :class="sideBarPinned() ? 'codicon-pinned' : 'codicon-pin'"
        :title="sideBarPinned() ? 'Unpin Side Bar' : 'Pin Side Bar'"
        @click="toggleSideBarPinned()"
      />
      <span
        v-if="workbench.activeViewlet !== 'search'"
        class="codicon codicon-ellipsis"
        title="Views and More Actions..."
      />
    </div>
  </div>
</template>

<style scoped>
.composite-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 35px;
  padding: 0 8px;
  flex-shrink: 0;
  user-select: none; /* 더블클릭이 글자를 선택하지 않게 */
}
.title-label {
  /* WHY: VS Code composite 타이틀은 11px 대문자 (font-weight 는 normal) */
  font-size: 11px;
  text-transform: uppercase;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* WHY: 기본 flex-shrink 1 이면 아이콘 묶음이 줄면서 줄바꿈된다 — 한 줄로 고정하고 폭은 제목 말줄임이 양보한다.
 *      최소 폭(Workbench SIDEBAR_MIN 170)에서도 최대 6개(120px)+패딩이 들어간다 (ticket sidebar-title-actions-wrap) */
.title-actions {
  display: flex;
  align-items: center;
  flex: none;
}
.title-actions .codicon {
  font-size: 16px;
  padding: 2px;
  border-radius: 5px;
  cursor: pointer;
}
.title-actions .codicon:hover {
  background: var(--vscode-toolbar-hoverBackground);
}
</style>
