import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAssistantMessageEventStream, type AssistantMessage, type Context } from '@earendil-works/pi-ai';
import { createAgentSession, createEventBus, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionFactory } from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { checkPatch, createProfile, defaults, loadConfig, profilePath, saveConfig, type ProfileConfig } from '../src/profiles.ts';
import { readImage, readMemory, updateConfig } from '../src/files.ts';
import { COMPACT } from '../src/core/prompts.ts';
import { emptyUsage } from '../src/usage.ts';
import { removeDir } from './support.ts';

const model = { provider: 'fixture', model: 'fixture', thinking: 'off' } as const;
const ONE_PIXEL_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0s8AAAAASUVORK5CYII=';

async function until(condition: () => boolean, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out');
    await new Promise(r => setTimeout(r, 10));
  }
}

async function openSession(dir: string, name: string, onTurn: (context: Context) => void, logIdleCustomTypes?: string[], extraExtensions: ExtensionFactory[] = []) {
  createProfile(name);
  const profile = profilePath(name);
  saveConfig(profile, { ...loadConfig(profile), compactor: model, ...(logIdleCustomTypes ? { logIdleCustomTypes } : {}) });
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  runtime.registerProvider('fixture', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(m, context) {
      const isCompact = context.messages.some(msg => msg.role === 'system' && msg.content === COMPACT);
      if (!isCompact) onTurn(structuredClone(context));
      const reply: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: isCompact ? 'summary' : 'ok' }],
        api: m.api, provider: m.provider, model: m.id, timestamp: Date.now(), stopReason: 'stop', usage: emptyUsage() };
      const stream = createAssistantMessageEventStream();
      void Promise.resolve().then(() => { stream.push({ type: 'done', reason: 'stop', message: reply }); stream.end(); });
      return stream;
    },
  });
  const eventBus = createEventBus();
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
  const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager, eventBus,
    noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [...extraExtensions, optchat] });
  await loader.reload();
  const manager = SessionManager.inMemory(dir);
  manager.appendCustomEntry('optchat.profile', { name });
  const { session } = await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'),
    resourceLoader: loader, settingsManager, sessionManager: manager, tools: ['zoom'] });
  const statuses: string[] = [];
  const baseUI = session.extensionRunner.getUIContext();
  await session.bindExtensions({ mode: 'tui', uiContext: { ...baseUI, setStatus(key, text) { if (key === 'optchat' && text) statuses.push(text); baseUI.setStatus(key, text); } } });
  const close = async () => { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); };
  return { session, profile, eventBus, statuses, close };
}

test('logIdleCustomTypes defaults to [], round-trips through config, and validates inputs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-idle-config-'));
  try {
    assert.deepEqual(defaults.logIdleCustomTypes, []);
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ compactor: defaults.compactor, subagent: defaults.subagent }));
    assert.deepEqual(loadConfig(dir).logIdleCustomTypes, []);

    const saved: ProfileConfig = { ...loadConfig(dir), logIdleCustomTypes: ['ext-turn'] };
    saveConfig(dir, saved);
    assert.deepEqual(loadConfig(dir).logIdleCustomTypes, ['ext-turn']);

    const patched = await updateConfig(dir, { logIdleCustomTypes: ['ext-turn', 'custom-sync'] });
    assert.deepEqual(patched.logIdleCustomTypes, ['ext-turn', 'custom-sync']);
    assert.deepEqual(loadConfig(dir).logIdleCustomTypes, ['ext-turn', 'custom-sync']);

    for (const bad of ['ext-turn', [123], [''], ['   '], null, {}]) {
      assert.throws(() => checkPatch({ logIdleCustomTypes: bad }), /logIdleCustomTypes must be an array of non-empty strings/);
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ ...saved, logIdleCustomTypes: bad }));
      assert.throws(() => loadConfig(dir), /Invalid profile config/);
    }
  } finally { removeDir(dir); }
});

test('idle custom messages are ignored by default and logged only for configured display types', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-idle-custom-'));
  const oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = dir;
  const turns: Context[] = [];
  let cleanup: (() => Promise<void>) | undefined;
  try {
    // 1. Default [] ignores idle custom messages even when display: true
    {
      const ctx = await openSession(dir, 'default-off', t => turns.push(t));
      cleanup = ctx.close;
      await ctx.session.sendCustomMessage({ customType: 'ext-turn', content: 'Stay unlogged by default', display: true }, { triggerTurn: false });
      ctx.eventBus.emit('pi:custom_message', { customType: 'ext-turn' });
      await ctx.close(); cleanup = undefined;
      assert.equal(turns.length, 0);
      const mem = await readMemory(ctx.profile);
      try { assert.equal(mem.root.length, 0); } finally { await mem.close(); }
    }

    // 2. Configured ["ext-turn"] logs displayed ext-turn messages without starting a turn, preserves images, checkpoints, and ignores unlisted/hidden ones
    {
      const ctx = await openSession(dir, 'enabled', t => turns.push(t), ['ext-turn']);
      cleanup = ctx.close;
      await ctx.session.sendCustomMessage({ customType: 'ext-turn', content: 'External turn 1', display: true }, { triggerTurn: false });
      ctx.eventBus.emit('pi:custom_message', { customType: 'ext-turn' });
      await ctx.session.sendCustomMessage({ customType: 'ext-history', content: 'Unlisted replay', display: true }, { triggerTurn: false });
      ctx.eventBus.emit('pi:custom_message', { customType: 'ext-history' });
      await ctx.session.sendCustomMessage({ customType: 'ext-turn', content: 'Hidden payload', display: false }, { triggerTurn: false });
      ctx.eventBus.emit('pi:custom_message', { customType: 'ext-turn' });
      await ctx.session.sendCustomMessage({
        customType: 'ext-turn',
        content: [{ type: 'text', text: 'Screenshot attached' }, { type: 'image', data: ONE_PIXEL_PNG, mimeType: 'image/png' }],
        display: true,
      }, { triggerTurn: false });
      ctx.eventBus.emit('pi:custom_message', { customType: 'ext-turn' });

      await until(() => ctx.statuses.some(line => line.includes('2 messages')));
      assert.equal(turns.length, 0, 'triggerTurn: false must not start a local model turn');
      await until(() => {
        try { return execFileSync('git', ['-C', ctx.profile, 'log', '--oneline'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).includes('Save OptChat memory'); }
        catch { return false; }
      });

      // Idle custom message appended without pi:custom_message still syncs before the next turn
      await ctx.session.sendCustomMessage({ customType: 'ext-turn', content: 'Synced before turn', display: true }, { triggerTurn: false });
      await ctx.session.prompt('What happened?');
      assert.equal(turns.length, 1);
      const sent = JSON.stringify(turns[0].messages);
      assert.ok(sent.includes('External turn 1'));
      assert.ok(sent.includes('Synced before turn'));
      assert.ok(!sent.includes('Unlisted replay'));
      assert.ok(!sent.includes('Hidden payload'));

      await ctx.close(); cleanup = undefined;
      const mem = await readMemory(ctx.profile);
      try {
        assert.equal(mem.root.length, 5, 'three idle custom turns + prompt + assistant reply');
        assert.equal(mem.text(0), '[ext-turn] External turn 1');
        const imgMatch = mem.text(1).match(/\[image ([0-9a-f]{16})\]/);
        assert.ok(imgMatch, `expected saved image ref: ${mem.text(1)}`);
        assert.deepEqual(readImage(ctx.profile, imgMatch[1])?.data, Buffer.from(ONE_PIXEL_PNG, 'base64'));
        assert.equal(mem.text(2), '[ext-turn] Synced before turn');
      } finally { await mem.close(); }
    }
  } finally {
    if (cleanup) await cleanup();
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});

test('idle custom messages deferred during a pending import stay eligible once the import is cancelled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-idle-import-'));
  const oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = dir;
  const turns: Context[] = [];
  let cleanup: (() => Promise<void>) | undefined;
  try {
    const ctx = await openSession(dir, 'pending-import', t => turns.push(t), ['ext-turn']);
    cleanup = ctx.close;
    const importId = '00000000-0000-4000-8000-000000000001';
    const pendingPath = join(ctx.profile, 'imports', 'pending.json');
    mkdirSync(join(ctx.profile, 'imports'), { recursive: true });
    writeFileSync(pendingPath, JSON.stringify({
      id: importId, mode: 'append', previous: '.', target: `memories/${importId}`,
      created: new Date().toISOString(), added: 1, skipped: 0, total: 1, inputBytes: 10,
    }));

    await ctx.session.sendCustomMessage({ customType: 'ext-turn', content: 'Deferred during import', display: true }, { triggerTurn: false });
    ctx.eventBus.emit('pi:custom_message', { customType: 'ext-turn' });
    await new Promise(r => setTimeout(r, 50));
    assert.ok(!ctx.statuses.some(line => line.includes('1 messages')), 'must not log while import is pending');

    // Cancel the pending import and trigger sync again.
    rmSync(pendingPath);
    ctx.eventBus.emit('pi:custom_message', { customType: 'ext-turn' });

    await until(() => ctx.statuses.some(line => line.includes('1 messages')));
    assert.equal(turns.length, 0);

    await ctx.close(); cleanup = undefined;
    const mem = await readMemory(ctx.profile);
    try {
      assert.equal(mem.root.length, 1);
      assert.equal(mem.text(0), '[ext-turn] Deferred during import');
    } finally { await mem.close(); }
  } finally {
    if (cleanup) await cleanup();
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});

test('idle custom message emitted by an earlier extension in agent_settled is logged once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-idle-settled-'));
  const oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = dir;
  const turns: Context[] = [];
  let cleanup: (() => Promise<void>) | undefined;
  let emitted = false;
  const earlierExt: ExtensionFactory = pi => {
    pi.on('agent_settled', () => {
      if (emitted) return;
      emitted = true;
      pi.sendMessage({ customType: 'ext-turn', content: 'Posted during agent_settled', display: true }, { triggerTurn: false });
    });
  };
  try {
    const ctx = await openSession(dir, 'settled-ext', t => turns.push(t), ['ext-turn'], [earlierExt]);
    cleanup = ctx.close;
    await ctx.session.prompt('First turn');
    assert.equal(turns.length, 1);
    assert.equal(emitted, true);
    assert.ok(ctx.statuses.at(-1)?.includes('3 messages'), `expected settlement-time sync before shutdown, got: ${ctx.statuses.at(-1)}`);

    await ctx.close(); cleanup = undefined;
    const mem = await readMemory(ctx.profile);
    try {
      assert.equal(mem.root.length, 3, 'prompt + assistant reply + agent_settled idle custom message');
      assert.equal(mem.text(2), '[ext-turn] Posted during agent_settled');
    } finally { await mem.close(); }
  } finally {
    if (cleanup) await cleanup();
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});
