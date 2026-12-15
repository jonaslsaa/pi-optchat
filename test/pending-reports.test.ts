import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Memory } from '../src/memory.ts';
import { PendingReports } from '../src/pending-reports.ts';
import { reportReceipt } from '../src/transcript.ts';
import { removeDir } from './support.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-reports-')), file = join(dir, 'pending-reports.json');
  const memory = new Memory(dir, async () => 'summary');
  t.after(async () => { await memory.close(); removeDir(dir); });
  const saved = (): unknown => JSON.parse(readFileSync(file, 'utf8'));
  const open = () => {
    const reports = new PendingReports(dir);
    reports.recover(memory);
    return reports;
  };
  return { memory, file, saved, open };
}

test('recovery keeps quiet starts and partial groups, not Pi queue state or reports logged before the crash', t => {
  const { memory, saved, open } = fixture(t);
  const reports = open();
  const start = reports.record('window started', memory, { quiet: true });
  assert.ok(start);
  start.steered = true;
  reports.hold('group', ['one']);
  reports.record('logged', memory);
  reports.hold('group', ['one', 'two']);
  memory.append('work', 'logged', undefined, reportReceipt('logged')); // crash before acknowledgement
  assert.deepEqual(saved(), [{ text: 'window started', quiet: true }, { text: 'logged' }, { text: 'one\n\ntwo', count: 2, batch: 'group' }]);
  const recovered = open();
  assert.deepEqual(recovered.ready.map(r => r.text), ['window started', 'one\n\ntwo']);
  assert.ok(recovered.isQuiet('window started'));
  assert.equal(recovered.ready[0].steered, undefined);
  assert.deepEqual(saved(), [{ text: 'window started', quiet: true }, { text: 'one\n\ntwo', count: 2 }]);
});

test('a batch hold survives a matching acknowledgement and clears independently of other holds', t => {
  const { memory, saved, open } = fixture(t);
  const reports = open();
  reports.hold('a', ['done']);
  reports.hold('b', ['waiting']);
  assert.equal(reports.length, 2, 'holds still block import');
  assert.deepEqual(reports.ready, []);
  assert.equal(reports.record('done', memory, { once: true }), undefined);
  reports.record('done', memory);
  reports.acknowledge('done');
  assert.deepEqual(reports.ready, []);
  assert.equal(reports.receiptFor('done', memory, [reportReceipt('done')]), undefined, 'the held copy is not a second delivery');
  reports.hold('b', []);
  assert.deepEqual(saved(), [{ text: 'done', count: 1, batch: 'a' }]);
  reports.hold('a', []);
  assert.deepEqual(saved(), []);
});

test('a retried steer is suppressed but distinct reports with identical text are acknowledged one at a time', t => {
  const { memory, saved, open } = fixture(t);
  const reports = open(), receipt = reportReceipt('done');
  reports.record('done', memory, { once: true });
  assert.equal(reports.record('done', memory, { once: true }), undefined);
  assert.equal(reports.receiptFor('done', memory, [undefined, reportReceipt('other')]), receipt);
  assert.equal(reports.receiptFor('done', memory, [receipt]), undefined);
  reports.record('done', memory, { count: 2 });
  assert.equal(reports.receiptFor('done', memory, [receipt]), receipt);
  assert.equal(reports.receiptFor('done', memory, [receipt, receipt]), undefined);
  memory.append('work', 'done', undefined, receipt);
  reports.acknowledge('done');
  assert.deepEqual(saved(), [{ text: 'done', count: 2 }]);
  assert.equal(reports.receiptFor('done', memory, []), receipt);
  reports.acknowledge('done');
  assert.equal(reports.receiptFor('done', memory, []), undefined);
  assert.equal(reports.record('done', memory, { once: true }), undefined);
  assert.deepEqual(saved(), []);
});

test('old string journals recover by receipt, not by matching text in memory', t => {
  const { memory, file, saved, open } = fixture(t);
  memory.append('user', 'keep');
  memory.append('work', 'logged', undefined, reportReceipt('logged'));
  writeFileSync(file, JSON.stringify(['keep', 'logged', { text: 'newer', quiet: false }]));
  const reports = open();
  assert.deepEqual(saved(), [{ text: 'keep' }, { text: 'newer', quiet: false }]);
  assert.equal(reports.receiptFor('not journaled', memory, []), reportReceipt('not journaled'));
});

test('broken JSON and malformed entries fail without overwriting the journal', t => {
  const { file, open } = fixture(t);
  for (const entry of [null, {}, { text: 1 }, { text: 'bad', count: '2' }, { text: 'bad', quiet: 1 }]) {
    const raw = JSON.stringify(['ok', entry]);
    writeFileSync(file, raw);
    assert.throws(open, /Invalid pending report journal/);
    assert.equal(readFileSync(file, 'utf8'), raw);
  }
  writeFileSync(file, '{}');
  assert.throws(open, /Invalid pending report journal/);
  writeFileSync(file, '[');
  assert.throws(open, SyntaxError);
  assert.equal(readFileSync(file, 'utf8'), '[');
});
