'use strict';

// Draws the music background off the main thread, so the dashboard's own work and this
// never wait for each other. The canvas is a quarter of the screen each way; the
// browser stretches it, which also gives the soft look for free.

const FRAME_MS = 1000 / 30;
const BANDS = 24;
let canvas, ctx, source = null, raf = 0, last = 0, running = false, quietSince = 0;
const target = new Float32Array(BANDS), level = new Float32Array(BANDS);
// Three waves: a slow deep one, one in between and a quick bright one.
const WAVES = [
  { rise: 0.16, fall: 0.045, height: 0.92, base: 0.16, drift: 0.23, alpha: 0.55, shift: 0 },
  { rise: 0.30, fall: 0.085, height: 0.70, base: 0.11, drift: -0.31, alpha: 0.55, shift: 3 },
  { rise: 0.55, fall: 0.150, height: 0.48, base: 0.07, drift: 0.47, alpha: 0.60, shift: 6 },
].map(w => ({ ...w, v: new Float32Array(BANDS) }));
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
  for (let i = 0; i < BANDS; i++) {
    level[i] += (target[i] - level[i]) * Math.min(1, 0.5 * k);
    for (const w of WAVES) {
      const d = level[i] - w.v[i];
      w.v[i] += d * Math.min(1, (d > 0 ? w.rise : w.fall) * k);
      moving = Math.max(moving, w.v[i]);
    }
  }
  for (let c = 0; c < 3; c++) for (let j = 0; j < 3; j++) colours[c][j] += (goal[c][j] - colours[c][j]) * 0.05 * k;
  // Silence: once everything has sunk, stop drawing until sound arrives again.
  if (moving < 0.012) { if (!quietSince) quietSince = now; } else quietSince = 0;
  draw(now / 1000);
  if (quietSince && now - quietSince > 800) {
    cancelAnimationFrame(raf); raf = 0; quietSince = 0;
    if (!running) ctx.clearRect(0, 0, canvas.width, canvas.height);
  }
}

function draw(t) {
  const W = canvas.width, H = canvas.height;
  ctx.globalCompositeOperation = 'source-over';
  ctx.clearRect(0, 0, W, H);
  ctx.globalCompositeOperation = 'lighter';
  const bass = (WAVES[0].v[0] + WAVES[0].v[1] + WAVES[0].v[2] + WAVES[0].v[3]) / 4;

  // A glow that breathes with the bass.
  const cx = W * (0.5 + 0.22 * Math.sin(t * 0.13)), r = W * (0.28 + 0.16 * bass);
  const glow = ctx.createRadialGradient(cx, H, 0, cx, H, r);
  glow.addColorStop(0, rgba(colours[0], 0.10 + 0.34 * bass)); glow.addColorStop(1, rgba(colours[0], 0));
  ctx.fillStyle = glow; ctx.fillRect(0, 0, W, H);

  // Low notes in the middle, high notes at both edges.
  const n = BANDS * 2 - 1, step = W / (n - 1);
  WAVES.forEach((w, c) => {
    const y = (i) => {
      const band = Math.min(BANDS - 1, Math.abs(i - (BANDS - 1)));
      const b = Math.min(BANDS - 1, band + (band < BANDS - w.shift ? w.shift : 0));
      const v = (w.v[b] * 2 + w.v[Math.max(0, b - 1)] + w.v[Math.min(BANDS - 1, b + 1)]) / 4;
      const sway = Math.sin(i * 0.42 + t * w.drift * 4 + c * 2) * 0.5 + 0.5;
      return H - H * (w.base * sway * Math.min(1, v * 3 + 0.25) + Math.pow(v, 1.3) * w.height * (0.72 + 0.28 * sway));
    };
    let px = 0, py = y(0);
    ctx.beginPath(); ctx.moveTo(0, py);
    for (let i = 1; i < n; i++) {
      const x = i * step, ny = y(i);
      ctx.quadraticCurveTo(px, py, (px + x) / 2, (py + ny) / 2);
      px = x; py = ny;
    }
    ctx.lineTo(W, py);
    ctx.lineWidth = 1.4; ctx.strokeStyle = rgba(lighter(colours[c]), 0.85); ctx.stroke();
    ctx.lineTo(W, H); ctx.lineTo(0, H); ctx.closePath();
    const fill = ctx.createLinearGradient(0, H * (1 - w.height), 0, H);
    fill.addColorStop(0, rgba(colours[c], w.alpha)); fill.addColorStop(1, rgba(colours[c], w.alpha * 0.22));
    ctx.fillStyle = fill; ctx.fill();
  });
}
const rgba = (c, a) => 'rgba(' + (c[0] | 0) + ',' + (c[1] | 0) + ',' + (c[2] | 0) + ',' + a.toFixed(3) + ')';
const lighter = (c) => c.map(v => v + (255 - v) * 0.45);

onmessage = ({ data }) => {
  if (data.canvas) { canvas = data.canvas; ctx = canvas.getContext('2d'); }
  if (data.size) { canvas.width = data.size[0]; canvas.height = data.size[1]; }
  if (data.colours) goal = data.colours;
  if ('run' in data && data.run !== running) {
    running = data.run;
    if (running) connect(); else disconnect();
    wake();
  }
};
