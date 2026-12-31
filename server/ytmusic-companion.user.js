// ==UserScript==
// @name         Xenon companion for YouTube Music
// @namespace    xenon.local
// @version      1.0
// @description  Shows this tab's real queue on the Xenon dashboard and lets it jump between songs.
// @match        https://music.youtube.com/*
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @run-at       document-idle
// @noframes
// ==/UserScript==
(function () {
  'use strict';
  // Talks only to the dashboard on this computer. Reads the queue; sends no
  // account data, cookies or history.
  const URL_ = 'http://127.0.0.1:__XENON_PORT__/ytmusic/companion';
  const POLL_MS = 1500;
  let lastSig = '';
  let busy = false;

  const text = (el, sel) => { const n = el.querySelector(sel); return n ? n.textContent.trim() : ''; };
  // The page's own record of a row: the song id, and the cover even while the tab is
  // in the background. Firefox shows scripts a wrapped element; the raw one has it.
  function details(el) {
    try {
      const d = (el.wrappedJSObject || el).data || {};
      const covers = (d.thumbnail && d.thumbnail.thumbnails) || [];
      return { videoId: String(d.videoId || ''), art: String((covers[1] || covers[0] || {}).url || '') };
    } catch (e) { return { videoId: '', art: '' }; }
  }
  const rows = () => Array.from(document.querySelectorAll('ytmusic-player-queue-item'))
    // A song with a video twin has two rows; only one of them is shown or wanted.
    .filter((el) => !el.closest('#counterpart-renderer'));

  function read(el, index) {
    return {
      index, title: text(el, '.song-title'), artist: text(el, '.byline'),
      duration: text(el, '.duration'), ...details(el),
    };
  }

  function snapshot() {
    const list = rows();
    const at = list.findIndex((el) => el.hasAttribute('selected'));
    if (at < 0) return null;
    const queue = list.slice(at + 1, at + 41).map((el, i) => read(el, at + 1 + i));
    const current = read(list[at], at);
    let h = 0;
    const s = [current].concat(queue).map((q) => q.title + '|' + q.videoId).join('\n');
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return { sig: at + ':' + list.length + ':' + h, current, queue };
  }

  function run(cmd) {
    if (!cmd) return;
    if (cmd.index >= 0) {
      const list = rows();
      // The queue may have moved since the dashboard drew it, so the title decides.
      let el = list[cmd.index];
      if (!el || text(el, '.song-title') !== cmd.title) el = list.find((r) => text(r, '.song-title') === cmd.title);
      const btn = el && el.querySelector('ytmusic-play-button-renderer');
      if (btn) { btn.click(); return; }
    }
    if (/^\/(watch|playlist|channel|browse)[/?]/.test(cmd.path || '')) location.assign('https://music.youtube.com' + cmd.path);
  }

  function tick() {
    if (busy) return;
    const snap = snapshot();
    if (!snap) return;
    busy = true;
    const done = () => { busy = false; };
    GM_xmlhttpRequest({
      method: 'POST', url: URL_, timeout: 5000, anonymous: true,
      headers: { 'Content-Type': 'application/json' },
      data: JSON.stringify(snap.sig === lastSig ? { sig: snap.sig } : snap),
      onload: (r) => {
        done();
        let a; try { a = JSON.parse(r.responseText); } catch (e) { return; }
        lastSig = a.need ? '' : snap.sig;
        run(a.command);
      },
      onerror: () => { done(); lastSig = ''; },
      ontimeout: () => { done(); lastSig = ''; },
    });
  }
  setInterval(tick, POLL_MS);
})();
