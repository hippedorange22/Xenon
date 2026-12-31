import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../js/network.js', import.meta.url), 'utf8');
const ctx = vm.createContext({});
vm.runInContext(src + '\nthis.paths = netGraphPaths; this.N = NET_GRAPH_POINTS;', ctx);

test('the network graph ends at the right edge and stays inside its box', () => {
  assert.deepEqual({ ...ctx.paths([5], 10) }, { line: '', area: '' });
  const full = Array.from({ length: ctx.N }, (_, i) => i * 100);
  const { line, area } = ctx.paths(full, 1000);   // most readings are above the maximum
  const pts = line.slice(1).split('L').map(p => p.split(' ').map(Number));
  assert.equal(pts.length, ctx.N);
  assert.equal(Math.abs(pts[0][0]), 0);
  assert.equal(pts.at(-1)[0], 100);
  assert.ok(pts.every(([, y]) => y >= 2 && y <= 39));
  assert.ok(area.endsWith('Z'));
  assert.equal(ctx.paths([0, 0], 1000).line, 'M97.4 39.0L100.0 39.0');
});
