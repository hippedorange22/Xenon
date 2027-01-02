'use strict';
// "Follow Signal RGB Colors": what colours the room's lights show now.
//
// Live colours come from our small SignalRGB plugin (apps/signalrgb), which sends eight
// zones over UDP to this PC only. Without them, the saved colours of the effect in use
// stand in. Both are turned into two things: `room`, the zones for the Idle mode panel,
// and `accent`, one readable colour for the dashboard that changes only now and then.
// Nothing listens and nothing is read while the setting is off.

const dgram = require('dgram');

const PORT = 37220;
const ZONES = 8;
const LENGTH = 6 + ZONES * 3;
const DARK = 24;           // of 255: below this a light is off
const LIVE_MS = 3000;
const DARK_MS = 3000;      // an effect that only pulses to black isn't off
const ROOM_GAP_MS = 200;   // the panel fades between colours itself
const ACCENT_GAP_MS = 4000;
const SAVED_MS = 10000;

// "XRGB", version 1, 8 zones, then their RGB. Anything else is not ours.
function parsePacket(buf) {
  if (!Buffer.isBuffer(buf) || buf.length !== LENGTH || buf.toString('latin1', 0, 4) !== 'XRGB' || buf[4] !== 1 || buf[5] !== ZONES) return null;
  return Array.from({ length: ZONES }, (_, i) => [...buf.subarray(6 + i * 3, 9 + i * 3)]);
}

function toHsl([r, g, b]) {
  const max = Math.max(r, g, b) / 255, min = Math.min(r, g, b) / 255, d = max - min, l = (max + min) / 2;
  if (!d) return { h: 0, s: 0, l, c: 0 };
  const h = max === r / 255 ? ((g - b) / 255 / d + 6) % 6 : max === g / 255 ? (b - r) / 255 / d + 2 : (r - g) / 255 / d + 4;
  return { h: h * 60, s: d / (1 - Math.abs(2 * l - 1)), l, c: d };
}
function fromHsl(h, s, l) {
  const a = s * Math.min(l, 1 - l);
  return [0, 8, 4].map((n) => { const k = (n + h / 30) % 12; return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))); });
}
const hex = (c) => c.map((v) => v.toString(16).padStart(2, '0')).join('');
const hueGap = (a, b) => { const d = Math.abs(a - b) % 360; return Math.min(d, 360 - d); };
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// The strongest colour, in the band that reads well as an accent (see album-theme.js).
// A hue already in use stays while the lights still show something close to it.
function pickAccent(zones, hue = null) {
  const all = zones.map(toHsl).sort((a, b) => b.c - a.c);
  if (!all.length || all[0].c < 0.12) return null;   // white or grey light has no hue to follow
  if (hue !== null && all.some((z) => hueGap(z.h, hue) < 25 && z.c > all[0].c * 0.5)) return { hue, keep: true };
  const { h, s, l } = all[0];
  return { hue: h, color: `#${hex(fromHsl(h, clamp(s, 0.42, 0.85), clamp(l, 0.42, 0.62)))}` };
}

// ── Saved colours of an effect ──
// The colour settings an effect declares, in its own order: [name, default].
function effectColors(html) {
  const out = [];
  for (const [tag] of String(html || '').matchAll(/<meta\b[^>]*>/gi)) {
    const at = (name) => (new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag) || []).slice(1).find((v) => v !== undefined);
    if (String(at('type')).toLowerCase() === 'color' && at('property')) out.push([at('property'), at('default') || '']);
  }
  return out;
}
const fromHex = (v) => { const m = /^#?([0-9a-f]{6})$/i.exec(String(v).trim()); return m ? [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)) : null; };
// SignalRGB keeps a picked colour as text, or as a serialised Qt colour: "@Variant(",
// type 67, then how it is given (1 RGB, 2 HSV, 4 HSL) and four 16-bit numbers.
function fromVariant(hexBytes) {
  const wide = Buffer.from(hexBytes, 'hex');
  const b = Buffer.from(Array.from({ length: wide.length >> 1 }, (_, i) => wide[i * 2]));
  if (b.toString('latin1', 0, 9) !== '@Variant(' || b.length < 24 || b.readUInt32BE(9) !== 0x43) return null;
  const [x, y, z] = [16, 18, 20].map((i) => b.readUInt16BE(i));
  if (b[13] === 1) return [x, y, z].map((v) => v >> 8);
  const h = x === 65535 ? 0 : (x / 100) % 360, s = y / 65535, v = z / 65535;
  if (b[13] === 4) return fromHsl(h, s, v);
  if (b[13] !== 2) return null;
  const l = v * (1 - s / 2);
  return fromHsl(h, l > 0 && l < 1 ? (v - l) / Math.min(l, 1 - l) : 0, l);
}
// `reg query` output → { name: [r, g, b] }
function parseSaved(stdout) {
  const out = {};
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const m = /^ {4}(\S.*?) {4}REG_(SZ|BINARY) {4}(.*)$/.exec(line);
    const c = m && (m[2] === 'SZ' ? fromHex(m[3]) : fromVariant(m[3]));
    if (c) out[m[1]] = c;
  }
  return out;
}
// Spread over the zones from left to right. Black is a background, not a light.
function savedZones(html, stdout) {
  const saved = parseSaved(stdout);
  const list = effectColors(html).map(([name, def]) => saved[name] || fromHex(def)).filter((c) => c && Math.max(...c) >= DARK).slice(0, 5);
  if (!list.length) return null;
  return Array.from({ length: ZONES }, (_, i) => {
    const at = i / (ZONES - 1) * (list.length - 1), k = Math.min(Math.floor(at), list.length - 1), next = list[k + 1] || list[k];
    return list[k].map((v, j) => Math.round(v + (next[j] - v) * (at - k)));
  });
}

// deps: { saved() → zones or null, watched() → bool, onRoom(hex|null), onAccent('#hex'|null), port?, now?, tickMs? }
function createSignalColors(deps) {
  const now = deps.now || (() => Date.now());
  let socket = null, timer = null, on = false;
  let heard = -Infinity, lit = -Infinity, savedAt = -Infinity, reading = false;
  let room = null, roomAt = -Infinity;
  let accent = null, hue = null, accentAt = -Infinity;

  function setRoom(value) {
    if (value === room || (value && room && now() - roomAt < ROOM_GAP_MS)) return;
    room = value; roomAt = now();
    deps.onRoom(room);
  }
  function setAccent(pick) {
    if (pick && pick.keep) return;
    const color = pick ? pick.color : null;
    if (color === accent || now() - accentAt < ACCENT_GAP_MS) return;
    accent = color; hue = pick ? pick.hue : null; accentAt = now();
    deps.onAccent(accent);
  }
  function show(zones) {
    if (zones && zones.some((c) => Math.max(...c) >= DARK)) lit = now();
    if (!zones || now() - lit >= DARK_MS) { setRoom(null); setAccent(null); return; }
    setRoom(zones.map(hex).join(''));
    if (lit === now()) setAccent(pickAccent(zones, hue));
  }
  function receive(buf, from) {
    const zones = from && from.address === '127.0.0.1' ? parsePacket(buf) : null;
    if (!zones) return;
    heard = now();
    if (deps.watched()) show(zones);
  }
  function listen() {
    const s = dgram.createSocket('udp4');
    socket = s;
    // Another program has the port: saved colours until it is free.
    s.on('error', () => { try { s.close(); } catch { /* never opened */ } if (socket === s) socket = null; });
    s.on('message', receive);
    s.bind({ port: deps.port ?? PORT, address: '127.0.0.1', exclusive: true });
    s.unref();
  }
  async function tick() {
    if (!on || !deps.watched() || now() - heard < LIVE_MS || reading || now() - savedAt < SAVED_MS) return;
    if (!socket) listen();
    reading = true;
    savedAt = now();
    const zones = await Promise.resolve().then(() => deps.saved()).catch(() => null);
    reading = false;
    if (on && now() - heard >= LIVE_MS) { if (!zones) lit = -Infinity; show(zones); }
  }
  function enable(value) {
    if (value === on) return;
    on = value;
    if (on) {
      listen();
      timer = setInterval(tick, deps.tickMs || 1000);
      timer.unref();
      tick();
      return;
    }
    clearInterval(timer);
    if (socket) { const s = socket; socket = null; s.close(); }
    heard = lit = savedAt = accentAt = -Infinity;
    setRoom(null); setAccent(null);
  }
  return { enable, room: () => room, accent: () => accent, receive, tick, port: () => (socket ? socket.address().port : 0) };
}

module.exports = { createSignalColors, parsePacket, pickAccent, effectColors, parseSaved, savedZones, toHsl };
