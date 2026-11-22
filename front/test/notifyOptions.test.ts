// 알림 옵션 해석 (ticket notify-options) — 이름 옵션 < --color < -o, 모르는 키·색은 오류
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveNotifyOpts, resolvePluginNotifyOpts, parseNotifyJson } from '../src/model/notifyOptions.ts';

test('defaults: no color, default priority, nothing kept', () => {
  assert.deepEqual(resolveNotifyOpts(undefined, undefined, undefined), {
    silent: false, priority: 'default', keep: false, duration: null, yield: false, effect: 'none',
  });
});

test('presets are the agreed bundles', () => {
  assert.deepEqual(resolveNotifyOpts('idle', undefined, undefined), {
    color: 'gray', priority: 'idle', silent: true, keep: true, duration: null, yield: false, effect: 'none',
  });
  assert.deepEqual(resolveNotifyOpts('running', undefined, undefined), {
    color: 'blue', priority: 'low', silent: true, keep: true, duration: null, yield: true, effect: 'breathe',
  });
});

test('preset < --color < -o', () => {
  assert.equal(resolveNotifyOpts('running', 'green', undefined).color, 'green');
  assert.equal(resolveNotifyOpts('running', 'green', { color: 'red' }).color, 'red');
  assert.equal(resolveNotifyOpts('idle', undefined, { color: null }).color, undefined);
  const o = resolveNotifyOpts('idle', undefined, { id: 'idle', duration: 60, silent: false });
  assert.equal(o.id, 'idle');
  assert.equal(o.duration, 60);
  assert.equal(o.silent, false);
  assert.equal(o.keep, true);
});

test('unknown keys, colors and bad values are errors', () => {
  assert.throws(() => resolveNotifyOpts(undefined, 'pink', undefined), /unknown color/);
  assert.throws(() => resolveNotifyOpts(undefined, undefined, { colour: 'red' }), /unknown notify option: colour/);
  assert.throws(() => resolveNotifyOpts(undefined, undefined, { priority: 'urgent' }), /unknown priority/);
  assert.throws(() => resolveNotifyOpts(undefined, undefined, { effect: 'ripple' }), /unknown effect/);
  assert.throws(() => resolveNotifyOpts(undefined, undefined, { keep: 'yes' }), /keep must be/);
  assert.throws(() => resolveNotifyOpts(undefined, undefined, { duration: 0 }), /duration/);
  assert.throws(() => resolveNotifyOpts(undefined, undefined, { id: '' }), /id/);
  assert.throws(() => resolveNotifyOpts(undefined, undefined, [1]), /must be an object/);
  assert.throws(() => resolveNotifyOpts('busy', undefined, undefined), /unknown preset/);
  assert.throws(() => parseNotifyJson('{color:'), /-o is not valid JSON/);
});

test('plugin opts carry the preset alongside the keys', () => {
  const o = resolvePluginNotifyOpts({ preset: 'running', id: 'running' });
  assert.equal(o.priority, 'low');
  assert.equal(o.id, 'running');
  assert.deepEqual(resolvePluginNotifyOpts(undefined), resolveNotifyOpts(undefined, undefined, undefined));
  // 옛 시그니처 notify('error', '...') 는 opts 가 글이라 거부된다
  assert.throws(() => resolvePluginNotifyOpts('slcode: failed'), /must be an object/);
});
