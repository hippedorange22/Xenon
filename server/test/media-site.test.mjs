import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createMediaSite, readTitles } = require('../media-site.js');

const FIREFOX = '308046B0AF4A39CB';
const settle = () => new Promise(r => setImmediate(r));

function rig(titles = [], app = 'firefox') {
  const r = { clock: 0, looks: 0, changes: 0, confirmed: '', titles };
  r.site = createMediaSite({
    now: () => r.clock,
    listWindows: async () => { r.looks++; if (!r.titles) throw new Error('x'); return r.titles.map(title => ({ app, title })); },
    confirmed: t => t === r.confirmed,
    onChange: () => { r.changes++; },
  });
  r.see = (title, more = {}) => r.site.annotate({ active: true, source: FIREFOX, title, playbackStatus: 'Playing', sessions: [{ source: FIREFOX, title }], ...more });
  r.settled = async (title, more) => { r.see(title, more); await settle(); return r.see(title, more); };
  return r;
}

test('window titles tell YouTube Music from pages that only mention it', () => {
  const ytm = (title, ...w) => readTitles(w, title).ytm;
  assert.equal(ytm('TV Burn', 'TV Burn | YouTube Music — Mozilla Firefox'), true);
  assert.equal(ytm('TV Burn', 'TV Burn - YouTube Music and 3 more pages - Personal - Microsoft\u200b Edge'), true);
  assert.equal(ytm('TV Burn', 'YouTube Music — Mozilla Firefox'), true);
  assert.equal(ytm('A clip', '(2) A clip - YouTube — Mozilla Firefox'), false);
  assert.equal(ytm('A clip', 'A clip - YouTube — Mozilla Firefox', 'YouTube Music — Mozilla Firefox'), false);
  assert.equal(ytm('Best YouTube Music 2026', 'Best YouTube Music 2026 - YouTube — Mozilla Firefox'), false);
  assert.equal(ytm('A clip', 'Inbox — Mozilla Firefox'), null);
  assert.equal(ytm('', 'Inbox — Mozilla Firefox'), null);
});

test('stays on YouTube Music in a background tab, and leaves for a video', async () => {
  const r = rig(['One | YouTube Music — Mozilla Firefox']);
  assert.equal(r.see('One').site, '');
  await settle();
  const one = r.see('One');
  assert.deepEqual([one.site, one.siteChecked, one.sessions[0].site], ['youtubemusic', true, 'youtubemusic']);
  assert.equal(r.changes, 1);

  r.titles = ['News — Mozilla Firefox'];
  const next = r.see('Two');
  assert.deepEqual([next.site, next.siteChecked], ['youtubemusic', false], 'not looked up before it is settled');
  await settle();
  assert.deepEqual([r.see('Two').site, r.see('Two').siteChecked], ['youtubemusic', true]);
  assert.equal(r.see('Two', { playbackStatus: 'Paused' }).site, 'youtubemusic');

  r.titles = ['A clip - YouTube — Mozilla Firefox'];
  assert.equal((await r.settled('A clip')).site, '');
});

test('forgets a browser whose session ended', async () => {
  const r = rig(['One | YouTube Music — Mozilla Firefox']);
  assert.equal((await r.settled('One')).site, 'youtubemusic');
  r.site.annotate({ active: false, source: '', title: '', sessions: [] });
  r.titles = ['Inbox — Mozilla Firefox'];
  assert.equal((await r.settled('Stream')).site, '');
});

test('looks once when certain, and ever less often when not', async () => {
  const r = rig(['One | YouTube Music — Mozilla Firefox']);
  for (let i = 0; i < 60; i++) { await r.settled('One'); r.clock += 2000; }
  assert.equal(r.looks, 1);
  r.titles = ['Inbox — Mozilla Firefox'];
  for (let i = 0; i < 60; i++) { await r.settled('Two'); r.clock += 2000; }
  assert.equal(r.looks, 1 + 4);
  const before = r.looks;
  await r.settled('Two', { playbackStatus: 'Paused' });
  r.clock += 600000;
  await r.settled('Two', { playbackStatus: 'Paused' });
  assert.equal(r.looks, before, 'nothing to look for while paused');
});

test('other browsers, other apps and the installed app', async () => {
  const r = rig(['One | YouTube Music - Google Chrome'], 'chrome');
  assert.equal((await r.settled('One')).site, '', 'a Chrome window says nothing about Firefox');
  const looks = r.looks;
  assert.equal(r.see('One', { source: 'Spotify.exe', sessions: [] }).site, '');
  assert.equal(r.looks, looks);
  const own = r.see('One', { source: 'Chrome._crx_cinhimbnkkaeohfgghhklpknlkffjgod', sessions: [] });
  assert.deepEqual([own.site, own.siteChecked], ['youtubemusic', true]);
});

test('the companion script settles it, and a failed look keeps the last answer', async () => {
  const r = rig(['Inbox — Mozilla Firefox']);
  r.confirmed = 'One';
  assert.deepEqual([r.see('One').site, r.see('One').siteChecked, r.looks], ['youtubemusic', true, 0]);
  r.titles = null;
  assert.equal((await r.settled('Two')).site, 'youtubemusic');
});
