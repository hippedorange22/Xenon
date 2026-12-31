'use strict';

// Follows a stream of band levels in two ways. The swell is how loud each part of the
// sound is within its own recent range, rising fast and easing down. A hit is a sudden
// rise compared with how that part has been moving lately. Pure logic, no drawing, so it
// can be tested. Used by music-viz-worker.js.
(function (root) {
  const PARTS = [
    { from: 0, to: 5, fade: 210, gap: 150 },     // kick and bass
    { from: 5, to: 10, fade: 170, gap: 120 },    // chords and low voice
    { from: 10, to: 15, fade: 150, gap: 110 },   // voice and snare
    { from: 15, to: 20, fade: 120, gap: 90 },    // edge of the voice, cymbals
    { from: 20, to: 24, fade: 100, gap: 80 },    // hats and air
  ];

  function createBeat() {
    const parts = PARTS.map(p => ({ ...p, usual: 0.02, top: 0.08, hitAt: -1e9, hit: 0, floor: 1, ceil: 0, swell: 0 }));
    let prev = null, lastAt = 0;

    // levels: 24 numbers 0..1; now in ms. Returns, per part, whether a hit starts here.
    function push(levels, now) {
      const dt = prev ? Math.min(200, now - lastAt) : 0;
      const hits = parts.map(p => {
        let rise = 0, loud = 0;
        const n = p.to - p.from;
        for (let i = p.from; i < p.to; i++) {
          loud += levels[i] / n;
          // Quiet bands jitter a lot, so a rise counts by how loud it ends up.
          if (prev) rise += Math.max(0, levels[i] - prev[i]) * levels[i] / n;
        }
        // The recent range closes in slowly, so quiet and loud songs both use all of it.
        const slow = 1 - Math.exp(-dt / 6000);
        p.floor = Math.min(loud, p.floor + (loud - p.floor) * slow);
        p.ceil = Math.max(loud, p.ceil + (loud - p.ceil) * slow);
        const place = Math.max(0, (loud - p.floor) / Math.max(0.14, p.ceil - p.floor));
        const want = loud < 0.02 ? 0 : (0.2 + 0.8 * place) * Math.min(1, 0.35 + loud);
        p.swell += (want - p.swell) * (1 - Math.exp(-dt / (want > p.swell ? 45 : 240)));
        const over = rise - p.usual * 1.5;
        const strength = Math.min(1, over / Math.max(0.03, p.top - p.usual * 1.5));
        p.usual += (rise - p.usual) * (1 - Math.exp(-dt / 900));
        p.top = Math.max(rise, p.top * Math.exp(-dt / 5000));
        if (strength < 0.35 || now - p.hitAt < p.gap) return 0;
        p.hitAt = now;
        p.hit = 0.55 + 0.45 * strength;
        return p.hit;
      });
      prev = Float32Array.from(levels);
      lastAt = now;
      return hits;
    }

    // How strongly each part still glows from its last hit: full at once, then a fade.
    const pulse = (i, now) => parts[i].hit * Math.exp(-Math.max(0, now - parts[i].hitAt) / parts[i].fade);
    return { push, pulse, swell: (i) => parts[i].swell };
  }

  root.createBeat = createBeat;
  if (typeof module !== 'undefined' && module.exports) module.exports = { createBeat };
})(typeof self !== 'undefined' ? self : globalThis);
