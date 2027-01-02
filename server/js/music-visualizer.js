'use strict';

// "Music Background Visualizer" (Settings → Background): a fine line of light in
// the cover's colours around the tiles while music plays, never behind their contents. This file only decides when it runs; the drawing
// is in music-viz-worker.js and the levels come from /audio/levels. While it is off or
// nothing plays, there is no worker activity, no stream and no listening.
window.MusicVisualizer = (() => {
  const MEASURE_MS = 1000;     // how soon the light follows a changed layout
  const RETRY_MS = 60000;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let worker = null, on = false, failedAt = -Infinity, thumb = null, colourKey = '';

  function wanted() {
    const c = document.body.classList;
    return typeof hubSettings === 'object' && hubSettings.musicVisualizer === true
      && !!mediaData && mediaData.active === true && mediaData.playbackStatus === 'Playing'
      && !document.hidden && !reduced.matches && !c.contains('perf-mode') && !c.contains('game-mode')
      && performance.now() - failedAt > RETRY_MS;
  }

  const size = () => [innerWidth, innerHeight];

  // Where the visible tiles are. Told to the worker only when something moved.
  let tilesKey = '', measureTimer = 0, moveTimer = 0;
  function measure() {
    const tiles = [];
    for (const item of document.querySelectorAll('.pager-page .grid-stack-item-content')) {
      const box = item.getBoundingClientRect();
      if (box.width < 2 || box.right < 1 || box.left > innerWidth - 1) continue;
      const panel = item.querySelector('.panel, .deck-device') || item;
      const radius = parseFloat(getComputedStyle(item.querySelector('.deck-device') || panel).borderTopLeftRadius) || 0;
      tiles.push([box.left, box.top, box.width, box.height, radius].map(n => Math.round(n * 2) / 2));
    }
    const key = tiles.join('|');
    if (key === tilesKey) return;
    tilesKey = key;
    worker.postMessage({ tiles });
  }
  // While pages slide the outline would stay behind, so it steps aside until they rest.
  document.addEventListener('scroll', (e) => {
    if (!on || !e.target.querySelector || !e.target.querySelector('.pager-page')) return;
    document.body.classList.add('viz-moving');
    clearTimeout(moveTimer);
    moveTimer = setTimeout(() => { measure(); document.body.classList.remove('viz-moving'); }, 180);
  }, { capture: true, passive: true });

  function start() {
    if (worker) return true;
    const canvas = document.getElementById('music-viz');
    if (!canvas || !canvas.transferControlToOffscreen || typeof Worker === 'undefined') return false;
    worker = new Worker('js/music-viz-worker.js');
    worker.onmessage = () => { failedAt = performance.now(); sync(); };   // no levels to be had
    worker.onerror = () => { failedAt = Infinity; sync(); };
    const off = canvas.transferControlToOffscreen();
    worker.postMessage({ canvas: off, size: size() }, [off]);
    let timer = 0;
    addEventListener('resize', () => { clearTimeout(timer); timer = setTimeout(() => { worker.postMessage({ size: size() }); measure(); }, 200); });
    return true;
  }

  // Three colours for the light: the cover's own, filled up with neighbours of the first.
  function wavePalette(hexes) {
    const rgb = hexes.map(h => [1, 3, 5].map(i => parseInt(h.substr(i, 2), 16)));
    const turn = ([r, g, b], deg) => {       // hue rotation at constant brightness
      const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a), k = (1 - c) / 3, q = s / Math.sqrt(3);
      const mix = (x, y, z) => Math.max(0, Math.min(255, x * (c + k) + y * (k - q) + z * (k + q)));
      return [mix(r, g, b), mix(g, b, r), mix(b, r, g)];
    };
    if (rgb.length < 2) rgb.push(turn(rgb[0], 32));
    if (rgb.length < 3) rgb.push(turn(rgb[0], -38));
    return rgb.slice(0, 3);
  }

  function paintColours() {
    const src = mediaData.thumbnail || '';
    if (src === thumb) return;
    thumb = src;
    const send = (pair) => {
      if (src !== thumb) return;
      const accent = document.documentElement.style.getPropertyValue('--accent').trim();   // computed, it is an rgb()
      const hexes = pair ? (pair.ledPalette && pair.ledPalette.length ? pair.ledPalette : [pair.led]) : [/^#[0-9a-f]{6}$/i.test(accent) ? accent : '#1ed760'];
      const key = hexes.join();
      if (key === colourKey) return;
      colourKey = key;
      worker.postMessage({ colours: wavePalette(hexes) });
    };
    if (typeof extractAlbumAccent === 'function' && src) extractAlbumAccent(src).then(send); else send(null);
  }

  function sync() {
    let want = wanted();
    if (want && !start()) want = false;
    if (want) paintColours();
    if (want === on) return;
    on = want;
    clearInterval(measureTimer);
    if (on) { measure(); measureTimer = setInterval(measure, MEASURE_MS); }
    if (worker) worker.postMessage({ run: on });
    document.body.classList.toggle('viz-on', on);
  }

  document.addEventListener('visibilitychange', sync);
  reduced.addEventListener('change', sync);
  // Game and performance mode are body classes.
  new MutationObserver(() => { if (on !== wanted()) sync(); }).observe(document.body, { attributes: true, attributeFilter: ['class'] });

  return { sync, wavePalette };
})();
