/**
 * 알림 소리 (ticket notify-sound) — 소리 파일 없이 Web Audio 로 합성한다. 다섯 소리는 docs/design/notify-sound-demo.html 에서 사용자가
 * 채택한 것이고(2026-11-22) 합성 값을 그대로 옮겼다. 무엇에 소리를 낼지는 model/notifyFeed 가 정한다.
 */

export const NOTIFY_SOUNDS = ['chime2', 'glow', 'breath', 'kalimba', 'alert'] as const;
export type NotifySound = (typeof NOTIFY_SOUNDS)[number];
export const NOTIFY_SOUND_LABEL: Record<NotifySound, string> = {
  chime2: 'Chime', glow: 'Soft chime', breath: 'Breath', kalimba: 'Kalimba', alert: 'Alert',
};

let ctx: AudioContext | null = null;
let master: GainNode | null = null;

function audio(): { c: AudioContext; out: GainNode } {
  if (!ctx || !master) {
    ctx = new AudioContext();
    master = ctx.createGain();
    master.connect(ctx.destination);
  }
  if (ctx.state === 'suspended') void ctx.resume();
  return { c: ctx, out: master };
}

interface Note {
  dur?: number;
  gain?: number;
  type?: OscillatorType;
  attack?: number;
  /** [배수, 크기] — 배음 */
  partials?: [number, number][];
  /** 저역 통과 주파수 */
  filter?: number;
}

function note(t0: number, f: number, { dur = 0.4, gain = 0.3, type = 'sine', attack = 0.005, partials = [[1, 1]], filter }: Note = {}): void {
  const { c, out: dest0 } = audio();
  const out = c.createGain();
  out.gain.setValueAtTime(0.0001, t0);
  out.gain.exponentialRampToValueAtTime(gain, t0 + attack);
  out.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  let dest: AudioNode = dest0;
  if (filter !== undefined) {
    const lp = c.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = filter;
    lp.connect(dest0);
    dest = lp;
  }
  out.connect(dest);
  for (const [mul, amp] of partials) {
    const o = c.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f * mul, t0);
    const g = c.createGain();
    g.gain.value = amp;
    o.connect(g).connect(out);
    o.start(t0);
    o.stop(t0 + dur + 0.05);
  }
}

const BELL: [number, number][] = [[1, 1], [2, 0.25], [3, 0.08]];
const PLUCK: [number, number][] = [[1, 1], [3, 0.05]];
const PLAY: Record<NotifySound, (t: number) => void> = {
  chime2: (t) => { note(t, 659, { dur: 0.5, partials: BELL }); note(t + 0.14, 988, { dur: 0.75, partials: BELL, gain: 0.26 }); },
  glow: (t) => { note(t, 659, { dur: 0.6, attack: 0.015, gain: 0.3, filter: 2200 }); note(t + 0.14, 988, { dur: 0.9, attack: 0.015, gain: 0.26, filter: 2200 }); },
  breath: (t) => { for (const f of [440, 554, 659]) note(t, f, { dur: 1.1, attack: 0.15, gain: 0.14, filter: 1800 }); },
  kalimba: (t) => {
    note(t, 880, { dur: 0.45, attack: 0.003, partials: PLUCK, gain: 0.3, filter: 3000 });
    note(t + 0.11, 659, { dur: 0.55, attack: 0.003, partials: PLUCK, gain: 0.3, filter: 3000 });
  },
  alert: (t) => { for (const d of [0, 0.17]) note(t + d, 988, { dur: 0.12, type: 'square', gain: 0.17, filter: 2600, attack: 0.003 }); },
};

/** 소리 하나 — volume 은 0~100 */
export function playNotifySound(sound: NotifySound, volume: number): void {
  const { c, out } = audio();
  out.gain.value = volume / 100;
  PLAY[sound](c.currentTime + 0.02);
}
