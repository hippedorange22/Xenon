// This fork must never check for, download or apply releases of the original project.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import PresetShare from '../js/preset-share.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const SOURCES = [
  'server/server.js', 'server/js/update.js', 'server/js/native-bridge.js', 'server/js/settings.js',
  'server/install.ps1', 'server/install-native.ps1', 'server/helper-update.ps1',
  'apps/native/src-tauri/windows/xenon-bootstrap.ps1', 'apps/native/src-tauri/windows/hooks.nsh',
  'apps/native/src-tauri/tauri.conf.json', 'apps/native/src-tauri/src/lib.rs',
];

test('no shipped script fetches releases or source from the original project', () => {
  const upstream = /(api\.github\.com\/repos|github\.com|raw\.githubusercontent\.com)\/marcimastro98\/Xenon\/(releases|archive|main|zipball|tarball)/i;
  const repoVar = /(repo\w*)\s*=\s*['"]marcimastro98\/Xenon['"]/i;
  for (const rel of SOURCES) {
    const text = read(rel);
    assert.doesNotMatch(text, upstream, rel);
    assert.doesNotMatch(text, repoVar, rel);
  }
});

test('the self-update modules are gone', () => {
  for (const rel of ['server/self-update.js', 'server/helper-update.js', 'server/update-apply.ps1']) {
    assert.equal(existsSync(join(ROOT, rel)), false, rel);
  }
});

test('the dashboard update script makes no request', () => {
  assert.doesNotMatch(read('server/js/update.js'), /fetch\(|XMLHttpRequest|window\.open|location/);
  assert.doesNotMatch(read('server/index.html'), /checkForUpdatesNow|settings-update-/);
});

test('the desktop app has its own identity and no updater', () => {
  const conf = JSON.parse(read('apps/native/src-tauri/tauri.conf.json'));
  assert.equal(conf.identifier, 'com.hippedorange22.xenon.personal');
  assert.equal(conf.productName, 'Xenon Personal Build');
  assert.equal(conf.plugins?.updater, undefined);
  assert.equal(conf.bundle.createUpdaterArtifacts, false);
  assert.doesNotMatch(read('apps/native/src-tauri/Cargo.toml'), /updater/);
  assert.doesNotMatch(read('apps/native/src-tauri/Cargo.lock'), /tauri-plugin-updater/);
});

test('no community, store, supporter or donation service is reachable from the app', () => {
  const services = /xenon-app\.com|workers\.dev|discord\.gg|buymeacoffee|marcimastro98\.github\.io|api\/community|CommunityGallery|CatalogDrop|marketplace_/i;
  const files = ['widget', 'apps/native/splash', 'server/js', 'server'].flatMap((dir) =>
    readdirSync(join(ROOT, dir), { withFileTypes: true })
      .filter((d) => d.isFile() && /\.(js|html|json|ps1|vbs)$/.test(d.name))
      .map((d) => dir + '/' + d.name));
  assert.ok(files.length > 50);
  for (const rel of files) assert.doesNotMatch(read(rel), services, rel);
});

test('Settings keep a visible credit to the original author', () => {
  assert.match(read('server/index.html'), /settings-nav-credit"[^>]*>[^<]*Marcello Mastroeni \(marcimastro98\)/);
});

test('supporter-locked codes are refused, not unlocked', () => {
  const remote = JSON.stringify({ xenonLocked: 2, kind: 'theme', name: 'x', enc: { iv: 'AA', ct: 'AA' }, redeem: { entryId: 'x' } });
  assert.equal(PresetShare.peekLocked(remote), null);
  assert.equal(PresetShare.decodePreset(remote), null);
});
