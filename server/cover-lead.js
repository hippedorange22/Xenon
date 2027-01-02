'use strict';
// Whether the song's cover decides the colours, for the dashboard, Idle mode and the
// lock screen alike. It does while a song plays and for three minutes after it pauses.
// Then the room's lights take over, or the user's own accent. One timeout, no polling.

const HOLD_MS = 3 * 60 * 1000;

// deps: { onChange(leads), setTimeout?, clearTimeout? }
function createCoverLead(deps) {
  const start = deps.setTimeout || setTimeout, stop = deps.clearTimeout || clearTimeout;
  let leads = false;
  let song = null;      // the paused song the timer belongs to
  let timer = null;

  function set(value) { if (value !== leads) { leads = value; deps.onChange(leads); } }
  function rest() { stop(timer); timer = null; song = null; }
  function update(media) {
    if (!media || !media.active) { rest(); set(false); return; }   // the player is closed
    if (media.playbackStatus === 'Playing') { rest(); set(true); return; }
    const key = [media.source, media.title, media.artist].join('\n');
    if (key === song) return;
    rest();
    song = key;
    timer = start(() => { timer = null; set(false); }, HOLD_MS);
    if (timer && timer.unref) timer.unref();
    set(true);
  }
  return { update, leads: () => leads };
}

module.exports = { createCoverLead, HOLD_MS };
