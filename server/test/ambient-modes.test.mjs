import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createAmbient, parseRecentEffects, GOOD_NIGHT } = require('../ambient.js');
const { evaluateKeyState } = require('../js/deck-model.js');

const TITLES = { gn: GOOD_NIGHT, multi: 'Multizone', pump: 'Pump Up Beats' };
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// A fake PC: monitors, lights, disk and a helper that answers like the real one.
function rig(o = {}) {
  const pc = {
    disk: o.disk || null, recent: o.recent || ['multi', 'pump'], levels: { D1: 60, ...o.levels }, log: [], seen: [],
    helper: null, starts: 0, covered: o.covered || ['D1', 'D2'], silent: !!o.silent, boot: 1000,
  };
  const attach = () => {
    const req = new EventEmitter();
    const res = {
      writeHead() {}, end() { req.emit('close'); },
      write(s) {
        if (!s.startsWith('data:') || pc.silent) return;
        const on = JSON.parse(s.slice(5)).blackout;
        setTimeout(() => api.helperReport({ event: on ? 'on' : 'off', covered: on ? pc.covered : [] }), 1);
      },
    };
    pc.helper = req;
    api.attachHelper(req, res);
  };
  const api = createAmbient({
    load: async () => JSON.parse(pc.disk),
    save: async (s) => { pc.disk = JSON.stringify(s); pc.log.push('save'); },
    bootTime: () => pc.boot,
    recentEffectIds: async () => { if (o.noRegistry) throw new Error('gone'); return pc.recent; },
    effectTitle: (id) => TITLES[id] || null,
    applyEffect: async (name) => { pc.log.push('effect ' + name); return o.effectFails ? { ok: false, error: 'nope' } : { ok: true }; },
    listBrightness: async () => { await tick(o.listMs || 0); return Object.entries(pc.levels).map(([key, value]) => ({ key, value })); },
    setBrightness: async (key, value) => { if (o.ddcFails) throw new Error('ddc'); pc.levels[key] = value; pc.log.push(`${key}=${value}`); },
    startHelper: async () => { if (o.noHelper) return false; pc.starts++; setTimeout(attach, 1); return true; },
    onChange: (v) => pc.seen.push(`${v.blackout}/${v.lightsOut}`),
    timeouts: { enterMs: 60, leaveMs: 30, lostMs: 20 },
  });
  return { api, pc, saved: () => JSON.parse(pc.disk) };
}

test('blackout covers the monitors, dims them and puts the brightness back', async () => {
  const { api, pc, saved } = rig();
  assert.equal((await api.change('blackout', 'toggle')).ok, true);
  await api.settled();
  assert.equal(api.view().blackout, 'on');
  assert.equal(pc.levels.D1, 0);
  assert.deepEqual(saved().savedBrightness, [{ key: 'D1', value: 60 }]);
  await api.change('blackout', 'toggle');
  await api.settled();
  assert.equal(api.view().blackout, 'off');
  assert.equal(pc.levels.D1, 60);
  assert.equal(saved().savedBrightness, null);
  assert.deepEqual([...new Set(pc.seen)], ['entering/off', 'on/off', 'leaving/off', 'off/off']);
  assert.ok(!pc.log.some((l) => l.startsWith('effect')));
});

test('a monitor the helper does not cover keeps its brightness', async () => {
  const { api, pc } = rig({ levels: { EDGE: 80 } });
  await api.change('blackout', 'on'); await api.settled();
  assert.deepEqual(pc.levels, { D1: 0, EDGE: 80 });
});

test('lights out saves the effect before it changes the lights, then restores it', async () => {
  const { api, pc, saved } = rig();
  await api.change('lightsOut', 'on'); await api.settled();
  assert.deepEqual([api.view().lightsOut, api.view().blackout, saved().savedEffect], ['on', 'on', 'Multizone']);
  assert.ok(pc.log.indexOf('save') < pc.log.indexOf('effect ' + GOOD_NIGHT));
  pc.recent = ['gn', 'multi'];
  await api.change('lightsOut', 'off'); await api.settled();
  assert.deepEqual([api.view().lightsOut, api.view().blackout, pc.levels.D1], ['off', 'off', 60]);
  assert.equal(pc.log.filter((l) => l.startsWith('effect')).pop(), 'effect Multizone');
});

test('Good Night already on: the effect before it is the one to restore', async () => {
  const { api } = rig({ recent: ['gn', 'pump', 'multi'] });
  await api.change('lightsOut', 'on');
  assert.equal(api.view().savedEffect, 'Pump Up Beats');
});

test('an unreadable history goes dark anyway and never guesses', async () => {
  for (const o of [{ recent: ['??', 'multi'] }, { recent: ['gn', '??', 'multi'] }, { recent: [] }, { noRegistry: true }]) {
    const { api, pc } = rig(o);
    await api.change('lightsOut', 'on');
    assert.equal(api.view().lightsOut, 'on');
    assert.deepEqual(api.view().parts.lights, { state: 'ok', error: 'effect_unknown' });
    await api.change('lightsOut', 'off');
    assert.deepEqual(pc.log.filter((l) => l.startsWith('effect')), ['effect ' + GOOD_NIGHT]);
  }
});

test('a double tap counts once and keeps the saved values', async () => {
  const { api, pc, saved } = rig();
  const [a, b] = await Promise.all([api.change('lightsOut', 'toggle'), api.change('lightsOut', 'toggle')]);
  await api.settled();
  assert.ok(!a.ignored && b.ignored);
  assert.equal(api.view().lightsOut, 'on');
  assert.equal(saved().savedEffect, 'Multizone');
  await api.change('lightsOut', 'on'); await api.settled();
  assert.deepEqual(saved().savedBrightness, [{ key: 'D1', value: 60 }]);
  assert.equal(pc.starts, 1);
});

test('off during the slow brightness read leaves the monitor alone', async () => {
  const { api, pc } = rig({ listMs: 40 });
  await api.change('blackout', 'on');
  await api.change('blackout', 'off'); await api.settled();
  assert.ok(!pc.log.includes('D1=0'));
});

test('a server restart carries on, a reboot goes back to normal', async () => {
  const disk = JSON.stringify({ blackout: true, lightsOut: true, savedEffect: 'Multizone', savedBrightness: [{ key: 'D1', value: 60 }], bootTime: 1000 });
  const same = rig({ disk, levels: { D1: 0 }, recent: ['gn'] });
  await same.api.init(); await same.api.settled();
  assert.deepEqual([same.api.view().lightsOut, same.api.view().blackout, same.api.view().savedEffect], ['on', 'on', 'Multizone']);
  assert.deepEqual(same.saved().savedBrightness, [{ key: 'D1', value: 60 }]);
  const fresh = rig({ disk, levels: { D1: 0 } });
  fresh.pc.boot = 1e9;
  await fresh.api.init(); await fresh.api.settled();
  assert.deepEqual([fresh.api.view().lightsOut, fresh.api.view().blackout, fresh.pc.levels.D1, fresh.pc.starts], ['off', 'off', 60, 0]);
  assert.ok(fresh.pc.log.includes('effect Multizone'));
  const broken = rig({ disk: '{oops' });
  await broken.api.init();
  assert.equal(broken.api.view().blackout, 'off');
});

test('a lost helper brings the monitors back', async () => {
  const { api, pc } = rig();
  await api.change('blackout', 'on'); await api.settled();
  pc.helper.emit('close'); await tick(40); await api.settled();
  assert.equal(api.view().blackout, 'off');
  assert.equal(api.view().parts.monitors.error, 'helper_lost');
  assert.equal(pc.levels.D1, 60);
});

test('a missing, silent or targetless helper fails and dims nothing', async () => {
  for (const [o, error] of [[{ noHelper: true }, 'helper_missing'], [{ silent: true }, 'helper_silent'], [{ covered: [] }, 'no_monitors']]) {
    const { api, pc } = rig(o);
    const r = await api.change('blackout', 'on'); await api.settled();
    assert.deepEqual([r.ok, r.error, api.view().blackout, pc.levels.D1], [false, error, 'off', 60]);
  }
});

test('the PIN page gets its brightness back and loses it again afterwards', async () => {
  const { api, pc } = rig();
  await api.change('blackout', 'on'); await api.settled();
  api.helperReport({ event: 'away', away: true }); await api.settled();
  assert.equal(pc.levels.D1, 60);
  api.helperReport({ event: 'away', away: false }); await api.settled();
  assert.equal(pc.levels.D1, 0);
  await api.change('blackout', 'off'); await api.settled();
  assert.equal(pc.levels.D1, 60);
});

test('Esc on a black monitor ends whichever mode is on', async () => {
  const { api } = rig();
  await api.change('lightsOut', 'on');
  api.helperReport({ event: 'exit' }); await api.settled();
  assert.deepEqual([api.view().lightsOut, api.view().blackout], ['off', 'off']);
});

test('a brightness that cannot be restored stays saved', async () => {
  const disk = JSON.stringify({ blackout: false, savedBrightness: [{ key: 'D1', value: 60 }], bootTime: 1000 });
  const { api, saved } = rig({ disk, ddcFails: true });
  await api.init(); await api.settled();
  assert.equal(api.view().parts.brightness.error, 'restore_failed');
  assert.deepEqual(saved().savedBrightness, [{ key: 'D1', value: 60 }]);
});

test('reading the SignalRGB history', () => {
  const row = (v) => `\r\nHKEY_CURRENT_USER\\x\\y\r\n    items    REG_MULTI_SZ    ${v}\r\n`;
  assert.deepEqual(parseRecentEffects(row('-M_b\\0Screen Ambience.html\\0')), ['-M_b', 'Screen Ambience.html']);
  assert.deepEqual(parseRecentEffects(row('a') + row('b')), []);
  assert.deepEqual(parseRecentEffects(''), []);
});

test('deck keys light while a mode is entering or on', () => {
  const lit = (v) => evaluateKeyState({ source: 'lightsOut' }, { lightsOut: v });
  assert.deepEqual(['off', 'entering', 'on', 'leaving', undefined].map(lit), [false, true, true, false, false]);
});
