import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createAmbient, parseRecentEffects, GOOD_NIGHT } = require('../ambient.js');
const { evaluateKeyState } = require('../js/deck-model.js');

const TITLES = { gn: GOOD_NIGHT, multi: 'Multizone', pump: 'Pump Up Beats' };
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// A fake PC: monitors, lights, disk and a helper that behaves like the real one. It
// reads the brightness when it starts, and dims only once it was sent saved levels.
function rig(o = {}) {
  const pc = {
    disk: o.disk || null, recent: o.recent || ['multi', 'pump'], levels: { D1: 60, ...o.levels }, log: [], seen: [],
    helper: null, starts: 0, covered: o.covered || ['D1', 'D2'], boot: 1000,
  };
  const attach = () => {
    let known = [];
    let faded = false;
    let mode = '';
    const say = (body) => setTimeout(() => { if (pc.helper === req) api.helperReport(body); }, 1);
    const write = (dim) => {
      if (!known.length || (dim && !faded)) return [];
      const failed = o.ddcFails ? known.map(([k]) => k) : [];
      if (!o.ddcFails) for (const [k, v] of known) { pc.levels[k] = dim ? 0 : v; pc.log.push(`helper ${k}=${pc.levels[k]}`); }
      say({ event: 'brightness', dim, failed });
      return failed;
    };
    const req = new EventEmitter();
    const res = {
      writeHead() {}, end() { if (pc.helper === req) pc.helper = null; req.emit('close'); },
      write(s) {
        if (!s.startsWith('data:') || o.silent) return;
        const [word, ...rest] = s.slice(5).trim().split(' ');
        mode = word;
        if (rest.length) known = rest.map((w) => [w.split('=')[0], Number(w.split('=')[1])]);
        if (mode === 'dim' || mode === 'on+dim') { faded = true; write(true); return; }
        if (mode === 'on') { write(!pc.locked); return; }   // it lights up while locked
        const failed = write(false);
        if (!o.hangs) say({ event: 'off', covered: [], failed });
      },
    };
    pc.helper = req;
    api.attachHelper(req, res);
    if (o.silent) return;
    pc.read = () => say({ event: 'levels', levels: Object.entries(pc.levels).filter(([, v]) => v > 0) });
    pc.read();
    setTimeout(() => { if (!mode.startsWith('on')) return; faded = true; say({ event: 'on', covered: pc.covered }); write(!pc.locked); }, o.fadeMs || 5);
  };
  const api = createAmbient({
    load: async () => JSON.parse(pc.disk),
    save: async (s) => {
      if (o.diskFull) throw new Error('full');
      if (o.slowSave && s.savedBrightness) await tick(o.slowSave);
      pc.disk = JSON.stringify(s); pc.log.push(s.savedBrightness ? 'save levels' : 'save');
    },
    bootTime: () => pc.boot,
    recentEffectIds: async () => { if (o.noRegistry) throw new Error('gone'); return pc.recent; },
    effectTitle: (id) => TITLES[id] || null,
    applyEffect: async (name) => { pc.log.push('effect ' + name);
      const id = Object.keys(TITLES).find((k) => TITLES[k] === name);
      if (!o.ignored) pc.recent = [id, ...pc.recent.filter((r) => r !== id)];
      return { ok: true };
    },
    startHelper: async () => { if (o.noHelper) return false; pc.starts++; setTimeout(attach, 1); return true; },
    stopHelper: async () => { const h = pc.helper; pc.helper = null; if (h) h.emit('close'); },
    restoreBrightness: async (levels) => {
      assert.equal(pc.helper, null, 'two writers at once');
      if (o.ddcFails) return false;
      for (const b of levels) { pc.levels[b.key] = b.value; pc.log.push(`server ${b.key}=${b.value}`); }
      return true;
    },
    onChange: (v) => pc.seen.push(`${v.blackout}/${v.lightsOut}`),
    timeouts: { enterMs: 60, leaveMs: 30, lostMs: 20, confirmMs: 5 },
  });
  return { api, pc, saved: () => JSON.parse(pc.disk), settle: async () => { await tick(15); await api.settled(); },
    rest: async () => { for (let i = 0; i < 4; i++) { await tick(25); await api.settled(); } } };
}

test('blackout covers the monitors, dims them and puts the brightness back', async () => {
  const { api, pc, saved, settle } = rig();
  assert.equal((await api.change('blackout', 'toggle')).ok, true);
  await settle();
  assert.equal(api.view().blackout, 'on');
  assert.equal(pc.levels.D1, 0);
  assert.deepEqual(saved().savedBrightness, [{ key: 'D1', value: 60 }]);
  await api.change('blackout', 'toggle');
  await settle();
  assert.equal(api.view().blackout, 'off');
  assert.equal(pc.levels.D1, 60);
  assert.equal(saved().savedBrightness, null);
  assert.deepEqual([...new Set(pc.seen)], ['entering/off', 'on/off', 'leaving/off', 'off/off']);
  assert.ok(!pc.log.some((l) => l.startsWith('effect')));
});

test('brightness is on disk before it is lowered', async () => {
  const { api, pc, settle } = rig();
  await api.change('blackout', 'on'); await settle();
  const first = pc.log.indexOf('helper D1=0');
  assert.ok(first > 0 && pc.log.indexOf('save levels') < first);
  const full = rig({ diskFull: true });
  assert.equal((await full.api.change('blackout', 'on')).ok, true);
  await full.settle();
  assert.equal(full.pc.levels.D1, 60);
  assert.equal(full.api.view().parts.brightness.error, 'not_saved');
});

test('a later reading adds a monitor and never replaces a saved value', async () => {
  const { api, pc, saved, settle } = rig();
  await api.change('blackout', 'on'); await settle();
  api.helperReport({ event: 'levels', levels: [['D1', 0], ['D2', 70]] }); await settle();
  api.helperReport({ event: 'levels', levels: [['D1', 5]] }); await settle();
  assert.deepEqual(saved().savedBrightness, [{ key: 'D1', value: 60 }, { key: 'D2', value: 70 }]);
  await api.change('blackout', 'off'); await settle();
  assert.deepEqual([pc.levels.D1, pc.levels.D2], [60, 70]);
});

test('a monitor without brightness control is only covered', async () => {
  const { api, pc, settle } = rig({ levels: { D1: 0 } });
  await api.change('blackout', 'on'); await settle();
  assert.deepEqual(api.view().parts.brightness, { state: 'skipped', error: 'not_supported' });
  await api.change('blackout', 'off'); await settle();
  assert.ok(!pc.log.some((l) => l.includes('=')));
  assert.equal(api.view().parts.brightness.state, 'idle');
});

test('lights out saves the effect before it changes the lights, then restores it', async () => {
  const { api, pc, saved, settle } = rig();
  await api.change('lightsOut', 'on'); await settle();
  assert.deepEqual([api.view().lightsOut, api.view().blackout, saved().savedEffect], ['on', 'on', 'Multizone']);
  assert.ok(pc.log.indexOf('save') < pc.log.indexOf('effect ' + GOOD_NIGHT));
  pc.recent = ['gn', 'multi'];
  await api.change('lightsOut', 'off'); await settle();
  assert.deepEqual([api.view().lightsOut, api.view().blackout, pc.levels.D1], ['off', 'off', 60]);
  assert.equal(pc.log.filter((l) => l.startsWith('effect')).pop(), 'effect Multizone');
});

test('Good Night already on: the effect before it is the one to restore', async () => {
  const { api, settle } = rig({ recent: ['gn', 'pump', 'multi'] });
  await api.change('lightsOut', 'on');
  assert.equal(api.view().savedEffect, 'Pump Up Beats');
});

test('an unreadable history goes dark anyway and never guesses', async () => {
  for (const o of [{ recent: ['??', 'multi'] }, { recent: ['gn', '??', 'multi'] }, { recent: [] }, { noRegistry: true }]) {
    const { api, pc, settle } = rig(o);
    await api.change('lightsOut', 'on');
    assert.equal(api.view().lightsOut, 'on');
    assert.deepEqual(api.view().parts.lights, { state: 'ok', error: 'effect_unknown' });
    await api.change('lightsOut', 'off');
    assert.deepEqual(pc.log.filter((l) => l.startsWith('effect')), ['effect ' + GOOD_NIGHT]);
  }
});

test('a switch SignalRGB never received is reported, whatever the launcher says', async () => {
  const { api, pc } = rig({ ignored: true });
  await api.change('lightsOut', 'on');
  assert.deepEqual(api.view().parts.lights, { state: 'failed', error: 'not_confirmed' });
  assert.equal(api.view().blackout, 'on');
  assert.equal(pc.log.filter((l) => l.startsWith('effect')).length, 2);   // tried once more
  pc.recent = ['gn', 'multi'];   // now dark, but the way back is ignored
  await api.change('lightsOut', 'off');
  assert.equal(api.view().parts.lights.error, 'not_confirmed');
  assert.equal(api.view().savedEffect, 'Multizone');
});

test('off and straight on again trusts the restored value, not a lagging monitor', async () => {
  const { api, pc, saved, settle } = rig();
  await api.change('blackout', 'on'); await settle();
  await api.change('blackout', 'off');
  pc.levels.D1 = 7;   // still on its way back to 60
  await api.change('blackout', 'on'); await settle();
  assert.deepEqual(saved().savedBrightness, [{ key: 'D1', value: 60 }]);
});

test('a double tap counts once and keeps the saved values', async () => {
  const { api, pc, saved, settle } = rig();
  const [a, b] = await Promise.all([api.change('lightsOut', 'toggle'), api.change('lightsOut', 'toggle')]);
  await settle();
  assert.ok(!a.ignored && b.ignored);
  assert.equal(api.view().lightsOut, 'on');
  assert.equal(saved().savedEffect, 'Multizone');
  await api.change('lightsOut', 'on'); await settle();
  assert.deepEqual(saved().savedBrightness, [{ key: 'D1', value: 60 }]);
  assert.equal(pc.starts, 1);
});

test('off before the values are on disk leaves the monitor alone', async () => {
  const { api, pc, settle } = rig({ slowSave: 25 });
  await api.change('blackout', 'on');
  await api.change('blackout', 'off'); await settle();
  assert.ok(!pc.log.includes('helper D1=0'));
  assert.equal(pc.levels.D1, 60);
});

test('a server restart carries on, a reboot goes back to normal', async () => {
  const disk = JSON.stringify({ blackout: true, lightsOut: true, savedEffect: 'Multizone', savedBrightness: [{ key: 'D1', value: 60 }], bootTime: 1000 });
  const same = rig({ disk, levels: { D1: 0 }, recent: ['gn'] });
  await same.api.init(); await same.settle();
  assert.deepEqual([same.api.view().lightsOut, same.api.view().blackout, same.api.view().savedEffect], ['on', 'on', 'Multizone']);
  assert.deepEqual(same.saved().savedBrightness, [{ key: 'D1', value: 60 }]);
  const fresh = rig({ disk, levels: { D1: 0 } });
  fresh.pc.boot = 1e9;
  await fresh.api.init(); await fresh.settle();
  assert.deepEqual([fresh.api.view().lightsOut, fresh.api.view().blackout, fresh.pc.levels.D1, fresh.pc.starts], ['off', 'off', 60, 0]);
  assert.ok(fresh.pc.log.includes('effect Multizone'));
  const broken = rig({ disk: '{oops' });
  await broken.api.init();
  assert.equal(broken.api.view().blackout, 'off');
});

test('a lost helper brings the monitors back', async () => {
  const { api, pc, settle } = rig();
  await api.change('blackout', 'on'); await settle();
  const h = pc.helper; pc.helper = null; h.emit('close'); await tick(40); await settle();
  assert.equal(api.view().blackout, 'off');
  assert.equal(api.view().parts.monitors.error, 'helper_lost');
  assert.equal(pc.levels.D1, 60);
});

test('a helper that hangs is stopped before the server writes', async () => {
  const { api, pc, settle } = rig({ hangs: true });
  await api.change('blackout', 'on'); await settle();
  await api.change('blackout', 'off'); await settle();
  assert.deepEqual([api.view().blackout, pc.levels.D1, pc.helper], ['off', 60, null]);
  assert.ok(pc.log.includes('server D1=60'));
});

test('a missing, silent or targetless helper fails and dims nothing', async () => {
  for (const [o, error] of [[{ noHelper: true }, 'helper_missing'], [{ silent: true }, 'helper_silent'], [{ covered: [], levels: { D1: 0 } }, 'no_monitors']]) {
    const { api, pc, settle } = rig(o);
    const r = await api.change('blackout', 'on'); await settle();
    assert.deepEqual([r.ok, r.error, api.view().blackout], [false, error, 'off']);
    assert.ok(!pc.log.some((l) => l.endsWith('=0')));
  }
});

test('Esc on a black monitor ends whichever mode is on', async () => {
  const { api, settle } = rig();
  await api.change('lightsOut', 'on');
  api.helperReport({ event: 'exit' }); await settle();
  assert.deepEqual([api.view().lightsOut, api.view().blackout], ['off', 'off']);
});

test('a brightness that cannot be restored stays saved', async () => {
  const disk = JSON.stringify({ blackout: false, savedBrightness: [{ key: 'D1', value: 60 }], bootTime: 1000 });
  const { api, saved, settle } = rig({ disk, ddcFails: true });
  await api.init(); await settle();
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

test('locked: the panel dims and restores, and no mode changes', async () => {
  const { api, pc, saved, rest } = rig();
  await api.lockedDark(true); await rest();
  assert.equal(pc.levels.D1, 0);
  assert.deepEqual(saved().savedBrightness, [{ key: 'D1', value: 60 }]);   // on disk before it went dark
  assert.ok(pc.log.indexOf('save levels') < pc.log.indexOf('helper D1=0'));
  assert.deepEqual([api.view().blackout, api.view().lightsOut, saved().blackout], ['off', 'off', false]);
  await api.lockedDark(false); await rest();
  assert.equal(pc.levels.D1, 60);
  assert.equal(pc.helper, null);
  assert.equal(saved().savedBrightness, null);
});

test('locked: signing in ends the blackout of Lights out and leaves the lights and their memory', async () => {
  const { api, pc, rest } = rig();
  await api.change('lightsOut', 'on'); await rest();
  pc.locked = true;
  await api.lockedDark(true); await rest();
  assert.equal(pc.levels.D1, 0);
  await api.lockedDark(false); await rest();
  assert.equal(pc.levels.D1, 60);                          // the lock screen can be read
  assert.deepEqual([api.view().blackout, api.view().lightsOut], ['on', 'on']);
  assert.equal(pc.recent[0], 'gn');
  assert.equal(pc.starts, 1);
  await api.wake(); await rest();                        // signed in
  assert.deepEqual([api.view().blackout, api.view().lightsOut, api.view().savedEffect], ['off', 'on', 'Multizone']);
  assert.deepEqual([pc.levels.D1, pc.recent[0], pc.helper], [60, 'gn', null]);
  await api.change('lightsOut', 'off'); await rest();
  assert.equal(pc.levels.D1, 60);
  assert.equal(pc.recent[0], 'multi');
});

test('locked: turning the lights on from the panel keeps the monitors dark until they are used', async () => {
  const { api, pc, saved, rest } = rig();
  await api.change('lightsOut', 'on'); await rest();
  pc.locked = true;
  await api.lockedDark(true); await rest();
  await api.change('lightsOut', 'off'); await rest(); await rest();
  assert.deepEqual([api.view().blackout, api.view().lightsOut, pc.recent[0]], ['off', 'off', 'multi']);
  assert.equal(pc.levels.D1, 0);
  assert.deepEqual(saved().savedBrightness, [{ key: 'D1', value: 60 }]);
  await api.lockedDark(false); await rest();
  assert.equal(pc.levels.D1, 60);
});

test('locked: a lost helper or a full disk never leaves a monitor dark', async () => {
  const a = rig();
  await a.api.lockedDark(true); await a.rest();
  const h = a.pc.helper; a.pc.helper = null; h.emit('close');
  await tick(40); await a.rest();
  assert.equal(a.pc.levels.D1, 60);
  assert.ok(a.pc.log.includes('server D1=60'));
  const b = rig({ diskFull: true });
  await b.api.lockedDark(true); await b.rest();
  assert.equal(b.pc.levels.D1, 60);
  const c = rig({ noHelper: true });
  await c.api.lockedDark(true); await c.rest();
  assert.equal(c.pc.levels.D1, 60);
});

test('locked: a server that restarts while it is dark restores the brightness', async () => {
  const a = rig();
  await a.api.lockedDark(true); await a.rest();
  const b = rig({ disk: a.pc.disk, levels: { D1: 0 } });
  await b.api.init(); await b.rest();
  assert.equal(b.pc.levels.D1, 60);
});

test('locked: every way to black monitors ends when somebody is there', async () => {
  for (const [name, dark] of [['blackout', false], ['blackout', true], ['lightsOut', false], ['lightsOut', true], [null, true]]) {
    const { api, pc, saved, rest } = rig();
    pc.locked = true;
    if (name) await api.change(name, 'on');
    if (dark) await api.lockedDark(true);
    await rest();
    assert.equal(api.view().lockedDark, dark);
    assert.equal(pc.levels.D1, dark ? 0 : 60);             // never dimmed under a lock screen that shows
    api.helperReport({ event: 'wake' }); await api.wake(); await rest();
    assert.deepEqual([api.view().blackout, api.view().lockedDark, pc.levels.D1, pc.helper], ['off', false, 60, null]);
    assert.equal(api.view().lightsOut, name === 'lightsOut' ? 'on' : 'off');
    assert.equal(saved().savedBrightness, null);
    await api.change('blackout', 'on'); await rest();    // and the switch works again
    assert.equal(api.view().blackout, 'on');
  }
});

test('the lamp brings the effect back after the monitors came back alone', async () => {
  const { api, pc, rest } = rig();
  await api.change('lightsOut', 'on'); await rest();
  await api.wake(); await rest();
  await api.change('lightsOut', 'off'); await rest();
  assert.deepEqual([pc.recent[0], api.view().lightsOut, api.view().savedEffect], ['multi', 'off', null]);
});
