import { after, test } from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionUIContext, type SessionStartEvent, type TerminalInputHandler, type Theme } from '@earendil-works/pi-coding-agent';
import { Editor, visibleWidth, type Component, type TUI } from '@earendil-works/pi-tui';
import optchat from '../src/index.ts';
import { Memory } from '../src/memory.ts';
import { checkSocketPath, createProfile, isWindows, loadConfig, lockProfile, profilePath, profileSocket, saveConfig, SOCKET_PATH_LIMIT } from '../src/profiles.ts';
import { removeDir } from './support.ts';

const agentDir = process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), 'optchat-agent-'));
after(() => removeDir(agentDir));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function start(dir: string, ui: Partial<ExtensionUIContext>, bound?: string, talked = false, sessionStartEvent?: SessionStartEvent, options: { sessionFile?: string } = {}) {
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
  const manager = options.sessionFile ? SessionManager.open(options.sessionFile) : SessionManager.create(dir, join(dir, 'sessions'));
  if (bound) manager.appendCustomEntry('optchat.profile', { name: bound });
  if (talked) manager.appendMessage({ role: 'user', content: 'earlier turn', timestamp: Date.now() });
  const { session } = await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'),
    resourceLoader: loader, settingsManager, sessionManager: manager, sessionStartEvent, tools: ['zoom'] });
  const titles: string[] = [], errors: string[] = [];
  const uiContext: ExtensionUIContext = { ...session.extensionRunner.getUIContext(), setTitle: t => { titles.push(t); },
    notify: (text, type) => { if (type === 'error') errors.push(text); }, ...ui };
  await session.bindExtensions({ uiContext, mode: 'tui' });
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

function hintUI(draft = '', custom = false) {
  const listeners = new Set<TerminalInputHandler>();
  const tui = { requestRender() {} } as TUI, theme = { fg: (_tone: string, text: string) => text } as Theme;
  const editor = new Editor(tui, { borderColor: t => t, selectList: { selectedPrefix: t => t, selectedText: t => t, description: t => t, scrollInfo: t => t, noMatch: t => t } });
  editor.setText(draft);
  let footer = '', bar: (Component & { dispose?(): void }) | undefined;
  const ui = {
    getEditorText: () => editor.getExpandedText(),
    getEditorComponent: () => custom ? () => editor : undefined,
    setEditorComponent: () => assert.ok(!custom, 'an existing editor must keep its input rules'),
    onTerminalInput: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setStatus: (key, text) => { if (key === 'optchat') footer = text ?? ''; },
    setWidget: (key, content, options) => {
      if (key !== 'optchat-agents') return;
      if (content) assert.equal(options?.placement, 'belowEditor');
      bar?.dispose?.();
      bar = typeof content === 'function' ? content(tui, theme) : undefined;
    },
  } satisfies Partial<ExtensionUIContext>;
  const render = (width = 120) => bar?.render(width) ?? [];
  const input = (data: string, toEditor = true) => {
    // Pi notifies raw listeners before dispatch to the focused component.
    for (const listener of listeners) assert.equal(listener(data), undefined, 'input passes through unchanged');
    if (toEditor) editor.handleInput(data);
  };
  return { ui, listeners, input, render, get footer() { return footer; },
    visible: () => render().join(' ').includes('/optchat profile') };
}

test('the profile hint works inside and outside Git, passes input through, and stays dismissed without covering a draft', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-hint-')), oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = join(dir, 'home');
  try {
    createProfile('personal');
    for (const repository of [true, false]) {
      const cwd = mkdtempSync(join(dir, 'run-'));
      if (repository) execFileSync('git', ['init', '-q', cwd]);
      for (const [draft, input, expected] of [
        ['', 'a', 'a'], ['', '\x1b[200~hello\x1b[201~', 'hello'], ['', '\x1b[233;1u', 'é'], ['', '\x1b[233u', 'é'],
        ['', '\x1b[27;2;233~', 'é'], ['', '\x1b[27;1;57344~', '\uE000'], ['existing draft', 'a', 'existing draft'],
      ]) {
        const view = hintUI(draft);
        const { session } = await start(cwd, view.ui, 'personal');
        try {
          assert.equal(view.visible(), !draft);
          assert.match(view.footer, /^OptChat: personal/);
          assert.equal(view.listeners.size, draft ? 0 : 1);
          if (!draft) {
            for (const event of ['\x1b[I', '\x1b[B', '\r', '\x1b[27;5;233~', '\x1b[97;1:3u', 'm', 'd']) view.input(event, false);
            assert.ok(view.visible(), 'focus, navigation, releases and inspector shortcuts leave the editor unchanged');
            view.input(input);
          }
          assert.equal(view.ui.getEditorText(), expected);
          assert.ok(!view.visible());
          assert.equal(view.listeners.size, 0, 'no observer remains after dismissal');
          await session.bindExtensions({ uiContext: { ...session.extensionRunner.getUIContext(), ...view.ui }, mode: 'tui' });
          assert.ok(!view.visible(), 'rebinding the same session does not rearm it');
        } finally { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); }
      }
    }
  } finally { if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome; removeDir(dir); }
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

test('the hint fits the navigation bar without taking room from other footer statuses', () => withHome('oc-hint-', async (dir, sessions) => {
  createProfile('work');
  const view = hintUI('', true);
  const { session } = await start(dir, view.ui, 'work');
  sessions.push(session);
  const status = 'OptChat: work · 0 messages · 0 pending · 0 agents';
  assert.equal(view.footer, status);
  assert.match(view.render(120)[0], /work · to switch: \/optchat profile +f6 inspect/);
  const [bar, extra] = view.render(80);
  assert.match(bar, /Activity +f6 inspect/);
  assert.match(extra, /work · to switch: \/optchat profile/);
  assert.equal(view.render(16)[1], '/optchat profile');
  assert.equal(view.render(8).slice(1).join(' '), '/optchat profile');
  for (const width of [7, 8, 10, 16, 40, 80, 120]) assert.ok(view.render(width).every(line => visibleWidth(line) <= width));
  view.input('\x1b[200~hello\x1b[201~');
  view.input('\r'); // A paste and submit can arrive before the first redraw.
  assert.deepEqual(view.render(80), [bar]);
  assert.equal(view.listeners.size, 0);
  assert.equal(view.footer, status);
}));

test('the profile hint starts after the picker closes and stops on shutdown even without typing', async () => {
  const view = hintUI();
  await withHome('oc-picker-', async (dir, sessions) => {
    createProfile('work'); createProfile('personal');
    const { session, errors } = await start(dir, { ...view.ui, select: async () => {
      assert.equal(view.listeners.size, 0, 'choosing a profile cannot dismiss the hint');
      return 'work';
    } });
    sessions.push(session);
    assert.deepEqual(errors, []);
    assert.match(view.footer, /^OptChat: work/);
    assert.ok(view.visible());
    assert.equal(view.listeners.size, 1);
  });
  assert.equal(view.listeners.size, 0);
  assert.deepEqual(view.render(), []);
});

for (const draft of ['', 'existing draft']) test(`the hint stays hidden on resume after ${draft ? 'opening with a draft' : 'typing'}`, () => withHome('oc-resume-', async (dir, sessions) => {
  createProfile('work');
  const first = hintUI(draft), second = hintUI(), resumed = hintUI();
  const a = await start(dir, first.ui, 'work', true);
  try {
    assert.equal(first.visible(), !draft);
    if (!draft) first.input('a');
    assert.ok(!first.visible());
    first.input('\r');
    assert.equal(first.ui.getEditorText(), '');
    assert.ok(!first.visible());
  } finally { await a.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'new' }); a.session.dispose(); }

  const b = await start(dir, second.ui, 'work');
  try { assert.ok(second.visible(), 'a new session has its own hint'); }
  finally { await b.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'resume' }); b.session.dispose(); }

  const copy = await start(dir, resumed.ui, undefined, false, { type: 'session_start', reason: 'resume' }, { sessionFile: a.manager.getSessionFile() });
  sessions.push(copy.session);
  assert.deepEqual(copy.errors, []);
  assert.equal(copy.manager.getSessionId(), a.manager.getSessionId());
  assert.match(resumed.footer, /^OptChat: work/);
  assert.ok(!resumed.visible());
  assert.equal(resumed.listeners.size, 0);
}));

test('a lone profile opens without the picker', () => withHome('optchat-solo-', async (dir, sessions) => {
  createProfile('solo');
  const { session, titles, errors } = await start(dir, noPicker); sessions.push(session);
  assert.deepEqual(errors, []);
  assert.equal(titles[0], 'π solo');
}));

test('/new keeps the profile of the session it replaces', () => withHome('optchat-new-', async (dir, sessions) => {
  createProfile('work'); createProfile('personal');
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
