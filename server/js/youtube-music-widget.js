'use strict';
// YouTube Music dashboard widget — a native-feeling overlay over a headless Edge browser.
// We use Xenon's embedded browser (like BrowserPanel) to load music.youtube.com, and
// inject CSS/JS to extract the playing state and hide the web UI. This allows us to
// show a clean native player, perfect scrubbing, and the real music video playing in the background.

(function () {
  const ICONS = {
    play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>',
    pause: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>',
    next: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 5l9 7-9 7zM16 5h2.4v14H16z"/></svg>',
    prev: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M18 5l-9 7 9 7zM5.6 5H8v14H5.6z"/></svg>',
    browser: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="9" y1="21" x2="9" y2="9"/></svg>',
  };

  const t = (k, fb) => (typeof window.t === 'function' ? window.t(k) : (fb != null ? fb : k));
  const el = typeof makeEl === 'function' ? makeEl : document.createElement.bind(document);
  
  // Custom JS injected into the headless browser to extract player state
  const SCRAPE_JS = `(function() {
    try {
      var video = document.querySelector('video');
      var playerBar = document.querySelector('ytmusic-player-bar');
      if (!playerBar) return null;
      var title = playerBar.querySelector('.title') ? playerBar.querySelector('.title').textContent : '';
      var byline = playerBar.querySelector('.byline') ? playerBar.querySelector('.byline').textContent : '';
      var isPlaying = video ? !video.paused : false;
      var currentTime = video ? video.currentTime : 0;
      var duration = video ? video.duration : 0;
      var thumbnail = document.querySelector('#song-image img') ? document.querySelector('#song-image img').src : '';
      var isVideo = document.querySelector('ytmusic-player') ? document.querySelector('ytmusic-player').hasAttribute('video-mode') : false;
      return { title: title, byline: byline, isPlaying: isPlaying, currentTime: currentTime, duration: duration, thumbnail: thumbnail, isVideo: isVideo };
    } catch(e) { return null; }
  })()`;

  // Custom CSS to hide YouTube Music UI and make the video fullscreen
  const HIDE_UI_JS = `(function() {
    var style = document.getElementById('xenon-ytm-hide');
    if (!style) {
      style = document.createElement('style');
      style.id = 'xenon-ytm-hide';
      style.innerHTML = \`
        ytmusic-nav-bar, ytmusic-player-bar, ytmusic-bottom-form, ytmusic-sidebar, .right-content-container, .left-content-container, ytmusic-popup-container { display: none !important; }
        ytmusic-app { background: transparent !important; }
        #player-page { padding: 0 !important; margin: 0 !important; height: 100vh !important; width: 100vw !important; top: 0 !important; left: 0 !important; z-index: 9999 !important; position: fixed !important; background: black !important; }
        video { object-fit: cover !important; height: 100vh !important; width: 100vw !important; }
        .av-toggle { display: none !important; }
        .video-controls { display: none !important; }
      \`;
      document.head.appendChild(style);
    }
  })()`;

  const SHOW_UI_JS = `(function() {
    var style = document.getElementById('xenon-ytm-hide');
    if (style) style.remove();
  })()`;

  const HEADER_DECODER = typeof TextDecoder === 'function' ? new TextDecoder() : null;
  const groups = new Map();
  let relay = null;
  let execMsgId = 1;
  const execCallbacks = new Map();
  let tickTimer = null;

  function activeTiles() { return Array.from(document.querySelectorAll('[data-dashboard-widget="youtubemusic"]')).filter(el => el.closest('.pager-page')); }
  function visibleTiles() { return activeTiles().filter(el => el.getClientRects().length > 0); }

  function handleBinaryFrame(buf) {
    let header, bytes;
    try {
      const hlen = new DataView(buf).getUint16(0);
      header = JSON.parse(HEADER_DECODER.decode(new Uint8Array(buf, 2, hlen)));
      bytes = new Uint8Array(buf, 2 + hlen);
    } catch (e) { return; }
    if (!header || header.type !== 'frame' || !header.tile) return;
    const group = groups.get(header.tile);
    if (group) drawFrame(group, bytes);
  }

  function ensureRelay() {
    if (relay && (relay.readyState === 0 || relay.readyState === 1)) return;
    try {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      relay = new WebSocket(proto + '//' + location.host + '/embedded-browser/ws');
      relay.binaryType = 'arraybuffer';
    } catch (e) { relay = null; return; }
    
    relay.addEventListener('open', () => {
      groups.forEach((group) => {
        group.opened = false; group.streaming = false;
        if (group.visible) openActive(group);
      });
    });
    
    relay.addEventListener('message', (ev) => {
      if (ev.data instanceof ArrayBuffer) { handleBinaryFrame(ev.data); return; }
      let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (!m || !m.tile) return;
      
      const group = groups.get(m.tile);
      if (m.type === 'exec' && m.msgId && execCallbacks.has(m.msgId)) {
        const cb = execCallbacks.get(m.msgId);
        execCallbacks.delete(m.msgId);
        cb(m.result);
        return;
      }
      
      if (!group) return;
      if (m.type === 'frame') drawFrame(group, m.data);
      else if (m.type === 'opened') { group.opened = true; }
    });
    
    const drop = () => { groups.forEach((group) => { group.opened = false; group.streaming = false; }); };
    relay.addEventListener('close', drop);
    relay.addEventListener('error', drop);
  }

  function relaySend(obj) {
    ensureRelay();
    if (!relay || relay.readyState !== 1) return false;
    try { relay.send(JSON.stringify(obj)); return true; } catch (e) { return false; }
  }

  function execInBrowser(tileId, expression) {
    return new Promise((resolve) => {
      const msgId = execMsgId++;
      execCallbacks.set(msgId, resolve);
      if (!relaySend({ type: 'exec', tile: tileId, expression, msgId })) {
        execCallbacks.delete(msgId);
        resolve(null);
      }
    });
  }

  function openActive(group) {
    if (!group.opened) {
      const rect = group.canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const w = Math.max(64, Math.round(rect.width));
      const h = Math.max(64, Math.round(rect.height));
      if (relaySend({ type: 'open', tile: group.id, url: 'https://music.youtube.com', w, h, dpr, binary: true })) {
        group.opened = true;
        group.streaming = true;
      }
    } else if (!group.streaming) {
      if (relaySend({ type: 'screencast', tile: group.id, on: true })) group.streaming = true;
    }
  }

  function drawFrame(group, bytes) {
    if (!bytes || bytes.length === 0) return;
    if (group.canvas.width === 0 || group.canvas.height === 0) return; 
    
    const blob = new Blob([bytes], { type: 'image/jpeg' });
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      if (group.ctx) {
        group.ctx.drawImage(img, 0, 0, group.canvas.width, group.canvas.height);
      }
      URL.revokeObjectURL(url);
    };
    img.onerror = () => URL.revokeObjectURL(url);
    img.src = url;
  }

  function updateWidget(group, data) {
    if (!data) return;
    const isAudioOnly = !data.isVideo;
    
    if (group.titleEl.textContent !== data.title) group.titleEl.textContent = data.title;
    if (group.artistEl.textContent !== data.byline) group.artistEl.textContent = data.byline;
    
    if (group.playBtn.innerHTML !== (data.isPlaying ? ICONS.pause : ICONS.play)) {
      group.playBtn.innerHTML = data.isPlaying ? ICONS.pause : ICONS.play;
    }

    if (isAudioOnly && data.thumbnail) {
      if (group.coverEl.src !== data.thumbnail) group.coverEl.src = data.thumbnail;
      group.coverEl.hidden = false;
    } else {
      group.coverEl.hidden = true;
    }
    
    if (!group.dragging) {
      group.progressSlider.max = Math.floor(data.duration);
      group.progressSlider.value = Math.floor(data.currentTime);
      const bg = data.duration ? (data.currentTime / data.duration) * 100 : 0;
      group.progressSlider.style.background = \`linear-gradient(to right, var(--theme) \${bg}%, rgba(255,255,255,0.2) \${bg}%)\`;
    }
  }

  function toggleUi(group) {
    group.nativeUiVisible = !group.nativeUiVisible;
    if (group.nativeUiVisible) {
      group.overlayEl.classList.remove('hidden');
      execInBrowser(group.id, HIDE_UI_JS);
    } else {
      group.overlayEl.classList.add('hidden');
      execInBrowser(group.id, SHOW_UI_JS);
    }
  }
  
  function sendCommand(group, cmd) {
    let script = '';
    if (cmd === 'playpause') script = "document.querySelector('video') ? (document.querySelector('video').paused ? document.querySelector('video').play() : document.querySelector('video').pause()) : null;";
    else if (cmd === 'next') script = "document.querySelector('.next-button')?.click();";
    else if (cmd === 'prev') script = "document.querySelector('.previous-button')?.click();";
    if (script) execInBrowser(group.id, script);
  }

  function scrubTo(group, val) {
    execInBrowser(group.id, \`if(document.querySelector('video')) document.querySelector('video').currentTime = \${val};\`);
  }

  async function pollLoop() {
    const visibles = visibleTiles();
    for (const el of visibles) {
      const group = groups.get(el.dataset.ytmId);
      if (!group || !group.streaming) {
        if (group && group.visible) openActive(group);
        continue;
      }
      
      const data = await execInBrowser(group.id, SCRAPE_JS);
      if (data) {
        updateWidget(group, data);
        if (group.emptyEl) group.emptyEl.hidden = true;
      } else {
        if (group.emptyEl && group.nativeUiVisible) group.emptyEl.hidden = false;
      }
    }
  }

  function skeleton(id) {
    const mount = document.createElement('div');
    mount.className = 'ytm-mount';
    mount.dataset.ytmId = id;
    
    const canvas = document.createElement('canvas');
    canvas.className = 'ytm-canvas';
    
    const overlay = document.createElement('div');
    overlay.className = 'ytm-overlay';
    
    const cover = document.createElement('img');
    cover.className = 'ytm-cover';
    cover.hidden = true;
    
    const info = document.createElement('div');
    info.className = 'ytm-info';
    const title = document.createElement('div');
    title.className = 'ytm-title';
    const artist = document.createElement('div');
    artist.className = 'ytm-artist';
    info.append(title, artist);
    
    const controls = document.createElement('div');
    controls.className = 'ytm-controls';
    
    const btnPrev = document.createElement('button');
    btnPrev.className = 'ytm-btn'; btnPrev.innerHTML = ICONS.prev;
    
    const btnPlay = document.createElement('button');
    btnPlay.className = 'ytm-btn ytm-btn-play'; btnPlay.innerHTML = ICONS.play;
    
    const btnNext = document.createElement('button');
    btnNext.className = 'ytm-btn'; btnNext.innerHTML = ICONS.next;
    
    const btnBrowser = document.createElement('button');
    btnBrowser.className = 'ytm-btn ytm-btn-browser'; btnBrowser.innerHTML = ICONS.browser;
    btnBrowser.title = t('ytm_toggle_browser', 'Toggle Web UI');
    
    controls.append(btnPrev, btnPlay, btnNext, btnBrowser);
    
    const progress = document.createElement('input');
    progress.type = 'range';
    progress.className = 'ytm-progress';
    progress.min = 0; progress.value = 0;
    
    overlay.append(cover, info, progress, controls);
    
    const empty = document.createElement('div');
    empty.className = 'ytm-empty';
    empty.textContent = t('ytm_loading', 'Loading YouTube Music...');
    
    mount.append(canvas, overlay, empty);
    
    const group = {
      id, mount, canvas, ctx: canvas.getContext('2d'), overlayEl: overlay, coverEl: cover,
      titleEl: title, artistEl: artist, playBtn: btnPlay, progressSlider: progress,
      emptyEl: empty, nativeUiVisible: true, opened: false, streaming: false, dragging: false, visible: true
    };
    
    btnPlay.onclick = () => sendCommand(group, 'playpause');
    btnNext.onclick = () => sendCommand(group, 'next');
    btnPrev.onclick = () => sendCommand(group, 'prev');
    btnBrowser.onclick = () => toggleUi(group);
    
    progress.onmousedown = () => { group.dragging = true; };
    progress.onmouseup = (e) => { group.dragging = false; scrubTo(group, e.target.value); };
    progress.ontouchstart = () => { group.dragging = true; };
    progress.ontouchend = (e) => { group.dragging = false; scrubTo(group, e.target.value); };
    
    canvas.onpointerdown = (e) => {
      if (group.nativeUiVisible) return;
      const rect = canvas.getBoundingClientRect();
      const pt = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      relaySend({ type: 'input', tile: group.id, event: { kind: 'mouse', subtype: 'pressed', x: pt.x, y: pt.y, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 } });
    };
    canvas.onpointerup = (e) => {
      if (group.nativeUiVisible) return;
      const rect = canvas.getBoundingClientRect();
      const pt = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      relaySend({ type: 'input', tile: group.id, event: { kind: 'mouse', subtype: 'released', x: pt.x, y: pt.y, button: 'left', buttons: 0, clickCount: 1, modifiers: 0 } });
    };
    canvas.onpointermove = (e) => {
      if (group.nativeUiVisible) return;
      const rect = canvas.getBoundingClientRect();
      const pt = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      relaySend({ type: 'input', tile: group.id, event: { kind: 'mouse', subtype: 'moved', x: pt.x, y: pt.y, button: 'none', buttons: e.buttons, clickCount: 0, modifiers: 0 } });
    };
    
    const ro = new ResizeObserver(() => {
      const r = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      canvas.width = r.width * dpr;
      canvas.height = r.height * dpr;
      if (group.opened && !group.nativeUiVisible) {
        relaySend({ type: 'resize', tile: group.id, w: r.width, h: r.height, dpr });
      }
    });
    ro.observe(canvas);

    groups.set(id, group);
    ensureRelay();
    return mount;
  }

  if (!tickTimer) tickTimer = setInterval(pollLoop, 1000);

  function renderWidgets() {
    const ts = activeTiles();
    for (const t of ts) {
      if (!t.dataset.ytmBuilt) {
        t.dataset.ytmBuilt = "1";
        const id = t.dataset.id || 'ytm-' + Math.random().toString(36).slice(2, 9);
        const mount = skeleton(id);
        t.innerHTML = '';
        t.appendChild(mount);
        setTimeout(() => {
          const g = groups.get(id);
          if (g) execInBrowser(g.id, HIDE_UI_JS);
        }, 2000);
      }
    }
  }

  window.YouTubeMusicWidget = { renderWidgets };
})();
