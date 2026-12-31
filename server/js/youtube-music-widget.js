'use strict';
// YouTube Music view of the media tile: the playing song with its lyrics, up next
// and related music. It takes the tile over while YouTube Music is what is playing
// (isYouTubeMusic) and hands it back to the regular player for anything else.
//
// Playback is whatever Windows reports (media.js owns that state and the transport);
// this view adds what Windows cannot give, from /ytmusic/*. How much is shown at
// once follows the tile's own size, see ytmLayoutFor(). Lookups run only while a
// tile is on screen, and only for songs known to come from YouTube Music.

// Pure: which arrangement fits a tile of w x h pixels.
//   mini   player only
//   tabs   one view at a time, the player being one of the tabs
//   stack  player on top, tabs below        (tall)
//   split  player left, tabs right          (wide); on the Player tab, the player
//          has the whole tile and the rest is hidden (drawn as "full")
//   triple player, lyrics, and tabs for the rest   (very wide)
function ytmLayoutFor(w, h) {
  if (w < 250 || h < 230) return 'mini';
  if (w >= 1040 && h >= 240) return 'triple';
  if (w >= 500 && w / h >= 1.15) return 'split';
  if (h >= 420) return 'stack';
  return 'tabs';
}

// Pure: index of the lyric line being sung at `pos` seconds, -1 before the first.
function ytmLineAt(lines, pos) {
  let lo = 0, hi = lines.length - 1, at = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].t <= pos) { at = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return at;
}

if (typeof module !== 'undefined') module.exports = { ytmLayoutFor, ytmLineAt };

if (typeof window !== 'undefined') (function () {
  const el = makeEl, api = apiJson;
  const ICONS = {
    play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>',
    pause: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>',
    next: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 5l9 7-9 7zM16 5h2.4v14H16z"/></svg>',
    prev: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M18 5l-9 7 9 7zM5.6 5H8v14H5.6z"/></svg>',
    volume: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 9v6h4l5 5V4L7 9H3Zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02ZM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77Z"/></svg>',
    expand: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5v14M20 12H9M15 7l5 5-5 5"/></svg>',
    note: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>',
  };
  const TABS = ['player', 'lyrics', 'queue', 'related'];
  const TAB_KEY = 'xeneonedge.ytmTab.v1';
  const SCROLL_HOLD_MS = 5000;

  let on = false;        // YouTube Music is what is playing
  let volume = null;     // the audio session behind it, when Windows has one
  let volumeTouch = 0;
  let song = null;       // { key, title, artist, duration } being shown, null when idle
  let info = null;       // /ytmusic/track answer for it: null while loading
  let lyrics;            // undefined = not asked, null = loading, else { lines, synced } or { none|failed }
  let related;           // same three states, a list of sections when loaded
  let line = -1;
  let ticker = null;
  let tab = TABS.includes(localStorage.getItem(TAB_KEY)) ? localStorage.getItem(TAB_KEY) : 'player';

  const tiles = () => Array.from(document.querySelectorAll('[data-dashboard-widget="media"]')).filter(x => x.closest('.pager-page'));
  const isShown = (x) => !document.hidden && onVisiblePage(x) && x.getClientRects().length > 0;
  const mounts = () => tiles().map(x => x.querySelector('.ytm-mount')).filter(m => m && m._ui);
  const each = (fn) => mounts().forEach(m => fn(m._ui, m));

  // ── Clock ───────────────────────────────────────────────────────────────
  // Windows reports whole seconds, rounded down, every 2 s. Following that directly
  // makes the lyrics flip back and forth, so small differences only move us forward.
  const clock = { base: 0, at: 0, playing: false };
  const position = () => clock.base + (clock.playing ? (Date.now() - clock.at) / 1000 : 0);
  function syncClock(reset) {
    const heard = seekPosition(), mine = position();
    clock.base = reset || !_seek.playing || Math.abs(heard - mine) > 1.5 ? heard : Math.max(heard, mine);
    clock.at = Date.now();
    clock.playing = _seek.playing;
  }

  // ── Building ────────────────────────────────────────────────────────────
  function iconBtn(cls, icon, labelKey, onTap) {
    const b = el('button', cls); b.type = 'button';
    b.innerHTML = icon;   // static, trusted SVG
    b.title = t(labelKey); b.setAttribute('aria-label', t(labelKey));
    b.addEventListener('click', onTap);
    return b;
  }

  function build(mount) {
    const ui = { mode: '' };
    ui.bg = el('div', 'ytm-bg');

    const player = el('div', 'ytm-player');
    ui.art = el('div', 'ytm-art'); ui.art.innerHTML = ICONS.note;   // static, trusted SVG
    const text = el('div', 'ytm-text');
    ui.title = el('div', 'ytm-title'); ui.artist = el('div', 'ytm-artist');
    text.append(ui.title, ui.artist);
    const seek = el('div', 'ytm-seek');
    ui.range = el('input', 'ytm-range'); ui.range.type = 'range'; ui.range.min = '0'; ui.range.step = '1';
    ui.range.setAttribute('aria-label', t('ytm_seek'));
    ui.cur = el('span', 'ytm-time', '0:00'); ui.tot = el('span', 'ytm-time', '0:00');
    seek.append(ui.range, ui.cur, ui.tot);
    ui.range.addEventListener('input', () => { ui.dragging = true; paintRange(ui, Number(ui.range.value)); });
    ui.range.addEventListener('change', () => { ui.dragging = false; seekTo(Number(ui.range.value)); });
    // Shares the scrubber's place, behind the speaker button.
    const vol = el('label', 'ytm-volume');
    vol.innerHTML = ICONS.volume;   // static, trusted SVG
    ui.vol = el('input', 'ytm-range'); ui.vol.type = 'range'; ui.vol.min = '0'; ui.vol.max = '100';
    ui.vol.setAttribute('aria-label', t('media_app_volume'));
    ui.vol.addEventListener('input', () => {
      volumeTouch = Date.now();
      setMediaAppVolume(Number(ui.vol.value));
      ui.vol.style.setProperty('--fill', ui.vol.value + '%');
    });
    vol.appendChild(ui.vol);
    ui.other = el('button', 'ytm-other'); ui.other.type = 'button'; ui.other.hidden = true;
    ui.other.addEventListener('click', () => { const s = otherMediaSources()[0]; if (s) setPreferredMediaSource(s.source); });
    text.appendChild(ui.other);
    const controls = el('div', 'ytm-controls');
    ui.volBtn = iconBtn('ytm-btn ytm-btn-vol', ICONS.volume, 'media_app_volume', () => {
      ui.volBtn.classList.toggle('is-active', ui.wrap.classList.toggle('vol-open'));
    });
    ui.play = iconBtn('ytm-btn ytm-btn-play', ICONS.play, 'tip_play', () => mediaAction('playpause'));
    controls.append(
      iconBtn('ytm-btn ytm-btn-prev', ICONS.prev, 'tip_prev', () => mediaAction('previous')),
      ui.play,
      iconBtn('ytm-btn', ICONS.next, 'tip_next', () => mediaAction('next')),
      ui.volBtn);
    player.append(ui.art, text, seek, vol, controls);

    const side = el('div', 'ytm-side');
    const tabs = el('div', 'ytm-tabs'); tabs.setAttribute('role', 'tablist');
    ui.tabs = {}; ui.views = { player };
    TABS.forEach(id => {
      const b = el('button', 'ytm-tab'); b.type = 'button'; b.setAttribute('role', 'tab');
      if (id === 'player') b.innerHTML = ICONS.expand;   // static SVG, shown where the label has no room
      b.appendChild(el('span', '', t('ytm_tab_' + id)));
      b.setAttribute('aria-label', t('ytm_tab_' + id));
      b.addEventListener('click', () => selectTab(id));
      ui.tabs[id] = b; tabs.appendChild(b);
      if (id === 'player') return;
      const v = el('div', 'ytm-view ytm-view-' + id); v.setAttribute('role', 'tabpanel');
      ui.views[id] = v; side.appendChild(v);
    });
    side.appendChild(tabs);
    // A finger on the lyrics wins over the automatic scrolling for a moment.
    const hold = () => { ui.scrollHold = Date.now() + SCROLL_HOLD_MS; };
    ['pointerdown', 'wheel', 'touchmove'].forEach(ev => ui.views.lyrics.addEventListener(ev, hold, { passive: true }));

    const wrap = el('div', 'ytm-wrap');
    wrap.append(ui.bg, player, side);
    mount.replaceChildren(wrap);
    ui.wrap = wrap;
    mount._ui = ui;
    // Fires once on observe, which sets the first layout.
    new ResizeObserver(() => {
      const mode = ytmLayoutFor(mount.clientWidth, mount.clientHeight);
      if (!mount.clientWidth || mode === ui.mode) return;
      ui.mode = mode;
      showViews(ui); load();
      scrollToLine(ui, true);
    }).observe(mount);
  }

  // The tab a given tile really shows: some layouts already have the chosen one on
  // screen elsewhere, so they fall through to the next useful one.
  function tabIn(mode) {
    if (mode === 'triple') return tab === 'related' ? 'related' : 'queue';
    if (mode === 'stack') return tab === 'player' ? 'lyrics' : tab;
    return mode === 'mini' ? 'player' : tab;
  }
  function visibleViews(mode) {
    const list = [tabIn(mode)];
    if (mode !== 'tabs' && mode !== 'mini') list.push('player');
    if (mode === 'triple') list.push('lyrics');
    return list;
  }
  function showViews(ui) {
    if (!ui.mode) return;
    const active = tabIn(ui.mode), shown = visibleViews(ui.mode);
    TABS.forEach(id => {
      ui.views[id].hidden = !shown.includes(id);
      ui.tabs[id].classList.toggle('is-active', id === active);
      ui.tabs[id].setAttribute('aria-selected', String(id === active));
    });
    ui.wrap.dataset.mode = ui.mode === 'split' && active === 'player' ? 'full' : ui.mode;
  }
  function selectTab(id) {
    tab = id; localStorage.setItem(TAB_KEY, id);
    each(showViews); load();
    each(ui => scrollToLine(ui, true));
  }

  // ── Painting ────────────────────────────────────────────────────────────
  const setText = (node, v) => { if (node.textContent !== v) node.textContent = v; };

  function paintRange(ui, pos) {
    const dur = _seek.duration;
    ui.range.style.setProperty('--fill', (dur > 0 ? (pos / dur) * 100 : 0) + '%');
    setText(ui.cur, formatTrackTime(pos)); setText(ui.tot, formatTrackTime(dur));
  }
  function paintSeekBar(ui) {
    if (ui.dragging) return;
    const pos = Math.min(position(), _seek.duration || 0);
    ui.range.max = String(_seek.duration || 1);
    ui.range.value = String(Math.floor(pos));
    ui.range.disabled = !_seek.canSeek;
    paintRange(ui, pos);
  }

  function paintPlayer(ui) {
    setText(ui.title, song ? song.title : '');
    setText(ui.artist, song ? song.artist : '');
    // Another player sounding at the same time: one tap away.
    const other = on ? otherMediaSources()[0] : null;
    ui.other.hidden = !other;
    if (other) setText(ui.other, '⇄ ' + (localizeAppName(refineBrowserApp(other, false)) || other.source));
    const art = song ? ((mediaData && mediaData.thumbnail) || (info && info.art) || '') : '';
    if (ui.artSrc !== art) {
      ui.artSrc = art;
      ui.art.style.backgroundImage = ui.bg.style.backgroundImage = cssUrl(art);
      ui.art.classList.toggle('has-image', !!art);
    }
    const playing = !!song && _seek.playing;
    if (ui.playing !== playing) { ui.playing = playing; ui.play.innerHTML = playing ? ICONS.pause : ICONS.play; }   // static SVG
    paintSeekBar(ui);
    paintVolume(ui);
  }
  function paintVolume(ui) {
    ui.volBtn.hidden = !volume;
    if (!volume) { ui.wrap.classList.remove('vol-open'); ui.volBtn.classList.remove('is-active'); return; }
    if (Date.now() - volumeTouch < 1500) return;   // being dragged
    ui.vol.value = String(volume.volume);
    ui.vol.style.setProperty('--fill', volume.volume + '%');
  }

  function message(view, key, retry) {
    const box = el('div', 'ytm-msg', t(key));
    if (retry) {
      const b = el('button', 'ytm-retry', t('ytm_retry')); b.type = 'button';
      b.addEventListener('click', retry);
      box.appendChild(b);
    }
    view.replaceChildren(box);
  }
  // What every view says before it has something of its own to show.
  function notReady(view) {
    if (!song || !info) message(view, 'ytm_loading');
    else if (info.ok === false) message(view, 'ytm_failed', () => { info = null; paintViews(); load(); });
    else return false;
    return true;
  }

  function paintLyrics(ui) {
    const view = ui.views.lyrics;
    ui.lines = null;
    if (notReady(view)) return;
    if (!info.found) { message(view, 'ytm_no_match'); return; }
    if (lyrics && lyrics.failed) { message(view, 'ytm_failed', () => { lyrics = undefined; paintViews(); load(); }); return; }
    if (!info.hasLyrics || (lyrics && lyrics.none)) { message(view, 'ytm_no_lyrics'); return; }
    if (!lyrics) { message(view, 'ytm_loading'); return; }
    const frag = document.createDocumentFragment();
    ui.lines = lyrics.lines.map(l => {
      const row = el(lyrics.synced ? 'button' : 'div', 'ytm-line', l.text || '♪');
      if (lyrics.synced) { row.type = 'button'; row.addEventListener('click', () => { ui.scrollHold = 0; seekTo(l.t); }); }
      frag.appendChild(row);
      return row;
    });
    if (lyrics.source) frag.appendChild(el('div', 'ytm-source', lyrics.source));
    view.replaceChildren(frag);
    view.scrollTop = 0;
    view.classList.toggle('is-synced', !!lyrics.synced);
    if (lyrics.synced) { markLine(ui, -1, line); scrollToLine(ui, true); }
  }

  function markLine(ui, from, to) {
    if (!ui.lines) return;
    if (ui.lines[from]) ui.lines[from].classList.remove('is-now');
    if (ui.lines[to]) ui.lines[to].classList.add('is-now');
    scrollToLine(ui);
  }
  // Moves the list itself; scrollIntoView would also drag the dashboard page along.
  function scrollToLine(ui, jump) {
    const row = ui.lines && lyrics && lyrics.synced && ui.lines[Math.max(0, line)];
    const view = ui.views.lyrics;
    if (!row || view.hidden || !view.clientHeight || Date.now() < (ui.scrollHold || 0)) return;
    const top = Math.max(0, row.offsetTop - view.clientHeight * 0.38 + row.offsetHeight / 2);
    // Glide from line to line, but go straight to a place further off.
    const far = Math.abs(top - view.scrollTop) > view.clientHeight;
    view.scrollTo({ top, behavior: jump || far ? 'auto' : 'smooth' });
  }

  function songRow(item, onTap) {
    const row = el('button', 'ytm-row'); row.type = 'button';
    const art = el('span', 'ytm-row-art' + (item.round ? ' is-round' : ''));
    if (item.art) art.style.backgroundImage = cssUrl(item.art);
    const text = el('span', 'ytm-row-text');
    text.append(el('span', 'ytm-row-title', item.title), el('span', 'ytm-row-sub', item.sub || item.artist || ''));
    row.append(art, text);
    if (item.duration) row.appendChild(el('span', 'ytm-row-time', formatTrackTime(item.duration)));
    row.addEventListener('click', () => onTap(row));
    return row;
  }

  function paintQueue(ui) {
    const view = ui.views.queue;
    if (notReady(view)) return;
    if (!info.found && !info.queue.length) { message(view, 'ytm_no_match'); return; }
    const frag = document.createDocumentFragment();
    if (info.queueSource === 'mix') {
      // Not the browser's own queue: say so, and offer the script that provides it.
      const note = el('div', 'ytm-note');
      note.appendChild(el('span', '', t('ytm_mix_note')));
      if (!info.companion) {
        const b = el('button', 'ytm-link', t('ytm_mix_setup')); b.type = 'button';
        b.addEventListener('click', openCompanionSetup);
        note.appendChild(b);
      }
      frag.appendChild(note);
    }
    info.queue.forEach(q => frag.appendChild(songRow(q, (row) => play(row, q))));
    if (!info.queue.length) frag.appendChild(el('div', 'ytm-msg', t('ytm_queue_end')));
    view.replaceChildren(frag);
    view.scrollTop = 0;
  }

  function paintRelated(ui) {
    const view = ui.views.related;
    if (notReady(view)) return;
    if (!info.found) { message(view, 'ytm_no_match'); return; }
    if (related && related.failed) { message(view, 'ytm_failed', () => { related = undefined; paintViews(); load(); }); return; }
    if (!info.hasRelated || (related && !related.length)) { message(view, 'ytm_no_related'); return; }
    if (!related) { message(view, 'ytm_loading'); return; }
    const frag = document.createDocumentFragment();
    related.forEach(s => {
      frag.appendChild(el('div', 'ytm-section', s.title));
      const strip = el('div', 'ytm-cards');
      s.items.forEach(it => { const c = songRow(it, (row) => play(row, it)); c.classList.add('ytm-card'); strip.appendChild(c); });
      frag.appendChild(strip);
    });
    view.replaceChildren(frag);
    view.scrollTop = 0;
  }

  function paintViews() { each(ui => { paintLyrics(ui); paintQueue(ui); paintRelated(ui); }); }

  // ── Actions ─────────────────────────────────────────────────────────────
  function seekTo(seconds) {
    if (!_seek.canSeek) return;
    seekMedia(Math.floor(seconds));
    clock.base = seconds; clock.at = Date.now();
    tick();
  }

  const post = (path, body) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  async function play(row, item) {
    row.classList.add('is-busy');
    const target = { title: item.title, videoId: item.videoId || undefined, browseId: item.browseId };
    if (info && info.queueSource === 'tab' && Number.isInteger(item.index)) target.index = item.index;
    const r = await post('/ytmusic/play', target);
    setTimeout(() => row.classList.remove('is-busy'), 1500);
    if (!(r && r.ok) && typeof showHubToast === 'function') showHubToast('YouTube Music', t('ytm_play_failed'), '');
  }

  // Opened on the PC, where the browser that plays the music lives.
  function openCompanionSetup() {
    post('/actions/run', { type: 'openUrl', url: location.origin.replace('localhost', '127.0.0.1') + '/ytmusic/companion.user.js' });
    if (typeof showHubToast === 'function') showHubToast('YouTube Music', t('ytm_setup_toast'), '');
  }

  // ── Data ────────────────────────────────────────────────────────────────
  // Fetch what the tiles on screen need and do not have yet. Safe to call any time.
  async function load() {
    const shown = tiles().filter(isShown).map(x => x.querySelector('.ytm-mount')).filter(m => m && m._ui && m._ui.mode);
    if (!shown.length || !song || !mediaData.siteChecked) return;
    const wants = new Set(shown.flatMap(m => visibleViews(m._ui.mode)));
    if (wants.size === 1 && wants.has('player')) return;
    const at = song;
    const ours = () => song === at;
    if (!info) {
      if (at.loading) return;
      at.loading = true;
      const q = new URLSearchParams({ title: at.title, artist: at.artist, duration: String(at.duration || 0) });
      const r = await api('/ytmusic/track?' + q);
      at.loading = false;
      if (!ours()) return;
      info = r && r.ok ? r : { ok: false };
      each(paintPlayer); paintViews();
    }
    if (!info.ok || !info.found) return;
    const jobs = [];
    if (wants.has('lyrics') && info.hasLyrics && lyrics === undefined) {
      lyrics = null;
      jobs.push(api('/ytmusic/lyrics?v=' + info.videoId).then(r => {
        if (!ours()) return;
        lyrics = !r || !r.ok ? { failed: true } : r.lyrics || { none: true };
        line = lyrics.synced ? ytmLineAt(lyrics.lines, position()) : -1;
        each(paintLyrics);
      }));
    }
    if (wants.has('related') && info.hasRelated && related === undefined) {
      related = null;
      jobs.push(api('/ytmusic/related?v=' + info.videoId).then(r => {
        if (!ours()) return;
        related = r && r.ok ? r.sections : { failed: true };
        each(paintRelated);
      }));
    }
    await Promise.all(jobs);
  }

  // Called by media.js after every playback update.
  function sync() {
    if (!tiles().length) return;
    const m = hasActiveMedia() && isYouTubeMusic(mediaData) ? mediaData : null;
    on = !!m && !!cleanTitle(m.title);
    tiles().forEach(x => x.classList.toggle('ytm-on', on));
    const title = m ? cleanTitle(m.title) : '';
    const key = title ? title + '|' + (m.artist || '') : '';
    const changed = key !== (song ? song.key : '');
    if (changed) {
      song = key ? { key, title, artist: m.artist || '', duration: Number(m.duration) || 0 } : null;
      info = null; lyrics = related = undefined; line = -1;
    }
    syncClock(changed);
    each(paintPlayer);
    if (changed) paintViews();
    load(); setTicker();
  }

  // The companion script saw the tab's queue change.
  function onQueue(p) {
    if (!song || !info || !info.ok || !p || cleanTitle(p.title) !== song.title) return;
    if (p.videoId && p.videoId !== info.videoId) { info = null; lyrics = related = undefined; line = -1; paintViews(); load(); return; }
    info.queue = p.queue; info.queueSource = 'tab'; info.companion = true;
    each(paintQueue);
  }

  function tick() {
    if (!tiles().some(isShown)) return;
    each(paintSeekBar);
    if (!lyrics || !lyrics.synced) return;
    const at = ytmLineAt(lyrics.lines, position() + 0.25);   // light up just before it is sung
    if (at === line) return;
    const was = line; line = at;
    each(ui => markLine(ui, was, at));
  }
  function setTicker() {
    const run = !!song && clock.playing;
    if (run && !ticker) ticker = setInterval(tick, 250);
    else if (!run && ticker) { clearInterval(ticker); ticker = null; }
  }

  function renderWidgets() {
    let fresh = false;
    tiles().forEach(x => {
      const mount = x.querySelector('.ytm-mount');
      if (mount && !mount._ui) { build(mount); fresh = true; }
    });
    if (fresh) { each(paintPlayer); paintViews(); }
    sync();
  }

  function setVolume(session) { volume = session || null; if (on) each(paintVolume); }

  window.YouTubeMusicWidget = { renderWidgets, sync, onQueue, setVolume };
})();
