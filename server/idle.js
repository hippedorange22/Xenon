'use strict';
// Idle mode: what the panel on the 1920x480 display may know, and what it may ask for.
// It can show on a locked PC. There, titles and covers only come from music; unlocked,
// the dashboard shows them all anyway, and so does the panel (`open`). Windows tells
// the panel about locking and the panel tells us; until it has, on this connection,
// the PC counts as locked. Either way the feed is built field by field from an allow-list.
// Nothing is passed through: a new field in a media payload stays out until it is
// added here.

// Players whose titles are songs. A browser only counts while it is certain that this
// very title plays on YouTube Music.
const MUSIC_APPS = /^(?:spotify|tidal|deezer|applemusic|itunes|amazon music|musicbee|foobar2000|aimp|winamp|qobuz|youtube music|com\.github\.th-ch\.youtube-music|ytmdesktop)(?:\.exe)?$|^SpotifyAB\.SpotifyMusic_|^AppleInc\.(?:AppleMusic|iTunes)|^Deezer\.|^WiMPMusic\.|^AmazonMobileLLC\.AmazonMusic_/i;

const text = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 160) : '');
const isMusic = (m) => MUSIC_APPS.test(String(m.source || '')) || (m.site === 'youtubemusic' && m.siteSure === true);

function publicState(media, ambient, own, open = false, look = {}) {
  const m = media && typeof media === 'object' && media.active ? media : null;
  const music = !!m && (open || isMusic(m));
  const lit = (phase) => phase !== 'entering' && phase !== 'on';
  return {
    show: own.on || ambient.lightsOut !== 'off',
    closable: own.on,
    open,
    resident: own.resident,
    offAfter: own.offAfter,
    darkAfter: own.darkAfter,
    lights: lit(ambient.lightsOut),
    screens: lit(ambient.blackout) && !ambient.lockedDark,
    blackout: !lit(ambient.blackout),
    playing: !!m && m.playbackStatus === 'Playing',
    title: music && text(m.title) ? text(m.title) : m ? (m.playbackStatus === 'Playing' ? 'Playing' : 'Paused') : '',
    artist: music ? text(m.artist) : '',
    glow: look.glow === true,                                          // a calm light without music
    tint: /^#[0-9a-f]{6}$/i.test(look.tint || '') ? look.tint : '',    // instead of the cover's colours
  };
}
// The cover's bytes as base64, or '' when there is none to show.
function publicArt(media, open = false) {
  const m = media && media.active && (open || isMusic(media)) ? media : null;
  const hit = m && /^data:image\/(?:png|jpe?g|webp|bmp);base64,([A-Za-z0-9+/=]+)$/.exec(String(m.thumbnail || ''));
  return hit && hit[1].length < 4e6 ? hit[1] : '';
}

const COMMANDS = new Set(['playpause', 'next', 'previous', 'lights', 'screens', 'close', 'covered', 'locked', 'dark', 'woke']);

// deps: { colors() → { cover: whether the cover decides, follow, accent: the user's, room: the lights as hex or null }, getMedia(), ambientView(), media(action), ambient(name, mode), startHelper(attempt), onCovered(bool), lockedDark(bool), woke(), retryMs? }
// settings: lockPanel, offAfterMinutes (0 never), blackAfterSeconds: how long the
// other monitors rest on the lock screen before they go black (default 60, 0 never).
// `attempt` counts the starts since a panel last connected.
function createIdle(deps, settings = {}) {
  const own = { on: false, resident: settings.lockPanel === true, offAfter: Math.min(1440, Math.max(0, Math.round(Number(settings.offAfterMinutes) || 0))),
    darkAfter: Math.min(86400, Math.max(0, Math.round(Number(settings.blackAfterSeconds ?? 60) || 0))) };
  const clients = new Set();
  let lastState = '';
  let lastArt = null;
  let poll = null;
  let starting = 0;
  let tries = 0;
  let retry = null;
  let unlocked = false;
  let covered = false;
  let lastRoom = null;

  const send = (res, obj) => { try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch { clients.delete(res); } };
  async function refresh() {
    if (!clients.size) return;
    const media = await deps.getMedia().catch(() => null);
    const open = unlocked;   // read after the wait: it may have locked meanwhile
    const art = publicArt(media, open);
    if (art !== lastArt) { lastArt = art; for (const c of clients) send(c, { art, open }); }   // before the words it belongs to
    const c = colors(), led = c.cover && art !== '';
    const json = JSON.stringify(publicState(media, deps.ambientView(), own, open, { glow: c.follow && led, tint: led ? '' : c.accent }));
    if (json !== lastState) { lastState = json; for (const c of clients) send(c, JSON.parse(json)); }
    paint();
  }
  const colors = () => (deps.colors ? deps.colors() : {});
  // The lights' colours go out only while the panel shows them, so a hidden one sleeps on.
  function paint() {
    if (!covered) return;
    const c = colors(), room = (!(c.cover && lastArt) && c.room) || null;
    if (room !== lastRoom) { lastRoom = room; for (const c of clients) send(c, { room }); }
  }
  const wanted = () => own.resident || own.on || deps.ambientView().lightsOut !== 'off';
  function ensure() {
    if (wanted() && !clients.size && Date.now() - starting > 4000) {
      starting = Date.now();
      Promise.resolve(deps.startHelper(++tries)).catch(() => {});
      again();
    }
    refresh().catch(() => {});
  }
  // A start can fail without a word, and a resident panel can die. Gives up after five.
  function again() {
    clearTimeout(retry);
    if (tries >= 5) return;
    retry = setTimeout(ensure, deps.retryMs || 6000);
    if (retry.unref) retry.unref();
  }
  function change(mode) {
    tries = 0;
    own.on = mode === 'toggle' ? !own.on : mode === 'on';
    ensure();
    return { ok: true, on: own.on };
  }
  function attach(req, res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive' });
    clients.add(res);
    starting = 0;
    tries = 0;
    clearTimeout(retry);
    unlocked = false;
    lastState = ''; lastArt = null; lastRoom = null;   // a new panel gets everything
    refresh().catch(() => {});
    if (!poll) { poll = setInterval(() => { for (const c of clients) { try { c.write(':\n\n'); } catch { /* closing */ } } refresh().catch(() => {}); }, 2000); if (poll.unref) poll.unref(); }
    req.on('close', () => {
      clients.delete(res);
      if (clients.size) return;
      unlocked = false;
      covered = false;
      clearInterval(poll); poll = null;
      deps.onCovered(false);
      deps.lockedDark(false);
      if (!own.resident) own.on = false;
      if (wanted()) again();
    });
  }
  async function command(body) {
    const cmd = body && typeof body === 'object' ? body.cmd : '';
    if (!COMMANDS.has(cmd)) return { ok: false, error: 'unknown_command' };
    if (cmd === 'locked') {
      unlocked = body.on === false;
      lastState = ''; lastArt = null; lastRoom = null;   // the panel wiped what it had
      refresh().catch(() => {});
    } else if (cmd === 'covered') { covered = body.on === true; deps.onCovered(covered); paint(); }
    else if (cmd === 'woke') deps.woke();
    else if (cmd === 'dark') deps.lockedDark(body.on === true && clients.size > 0);
    else if (cmd === 'close') change('off');
    else if (cmd === 'lights') await deps.ambient('lightsOut', body.on === true ? 'off' : 'on');
    else if (cmd === 'screens') await deps.ambient('blackout', body.on === true ? 'off' : 'on');
    else { await deps.media(cmd); refresh().catch(() => {}); }
    return { ok: true };
  }
  return { attach, command, change, ensure, refresh, paint, covered: () => covered };
}

module.exports = { createIdle, publicState, publicArt };
