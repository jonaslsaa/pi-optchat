import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { hostname, tmpdir } from 'node:os';
import { createAssistantMessageEventStream, type AssistantMessage, type Context } from '@earendil-works/pi-ai';
import { AgentSessionRuntime, createAgentSession, DefaultResourceLoader, ModelRegistry, ModelRuntime, SessionManager, SettingsManager, type AgentSession, type CreateAgentSessionRuntimeFactory, type ExtensionAPI, type ExtensionCommandContext, type ExtensionUIContext } from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { createProfile, lastProfile, loadConfig, memoryDirectory, profilePath, profileOwner, saveConfig } from '../src/profiles.ts';
import { Children } from '../src/agents.ts';
import { Memory } from '../src/memory.ts';
import { pendingImport, prepareImport, runImport } from '../src/import/job.ts';
import { checkProjectIdentity, createProjectProfile, discoverProjectProfile, parseProfileBinding, profileBinding, resolveProfile } from '../src/project-profiles.ts';
import { readDefaultProfile, saveDefaultProfile } from '../src/profile-picker.ts';
import { openRemoteWindow, ROLE_STATUS, type Role } from '../src/rpc-window.ts';
import { FileStore } from '../src/store.ts';
import { Inbox } from '../src/inbox.ts';
import { PendingReports } from '../src/pending-reports.ts';
import { noteLimits } from '../src/limits.ts';
import { WINDOW_TYPE } from '../src/transcript.ts';
import { readRuns } from '../src/run-record.ts';
import { queuedWindows, queueWindow, RunHistory } from '../src/runs.ts';
import { joinHeadless } from '../src/window-bridge.ts';
import { connectWindow } from '../src/window-client.ts';
import { emptyUsage } from '../src/usage.ts';
import { profilePickerUI, removeDir } from './support.ts';

const root = mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'oc-project-'));
const oldHome = process.env.OPTCHAT_HOME;
process.env.OPTCHAT_HOME = join(root, 'home');
after(() => { if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome; removeDir(root); });
const sandbox = () => mkdtempSync(join(root, 's-'));
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
const repository = () => { const dir = sandbox(); git(dir, 'init', '-q', '-b', 'main'); return dir; };
const bindings = (manager: SessionManager) => manager.getEntries().flatMap(e => e.type === 'custom' && e.customType === 'optchat.profile' ? [e.data] : []);
const fixture = { provider: 'fixture', model: 'fixture', thinking: 'off' } as const;
function project(cwd: string) {
  const ref = createProjectProfile(cwd);
  saveConfig(ref.dir, { ...loadConfig(ref.dir), compactor: fixture, subagent: fixture });
  return ref;
}
function global(name: string) {
  createProfile(name); const dir = profilePath(name);
  saveConfig(dir, { ...loadConfig(dir), compactor: fixture, subagent: fixture });
}
async function start(dir: string, options: {
  mode?: 'tui' | 'rpc' | 'print' | 'json'; bound?: unknown; flag?: string; disabled?: boolean; connect?: string; agent?: string;
  persist?: boolean; worker?: string; workerWindow?: string; trusted?: boolean; onRequest?: () => void; withTell?: boolean;
  ui?: Partial<ExtensionUIContext>; manager?: SessionManager; lifecycle?: boolean; fromFile?: boolean;
} = {}) {
  const state = sandbox(), sent: Context[] = [], notes: string[] = [], errors: string[] = [], picks: string[][] = [], statuses: string[] = [];
  let role: Role | undefined;
  const runtime = await ModelRuntime.create({ authPath: join(state, 'auth.json'), modelsPath: null, modelsStorePath: join(state, 'models.json'), refreshOnCreate: false });
  runtime.registerProvider('fixture', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(model, context) {
      options.onRequest?.();
      sent.push(structuredClone(context));
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'fixture reply' }], api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: 'stop', usage: emptyUsage() };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'done', reason: 'stop', message }); stream.end(); return stream;
    },
  });
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 1 }, cacheWarming: 'off', retry: { enabled: false } }, { projectTrusted: options.trusted });
  const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(state, 'agent'), settingsManager, noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, ...options.fromFile ? { additionalExtensionPaths: [fileURLToPath(new URL('../src/index.ts', import.meta.url))] } : { extensionFactories: [optchat] } });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  const manager = options.manager ?? SessionManager.create(dir, join(state, 'sessions'));
  if (options.bound !== undefined) manager.appendCustomEntry('optchat.profile', options.bound);
  const { session } = await createAgentSession({ cwd: dir, modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), resourceLoader: loader, settingsManager, sessionManager: manager, tools: options.withTell ? ['zoom', 'date', 'tell'] : ['zoom', 'date'] });
  if (options.flag !== undefined) session.extensionRunner.setFlagValue('optchat-profile', options.flag);
  if (options.disabled !== undefined) session.extensionRunner.setFlagValue('no-optchat', options.disabled);
  if (options.connect !== undefined) session.extensionRunner.setFlagValue('optchat-connect', options.connect);
  if (options.agent !== undefined) session.extensionRunner.setFlagValue('optchat-agent', options.agent);
  if (options.persist) session.extensionRunner.setFlagValue('optchat-persist-window', true);
  if (options.worker) session.extensionRunner.setFlagValue('optchat-worker', options.worker);
  if (options.workerWindow) session.extensionRunner.setFlagValue('optchat-worker-window', options.workerWindow);
  let host: AgentSessionRuntime | undefined;
  if (options.lifecycle) {
    const make: CreateAgentSessionRuntimeFactory = async target => {
      const resources = new DefaultResourceLoader({ cwd: target.cwd, agentDir: target.agentDir, settingsManager, noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat] });
      await resources.reload();
      const created = await createAgentSession({ ...target, modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), resourceLoader: resources, settingsManager, tools: ['zoom', 'date'] });
      // The CLI reapplies its launch flags whenever it builds a session runtime.
      if (options.flag !== undefined) created.session.extensionRunner.setFlagValue('optchat-profile', options.flag);
      if (options.disabled !== undefined) created.session.extensionRunner.setFlagValue('no-optchat', options.disabled);
      return { ...created, services: { cwd: target.cwd, agentDir: target.agentDir, modelRuntime: runtime, resourceLoader: resources, settingsManager, diagnostics: [] }, diagnostics: [] };
    };
    host = new AgentSessionRuntime(session, { cwd: dir, agentDir: join(state, 'agent'), modelRuntime: runtime, resourceLoader: loader, settingsManager, diagnostics: [] }, make);
  }
  const bind = async (current: AgentSession) => current.bindExtensions({ mode: options.mode ?? 'rpc', onError: error => { errors.push(error.error); },
    uiContext: { ...current.extensionRunner.getUIContext(), notify: note => { notes.push(note); },
      setStatus: (key, text) => {
        if (key === ROLE_STATUS) role = text ? JSON.parse(text) : undefined;
        if (text) statuses.push(text);
      }, select: async (_title, choices) => { picks.push(choices); return undefined; }, ...options.ui, custom: options.ui?.custom ?? profilePickerUI(options.ui?.select ?? (async (_title, choices) => { picks.push(choices); return undefined; })) },
    // Match Pi RPC. The session can start a handoff before the underlying agent has a run to wait on.
    ...host && { commandContextActions: { waitForIdle: () => current.waitForIdle(), newSession: host.newSession.bind(host), fork: host.fork.bind(host),
      switchSession: host.switchSession.bind(host), navigateTree: () => { throw new Error('Unused fixture action'); }, reload: () => { throw new Error('Unused fixture action'); } } } });
  host?.setRebindSession(bind);
  await bind(session);
  const current = () => host?.session ?? session;
  return { get session() { return current(); }, sent, notes, errors, picks, statuses, role: () => role, get manager() { return current().sessionManager; }, host,
    bindings: () => bindings(current().sessionManager),
    close: async () => { if (host) await host.dispose(); else { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); } process.exitCode = undefined; } };
}



for (const alias of [false, true]) test(`discovery is read-only; explicit creation is shared by subdirectories and leaves the source tree untouched (directory alias ${alias})`, () => {
  const physical = repository(), dir = alias ? join(sandbox(), 'alias') : physical;
  if (alias) symlinkSync(physical, dir, process.platform === 'win32' ? 'junction' : 'dir');
  const child = join(dir, 'src'); mkdirSync(child);
  assert.equal(discoverProjectProfile(child), undefined);
  assert.ok(!existsSync(join(dir, '.pi')));
  const ref = project(child);
  assert.equal(readFileSync(join(ref.dir, 'project-id'), 'utf8').trim(), ref.id);
  // Git may expand Windows 8.3 names (RUNNER~1) or directory aliases; compare the actual locations.
  assert.equal(realpathSync.native(ref.dir), realpathSync.native(join(dir, '.pi', 'optchat')));
  assert.deepEqual(discoverProjectProfile(dir), ref);
  assert.deepEqual(discoverProjectProfile(child), ref);
  assert.deepEqual(discoverProjectProfile(physical), ref, 'directory aliases select the same project profile');
  assert.equal(git(dir, 'status', '--porcelain'), '');
  assert.ok(!existsSync(join(dir, '.gitignore')), 'the source project needs no tracked ignore edit');
  assert.ok(!existsSync(join(ref.dir, 'profiles')));
  const before = readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8');
  assert.deepEqual(createProjectProfile(child), ref);
  assert.equal(readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8'), before);
});

test('linked worktrees and nested repositories have independent project memories', () => {
  const dir = repository(); writeFileSync(join(dir, 'app'), 'source'); git(dir, 'add', 'app');
  git(dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Initial');
  const linked = join(sandbox(), 'linked'); git(dir, 'worktree', 'add', '-q', '-b', 'linked', linked);
  const original = project(dir), other = project(linked);
  assert.notEqual(original.dir, other.dir);
  assert.notEqual(original.id, other.id);
  assert.deepEqual(discoverProjectProfile(linked), other);
  assert.equal(git(linked, 'status', '--porcelain'), '');
  const nested = join(dir, 'nested'); mkdirSync(nested); git(nested, 'init', '-q');
  assert.equal(discoverProjectProfile(nested), undefined, 'the outer project never leaks into an inner repository');
});

test('older readers see a refused global name for project and plain bindings, never an unbound session', () => {
  const ref = project(repository());
  for (const choice of [null, ref]) {
    const binding = profileBinding(choice);
    // The global-only reader looked for a string name, then used a flag or an implicit default.
    const saved = typeof binding.name === 'string' ? binding.name : undefined;
    const selected = saved ?? 'sole-global';
    assert.ok(selected);
    assert.throws(() => profilePath(selected), /Profile names/);
    assert.deepEqual(parseProfileBinding(binding), choice);
  }
  assert.deepEqual(profileBinding('work'), { name: 'work' });
  assert.equal(parseProfileBinding({ kind: 'none' }), null);
});

test('discovery, creation retries and startup refuse unfinished profiles without changing their files', async () => {
  const dir = repository(), storage = join(dir, '.pi', 'optchat');
  mkdirSync(storage, { recursive: true });
  for (const config of [false, true]) {
    if (config) writeFileSync(join(storage, 'config.json'), 'keep my file');
    assert.throws(() => discoverProjectProfile(dir), /Incomplete project profile/);
    assert.throws(() => createProjectProfile(dir), /Incomplete project profile/);
    const pi = await start(dir);
    try {
      assert.match(pi.errors.join('\n'), /Incomplete project profile/);
      assert.deepEqual(pi.bindings(), []);
      await pi.session.prompt('No fallback'); assert.deepEqual(pi.sent, []);
    } finally { await pi.close(); }
    assert.deepEqual(readdirSync(storage), config ? ['config.json'] : []);
    if (config) assert.equal(readFileSync(join(storage, 'config.json'), 'utf8'), 'keep my file');
  }
});

test('an original session cannot open or join a replacement at the same path, but can reopen its restored profile', async () => {
  const dir = repository(), original = project(dir), backup = join(sandbox(), 'backup');
  const bound = profileBinding(original);
  renameSync(original.dir, backup);
  const replacement = project(dir);
  assert.notEqual(original.id, replacement.id);
  const refuse = async (mode: 'rpc' | 'print', connect?: string) => {
    const pi = await start(dir, { bound, mode, connect });
    try {
      assert.match(pi.errors.join('\n'), /different project profile/);
      assert.deepEqual(pi.bindings(), [bound]); assert.equal(pi.role(), undefined);
      await pi.session.prompt('Do not switch'); assert.deepEqual(pi.sent, []);
    } finally { await pi.close(); }
  };
  await refuse('rpc');
  assert.equal(await profileOwner(replacement.dir), undefined);
  const owner = await start(dir);
  try {
    assert.deepEqual(owner.bindings(), [profileBinding(replacement)]);
    await refuse('rpc', 'join'); await refuse('print', 'join');
    assert.deepEqual(owner.sent, []);
  } finally { await owner.close(); }
  renameSync(replacement.dir, join(sandbox(), 'other'));
  renameSync(backup, original.dir);
  const restored = await start(dir, { bound });
  try { assert.deepEqual(restored.errors, []); assert.deepEqual(restored.bindings(), [bound]); }
  finally { await restored.close(); }
});

test('a live owner rejects prompts, forwarded requests and settings changes after a project is replaced', async () => {
  const dir = repository(), ref = project(dir);
  saveConfig(ref.dir, { ...loadConfig(ref.dir), main: { ...fixture, model: 'not-available' } });
  let edits = 0;
  const owner = await start(dir, { mode: 'tui', ui: { editor: async () => {
    if (++edits === 1) {
      renameSync(ref.dir, join(sandbox(), 'original'));
      writeFileSync(join(project(dir).dir, 'AGENTS.md'), 'Replacement instructions');
    }
    return 'Edit for the original profile';
  } } });
  const client = await joinHeadless(ref.dir);
  let files: string[];
  try {
    await owner.session.prompt('/optchat instructions');
    const replacement = discoverProjectProfile(dir)!;
    assert.notEqual(replacement.id, ref.id);
    files = readdirSync(replacement.dir);
    const config = loadConfig(replacement.dir);
    await owner.session.prompt('Do not use the replacement');
    await assert.rejects(client.ask('Do not forward to a different project', dir), /different project profile/);
    await owner.session.prompt('/optchat instructions');
    await owner.session.extensionRunner.emit({ type: 'model_select', model: owner.session.model!, previousModel: undefined, source: 'set' });
    assert.match(owner.notes.join('\n'), /Could not save the main model.*different project profile/);
    assert.deepEqual(owner.sent, []); assert.equal(edits, 1, 'the replacement instructions never reach the editor');
    assert.deepEqual(loadConfig(replacement.dir), config);
    assert.equal(readFileSync(join(replacement.dir, 'AGENTS.md'), 'utf8'), 'Replacement instructions');
  } finally { client.close(); await owner.close(); }
  assert.deepEqual(owner.errors, []);
  assert.deepEqual(readdirSync(ref.dir), files, 'shutdown also leaves the new profile untouched');
});

test('a refused context or settlement flush does not poison the restored owner', async () => {
  const dir = repository(), ref = project(dir), backup = join(sandbox(), 'original');
  const owner = await start(dir);
  try {
    renameSync(ref.dir, backup);
    await owner.session.extensionRunner.emitContext([]);
    await owner.session.extensionRunner.emit({ type: 'agent_settled', aborted: true });
    assert.match(owner.notes.join('\n'), /Project profile does not exist/);
    assert.ok(!existsSync(ref.dir));
    renameSync(backup, ref.dir);
    await owner.session.prompt('Back on the restored profile');
    assert.equal(owner.sent.length, 1);
    assert.match(JSON.stringify(owner.sent[0]), /Back on the restored profile/);
  } finally { await owner.close(); }
});

test('delayed compactor and journal writes cannot recreate or overwrite a moved project', () => {
  const dir = repository(), ref = project(dir), backup = join(sandbox(), 'original');
  const directory = () => { checkProjectIdentity(ref); return ref.dir; };
  const inbox = new Inbox(ref.dir, directory), reports = new PendingReports(ref.dir, directory);
  const store = new FileStore(ref.dir, undefined, directory); store.load();
  const headers = { 'anthropic-ratelimit-unified-5h-utilization': '0.5', 'anthropic-ratelimit-unified-5h-reset': '1900000000' };
  inbox.record('Original backlog');
  const history = new RunHistory(ref.dir, () => { try { directory(); return true; } catch { return false; } });
  renameSync(ref.dir, backup);
  for (const replace of [false, true]) {
    if (replace) { project(dir); new Inbox(ref.dir).record('Other backlog'); }
    noteLimits(directory, headers);
    assert.throws(() => store.saveView('private view'), /project profile/i);
    assert.throws(() => store.appendNode({ l: 0, i: 0, text: 'private summary', size: 15 }), /project profile/i);
    assert.throws(() => inbox.record('Refused'), /project profile/i);
    assert.throws(() => reports.hold('batch', ['Private report']), /project profile/i);
    assert.equal(history.saveTranscript('private', 'Private window'), undefined);
    if (!replace) assert.ok(!existsSync(ref.dir));
    else {
      assert.deepEqual(readdirSync(ref.dir).sort(), ['AGENTS.md', 'config.json', 'pending-inputs.json', 'project-id']);
      assert.deepEqual(JSON.parse(readFileSync(join(ref.dir, 'pending-inputs.json'), 'utf8')).map((item: { text: string }) => item.text), ['Other backlog']);
    }
  }
  renameSync(ref.dir, join(sandbox(), 'other')); renameSync(backup, ref.dir);
  inbox.record('Restored'); noteLimits(directory, headers);
  assert.ok(existsSync(join(ref.dir, 'limits.json')));
  assert.doesNotMatch(readFileSync(join(ref.dir, 'pending-inputs.json'), 'utf8'), /Refused/);
});

test('moving the project during import leaves its journal resumable and another import untouched', async () => {
  const dir = repository(), ref = project(dir), backup = join(sandbox(), 'original');
  const check = () => checkProjectIdentity(ref);
  const old = await Memory.open(ref.dir, async () => 'summary');
  await old.close();
  const job = prepareImport(ref.dir, old, [{ kind: 'user', text: 'private '.repeat(200), date: new Date().toISOString(), receipt: 'import:one' }], 'append')!;
  const failure = await runImport(ref.dir, async () => {
    renameSync(ref.dir, backup);
    project(dir); mkdirSync(join(ref.dir, 'imports'));
    writeFileSync(join(ref.dir, 'imports', 'pending.json'), 'other import');
    return 'private summary';
  }, AbortSignal.timeout(3000), 1, undefined, check).then(() => undefined, error => String(error));
  assert.equal(memoryDirectory(ref.dir), ref.dir);
  assert.deepEqual(readdirSync(join(ref.dir, 'imports')), ['pending.json']);
  assert.equal(readFileSync(join(ref.dir, 'imports', 'pending.json'), 'utf8'), 'other import');
  assert.match(failure ?? '', /project profile/i);
  renameSync(ref.dir, join(sandbox(), 'other')); renameSync(backup, ref.dir);
  assert.equal(pendingImport(ref.dir)?.id, job.id);
  await runImport(ref.dir, async () => 'summary', AbortSignal.timeout(3000), 1, undefined, check);
  assert.equal(memoryDirectory(ref.dir), join(ref.dir, job.target));
});

for (const replace of [false, true]) test(`an owner stops a live child without writing outside its own project (replacement ${replace})`, async () => {
  const dir = repository(), ref = project(dir), owner = await start(dir);
  const client = await connectWindow(ref.dir, () => {}, () => {});
  const task = 'Private child task';
  try {
    await client.request('start', task, dir);
    const waiting = () => readRuns(ref.dir).some(run => run.task === task && run.state === 'waiting');
    for (let i = 0; i < 500 && !waiting(); i++) await sleep(10);
    assert.ok(waiting());
    if (replace) {
      renameSync(ref.dir, join(sandbox(), 'original'));
      project(dir);
    }
  } finally { await owner.close(); client.close(); }
  assert.deepEqual(owner.errors, []);
  if (replace) {
    assert.deepEqual(readRuns(ref.dir), []);
    assert.ok(!existsSync(join(ref.dir, 'runs')));
    assert.ok(!existsSync(join(ref.dir, 'usage.jsonl')));
  } else assert.ok(readRuns(ref.dir).some(run => run.task === task && run.state === 'interrupted'));
});

test('a late child reply cannot create an orphan transcript inside another project’s runs', async () => {
  const dir = repository(), ref = project(dir), runs = join(ref.dir, 'runs');
  let moved = false;
  const owner = await start(dir, { onRequest: () => {
    if (moved) return;
    renameSync(ref.dir, join(sandbox(), 'original'));
    project(dir); mkdirSync(runs); moved = true;
  } });
  const client = await connectWindow(ref.dir, () => {}, () => {});
  try {
    await client.request('start', 'Do not leave a private reply here', dir);
    for (let i = 0; i < 500 && !moved; i++) await sleep(10);
    assert.ok(moved);
  } finally { await owner.close(); client.close(); }
  assert.deepEqual(owner.errors, []);
  assert.deepEqual(readdirSync(runs), []);
});

test('path-only sessions still work with unmarked profiles, never with new ones, and an invalid ID is refused', async () => {
  const dir = repository(), ref = project(dir), id = join(ref.dir, 'project-id');
  const legacy = { kind: 'project', dir: ref.dir } as const;
  const refused = await start(dir, { bound: legacy });
  try { assert.match(refused.errors.join('\n'), /different project profile/); }
  finally { await refused.close(); }
  assert.throws(() => parseProfileBinding({ ...legacy, id: 'bad' }), /Invalid project profile binding/);
  writeFileSync(id, 'bad');
  assert.throws(() => discoverProjectProfile(dir), /Invalid project profile identity/);
  unlinkSync(id);
  const missing = await start(dir, { bound: profileBinding(ref) });
  try { assert.match(missing.errors.join('\n'), /different project profile/); }
  finally { await missing.close(); }
  assert.deepEqual(createProjectProfile(dir), legacy);
  const pi = await start(dir, { bound: legacy });
  try {
    assert.deepEqual(pi.errors, []); assert.deepEqual(pi.bindings(), [legacy, profileBinding(legacy)]);
    assert.ok(await profileOwner(ref.dir)); assert.ok(!existsSync(id));
  } finally { await pi.close(); }
});

test('a successful resume protects older project and plain bindings exactly once, even without another prompt', async () => {
  const dir = repository(), ref = project(dir);
  unlinkSync(join(ref.dir, 'project-id'));
  const local = { kind: 'project', dir: ref.dir } as const;
  for (const [legacy, choice] of [[local, local], [{ kind: 'none' }, null]] as const) {
    // Simulate an existing session saved before the global-only reader guard.
    const prior = await start(dir, { bound: legacy, disabled: true });
    try { await prior.session.prompt('Existing conversation'); assert.deepEqual(prior.bindings(), [legacy]); }
    finally { await prior.close(); }
    const file = prior.manager.getSessionFile()!;
    for (let i = 0; i < 2; i++) {
      const resumed = await start(dir, { manager: SessionManager.open(file) });
      try {
        assert.deepEqual(resumed.errors, []);
        assert.deepEqual(resumed.bindings(), [legacy, profileBinding(choice)]);
        assert.equal(!!await profileOwner(ref.dir), choice !== null);
      } finally { await resumed.close(); }
      assert.deepEqual(bindings(SessionManager.open(file)), [legacy, profileBinding(choice)]);
    }
  }
});

test('tracked profiles and conflicting ignore rules refuse creation before memory is written', () => {
  const dir = repository(); writeFileSync(join(dir, '.gitignore'), '!/.pi/optchat/\n');
  assert.throws(() => project(dir), /ignore rules expose/);
  assert.ok(!existsSync(join(dir, '.pi', 'optchat')));
  mkdirSync(join(dir, '.pi', 'optchat'), { recursive: true });
  writeFileSync(join(dir, '.pi', 'optchat', 'keep'), 'tracked');
  git(dir, 'add', '-f', '.pi/optchat/keep');
  assert.throws(() => createProjectProfile(dir), /tracked by Git/);
  assert.equal(readFileSync(join(dir, '.pi', 'optchat', 'keep'), 'utf8'), 'tracked');
});

test('project discovery refuses symlinked storage', { skip: process.platform === 'win32' }, () => {
  for (const leaf of [false, true]) {
    const dir = repository(), outside = sandbox();
    if (leaf) mkdirSync(join(dir, '.pi'));
    symlinkSync(outside, join(dir, '.pi', ...leaf ? ['optchat'] : []), 'dir');
    assert.throws(() => discoverProjectProfile(dir), /real directory/);
    assert.throws(() => createProjectProfile(dir), /real directory/);
    assert.deepEqual(readdirSync(outside), []);
  }
  const dir = repository(), ref = project(dir), id = join(ref.dir, 'project-id'), other = join(sandbox(), 'id');
  renameSync(id, other); symlinkSync(other, id);
  assert.throws(() => discoverProjectProfile(dir), /Invalid project profile identity/);
});

test('an existing project autoloads without a picker in TUI, print, JSON and RPC, independently of OPTCHAT_HOME', async () => {
  const dir = repository(), child = join(dir, 'src'); mkdirSync(child);
  const ref = project(dir), home = process.env.OPTCHAT_HOME;
  writeFileSync(join(ref.dir, 'AGENTS.md'), 'PROJECT-INSTRUCTIONS');
  for (const mode of ['tui', 'print', 'json', 'rpc'] as const) {
    const pi = await start(child, { mode });
    try {
      assert.deepEqual(pi.errors, []); assert.deepEqual(pi.picks, []);
      assert.deepEqual(pi.bindings(), [profileBinding(ref)]);
      assert.ok(pi.statuses.some(s => s.startsWith(`OptChat: ${resolveProfile(ref).name} ·`)));
      await pi.session.prompt(`remember ${mode}`);
      assert.match(JSON.stringify(pi.sent), /PROJECT-INSTRUCTIONS/);
      assert.match(JSON.stringify(pi.sent), /pi --no-optchat/);
      assert.equal(process.env.OPTCHAT_HOME, home);
    } finally { await pi.close(); }
  }
  assert.ok(!existsSync(join(home!, 'last-profile')), 'opening a project does not change the global last-used profile');
});

test('the picker creates a project and switches between it and a same-named global profile in fresh sessions', async () => {
  const parent = sandbox(), dir = join(parent, 'example'); mkdirSync(dir); git(dir, 'init', '-q'); global('example'); saveDefaultProfile('example');
  const pi = await start(dir, { mode: 'tui', lifecycle: true, ui: { select: async (_title, choices) => {
    pi.picks.push(choices); return choices.includes('+ Create project profile') ? '+ Create project profile' : choice;
  } } });
  let choice: string | undefined;
  try {
    assert.deepEqual(pi.bindings(), [{ name: 'example' }]);
    await pi.session.prompt('Global conversation');
    const before = pi.session.sessionManager.getSessionId();
    await pi.session.prompt('/optchat profile');
    const ref = discoverProjectProfile(dir)!;
    assert.ok(ref); assert.deepEqual(pi.bindings(), [profileBinding(ref)]);
    assert.notEqual(pi.session.sessionManager.getSessionId(), before);
    assert.equal(pi.session.sessionManager.getEntries().filter(e => e.type === 'message').length, 0, 'global history is not copied');
    saveConfig(ref.dir, { ...loadConfig(ref.dir), compactor: fixture, subagent: fixture });
    choice = 'example'; await pi.session.prompt('/optchat profile');
    assert.deepEqual(pi.bindings(), [{ name: 'example' }]);
    choice = 'example (this project)'; await pi.session.prompt('/optchat profile');
    assert.deepEqual(pi.bindings(), [profileBinding(ref)]);
    assert.equal(lastProfile(), 'example');
  } finally { await pi.close(); saveDefaultProfile(null); }
  const fresh = await start(dir, { mode: 'tui' });
  try { assert.deepEqual(fresh.bindings(), [profileBinding(discoverProjectProfile(dir)!)]); assert.deepEqual(fresh.picks, []); }
  finally { await fresh.close(); }
});

test('saved bindings and the explicit profile flag take precedence; project resumes keep their original directory', async () => {
  const dir = repository(), ref = project(dir); global('override');
  for (const options of [{ flag: 'override' }, { bound: { name: 'override' } }]) {
    const pi = await start(dir, options);
    try { assert.deepEqual(pi.bindings(), [{ name: 'override' }]); assert.deepEqual(pi.errors, []); }
    finally { await pi.close(); }
  }
  const original = await start(dir); let file: string;
  try { await original.session.prompt('Original project memory'); file = original.session.sessionManager.getSessionFile()!; }
  finally { await original.close(); }
  const elsewhere = repository(); project(elsewhere);
  const resumed = await start(elsewhere, { manager: SessionManager.open(file!) });
  try { assert.deepEqual(resumed.bindings(), [profileBinding(ref)]); assert.deepEqual(resumed.errors, []); }
  finally { await resumed.close(); }
});

test('a picker choice after --optchat-profile survives the replacement session and /new', async () => {
  const dir = repository(), ref = project(dir); global('launched');
  const choices = [`${resolveProfile(ref).name} (this project)`, 'none'];
  const pi = await start(dir, { mode: 'tui', lifecycle: true, flag: 'launched', ui: { select: async () => choices.shift() } });
  try {
    assert.deepEqual(pi.bindings(), [{ name: 'launched' }]);
    for (const [binding, prompt] of [[profileBinding(ref), 'Project conversation'], [profileBinding(null), 'Plain conversation']] as const) {
      await pi.session.prompt('/optchat profile');
      assert.deepEqual(pi.bindings(), [binding]);
      assert.doesNotMatch(pi.notes.join('\n'), /cannot resume/);
      await pi.session.prompt(prompt);
      assert.match(JSON.stringify(pi.sent.at(-1)), new RegExp(prompt));
      await pi.host!.newSession();
      assert.deepEqual(pi.bindings(), [binding]);
      assert.deepEqual(pi.errors, []);
    }
  } finally { await pi.close(); }
  const conflict = await start(dir, { flag: 'launched', bound: ref });
  try {
    assert.match(conflict.errors.join('\n'), /cannot resume/);
    assert.deepEqual(conflict.bindings(), [ref]);
    await conflict.session.prompt('No fallback'); assert.deepEqual(conflict.sent, []);
  } finally { await conflict.close(); }
});

test('Pi project trust gates discovery and creation, and a bound project never falls back to another memory', async () => {
  const dir = repository(), ref = project(dir);
  const plain = await start(dir, { trusted: false });
  try {
    assert.deepEqual(plain.errors, []); assert.deepEqual(plain.bindings(), []);
    await plain.session.prompt('No local instructions');
    assert.doesNotMatch(JSON.stringify(plain.sent), /You are OptChat/);
  } finally { await plain.close(); }
  for (const cwd of [dir, repository()]) {
    const picker = await start(cwd, { mode: 'tui', trusted: false });
    try {
      assert.equal(picker.picks.length, 1);
      assert.ok(!picker.picks[0].some(choice => choice.includes('(this project)') || choice === '+ Create project profile'));
    } finally { await picker.close(); }
  }
  const bound = await start(dir, { trusted: false, bound: ref });
  try {
    assert.match(bound.errors.join('\n'), /trusted project/);
    await bound.session.prompt('No fallback'); assert.deepEqual(bound.sent, []);
    assert.deepEqual(bound.bindings(), [ref]);
    assert.equal(await profileOwner(ref.dir), undefined);
  } finally { await bound.close(); }
});

test('a saved worktree binding cannot follow a replacement symlink to a different project', { skip: process.platform === 'win32' }, async () => {
  const dir = repository(), ref = project(dir), replacement = repository(), other = project(replacement);
  renameSync(dir, dir + '-old');
  symlinkSync(replacement, dir, 'dir');
  const resumed = await start(sandbox(), { bound: ref });
  try {
    assert.match(resumed.errors.join('\n'), /worktree/);
    assert.deepEqual(resumed.bindings(), [ref]);
    await resumed.session.prompt('No fallback'); assert.deepEqual(resumed.sent, []);
    assert.equal(await profileOwner(other.dir), undefined);
  } finally { await resumed.close(); }
});

test('a busy automatic project opens the picker and Escape keeps plain Pi through new sessions', async () => {
  const dir = repository(), ref = project(dir);
  const owner = await start(dir, { mode: 'tui' });
  try {
    for (const bound of [undefined, ref]) {
      const busy = await start(dir, { mode: 'tui', bound, lifecycle: true });
      try {
        assert.equal(busy.picks.length, 1); assert.deepEqual(busy.notes, []);
        assert.deepEqual(busy.bindings().at(-1), profileBinding(null));
        await busy.session.prompt('Plain Pi after Escape'); assert.equal(busy.sent.length, 1);
        assert.doesNotMatch(JSON.stringify(busy.sent), /You are OptChat/);
        await busy.host!.newSession();
        assert.equal(busy.picks.length, 1, '/new keeps the explicit none choice');
        assert.deepEqual(busy.bindings(), [profileBinding(null)]);
      } finally { await busy.close(); }
    }
  } finally { await owner.close(); }
});

test('an unreadable profile binding cannot silently select the current project', async () => {
  const dir = repository(), ref = project(dir);
  const pi = await start(dir, { bound: { dir: ref.dir } });
  try {
    assert.match(pi.errors.join('\n'), /Invalid .*profile binding/);
    await pi.session.prompt('No fallback'); assert.deepEqual(pi.sent, []);
    assert.equal(await profileOwner(ref.dir), undefined);
  } finally { await pi.close(); }
});

test('invalid project profiles still report an error without switching memories', async () => {
  const dir = repository(); project(dir);
  writeFileSync(join(dir, '.pi', 'optchat', 'config.json'), 'invalid');
  const invalid = await start(dir, { mode: 'tui' });
  try {
    assert.deepEqual(invalid.picks, []); assert.ok(invalid.notes.length);
    await invalid.session.prompt('must not answer'); assert.deepEqual(invalid.sent, []);
  } finally { await invalid.close(); }
});

test('a broken project path does not prevent an explicit switch to a global profile', async () => {
  const dir = repository(); global('global-fallback');
  mkdirSync(join(dir, '.pi'));
  writeFileSync(join(dir, '.pi', 'optchat'), 'not a directory');
  const pi = await start(dir, { mode: 'tui', lifecycle: true, ui: { select: async () => 'global-fallback' } });
  try {
    assert.match(pi.notes.join('\n'), /requires a real directory/);
    await pi.session.prompt('No fallback'); assert.deepEqual(pi.sent, []);
    await pi.session.prompt('/optchat profile');
    assert.deepEqual(pi.bindings(), [{ name: 'global-fallback' }]);
    await pi.session.prompt('Explicitly selected');
    assert.equal(pi.sent.length, 1);
    assert.equal(readFileSync(join(dir, '.pi', 'optchat'), 'utf8'), 'not a directory');
  } finally { await pi.close(); }
});

test('a busy resumed project with messages keeps its binding instead of offering another memory', async () => {
  const dir = repository(), ref = project(dir), original = await start(dir);
  let file: string;
  try { await original.session.prompt('Remember this project'); file = original.manager.getSessionFile()!; }
  finally { await original.close(); }
  const owner = await start(dir);
  const resumed = await start(dir, { mode: 'tui', manager: SessionManager.open(file!) });
  try {
    assert.deepEqual(resumed.picks, []); assert.deepEqual(resumed.bindings(), [profileBinding(ref)]);
    assert.match(resumed.notes.join('\n'), /Use \/optchat profile to connect or choose another profile/);
    await resumed.session.prompt('Do not switch my memory'); assert.deepEqual(resumed.sent, []);
  } finally { await resumed.close(); await owner.close(); }
});

test('--no-optchat bypasses a busy project, bindings and explicit flags in every mode', async () => {
  const dir = repository(), ref = project(dir), owner = await start(dir);
  const firstOwner = await profileOwner(ref.dir);
  try {
    for (const mode of ['tui', 'print', 'json', 'rpc'] as const) {
      const pi = await start(dir, { mode, disabled: true, bound: ref, flag: 'missing', connect: 'join', agent: 'unused', lifecycle: true });
      try {
        assert.deepEqual(pi.picks, []); assert.deepEqual(pi.errors, []); assert.deepEqual(pi.notes, []);
        assert.deepEqual(pi.statuses, []); assert.deepEqual(pi.session.getActiveToolNames(), []);
        assert.deepEqual(pi.bindings(), [ref], 'disabling this process does not rewrite a saved binding');
        await pi.session.prompt('Run independently');
        assert.equal(pi.sent.length, 1); assert.doesNotMatch(JSON.stringify(pi.sent), /You are OptChat|pi --no-optchat/);
        assert.equal(await pi.session.extensionRunner.emitCacheWarmingDecision({ type: 'cache_warming_decision', action: 'warm',
          warmCost: 0.01, missCost: 0.1, continuationProbability: 0.5 }), 'warm');
        await pi.session.compact();
        assert.ok(pi.manager.getEntries().some(e => e.type === 'compaction'));
        await pi.session.prompt('/optchat profile');
        assert.match(pi.notes.at(-1)!, /disabled by --no-optchat/);
        assert.deepEqual(pi.picks, []);
        await pi.host!.newSession();
        await pi.session.prompt('Still independent');
        assert.doesNotMatch(JSON.stringify(pi.sent), /You are OptChat/);
        assert.deepEqual(pi.errors, []);
        assert.deepEqual(await profileOwner(ref.dir), firstOwner);
        assert.deepEqual(owner.sent, [], 'the child never sends a task to the profile owner');
      } finally { await pi.close(); }
    }
  } finally { await owner.close(); }
});

test('--no-optchat skips invalid project discovery and saved defaults without saving a preference', async () => {
  const dir = repository(), ref = project(dir);
  writeFileSync(join(ref.dir, 'config.json'), 'invalid');
  const preference = join(process.env.OPTCHAT_HOME!, 'default-profile');
  mkdirSync(process.env.OPTCHAT_HOME!, { recursive: true });
  writeFileSync(preference, '{invalid');
  try {
    const pi = await start(dir, { mode: 'tui', disabled: true });
    try {
      assert.deepEqual(pi.picks, []); assert.deepEqual(pi.errors, []); assert.deepEqual(pi.notes, []);
      assert.deepEqual(pi.bindings(), []);
      await pi.session.prompt('Plain Pi'); assert.equal(pi.sent.length, 1);
      assert.equal(readFileSync(preference, 'utf8'), '{invalid');
      assert.equal(readFileSync(join(ref.dir, 'config.json'), 'utf8'), 'invalid');
    } finally { await pi.close(); }
  } finally { saveDefaultProfile(null); }
});

test('the busy startup picker offers the existing connect, back and cancel flows', async () => {
  const dir = repository(), ref = project(dir), name = resolveProfile(ref).name;
  global('busy-fallback');
  const owner = await start(dir, { mode: 'tui' });
  const connect = 'Start a connected subagent conversation here';
  try {
    for (const action of ['Back', undefined, connect]) {
      const asked: { title: string; choices: string[] }[] = [];
      const choices = [`${name} (this project)`, action, ...action === 'Back' ? ['busy-fallback'] : []];
      const pi = await start(dir, { mode: 'tui', lifecycle: true, ui: { select: async (title, options) => {
        asked.push({ title: title.split('\n')[0], choices: options }); return choices.shift();
      } } });
      try {
        assert.deepEqual(asked.slice(0, 2).map(a => a.title), ['OptChat profile', `${name} is open in another window`]);
        assert.deepEqual(asked[1].choices, [connect, 'Back']);
        assert.deepEqual(pi.errors, []);
        assert.equal(choices.length, 0);
        if (action === 'Back') {
          assert.equal(asked[2].title, 'OptChat profile');
          assert.deepEqual(pi.bindings().at(-1), { name: 'busy-fallback' });
          assert.ok(pi.statuses.some(s => s.startsWith('OptChat: busy-fallback ·')));
        } else {
          if (action === connect) {
            assert.deepEqual(pi.bindings().at(-1), profileBinding(ref));
            assert.ok(pi.statuses.some(s => s.includes('connected window · send a task to start')));
            assert.equal((await pi.session.extensionRunner.emit({ type: 'session_before_switch', reason: 'new' }))?.cancel, true);
            assert.deepEqual(owner.sent, [], 'connecting does not wake the owning agent');
          } else {
            assert.match(pi.notes.join('\n'), /Profile already running/);
            await pi.session.prompt('must not fall back to another memory');
            assert.deepEqual(pi.sent, []);
          }
        }
        if (action !== undefined) assert.ok(!pi.notes.some(n => n.includes('Profile already running')));
      } finally { await pi.close(); }
    }
  } finally { await owner.close(); }
});

test('an RPC window can join an existing project owner using the project directory', async () => {
  const dir = repository(), ref = project(dir), owner = await start(dir, { mode: 'tui' });
  try {
    const window = await start(dir, { mode: 'rpc' });
    try {
      assert.deepEqual(window.errors, []); assert.deepEqual(window.bindings(), [profileBinding(ref)]);
      assert.ok(window.statuses.some(s => s.includes('"role":"window"')));
      await window.session.prompt('Connected project conversation');
      assert.ok(window.sent.length > 0);
      assert.deepEqual(owner.sent, [], 'opening the window does not wake the owner');
    } finally { await window.close(); }
  } finally { await owner.close(); }
});

async function waitDisconnected(window: Awaited<ReturnType<typeof start>>) {
  const connected = () => { const role = window.role(); return role?.role === 'window' && role.connected; };
  for (let i = 0; i < 200 && connected(); i++) await sleep(10);
  assert.equal(connected(), false);
}

test('a disconnected RPC window refuses replacement storage, then reconnects to its restored owner', async () => {
  const dir = repository(), ref = project(dir), backup = join(sandbox(), 'original');
  let owner: Awaited<ReturnType<typeof start>> | undefined = await start(dir);
  const window = await start(dir, { persist: true, lifecycle: true });
  try {
    await window.session.prompt('Original private task');
    const original = window.role();
    assert.ok(original?.role === 'window' && original.connected);
    await owner.close(); owner = undefined;
    renameSync(ref.dir, backup);
    await window.session.prompt('/complete');
    assert.match(window.notes.join('\n'), /Project profile does not exist/);
    assert.ok(!existsSync(ref.dir), 'a missing profile is not recreated by the queue');

    const replacement = project(dir);
    owner = await start(dir);
    // Wait for the real reconnect timer. A failed check must leave it available for recovery.
    for (let i = 0; i < 250 && !window.notes.some(text => text.includes('different project profile')); i++) await sleep(50);
    assert.match(window.notes.join('\n'), /different project profile/);
    await window.session.prompt('/tell-main Do not share');
    await window.session.prompt('Do not read the replacement memory');
    assert.deepEqual(window.role(), { ...original, connected: false });
    assert.equal(window.sent.length, 1);
    assert.deepEqual(owner.sent, []); assert.deepEqual(readRuns(replacement.dir), []);
    assert.deepEqual(queuedWindows(replacement.dir), []);
    await owner.close(); owner = undefined;

    await window.session.prompt('/complete');
    assert.match(window.notes.at(-1)!, /different project profile/);
    assert.deepEqual(queuedWindows(replacement.dir), []);
    assert.equal(window.sent.length, 1, 'no handoff turn ran');
    assert.deepEqual(window.role(), { ...original, connected: false });

    renameSync(replacement.dir, join(sandbox(), 'other'));
    renameSync(backup, ref.dir);
    owner = await start(dir);
    await window.session.prompt('Resume with the original project');
    assert.deepEqual(window.role(), original);
    assert.equal(window.sent.length, 2);
    assert.ok(readRuns(ref.dir).some(run => run.id === original.id));
    await owner.close(); owner = undefined;
    await window.session.prompt('/complete');
    const completed = window.role();
    assert.ok(completed?.role === 'window' && completed.completed);
    assert.ok(queuedWindows(ref.dir).some(item => item.id === original.id && item.reason === 'complete'));
  } finally { await window.close(); await owner?.close(); }
});

test('closing a disconnected RPC window does not recreate a removed project for its queue', async () => {
  const dir = repository(), ref = project(dir), owner = await start(dir);
  const window = await start(dir);
  try {
    try { await window.session.prompt('Do not recreate the project'); }
    finally { await owner.close(); }
    await waitDisconnected(window);
    renameSync(ref.dir, join(sandbox(), 'original'));
  } finally { await window.close(); }
  assert.ok(!existsSync(ref.dir));
  assert.deepEqual(window.errors, []);
  assert.match(window.notes.join('\n'), /could not save this window’s handoff.*manual recovery/);
});

test('a project moved between the final check and queue creation stays absent', () => {
  const dir = repository(), ref = project(dir), backup = join(sandbox(), 'original');
  const window = { id: 'moved', task: 'Private task', cwd: dir, model: 'fixture', thinking: 'off', pid: process.pid };
  assert.throws(() => queueWindow(ref.dir, window, () => {
    checkProjectIdentity(ref);
    renameSync(ref.dir, backup);
  }), /ENOENT/);
  assert.ok(!existsSync(ref.dir));
  assert.deepEqual(queuedWindows(backup), []);
});

test('an owner can publish completion before a failed reply and a project identity refusal', async t => {
  const dir = repository(), ref = project(dir), backup = join(sandbox(), 'original');
  const owner = await start(dir), window = await start(dir, { persist: true, lifecycle: true });
  const mark = Children.prototype.markCompleting;
  t.mock.method(Children.prototype, 'markCompleting', function(this: Children, id: string) {
    mark.call(this, id);
    renameSync(ref.dir, backup);
    throw new Error('Failure after saving the ending');
  });
  try {
    await window.session.prompt('Start here');
    await window.session.prompt('/complete');
    assert.ok(readRuns(backup).some(run => run.window?.completing));
    renameSync(backup, ref.dir);
    await window.session.prompt('Never run after a published ending');
    assert.equal(window.sent.length, 1);
    assert.match(window.notes.join('\n'), /Retry \/complete/);
  } finally { await window.close(); await owner.close(); }
});

for (const state of ['queue', 'owner', 'fallback', 'undelivered']) test(`a published ending retries only the pending handoff (${state})`, async () => {
  const dir = repository(), ref = project(dir), backup = join(sandbox(), 'original');
  let owner: Awaited<ReturnType<typeof start>> | undefined = await start(dir);
  let move = false;
  const window = await start(dir, { persist: true, lifecycle: true, onRequest: () => { if (move) { move = false; renameSync(ref.dir, backup); } } });
  try {
    await window.session.prompt('Original request');
    if (state === 'queue') { await owner.close(); owner = undefined; await waitDisconnected(window); }
    move = true;
    await window.session.prompt('/complete');
    assert.match(window.notes.join('\n'), /Retry \/complete/);
    if (owner) {
      assert.ok(readRuns(backup).some(run => run.window?.completing));
      await owner.close(); owner = undefined;
    } else assert.ok(queuedWindows(backup)[0].completing);
    assert.ok(!existsSync(ref.dir));
    renameSync(backup, ref.dir);
    if (state === 'fallback' || state === 'undelivered') {
      const history = new RunHistory(ref.dir), [run] = history.records.values();
      history.save({ ...run, state: 'interrupted', ended: Date.now(), handoff: { reason: 'disconnected', text: 'Earlier interruption', delivered: state === 'fallback' } });
    }
    await window.session.prompt('Do not revive a conversation already ending');
    assert.equal(window.sent.length, 2, 'only the request and its handoff turn ran');
    await window.session.prompt('/complete');
    assert.equal(queuedWindows(ref.dir)[0].reason, 'complete');
    assert.equal(window.sent.length, 2, 'retry delivers the original handoff');
    const role = window.role();
    if (state === 'fallback') {
      assert.ok(role?.role === 'window' && !role.completed);
      assert.match(window.notes.join('\n'), /interrupted handoff.*manual recovery/);
      assert.doesNotMatch(window.notes.join('\n'), /Completed\./);
    } else assert.ok(role?.role === 'window' && role.completed);
  } finally { await window.close(); await owner?.close(); }
  if (state === 'undelivered') {
    const restarted = await start(dir); await restarted.close();
    assert.deepEqual(queuedWindows(ref.dir), []);
    assert.match(readRuns(ref.dir)[0].handoff?.text ?? '', /fixture reply/);
  } else if (state === 'fallback') {
    const restarted = await start(dir);
    try { assert.match(restarted.notes.join('\n'), /interrupted handoff.*manual recovery/); }
    finally { await restarted.close(); }
    assert.equal(queuedWindows(ref.dir)[0].text, 'fixture reply');
  }
});

test('a live retry replaces an unfinished interruption, including unread reports, exactly once', async () => {
  const dir = repository(), ref = project(dir), state = sandbox(), reports: string[] = [];
  const runtime = await ModelRuntime.create({ authPath: join(state, 'auth.json'), modelsPath: null, modelsStorePath: join(state, 'models.json'), refreshOnCreate: false });
  const memory = new Memory(ref.dir, async () => 'summary'), fallback = Promise.withResolvers<string>();
  const children = new Children(memory, new ModelRegistry(runtime), () => fixture, () => '', async text => { reports.push(text); }, assert.fail, ref.dir, {
    canPersist: () => { checkProjectIdentity(ref); return true; }, summarizeHandoff: () => fallback.promise,
  });
  const window = { id: 'retry', task: 'Private task', cwd: dir, model: 'fixture', thinking: 'off', pid: process.pid, completing: true };
  try {
    await children.adopt(window, { announce: false });
    const pending = children.endRemote(window.id, 'disconnected', { unread: ['Before retry'] });
    await assert.rejects(children.adopt({ ...window, completing: false }), /ending or ended/);
    await children.adopt(window);
    await children.endRemote(window.id, 'complete', { text: 'Final summary', unread: ['After retry'] });
    fallback.resolve('Interrupted summary'); await pending;
    assert.equal(reports.length, 1);
    assert.match(reports[0], /Final summary.*Before retry.*After retry/s);
    assert.equal(readRuns(ref.dir)[0].handoff?.reason, 'complete');
  } finally { fallback.resolve('Interrupted summary'); await children.close(); await memory.close(); }
});

test('a pending handoff retry keeps guidance still in the steering queue when completion failed', async () => {
  const dir = repository(), ref = project(dir), backup = join(sandbox(), 'original');
  const owner = await start(dir, { withTell: true }), id = 'pending-guidance';
  const manager = SessionManager.create(dir, join(sandbox(), 'sessions'));
  manager.appendCustomEntry(WINDOW_TYPE, { id, task: 'Original request' });
  let connected = false;
  const steered: string[] = [];
  // Keep the host's steering queue unconsumed and move the project while the
  // command waits for its busy turn to settle, before it can read that queue.
  const pi = {
    getActiveTools: () => [], setActiveTools() {}, getThinkingLevel: () => 'off',
    appendEntry: manager.appendCustomEntry.bind(manager), sendMessage: (message: { content: string }) => steered.push(message.content),
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: dir, mode: 'rpc', sessionManager: manager, isIdle: () => false, abort() {}, waitForIdle: async () => renameSync(ref.dir, backup),
    ui: { notify() {}, setStatus(key: string, value: string) { if (key === ROLE_STATUS) connected = JSON.parse(value).connected; } },
  } as unknown as ExtensionCommandContext;
  const window = await openRemoteWindow(pi, ctx, ref, { persistent: true });
  try {
    try {
      const tell = owner.session.agent.state.tools.find(tool => tool.name === 'tell')!;
      await tell.execute('test', { id, message: 'Keep this guidance' });
      for (let i = 0; i < 200 && !steered.length; i++) await sleep(10);
      assert.match(steered.join('\n'), /Keep this guidance/);
    } finally { await owner.close(); }
    for (let i = 0; i < 200 && connected; i++) await sleep(10);
    assert.equal(connected, false);
    await assert.rejects(window.complete(ctx), /Retry \/complete/);
    renameSync(backup, ref.dir);
    await window.complete(ctx);
    assert.deepEqual(queuedWindows(ref.dir)[0].undelivered, steered);
    assert.equal(window.completed, true);
  } finally { await window.close(); }
});

test('after a failed /complete, a persistent RPC window resumes normal delivery and suspends on close', async () => {
  const dir = repository(), ref = project(dir), owner = await start(dir);
  const window = await start(dir, { persist: true, lifecycle: true });
  try {
    try { await window.session.prompt('Initial request'); }
    finally { await owner.close(); }
    await waitDisconnected(window);
    const queue = join(ref.dir, 'remote-windows');
    if (existsSync(queue)) renameSync(queue, join(sandbox(), 'old-queue'));
    writeFileSync(queue, 'occupied');
    await window.session.prompt('/complete');
    assert.ok(window.notes.some(text => text.includes('remote-windows')));
    assert.equal(readFileSync(queue, 'utf8'), 'occupied');
    unlinkSync(queue);
    await window.session.prompt('Continue the same conversation');
    assert.equal(window.sent.length, 2);
    const [queued] = queuedWindows(ref.dir);
    assert.ok(queued && !queued.completing);
  } finally { await window.close(); }
  assert.equal(queuedWindows(ref.dir)[0].reason, undefined);
});

test('a persistent project window resumes and starts another conversation after /complete on the same worktree', async () => {
  const dir = join(sandbox(), 'release'); mkdirSync(dir); git(dir, 'init', '-q');
  const ref = project(dir); global('release');
  writeFileSync(join(ref.dir, 'AGENTS.md'), 'WORKTREE-ONLY');
  const owner = await start(dir);
  try {
    const first = await start(dir, { persist: true });
    const original = first.role();
    try {
      assert.ok(original?.role === 'window' && original.connected);
      await first.session.prompt('Start in this worktree');
    } finally { await first.close(); }
    const manager = SessionManager.open(first.manager.getSessionFile()!);
    const resumed = await start(sandbox(), { manager, persist: true, lifecycle: true });
    try {
      assert.deepEqual(resumed.role(), original);
      await resumed.session.prompt('/complete');
      const completed = resumed.role();
      assert.ok(completed?.role === 'window' && completed.completed);
      assert.ok(resumed.session.isIdle, 'the handoff turn finished before the next prompt');
      await resumed.session.prompt('Start a new topic');
      const next = resumed.role();
      assert.ok(next?.role === 'window' && next.connected && next.id !== original.id);
      assert.match(JSON.stringify(resumed.sent.at(-1)), /WORKTREE-ONLY/);
      assert.deepEqual(resumed.bindings(), [profileBinding(ref)]);
      assert.deepEqual(resumed.errors, []);
    } finally { await resumed.close(); }
  } finally { await owner.close(); }
});

test('worker and worker-window flags bypass the local project even with a non-profile display name', async () => {
  const dir = repository(), ref = project(dir), workspace = sandbox(), config = loadConfig(ref.dir);
  writeFileSync(join(workspace, 'context.json'), JSON.stringify({ view: '', instructions: 'FROM-HOME', settings: config, choice: config.subagent, session: 'main' }));
  const worker = await start(dir, { worker: workspace });
  try {
    assert.deepEqual(worker.errors, []);
    const window = await start(dir, { workerWindow: workspace, flag: 'Lab machine' });
    try {
      assert.deepEqual(window.errors, []);
      const role = window.role();
      assert.ok(role?.role === 'window' && role.connected && role.profile === 'Lab machine');
      await window.session.prompt('Use the worker');
      assert.match(JSON.stringify(window.sent), /FROM-HOME/);
      assert.deepEqual(worker.bindings(), []); assert.deepEqual(window.bindings(), []);
      assert.equal(await profileOwner(ref.dir), undefined);
    } finally { await window.close(); }
  } finally { await worker.close(); }
});

test('Escape after a connected owner closes selects plain Pi and leaves the ended conversation', async () => {
  const dir = repository(), ref = project(dir), owner = await start(dir, { mode: 'tui' });
  const picks = [`${resolveProfile(ref).name} (this project)`, 'Start a connected subagent conversation here', undefined];
  const pi = await start(dir, { mode: 'tui', lifecycle: true, ui: { select: async () => picks.shift() } }).finally(owner.close);
  try {
    for (let i = 0; i < 200 && !pi.notes.some(text => text.startsWith('Connection closed')); i++) await sleep(10);
    assert.ok(pi.notes.some(text => text.startsWith('Connection closed')));
    const before = pi.manager.getSessionId();
    await pi.session.prompt('/optchat profile');
    assert.notEqual(pi.manager.getSessionId(), before);
    assert.deepEqual(pi.bindings(), [profileBinding(null)]);
    await pi.session.prompt('Plain question');
    assert.equal(pi.sent.length, 1); assert.doesNotMatch(JSON.stringify(pi.sent), /You are OptChat/);
  } finally { await pi.close(); }
});

for (const name of ['Large Project', 'Large · PID 7 · Lab']) test(`the lock preserves the actual owner of project "${name}"`, async () => {
  const dir = join(sandbox(), name); mkdirSync(dir); git(dir, 'init', '-q');
  const ref = project(dir), pi = await start(dir, { mode: 'tui' });
  try {
    const owner = await profileOwner(ref.dir);
    assert.ok(owner); assert.equal(owner.profile, name); assert.equal(owner.pid, process.pid);
    assert.equal(owner.host, hostname()); assert.equal(realpathSync.native(owner.cwd), realpathSync.native(dir));
  }
  finally { await pi.close(); }
});

test('ordinary directories offer no project action and /new retains a manually selected global profile', async () => {
  const outside = await start(sandbox(), { mode: 'tui' });
  try {
    await outside.session.prompt('/optchat profile');
    assert.ok(outside.picks.every(choices => !choices.some(choice => choice.includes('project'))));
  } finally { await outside.close(); }
  const dir = repository(); project(dir); global('continued');
  const pi = await start(dir, { mode: 'tui', lifecycle: true, ui: { select: async () => 'continued' } });
  try {
    await pi.session.prompt('/optchat profile');
    await pi.session.prompt('Keep this global choice');
    await pi.host!.newSession();
    assert.deepEqual(pi.bindings(), [{ name: 'continued' }]);
  } finally { await pi.close(); }
});

test('a second Pi loads the extension from disk, sees the busy project in its picker, and can choose none', async () => {
  const dir = repository(), ref = project(dir), name = resolveProfile(ref).name;
  const owner = await start(dir, { mode: 'tui', fromFile: true });
  let screen = '';
  const drive = profilePickerUI(async () => 'none');
  const second = await start(dir, { mode: 'tui', lifecycle: true, fromFile: true, ui: { custom: async (factory, options) => drive(async (...args) => {
    const page = await factory(...args); screen = page.render(500).join('\n'); return page;
  }, options) } });
  try {
    assert.deepEqual(owner.picks, []); assert.deepEqual(second.picks, []);
    assert.deepEqual(second.notes, []);
    assert.ok(screen.includes(`${name} (this project) (in-use)`));
    assert.deepEqual(second.bindings(), [profileBinding(null)]);
    await second.session.prompt('Plain Pi still answers while the project is busy');
    assert.equal(second.sent.length, 1);
    assert.doesNotMatch(JSON.stringify(second.sent), /You are OptChat/);
    assert.deepEqual(owner.sent, []);
    assert.deepEqual(second.errors, []);
  } finally { await second.close(); await owner.close(); }
});

test('none survives /new and resume inside a project, and restores Pi tools, caching and compaction', async () => {
  const dir = repository(), ref = project(dir);
  const pi = await start(dir, { mode: 'tui', lifecycle: true, ui: { select: async () => 'none' } });
  let file: string;
  try {
    await pi.session.prompt('/optchat profile');
    assert.equal(await profileOwner(ref.dir), undefined, 'switching releases the project lock');
    assert.deepEqual(pi.session.getActiveToolNames(), []);
    await pi.session.prompt('Plain conversation');
    await pi.session.prompt('Another turn');
    assert.doesNotMatch(JSON.stringify(pi.sent), /You are OptChat/);
    assert.equal(await pi.session.extensionRunner.emitCacheWarmingDecision({ type: 'cache_warming_decision', action: 'warm',
      warmCost: 0.01, missCost: 0.1, continuationProbability: 0.5 }), 'warm');
    await pi.session.compact();
    assert.ok(pi.manager.getEntries().some(e => e.type === 'compaction'));
    file = pi.manager.getSessionFile()!;
    await pi.host!.newSession();
    assert.deepEqual(pi.bindings(), [profileBinding(null)]);
    assert.deepEqual(pi.errors, []);
  } finally { await pi.close(); }
  const resumed = await start(dir, { mode: 'tui', manager: SessionManager.open(file!) });
  try { assert.deepEqual(resumed.bindings(), [profileBinding(null)]); assert.deepEqual(resumed.picks, []); }
  finally { await resumed.close(); }
});

test('Escape at startup binds plain Pi through /new and resume, even if a project profile appears later', async () => {
  const dir = repository(), pi = await start(dir, { mode: 'tui', lifecycle: true });
  let file: string;
  try {
    assert.equal(pi.picks.length, 1, 'the fixture presses Escape in the startup picker');
    assert.deepEqual(pi.bindings(), [profileBinding(null)]);
    assert.deepEqual(pi.session.getActiveToolNames(), []);
    await pi.session.prompt('Plain Pi after Escape');
    assert.equal(pi.sent.length, 1);
    assert.doesNotMatch(JSON.stringify(pi.sent), /You are OptChat/);
    file = pi.manager.getSessionFile()!;
    const original = pi.manager.getSessionId();
    await pi.session.prompt('/optchat profile');
    assert.equal(pi.manager.getSessionId(), original, 'Escape when already in plain Pi keeps the conversation');
    project(dir);
    await pi.host!.newSession();
    assert.deepEqual(pi.bindings(), [profileBinding(null)]);
    assert.equal(pi.picks.length, 2, '/new kept the choice without a picker');
    assert.deepEqual(pi.errors, []);
  } finally { await pi.close(); }
  const resumed = await start(dir, { mode: 'tui', manager: SessionManager.open(file!) });
  try { assert.deepEqual(resumed.bindings(), [profileBinding(null)]); assert.deepEqual(resumed.picks, []); }
  finally { await resumed.close(); }
});

test('Escape with a loaded project keeps its session, binding and tools', async () => {
  const dir = repository(), ref = project(dir), pi = await start(dir, { mode: 'tui', lifecycle: true });
  try {
    const sessionId = pi.manager.getSessionId(), tools = pi.session.getActiveToolNames();
    await pi.session.prompt('/optchat profile');
    assert.equal(pi.manager.getSessionId(), sessionId);
    assert.deepEqual(pi.bindings(), [profileBinding(ref)]);
    assert.deepEqual(pi.session.getActiveToolNames(), tools);
    assert.ok(await profileOwner(ref.dir), 'the current profile remains open');
    assert.deepEqual(pi.errors, []);
  } finally { await pi.close(); }
});

test('a global default loads quietly outside projects; a project overrides it but cannot replace the default', async () => {
  const dir = repository(), ref = project(dir); global('preferred');
  saveDefaultProfile('preferred');
  try {
    for (const [cwd, expected] of [[sandbox(), { name: 'preferred' }], [dir, profileBinding(ref)]] as const) {
      const pi = await start(cwd, { mode: 'tui' });
      try { assert.deepEqual(pi.bindings(), [expected]); assert.deepEqual(pi.picks, []); assert.deepEqual(pi.errors, []); }
      finally { await pi.close(); }
    }
    assert.throws(() => Reflect.apply(saveDefaultProfile, undefined, [ref]), /Only global profiles/);
    assert.equal(readDefaultProfile(), 'preferred');
    const picks = [`D:${resolveProfile(ref).name} (this project)`, undefined];
    const pi = await start(dir, { mode: 'tui', ui: { select: async () => picks.shift() } });
    try {
      const sessionId = pi.manager.getSessionId();
      await pi.session.prompt('/optchat profile');
      assert.deepEqual(picks, []);
      assert.equal(readDefaultProfile(), 'preferred');
      assert.equal(pi.manager.getSessionId(), sessionId);
      assert.deepEqual(pi.bindings(), [profileBinding(ref)]); assert.deepEqual(pi.errors, []);
    } finally { await pi.close(); }
  } finally { saveDefaultProfile(null); }
});

test('project defaults saved by older builds are ignored outside their worktree, without deleting project data', async () => {
  const dir = repository(), ref = project(dir);
  const path = join(process.env.OPTCHAT_HOME!, 'default-profile'), saved = `${JSON.stringify(ref)}\n`;
  mkdirSync(process.env.OPTCHAT_HOME!, { recursive: true });
  writeFileSync(path, saved);
  try {
    assert.equal(readDefaultProfile(), undefined);
    const elsewhere = await start(sandbox(), { mode: 'tui' });
    try {
      assert.equal(elsewhere.picks.length, 1);
      assert.ok(elsewhere.picks[0].every(label => !label.includes('(project)') && !label.includes('(this project)')));
      assert.deepEqual(elsewhere.bindings(), [profileBinding(null)]);
      assert.deepEqual(elsewhere.errors, []);
      assert.equal(await profileOwner(ref.dir), undefined, 'the old default did not open the project');
    } finally { await elsewhere.close(); }
    const local = await start(dir, { mode: 'tui' });
    try {
      assert.deepEqual(local.picks, []); assert.deepEqual(local.bindings(), [profileBinding(ref)]); assert.deepEqual(local.errors, []);
    } finally { await local.close(); }
    assert.equal(readFileSync(path, 'utf8'), saved, 'discovery does not rewrite the old preference');
    assert.ok(existsSync(join(ref.dir, 'config.json')));
  } finally { saveDefaultProfile(null); }
});

test('a busy saved default opens the picker and marks only the other instance as in-use', async () => {
  const dir = sandbox(); global('busy-default'); saveDefaultProfile('busy-default');
  let screen = '';
  const inspect: ExtensionUIContext['custom'] = async (factory, options) => profilePickerUI(async () => undefined)(async (...args) => {
    const page = await factory(...args); screen = page.render(500).join('\n'); return page;
  }, options);
  const owner = await start(dir, { mode: 'tui', ui: { custom: inspect } });
  const second = await start(dir, { mode: 'tui', lifecycle: true, ui: { custom: inspect } });
  try {
    assert.deepEqual(second.notes, []);
    assert.match(screen, /busy-default \(in-use\) \(default\)/);
    assert.deepEqual(second.bindings(), [profileBinding(null)], 'Escape after a failed autoload selects plain Pi');
    await second.session.prompt('Plain Pi after leaving the busy profile picker');
    assert.equal(second.sent.length, 1);
    assert.doesNotMatch(JSON.stringify(second.sent), /You are OptChat/);
    assert.equal(readDefaultProfile(), 'busy-default');
    assert.deepEqual(second.errors, []);
    await owner.session.prompt('/optchat profile');
    assert.match(screen, /busy-default \(default\)/);
    assert.doesNotMatch(screen, /busy-default \(in-use\)/);
  } finally { await second.close(); await owner.close(); saveDefaultProfile(null); }
});

test('explicitly activating a profile in plain RPC restores its memory tools', async () => {
  global('activate');
  const pi = await start(sandbox());
  try {
    assert.deepEqual(pi.session.getActiveToolNames(), []);
    await pi.session.prompt('/optchat profile activate');
    assert.deepEqual(pi.session.getActiveToolNames().sort(), ['date', 'zoom']);
    await pi.session.prompt('Use this memory');
    assert.match(JSON.stringify(pi.sent), /You are OptChat/);
    assert.deepEqual(pi.errors, []);
  } finally { await pi.close(); }
});
