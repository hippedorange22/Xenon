'use strict';
// Which website a browser's media session belongs to, as far as the music tile
// needs to know: YouTube Music, or something else.
//
// Windows only names the browser. The tab in front of each browser window gives the
// site away in the window title, so that is read when playback changes. A tab in the
// background shows nothing, so the last answer for that browser stands until another
// page is seen playing the current title, or the browser's session ends.

const RECHECK_MS = [3000, 20000, 60000];   // while the answer is not certain and music plays

const BROWSERS = [
  { source: /firefox|308046B0AF4A39CB/i, app: /^firefox$/i },   // Firefox signs in under an install hash
  { source: /msedge|microsoftedge/i, app: /^msedge$/i },
  { source: /brave/i, app: /^brave$/i },
  { source: /opera/i, app: /^opera$/i },
  { source: /vivaldi/i, app: /^vivaldi$/i },
  { source: /chrome/i, app: /^chrome$/i },
];
// YouTube Music installed as an app names itself (the long id is its Chrome/Edge app id).
const OWN_APP = /youtube.?music|cinhimbnkkaeohfgghhklpknlkffjgod/i;
// The site's name as its own part of a title, so a video about it does not count.
const YTM_PAGE = /(?:^|[-–—|]\s*)YouTube Music(?=\s*(?:$|[-–—|])|\s+and \d)/i;

const norm = (v) => String(v || '').replace(/[\u200b-\u200f\u202a-\u202e]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

// Pure: what the browser's window titles say about the page playing `title`.
//   { ytm: true|false|null, sure }   null = nothing to go by
function readTitles(titles, title) {
  const song = norm(title);
  const playing = song ? titles.filter(w => norm(w).replace(/^\(\d+\)\s*/, '').startsWith(song)) : [];
  if (playing.length) return { ytm: playing.some(w => YTM_PAGE.test(w)), sure: true };
  return { ytm: titles.some(w => YTM_PAGE.test(w)) || null, sure: false };
}

// deps: { listWindows() -> [{ app, title }], confirmed(title) -> bool, onChange(), now }
function createMediaSite(deps) {
  const now = deps.now || Date.now;
  const known = new Map();   // source -> { ytm, title, sure, checked, tries, at, busy }

  async function look(source, state, browser) {
    const title = state.title;
    state.busy = true;
    let found = { ytm: null, sure: false };
    try {
      const windows = await deps.listWindows();
      found = readTitles(windows.filter(w => browser.app.test(w.app || '')).map(w => String(w.title || '')), title);
    } catch { /* keep the last answer */ }
    state.busy = false; state.at = now();
    if (state.title !== title) return;   // moved on meanwhile: the next update looks again
    const before = state.ytm + '|' + state.checked;
    if (found.ytm !== null) state.ytm = found.ytm;
    state.sure = found.sure; state.checked = true; state.tries++;
    if (before !== state.ytm + '|' + state.checked && deps.onChange) deps.onChange();
  }

  // Adds `site` ('youtubemusic' or '') and `siteChecked` (settled for this very song,
  // so its name may be looked up) to a media payload. `siteSure`: seen on the page that
  // plays this title, not carried over from the one before.
  function annotate(data) {
    if (!data) return data;
    const sessions = Array.isArray(data.sessions) ? data.sessions : [];
    const present = new Set(sessions.map(s => s.source).concat(data.source || ''));
    for (const source of known.keys()) if (!present.has(source)) known.delete(source);

    const source = String(data.source || '');
    const browser = BROWSERS.find(b => b.source.test(source));
    let ytm = OWN_APP.test(source), checked = true, sure = true;
    if (!ytm && browser && data.active && data.title) {
      let s = known.get(source);
      if (!s) known.set(source, s = { ytm: false, title: null, at: 0, busy: false });
      const playing = data.playbackStatus === 'Playing';
      if (s.title !== data.title) Object.assign(s, { title: data.title, playing, sure: false, checked: false, tries: 0 });
      else if (playing && !s.playing) s.tries = 0;   // resumed: worth a fresh look
      s.playing = playing;
      if (deps.confirmed && deps.confirmed(data.title)) Object.assign(s, { ytm: true, sure: true, checked: true });
      const due = !s.tries || (playing && now() - s.at >= RECHECK_MS[Math.min(s.tries, RECHECK_MS.length) - 1]);
      if (!s.sure && !s.busy && due) look(source, s, browser);
      ytm = s.ytm; checked = s.checked; sure = s.sure;
    }
    const isYtm = (src) => OWN_APP.test(src) || !!(known.get(src) && known.get(src).ytm);
    return {
      ...data, site: ytm ? 'youtubemusic' : '', siteChecked: checked, siteSure: sure,
      ...(sessions.length ? { sessions: sessions.map(s => (isYtm(s.source) ? { ...s, site: 'youtubemusic' } : s)) } : {}),
    };
  }

  return { annotate };
}

module.exports = { createMediaSite, readTitles };
