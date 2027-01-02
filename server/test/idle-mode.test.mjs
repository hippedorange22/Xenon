import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
const { createIdle, publicState, publicArt } = createRequire(import.meta.url)('../idle.js');

const AMBIENT = { lockedDark: false, blackout: 'off', lightsOut: 'off', savedEffect: 'SECRET effect', parts: {} };
const OWN = { on: false, resident: false, offAfter: 0 };
const ART = 'data:image/png;base64,QUJD';
const SPOTIFY = { active: true, source: 'Spotify.exe', playbackStatus: 'Playing', title: 'Song', artist: 'Band', album: 'SECRET album', thumbnail: ART,
  app: 'SECRET app', position: 12, url: 'https://SECRET', sessions: [{ title: 'SECRET session' }], notification: 'SECRET', calendar: ['SECRET'] };
const VIDEO = { ...SPOTIFY, source: 'Chrome', title: 'SECRET video', artist: 'SECRET channel' };

test('the feed is exactly the allow-list, whatever the payload holds', () => {
  assert.deepEqual(Object.keys(publicState(SPOTIFY, AMBIENT, OWN)).sort(), ['artist', 'blackout', 'closable', 'darkAfter', 'glow', 'lights', 'offAfter', 'open', 'playing', 'resident', 'screens', 'show', 'tint', 'title']);
  for (const m of [SPOTIFY, VIDEO, { ...VIDEO, source: '' }, { ...VIDEO, active: false }, null]) {
    assert.ok(!JSON.stringify([publicState(m, AMBIENT, OWN), publicArt(m)]).includes('SECRET'));
  }
  assert.deepEqual([publicState(SPOTIFY, AMBIENT, OWN).title, publicArt(SPOTIFY)], ['Song', 'QUJD']);
});

test('a browser shows its title only while YouTube Music is certain', () => {
  const shown = (o) => [publicState({ ...VIDEO, ...o }, AMBIENT, OWN).title, publicArt({ ...VIDEO, ...o })];
  assert.deepEqual(shown({}), ['Playing', '']);
  assert.deepEqual(shown({ site: 'youtubemusic' }), ['Playing', '']);                    // the answer for the page before
  assert.deepEqual(shown({ site: 'youtubemusic', siteSure: false }), ['Playing', '']);
  assert.deepEqual(shown({ site: '', siteSure: true }), ['Playing', '']);
  assert.deepEqual(shown({ site: 'youtubemusic', siteSure: true, title: 'Song' }), ['Song', 'QUJD']);
  assert.equal(publicState({ ...VIDEO, source: 'NotSpotify.exe' }, AMBIENT, OWN).title, 'Playing');
});

function rig(settings, retryMs) {
  const log = [];
  const box = { media: SPOTIFY, ambient: { ...AMBIENT } };
  const idle = createIdle({
    colors: () => box.colors || {}, getMedia: async () => box.media, ambientView: () => box.ambient, media: async (a) => log.push(a),
    woke: () => log.push('woke'), ambient: async (n, m) => log.push(`${n} ${m}`), startHelper: async (n) => log.push(n > 1 ? `start ${n}` : 'start'), retryMs, onCovered: (c) => log.push(`covered ${c}`), lockedDark: (d) => { if (d || box.dark) log.push(`dark ${d}`); box.dark = d; },
  }, settings);
  const attach = () => {
    const req = new EventEmitter(), got = [];
    idle.attach(req, { writeHead() {}, write: (s) => { if (s.startsWith('data:')) got.push(JSON.parse(s.slice(5))); } });
    return { req, got };
  };
  return { idle, log, box, attach, tick: () => new Promise((r) => setTimeout(r, 5)) };
}

test('unlocked, any source shows its title; locking filters it again', async () => {
  const { idle, box, attach, tick } = rig();
  box.media = VIDEO;
  const a = attach(); await tick();
  const last = () => a.got.filter((g) => 'title' in g).pop();
  const art = () => a.got.filter((g) => 'art' in g).pop();
  assert.deepEqual([last().title, last().artist, last().open, art().art], ['Playing', '', false, '']);   // not told yet: filtered
  await idle.command({ cmd: 'locked', on: false }); await tick();
  assert.deepEqual([last().title, last().artist, last().open, art()], ['SECRET video', 'SECRET channel', true, { art: 'QUJD', open: true }]);
  const before = a.got.length;
  await idle.command({ cmd: 'locked', on: true }); await tick();
  assert.deepEqual([last().title, last().artist, last().open, art().art], ['Playing', '', false, '']);
  assert.ok(a.got.length > before && !JSON.stringify(a.got.slice(before)).includes('SECRET'));
  for (const on of [undefined, null, 0, 'false']) { await idle.command({ cmd: 'locked', on }); await tick(); assert.equal(last().open, false); }
});

test('a lock during a slow media read is respected, and a new panel starts filtered', async () => {
  const { idle, box, attach, tick } = rig();
  box.media = VIDEO;
  const a = attach(); await tick();
  await idle.command({ cmd: 'locked', on: false }); await tick();
  const from = a.got.length;
  const slow = idle.refresh();
  await idle.command({ cmd: 'locked', on: true });
  await slow; await tick();
  assert.ok(!JSON.stringify(a.got.slice(from)).includes('SECRET'));
  await idle.command({ cmd: 'locked', on: false }); await tick();
  a.req.emit('close');
  const b = attach(); await tick();
  assert.ok(!JSON.stringify(b.got).includes('SECRET'));
});

test('only the listed commands do anything', async () => {
  const { idle, log } = rig();
  for (const body of [{ cmd: 'playpause' }, { cmd: 'lights', on: false }, { cmd: 'lights', on: true }, { cmd: 'screens', on: false }]) assert.equal((await idle.command(body)).ok, true);
  assert.deepEqual(log, ['playpause', 'lightsOut on', 'lightsOut off', 'blackout on']);
  for (const body of [null, {}, { cmd: 'lock' }, { cmd: 'constructor' }, { cmd: ['next'] }]) assert.equal((await idle.command(body)).ok, false);
  assert.equal(log.length, 4);
});

test('the panel starts for Idle mode and for Lights out, and only then', async () => {
  const { idle, log, box } = rig();
  idle.ensure(); assert.deepEqual(log, []);
  box.ambient.blackout = 'on'; idle.ensure(); assert.deepEqual(log, []);
  box.ambient.lightsOut = 'entering'; idle.ensure(); idle.ensure();
  assert.deepEqual(log, ['start']);
  const other = rig(); other.idle.change('toggle');
  assert.deepEqual(other.log, ['start']);
  const lock = rig({ lockPanel: true }); lock.idle.ensure();
  assert.deepEqual(lock.log, ['start']);
});

test('a panel that never connects is tried again, and a resident one comes back', async () => {
  const real = Date.now;
  let skew = 0;
  Date.now = () => real() + skew;
  const wait = async () => { skew += 5000; await new Promise((r) => setTimeout(r, 25)); };
  try {
    const { idle, log, attach } = rig({ lockPanel: true }, 10);
    idle.ensure(); await wait(); await wait();
    assert.equal(log[1], 'start 2');
    const a = attach();
    const n = log.length;
    await wait();
    assert.equal(log.length, n);            // connected: nothing more is started
    a.req.emit('close'); await wait();
    assert.equal(log[n + 1] || log[n], 'start');
    attach();
  } finally { Date.now = real; }
});

test('the Screens switch tells the truth about a timed blackout too', async () => {
  const s = (o) => { const v = publicState(null, { ...AMBIENT, ...o }, OWN); return [v.screens, v.blackout, v.lights]; };
  assert.deepEqual(s({}), [true, false, true]);
  assert.deepEqual(s({ blackout: 'on' }), [false, true, true]);
  assert.deepEqual(s({ lockedDark: true }), [false, false, true]);
  assert.deepEqual(s({ lightsOut: 'on' }), [true, false, false]);        // after signing in
  const { idle, log } = rig();
  await idle.command({ cmd: 'woke' });
  assert.deepEqual(log, ['woke']);
});

test('the other monitors go dark only for a connected panel, and light up when it is lost', async () => {
  const { idle, log, attach, tick } = rig({ lockPanel: true });
  await idle.command({ cmd: 'dark', on: true });
  assert.deepEqual(log, []);
  const a = attach(); await tick();
  assert.equal(a.got.filter((g) => 'darkAfter' in g).pop().darkAfter, 60);
  await idle.command({ cmd: 'dark', on: true });
  a.req.emit('close');
  assert.deepEqual(log.filter((l) => l.startsWith('dark')), ['dark true', 'dark false']);
  for (const [v, want] of [[0, 0], [90, 90], ['x', 0], [-5, 0]]) {
    const b = rig({ blackAfterSeconds: v }).attach(); await tick();
    assert.equal(b.got.filter((g) => 'darkAfter' in g).pop().darkAfter, want);
  }
});

test('the panel gets the cover first, then only what changed', async () => {
  const { idle, box, attach, tick } = rig();
  const a = attach(); await tick();
  assert.deepEqual(a.got.map((g) => Object.keys(g)[0]), ['art', 'show']);
  await idle.refresh(); assert.equal(a.got.length, 2);
  box.media = { ...SPOTIFY, playbackStatus: 'Paused' };
  await idle.refresh();
  assert.equal(a.got.length, 3);
  assert.equal(a.got[2].playing, false);
});

test('a closed panel uncovers the dashboard', async () => {
  const { idle, log, attach, tick } = rig();
  idle.change('on'); const a = attach(); await tick();
  await idle.command({ cmd: 'covered', on: true });
  a.req.emit('close');
  assert.equal(log.pop(), 'covered false');
  assert.equal(idle.change('toggle').on, true);
});

test('the panel gets the lights only while it shows, and only when no cover decides', async () => {
  const { idle, box, attach, tick } = rig();
  const room = 'ff8000'.repeat(8);
  box.colors = { cover: true, follow: true, accent: '#123456', room };
  const a = attach(); await tick();
  const state = () => a.got.filter((g) => 'show' in g).pop();
  const rooms = () => a.got.filter((g) => 'room' in g).map((g) => g.room);
  await idle.command({ cmd: 'covered', on: true });
  assert.deepEqual([state().glow, state().tint, rooms()], [true, '', []]);
  box.colors = { ...box.colors, cover: false };               // paused for three minutes
  await idle.refresh();
  assert.deepEqual([state().glow, state().tint, rooms()], [false, '#123456', [room]]);
  await idle.command({ cmd: 'covered', on: false });
  box.colors.room = '0080ff'.repeat(8); idle.paint();
  assert.equal(rooms().length, 1);                            // hidden: left alone
  await idle.command({ cmd: 'covered', on: true });
  box.colors.room = null; idle.paint();                       // the lights went out
  assert.deepEqual(rooms(), [room, '0080ff'.repeat(8), null]);
  box.colors = { cover: true, follow: false, accent: 'javascript', room };
  box.media = VIDEO; await idle.command({ cmd: 'locked', on: true }); await tick();
  assert.deepEqual([state().glow, state().tint, rooms().pop()], [false, '', room]);   // a hidden cover can't decide
});
