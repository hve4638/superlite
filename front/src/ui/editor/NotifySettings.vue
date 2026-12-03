<script setup lang="ts">
// 설정 탭의 Notifications 분류 (ticket notify-box-options-design, 사용자 결정 2026-11-22·23) — 알림 상자·소리·작업 표시줄 깜빡임과
// 거르기(Silent·Hide), 상자 관리, 모양. 디자인 원본은 ws docs/design/notify-settings-page.html(후보 A)·notify-box-colors.html.
// 값은 바꾸는 즉시 settings.json 에 남는다 (setNotifySetting). Size and layout 만은 설정이 아니라 지금 상자의 것이다 — 우클릭 메뉴·가장자리
// 끌기와 같은 것을 여기서도 고친다(setNotifyLayout, 사용자 지시 2026-12-03). 앱은 상자가 놓인 모니터의 기록이 바뀐다
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { notifyLook, setNotifySetting } from '../../model/notifyFeed';
import { notifyBox, setNotifyLayout } from '../../model/notifyWindow';
import { DEFAULTS, settings, type NotifyColorMode, type NotifyThreshold, type Settings } from '../../model/settings';
import { inApp } from '../../model/window';
import {
  BOX_EFFECTS, dotHex, EFFECT_PARAMS, NOTIFY_COLORS, NOTIFY_FONTS, NOTIFY_MIN_HEIGHT, NOTIFY_MIN_WIDTH, ROW_EFFECTS,
  type BoxEffect, type DotColor, type EffectId, type EffectParam, type NotifyForm, type RowEffect,
} from '../../notify/shared';
import { mountNotifyBox, type NotifyBox } from '../../notify/box';
import { NOTIFY_SOUND_LABEL, NOTIFY_SOUNDS, playNotifySound, type NotifySound } from '../../notify/sound';

type NW = Settings['notifyWindow'];
type Section = 'silent' | 'hide';
const DISMISS: [number, string][] = [[0, 'When the card is viewed'], [30, 'After 30 s'], [60, 'After 1 min'], [300, 'After 5 min'], [900, 'After 15 min']];
const KEEP = [50, 200, 1000];
const DENSITY: [NW['density'], string][] = [['compact', 'Compact'], ['normal', 'Normal'], ['roomy', 'Roomy']];
const FORMS: [NotifyForm, string][] = [['line', 'One line'], ['twoLine', 'Two lines']];
const COLORS: DotColor[] = [...NOTIFY_COLORS, 'none'];
/** 슬라이더 칸 — 왼쪽 끝이 off, 칸을 오를수록 더 높은 우선순위까지 걸린다 */
const STOPS: NotifyThreshold[] = ['off', 'idle', 'low', 'default', 'high'];
const STOP_LABEL = ['Off', 'Idle', 'Low', 'Default', 'High'];
const BOX_EFFECT_LABEL: Record<BoxEffect, string> = { glow: 'Inner glow', breathe: 'Breathe', sheen: 'Sheen' };
const ROW_EFFECT_LABEL: Record<RowEffect, string> = { tint: 'Row tint', ripple: 'Dot ripple' };
const EFFECT_LABEL: Record<EffectId, string> = { ...BOX_EFFECT_LABEL, ...ROW_EFFECT_LABEL };
const EVERY: [number, string][] = [[5, '5 s'], [10, '10 s'], [15, '15 s'], [30, '30 s'], [60, '1 min'], [120, '2 min']];
const SECTIONS: { key: Section; label: string; desc: string; prio: 'silentPriority' | 'hidePriority' }[] = [
  {
    key: 'silent', label: 'Silent', prio: 'silentPriority',
    desc: 'Listed in the bell view only: no box, no sound, no unread count. Add colors, and drag the bar to include a priority and everything below it.',
  },
  { key: 'hide', label: 'Hide', prio: 'hidePriority', desc: 'Listed under Hidden in the bell view only.' },
];

const nw = computed(() => settings.notifyWindow);
const colorName = (c: DotColor): string => (c === 'none' ? 'No color' : c);
const val = (e: Event): string => (e.target as HTMLInputElement | HTMLSelectElement).value;
const checked = (e: Event): boolean => (e.target as HTMLInputElement).checked;

// ---- Silent·Hide

/** + 를 눌러 연 색 고르기 창 — 어느 섹션의 것인지 */
const pop = ref<Section | null>(null);
const free = computed(() => COLORS.filter((c) => nw.value.colors[c] === 'show'));
const colorsOf = (sec: Section): DotColor[] => COLORS.filter((c) => nw.value.colors[c] === sec);
const stopOf = (sec: Section): number => STOPS.indexOf(nw.value[sec === 'silent' ? 'silentPriority' : 'hidePriority']);
/** Silent 기준이 Hide 기준과 같거나 낮으면 Silent 는 걸리는 알림이 없다(먼저 Hide 에 걸린다) — 슬라이더를 회색으로 */
const silentDead = computed(() => stopOf('silent') > 0 && stopOf('hide') > 0 && stopOf('silent') <= stopOf('hide'));

function setColor(c: DotColor, mode: NotifyColorMode): void {
  setNotifySetting('colors', { ...nw.value.colors, [c]: mode });
  if (free.value.length === 0) pop.value = null;
}
function isDefault(sec: Section): boolean {
  return colorsOf(sec).length === 0 && stopOf(sec) === 0;
}
function reset(sec: Section): void {
  const colors = { ...nw.value.colors };
  for (const c of COLORS) if (colors[c] === sec) colors[c] = 'show';
  setNotifySetting('colors', colors);
  setNotifySetting(sec === 'silent' ? 'silentPriority' : 'hidePriority', 'off');
  pop.value = null;
}
/** 끄는 동안은 화면만, 놓으면 저장 */
function slide(prio: 'silentPriority' | 'hidePriority', e: Event, save: boolean): void {
  const t = STOPS[Number(val(e))];
  if (save) setNotifySetting(prio, t);
  else settings.notifyWindow[prio] = t;
}

function closePop(e: Event): void {
  if (pop.value && !(e.target as Element).closest?.('.pop, .plus')) pop.value = null;
}
function escPop(e: KeyboardEvent): void {
  if (pop.value && e.key === 'Escape') pop.value = null;
}
onMounted(() => {
  document.addEventListener('pointerdown', closePop);
  document.addEventListener('keydown', escPop);
});
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', closePop);
  document.removeEventListener('keydown', escPop);
});

// ---- 빛 효과 — 칩을 눌러 켜고 끈다 (여러 개를 함께)

function toggle<K extends 'effects' | 'repeatEffects' | 'rowEffects'>(key: K, v: NW[K][number]): void {
  const cur = nw.value[key] as string[];
  const on = !cur.includes(v);
  setNotifySetting(key, (on ? [...cur, v] : cur.filter((x) => x !== v)) as NW[K]);
  if (on) previewOne(v);
}
/** 켠 상자 효과(On arrival·Repeat 어느 쪽이든)의 옵션 묶음 — 효과 순서대로 */
const usedBox = computed(() => BOX_EFFECTS.filter((e) => nw.value.effects.includes(e) || nw.value.repeatEffects.includes(e)));
const fmt = (v: number, p: EffectParam): string => (p.unit === 's' ? `${v.toFixed(1)} s` : `${v}${p.unit ? ` ${p.unit}` : ''}`);
/** 옵션 하나 — 끄는 동안은 화면만, 놓으면 저장하고 그 효과를 미리보기 */
function setParam(id: EffectId, p: EffectParam, v: number, save: boolean): void {
  if (!save) {
    settings.notifyWindow.effectOptions[id][p.key] = v;
    return;
  }
  setNotifySetting('effectOptions', { ...nw.value.effectOptions, [id]: { ...nw.value.effectOptions[id], [p.key]: v } });
  previewOne(id);
}

// ---- 미리보기 — 실제 상자(notify/box)에 보기 줄 둘. 설정이 바뀌면 모양·효과를 따라가고, Repeat 이 있으면 실제 상자처럼 반복한다

const previewEl = ref<HTMLElement | null>(null);
let preview: NotifyBox | null = null;
const SAMPLES = [
  { color: 'yellow', title: 'refactor-auth', message: 'Needs input' },
  { color: 'red', title: 'api-server', message: 'Build failed' },
] as const;
/** 보기 줄을 다시 올린다 — 맨 위 줄이 새로 와서 On arrival 효과가 난다 */
function playArrival(): void {
  for (const [i, it] of SAMPLES.entries()) preview?.add({ ...it, id: `preview-${i}`, key: `preview-${i}`, src: '', go: false, at: Date.now() });
}
function playRepeat(): void {
  preview?.look(notifyLook());
  preview?.play(nw.value.repeatEffects, nw.value.rowEffects, true);
}
/** 바꾼 효과만 한 번 — 바뀐 설정을 먼저 넘긴다(설정을 지켜보는 watch 는 이보다 늦다) */
function previewOne(id: EffectId): void {
  preview?.look(notifyLook());
  if ((BOX_EFFECTS as readonly string[]).includes(id)) preview?.play([id as BoxEffect], [], false);
  else preview?.play([], [id as RowEffect], false);
}
onMounted(() => {
  if (!previewEl.value) return;
  const noop = (): void => {};
  preview = mountNotifyBox(previewEl.value, { dragStart: noop, dragMove: noop, dragEnd: noop, menu: noop, go: noop });
  preview.look(notifyLook());
  playArrival();
});
watch(notifyLook, (l) => preview?.look(l), { deep: true });

// ---- 크기·형태·글자 크기 — 지금 상자의 것(상자가 아직 없으면 null 이라 고칠 수 없다)

const box = computed(() => notifyBox.layout);
/** 폭·높이 — 입력을 마치면(Enter·포커스 이동) 보낸다. 범위 밖의 값은 상자 쪽이 맞추고 맞춘 값이 돌아온다 */
function setSize(key: 'width' | 'height', e: Event): void {
  const v = Math.round(Number(val(e)));
  if (v > 0) setNotifyLayout({ [key]: v });
  else (e.target as HTMLInputElement).value = String(box.value?.[key] ?? '');
}

// ---- 소리 — 고르면, 음량은 놓으면 한 번 들려준다

function setSound(e: Event): void {
  setNotifySetting('sound', val(e) as NotifySound);
  playNotifySound(nw.value.sound, nw.value.soundVolume);
}
function setVolume(e: Event, save: boolean): void {
  const v = Number(val(e));
  if (!save) {
    settings.notifyWindow.soundVolume = v;
    return;
  }
  setNotifySetting('soundVolume', v);
  playNotifySound(nw.value.sound, v);
}
</script>

<template>
  <div class="notify-settings">
    <section>
      <h2>Alerts</h2>
      <p class="desc">What happens when a notification arrives. The bell and speaker under the bell view switch the first two.</p>
      <label class="chk">
        <input type="checkbox" :checked="nw.enabled" @change="setNotifySetting('enabled', checked($event))">
        Show the notification box
      </label>
      <label class="chk">
        <input type="checkbox" :checked="nw.soundEnabled" @change="setNotifySetting('soundEnabled', checked($event))">
        Play a sound
      </label>
      <div class="indent" :class="{ dim: !nw.soundEnabled }">
        <label class="opt">
          <span class="lab">Sound</span>
          <select class="select" :value="nw.sound" @change="setSound($event)">
            <option v-for="s in NOTIFY_SOUNDS" :key="s" :value="s">{{ NOTIFY_SOUND_LABEL[s] }}</option>
          </select>
        </label>
        <label class="opt">
          <span class="lab">Volume</span>
          <input type="range" min="0" max="100" step="5" :value="nw.soundVolume" @input="setVolume($event, false)" @change="setVolume($event, true)">
          <span class="num">{{ nw.soundVolume }}%</span>
          <span class="reset small" :class="{ hidden: nw.soundVolume === DEFAULTS.notifyWindow.soundVolume }" title="Reset to default" @click.prevent="setNotifySetting('soundVolume', DEFAULTS.notifyWindow.soundVolume)"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M3.2 6.2A5 5 0 1 1 3.4 10.4" /><path d="M2.6 3.2v3.2h3.2" /></svg></span>
        </label>
      </div>
      <label v-if="inApp" class="chk">
        <input type="checkbox" :checked="nw.taskbarFlash" @change="setNotifySetting('taskbarFlash', checked($event))">
        Flash the taskbar icon
      </label>
      <div class="fx-wrap">
        <div class="fx-form">
          <div class="opt chips-opt">
            <span class="lab">On arrival</span>
            <div class="chips">
              <span v-for="e in BOX_EFFECTS" :key="e" class="chip" :class="{ on: nw.effects.includes(e) }" @click="toggle('effects', e)">{{ BOX_EFFECT_LABEL[e] }}</span>
            </div>
          </div>
          <div class="opt chips-opt">
            <span class="lab">Repeat</span>
            <div class="chips">
              <span v-for="e in BOX_EFFECTS" :key="e" class="chip" :class="{ on: nw.repeatEffects.includes(e) }" @click="toggle('repeatEffects', e)">{{ BOX_EFFECT_LABEL[e] }}</span>
            </div>
            <span class="hint">None plays once</span>
          </div>
          <label class="opt" :class="{ dim: nw.repeatEffects.length === 0 }">
            <span class="lab">Every</span>
            <select class="select short" :value="nw.repeatSeconds" @change="setNotifySetting('repeatSeconds', Number(val($event)))">
              <option v-for="[v, l] in EVERY" :key="v" :value="v">{{ l }}</option>
            </select>
            <span class="hint">While the box has notifications</span>
          </label>
          <div v-for="id in usedBox" :key="id" class="params">
            <div class="params-title">{{ EFFECT_LABEL[id] }}</div>
            <label v-for="p in EFFECT_PARAMS[id]" :key="p.key" class="param">
              <span class="pl">{{ p.label }}</span>
              <input
                type="range" :min="p.min" :max="p.max" :step="p.step" :value="nw.effectOptions[id][p.key]"
                @input="setParam(id, p, Number(val($event)), false)" @change="setParam(id, p, Number(val($event)), true)"
              >
              <span class="pv">{{ fmt(nw.effectOptions[id][p.key], p) }}</span>
              <span class="reset small" :class="{ hidden: nw.effectOptions[id][p.key] === p.def }" title="Reset to default" @click.prevent="setParam(id, p, p.def, true)"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M3.2 6.2A5 5 0 1 1 3.4 10.4" /><path d="M2.6 3.2v3.2h3.2" /></svg></span>
            </label>
          </div>
          <div class="opt chips-opt">
            <span class="lab">Row effect</span>
            <div class="chips">
              <span v-for="e in ROW_EFFECTS" :key="e" class="chip" :class="{ on: nw.rowEffects.includes(e) }" @click="toggle('rowEffects', e)">{{ ROW_EFFECT_LABEL[e] }}</span>
            </div>
            <span class="hint">On the new row, and on every row when repeating</span>
          </div>
          <div v-for="id in nw.rowEffects" :key="id" class="params">
            <div class="params-title">{{ EFFECT_LABEL[id] }}</div>
            <label v-for="p in EFFECT_PARAMS[id]" :key="p.key" class="param">
              <span class="pl">{{ p.label }}</span>
              <input
                type="range" :min="p.min" :max="p.max" :step="p.step" :value="nw.effectOptions[id][p.key]"
                @input="setParam(id, p, Number(val($event)), false)" @change="setParam(id, p, Number(val($event)), true)"
              >
              <span class="pv">{{ fmt(nw.effectOptions[id][p.key], p) }}</span>
              <span class="reset small" :class="{ hidden: nw.effectOptions[id][p.key] === p.def }" title="Reset to default" @click.prevent="setParam(id, p, p.def, true)"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M3.2 6.2A5 5 0 1 1 3.4 10.4" /><path d="M2.6 3.2v3.2h3.2" /></svg></span>
            </label>
          </div>
        </div>
        <div class="fx-preview">
          <div class="preview-cap">Preview</div>
          <div class="preview-stage"><div ref="previewEl" /></div>
          <div class="preview-btns">
            <button class="btn" @click="playArrival()">Play arrival</button>
            <button class="btn" :disabled="nw.repeatEffects.length === 0" @click="playRepeat()">Play repeat</button>
          </div>
        </div>
      </div>
    </section>

    <section v-for="s in SECTIONS" :key="s.key" class="filter">
      <div class="sec-head">
        <h2>{{ s.label }}</h2>
        <span class="reset" :class="{ off: isDefault(s.key) }" title="Reset to default" @click="reset(s.key)">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M3.2 6.2A5 5 0 1 1 3.4 10.4" /><path d="M2.6 3.2v3.2h3.2" /></svg>
        </span>
      </div>
      <p class="desc">{{ s.desc }}</p>
      <div class="dots">
        <span
          v-for="c in colorsOf(s.key)"
          :key="c"
          class="cdot"
          :class="{ none: c === 'none' }"
          :style="{ background: dotHex(c) }"
          :title="`${colorName(c)}: click to remove`"
          @click="setColor(c, 'show')"
        />
        <span v-if="free.length" class="plus" title="Add a color" @click="pop = pop === s.key ? null : s.key" />
        <div v-if="pop === s.key" class="pop">
          <span
            v-for="c in free"
            :key="c"
            class="cdot"
            :class="{ none: c === 'none' }"
            :style="{ background: dotHex(c) }"
            :title="`${s.label} ${colorName(c)}`"
            @click="setColor(c, s.key)"
          />
        </div>
      </div>
      <div class="prio" :class="{ dead: s.key === 'silent' && silentDead }" :title="s.key === 'silent' && silentDead ? 'No effect: these priorities are already hidden' : ''">
        <div class="track" :style="{ '--f': stopOf(s.key) / (STOPS.length - 1) }">
          <span class="rail">
            <span class="fill" />
            <span v-for="i in STOPS.length - 2" :key="i" class="tick" :style="{ left: `calc(7.5px + (100% - 15px) * ${i / (STOPS.length - 1)} - 1px)` }" />
          </span>
          <input
            type="range" min="0" :max="STOPS.length - 1" step="1" :value="stopOf(s.key)"
            @input="slide(s.prio, $event, false)" @change="slide(s.prio, $event, true)"
          >
        </div>
      </div>
      <div class="ticks">
        <span v-for="(l, i) in STOP_LABEL" :key="l" :class="{ on: i === stopOf(s.key) }">{{ l }}</span>
      </div>
    </section>

    <section>
      <h2>Box</h2>
      <p class="desc">The notification box keeps notifications on top of other windows.</p>
      <label class="opt">
        <span class="lab">Remove</span>
        <select class="select" :value="nw.dismissSeconds" @change="setNotifySetting('dismissSeconds', Number(val($event)))">
          <option v-for="[v, l] in DISMISS" :key="v" :value="v">{{ l }}</option>
        </select>
        <span class="hint">Removes from the box only; the bell view keeps it</span>
      </label>
      <label class="opt">
        <span class="lab">Keep</span>
        <select class="select" :value="nw.keepInactive" @change="setNotifySetting('keepInactive', Number(val($event)))">
          <option v-for="k in KEEP" :key="k" :value="k">{{ k }} inactive</option>
        </select>
        <span class="hint">Older inactive notifications are deleted beyond this count</span>
      </label>
      <label v-if="inApp" class="chk" title="Hide while a fullscreen app (video, slides, game) is in front, and show again after">
        <input type="checkbox" :checked="nw.hideInFullscreen" @change="setNotifySetting('hideInFullscreen', checked($event))">
        Hide during fullscreen apps
      </label>
    </section>

    <section>
      <h2>Look</h2>
      <label class="opt">
        <span class="lab">Opacity</span>
        <input
          type="range" min="30" max="100" step="5" :value="nw.opacity"
          @input="settings.notifyWindow.opacity = Number(val($event))"
          @change="setNotifySetting('opacity', Number(val($event)))"
        >
        <span class="num">{{ nw.opacity }}%</span>
        <span class="reset small" :class="{ hidden: nw.opacity === DEFAULTS.notifyWindow.opacity }" title="Reset to default" @click.prevent="setNotifySetting('opacity', DEFAULTS.notifyWindow.opacity)"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M3.2 6.2A5 5 0 1 1 3.4 10.4" /><path d="M2.6 3.2v3.2h3.2" /></svg></span>
        <span class="hint">Background only; text stays solid</span>
      </label>
      <label class="opt">
        <span class="lab">Density</span>
        <select class="select" :value="nw.density" @change="setNotifySetting('density', val($event) as NW['density'])">
          <option v-for="[v, l] in DENSITY" :key="v" :value="v">{{ l }}</option>
        </select>
      </label>
    </section>

    <section>
      <h2>Size and layout</h2>
      <p class="desc">
        <template v-if="inApp">Remembered per monitor. These are for the monitor the box is on now<template v-if="box?.monitor"> ({{ box.monitor }})</template>; move the box to another monitor to set that one.</template>
        <template v-else>Not remembered in the browser: these reset when the page reloads.</template>
        You can also drag the edges of the box, or right-click it.
      </p>
      <p v-if="!box" class="desc">Show the notification box to change these.</p>
      <div :class="{ dim: !box }">
        <label class="opt">
          <span class="lab">Layout</span>
          <select class="select" :disabled="!box" :value="box?.form" @change="setNotifyLayout({ form: val($event) as NotifyForm })">
            <option v-for="[v, l] in FORMS" :key="v" :value="v">{{ l }}</option>
          </select>
          <span class="hint">Two lines puts the card name and elapsed time under the message</span>
        </label>
        <label class="opt">
          <span class="lab">Text size</span>
          <select class="select" :disabled="!box" :value="box?.font" @change="setNotifyLayout({ font: Number(val($event)) })">
            <option :value="0">Follow the width</option>
            <option v-for="f in NOTIFY_FONTS" :key="f" :value="f">{{ f }} px</option>
          </select>
          <span class="hint">Rows, dots and spacing scale with the text</span>
        </label>
        <label class="opt">
          <span class="lab">Width</span>
          <input class="numin" type="number" :min="NOTIFY_MIN_WIDTH" step="10" :disabled="!box" :value="box?.width" @change="setSize('width', $event)">
          <span class="hint">px</span>
        </label>
        <div class="opt">
          <span class="lab">Height</span>
          <select class="select short" :disabled="!box" :value="box?.fit ? 'fit' : 'fixed'" @change="setNotifyLayout({ fit: val($event) === 'fit' })">
            <option value="fit">Fit content</option>
            <option value="fixed">Fixed</option>
          </select>
          <template v-if="box && !box.fit">
            <input class="numin" type="number" :min="NOTIFY_MIN_HEIGHT" step="10" :value="box.height" @change="setSize('height', $event)">
            <span class="hint">px. The box keeps this size even when empty</span>
          </template>
          <span v-else class="hint">Grows and shrinks with the notifications</span>
        </div>
        <label v-if="inApp" class="chk" title="For a monitor that plays a different role in another combination of monitors, such as a side display at work that is the main display elsewhere">
          <input type="checkbox" :disabled="!box" :checked="box?.separate ?? false" @change="setNotifyLayout({ separate: checked($event) })">
          Remember separately for this combination of monitors
        </label>
      </div>
    </section>
  </div>
</template>

<style scoped>
/* 기본 range(Volume·Opacity)·체크를 어두운 모양으로 — 우선순위 슬라이더가 그 모양을 본떴다 (사용자 확정 2026-11-22) */
.notify-settings {
  color-scheme: dark;
}
h2 {
  font-size: 14px;
  font-weight: 600;
  margin: 24px 0 6px;
}
.desc {
  max-width: 800px;
  margin: 0 0 10px;
  color: var(--vscode-descriptionForeground);
  line-height: 1.5;
}
.chk {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 28px;
  cursor: pointer;
}
.indent {
  padding-left: 24px;
}
.dim {
  opacity: 0.4;
}
.opt {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 30px;
  max-width: 800px;
}
.lab {
  flex: none;
  width: 90px;
  color: var(--vscode-descriptionForeground);
}
.select {
  font: inherit;
  width: 260px;
  height: 26px;
  padding: 0 6px;
  border: 1px solid var(--vscode-input-border);
  border-radius: 2px;
  background: var(--vscode-input-background);
  color: var(--vscode-input-foreground);
  outline: none;
}
.select:focus {
  border-color: var(--vscode-focusBorder);
}
.opt input[type='range'] {
  width: 260px;
  margin: 0;
}
.select.short {
  width: 120px;
}
.numin {
  font: inherit;
  width: 80px;
  height: 26px;
  box-sizing: border-box;
  padding: 0 6px;
  border: 1px solid var(--vscode-input-border);
  border-radius: 2px;
  background: var(--vscode-input-background);
  color: var(--vscode-input-foreground);
  outline: none;
}
.numin:focus {
  border-color: var(--vscode-focusBorder);
}
/* 빛 효과 — 왼쪽 설정, 오른쪽 미리보기 (배치 A, 사용자 결정 2026-11-23) */
.fx-wrap {
  display: flex;
  gap: 28px;
  align-items: flex-start;
  max-width: 900px;
}
.fx-form {
  flex: 1;
  min-width: 0;
}
.fx-preview {
  flex: none;
  width: 320px;
  position: sticky;
  top: 8px;
}
.preview-cap {
  font-size: 12px;
  color: var(--vscode-descriptionForeground);
  margin-bottom: 6px;
}
/* 바탕화면 흉내 — 반투명 상자가 위에 뜬 모양을 본다 */
.preview-stage {
  padding: 20px;
  border-radius: 6px;
  background: linear-gradient(135deg, #2b3a4a, #3a2f45 60%, #2f3b33);
}
.preview-btns {
  display: flex;
  gap: 6px;
  margin-top: 8px;
}
.btn {
  font: inherit;
  font-size: 12px;
  padding: 3px 10px;
  border: 1px solid var(--vscode-button-secondaryBorder);
  border-radius: 2px;
  background: var(--vscode-button-secondaryBackground);
  color: var(--vscode-button-secondaryForeground);
  cursor: pointer;
}
.btn:hover:not(:disabled) {
  background: var(--vscode-button-secondaryHoverBackground);
}
.btn:disabled {
  opacity: 0.5;
  cursor: default;
}
/* 효과 하나의 세부 옵션 묶음 */
.params {
  margin: 2px 0 8px 100px;
  padding: 4px 10px;
  border-left: 2px solid var(--vscode-input-border, #3c3c3c);
}
.params-title {
  font-size: 12px;
  font-weight: 600;
  margin-bottom: 2px;
}
.param {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 22px;
}
.pl {
  width: 64px;
  font-size: 12px;
  color: var(--vscode-descriptionForeground);
}
.param input[type='range'] {
  width: 150px;
  margin: 0;
}
.pv {
  width: 48px;
  text-align: right;
  font-size: 12px;
}
/* 기본값을 벗어난 슬라이더 옆의 되돌리기 — 기본값이면 자리만 남기고 숨긴다 */
.reset.small {
  width: 18px;
  height: 18px;
}
.reset.hidden {
  visibility: hidden;
}
/* 빛 효과 — 누르면 켜고 끄는 칩 */
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.chip {
  height: 22px;
  padding: 0 10px;
  border-radius: 11px;
  border: 1px solid var(--vscode-input-border, #454545);
  background: var(--vscode-input-background);
  color: var(--vscode-foreground);
  font-size: 12px;
  display: inline-flex;
  align-items: center;
  cursor: pointer;
  user-select: none;
}
.chip:hover {
  border-color: var(--vscode-focusBorder);
}
.chip.on {
  background: var(--vscode-button-background);
  border-color: var(--vscode-button-background);
  color: var(--vscode-button-foreground);
}
.num {
  width: 40px;
  text-align: right;
}
.hint {
  color: var(--vscode-descriptionForeground);
  font-size: 12px;
}

/* Silent·Hide — 색 원 줄과 우선순위 슬라이더 (notify-box-colors.html 에서 확정한 모양) */
.filter {
  max-width: 420px;
}
.sec-head {
  display: flex;
  align-items: center;
  margin-top: 24px;
}
.sec-head h2 {
  flex: 1;
  margin: 0;
}
.sec-head + .desc {
  margin-top: 6px;
}
.reset {
  width: 20px;
  height: 20px;
  border-radius: 3px;
  display: grid;
  place-items: center;
  cursor: pointer;
}
.reset:hover {
  background: var(--vscode-toolbar-hoverBackground, rgba(90, 93, 94, 0.31));
}
.reset.off {
  opacity: 0.35;
  cursor: default;
  pointer-events: none;
}
.cdot {
  flex: none;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  position: relative;
  cursor: pointer;
}
/* 색 없음 — 회색으로 그리되 gray 와 구분되게 테두리만 */
.cdot.none {
  background: transparent !important;
  border: 1.5px solid #8b949e;
  box-sizing: border-box;
}
.dots {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  min-height: 20px;
  align-items: center;
  padding: 2px 0 0 8px;
  position: relative;
}
.dots > .cdot {
  transition: transform 0.08s;
}
/* 원에 올리면 커지고 × 가 겹친다 — 누르면 빠진다 */
.dots > .cdot:hover {
  transform: scale(1.35);
}
.dots > .cdot:hover::before,
.dots > .cdot:hover::after {
  content: '';
  position: absolute;
  left: 50%;
  top: 50%;
  width: 7px;
  height: 1.2px;
  border-radius: 1px;
  background: #1e1e1e;
}
.dots > .cdot:hover::before {
  transform: translate(-50%, -50%) rotate(45deg);
}
.dots > .cdot:hover::after {
  transform: translate(-50%, -50%) rotate(-45deg);
}
.dots > .cdot.none:hover::before,
.dots > .cdot.none:hover::after {
  background: var(--vscode-foreground);
  width: 6px;
}
.plus {
  flex: none;
  width: 16px;
  height: 16px;
  margin: -2px;
  border-radius: 3px;
  position: relative;
  cursor: pointer;
}
.plus::before,
.plus::after {
  content: '';
  position: absolute;
  left: 50%;
  top: 50%;
  width: 9px;
  height: 1.2px;
  background: var(--vscode-foreground);
  transform: translate(-50%, -50%);
}
.plus::after {
  transform: translate(-50%, -50%) rotate(90deg);
}
.plus:hover {
  background: var(--vscode-toolbar-hoverBackground, rgba(90, 93, 94, 0.31));
}
.pop {
  position: absolute;
  left: 0;
  top: calc(100% + 2px);
  z-index: 5;
  display: flex;
  gap: 10px;
  align-items: center;
  padding: 8px 10px;
  background: var(--vscode-editorWidget-background, #252526);
  border: 1px solid var(--vscode-editorWidget-border, #454545);
  border-radius: 4px;
  box-shadow: 0 2px 8px var(--vscode-widget-shadow, rgba(0, 0, 0, 0.5));
}
.pop .cdot {
  width: 14px;
  height: 14px;
}
.pop .cdot:hover {
  outline: 2px solid var(--vscode-foreground);
  outline-offset: 2px;
}
/* 슬라이더 — Opacity 의 기본 range(어두운 테마)와 같은 치수·색에 칸마다 마디선. thumb 지름 15px 라 칸 자리는 7.5px + (폭 − 15px) × 비율 */
.prio {
  --fill: #99c8ff;
  padding: 6px 0 4px 8px;
}
.prio.dead {
  --fill: #8a8a8a;
}
.track {
  position: relative;
  height: 16px;
}
.rail {
  position: absolute;
  left: 0;
  right: 0;
  top: 4px;
  height: 8px;
  box-sizing: border-box;
  border: 1px solid #858585;
  border-radius: 4px;
  background: #3b3b3b;
  overflow: hidden;
}
.fill {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: calc(7.5px + (100% - 15px) * var(--f));
  background: var(--fill);
}
.tick {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 1px;
  background: #858585;
  transform: translateX(-50%);
}
.track input[type='range'] {
  -webkit-appearance: none;
  appearance: none;
  position: absolute;
  inset: 0;
  width: 100%;
  height: 16px;
  margin: 0;
  background: transparent;
  cursor: pointer;
}
.track input[type='range']::-webkit-slider-thumb {
  -webkit-appearance: none;
  width: 15px;
  height: 15px;
  border-radius: 50%;
  background: var(--fill);
  border: none;
}
.ticks {
  display: flex;
  justify-content: space-between;
  padding: 0 0 2px 8px;
  font-size: 10px;
  color: var(--vscode-descriptionForeground);
  opacity: 0.8;
}
.ticks span {
  width: 0;
  display: flex;
  justify-content: center;
  white-space: nowrap;
}
.ticks span.on {
  color: var(--vscode-foreground);
  opacity: 1;
}
.ticks span:first-child {
  justify-content: flex-start;
}
.ticks span:last-child {
  justify-content: flex-end;
}
</style>
