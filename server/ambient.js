'use strict';
// Blackout (the other monitors go black) and Lights out (blackout plus the
// SignalRGB "Good Night!" effect). The server owns the state; the dashboard only
// shows it, and a small helper process only draws it.
//
// What must survive a crash (the previous effect and brightness) is on disk
// before anything visible changes. Every side effect is injected, so the tests
// touch no real monitor, registry or light.
//
// Brightness has one writer at a time. While the helper runs it does all the reading
// and writing, and it may only dim once the server has the old values on disk. The
// server writes (through a second, one-shot run of the helper program, which waits
// for the first to be gone) only after the helper is lost.

const GOOD_NIGHT = 'Good Night!';
const SAME_BOOT_MS = 2 * 60 * 1000;
const EMPTY = { blackout: false, lightsOut: false, savedEffect: null, savedBrightness: null, bootTime: 0 };

function normalize(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const levels = Array.isArray(r.savedBrightness)
    ? r.savedBrightness.filter((b) => b && typeof b.key === 'string' && Number.isFinite(b.value) && b.value > 0)
      .map((b) => ({ key: b.key, value: b.value }))
    : [];
  return {
    blackout: r.blackout === true,
    lightsOut: r.lightsOut === true,
    savedEffect: typeof r.savedEffect === 'string' && r.savedEffect ? r.savedEffect.slice(0, 200) : null,
    savedBrightness: levels.length ? levels : null,
    bootTime: Number(r.bootTime) || 0,
  };
}

function createAmbient(deps) {
  const t = { enterMs: 6000, leaveMs: 4000, lostMs: 3000, confirmMs: 4000, lagMs: 10000, ...(deps.timeouts || {}) };
  let data = { ...EMPTY };
  const phase = { blackout: 'off', lightsOut: 'off' };
  const idle = () => ({ state: 'idle', error: null });
  const parts = { monitors: idle(), brightness: idle(), lights: idle() };
  const helpers = new Set();
  const waiters = new Set();
  let lostTimer = null;
  let restored = { at: -Infinity, levels: [] };   // the last values written back
  let lockDim = false;         // the lock-screen panel has covered the other monitors
  let paused = false;          // while a helper is being replaced
  let fresh = false;           // a new blackout whose brightness has not been read yet
  let queue = Promise.resolve();    // mode changes, one at a time
  let saving = Promise.resolve();   // and writes of the state file

  const view = () => ({
    blackout: phase.blackout,
    lightsOut: phase.lightsOut,
    lockedDark: lockDim,
    savedEffect: data.savedEffect,
    parts: { monitors: { ...parts.monitors }, brightness: { ...parts.brightness }, lights: { ...parts.lights } },
  });
  const emit = () => { try { deps.onChange(view()); } catch { /* a listener must not break a transition */ } };
  const setPart = (name, state, error = null) => { parts[name] = { state, error }; emit(); };
  const setPhase = (name, value) => { phase[name] = value; emit(); };
  // Writes the newest state. Resolves to whether it is on disk; never rejects.
  const save = () => {
    saving = saving.then(async () => {
      data.bootTime = deps.bootTime();
      try { await deps.save({ ...data }); return true; } catch { return false; }
    });
    return saving;
  };
  const enqueue = (run) => { const p = queue.then(run); queue = p.catch(() => {}); return p; };
  // "on" or "off", then the saved levels. Levels after "on" are the permission to dim,
  // so they are sent only when they are on disk.
  // "dim" is brightness only, for the lock-screen panel: it draws its own windows.
  const dimming = () => lockDim && !paused;
  const word = () => (data.blackout ? (dimming() ? 'on+dim' : 'on') : dimming() ? 'dim' : 'off');
  const command = () => [word(), ...(fresh ? [] : data.savedBrightness || []).map((b) => `${b.key}=${b.value}`)].join(' ');
  const sendHelpers = () => {
    for (const res of helpers) { try { res.write(`data: ${command()}\n\n`); } catch { helpers.delete(res); } }
  };
  // Resolves with the helper's report, or null when it stays silent.
  const waitFor = (want, ms) => new Promise((resolve) => {
    const w = { want, done: (v) => { clearTimeout(timer); waiters.delete(w); resolve(v); } };
    const timer = setTimeout(() => w.done(null), ms);
    waiters.add(w);
  });

  // ── Brightness ──
  // The helper read the monitors, at the start of a blackout or after a display change.
  async function gotLevels(list) {
    if (!data.blackout && !lockDim) return;
    const read = normalize({ savedBrightness: list }).savedBrightness || [];   // drops zeros
    // A monitor can report our 0 for a second or two after it was restored.
    if (fresh && Date.now() - restored.at < t.lagMs) {
      for (const b of restored.levels) {
        const i = read.findIndex((r) => r.key === b.key);
        if (i < 0) read.push(b); else read[i] = b;
      }
    }
    // Later readings only add monitors: a known one may be showing our own 0.
    const [win, lose] = fresh ? [read, data.savedBrightness || []] : [data.savedBrightness || [], read];
    const all = [...win, ...lose.filter((b) => !win.some((w) => w.key === b.key))];
    data.savedBrightness = all.length ? all : null;
    if (!all.length) { fresh = false; setPart('brightness', 'skipped', 'not_supported'); return; }
    if (!await save()) { setPart('brightness', 'failed', 'not_saved'); return; }   // never dim what could not be undone
    fresh = false;
    if (data.blackout || lockDim) sendHelpers();
  }
  const forgetLevels = async (failed) => {
    const left = (data.savedBrightness || []).filter((b) => failed.includes(b.key));
    restored = { at: Date.now(), levels: (data.savedBrightness || []).filter((b) => !failed.includes(b.key)) };
    data.savedBrightness = left.length ? left : null;   // what could not be restored stays saved
    await save();
    setPart('brightness', left.length ? 'failed' : 'idle', left.length ? 'restore_failed' : null);
  };
  // Only without a working helper.
  async function restoreWithoutHelper() {
    try { await deps.stopHelper(); } catch { /* already gone */ }
    if (!data.savedBrightness) return;
    setPart('brightness', 'pending');
    let ok = false;
    try { ok = await deps.restoreBrightness(data.savedBrightness); } catch { /* stays saved */ }
    await forgetLevels(ok ? [] : data.savedBrightness.map((b) => b.key));
  }

  // ── Blackout ──
  async function enterBlackout(resumed = false) {
    setPhase('blackout', 'entering');
    setPart('monitors', 'pending');
    setPart('brightness', 'pending');
    if (resumed) fresh = false; else if (!lockDim) fresh = true;   // the panel's levels are good
    data.blackout = true;
    await save();
    const report = waitFor('on', t.enterMs);
    sendHelpers();
    let started = helpers.size > 0;
    if (!started) { try { started = await deps.startHelper(); } catch { started = false; } }
    const r = started ? await report : null;
    if (!r || !r.covered.length) {
      await leaveBlackout(!started ? 'helper_missing' : !r ? 'helper_silent' : 'no_monitors');
      return;
    }
    setPart('monitors', 'ok');
    setPhase('blackout', 'on');
  }
  async function leaveBlackout(error = null) {
    setPhase('blackout', 'leaving');
    data.blackout = false;
    await endHelper();
    setPart('monitors', error ? 'failed' : 'idle', error);
    setPhase('blackout', 'off');
    if (lockDim) await startDim();
  }
  async function endHelper() {
    paused = true;
    fresh = false;
    await save();
    let gone = null;
    if (helpers.size) { const report = waitFor('off', t.leaveMs); sendHelpers(); gone = await report; }
    if (gone) await forgetLevels(gone.failed); else await restoreWithoutHelper();
    if (!data.savedBrightness) setPart('brightness', 'idle');
    paused = false;
  }

  // ── Locked ──
  // The panel has faded the other monitors to black on the lock screen, or cleared them.
  // Not a mode: Blackout and Lights out stay what they were.
  async function startDim() {
    if (!data.blackout) fresh = true;
    setPart('brightness', 'pending');
    sendHelpers();
    if (helpers.size) return;
    let started = false;
    try { started = await deps.startHelper(); } catch { /* stays bright */ }
    if (!started) { lockDim = false; setPart('brightness', 'idle'); }
  }
  const lockedDark = (on) => enqueue(async () => {
    if (lockDim === on) return;
    lockDim = on;
    emit();
    if (on) await startDim();
    else if (data.blackout) sendHelpers();
    else await endHelper();
  });

  // ── Lights ──
  // The newest effect that is not Good Night. An unreadable entry means "unknown":
  // the one after it would be a guess.
  async function previousEffect() {
    try {
      for (const id of (await deps.recentEffectIds()).slice(0, 2)) {
        const title = await deps.effectTitle(id);
        if (!title) return null;
        if (title !== GOOD_NIGHT) return title;
        if (data.savedEffect) return data.savedEffect;   // an earlier restore never finished
      }
    } catch { /* unknown */ }
    return null;
  }
  async function applyEffect(name) {
    const first = await tryEffect(name);
    return first === 'not_confirmed' ? tryEffect(name) : first;   // once more, then it has failed
  }
  async function tryEffect(name) {
    try {
      const r = await deps.applyEffect(name);
      if (r && r.ok === false) return String(r.error || 'failed');
      // The launcher reports success even when SignalRGB never got the request, so
      // look at SignalRGB's own history. An unreadable one can't tell either way.
      for (const end = Date.now() + t.confirmMs; ;) {
        const ids = await deps.recentEffectIds().catch(() => []);
        if (!ids.length || await deps.effectTitle(ids[0]) === name) return null;
        if (Date.now() >= end) return 'not_confirmed';
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    } catch (e) { return String((e && e.message) || e); }
  }
  async function enterLightsOut() {
    setPhase('lightsOut', 'entering');
    setPart('lights', 'pending');
    data.savedEffect = await previousEffect();
    data.lightsOut = true;
    await save();
    await Promise.all([
      applyEffect(GOOD_NIGHT).then((err) => setPart('lights', err ? 'failed' : 'ok', err || (data.savedEffect ? null : 'effect_unknown'))),
      data.blackout ? null : enterBlackout(),
    ]);
    setPhase('lightsOut', 'on');
  }
  async function leaveLightsOut() {
    setPhase('lightsOut', 'leaving');
    setPart('lights', 'pending');
    data.lightsOut = false;
    await save();
    const back = async () => {
      if (!data.savedEffect) { setPart('lights', 'skipped', 'effect_unknown'); return; }
      const err = await applyEffect(data.savedEffect);
      if (!err) { data.savedEffect = null; await save(); }
      setPart('lights', err ? 'failed' : 'idle', err);
    };
    await Promise.all([back(), data.blackout ? leaveBlackout() : null]);
    setPhase('lightsOut', 'off');
  }

  // mode: on | off | toggle. A toggle during a transition is a double tap: ignored.
  function change(name, mode) {
    const field = name === 'lightsOut' ? 'lightsOut' : 'blackout';
    if (mode === 'toggle') {
      if (phase[field] === 'entering' || phase[field] === 'leaving') return Promise.resolve({ ok: true, ignored: true, state: view() });
      mode = phase[field] === 'on' ? 'off' : 'on';
      phase[field] = mode === 'on' ? 'entering' : 'leaving';   // claimed now, before any await
    }
    const on = mode === 'on';
    return enqueue(async () => {
      if (data[field] !== on) {
        if (field === 'lightsOut') await (on ? enterLightsOut() : leaveLightsOut());
        else await (on ? enterBlackout() : leaveBlackout());
      } else if (phase[field] !== (on ? 'on' : 'off')) setPhase(field, on ? 'on' : 'off');
      const failed = on && field === 'blackout' && !data.blackout;
      return { ok: !failed, ...(failed ? { error: parts.monitors.error } : {}), state: view() };
    });
  }
  const exit = () => change(data.lightsOut ? 'lightsOut' : 'blackout', 'off');

  // Somebody uses the monitors on the lock screen, or signed in. Only the monitors come
  // back: the lights stay out until they are turned on, with the effect still saved.
  const wake = () => enqueue(async () => {
    lockDim = false;
    if (data.blackout) await leaveBlackout();
    else if (helpers.size) await endHelper();
  });

  // ── Helper process ──
  function attachHelper(req, res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive' });
    helpers.add(res);
    clearTimeout(lostTimer);
    sendHelpers();
    // Lets the helper tell a dead server from a quiet one. Runs only while it is connected.
    const beat = setInterval(() => { try { res.write(':\n\n'); } catch { /* closing */ } }, 3000);
    if (beat.unref) beat.unref();
    req.on('close', () => {
      clearInterval(beat);
      helpers.delete(res);
      if (helpers.size) return;
      if (paused || (!data.blackout && !lockDim)) return;
      clearTimeout(lostTimer);
      lostTimer = setTimeout(() => {
        if (helpers.size) return;
        enqueue(() => {
          if (helpers.size) return null;
          const was = lockDim;
          lockDim = false;   // not tried again until the panel asks again
          return data.blackout ? leaveBlackout('helper_lost') : was ? endHelper() : null;
        });
      }, t.lostMs);
    });
  }
  function helperReport(body) {
    const b = body && typeof body === 'object' ? body : {};
    if (b.event === 'exit') { exit(); return; }
    if (b.event === 'wake') { wake(); return; }
    const names = (v) => (Array.isArray(v) ? v.filter((k) => typeof k === 'string').slice(0, 16) : []);
    if (b.event === 'levels') {
      const list = Array.isArray(b.levels) ? b.levels.slice(0, 16) : [];
      gotLevels(list.filter(Array.isArray).map(([key, value]) => ({ key, value })));
      return;
    }
    if (b.event === 'brightness') {
      if (!data.blackout && !lockDim) return;
      if (names(b.failed).length) setPart('brightness', 'failed', 'write_failed');
      else setPart('brightness', b.dim === true ? 'ok' : 'idle');
      return;
    }
    if (b.event !== 'on' && b.event !== 'off') return;
    // It exits after this, so the next blackout must start a new one.
    if (b.event === 'off') { for (const res of helpers) { try { res.end(); } catch { /* closed */ } } helpers.clear(); }
    for (const w of [...waiters]) if (w.want === b.event) w.done({ covered: names(b.covered), failed: names(b.failed) });
  }

  // After a server restart the dark state carries on. After a reboot it does not:
  // nobody wants to sign in to black monitors, so everything goes back to normal.
  function init() {
    return enqueue(async () => {
      try { data = normalize(await deps.load()); } catch { data = { ...EMPTY }; }
      if (!data.blackout && !data.lightsOut) { if (data.savedBrightness) await restoreWithoutHelper(); return; }
      if (Math.abs(deps.bootTime() - data.bootTime) > SAME_BOOT_MS) {
        if (data.lightsOut) await leaveLightsOut(); else await leaveBlackout();
        return;
      }
      if (data.lightsOut) { parts.lights = { state: 'ok', error: data.savedEffect ? null : 'effect_unknown' }; setPhase('lightsOut', 'on'); }
      if (data.blackout) await enterBlackout(true);
    });
  }

  return { init, change, exit, wake, lockedDark, attachHelper, helperReport, view, settled: () => queue.then(() => saving) };
}

// `reg query` output for recentlyPlayed → effect ids, newest first. Anything but
// exactly one list (several accounts, a new format) is unknown.
function parseRecentEffects(stdout) {
  const lists = String(stdout || '').split(/\r?\n/).map((l) => /^\s+items\s+REG_(?:MULTI_)?SZ\s+(.*)$/.exec(l)).filter(Boolean);
  if (lists.length !== 1) return [];
  return lists[0][1].split('\\0').map((s) => s.trim()).filter(Boolean);
}

module.exports = { createAmbient, parseRecentEffects, normalize, GOOD_NIGHT };