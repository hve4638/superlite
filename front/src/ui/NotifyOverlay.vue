<script setup lang="ts">
/**
 * 웹의 알림 상자 (ticket topmost-notify-window) — 앱은 항상 위 알림 창을 따로 띄우지만 웹은 그럴 수 없어 같은 상자(notify/box)를
 * 본 창 안에 겹쳐 그린다. 끌어서 옮기고, 우클릭 메뉴의 "숨기기" 로 감추고, 'View: Show Notification Window' 로 다시 띄운다.
 * 자리는 앱의 알림 창처럼 가까운 모서리를 고정한다 — 화면 오른쪽 절반이면 오른쪽 끝, 아래쪽 절반이면 아래 끝이 그대로이고 상자가 반대쪽으로 자란다.
 * 자리는 기억하지 않는다(새로고침하면 오른쪽 아래). 앱에서는 그리지 않는다
 */
import { onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { tauri } from '../model/tauri';
import { attachNotifyOverlay, notifyOverlay, runNotifyGo } from '../model/notifyWindow';
import { setNotifySetting } from '../model/notifyFeed';
import { openContextMenu } from '../model/workbench';
import { mountNotifyBox } from '../notify/box';

const enabled = !tauri;
const el = ref<HTMLElement | null>(null);
/** 고정 모서리와 그 모서리에서의 거리(px). 처음은 토스트 자리처럼 오른쪽 아래(상태 표시줄 위) */
const at = reactive({ h: 'right' as 'left' | 'right', v: 'bottom' as 'top' | 'bottom', dx: 12, dy: 30 });
let grab = { x: 0, y: 0 };

function place(left: number, top: number): void {
  const r = el.value!.getBoundingClientRect();
  at.h = 'left';
  at.v = 'top';
  at.dx = Math.max(0, Math.min(innerWidth - r.width, left));
  at.dy = Math.max(0, Math.min(innerHeight - r.height, top));
}

onMounted(() => {
  if (!el.value) return;
  attachNotifyOverlay(mountNotifyBox(el.value, {
    dragStart: (e) => {
      const r = el.value!.getBoundingClientRect();
      grab = { x: e.clientX - r.left, y: e.clientY - r.top };
      place(r.left, r.top);
    },
    dragMove: (e) => place(e.clientX - grab.x, e.clientY - grab.y),
    // 놓은 자리에서 가까운 모서리를 고정한다 — 상자가 줄고 늘 때 가장자리 쪽이 움직이지 않게
    dragEnd: () => {
      const r = el.value!.getBoundingClientRect();
      const right = r.left + r.width / 2 > innerWidth / 2;
      const bottom = r.top + r.height / 2 > innerHeight / 2;
      at.h = right ? 'right' : 'left';
      at.v = bottom ? 'bottom' : 'top';
      at.dx = right ? innerWidth - r.right : r.left;
      at.dy = bottom ? innerHeight - r.bottom : r.top;
    },
    // 숨기기 = 종 뷰 "Show the notification box" 끄기 (ticket notify-box-taskbar-hide-sync)
    menu: (e) => openContextMenu(e.clientX, e.clientY, [{ label: '숨기기', run: () => setNotifySetting('enabled', false) }]),
    go: (it) => runNotifyGo(it.id),
  }));
});
onBeforeUnmount(() => attachNotifyOverlay(null));
</script>

<template>
  <div
    v-if="enabled"
    v-show="notifyOverlay.shown"
    ref="el"
    class="notify-overlay"
    :style="{ [at.h]: `${at.dx}px`, [at.v]: `${at.dy}px` }"
  />
</template>

<style scoped>
/* 편집기 위에, 토스트(50) 바로 아래 — 같은 오른쪽 아래에 뜬 토스트가 상자를 가린다. 메모 층(1500)도 위에 온다 */
.notify-overlay {
  position: fixed;
  z-index: 45;
}
</style>
