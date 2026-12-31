import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../js/network.js', import.meta.url), 'utf8');
const ctx = vm.createContext({});
vm.runInContext(src + '\nthis.sum = sumUsage;', ctx);
const day = (date, n) => ({ date, rx: n, tx: 0 });
// Thu 31 Dec 2026
const days = [day('2026-11-30', 1000), day('2026-12-01', 1), day('2026-12-27', 10), day('2026-12-28', 100), { date: '2026-12-31', rx: 3, tx: 4 }];
const now = new Date(2026, 11, 31, 14, 0);

test('usage covers the calendar day, week and month, both directions', () => {
  assert.equal(ctx.sum(days, 'day', now, 1), 7);
  assert.equal(ctx.sum(days, 'week', now, 1), 107);      // from Monday 28
  assert.equal(ctx.sum(days, 'week', now, 0), 117);      // from Sunday 27
  assert.equal(ctx.sum(days, 'month', now, 1), 118);
});

test('a week can reach into the previous month and year', () => {
  assert.equal(ctx.sum(days, 'week', new Date(2027, 0, 1), 1), 107);
  assert.equal(ctx.sum(days, 'month', new Date(2027, 0, 1), 1), 0);
});
