'use strict';

// Draws the music light off the main thread: a fine line of light around each tile with
// a tight glow outside it. A few soft pools of light, one per part of the sound, drift
// behind that line, so what you see is light running along the edges. The outline is
// drawn once per layout; a frame is the pools, one stretch and one mask.

const FRAME_MS = 1000 / 20;
const BANDS = 24;
const field = new OffscreenCanvas(120, 30), light = field.getContext('2d');
const outline = new OffscreenCanvas(1, 1), line = outline.getContext('2d');
let tiles = [];
let canvas, ctx, source = null, raf = 0, last = 0, running = false, quietSince = 0;
const target = new Float32Array(BANDS);
// Each pool follows its own part of the sound: bass in the middle, treble at the ends.
const POOLS = [
  { x: 0.03, from: 16, to: 24, c: 2, pace: 0.21 },
  { x: 0.24, from: 6, to: 11, c: 1, pace: 0.16 },
  { x: 0.54, from: 0, to: 5, c: 0, pace: 0.12 },
  { x: 0.82, from: 9, to: 15, c: 1, pace: 0.18 },
  { x: 0.98, from: 4, to: 9, c: 2, pace: 0.14 },
].map((p, i) => ({ ...p, phase: i * 1.9, average: 0, glow: 0 }));
let colours = [[30, 215, 96], [30, 160, 215], [120, 215, 30]], goal = colours.map(c => c.slice());

function connect() {
  source = new EventSource('/audio/levels');
  source.onmessage = (e) => {
    for (let i = 0; i < BANDS; i++) target[i] = parseInt(e.data.substr(i * 2, 2), 16) / 255;
    wake();
  };
  source.onerror = () => {
    if (source && source.readyState === EventSource.CLOSED) { disconnect(); postMessage('unavailable'); }
  };
}
function disconnect() { if (source) { source.close(); source = null; } target.fill(0); }
function wake() { if (!raf && canvas) raf = requestAnimationFrame(frame); }

function frame(now) {
  raf = requestAnimationFrame(frame);
  if (now - last < FRAME_MS - 4) return;
  const k = Math.min(3, (now - last) / FRAME_MS || 1);
  last = now;
  let moving = 0;
  for (const p of POOLS) {
    let v = 0;
    for (let i = p.from; i < p.to; i++) v += target[i] / (p.to - p.from);
    p.average += (v - p.average) * 0.04 * k;
    // Mostly the beat (louder than a moment ago), with a little of the overall loudness.
    const want = Math.max(0, Math.min(1, v * 0.42 + (v - p.average) * 1.5));
    p.glow += (want - p.glow) * Math.min(1, (want > p.glow ? 0.42 : 0.10) * k);
    moving = Math.max(moving, p.glow);
  }
  for (let c = 0; c < 3; c++) for (let j = 0; j < 3; j++) colours[c][j] += (goal[c][j] - colours[c][j]) * 0.07 * k;
  // Silence: once everything has sunk, stop drawing until sound arrives again.
  if (moving < 0.012) { if (!quietSince) quietSince = now; } else quietSince = 0;
  draw(now / 1000);
  if (quietSince && now - quietSince > 800) {
    cancelAnimationFrame(raf); raf = 0; quietSince = 0;
    if (!running) ctx.clearRect(0, 0, canvas.width, canvas.height);
  }
}

// tiles: [x, y, width, height, radius] in screen pixels
function drawOutline() {
  if (!canvas) return;
  outline.width = canvas.width; outline.height = canvas.height;
  const box = ([x, y, w, h, r], grow) => { line.beginPath(); line.roundRect(x - grow, y - grow, w + grow * 2, h + grow * 2, r + grow); };
  line.strokeStyle = '#fff'; line.shadowColor = '#fff';
  for (const tile of tiles) {
    box(tile, 0.75);
    line.lineWidth = 3; line.globalAlpha = 0.75; line.shadowBlur = 16; line.stroke();
    line.lineWidth = 1.5; line.globalAlpha = 1; line.shadowBlur = 0; line.stroke();
  }
  // Nothing is ever drawn behind a tile's contents, however see-through the theme is.
  line.globalCompositeOperation = 'destination-out'; line.globalAlpha = 1; line.fillStyle = '#000';
  for (const tile of tiles) { box(tile, 0); line.fill(); }
  line.globalCompositeOperation = 'source-over';
}

function draw(t) {
  const W = field.width, H = field.height;
  light.globalCompositeOperation = 'source-over';
  light.clearRect(0, 0, W, H);
  light.globalCompositeOperation = 'lighter';
  for (const p of POOLS) {
    if (p.glow < 0.01) continue;
    const x = W * (p.x + 0.06 * Math.sin(t * p.pace + p.phase));
    const y = H * (0.5 + 0.5 * Math.sin(t * p.pace * 1.7 + p.phase * 2));
    const r = W * (0.10 + 0.11 * p.glow), g = light.createRadialGradient(x, y, 0, x, y, r);
    const a = Math.min(1, p.glow * 2.6);
    g.addColorStop(0, rgba(colours[p.c], a));
    g.addColorStop(0.4, rgba(colours[p.c], 0.62 * a));
    g.addColorStop(1, rgba(colours[p.c], 0));
    light.fillStyle = g; light.fillRect(x - r, 0, r * 2, H);
  }
  ctx.globalCompositeOperation = 'copy';
  ctx.drawImage(field, 0, 0, canvas.width, canvas.height);
  ctx.globalCompositeOperation = 'destination-in';
  ctx.drawImage(outline, 0, 0);
}
const rgba = (c, a) => 'rgba(' + (c[0] | 0) + ',' + (c[1] | 0) + ',' + (c[2] | 0) + ',' + a.toFixed(3) + ')';

// A thin line needs a strong colour: dark cover colours are lifted, all get a touch of white.
const bright = (c) => { const k = 235 / Math.max(60, ...c); return c.map(v => Math.min(255, v * Math.max(1, k)) * 0.82 + 46); };

onmessage = ({ data }) => {
  if (data.canvas) { canvas = data.canvas; ctx = canvas.getContext('2d'); }
  if (data.size) { canvas.width = data.size[0]; canvas.height = data.size[1]; }
  if (data.tiles) tiles = data.tiles;
  if (data.size || data.tiles) drawOutline();
  if (data.colours) goal = data.colours.map(bright);
  if ('run' in data && data.run !== running) {
    running = data.run;
    if (running) connect(); else disconnect();
    wake();
  }
};
