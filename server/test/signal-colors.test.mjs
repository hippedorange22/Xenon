import { test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createSignalColors, parsePacket, pickAccent, parseSaved, savedZones, toHsl } = require('../signal-colors.js');
const { createCoverLead, HOLD_MS } = require('../cover-lead.js');

const all = (c) => Array.from({ length: 8 }, () => c);
const packet = (zones) => Buffer.from([...Buffer.from('XRGB'), 1, 8, ...zones.flat()]);
const HERE = { address: '127.0.0.1' };
const ORANGE = [255, 120, 20], BLUE = [20, 60, 255], BLACK = [0, 0, 0];

test('only an exact packet is read', () => {
  assert.deepEqual(parsePacket(packet(all(ORANGE))), all(ORANGE));
  const good = packet(all(ORANGE)), wrong = (i, v) => { const b = Buffer.from(good); b[i] = v; return b; };
  for (const bad of [null, 'XRGB', Buffer.alloc(0), good.subarray(0, 29), Buffer.concat([good, Buffer.of(0)]), wrong(0, 0), wrong(4, 2), wrong(5, 7)]) assert.equal(parsePacket(bad), null);
});

test('the accent is readable, and stays while its hue is still there', () => {
  const { color, hue } = pickAccent([...all(BLACK).slice(1), [60, 0, 0]].map((c, i) => (i === 3 ? BLUE : c)));
  const { s, l, h } = toHsl([1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16)));
  assert.ok(s <= 0.87 && l >= 0.4 && l <= 0.64 && Math.abs(h - toHsl(BLUE).h) < 3);
  assert.equal(pickAccent([ORANGE, BLUE], hue).keep, true);
  assert.equal(pickAccent(all(ORANGE), hue).keep, undefined);
  assert.equal(pickAccent(all([200, 200, 205])), null);
});

// A clock that only moves when told to.
function rig(saved) {
  const box = { t: 0, watched: true, rooms: [], accents: [], reads: 0 };
  const c = createSignalColors({ now: () => box.t, port: 0, tickMs: 1e6, watched: () => box.watched, onRoom: (r) => box.rooms.push(r), onAccent: (a) => box.accents.push(a), saved: async () => { box.reads++; return saved; } });
  return { c, box, send: (zones, from = HERE) => c.receive(packet(zones), from) };
}

test('live colours go out a few times a second, and the accent far less often', () => {
  const { box, send } = rig();
  for (let i = 0; i < 150; i++) { box.t = i * 66; send(all(i % 2 ? ORANGE : BLUE)); }   // ten seconds, flashing
  assert.ok(box.rooms.length >= 30 && box.rooms.length <= 51, `${box.rooms.length}`);
  assert.ok(box.accents.length <= 3, `${box.accents.length}`);
  const n = box.rooms.length;
  box.t += 1000; send(all(ORANGE), { address: '192.168.1.5' });
  box.watched = false; send(all(ORANGE));
  assert.equal(box.rooms.length, n);
});

test('a dark effect gives the colours up, but a pulse to black does not', () => {
  const { c, box, send } = rig();
  send(all(ORANGE));
  box.t = 1000; send(all(BLACK)); box.t = 2500; send(all(BLACK));
  assert.ok(c.room() && c.accent());
  box.t = 4500; send(all(BLACK));
  assert.equal(c.room(), null);
  assert.equal(c.accent(), null);
});

test('saved colours stand in until live ones come, and after they stop', async () => {
  const { c, box, send } = rig(all(BLUE));
  c.enable(true); await c.tick(); await new Promise((r) => setTimeout(r, 5));
  assert.match(c.room(), /^(143cff){8}$/);
  box.t = 500; send(all(ORANGE)); box.t = 1000; await c.tick();
  assert.equal(box.reads, 1);
  assert.match(c.room(), /^(ff7814){8}$/);
  box.t = 11000; await c.tick();
  assert.equal(box.reads, 2);
  assert.match(c.room(), /^(143cff){8}$/);
  c.enable(false);
  assert.deepEqual([c.room(), c.accent(), c.port()], [null, null, 0]);
});

test('it listens on this PC only while the setting is on', async () => {
  const { c, box } = rig(null);
  assert.equal(c.port(), 0);
  c.enable(true);
  for (let i = 0; i < 100 && !(() => { try { return c.port(); } catch { return 0; } })(); i++) await new Promise((r) => setTimeout(r, 10));
  const s = dgram.createSocket('udp4');
  s.send(packet(all(ORANGE)), c.port(), '127.0.0.1');
  for (let i = 0; i < 200 && !box.rooms.length; i++) await new Promise((r) => setTimeout(r, 10));
  s.close(); c.enable(false);
  assert.match(box.rooms[0], /^(ff7814){8}$/);
});

test('saved colours: picked ones win over defaults, whichever way they are stored', () => {
  const qt = (...n) => { const b = Buffer.alloc(24); b.write('@Variant(', 'latin1'); b.writeUInt32BE(0x43, 9); b[13] = n[0]; [65535, ...n.slice(1)].forEach((v, i) => b.writeUInt16BE(v, 14 + i * 2)); return Buffer.from([...b].flatMap((v) => [v, 0])).toString('hex').toUpperCase(); };
  const out = ['HKEY_CURRENT_USER\\Software\\x', '    one    REG_SZ    #ff6a1f', `    two    REG_BINARY    ${qt(4, 18000, 65535, 32767)}`, `    three    REG_BINARY    ${qt(2, 24000, 65535, 65535)}`, '    bad    REG_BINARY    4000', '    speed    REG_SZ    40', ''].join('\r\n');
  assert.deepEqual(parseSaved(out), { one: [255, 106, 31], two: [0, 255, 255], three: [0, 0, 255] });
  const html = '<meta property="one" type="color" default="#000001"><meta type=\'color\' property=\'four\' default=\'#00ff00\'/><meta property="speed" type="number" default="5"><meta property="back" type="color" default="#000000">';
  const z = savedZones(html, out);
  assert.deepEqual([z.length, z[0], z[7]], [8, [255, 106, 31], [0, 255, 0]]);
  assert.equal(savedZones('<title>Rainbow</title>', out), null);
});

// ── The cover and its three minutes ──
function lead() {
  const box = { t: 0, due: null, said: [], started: 0 };
  const c = createCoverLead({ onChange: (v) => box.said.push(v), setTimeout: (f, ms) => { box.started++; box.due = { f, at: box.t + ms }; return box.due; }, clearTimeout: (x) => { if (x && x === box.due) box.due = null; } });
  return { c, box, to: (t) => { box.t = t; if (box.due && t >= box.due.at) { const { f } = box.due; box.due = null; f(); } } };
}
const SONG = { active: true, source: 'Spotify.exe', title: 'A', artist: 'B', playbackStatus: 'Playing' };
const PAUSED = { ...SONG, playbackStatus: 'Paused' };

test('a paused song keeps its colours for three minutes, on one timer', () => {
  const { c, box, to } = lead();
  c.update(SONG); assert.equal(box.due, null);
  for (let t = 0; t < HOLD_MS; t += 2000) { to(t); c.update(PAUSED); }
  assert.deepEqual([c.leads(), box.started], [true, 1]);
  to(HOLD_MS); c.update(PAUSED);
  assert.deepEqual([c.leads(), box.started, box.said], [false, 1, [true, false]]);
  c.update(SONG); assert.equal(c.leads(), true);                 // resumed: back at once
});

test('resuming or another paused song starts the three minutes again; closing ends them', () => {
  const { c, box, to } = lead();
  c.update(SONG); c.update(PAUSED);
  to(170000); c.update(SONG); c.update(PAUSED);
  to(200000); assert.equal(c.leads(), true);
  c.update({ ...PAUSED, title: 'C' });
  to(360000); assert.equal(c.leads(), true);
  to(380000); assert.equal(c.leads(), false);
  c.update({ ...PAUSED, title: 'D' }); assert.equal(c.leads(), true);
  c.update({ active: false });
  assert.deepEqual([c.leads(), box.due], [false, null]);
});
