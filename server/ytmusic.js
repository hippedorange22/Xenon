'use strict';
// YouTube Music for the dashboard: lyrics, up next and related songs for whatever
// is playing. Playback itself stays in the user's own browser; nothing here needs
// a Google login.
//
// Two sources feed it:
//   - music.youtube.com's own web endpoints (unofficial, so every parser below
//     tolerates missing fields and answers "nothing" instead of throwing).
//   - the optional companion userscript running in the YouTube Music tab. It
//     reports the tab's REAL queue and can jump inside it. Without it, up next is
//     the mix YouTube Music would build from the song, and a tap opens the browser.

const fs = require('fs');
const path = require('path');

const ORIGIN = 'https://music.youtube.com';
const VIDEO_ID = /^[\w-]{11}$/;
const BROWSE_ID = /^[\w-]{2,120}$/;
const COMPANION_FRESH_MS = 12000;   // background tabs may slow the script's timer down
const COMMAND_TTL_MS = 10000;
const CACHE_MAX = 60;
const NEGATIVE_TTL_MS = 5 * 60 * 1000;
const COMPANION_FILE = path.join(__dirname, 'ytmusic-companion.user.js');

// ── Pure helpers (exported for tests) ────────────────────────────────────────

function* walk(node, key) {
  if (Array.isArray(node)) { for (const v of node) yield* walk(v, key); return; }
  if (!node || typeof node !== 'object') return;
  for (const k of Object.keys(node)) {
    if (k === key) yield node[k];
    yield* walk(node[k], key);
  }
}
const first = (node, key) => { for (const v of walk(node, key)) return v; return null; };
const runsText = (o) => (o && Array.isArray(o.runs) ? o.runs.map(r => (r && r.text) || '').join('') : '');

function safeImage(url) {
  try {
    const u = new URL(String(url || ''));
    return u.protocol === 'https:' && /(^|\.)(googleusercontent\.com|ytimg\.com|ggpht\.com)$/.test(u.hostname) ? u.href : '';
  } catch { return ''; }
}
function pickThumb(node, want) {
  const list = first(node, 'thumbnails');
  if (!Array.isArray(list) || !list.length) return '';
  const hit = list.find(x => x && x.width >= want) || list[list.length - 1];
  return safeImage(hit && hit.url);
}

function toSeconds(text) {
  const m = String(text || '').trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
  return m ? (Number(m[1]) || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
}

// Comparable form of a title or artist: no accents, no "(feat. …)" or "[Official
// Video]", letters and digits of any script only.
function norm(s) {
  return String(s || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[([][^)\]]*(feat|ft\.|official|video|audio|lyric|remaster|visuali)[^)\]]*[)\]]/g, ' ')
    .replace(/\b(feat|ft)\.? .*$/, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}
const squash = (s) => norm(s).replace(/ /g, '');

function sameTitle(a, b) {
  const x = squash(a), y = squash(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [s, l] = x.length < y.length ? [x, y] : [y, x];
  return l.includes(s) && s.length / l.length >= 0.6;
}
function sameArtist(a, b) {
  const split = (s) => String(s || '').split(/,|&|•|\bfeat\.?\b|\bx\b/i).map(squash).filter(n => n.length > 1);
  const ys = split(b);
  return split(a).some(x => ys.some(y => x.includes(y) || y.includes(x)));
}

// The readings of what a player reports. Plain YouTube says "Artist - Song" and
// names the channel as the artist, so that split is tried too.
function readings(title, artist) {
  const out = [{ title, artist }];
  const m = String(title).match(/^(.{1,80}?)\s+[-–—|]\s+(.+)$/);
  if (m) out.push({ title: m[2], artist: m[1] });
  return out;
}

// The best search result that is really the same song, or null. A wrong song's
// lyrics are worse than none, so title AND artist have to agree.
function pickMatch(songs, want) {
  let best = null, bestScore = 0;
  for (const s of songs) {
    for (const r of readings(want.title, want.artist)) {
      if (!sameTitle(s.title, r.title) || !sameArtist(s.artist, r.artist)) continue;
      let score = 3 + (squash(s.title) === squash(r.title) ? 2 : 0);
      if (want.duration > 0 && s.duration > 0) {
        const off = Math.abs(want.duration - s.duration);
        score += off <= 3 ? 2 : off > 20 ? -1 : 0;
      }
      if (score > bestScore) { best = s; bestScore = score; }
    }
  }
  return best;
}

function parseListRow(row) {
  if (!row) return null;
  const cols = (row.flexColumns || []).map(c => c && c.musicResponsiveListItemFlexColumnRenderer && c.musicResponsiveListItemFlexColumnRenderer.text);
  const videoId = (row.playlistItemData && row.playlistItemData.videoId) || (first(row, 'watchEndpoint') || {}).videoId;
  const title = runsText(cols[0]);
  if (!title || !VIDEO_ID.test(videoId || '')) return null;
  const runs = (cols[1] && cols[1].runs) || [];
  const artists = runs.filter(r => /^UC/.test((first(r, 'browseEndpoint') || {}).browseId || '')).map(r => r.text);
  const parts = runsText(cols[1]).split(' • ');
  const typed = /^(song|video|episode)$/i.test(parts[0]);
  return {
    videoId, title,
    artist: artists.length ? artists.join(', ') : (parts[typed ? 1 : 0] || ''),
    duration: toSeconds(parts[parts.length - 1]),
    art: pickThumb(row.thumbnail, 100),
  };
}
function parseSearch(data) {
  return [...walk(data, 'musicResponsiveListItemRenderer')].map(parseListRow).filter(Boolean);
}

function parseNext(data) {
  const out = { lyricsId: '', relatedId: '', queue: [] };
  for (const tab of walk(data, 'tabRenderer')) {
    const id = String((first(tab && tab.endpoint, 'browseEndpoint') || {}).browseId || '');
    if (/^MPLY/.test(id)) out.lyricsId = id;
    else if (/^MPTR/.test(id)) out.relatedId = id;
  }
  const panel = first(data, 'playlistPanelRenderer');
  for (const item of (panel && panel.contents) || []) {
    // A song with a video counterpart arrives wrapped; the primary one is the song.
    const wrap = item.playlistPanelVideoWrapperRenderer;
    const v = item.playlistPanelVideoRenderer || (wrap && wrap.primaryRenderer && wrap.primaryRenderer.playlistPanelVideoRenderer);
    const videoId = v && v.navigationEndpoint && v.navigationEndpoint.watchEndpoint && v.navigationEndpoint.watchEndpoint.videoId;
    if (!v || !VIDEO_ID.test(videoId || '')) continue;
    out.queue.push({
      videoId, title: runsText(v.title), artist: runsText(v.longBylineText).split(' • ')[0],
      duration: toSeconds(runsText(v.lengthText)), art: pickThumb(v.thumbnail, 100), selected: v.selected === true,
    });
  }
  return out;
}

function parseLyrics(data) {
  const model = first(data, 'timedLyricsModel');
  const ld = model && model.lyricsData;
  if (ld && Array.isArray(ld.timedLyricsData)) {
    const lines = ld.timedLyricsData.map(l => ({
      t: Number(l && l.cueRange && l.cueRange.startTimeMilliseconds) / 1000,
      text: String((l && l.lyricLine) || '').trim(),
    })).filter(l => Number.isFinite(l.t));
    if (lines.length) return { synced: true, lines, source: String(ld.sourceMessage || '') };
  }
  const shelf = first(data, 'musicDescriptionShelfRenderer');
  const text = shelf ? runsText(shelf.description) : '';
  if (!text) return null;
  return { synced: false, lines: text.split(/\r?\n/).map(s => ({ text: s.trim() })), source: runsText(shelf.footer) };
}

function parseRelated(data) {
  const sections = [];
  for (const shelf of walk(data, 'musicCarouselShelfRenderer')) {
    const items = [];
    for (const c of shelf.contents || []) {
      if (c.musicResponsiveListItemRenderer) {
        const s = parseListRow(c.musicResponsiveListItemRenderer);
        if (s) items.push({ kind: 'song', videoId: s.videoId, title: s.title, sub: s.artist, art: s.art });
        continue;
      }
      const two = c.musicTwoRowItemRenderer;
      if (!two) continue;
      const nav = two.navigationEndpoint || {};
      const videoId = nav.watchEndpoint && nav.watchEndpoint.videoId;
      const browseId = nav.browseEndpoint && nav.browseEndpoint.browseId;
      const base = { title: runsText(two.title), sub: runsText(two.subtitle), art: pickThumb(two.thumbnailRenderer, 160) };
      if (!base.title) continue;
      if (VIDEO_ID.test(videoId || '')) items.push({ kind: 'song', videoId, ...base });
      else if (BROWSE_ID.test(browseId || '')) items.push({ kind: 'page', browseId, round: /^UC/.test(browseId), ...base });
    }
    if (items.length) sections.push({ title: runsText((first(shelf.header, 'title'))), items: items.slice(0, 20) });
  }
  return sections;
}

// The address of something the widget was shown. Built from validated ids only,
// never from a URL a client sends.
function targetUrl(t) {
  if (t && VIDEO_ID.test(t.videoId || '')) return ORIGIN + '/watch?v=' + t.videoId;
  const id = String((t && t.browseId) || '');
  if (!BROWSE_ID.test(id)) return '';
  if (/^VL/.test(id)) return ORIGIN + '/playlist?list=' + id.slice(2);
  return ORIGIN + (/^UC/.test(id) ? '/channel/' : '/browse/') + id;
}

const str = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

// The companion's report comes from a web page's DOM: bounded and re-typed here.
function normalizeReport(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const item = (x) => {
    if (!x || typeof x !== 'object') return null;
    const title = str(x.title, 200);
    if (!title) return null;
    const videoId = VIDEO_ID.test(x.videoId || '') ? x.videoId : '';
    return {
      index: Number.isInteger(x.index) && x.index >= 0 && x.index < 10000 ? x.index : -1,
      videoId, title, artist: str(x.artist, 200), duration: toSeconds(x.duration),
      art: safeImage(x.art) || (videoId ? 'https://i.ytimg.com/vi/' + videoId + '/mqdefault.jpg' : ''),
    };
  };
  const current = item(raw.current);
  if (!current) return null;
  return { current, queue: (Array.isArray(raw.queue) ? raw.queue : []).slice(0, 60).map(item).filter(Boolean) };
}

// Who may report as the companion. Userscript managers send no Origin or their
// extension's; a web page always sends its own, and an opaque "null" is refused.
function companionOriginOk(origin) {
  return !origin || origin === ORIGIN || /^(moz|chrome|safari-web)-extension:\/\/[\w-]+$/.test(origin);
}

// ── Provider ─────────────────────────────────────────────────────────────────

// deps: { fetch, now, openExternal(url), pausePlayback(), onQueue(payload) }
function createYtMusic(deps) {
  const d = deps || {};
  const _fetch = d.fetch || ((...a) => fetch(...a));
  const now = d.now || Date.now;
  const cache = new Map();
  let companion = null;   // { at, sig, current, queue }
  let command = null;     // { at, ...what to do }

  // Remembers the in-flight promise too, so several tiles share one lookup.
  // "Nothing found" is retried after a while; failures are not remembered.
  function cached(key, load) {
    const hit = cache.get(key);
    if (hit && !(hit.empty && now() - hit.at > NEGATIVE_TTL_MS)) {
      cache.delete(key); cache.set(key, hit);
      return hit.promise;
    }
    const entry = { at: now(), empty: false, promise: null };
    entry.promise = Promise.resolve().then(load).then(
      (v) => { entry.empty = !v; return v; },
      (e) => { if (cache.get(key) === entry) cache.delete(key); throw e; });
    cache.set(key, entry);
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    return entry.promise;
  }

  async function call(endpoint, body, android) {
    const day = new Date(now()).toISOString().slice(0, 10).replace(/-/g, '');
    const client = android
      ? { clientName: 'ANDROID_MUSIC', clientVersion: '7.21.50', hl: 'en' }
      : { clientName: 'WEB_REMIX', clientVersion: '1.' + day + '.01.00', hl: 'en' };
    const res = await _fetch(ORIGIN + '/youtubei/v1/' + endpoint + '?prettyPrint=false', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'User-Agent': 'Mozilla/5.0' },
      body: JSON.stringify({ context: { client }, ...body }),
      signal: AbortSignal.timeout(9000),
    });
    if (!res.ok) throw new Error('youtube_music_' + res.status);
    return res.json();
  }

  function companionFresh() { return !!companion && now() - companion.at < COMPANION_FRESH_MS; }
  function companionFor(title) { return companionFresh() && sameTitle(companion.current.title, title) ? companion : null; }

  function find(want) {
    return cached('find:' + [squash(want.title), squash(want.artist), Math.round(want.duration / 5)].join('|'), async () => {
      const query = (want.title + ' ' + want.artist).trim();
      // Songs first: they carry the lyrics. Then everything, for uploads and covers.
      const songs = parseSearch(await call('search', { query, params: 'EgWKAQIIAWoKEAkQBRAKEAMQBA==' }));
      return pickMatch(songs, want) || pickMatch(parseSearch(await call('search', { query })), want);
    });
  }

  const watch = (videoId) => cached('next:' + videoId, async () => parseNext(await call('next', {
    videoId, playlistId: 'RDAMVM' + videoId, isAudioOnly: true,
    enablePersistentPlaylistPanel: true, tunerSettingValue: 'AUTOMIX_SETTING_NORMAL',
  })));

  async function track(want) {
    let live = companionFor(want.title);
    const song = live && live.current.videoId ? live.current : await find(want);
    if (!song) return { ok: true, found: false, companion: companionFresh(), queue: live ? live.queue : [], queueSource: live ? 'tab' : 'none' };
    const info = await watch(song.videoId);
    live = companionFor(want.title);   // the tab may have caught up with the song meanwhile
    // The mix starts with the song itself.
    const mix = info.queue.filter((q, i) => !(i === 0 && (q.selected || q.videoId === song.videoId))).slice(0, 30);
    return {
      ok: true, found: true, videoId: song.videoId, art: song.art || '',
      hasLyrics: !!info.lyricsId, hasRelated: !!info.relatedId,
      companion: companionFresh(), queueSource: live ? 'tab' : 'mix', queue: live ? live.queue : mix,
    };
  }

  const lyrics = (videoId) => cached('lyrics:' + videoId, async () => {
    const { lyricsId } = await watch(videoId);
    if (!lyricsId) return null;
    // Only the phone app's answer has line timings; the web one is plain text.
    const timed = await call('browse', { browseId: lyricsId }, true).then(parseLyrics).catch(() => null);
    return timed && timed.synced ? timed : (parseLyrics(await call('browse', { browseId: lyricsId })) || timed);
  });

  const related = (videoId) => cached('related:' + videoId, async () => {
    const { relatedId } = await watch(videoId);
    return relatedId ? parseRelated(await call('browse', { browseId: relatedId })) : null;
  });

  // One round of the companion's poll: take its report, hand back a waiting command.
  // An unchanged queue is sent as its signature alone; `need` asks for the full one.
  function report(body) {
    const sig = str(body && body.sig, 80);
    const full = normalizeReport(body);
    let need = false;
    if (full) {
      companion = { at: now(), sig, ...full };
      if (d.onQueue) d.onQueue({ title: full.current.title, videoId: full.current.videoId, queue: full.queue });
    } else if (companion && sig && sig === companion.sig) companion.at = now();
    else { companion = null; need = !!sig; }
    const cmd = command && now() - command.at < COMMAND_TTL_MS ? command : null;
    command = null;
    return { ok: true, need, command: cmd };
  }

  async function play(t) {
    const index = Number.isInteger(t && t.index) ? t.index : -1;
    const url = targetUrl(t);
    if (!url && index < 0) return { ok: false, error: 'bad_target' };
    if (companionFresh()) {
      command = { at: now(), index, title: str(t.title, 200), path: url ? url.slice(ORIGIN.length) : '' };
      return { ok: true, via: 'tab' };
    }
    if (!url) return { ok: false, error: 'tab_gone' };
    // A new tab starts its own playback; without this both songs would sound.
    if (t.videoId && d.pausePlayback) await d.pausePlayback().catch(() => {});
    await d.openExternal(url);
    return { ok: true, via: 'browser' };
  }

  // Serves /ytmusic/*. Returns false when the path is not one of ours.
  async function handle(req, res, url, io) {
    if (!url.pathname.startsWith('/ytmusic/')) return false;
    const route = req.method + ' ' + url.pathname.slice('/ytmusic/'.length);
    const deny = (code) => { res.writeHead(code, { 'Content-Type': 'text/plain' }); res.end(code === 403 ? 'Forbidden' : 'Bad request'); return true; };

    if (route === 'POST companion') {
      if (!companionOriginOk(req.headers.origin)) return deny(403);
      let body; try { body = JSON.parse(await io.readBody(req, 128 * 1024) || '{}'); } catch { return deny(400); }
      io.json(report(body));
      return true;
    }
    if (route === 'GET companion.user.js') {
      const src = await fs.promises.readFile(COMPANION_FILE, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(src.replace(/__XENON_PORT__/g, String(io.port)));
      return true;
    }
    if (String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') return deny(403);
    const q = url.searchParams;
    const v = q.get('v') || '';
    try {
      if (route === 'GET track') {
        const want = { title: str(q.get('title'), 200), artist: str(q.get('artist'), 200), duration: Number(q.get('duration')) || 0 };
        if (!want.title) return deny(400);
        io.json(await track(want));
      } else if (route === 'GET lyrics' || route === 'GET related') {
        if (!VIDEO_ID.test(v)) return deny(400);
        if (route === 'GET lyrics') io.json({ ok: true, lyrics: await lyrics(v) });
        else io.json({ ok: true, sections: (await related(v)) || [] });
      } else if (route === 'POST play') {
        let body; try { body = JSON.parse(await io.readBody(req, 4096) || '{}'); } catch { return deny(400); }
        io.json(await play(body));
      } else return false;
    } catch (e) { io.json({ ok: false, error: 'unavailable' }); }
    return true;
  }

  // The tab itself says it is playing this.
  const isPlaying = (title) => !!companionFor(title);

  return { handle, track, lyrics, related, report, play, isPlaying };
}

module.exports = {
  createYtMusic, norm, sameTitle, sameArtist, pickMatch, toSeconds, safeImage,
  parseSearch, parseNext, parseLyrics, parseRelated, targetUrl, normalizeReport, companionOriginOk,
};
