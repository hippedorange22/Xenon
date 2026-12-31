import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const yt = require('../ytmusic.js');
const { ytmLayoutFor, ytmLineAt } = require('../js/youtube-music-widget.js');

const A = 'aaaaaaaaaaa', B = 'bbbbbbbbbbb', C = 'ccccccccccc';
const col = (runs) => ({ musicResponsiveListItemFlexColumnRenderer: { text: { runs } } });
const row = (videoId, title, artist, time) => ({ musicResponsiveListItemRenderer: {
  flexColumns: [col([{ text: title }]), col([
    { text: artist, navigationEndpoint: { browseEndpoint: { browseId: 'UCx' } } }, { text: ' • ' }, { text: 'Album' }, { text: ' • ' }, { text: time }])],
  playlistItemData: { videoId },
} });
const queued = (videoId, title, selected) => ({ playlistPanelVideoRenderer: {
  title: { runs: [{ text: title }] }, longBylineText: { runs: [{ text: 'Artist' }, { text: ' • ' }, { text: 'Album' }] },
  lengthText: { runs: [{ text: '3:05' }] }, selected, navigationEndpoint: { watchEndpoint: { videoId } },
} });
const NEXT = {
  tabs: [{ tabRenderer: { endpoint: { browseEndpoint: { browseId: 'MPLYt_1' } } } }, { tabRenderer: { endpoint: { browseEndpoint: { browseId: 'MPTRt_1' } } } }],
  playlistPanelRenderer: { contents: [queued(A, 'Song', true), { playlistPanelVideoWrapperRenderer: { primaryRenderer: queued(B, 'Second', false) } }] },
};
const TIMED = { timedLyricsModel: { lyricsData: { sourceMessage: 'Source: X', timedLyricsData: [{ lyricLine: 'la', cueRange: { startTimeMilliseconds: '1500' } }] } } };

function provider(extra = {}) {
  const calls = [], opened = [];
  let clock = 1e12;
  const p = yt.createYtMusic({
    now: () => clock,
    fetch: async (url, init) => {
      const body = JSON.parse(init.body), name = url.match(/v1\/(\w+)/)[1];
      calls.push(name);
      const data = name === 'search' ? { x: [row(C, 'Other', 'Artist', '3:00'), row(A, 'Song', 'Artist', '3:05')] }
        : name === 'next' ? NEXT : body.context.client.clientName === 'ANDROID_MUSIC' ? TIMED : {};
      return { ok: true, json: async () => data };
    },
    openExternal: async (u) => { opened.push(u); },
    ...extra,
  });
  return { p, calls, opened, advance: (ms) => { clock += ms; } };
}

test('a match needs the same title and artist', () => {
  const songs = yt.parseSearch([row(A, 'Blinding Lights', 'The Weeknd', '3:22'), row(B, 'Blinding Lights', 'Cover Band', '3:20')]);
  assert.equal(songs[0].duration, 202);
  assert.equal(yt.pickMatch(songs, { title: 'Blinding Lights', artist: 'The Weeknd', duration: 202 }).videoId, A);
  assert.equal(yt.pickMatch(songs, { title: 'The Weeknd - Blinding Lights (Official Video)', artist: 'TheWeekndVEVO', duration: 260 }).videoId, A);
  assert.equal(yt.pickMatch(songs, { title: 'Blinding Lights', artist: 'Someone Else', duration: 202 }), null);
  assert.equal(yt.pickMatch(songs, { title: 'My holiday video', artist: 'The Weeknd', duration: 202 }), null);
});

test('titles in other scripts still compare', () => {
  assert.ok(yt.sameTitle('夜に駆ける', '夜に駆ける'));
  assert.ok(!yt.sameTitle('夜に駆ける', '群青'));
  assert.ok(yt.sameTitle('Déjà Vu', 'Deja vu'));
});

test('track gives the queue after the playing song, and lookups are shared', async () => {
  const { p, calls } = provider();
  const want = { title: 'Song', artist: 'Artist', duration: 185 };
  const [r] = await Promise.all([p.track(want), p.track(want)]);
  assert.equal(r.videoId, A);
  assert.deepEqual(r.queue.map(q => [q.videoId, q.artist, q.duration]), [[B, 'Artist', 185]]);
  assert.equal(r.queueSource, 'mix');
  assert.ok(r.hasLyrics && r.hasRelated);
  assert.deepEqual(calls, ['search', 'next']);
  assert.deepEqual((await p.lyrics(A)).lines, [{ t: 1.5, text: 'la' }]);
});

test('a failed lookup is retried, not remembered', async () => {
  let down = true;
  const { p } = provider({ fetch: async () => { if (down) throw new Error('offline'); return { ok: true, json: async () => ({}) }; } });
  await assert.rejects(p.lyrics(A));
  down = false;
  assert.equal(await p.lyrics(A), null);
});

test('plain lyrics and empty answers', () => {
  const r = yt.parseLyrics({ musicDescriptionShelfRenderer: { description: { runs: [{ text: 'one\r\n\r\ntwo' }] }, footer: { runs: [{ text: 'Source' }] } } });
  assert.deepEqual([r.synced, r.lines.map(l => l.text)], [false, ['one', '', 'two']]);
  assert.equal(yt.parseLyrics({}), null);
  assert.deepEqual(yt.parseNext({}).queue, []);
  assert.deepEqual(yt.parseRelated({}), []);
});

test('the companion supplies the real queue and receives one command', async () => {
  const seen = [];
  const { p, opened, advance } = provider({ onQueue: (q) => seen.push(q) });
  const body = { sig: 's1', current: { index: 3, title: 'Song', artist: 'Artist', videoId: A }, queue: [{ index: 4, title: 'Real next', artist: 'Z', duration: '1:00' }] };
  assert.equal(p.report({ sig: 's1' }).need, true);
  assert.equal(p.report(body).need, false);
  assert.equal(seen.length, 1);
  const r = await p.track({ title: 'Song', artist: 'Artist', duration: 185 });
  assert.deepEqual([r.queueSource, r.queue[0].title, r.queue[0].index], ['tab', 'Real next', 4]);
  assert.deepEqual(await p.play({ index: 4, title: 'Real next' }), { ok: true, via: 'tab' });
  assert.equal(p.report({ sig: 's1' }).command.index, 4);
  assert.equal(p.report({ sig: 's1' }).command, null);
  // Tab closed: back to the browser.
  advance(60000);
  assert.deepEqual(await p.play({ videoId: B }), { ok: true, via: 'browser' });
  assert.deepEqual(opened, ['https://music.youtube.com/watch?v=' + B]);
});

test('only known ids become addresses, and reports are bounded', async () => {
  assert.equal(yt.targetUrl({ videoId: 'x&evil=1' }), '');
  assert.equal(yt.targetUrl({ browseId: '../../evil' }), '');
  assert.equal(yt.targetUrl({ browseId: 'VLPLabc' }), 'https://music.youtube.com/playlist?list=PLabc');
  assert.equal((await provider().p.play({ url: 'https://evil.example' })).ok, false);
  const n = yt.normalizeReport({ current: { title: 'a'.repeat(900), art: 'https://evil.example/x.png' }, queue: Array(500).fill({ title: 'q' }) });
  assert.deepEqual([n.current.title.length, n.current.art, n.queue.length], [200, '', 60]);
});

test('only YouTube Music and script managers may report as the companion', () => {
  for (const o of [undefined, 'https://music.youtube.com', 'moz-extension://0a1b-2c']) assert.ok(yt.companionOriginOk(o), String(o));
  for (const o of ['null', 'https://evil.example', 'https://music.youtube.com.evil.example', 'http://music.youtube.com']) assert.ok(!yt.companionOriginOk(o), o);
});

test('the arrangement follows the tile size', () => {
  const at = { mini: [[160, 160], [400, 150], [900, 200]], tabs: [[400, 312], [300, 235], [300, 400]], stack: [[400, 700], [380, 441]], split: [[640, 300], [536, 440], [800, 470]], triple: [[1200, 470], [1900, 470]] };
  for (const mode in at) for (const [w, h] of at[mode]) assert.equal(ytmLayoutFor(w, h), mode, `${w}x${h}`);
});

test('the sung line', () => {
  const lines = [{ t: 2 }, { t: 5 }, { t: 9 }];
  assert.deepEqual([0, 2, 6, 99].map(p => ytmLineAt(lines, p)), [-1, 0, 1, 2]);
});

test('a queue report that arrives during the lookup is used', async () => {
  const { p } = provider();
  const pending = p.track({ title: 'Song', artist: 'Artist', duration: 185 });
  p.report({ sig: 's', current: { title: 'Song', videoId: A }, queue: [{ index: 1, title: 'Next', videoId: B }] });
  const r = await pending;
  assert.equal(r.queueSource, 'tab');
  assert.equal(r.queue[0].art, `https://i.ytimg.com/vi/${B}/mqdefault.jpg`);
});
