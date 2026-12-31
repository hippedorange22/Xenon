'use strict';

// Draws the music light off the main thread: a fine line of light around each tile with
// a glow outside it. The light rises and falls with the song: bass lifts every edge
// together, voices and treble their own stretches, and a hit adds a small accent. The
// numbers come from music-beat.js and show on the very next screen frame. The outlines are drawn once per layout.

importScripts('music-beat.js');

const BANDS = 24, MIN_FRAME_MS = 15;
const field = new OffscreenCanvas(120, 30), light = field.getContext('2d');
const fine = new OffscreenCanvas(1, 1), wide = new OffscreenCanvas(1, 1);
const levels = new Float32Array(BANDS);
const beat = createBeat();
// Stretches of light: which part of the sound (0 bass, 1 middle, 2 treble) and colour.
const POOLS = [
  { x: 0.03, part: 2, c: 2 }, { x: 0.24, part: 1, c: 1 }, { x: 0.54, part: 0, c: 0 },
  { x: 0.80, part: 1, c: 1 }, { x: 0.98, part: 2, c: 2 },
].map((p, i) => ({ ...p, phase: i * 1.9 }));
let tiles = [], canvas, ctx, source = null, raf = 0, last = 0, travel = 0, running = false, darkSince = 0;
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
  const lit = draw(now, dt);
  darkSince = lit > 0.01 ? 0 : darkSince || now;
  if (!darkSince) wakeLater();
}
let later = 0;
function wakeLater() { clearTimeout(later); later = setTimeout(wake, 60); }

// tiles: [x, y, width, height, radius] in screen pixels
function drawOutlines() {
  if (!canvas) return;
  for (const [target, glow, width] of [[fine, 16, 3], [wide, 30, 6]]) {
    target.width = canvas.width; target.height = canvas.height;
    const line = target.getContext('2d');
    const box = ([x, y, w, h, r], grow) => { line.beginPath(); line.roundRect(x - grow, y - grow, w + grow * 2, h + grow * 2, r + grow); };
    line.strokeStyle = line.shadowColor = '#fff';
    for (const tile of tiles) {
      box(tile, 0.75);
      line.lineWidth = width; line.globalAlpha = 0.85; line.shadowBlur = glow; line.stroke();
      line.lineWidth = 1.5; line.globalAlpha = 1; line.shadowBlur = 0; line.stroke();
    }
    // Nothing is ever drawn behind a tile's contents, however see-through the theme is.
    line.globalCompositeOperation = 'destination-out'; line.fillStyle = '#000';
    for (const tile of tiles) { box(tile, 0); line.fill(); }
  }
}

function draw(now, dt) {
  const W = field.width, H = field.height;
  const bass = beat.swell(0);
  // Light moves along the edges while the song is up and almost rests when it is down.
  travel += dt / 1000 * (0.1 + 0.6 * bass);
  light.globalCompositeOperation = 'source-over';
  light.clearRect(0, 0, W, H);
  light.globalCompositeOperation = 'lighter';
  const wash = Math.min(1, 0.85 * Math.pow(bass, 1.4) + 0.12 * beat.pulse(0, now));
  light.fillStyle = rgba(colours[0], wash); light.fillRect(0, 0, W, H);
  let lit = wash;
  for (const p of POOLS) {
    const swell = beat.swell(p.part), a = Math.min(1, 1.1 * Math.pow(swell, 1.4) + 0.15 * beat.pulse(p.part, now));
    lit = Math.max(lit, a);
    if (a < 0.01) continue;
    const x = W * (p.x + 0.07 * Math.sin(travel * 0.6 + p.phase));
    const y = H * (0.5 + 0.5 * Math.sin(travel + p.phase * 2));
    const r = W * (0.13 + 0.08 * swell), g = light.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, rgba(colours[p.c], a));
    g.addColorStop(0.45, rgba(colours[p.c], 0.6 * a));
    g.addColorStop(1, rgba(colours[p.c], 0));
    light.fillStyle = g; light.fillRect(x - r, 0, r * 2, H);
  }
  ctx.globalCompositeOperation = 'copy';
  ctx.drawImage(fine, 0, 0);
  ctx.globalCompositeOperation = 'source-over';
  if (bass > 0.02) { ctx.globalAlpha = Math.min(1, 1.1 * Math.pow(bass, 1.4)); ctx.drawImage(wide, 0, 0); ctx.globalAlpha = 1; }
  ctx.globalCompositeOperation = 'source-in';
  ctx.drawImage(field, 0, 0, canvas.width, canvas.height);
  return lit;
}
const rgba = (c, a) => 'rgba(' + (c[0] | 0) + ',' + (c[1] | 0) + ',' + (c[2] | 0) + ',' + a.toFixed(3) + ')';

// A thin line needs a strong colour: dark cover colours are lifted, all get a touch of white.
const bright = (c) => { const k = 235 / Math.max(60, ...c); return c.map(v => Math.min(255, v * Math.max(1, k)) * 0.82 + 46); };

onmessage = ({ data }) => {
  if (data.canvas) { canvas = data.canvas; ctx = canvas.getContext('2d'); }
  if (data.size) { canvas.width = data.size[0]; canvas.height = data.size[1]; }
  if (data.tiles) tiles = data.tiles;
  if (data.size || data.tiles) drawOutlines();
  if (data.colours) goal = data.colours.map(bright);
  if ('run' in data && data.run !== running) {
    running = data.run;
    if (running) connect(); else disconnect();
    wake();
  }
};
