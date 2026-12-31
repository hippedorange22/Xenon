import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
const { createAudioLevels } = createRequire(import.meta.url)('../audio-levels.js');

const HEX = 'a0'.repeat(24);
function rig(opts) {
  const procs = [];
  const spawnImpl = () => {
    const p = new EventEmitter();
    p.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
    p.stderr = new EventEmitter();
    p.stdin = Object.assign(new EventEmitter(), { end() { p.ended = true; } });
    procs.push(p); return p;
  };
  const connect = () => {
    const req = new EventEmitter();
    const res = { out: '', writableLength: 0, writeHead(c) { this.code = c; }, write(s) { this.out += s; }, end() { this.closed = true; } };
    return { req, res, ok: levels.subscribe(req, res) };
  };
  const levels = createAudioLevels({ helperExe: 'x', spawnImpl, graceMs: 5, ...opts });
  return { levels, procs, connect };
}
const wait = (ms) => new Promise(r => setTimeout(r, ms));

test('one helper serves every screen and stops after the last one leaves', async () => {
  const { levels, procs, connect } = rig();
  const a = connect(), b = connect();
  assert.equal(procs.length, 1);
  procs[0].stdout.emit('data', HEX.slice(0, 10));
  procs[0].stdout.emit('data', HEX.slice(10) + '\nrubbish\n');
  assert.ok(a.res.out.endsWith('data:' + HEX + '\n\n') && b.res.out === a.res.out);
  a.req.emit('close'); await wait(15);
  assert.equal(levels.running(), true);
  b.req.emit('close'); await wait(15);
  assert.equal(levels.running(), false);
  assert.equal(procs[0].ended, true);
});

test('a quick reconnect keeps the helper', async () => {
  const { procs, connect } = rig({ graceMs: 20 });
  connect().req.emit('close'); connect(); await wait(35);
  assert.equal(procs.length, 1);
  assert.ok(!procs[0].ended);
});

test('a helper that never speaks is not started again straight away', () => {
  const { procs, connect } = rig();
  const a = connect();
  procs[0].emit('exit', 2);
  assert.equal(a.res.closed, true);
  assert.equal(connect().ok, false);
  assert.equal(procs.length, 1);
});

test('a screen that cannot keep up skips frames instead of queueing them', () => {
  const { procs, connect } = rig();
  const a = connect(); a.res.writableLength = 9000;
  const before = a.res.out;
  procs[0].stdout.emit('data', HEX + '\n');
  assert.equal(a.res.out, before);
});
