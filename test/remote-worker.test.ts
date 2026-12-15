import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fixtureProvider, type Sent } from './fixtures/rpc-provider.ts';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Children } from '../src/agents.ts';
import { profileSocket, readRuns } from '../src/files.ts';
import { Memory } from '../src/memory.ts';
import { PendingReports } from '../src/pending-reports.ts';
import { serveHome } from '../src/remote/home.ts';
import { receive, send, type Connect, type ToHome, type ToWorker } from '../src/remote/protocol.ts';
import { OFFLINE, serveWorker } from '../src/remote/worker.ts';
import { runTranscript } from '../src/transcript.ts';

async function until(check: () => unknown) {
  const deadline = Date.now() + 10_000;
  while (!check()) { if (Date.now() > deadline) throw new Error(`Timed out waiting for ${check}`); await delay(10); }
}

async function setup(t: TestContext, maxAgents = 4, groupReports = false) {
  const dir = mkdtempSync(join(tmpdir(), 'home-')), workspace = mkdtempSync(join(tmpdir(), 'worker-'));
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  const calls: Sent[] = [], release = new Map<string, () => void>();
  runtime.registerProvider('fixture', fixtureProvider(calls, request => {
    const task = request.split('Your task:\n').at(-1)!;
    if (task.startsWith('hold')) return new Promise<string>(resolve => release.set(task, () => resolve(`finished ${task}`)));
  }));
  const registry = new ModelRegistry(runtime), warnings: string[] = [], warn = (text: string) => warnings.push(text);
  const memory = new Memory(dir, async () => 'summary'), reports = new PendingReports(dir);
  memory.append('user', 'first frozen view');
  const home = new Children(memory, registry, () => ({ provider: 'fixture', model: 'fixture', thinking: 'off' }), () => '',
    async (text, options) => { reports.record(text, memory, options); }, warn, dir, { settings: () => ({ maxAgents, subagentLevels: 3, groupReports }) });
  const close = await serveHome(dir, home, () => true, warn, 500);
  const open = () => serveWorker(workspace, workspace, registry, warn, { noticeMs: maxAgents === 1 ? 60 : undefined });
  let worker = await open();
  const catalog = createConnection(profileSocket(dir, 'remote')), connects: string[] = [];
  receive<Connect>(catalog, frame => { connects.push(frame.machine); }, warn);
  send(catalog, { kind: 'machines', machines: ['lab'] });
  const bridge = (drop?: (frame: ToWorker | ToHome) => boolean) => {
    const a = createConnection(profileSocket(dir, 'remote')), b = createConnection(profileSocket(workspace, 'remote'));
    const disconnect = () => { a.destroy(); b.destroy(); };
    for (const pipe of [a, b]) pipe.on('close', disconnect).on('error', disconnect);
    send(a, { kind: 'link', machine: 'lab' });
    receive<ToWorker>(a, frame => { if (drop?.(frame)) disconnect(); else send(b, frame); }, warn);
    receive<ToHome>(b, frame => { if (drop?.(frame)) disconnect(); else send(a, frame); }, warn);
    return disconnect;
  };
  t.after(async () => {
    for (const done of release.values()) done();
    catalog.destroy(); await close(); await worker.close(); await home.close(); await memory.close();
    assert.deepEqual(warnings, []);
  });
  await until(() => home.remote?.machines.includes('lab'));
  const start = async (task: string) => (await home.start([{ task }], dir, undefined, undefined, undefined, 'lab')).slice(9, 17);
  return { dir, workspace, home, get children() { return worker.children; }, calls, release, bridge, start, connects, memory, reports,
    async restart() { await worker.close(); worker = await open(); } };
}

test('a lost spawn reply retries one opId; a lost event ACK replays one durable report after worker restart', async t => {
  const f = await setup(t);
  await assert.rejects(f.home.start([{ task: 'wrong' }], f.dir, undefined, undefined, undefined, 'missing'), /Unknown machine/);
  const ids: string[] = []; let dropped = false;
  f.bridge(frame => { if (frame.kind === 'request') ids.push(frame.opId); return dropped = frame.kind === 'reply'; });
  const started = f.start('hold one');
  await until(() => f.release.has('hold one') && dropped && f.connects.length);
  let lost = false;
  f.bridge(frame => { if (frame.kind === 'request') ids.push(frame.opId); return lost = frame.kind === 'ack'; });
  const id = await started;
  assert.equal(ids.length, 2); assert.equal(ids[0], ids[1]);
  assert.equal(f.calls.length, 1); assert.match(f.calls[0].messages.join(''), /first frozen view/);
  assert.equal(f.home.remoteActive, true);
  assert.equal(readRuns(f.dir)[0].machine, 'lab'); assert.equal(readRuns(f.dir)[0].id, id);
  assert.equal(readRuns(f.dir)[0].cwd, f.workspace);
  f.release.get('hold one')!();
  await until(() => lost && !f.children.active);
  assert.equal(f.reports.ready.length, 1);
  await f.restart(); f.bridge();
  await until(() => JSON.parse(readFileSync(join(f.workspace, 'outbox.json'), 'utf8')).ackedSeq === 1);
  assert.equal(f.reports.ready.length, 1); assert.match(f.reports.ready[0].text, /finished hold one/);
  assert.equal(f.home.remoteActive, false);
  f.memory.append('user', 'second frozen view'); await f.start('two');
  await until(() => f.reports.ready.length === 2);
  assert.match(f.calls.at(-1)!.messages.join(''), /second frozen view/);
});

test('offline parent notice, bounded tell retry, paged zoom, independent limits and stop/delete over a bridge', async t => {
  const f = await setup(t, 1);
  const disconnect = f.bridge();
  const id = await f.start('hold remote');
  await until(() => f.release.has('hold remote'));
  await assert.rejects(f.start('over'), /Profile limit/);
  assert.ok((await f.home.spawn([{ task: 'hold here' }], f.dir))[0]);
  const transcript = runTranscript(f.children.transcript(id)!);
  assert.deepEqual(await f.home.page(id, { offset: 2, limit: 8 }), { page: `${transcript.slice(2, 10)}\n[characters 2-10 of ${transcript.length}; go on with offset 10]` });
  disconnect();
  await until(() => f.children.history.records.get(id)?.guidance.some(g => g.text === OFFLINE));
  assert.equal(f.home.remoteActive, true);
  await assert.rejects(f.home.tell(id, 'not delivered'), /offline or unreachable/);
  const controller = new AbortController(), waiting = f.home.page(id, {}, controller.signal);
  controller.abort(); await assert.rejects(Promise.resolve(waiting), { name: 'AbortError' });
  const tell = f.home.tell(id, 'delivered once');
  await delay(20); f.bridge(); await tell;
  assert.deepEqual(f.children.history.records.get(id)?.guidance.map(g => g.text), [OFFLINE, 'delivered once']);
  await f.home.stop(id); await until(() => !f.home.remoteActive);
  assert.equal(f.home.history.records.get(id)?.state, 'stopped');
  await f.home.remove(id); assert.equal(f.home.history.records.has(id), false); assert.equal(f.children.history.records.has(id), false);
});

test('remote descendants and adopt stay on the worker, with changes projected to Home', async t => {
  const f = await setup(t);
  f.bridge(); const root = await f.start('hold parent');
  const [child] = await f.children.spawn([{ task: 'hold nested' }], f.workspace, undefined, root);
  const coordinator = (await f.children.start([{ task: 'hold coordinator' }], f.workspace, undefined, root, [child])).slice(9, 17);
  await until(() => f.home.history.records.get(child)?.parentId === coordinator);
  assert.equal(f.home.history.records.get(coordinator)?.parentId, root);
  assert.equal(f.home.history.records.get(child)?.depth, 3);
  await assert.rejects(f.children.start([{ task: 'too deep' }], f.workspace, undefined, child), /depth limit/);
  await assert.rejects(f.home.start([{ task: 'manage' }], f.dir, undefined, undefined, [child]), /runs on lab/);
  await f.home.stop(root); await until(() => !f.home.remoteActive);
  assert.equal(f.children.working.length, 0);
});

test('grouped worker results wait for siblings and survive a disconnected finish in spawn order', async t => {
  const f = await setup(t, 2, true);
  const disconnect = f.bridge();
  await f.home.start([{ task: 'hold first' }, { task: 'second' }], f.dir, undefined, undefined, undefined, 'lab');
  await until(() => f.children.working.length === 1 && f.release.has('hold first'));
  assert.equal(f.reports.length, 0);
  disconnect(); f.release.get('hold first')!();
  await until(() => !f.children.active);
  f.bridge(); await until(() => f.reports.length === 1);
  assert.match(f.reports.ready[0].text, /finished hold first.*second/s);
  assert.equal(f.reports.ready[0].count, 2);
});
