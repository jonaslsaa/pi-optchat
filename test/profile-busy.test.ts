import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionContext, type ExtensionUIContext, type SessionStartEvent } from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { readDefaultProfile, saveDefaultProfile } from '../src/profile-picker.ts';
import { Memory } from '../src/memory.ts';
import { checkSocketPath, createProfile, isWindows, loadConfig, lockProfile, profilePath, profileSocket, saveConfig, SOCKET_PATH_LIMIT } from '../src/profiles.ts';
import { removeDir } from './support.ts';

const agentDir = process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), 'optchat-agent-'));
after(() => removeDir(agentDir));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function start(dir: string, ui: Partial<ExtensionUIContext>, bound?: string, talked = false, sessionStartEvent?: SessionStartEvent, options: { mode?: ExtensionContext['mode']; flag?: string } = {}) {
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null,
    modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  runtime.registerProvider('fixture', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
  });
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
  const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager,
    noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat] });
  await loader.reload();
  const manager = SessionManager.create(dir, join(dir, 'sessions'));
  if (bound) manager.appendCustomEntry('optchat.profile', { name: bound });
  if (talked) manager.appendMessage({ role: 'user', content: 'earlier turn', timestamp: Date.now() });
  const { session } = await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'),
    resourceLoader: loader, settingsManager, sessionManager: manager, sessionStartEvent, tools: ['zoom'] });
  const titles: string[] = [], errors: string[] = [];
  const uiContext: ExtensionUIContext = { ...session.extensionRunner.getUIContext(), setTitle: t => { titles.push(t); },
    notify: (text, type) => { if (type === 'error') errors.push(text); }, ...ui };
  if (options.flag) session.extensionRunner.setFlagValue('optchat-profile', options.flag);
  await session.bindExtensions({ uiContext, mode: options.mode ?? 'tui' });
  return { session, titles, errors, manager };
}

type Session = Awaited<ReturnType<typeof start>>['session'];

test('a busy profile offers to connect or pick another profile, and picking another opens it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-busy-'));
  const oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = join(dir, 'home');
  const sessions: Session[] = [];
  let unlock: (() => Promise<void>) | undefined;
  try {
    for (const name of ['busy', 'other', 'third']) {
      createProfile(name);
      const config = loadConfig(profilePath(name));
      saveConfig(profilePath(name), { ...config, compactor: { provider: 'fixture', model: 'fixture', thinking: 'off' }, subagent: { provider: 'fixture', model: 'fixture', thinking: 'off' } });
    }
    unlock = await lockProfile(profilePath('busy'), 'busy · PID 1 · elsewhere');

    // New session: pick `busy`, it's taken, choose "Back", then pick `other`.
    const asked: { title: string, options: string[] }[] = [];
    const picks = ['busy', 'Back', 'other'];
    const fresh = await start(dir, { select: async (title, options) => { asked.push({ title, options }); return picks.shift(); } });
    sessions.push(fresh.session);
    assert.deepEqual(asked.map(a => a.title.split('\n')[0]), ['OptChat profile', 'busy is open in another window', 'OptChat profile']);
    assert.match(asked[1].title, /busy · PID 1 · elsewhere/);
    assert.deepEqual(asked[1].options, ['Start a connected subagent conversation here', 'Back']);
    assert.equal(fresh.titles[0], 'π other');
    assert.deepEqual(fresh.errors, []);
    const bound = fresh.manager.getEntries().filter(e => e.type === 'custom' && e.customType === 'optchat.profile');
    assert.deepEqual(bound.map(e => e.type === 'custom' && e.data), [{ name: 'other' }], 'the session is bound to the profile actually opened');

    // `/optchat profile` makes a fresh session already bound to its pick; a busy pick can still go Back and rebind.
    const switchedPicks = ['Back', 'third']; // `other` is held by the session above
    const switched = await start(dir, { select: async () => switchedPicks.shift() }, 'busy');
    sessions.push(switched.session);
    assert.equal(switched.titles[0], 'π third');
    assert.deepEqual(switched.errors, []);
    const rebound = switched.manager.getEntries().filter(e => e.type === 'custom' && e.customType === 'optchat.profile');
    assert.deepEqual(rebound.map(e => e.type === 'custom' && e.data), [{ name: 'busy' }, { name: 'third' }], 'the latest binding wins');

    // A resumed conversation already belongs to `busy`, so it can only connect (or cancel), not switch.
    const resumedAsked: string[][] = [];
    const resumed = await start(dir, { select: async (_title, options) => { resumedAsked.push(options); return undefined; } }, 'busy', true);
    sessions.push(resumed.session);
    assert.deepEqual(resumedAsked, [['Start a connected subagent conversation here']]);
    assert.match(resumed.errors.join('\n'), /Profile already running/);
  } finally {
    for (const session of sessions) { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); }
    await unlock?.(); await sleep(50);
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});

test('a connected window whose original window closed can leave: /new, /resume, /fork and /optchat profile work again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-left-'));
  const oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = join(dir, 'home');
  let owner: Session | undefined, window: Session | undefined;
  try {
    createProfile('busy');
    owner = (await start(dir, {}, 'busy')).session;
    const notes: string[] = [], asked: string[] = [];
    const picks = ['Start a connected subagent conversation here', undefined];
    window = (await start(dir, { notify: text => { notes.push(text); }, select: async title => { asked.push(title.split('\n')[0]); return picks.shift(); } }, 'busy')).session;
    const switchBlocked = async () => (await window!.extensionRunner.emit({ type: 'session_before_switch', reason: 'new' }))?.cancel === true;
    const forkBlocked = async () => (await window!.extensionRunner.emit({ type: 'session_before_fork', entryId: 'x', position: 'at' }))?.cancel === true;
    assert.equal(await switchBlocked(), true, 'a live connected conversation keeps its window');

    await owner.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); owner.dispose(); owner = undefined;
    for (let i = 0; i < 200 && !notes.some(n => n.startsWith('Connection closed')); i++) await sleep(10);
    assert.ok(notes.some(n => n.startsWith('Connection closed')), 'the window saw the owner go');
    assert.equal(await switchBlocked(), false, '/new and /resume are no longer cancelled');
    assert.equal(await forkBlocked(), false, '/fork and /clone are no longer cancelled');
    await window.prompt('/optchat profile');
    assert.deepEqual(asked, ['busy is open in another window', 'OptChat profile'], '/optchat profile offers the profile picker');
    assert.ok(!notes.some(n => n.includes('original window')), 'no pointer to a window that is gone');
  } finally {
    for (const session of [owner, window]) if (session) { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); }
    await sleep(50);
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});

test('a client that hangs up early does not crash the process holding the lock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-lock-'));
  const unlock = await lockProfile(dir, 'holder');
  try {
    const path = profileSocket(dir);
    for (let round = 0; round < 20; round++) {
      await Promise.all(Array.from({ length: 50 }, () => new Promise<void>(done => {
        const client = createConnection(path);
        client.on('error', () => done());
        client.on('connect', () => { client.destroy(); done(); });
      })));
      await sleep(5);
    }
    await sleep(100);
    await assert.rejects(lockProfile(dir, 'second'), /holder/);
  } finally {
    await unlock(); removeDir(dir);
  }
});

test('two Pis with different TMPDIRs still share one profile lock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-lock-')), oldTmp = process.env.TMPDIR;
  const temps = [mkdtempSync(join(tmpdir(), 'optchat-tmp-a-')), mkdtempSync(join(tmpdir(), 'optchat-tmp-b-'))];
  process.env.TMPDIR = temps[0];
  const unlock = await lockProfile(dir, 'first');
  try {
    process.env.TMPDIR = temps[1];
    await assert.rejects(lockProfile(dir, 'second'), /first/);
  } finally {
    await unlock();
    if (oldTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTmp;
    for (const path of [dir, ...temps]) removeDir(path);
  }
});

test('a regular file named like the lock socket is refused, not deleted', async (t) => {
  if (isWindows) return t.skip('a Windows pipe has no filesystem entry to be confused with a file');
  const dir = mkdtempSync(join(tmpdir(), 'optchat-lock-'));
  try {
    writeFileSync(profileSocket(dir), 'notes');
    await assert.rejects(lockProfile(dir, 'holder'), /is not an OptChat socket/);
    assert.equal(readFileSync(profileSocket(dir), 'utf8'), 'notes');
  } finally { removeDir(dir); }
});

test('on Windows, another spelling of the same profile (casing or a junction) finds the same lock', async (t) => {
  if (!isWindows) return t.skip('POSIX keeps the socket file inside the profile, so every spelling already reaches it');
  const root = mkdtempSync(join(tmpdir(), 'optchat-alias-')), dir = join(root, 'Profile'), junction = join(root, 'link');
  mkdirSync(dir); symlinkSync(dir, junction, 'junction');
  const unlock = await lockProfile(dir, 'holder');
  try {
    for (const alias of [dir.toUpperCase(), junction]) await assert.rejects(lockProfile(alias, 'second'), /Profile already running: holder/);
  } finally { await unlock(); removeDir(root); }
});

test('a socket path over the system limit names OPTCHAT_HOME and its length without binding a truncated socket, and one at the limit locks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'optchat-limit-'));
  try {
    if (isWindows) {
      // The pipe name is hashed from the profile path, so a long profile directory cannot overflow it; an over-long hand-built name is still refused before listen.
      const long = join(root, 'p'.repeat(200)); mkdirSync(long);
      const unlock = await lockProfile(long, 'holder'); await unlock();
      assert.match(profileSocket(root), /^\\\\\.\\pipe\\optchat-[0-9a-f]{16}-lock$/);
      assert.throws(() => checkSocketPath(`\\\\.\\pipe\\${'q'.repeat(251)}`), /OPTCHAT_HOME to a shorter directory/);
      return;
    }
    const fileLength = Buffer.byteLength(basename(profileSocket(root)));
    const profileOf = (socketLength: number) => { const dir = join(root, 'q'.repeat(socketLength - fileLength - 1 - root.length - 1)); mkdirSync(dir); return dir; };
    const atLimit = profileOf(SOCKET_PATH_LIMIT), overLimit = profileOf(SOCKET_PATH_LIMIT + 1), long = join(root, 'p'.repeat(200));
    mkdirSync(long);

    assert.equal(Buffer.byteLength(profileSocket(atLimit)), SOCKET_PATH_LIMIT);
    const unlock = await lockProfile(atLimit, 'holder'); await unlock();

    for (const dir of [overLimit, long]) {
      await assert.rejects(lockProfile(dir, 'holder'), /OPTCHAT_HOME to a shorter directory/);
      await assert.rejects(lockProfile(dir, 'holder'), new RegExp(`${Buffer.byteLength(profileSocket(dir))} bytes`));
      assert.deepEqual(readdirSync(dir), [], 'no truncated socket was bound');
    }
  } finally {
    removeDir(root);
  }
});

test('a second writer that got past the lock is refused on its next turn, with the log intact', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-writer-')), oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = join(dir, 'home');
  let session: Session | undefined;
  try {
    createProfile('shared');
    saveConfig(profilePath('shared'), { ...loadConfig(profilePath('shared')), compactor: { provider: 'fixture', model: 'fixture', thinking: 'off' }, subagent: { provider: 'fixture', model: 'fixture', thinking: 'off' } });
    const opened = await start(dir, { select: async () => 'shared' });
    session = opened.session;
    const other = new Memory(profilePath('shared'), async () => 'summary', () => {});
    other.append('user', 'written by the other process'); await other.close();

    await session.prompt('Question for the first process');
    await session.agent.waitForIdle();
    assert.match(opened.errors.join('\n'), /Another process wrote .*nothing was written/);
  } finally {
    if (session) { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); }
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
  }
  const reopened = new Memory(join(dir, 'home', 'profiles', 'shared'), async () => 'summary', () => {});
  try { assert.deepEqual(reopened.root.map(e => reopened.text(e.i)), ['written by the other process']); }
  finally { await reopened.close(); removeDir(dir); }
});

// #238: an unbound session skips the picker when the choice is clear.
const noPicker: Partial<ExtensionUIContext> = { select: async title => assert.fail(`picker shown: ${title}`) };
async function withHome(prefix: string, body: (dir: string, sessions: Session[]) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), prefix)), oldHome = process.env.OPTCHAT_HOME, sessions: Session[] = [];
  process.env.OPTCHAT_HOME = join(dir, 'home');
  try { await body(dir, sessions); } finally {
    for (const session of sessions) { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); }
    await sleep(50);
    delete process.env.OPTCHAT_PROFILE;
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
}

test('a lone profile opens without the picker', () => withHome('optchat-solo-', async (dir, sessions) => {
  createProfile('solo');
  const { session, titles, errors } = await start(dir, noPicker); sessions.push(session);
  assert.deepEqual(errors, []);
  assert.equal(titles[0], 'π solo');
}));

test('/new keeps the profile of the session it replaces', () => withHome('optchat-new-', async (dir, sessions) => {
  createProfile('work'); createProfile('personal');
  saveDefaultProfile('personal');
  const previous = SessionManager.create(dir, join(dir, 'sessions'));
  previous.appendCustomEntry('optchat.profile', { name: 'work' });
  previous.appendMessage({ role: 'user', content: 'earlier turn', timestamp: Date.now() }); // Pi writes the file once it has a message
  const { session, titles, errors } = await start(dir, noPicker, undefined, false, { type: 'session_start', reason: 'new', previousSessionFile: previous.getSessionFile() });
  sessions.push(session);
  assert.deepEqual(errors, []);
  assert.equal(titles[0], 'π work');
}));

test('OPTCHAT_PROFILE picks among several profiles, and a missing one warns and falls back to the picker', () => withHome('optchat-env-', async (dir, sessions) => {
  createProfile('work'); createProfile('personal');
  process.env.OPTCHAT_PROFILE = 'personal';
  const chosen = await start(dir, noPicker); sessions.push(chosen.session);
  assert.deepEqual(chosen.errors, []);
  assert.equal(chosen.titles[0], 'π personal');

  process.env.OPTCHAT_PROFILE = 'nope';
  const warnings: string[] = [], asked: string[] = [];
  const fallback = await start(dir, { notify: (text, type) => { if (type === 'warning') warnings.push(text); },
    select: async title => { asked.push(title); return 'work'; } });
  sessions.push(fallback.session);
  assert.deepEqual(warnings, ['OPTCHAT_PROFILE: no profile named nope.']);
  assert.deepEqual(asked, ['OptChat profile']);
  assert.equal(fallback.titles[0], 'π work');
}));

test('Back from a lone busy profile shows the picker instead of retrying it', () => withHome('optchat-lone-busy-', async (dir, sessions) => {
  createProfile('busy');
  const unlock = await lockProfile(profilePath('busy'), 'busy · PID 1 · elsewhere');
  try {
    const asked: string[] = [], picks = ['Back', undefined];
    const { session } = await start(dir, { select: async title => { asked.push(title.split('\n')[0]); return picks.shift(); } });
    sessions.push(session);
    assert.deepEqual(asked, ['busy is open in another window', 'OptChat profile']);
  } finally { await unlock(); }
}));

test('Back from a busy default lets this session pick another profile without changing the next startup', () => withHome('oc-default-', async (dir, sessions) => {
  createProfile('work'); createProfile('personal'); saveDefaultProfile('work');
  const unlock = await lockProfile(profilePath('work'), 'work · PID 1 · elsewhere');
  try {
    const asked: string[] = [], picks = ['Back', 'personal'];
    const opened = await start(dir, { select: async title => { asked.push(title.split('\n')[0]); return picks.shift(); } });
    sessions.push(opened.session);
    assert.deepEqual(asked, ['work is open in another window', 'OptChat profile']);
    assert.deepEqual(opened.errors, []);
    assert.equal(opened.titles[0], 'π personal');
  } finally { await unlock(); }
  const next = await start(dir, noPicker); sessions.push(next.session);
  assert.deepEqual(next.errors, []);
  assert.equal(next.titles[0], 'π work');
}));

test('the picker saves and clears a default without switching the current conversation', () => withHome('oc-default-', async (dir, sessions) => {
  createProfile('work'); createProfile('personal');
  let picks: (string | undefined)[] = ['Default profile: (automatic)', 'personal', undefined];
  const opened = await start(dir, { select: async (_title, options) => {
    const pick = picks.shift(); if (pick) assert.ok(options.includes(pick)); return pick;
  } }, 'work'); sessions.push(opened.session);
  await opened.session.prompt('/optchat profile');
  assert.equal(readDefaultProfile(), 'personal');
  assert.deepEqual(opened.manager.getEntries().flatMap(e => e.type === 'custom' && e.customType === 'optchat.profile' ? [e.data] : []), [{ name: 'work' }]);
  picks = ['Default profile: personal', 'No saved default', undefined];
  await opened.session.prompt('/optchat profile');
  assert.equal(readDefaultProfile(), undefined);
  assert.deepEqual(opened.errors, []);
}));

test('a saved default opens fresh interactive sessions, below explicit choices and never in headless runs', () => withHome('oc-default-', async (dir, sessions) => {
  createProfile('work'); createProfile('personal'); saveDefaultProfile('personal');
  for (const [bound, flag, env, mode, expected] of [
    [undefined, undefined, undefined, 'tui', 'personal'],
    [undefined, undefined, 'work', 'tui', 'work'],
    [undefined, 'work', 'personal', 'tui', 'work'],
    ['work', undefined, 'personal', 'tui', 'work'],
    [undefined, undefined, undefined, 'print', undefined],
    [undefined, undefined, undefined, 'json', undefined],
    [undefined, undefined, undefined, 'rpc', undefined],
  ] as const) {
    if (env) process.env.OPTCHAT_PROFILE = env; else delete process.env.OPTCHAT_PROFILE;
    const opened = await start(dir, noPicker, bound, false, undefined, { mode, flag }); sessions.push(opened.session);
    assert.deepEqual(opened.errors, []);
    const bindings = opened.manager.getEntries().flatMap(e => e.type === 'custom' && e.customType === 'optchat.profile' ? [e.data] : []);
    assert.deepEqual(bindings, expected ? [{ name: expected }] : []);
    await opened.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); opened.session.dispose(); sessions.pop();
  }
}));

test('an unavailable saved default falls back to selection and invalid choices preserve the preference', () => withHome('oc-default-', async (dir, sessions) => {
  createProfile('work'); createProfile('personal');
  writeFileSync(join(process.env.OPTCHAT_HOME!, 'default-profile'), 'removed-profile\n');
  const selected = await start(dir, { select: async (_title, options) => { assert.ok(options.includes('Default profile: (automatic)')); return 'work'; } }); sessions.push(selected.session);
  assert.equal(selected.titles[0], 'π work');
  assert.throws(() => saveDefaultProfile('missing'), /No profile/);
  assert.equal(readDefaultProfile(), 'removed-profile', 'a failed selection does not replace the preference');
}));

test('the picker warns once about a malformed default and distinguishes a profile named automatic', () => withHome('oc-default-', async (dir, sessions) => {
  createProfile('work'); createProfile('automatic');
  writeFileSync(join(process.env.OPTCHAT_HOME!, 'default-profile'), 'not a profile\n');
  const warnings: string[] = [], menus: string[][] = [], picks = ['Default profile: (automatic)', 'automatic', 'work'];
  const opened = await start(dir, {
    notify: (text, type) => { if (type === 'warning') warnings.push(text); },
    select: async (_title, options) => { menus.push(options); return picks.shift(); },
  }); sessions.push(opened.session);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Could not read the default profile/);
  assert.ok(menus[0].includes('Default profile: (automatic)'));
  assert.ok(menus[2].includes('Default profile: automatic'));
  assert.equal(readDefaultProfile(), 'automatic');
  assert.equal(opened.titles[0], 'π work');
}));
