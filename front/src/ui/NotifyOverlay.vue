<script setup lang="ts">
/**
 * 웹의 알림 상자 (ticket topmost-notify-window) — 앱은 항상 위 알림 창을 따로 띄우지만 웹은 그럴 수 없어 같은 상자(notify/box)를
 * 본 창 안에 겹쳐 그린다. 끌어서 옮기고, 우클릭 메뉴의 "숨기기" 로 감추고, 'View: Show Notification Window' 로 다시 띄운다.
 * 자리는 앱의 알림 창처럼 가까운 모서리를 고정한다 — 화면 오른쪽 절반이면 오른쪽 끝, 아래쪽 절반이면 아래 끝이 그대로이고 상자가 반대쪽으로 자란다.
 * 가장자리를 끌어 크기를 바꾸고 우클릭 메뉴로 형태(한 줄·두 줄)·글자 크기를 고른다 (ticket notify-box-per-monitor-layouts).
 * 같은 것을 설정 탭 Notifications 에서도 고친다 — 지금 상자를 model 의 notifyBox 에 적고, 거기서 고친 것을 patch 로 받는다.
 * 자리와 크기·형태는 기억하지 않는다(새로고침하면 오른쪽 아래의 처음 모양). 앱에서는 그리지 않는다
 */
import { onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { tauri } from '../model/tauri';
import { attachNotifyOverlay, notifyBox, notifyOverlay, runNotifyGo } from '../model/notifyWindow';
import { setNotifySetting } from '../model/notifyFeed';
import { openContextMenu } from '../model/workbench';
import { mountNotifyBox, type NotifyBox, type NotifyEdge } from '../notify/box';
import { DEFAULT_LAYOUT, NOTIFY_FONTS, NOTIFY_MIN_HEIGHT, NOTIFY_MIN_WIDTH, type NotifyLayout, type NotifyLayoutPatch } from '../notify/shared';

const enabled = !tauri;
const el = ref<HTMLElement | null>(null);
/** 고정 모서리와 그 모서리에서의 거리(px). 처음은 토스트 자리처럼 오른쪽 아래(상태 표시줄 위) */
const at = reactive({ h: 'right' as 'left' | 'right', v: 'bottom' as 'top' | 'bottom', dx: 12, dy: 30 });
let grab = { x: 0, y: 0 };
/** 크기·형태·글자 크기 (ticket notify-box-per-monitor-layouts) — 가장자리를 끌고 우클릭 메뉴로 고른다. 자리처럼 기억하지 않는다 */
let layout: NotifyLayout = DEFAULT_LAYOUT;
let box: NotifyBox | null = null;
function setLayout(patch: Partial<NotifyLayout>): void {
  layout = { ...layout, ...patch };
  box?.layout(layout);
  publish();
}
/** 지금 상자를 설정 탭에 — 내용에 맞춘 높이는 잰 값이다(숨긴 동안은 잴 수 없어 마지막 값을 둔다) */
function publish(): void {
  const h = layout.height ?? (Math.round(el.value?.getBoundingClientRect().height ?? 0) || notifyBox.layout?.height || NOTIFY_MIN_HEIGHT);
  notifyBox.layout = { fit: layout.height === null, form: layout.form, font: layout.font, width: layout.width, height: h, monitor: '', separate: false };
}
/** 설정 탭에서 고친 것 — 창 안으로 맞춘다. 고정 모서리가 제자리에 남는다 */
function patchLayout(p: NotifyLayoutPatch): void {
  const next: Partial<NotifyLayout> = {};
  if (p.form) next.form = p.form;
  if (p.font !== undefined) next.font = p.font;
  if (p.width !== undefined) next.width = clamp(p.width, NOTIFY_MIN_WIDTH, innerWidth);
  if (p.height !== undefined) next.height = clamp(p.height, NOTIFY_MIN_HEIGHT, innerHeight);
  else if (p.fit !== undefined) next.height = p.fit ? null : notifyBox.layout?.height ?? NOTIFY_MIN_HEIGHT;
  setLayout(next);
}
/** 크기를 바꾸는 중 — 잡은 가장자리, 누른 자리, 그때의 상자 사각형 */
let rs: { edge: NotifyEdge; x: number; y: number; r: DOMRect } | null = null;
let sizeWatch: ResizeObserver | null = null;

function placeX(left: number): void {
  at.h = 'left';
  at.dx = Math.max(0, Math.min(innerWidth - el.value!.getBoundingClientRect().width, left));
}
function placeY(top: number): void {
  at.v = 'top';
  at.dy = Math.max(0, Math.min(innerHeight - el.value!.getBoundingClientRect().height, top));
}
/** 놓은 자리에서 가까운 모서리를 고정한다 — 상자가 줄고 늘 때 가장자리 쪽이 움직이지 않게 */
function anchor(): void {
  const r = el.value!.getBoundingClientRect();
  const right = r.left + r.width / 2 > innerWidth / 2;
  const bottom = r.top + r.height / 2 > innerHeight / 2;
  at.h = right ? 'right' : 'left';
  at.v = bottom ? 'bottom' : 'top';
  at.dx = right ? innerWidth - r.right : r.left;
  at.dy = bottom ? innerHeight - r.bottom : r.top;
}
const clamp = (v: number, min: number, max: number): number => Math.round(Math.max(min, Math.min(max, v)));

onMounted(() => {
  if (!el.value) return;
  box = mountNotifyBox(el.value, {
    dragStart: (e) => {
      const r = el.value!.getBoundingClientRect();
      grab = { x: e.clientX - r.left, y: e.clientY - r.top };
      placeX(r.left);
      placeY(r.top);
    },
    dragMove: (e) => {
      placeX(e.clientX - grab.x);
      placeY(e.clientY - grab.y);
    },
    dragEnd: anchor,
    // 숨기기 = 종 뷰 "Show the notification box" 끄기 (ticket notify-box-taskbar-hide-sync). 형태·글자 크기는 앱의 알림 창 메뉴와 같은 항목이다
    menu: (e) => openContextMenu(e.clientX, e.clientY, [
      { label: '숨기기', icon: 'eye-closed', run: () => setNotifySetting('enabled', false) },
      { separator: true },
      { label: '한 줄', checked: layout.form === 'line', run: () => setLayout({ form: 'line' }) },
      { label: '두 줄', checked: layout.form === 'twoLine', run: () => setLayout({ form: 'twoLine' }) },
      { separator: true },
      {
        label: '글자 크기',
        icon: 'text-size',
        submenu: [
          { label: '폭을 따라', checked: layout.font === 0, run: () => setLayout({ font: 0 }) },
          ...NOTIFY_FONTS.map((f) => ({ label: String(f), checked: layout.font === f, run: () => setLayout({ font: f }) })),
        ],
      },
      { label: '내용에 맞춤', icon: 'screen-normal', enabled: layout.height !== null, run: () => setLayout({ height: null }) },
    ]),
    go: (it) => runNotifyGo(it.id),
    // 왼쪽·오른쪽만 끌면 폭만 바뀌고 높이는 내용을 따른다. 위·아래를 끌면 높이가 정해져 비어도 그 크기다
    resize: {
      start: (edge, e) => {
        const r = el.value!.getBoundingClientRect();
        rs = { edge, x: e.clientX, y: e.clientY, r };
        placeX(r.left);
        if (/[ns]/.test(edge)) {
          setLayout({ width: Math.round(r.width), height: Math.round(r.height) });
          placeY(r.top);
        }
      },
      move: (e) => {
        if (!rs) return;
        const { edge, r } = rs;
        const [dx, dy] = [e.clientX - rs.x, e.clientY - rs.y];
        let [left, top, w, h] = [r.left, r.top, r.width, r.height];
        if (edge.includes('e')) w = clamp(r.width + dx, NOTIFY_MIN_WIDTH, innerWidth - r.left);
        if (edge.includes('w')) {
          w = clamp(r.width - dx, NOTIFY_MIN_WIDTH, r.right);
          left = r.right - w;
        }
        if (edge.includes('s')) h = clamp(r.height + dy, NOTIFY_MIN_HEIGHT, innerHeight - r.top);
        if (edge.includes('n')) {
          h = clamp(r.height - dy, NOTIFY_MIN_HEIGHT, r.bottom);
          top = r.bottom - h;
        }
        setLayout(layout.height === null ? { width: w } : { width: w, height: h });
        placeX(left);
        if (layout.height !== null) placeY(top);
      },
      end: () => {
        rs = null;
        anchor();
      },
    },
  });
  attachNotifyOverlay(box, patchLayout);
  // 내용에 맞춘 높이는 알림이 오고 갈 때 바뀐다
  sizeWatch = new ResizeObserver(publish);
  sizeWatch.observe(el.value);
  publish();
});
onBeforeUnmount(() => {
  sizeWatch?.disconnect();
  attachNotifyOverlay(null);
});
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
