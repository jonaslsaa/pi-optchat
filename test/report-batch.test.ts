import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ReportBatch } from '../src/report-batch.ts';

test('a batch snapshots spawn order and the journal key, not completion order', () => {
  const ids = ['a', 'b', 'c'];
  const batch = new ReportBatch(ids);
  ids.shift(); // Reusing the launch list must not change the journal key or the slots.
  const c = { id: 'c', text: 'Done' }, a = { id: 'a', text: 'Paused' }, b = { id: 'b', text: 'Done' };
  const partial = batch.collect(c);
  assert.deepEqual(partial, { ready: false, reports: [c] });
  assert.deepEqual(batch.collect(a), { ready: false, reports: [a, c] });
  assert.deepEqual(batch.collect(b), { ready: true, reports: [a, b, c] });
  assert.equal(batch.key, 'a');
});
