'use strict';
// Album art rules for the media tile, kept apart from server.js so they can be tested.

const words = value => String(value || '')
  .normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
  .match(/[\p{L}\p{N}]+/gu) || [];

// "Song (Movie: X) [Remix] - From Y" → the words of "Song".
function titleWords(value) {
  const bare = String(value || '').replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').split(/\s[-–—|]\s|\|/)[0];
  const out = words(bare);
  return out.length ? out : words(value);
}

const CREDIT_NOISE = new Set(['the', 'and', 'feat', 'ft', 'featuring', 'with', 'vs', 'topic', 'official', 'vevo', 'music', 'records', 'band']);

// Is this store result really the song that is playing? A search always returns
// its best guess, so an unchecked first hit puts a stranger's cover on the tile.
function isSameSong(track, result) {
  const wanted = titleWords(track.title).join(' ');
  const found = titleWords(result.trackName).join(' ');
  if (!wanted || wanted !== found) return false;
  const credited = new Set(words(result.artistName).filter(w => !CREDIT_NOISE.has(w)));
  return words(track.artist).some(w => !CREDIT_NOISE.has(w) && credited.has(w));
}

function pickArtworkUrl(results, track) {
  const hit = (Array.isArray(results) ? results : []).find(r => r && r.artworkUrl100 && isSameSong(track, r));
  return hit ? hit.artworkUrl100.replace('100x100bb', '600x600bb') : null;
}

// Broadcasts omit the heavy cover once clients hold it. "Hold it" means this exact
// image, not just this track: players often announce a song with the previous
// cover still attached and swap the right one in a moment later.
function createBroadcastTrimmer() {
  let lastKey = null;
  let lastThumb = null;
  return info => {
    if (!info) return info;
    if (!info.thumbnail) {
      if (!info.active) { lastKey = null; lastThumb = null; }
      return info;
    }
    const key = `${info.title || ''}|${info.artist || info.album || ''}`;
    if (key === lastKey && info.thumbnail === lastThumb) {
      const { thumbnail, ...rest } = info;
      return rest;
    }
    lastKey = key;
    lastThumb = info.thumbnail;
    return info;
  };
}

module.exports = { isSameSong, pickArtworkUrl, createBroadcastTrimmer };
