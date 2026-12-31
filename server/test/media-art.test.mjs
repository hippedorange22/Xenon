import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isSameSong, pickArtworkUrl, createBroadcastTrimmer } = require('../media-art.js');

test('a cover that arrives late for the same track is sent again', () => {
  const trim = createBroadcastTrimmer();
  const song = { active: true, title: 'B', artist: 'X' };
  assert.equal(trim({ ...song, thumbnail: 'old' }).thumbnail, 'old');
  assert.equal('thumbnail' in trim({ ...song, thumbnail: 'old' }), false);
  assert.equal(trim({ ...song, thumbnail: 'right' }).thumbnail, 'right');
  assert.equal('thumbnail' in trim({ ...song, thumbnail: 'right' }), false);
});

test('a new track with the same cover still carries it', () => {
  const trim = createBroadcastTrimmer();
  trim({ active: true, title: 'A', artist: 'X', thumbnail: 'album' });
  assert.equal(trim({ active: true, title: 'B', artist: 'X', thumbnail: 'album' }).thumbnail, 'album');
});

test('store results are matched on title and artist', () => {
  const track = { title: 'Aavan Jaavan (Movie: WAR 2)', artist: 'Pritam, Arijit Singh, Nikhita Gandhi' };
  assert.ok(isSameSong(track, { trackName: 'Aavan Jaavan (From "War 2")', artistName: 'Pritam & Arijit Singh' }));
  assert.ok(!isSameSong(track, { trackName: 'Aavan Jaavan', artistName: 'Someone Else' }));
  assert.ok(!isSameSong(track, { trackName: 'Kesariya', artistName: 'Pritam & Arijit Singh' }));
  assert.ok(isSameSong({ title: 'Déjà Vu', artist: 'Beyoncé' }, { trackName: 'Deja Vu', artistName: 'Beyonce' }));
  assert.ok(isSameSong({ title: '夜に駆ける', artist: 'YOASOBI' }, { trackName: '夜に駆ける', artistName: 'YOASOBI' }));
});

test('no matching result means no cover rather than a wrong one', () => {
  const track = { title: 'The Pookoo', artist: 'Siddhartha Khosla' };
  const wrong = { trackName: 'Pookie', artistName: 'Aya Nakamura', artworkUrl100: 'https://x/100x100bb.jpg' };
  const right = { trackName: 'The Pookoo', artistName: 'Siddhartha Khosla', artworkUrl100: 'https://y/100x100bb.jpg' };
  assert.equal(pickArtworkUrl([wrong], track), null);
  assert.equal(pickArtworkUrl([wrong, right], track), 'https://y/600x600bb.jpg');
  assert.equal(pickArtworkUrl(undefined, track), null);
});
