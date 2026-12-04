import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { controlImport, historyRoots, previewImport, readImport, readMemory, scanLocal, startImport, type Conversation, type ImportStatus } from '../src/files.ts';
import { Memory } from '../src/memory.ts';
import { bytes, head, NODE } from '../src/core/memory.ts';
import { pendingImport, prepareImport, runImport } from '../src/import/job.ts';
import { estimate, parseSelection } from '../src/import/plan.ts';
import { createProfile, describeOwner, loadConfig, lockProfile, memoryDirectory, profilePath, saveConfig, type ModelChoice } from '../src/profiles.ts';
import { COMPACT } from '../src/core/prompts.ts';
import { emptyUsage } from '../src/usage.ts';
import { removeDir } from './support.ts';

const lines = (path: string, items: unknown[]) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, items.map(i => JSON.stringify(i)).join('\n') + '\n'); };
// Over a node's 512 bytes, so each needs a summary from the compactor.
const long = (what: string) => `${what} `.repeat(120);
/** A Claude Code and a Codex conversation under `home`, Codex's a day earlier. */
function histories(home: string) {
  const claude = (uuid: string, role: 'user' | 'assistant', text: string) => ({ type: role, uuid, sessionId: 'claude-1', cwd: '/app', timestamp: '2026-03-02T10:00:00.000Z',
    message: { role, content: role === 'user' ? text : [{ type: 'text', text }], ...role === 'assistant' && { stop_reason: 'end_turn' } } });
  lines(join(home, '.claude/projects/app/claude-1.jsonl'), [claude('u1', 'user', long('claude question')), claude('a1', 'assistant', long('claude answer'))]);
  const row = (payload: unknown) => ({ type: 'response_item', timestamp: '2026-03-01T10:00:00.000Z', payload });
  lines(join(home, '.codex/sessions/codex-1.jsonl'), [
    { type: 'session_meta', timestamp: '2026-03-01T10:00:00.000Z', payload: { id: 'codex-1', cwd: '/app', timestamp: '2026-03-01T10:00:00.000Z' } },
    row({ type: 'message', role: 'user', content: [{ type: 'input_text', text: long('codex question') }] }),
    row({ type: 'message', role: 'assistant', channel: 'final', content: [{ type: 'output_text', text: long('codex answer') }] }),
  ]);
}
async function scanned(home: string) {
  const [claude, codex] = await Promise.all([scanLocal('claude', await historyRoots('claude', home)), scanLocal('codex', await historyRoots('codex', home))]);
  return [...claude.conversations, ...codex.conversations];
}
const temp = (name: string) => mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), name));

test('an app scans a home of its choosing and previews conversations from several sources at once', async () => {
  const dir = temp('oc-import-preview-'), home = join(dir, 'home'), oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = join(dir, 'optchat');
  try {
    histories(home); createProfile('fixture');
    const conversations = await scanned(home);
    assert.deepEqual(conversations.map(c => [c.source, c.id]), [['claude', 'claude-1'], ['codex', 'codex-1']]);
    const preview = await previewImport(profilePath('fixture'), conversations);
    assert.deepEqual([preview.conversations, preview.added, preview.skipped, preview.warnings, preview.memory], [2, 4, 0, [], { messages: 0, summaries: 0 }]);
    // Empty memory: rebuild indexes the same text, and both count the two conversation notes too.
    assert.ok(preview.append.tokens > 4 * 120 * 3 && preview.append.tokens === preview.rebuild.tokens);
    assert.ok(preview.append.summaries >= 6);
    assert.deepEqual([preview.append.longLeaves, preview.rebuild.longLeaves], [4, 4]);
  } finally {
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});

test('estimate and previewImport count exact longLeaves (> NODE bytes with head) for append and rebuild', async () => {
  const dir = temp('oc-import-leaves-'), home = join(dir, 'home'), oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = join(dir, 'optchat');
  let memory: Memory | undefined;
  try {
    createProfile('fixture');
    const profile = profilePath('fixture');
    memory = new Memory(profile, async () => 'summary');
    // Existing memory: 1 short native, 1 exact 512-byte native (<= NODE, not long), 1 long native (> NODE).
    memory.append('user', 'short native', '2026-03-01T00:00:00.000Z');
    const exactNative = 'x'.repeat(NODE - bytes('user: '));
    assert.equal(bytes(`user: ${exactNative}`), NODE);
    memory.append('user', exactNative, '2026-03-01T00:01:00.000Z');
    memory.append('talk', `${exactNative}z`, '2026-03-01T00:02:00.000Z');
    await memory.settle(undefined, 'tree');
    await memory.close();

    // Direct estimate() check including UTF-8 multi-byte chars and [IMP <day>] head length.
    const impHead = head({ kind: 'user', date: '2026-03-02T10:00:00.000Z', origin: { source: 'claude', conversation: 'c', message: 'm', title: 't' } });
    const exactImp = 'a'.repeat(NODE - bytes(`${impHead}: `));
    const overByHead = 'a'.repeat(NODE - bytes('user: ')); // <= 512 without [IMP ...], > 512 with [IMP ...]
    const utf8Over = 'é'.repeat(250); // 250 chars, 500 UTF-8 bytes + head > 512
    const staged = [
      { kind: 'user' as const, text: exactImp, date: '2026-03-02T10:00:00.000Z', receipt: 'import:1', origin: { source: 'claude', conversation: 'c', message: '1', title: 't' } },
      { kind: 'user' as const, text: overByHead, date: '2026-03-02T10:01:00.000Z', receipt: 'import:2', origin: { source: 'claude', conversation: 'c', message: '2', title: 't' } },
      { kind: 'user' as const, text: utf8Over, date: '2026-03-02T10:02:00.000Z', receipt: 'import:3', origin: { source: 'claude', conversation: 'c', message: '3', title: 't' } },
    ];
    assert.equal(estimate(memory, staged, 'append').longLeaves, 2);
    assert.equal(estimate(memory, staged, 'rebuild').longLeaves, 3);

    // End-to-end previewImport: short message, boundary message pushed over 512 by [IMP <day>], and short conversation note.
    const claude = (uuid: string, role: 'user' | 'assistant', text: string) => ({ type: role, uuid, sessionId: 'c1', cwd: '/app', timestamp: '2026-03-02T10:00:00.000Z',
      message: { role, content: role === 'user' ? text : [{ type: 'text', text }], ...role === 'assistant' && { stop_reason: 'end_turn' } } });
    lines(join(home, '.claude/projects/app/c1.jsonl'), [claude('u1', 'user', exactImp), claude('a1', 'assistant', overByHead)]);
    const { conversations } = await scanLocal('claude', await historyRoots('claude', home));
    const preview = await previewImport(profile, conversations);
    assert.deepEqual([preview.append.longLeaves, preview.rebuild.longLeaves], [1, 2]);
  } finally {
    await memory?.close();
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});

test('parseSelection accepts valid model, strips extra keys, and rejects invalid model', () => {
  const base = { mode: 'append', conversations: [{ source: 'claude', id: '1', file: '/tmp/1.jsonl', title: 't', project: '/app', date: '2026-03-01T00:00:00.000Z', size: 10 }] };
  const without = parseSelection(JSON.stringify(base));
  assert.equal('model' in without, false);

  const valid = parseSelection(JSON.stringify({ ...base, model: { provider: 'anthropic', model: 'claude-haiku-4-5', thinking: 'low', extra: 'dropped' } }));
  assert.deepEqual(valid.model, { provider: 'anthropic', model: 'claude-haiku-4-5', thinking: 'low' });

  for (const bad of [null, 'anthropic/claude', {}, { provider: '', model: 'm', thinking: 'off' }, { provider: 'p', model: '', thinking: 'off' },
    { provider: 'p', model: 'm', thinking: 'huge' }, { provider: 1, model: 'm', thinking: 'off' }]) {
    assert.throws(() => parseSelection(JSON.stringify({ ...base, model: bad })), /Invalid import selection/);
  }
});

test('prepareImport, pendingImport, readImport and completion persist and expose the import model override', async () => {
  const dir = temp('oc-import-model-job-'), old = new Memory(dir, async () => 'summary');
  try {
    await old.close();
    const override: ModelChoice = { provider: 'anthropic', model: 'claude-haiku-4-5', thinking: 'low' };
    const job = prepareImport(dir, old, [{ kind: 'user', text: 'hello', date: '2026-01-01T00:00:00.000Z', receipt: 'import:one' }], 'append', 0,
      { ...override, extra: 'ignored' } as ModelChoice);
    assert.ok(job);
    assert.deepEqual(job.model, override);
    assert.deepEqual(pendingImport(dir)?.model, override);

    // Never-run paused status exposes model.
    const neverRun = await readImport(dir);
    assert.equal(neverRun.state, 'paused');
    assert.deepEqual(neverRun.model, override);

    // Status-file-backed running/paused/failed status exposes model.
    writeFileSync(join(dir, 'imports', 'status.json'), JSON.stringify({ id: job.id, state: 'paused', pid: process.pid, messages: 0, summaries: 0 }));
    const withStatus = await readImport(dir);
    assert.deepEqual(withStatus.state !== 'idle' && withStatus.model, override);

    // Corrupted model in pending.json is refused.
    const pendingPath = join(dir, 'imports', 'pending.json');
    const validRaw = readFileSync(pendingPath, 'utf8');
    writeFileSync(pendingPath, JSON.stringify({ ...job, model: { provider: '', model: 'm', thinking: 'off' } }));
    assert.throws(() => pendingImport(dir), /Invalid import journal/);
    writeFileSync(pendingPath, validRaw);

    // Completion writes model into imports/<id>.json.
    await runImport(dir, async () => 'summary', AbortSignal.timeout(5000));
    assert.equal((await readImport(dir)).state, 'idle');
    const saved = JSON.parse(readFileSync(join(dir, 'imports', `${job.id}.json`), 'utf8')) as { model?: ModelChoice };
    assert.deepEqual(saved.model, override);
  } finally { await old.close(); removeDir(dir); }
});

test('a pending import reads paused with its last numbers once its Pi is gone, and running while that Pi holds the profile', async () => {
  const dir = temp('oc-import-status-'), old = new Memory(dir, async () => 'summary');
  try {
    await old.close();
    const job = prepareImport(dir, old, [{ kind: 'user', text: 'hello', date: '2026-01-01T00:00:00.000Z', receipt: 'import:one' }], 'append');
    assert.ok(job);
    assert.equal((await readImport(dir)).state, 'paused', 'staged but never run');
    writeFileSync(join(dir, 'imports', 'status.json'), JSON.stringify({ id: job.id, state: 'running', pid: process.pid, messages: 1, summaries: 0, error: 'rate limited' }));
    assert.deepEqual(await readImport(dir), { state: 'paused', mode: 'append', created: job.created, added: 1, skipped: 0, messages: 1, total: 1, summaries: 0, error: 'rate limited' });
    const unlock = await lockProfile(dir, describeOwner({ profile: 'fixture', pid: process.pid, host: 'here', cwd: dir }));
    try { assert.equal((await readImport(dir)).state, 'running'); } finally { await unlock(); }
    // A run that can't start says why, for an app that only polls.
    rmSync(join(dir, job.target, 'staged.jsonl'));
    await assert.rejects(runImport(dir, async () => 'summary', AbortSignal.timeout(5000)), /staging data is missing/);
    const failed = await readImport(dir);
    assert.deepEqual(failed.state !== 'idle' && [failed.state, failed.error], ['failed', 'Import staging data is missing; original memory remains intact.']);
  } finally { await old.close(); removeDir(dir); }
});

test('an app starts, pauses, resumes and discards an import in the Pi that owns the profile', async () => {
  const dir = temp('oc-import-app-'), home = join(dir, 'home'), oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = join(dir, 'optchat');
  // The compactor holds its summaries until the test opens the gate, so the import is still running when it is paused.
  let open = false;
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  runtime.registerProvider('fixture', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(m, context, options) {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'summary' }], api: m.api, provider: m.provider, model: m.id,
        timestamp: Date.now(), stopReason: 'stop', usage: emptyUsage() };
      void (async () => {
        if (context.messages.some(x => x.role === 'system' && x.content === COMPACT)) while (!open && !options?.signal?.aborted) await sleep(10);
        if (options?.signal?.aborted) stream.push({ type: 'error', reason: 'aborted', error: { ...message, stopReason: 'aborted' } });
        else stream.push({ type: 'done', reason: 'stop', message });
        stream.end();
      })();
      return stream;
    },
  });
  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  const quit = async () => { if (session) { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); session = undefined; } };
  const settled = async (state: ImportStatus['state']) => {
    for (let i = 0; i < 500; i++) { const now = await readImport(profile); if (now.state === state) return now; await sleep(20); }
    throw new Error(`import never became ${state}`);
  };
  const profile = join(dir, 'optchat', 'profiles', 'fixture');
  try {
    histories(home); createProfile('fixture');
    assert.equal(profilePath('fixture'), profile);
    const fixture = { provider: 'fixture', model: 'fixture', thinking: 'off' as const };
    saveConfig(profile, { ...loadConfig(profile), compactor: fixture, subagent: fixture });
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager,
      noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat] });
    await loader.reload();
    const manager = SessionManager.inMemory(dir);
    manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    const opened = (await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), resourceLoader: loader, settingsManager, sessionManager: manager })).session;
    session = opened;
    // As Pi's new session after an import: the profile closes and opens again, on the memory the import switched to.
    const newSession = async () => {
      await opened.extensionRunner.emit({ type: 'session_shutdown', reason: 'new' });
      await opened.extensionRunner.emit({ type: 'session_start', reason: 'new' });
      return { cancelled: false };
    };
    const cancelled = async () => ({ cancelled: false });
    await opened.bindExtensions({ uiContext: opened.extensionRunner.getUIContext(), mode: 'tui',
      commandContextActions: { waitForIdle: async () => {}, newSession, fork: cancelled, navigateTree: cancelled, switchSession: cancelled, reload: async () => {} } });

    const conversations: Conversation[] = await scanned(home);
    const started = await startImport(profile, { conversations, mode: 'append' });
    // Two messages and a note for each conversation.
    assert.deepEqual([started.state, started.state !== 'idle' && [started.added, started.total, started.mode]], ['running', [6, 6, 'append']]);
    await assert.rejects(startImport(profile, { conversations, mode: 'append' }), /already open/);

    const paused = await controlImport(profile, 'pause');
    assert.equal(paused.state, 'paused');
    assert.deepEqual(await readImport(profile), paused);

    // Right after the pause: the owner is still opening its new session, which the request waits for.
    open = true;
    await controlImport(profile, 'resume');
    const done = await settled('idle');
    assert.deepEqual(done.state === 'idle' && done.last && [done.last.added, done.last.mode], [6, 'append']);
    // One run, two sources, in date order: Codex's conversation started a day earlier.
    const memory = await readMemory(memoryDirectory(profile));
    assert.deepEqual(memory.entries().map(e => [e.origin?.source, e.kind]),
      [['codex', 'note'], ['codex', 'user'], ['codex', 'talk'], ['claude', 'note'], ['claude', 'user'], ['claude', 'talk']]);
    await assert.rejects(startImport(profile, { conversations, mode: 'append' }), /Nothing new to import \(4 messages already present\)/);

    // A pending import outlives its Pi: it reads paused, and an app discards it without one.
    open = false;
    lines(join(home, '.claude/projects/app/claude-2.jsonl'), [{ type: 'user', uuid: 'u2', sessionId: 'claude-2', cwd: '/app', timestamp: '2026-03-03T10:00:00.000Z', message: { role: 'user', content: long('later') } }]);
    // Claude's first conversation is in memory already: its two messages count as skipped.
    const claude = (await scanned(home)).filter(c => c.source === 'claude');
    const again = await startImport(profile, { conversations: claude, mode: 'append' });
    assert.deepEqual(again.state === 'running' && [again.added, again.skipped], [2, 2]);
    await quit();
    assert.equal((await readImport(profile)).state, 'paused');
    const discarded = await controlImport(profile, 'discard');
    assert.deepEqual(discarded.state === 'idle' && discarded.last?.added, 6, 'back to idle, the earlier import still the last one');
    assert.equal((await readMemory(memoryDirectory(profile))).root.length, 6);
  } finally {
    open = true; await quit();
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});

test('an import started with a model override uses it across pause and resume without changing config.compactor', async () => {
  const dir = temp('oc-import-model-app-'), home = join(dir, 'home'), oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = join(dir, 'optchat');
  let open = false;
  const calls: { model: string; reasoning: unknown }[] = [];
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  runtime.registerProvider('fixture', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [
      { id: 'default-compactor', name: 'Default', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 },
      { id: 'import-override', name: 'Override', reasoning: true, thinkingLevelMap: { off: null, low: 'low' }, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 },
    ],
    streamSimple(m, context, options) {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'summary' }], api: m.api, provider: m.provider, model: m.id,
        timestamp: Date.now(), stopReason: 'stop', usage: emptyUsage() };
      const isCompact = context.messages.some(x => x.role === 'system' && x.content === COMPACT);
      if (isCompact) calls.push({ model: m.id, reasoning: options?.reasoning });
      void (async () => {
        if (isCompact) while (!open && !options?.signal?.aborted) await sleep(10);
        if (options?.signal?.aborted) stream.push({ type: 'error', reason: 'aborted', error: { ...message, stopReason: 'aborted' } });
        else stream.push({ type: 'done', reason: 'stop', message });
        stream.end();
      })();
      return stream;
    },
  });
  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  const quit = async () => { if (session) { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); session = undefined; } };
  const wait = async (predicate: () => Promise<boolean> | boolean, label: string) => {
    for (let i = 0; i < 500; i++) { if (await predicate()) return; await sleep(20); }
    throw new Error(`timed out waiting for ${label}`);
  };
  const profile = join(dir, 'optchat', 'profiles', 'fixture');
  try {
    histories(home); createProfile('fixture');
    const defaultCompactor: ModelChoice = { provider: 'fixture', model: 'default-compactor', thinking: 'off' };
    const override: ModelChoice = { provider: 'fixture', model: 'import-override', thinking: 'low' };
    saveConfig(profile, { ...loadConfig(profile), compactor: defaultCompactor, subagent: defaultCompactor });
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager,
      noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat] });
    await loader.reload();
    const manager = SessionManager.inMemory(dir);
    manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    const opened = (await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'default-compactor'), resourceLoader: loader, settingsManager, sessionManager: manager })).session;
    session = opened;
    const newSession = async () => {
      await opened.extensionRunner.emit({ type: 'session_shutdown', reason: 'new' });
      await opened.extensionRunner.emit({ type: 'session_start', reason: 'new' });
      return { cancelled: false };
    };
    const cancelled = async () => ({ cancelled: false });
    await opened.bindExtensions({ uiContext: opened.extensionRunner.getUIContext(), mode: 'tui',
      commandContextActions: { waitForIdle: async () => {}, newSession, fork: cancelled, navigateTree: cancelled, switchSession: cancelled, reload: async () => {} } });

    const conversations: Conversation[] = await scanned(home);
    // An unoffered model or thinking level is refused before staging anything.
    await assert.rejects(startImport(profile, { conversations, mode: 'append', model: { provider: 'fixture', model: 'missing', thinking: 'off' } }), /not offered by this Pi/);
    await assert.rejects(startImport(profile, { conversations, mode: 'append', model: { provider: 'fixture', model: 'default-compactor', thinking: 'high' } }), /not offered by this Pi/);
    assert.equal((await readImport(profile)).state, 'idle');

    const started = await startImport(profile, { conversations, mode: 'append', model: override });
    assert.equal(started.state, 'running');
    assert.deepEqual(started.model, override);
    await wait(() => calls.length > 0, 'compactor call before pause');
    const callsBeforePause = calls.length;

    const paused = await controlImport(profile, 'pause');
    assert.equal(paused.state, 'paused');
    assert.deepEqual(paused.model, override);

    open = true;
    await controlImport(profile, 'resume');
    await wait(async () => (await readImport(profile)).state === 'idle', 'import completion');

    assert.ok(calls.length > callsBeforePause, 'resumed import made further compactor calls');
    assert.ok(calls.every(c => c.model === 'import-override' && c.reasoning === 'low'), `expected every call to use override, got ${JSON.stringify(calls)}`);
    assert.deepEqual(loadConfig(profile).compactor, defaultCompactor, 'profile compactor config stayed untouched');
    const completedFiles = readdirSync(join(profile, 'imports')).filter(f => /^[a-f0-9-]{36}\.json$/.test(f));
    assert.equal(completedFiles.length, 1);
    const completed = JSON.parse(readFileSync(join(profile, 'imports', completedFiles[0]), 'utf8')) as { model?: ModelChoice };
    assert.deepEqual(completed.model, override);
  } finally {
    open = true; await quit();
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});
