'use strict';

// Draws the music light off the main thread. Every tile is a meter bent around its own
// edge: the light starts in the middle of one side and climbs both ways around the tile,
// as far as its part of the song is loud. Neighbours start from opposite sides. The
// biggest tile follows the bass, the smallest the treble. The numbers come from
// music-beat.js and show on the very next screen frame.

importScripts('music-beat.js');

const BANDS = 24, MIN_FRAME_MS = 15;
const levels = new Float32Array(BANDS);
const beat = createBeat();
// The glow is drawn at a quarter of the size and stretched, which blurs it for free.
const SOFT = 4, glow = new OffscreenCanvas(1, 1), faint = glow.getContext('2d');
const GLOW = [[22, 0.10], [9, 0.20]];         // [line width, strength]
const TIP_PX = 110, TIP_STEPS = 9;            // the light thins out over its last stretch
let tiles = [], canvas, ctx, source = null, raf = 0, last = 0, running = false, darkSince = 0;
let colours = [[30, 215, 96], [30, 160, 215], [120, 215, 30]], goal = colours.map(c => c.slice());

function connect() {
  source = new EventSource('/audio/levels');
  source.onmessage = (e) => {
    for (let i = 0; i < BANDS; i++) levels[i] = parseInt(e.data.substr(i * 2, 2), 16) / 255;
    beat.push(levels, performance.now());
    wake();
  };
  source.onerror = () => {
    if (source && source.readyState === EventSource.CLOSED) { disconnect(); postMessage('unavailable'); }
  };
}
function disconnect() {
  if (source) { source.close(); source = null; }
  beat.push(levels.fill(0), performance.now());
}
function wake() { if (!raf && canvas) raf = requestAnimationFrame(frame); }

// One screen frame per new reading. After the sound stops it runs on until dark.
function frame() {
  raf = 0;
  const now = performance.now(), dt = Math.min(100, now - last);
  if (dt < MIN_FRAME_MS) return wake();
  last = now;
  for (let c = 0; c < 3; c++) for (let j = 0; j < 3; j++) colours[c][j] += (goal[c][j] - colours[c][j]) * Math.min(1, dt / 500);
  const lit = draw(now);
  darkSince = lit > 0.01 ? 0 : darkSince || now;
  if (!darkSince) wakeLater();
}
let later = 0;
function wakeLater() { clearTimeout(later); later = setTimeout(wake, 60); }

// tiles: [x, y, width, height, radius] in screen pixels. Turned into one path per tile
// with two branches, both starting in the middle of the tile's own side.
let meters = [], insides = null;
function layMeters() {
  const order = tiles.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const bySize = tiles.slice().sort((a, b) => b[2] * b[3] - a[2] * a[3]);
  insides = new Path2D();
  meters = order.map((tile, i) => {
    const [x, y, w, h, r] = tile, g = 0.75, path = new Path2D();
    insides.roundRect(x, y, w, h, r);
    const L = x - g, R = x + w + g, T = y - g, B = y + h + g, q = Math.min(r + g, w / 2, h / 2), mid = (T + B) / 2;
    const [near, far] = i % 2 ? [R, L] : [L, R];
    for (const end of [T, B]) {
      path.moveTo(near, mid);
      path.arcTo(near, end, (near + far) / 2, end, q);
      path.arcTo(far, end, far, mid, q);
      path.lineTo(far, mid);
    }
    return { path, near, far, length: (R - L) + (B - T) - 4 * q + Math.PI * q, part: Math.min(4, bySize.indexOf(tile)), c: i % 3 };
  });
}

function draw(now) {
  const W = canvas.width, H = canvas.height, gw = Math.ceil(W / SOFT), gh = Math.ceil(H / SOFT);
  if (glow.width !== gw || glow.height !== gh) { glow.width = gw; glow.height = gh; }
  faint.setTransform(1, 0, 0, 1, 0, 0);
  faint.clearRect(0, 0, gw, gh);
  faint.setTransform(1 / SOFT, 0, 0, 1 / SOFT, 0, 0);
  ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1;
  ctx.clearRect(0, 0, W, H);
  ctx.globalCompositeOperation = faint.globalCompositeOperation = 'lighter';
  let lit = 0;
  for (const m of meters) {
    const swell = beat.swell(m.part);
    lit = Math.max(lit, swell);
    if (swell < 0.015) continue;
    const reach = m.length * Math.min(0.97, Math.pow(swell, 1.6) + 0.04 * beat.pulse(m.part, now));
    const shade = ctx.createLinearGradient(m.near, 0, m.far, 0);
    shade.addColorStop(0, rgba(colours[m.c], 1));
    shade.addColorStop(1, rgba(colours[(m.c + 1) % 3], 1));
    ctx.strokeStyle = faint.strokeStyle = shade;
    const strength = 0.5 + 0.5 * swell, tip = Math.min(TIP_PX, reach * 0.6);
    const stroke = (on, width, alpha, steps) => {
      on.lineWidth = width; on.globalAlpha = alpha * strength / steps;
      for (let i = 0; i < steps; i++) {
        on.setLineDash([Math.max(0.1, reach - tip * i / (steps - 1)), m.length * 2]);
        on.stroke(m.path);
      }
    };
    for (const [width, alpha] of GLOW) stroke(faint, width, alpha * 2, TIP_STEPS);
    stroke(ctx, 1.75, 1, TIP_STEPS);
  }
  ctx.globalAlpha = 1;
  ctx.drawImage(glow, 0, 0, gw * SOFT, gh * SOFT);
  // Nothing is ever drawn behind a tile's contents, however see-through the theme is.
  if (insides) { ctx.globalCompositeOperation = 'destination-out'; ctx.fillStyle = '#000'; ctx.fill(insides); }
  return lit;
}
const rgba = (c, a) => 'rgba(' + (c[0] | 0) + ',' + (c[1] | 0) + ',' + (c[2] | 0) + ',' + a.toFixed(3) + ')';

// A thin line needs a strong colour: dark cover colours are lifted, all get a touch of white.
const bright = (c) => { const k = 235 / Math.max(60, ...c); return c.map(v => Math.min(255, v * Math.max(1, k)) * 0.82 + 46); };

onmessage = ({ data }) => {
  if (data.canvas) { canvas = data.canvas; ctx = canvas.getContext('2d'); }
  if (data.size) { canvas.width = data.size[0]; canvas.height = data.size[1]; }
  if (data.tiles) { tiles = data.tiles; layMeters(); wake(); }
  if (data.colours) goal = data.colours.map(bright);
  if ('run' in data && data.run !== running) {
    running = data.run;
    if (running) connect(); else disconnect();
    wake();
  }
};
