<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { closeContextMenu, workbench, type ContextMenuItem } from '../model/workbench';

const menuEl = ref<HTMLElement | null>(null);
const pos = ref({ x: workbench.contextMenu.x, y: workbench.contextMenu.y });
const ready = ref(false);
/** 펼친 하위 메뉴 — 한 단계만. owner 는 그 하위 메뉴를 가진 항목의 순번 */
const sub = ref<{ owner: number; items: ContextMenuItem[]; x: number; y: number; ready: boolean } | null>(null);
const subEl = ref<HTMLElement | null>(null);

function runItem(item: ContextMenuItem, i = -1, ev?: MouseEvent): void {
  if (item.separator || item.enabled === false) return;
  if (item.submenu) {
    if (ev) openSub(i, item, ev.currentTarget as HTMLElement);
    return;
  }
  item.run?.();
  closeContextMenu();
}

/** 항목 오른쪽에 하위 메뉴를 붙인다 — 화면 밖으로 나가면 왼쪽·위로 반전 (본 메뉴와 같은 규칙) */
async function openSub(i: number, item: ContextMenuItem, el: HTMLElement): Promise<void> {
  if (sub.value?.owner === i) return;
  if (!item.submenu || item.enabled === false) {
    sub.value = null;
    return;
  }
  const at = el.getBoundingClientRect();
  sub.value = { owner: i, items: item.submenu, x: at.right, y: at.top - 5, ready: false };
  await nextTick();
  const r = subEl.value?.getBoundingClientRect();
  if (!r || sub.value?.owner !== i) return;
  if (sub.value.x + r.width > window.innerWidth) sub.value.x = Math.max(0, at.left - r.width);
  if (sub.value.y + r.height > window.innerHeight) sub.value.y = Math.max(0, window.innerHeight - r.height);
  sub.value.ready = true;
}

function hoverItem(item: ContextMenuItem, i: number, ev: MouseEvent): void {
  if (item.submenu) void openSub(i, item, ev.currentTarget as HTMLElement);
  else sub.value = null;
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeContextMenu();
    return;
  }
  // 니모닉 — 항목의 key 와 일치하면 그 항목 실행 (수식키 없이)
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  const hit = workbench.contextMenu.items.find((it) => it.key !== undefined && it.key === e.key.toLowerCase());
  if (hit) {
    e.preventDefault();
    e.stopPropagation();
    runItem(hit);
  }
}

onMounted(async () => {
  window.addEventListener('keydown', onKeydown, true);
  await nextTick();
  // 화면 밖으로 나가면 반대 방향으로 반전 (VS Code contextview 동작)
  const r = menuEl.value?.getBoundingClientRect();
  if (r) {
    let { x, y } = pos.value;
    if (x + r.width > window.innerWidth) x = Math.max(0, x - r.width);
    if (y + r.height > window.innerHeight) y = Math.max(0, y - r.height);
    pos.value = { x, y };
  }
  ready.value = true;
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown, true);
});
</script>

<template>
  <div
    class="ctx-backdrop"
    @mousedown="closeContextMenu()"
    @contextmenu.prevent="closeContextMenu()"
  >
    <div
      ref="menuEl"
      class="ctx-menu"
      :style="{ left: `${pos.x}px`, top: `${pos.y}px`, visibility: ready ? 'visible' : 'hidden' }"
      @mousedown.stop
      @contextmenu.stop.prevent
    >
      <template v-for="(item, i) in workbench.contextMenu.items" :key="i">
        <div v-if="item.separator" class="ctx-sep" />
        <div v-else-if="item.swatches" class="ctx-swatches">
          <button
            v-for="s in item.swatches"
            :key="s.color"
            class="ctx-swatch"
            :class="{ checked: s.checked }"
            :title="s.title"
            :style="{ background: s.color }"
            @click="s.run(); closeContextMenu()"
          />
        </div>
        <div
          v-else
          class="ctx-item"
          :class="{ disabled: item.enabled === false, open: sub?.owner === i }"
          @click="runItem(item, i, $event)"
          @mouseenter="hoverItem(item, i, $event)"
        >
          <span v-if="item.checked !== undefined" class="codicon ctx-check" :class="{ 'codicon-check': item.checked }" />
          <span class="ctx-label">{{ item.label }}</span>
          <span v-if="item.keybinding" class="ctx-kb">{{ item.keybinding }}</span>
          <span v-if="item.submenu" class="codicon codicon-chevron-right ctx-sub" />
        </div>
      </template>
    </div>
    <div
      v-if="sub"
      ref="subEl"
      class="ctx-menu"
      :style="{ left: `${sub.x}px`, top: `${sub.y}px`, visibility: sub.ready ? 'visible' : 'hidden' }"
      @mousedown.stop
      @contextmenu.stop.prevent
    >
      <template v-for="(item, i) in sub.items" :key="i">
        <div v-if="item.separator" class="ctx-sep" />
        <div v-else class="ctx-item" :class="{ disabled: item.enabled === false }" @click="runItem(item)">
          <span v-if="item.checked !== undefined" class="codicon ctx-check" :class="{ 'codicon-check': item.checked }" />
          <span class="ctx-label">{{ item.label }}</span>
          <span v-if="item.keybinding" class="ctx-kb">{{ item.keybinding }}</span>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.ctx-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2500;
}
.ctx-menu {
  position: fixed;
  min-width: 160px;
  padding: 4px 0;
  box-sizing: border-box;
  background: var(--vscode-menu-background);
  color: var(--vscode-menu-foreground);
  border: 1px solid var(--vscode-menu-border);
  border-radius: 8px;
  box-shadow: var(--vscode-shadow-lg);
  font-size: 13px;
}
.ctx-item {
  display: flex;
  align-items: center;
  height: 24px;
  margin: 0 4px;
  border-radius: 6px;
  cursor: default;
  white-space: nowrap;
}
.ctx-item:not(.disabled):hover,
.ctx-item.open {
  background: var(--vscode-menu-selectionBackground);
  color: var(--vscode-menu-selectionForeground);
}
.ctx-check {
  width: 16px;
  margin-left: 4px;
  font-size: 14px;
}
.ctx-sub {
  margin-right: 8px;
  font-size: 14px;
}
.ctx-item.disabled {
  opacity: 0.4;
}
.ctx-label {
  flex: 1 1 auto;
  padding: 0 26px;
}
.ctx-kb {
  flex: 2 1 auto;
  padding: 0 26px;
  text-align: right;
  opacity: 0.7;
}
.ctx-item:not(.disabled):hover .ctx-kb {
  opacity: 1;
}
.ctx-swatches {
  display: flex;
  gap: 6px;
  padding: 4px 10px;
}
.ctx-swatch {
  width: 22px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: 3px;
  cursor: pointer;
}
.ctx-swatch.checked,
.ctx-swatch:hover {
  outline: 2px solid var(--vscode-menu-foreground);
  outline-offset: 2px;
}
.ctx-swatch:hover:not(.checked) {
  outline-color: var(--vscode-menu-separatorBackground);
}
.ctx-sep {
  height: 1px;
  margin: 5px 0;
  background: var(--vscode-menu-separatorBackground);
}
</style>
