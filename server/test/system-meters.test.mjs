import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../js/system.js', import.meta.url), 'utf8');
const ctx = vm.createContext({ localStorage: { getItem: () => null } });
vm.runInContext(src, ctx);
const GB = 2 ** 30;

test('drive meters skip tiny partitions and flag drives that are nearly full', () => {
  const out = ctx.meterDrives([
    { drive: 'C:', total: 930 * GB, free: 19 * GB, percent: 98 },
    { drive: 'D:', total: 0.1 * GB, free: 0.06 * GB, percent: 35 },
    { drive: 'E:', total: 97 * GB, free: 22 * GB, percent: 77 },
    { drive: 'F:', total: 834 * GB, free: 70 * GB, percent: 92 },
  ]);
  assert.deepEqual([...out].map(d => [d.name, d.level]), [['C:', 'hot'], ['E:', ''], ['F:', 'warm']]);
});

test('no drives is an empty list, and at most four are shown', () => {
  assert.equal(ctx.meterDrives(undefined).length, 0);
  assert.equal(ctx.meterDrives(Array.from({ length: 7 }, () => ({ drive: 'X:', total: 10 * GB, free: GB, percent: 90 }))).length, 4);
});
