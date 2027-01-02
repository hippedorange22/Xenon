'use strict';
// Blackout (the other monitors go black) and Lights out (blackout plus the
// SignalRGB "Good Night!" effect). The server owns the state; the dashboard only
// shows it, and a small helper process only draws it.
//
// What must survive a crash (the previous effect and brightness) is on disk
// before anything visible changes. Every side effect is injected, so the tests
// touch no real monitor, registry or light.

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
  const t = { enterMs: 6000, leaveMs: 1500, lostMs: 3000, ...(deps.timeouts || {}) };
  let data = { ...EMPTY };
  const phase = { blackout: 'off', lightsOut: 'off' };
  const idle = () => ({ state: 'idle', error: null });
  const parts = { monitors: idle(), brightness: idle(), lights: idle() };
  const helpers = new Set();
  const waiters = new Set();
  let covered = [];
  let away = false;            // PIN page or lock screen: the monitors must be readable
  let lostTimer = null;
  let queue = Promise.resolve();        // mode changes, one at a time
  let levelQueue = Promise.resolve();   // DDC is slow (seconds), so it never holds up a mode change

  const view = () => ({
    blackout: phase.blackout,
    lightsOut: phase.lightsOut,
    savedEffect: data.savedEffect,
    parts: { monitors: { ...parts.monitors }, brightness: { ...parts.brightness }, lights: { ...parts.lights } },
  });
  const emit = () => { try { deps.onChange(view()); } catch { /* a listener must not break a transition */ } };
  const setPart = (name, state, error = null) => { parts[name] = { state, error }; emit(); };
  const setPhase = (name, value) => { phase[name] = value; emit(); };
  const save = () => { data.bootTime = deps.bootTime(); return deps.save({ ...data }); };
  const enqueue = (run) => { const p = queue.then(run); queue = p.catch(() => {}); return p; };
  const sendHelpers = () => {
    for (const res of helpers) { try { res.write(`data: ${JSON.stringify({ blackout: data.blackout })}\n\n`); } catch { helpers.delete(res); } }
  };
  // Resolves with the helper's report, or null when it stays silent.
  const waitFor = (want, ms) => new Promise((resolve) => {
    const w = { want, done: (v) => { clearTimeout(timer); waiters.delete(w); resolve(v); } };
    const timer = setTimeout(() => w.done(null), ms);
    waiters.add(w);
  });

  // ── Brightness ──
  const wantDim = () => data.blackout && !away;
  const levelJob = (run) => { levelQueue = levelQueue.then(run).catch((e) => setPart('brightness', 'failed', String((e && e.message) || e))); return levelQueue; };
  const writeLevels = async (pick) => {
    const failed = [];
    for (const b of data.savedBrightness || []) {
      try { await deps.setBrightness(b.key, pick(b)); } catch { failed.push(b); }
    }
    return failed;
  };
  const dim = () => levelJob(async () => {
    if (!wantDim()) return;
    setPart('brightness', 'pending');
    if (!data.savedBrightness) {
      const only = new Set(covered);
      const found = (await deps.listBrightness()).filter((b) => only.has(b.key) && b.value > 0);
      if (!wantDim()) { setPart('brightness', 'idle'); return; }   // switched back while reading
      if (!found.length) { setPart('brightness', 'skipped', 'not_supported'); return; }
      data.savedBrightness = found.map((b) => ({ key: b.key, value: b.value }));
      await save();
    }
    const failed = await writeLevels(() => 0);
    setPart('brightness', failed.length ? 'failed' : 'ok', failed.length ? 'write_failed' : null);
  });
  const undim = (forget) => levelJob(async () => {
    if (!data.savedBrightness || (forget ? data.blackout : wantDim())) return;
    setPart('brightness', 'pending');
    const failed = await writeLevels((b) => b.value);
    // A value that could not be written back stays saved, for the next attempt.
    if (forget) { data.savedBrightness = failed.length ? failed : null; await save(); }
    setPart('brightness', failed.length ? 'failed' : 'idle', failed.length ? 'restore_failed' : null);
  });

  // ── Blackout ──
  async function enterBlackout() {
    setPhase('blackout', 'entering');
    setPart('monitors', 'pending');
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
    dim();
  }
  async function leaveBlackout(error = null) {
    setPhase('blackout', 'leaving');
    data.blackout = false;
    await save();
    undim(true);
    if (helpers.size) { const gone = waitFor('off', t.leaveMs); sendHelpers(); await gone; }
    covered = [];
    setPart('monitors', error ? 'failed' : 'idle', error);
    setPhase('blackout', 'off');
  }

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
    try {
      const r = await deps.applyEffect(name);
      return r && r.ok === false ? String(r.error || 'failed') : null;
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
      away = false;
      if (!data.blackout) return;
      clearTimeout(lostTimer);
      lostTimer = setTimeout(() => { if (!helpers.size) enqueue(() => (data.blackout ? leaveBlackout('helper_lost') : null)); }, t.lostMs);
    });
  }
  function helperReport(body) {
    const b = body && typeof body === 'object' ? body : {};
    if (b.event === 'exit') { exit(); return; }
    if (b.event === 'away') {
      if (away === (b.away === true)) return;
      away = b.away === true;
      if (away) undim(false); else if (phase.blackout === 'on') dim();
      return;
    }
    if (b.event !== 'on' && b.event !== 'off') return;
    covered = Array.isArray(b.covered) ? b.covered.filter((k) => typeof k === 'string').slice(0, 16) : [];
    // It exits after this, so the next blackout must start a new one.
    if (b.event === 'off') { for (const res of helpers) { try { res.end(); } catch { /* closed */ } } helpers.clear(); }
    for (const w of [...waiters]) if (w.want === b.event) w.done({ covered });
  }

  // After a server restart the dark state carries on. After a reboot it does not:
  // nobody wants to sign in to black monitors, so everything goes back to normal.
  function init() {
    return enqueue(async () => {
      try { data = normalize(await deps.load()); } catch { data = { ...EMPTY }; }
      if (!data.blackout && !data.lightsOut) { undim(true); return; }
      if (Math.abs(deps.bootTime() - data.bootTime) > SAME_BOOT_MS) {
        if (data.lightsOut) await leaveLightsOut(); else await leaveBlackout();
        return;
      }
      if (data.lightsOut) { parts.lights = { state: 'ok', error: data.savedEffect ? null : 'effect_unknown' }; setPhase('lightsOut', 'on'); }
      if (data.blackout) await enterBlackout();
    });
  }

  return { init, change, exit, attachHelper, helperReport, view, settled: () => queue.then(() => levelQueue) };
}

// `reg query` output for recentlyPlayed → effect ids, newest first. Anything but
// exactly one list (several accounts, a new format) is unknown.
function parseRecentEffects(stdout) {
  const lists = String(stdout || '').split(/\r?\n/).map((l) => /^\s+items\s+REG_(?:MULTI_)?SZ\s+(.*)$/.exec(l)).filter(Boolean);
  if (lists.length !== 1) return [];
  return lists[0][1].split('\\0').map((s) => s.trim()).filter(Boolean);
}

module.exports = { createAmbient, parseRecentEffects, normalize, GOOD_NIGHT };