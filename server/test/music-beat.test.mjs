import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { createBeat } = createRequire(import.meta.url)('../js/music-beat.js');

// Band levels every 20 ms: steady music with small jitter, plus a kick every `beat` ms.
function play(beat, { every, seconds = 12, kick = 0.3 }) {
  const hits = [];
  let r = 7;
  const jitter = () => (r = (r * 16807) % 2147483647) / 2147483647 * 0.05;
  for (let t = 0; t < seconds * 1000; t += 20) {
    const since = every ? t % every : 1e9;
    const l = Array.from({ length: 24 }, (_, i) => 0.5 + jitter() + (i < 5 ? kick * Math.exp(-since / 90) : 0));
    if (beat.push(l, t)[0]) hits.push(t);
  }
  return hits;
}

test('every kick is caught in the frame it lands, and nothing else', () => {
  const hits = play(createBeat(), { every: 500 }).filter(t => t >= 2000);
  assert.deepEqual(hits, Array.from({ length: 20 }, (_, i) => 2000 + i * 500));
});

test('quiet songs count too', () => {
  const hits = play(createBeat(), { every: 600, kick: 0.15 }).filter(t => t >= 3000);
  assert.ok(hits.length >= 14 && hits.every(t => t % 600 === 0), hits.join());
});

test('the glow is full at the hit and gone before the next one', () => {
  const b = createBeat();
  play(b, { every: 500, seconds: 4.02 });
  assert.ok(b.pulse(0, 4000) > 0.8);
  assert.ok(b.pulse(0, 4480) < 0.15);
});

test('silence keeps it dark', () => {
  const b = createBeat();
  for (let t = 0; t < 2000; t += 20) assert.deepEqual(b.push(new Array(24).fill(0), t), [0, 0, 0, 0, 0]);
  assert.equal(b.pulse(0, 2000), 0);
});

test('the swell rises with the music, eases down after it and goes dark in silence', () => {
  const b = createBeat();
  const at = (level, from, to) => { for (let t = from; t < to; t += 20) b.push(new Array(24).fill(level), t); return b.swell(0); };
  at(0.4, 0, 3000);
  const up = at(0.8, 3000, 3160);
  assert.ok(up > 0.75, 'up within 160 ms: ' + up);
  const easing = at(0.4, 3160, 3280);
  assert.ok(easing < up && easing > 0.35, 'still easing: ' + easing);
  assert.ok(at(0.4, 3280, 4400) < 0.3);
  assert.ok(at(0, 4400, 6000) < 0.01);
});
