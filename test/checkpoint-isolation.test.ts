import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkpoint } from '../src/checkpoint.ts';
import { removeDir } from './support.ts';

const root = mkdtempSync(join(tmpdir(), 'optchat-checkpoint-isolation-'));
after(() => removeDir(root));
const sandbox = () => mkdtempSync(join(root, 'p-'));
// Fixture Git commands always address their own repositories, including while the tested process environment is redirected.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
// Finish fixture writes before taking the snapshot. A background maintenance job can otherwise remove its own lock mid-test.
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...args], { cwd, encoding: 'utf8', env });
function snapshot(dir: string): Record<string, unknown> {
  return Object.fromEntries(readdirSync(dir).map(name => {
    const path = join(dir, name), stat = lstatSync(path);
    return [name, stat.isSymbolicLink() ? { link: readlinkSync(path) } : stat.isDirectory() ? snapshot(path) : readFileSync(path)];
  }));
}
function application() {
  const dir = sandbox();
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'application.txt'), 'committed application');
  git(dir, 'add', 'application.txt');
  git(dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Application');
  writeFileSync(join(dir, 'application.txt'), 'staged application'); git(dir, 'add', 'application.txt');
  writeFileSync(join(dir, 'application.txt'), 'unstaged application');
  return dir;
}
function profile(cwd: string) {
  const dir = join(cwd, 'profiles', 'work'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'notes.txt'), 'first checkpoint');
  return dir;
}
async function withEnvironment(overrides: NodeJS.ProcessEnv, run: () => Promise<void>) {
  const inherited = Object.keys(process.env).filter(key => key.toUpperCase().startsWith('GIT_'));
  const saved = new Map([...inherited, ...Object.keys(overrides)].map(key => [key, process.env[key]]));
  const set = (key: string, value: string | undefined) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
  try {
    for (const key of inherited) delete process.env[key];
    for (const [key, value] of Object.entries(overrides)) set(key, value);
    await run();
    for (const [key, value] of Object.entries(overrides)) assert.equal(process.env[key], value, `keep the caller's ${key}`);
  } finally { for (const [key, value] of saved) set(key, value); }
}

for (const routing of ['application symlink', 'external symlink', 'gitfile', 'file', 'dangling symlink', 'external worktree', 'external commondir', 'bare', 'incomplete', 'malformed'] as const)
  test(`checkpoint rejects ${routing} before changing the profile or another repository`, async () => {
    const cwd = application(), outside = application(), dir = profile(cwd), metadata = join(dir, '.git');
    const link = (target: string) => symlinkSync(target, metadata, process.platform === 'win32' ? 'junction' : 'dir');
    if (routing === 'application symlink') link(join(cwd, '.git'));
    else if (routing === 'external symlink') link(join(outside, '.git'));
    else if (routing === 'gitfile') writeFileSync(metadata, `gitdir: ${join(outside, '.git')}\n`);
    else if (routing === 'file') writeFileSync(metadata, 'not a repository');
    else if (routing === 'dangling symlink') link(join(outside, 'missing'));
    else if (routing === 'incomplete') mkdirSync(metadata);
    else if (routing === 'bare') git(dir, 'init', '--bare', '-q', metadata);
    else {
      git(dir, 'init', '-q', '-b', 'main');
      if (routing === 'external worktree') git(dir, 'config', 'core.worktree', outside);
      else if (routing === 'external commondir') writeFileSync(join(metadata, 'commondir'), `${join(outside, '.git')}\n`);
      else writeFileSync(join(metadata, 'config'), '[malformed');
    }
    const before = [snapshot(cwd), snapshot(outside)];
    await assert.rejects(checkpoint(dir), /Invalid checkpoint repository/);
    assert.deepEqual([snapshot(cwd), snapshot(outside)], before, 'contents, index, refs and objects stay unchanged');
  });

for (const name of ['info', 'refs/heads', 'objects', 'logs/refs/heads']) test(`checkpoint refuses redirected .git/${name} before any write`, async () => {
  const cwd = application(), outside = application(), dir = profile(cwd);
  git(dir, 'init', '-q', '-b', 'main');
  const redirected = join(dir, '.git', name), target = join(outside, '.git', name);
  rmSync(redirected, { force: true, recursive: true });
  mkdirSync(dirname(redirected), { recursive: true });
  symlinkSync(target, redirected, process.platform === 'win32' ? 'junction' : 'dir');
  const lock = join(outside, '.git', 'refs', 'heads', 'main.lock');
  writeFileSync(lock, 'unrelated lock'); utimesSync(lock, 1, 1);
  const before = [snapshot(cwd), snapshot(outside)];
  await assert.rejects(checkpoint(dir), /Invalid checkpoint repository/);
  assert.deepEqual([snapshot(cwd), snapshot(outside)], before, 'even an old lock in another repository is left alone');
});

test('checkpoint preserves newlines in the profile path', { skip: process.platform === 'win32' }, async () => {
  const dir = profile(join(application(), 'line\nbreak'));
  await checkpoint(dir);
  assert.equal(git(dir, 'show', 'HEAD:notes.txt'), 'first checkpoint');
});

for (const layout of ['contained', 'outside', 'dangling'] as const) test(`checkpoint checks a ${layout} config link`, { skip: process.platform === 'win32' }, async () => {
  const cwd = application(), dir = profile(cwd), config = join(dir, '.git', 'config');
  git(dir, 'init', '-q', '-b', 'main');
  renameSync(config, `${config}-local`);
  symlinkSync(layout === 'outside' ? join(cwd, '.git', 'config') : layout === 'dangling' ? 'missing' : 'config-local', config);
  if (layout === 'contained') {
    await checkpoint(dir);
    assert.equal(git(dir, 'show', 'HEAD:notes.txt'), 'first checkpoint');
  } else {
    const before = snapshot(cwd);
    await assert.rejects(checkpoint(dir), /Invalid checkpoint repository/);
    assert.deepEqual(snapshot(cwd), before);
  }
});

test('checkpoint refuses a linked loose object', { skip: process.platform === 'win32' }, async () => {
  const cwd = application(), dir = profile(cwd), id = git(cwd, 'rev-parse', 'HEAD:application.txt').trim();
  git(dir, 'init', '-q', '-b', 'main');
  const object = join('.git', 'objects', id.slice(0, 2), id.slice(2));
  mkdirSync(join(dir, dirname(object)), { recursive: true });
  symlinkSync(join(cwd, object), join(dir, object));
  const before = snapshot(cwd);
  await assert.rejects(checkpoint(dir), /Invalid checkpoint repository/);
  assert.deepEqual(snapshot(cwd), before);
});

for (const alias of [false, true]) test(`a nested profile gets its own checkpoint repository and resumes it (directory alias ${alias})`, async () => {
  const cwd = application(), before = snapshot(join(cwd, '.git')), physical = profile(cwd), dir = alias ? join(sandbox(), 'alias') : physical;
  if (alias) symlinkSync(physical, dir, process.platform === 'win32' ? 'junction' : 'dir');
  await checkpoint(dir);
  assert.equal(realpathSync.native(git(dir, 'rev-parse', '--show-toplevel').trim()), realpathSync.native(dir));
  appendFileSync(join(dir, 'notes.txt'), '\nsecond checkpoint'); await checkpoint(dir);
  assert.equal(git(dir, 'rev-list', '--count', 'HEAD').trim(), '2');
  assert.equal(git(dir, 'show', 'HEAD:notes.txt'), 'first checkpoint\nsecond checkpoint');
  assert.deepEqual(snapshot(join(cwd, '.git')), before);
  assert.equal(readFileSync(join(cwd, 'application.txt'), 'utf8'), 'unstaged application');
});

test('a profile alias before .. never creates metadata at the lexical path', { skip: process.platform === 'win32' }, async () => {
  const dir = profile(application()), other = sandbox(), deep = join(dirname(dir), 'deep');
  mkdirSync(deep);
  mkdirSync(join(other, 'work'));
  symlinkSync(deep, join(other, 'alias'), 'dir');
  const before = snapshot(other);
  await checkpoint(other + '/alias/../work');
  assert.deepEqual(snapshot(other), before);
  assert.equal(git(dir, 'show', 'HEAD:notes.txt'), 'first checkpoint');
});

test('a Windows profile can be checkpointed through a differently cased path', { skip: process.platform !== 'win32' }, async () => {
  const dir = profile(application()), alias = dir.toUpperCase();
  assert.notEqual(alias, dir);
  assert.equal(realpathSync.native(alias), realpathSync.native(dir), 'both names address the same directory');
  await checkpoint(alias);
  appendFileSync(join(dir, 'notes.txt'), '\nsecond checkpoint'); await checkpoint(dir);
  assert.equal(git(dir, 'rev-list', '--count', 'HEAD').trim(), '2');
  assert.equal(git(dir, 'show', 'HEAD:notes.txt'), 'first checkpoint\nsecond checkpoint');
});

for (const policy of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_PARAMETERS'] as const)
  test(`checkpoint ignores Git routing without re-enabling hooks disabled by ${policy}`, async () => {
    const cwd = application(), dir = profile(cwd), home = sandbox(), hooks = join(home, 'hooks');
    git(dir, 'init', '-q', '-b', 'main');
    mkdirSync(hooks);
    writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    if (policy === 'GIT_CONFIG_GLOBAL') git(home, 'config', '--file', join(home, '.gitconfig'), 'core.hooksPath', hooks);
    else git(dir, 'config', 'core.hooksPath', hooks);
    const before = snapshot(join(cwd, '.git'));
    await withEnvironment({ HOME: home, GIT_DIR: join(cwd, '.git'),
      [policy]: policy === 'GIT_CONFIG_GLOBAL' ? devNull : "'core.hooksPath=/dev/null'" }, () => checkpoint(dir));
    assert.equal(git(dir, 'show', 'HEAD:notes.txt'), 'first checkpoint');
    assert.deepEqual(snapshot(join(cwd, '.git')), before);
  });

test('checkpoint keeps the launcher’s file monitor disabled', async () => {
  const dir = profile(application()), marker = join(dir, '.git', 'monitor-ran');
  await checkpoint(dir);
  writeFileSync(join(dir, '.git', 'monitor'), '#!/bin/sh\n: >.git/monitor-ran\nexit 1\n', { mode: 0o755 });
  git(dir, 'config', 'core.fsmonitor', './.git/monitor');
  appendFileSync(join(dir, 'notes.txt'), '\nsecond checkpoint');
  await withEnvironment({ GIT_CONFIG_PARAMETERS: "'core.fsmonitor='" }, () => checkpoint(dir));
  assert.equal(existsSync(marker), false);
  assert.equal(git(dir, 'show', 'HEAD:notes.txt'), 'first checkpoint\nsecond checkpoint');
});

test('checkpoint keeps launch exclusions and drops overridden host exclusions even on older Git', async () => {
  const dir = profile(application()), home = sandbox(), ignore = join(home, 'ignore');
  writeFileSync(ignore, '/notes.txt\n');
  git(home, 'config', '--file', join(home, '.gitconfig'), 'core.excludesFile', ignore);
  await withEnvironment({ HOME: home }, () => checkpoint(dir));
  assert.equal(git(dir, 'ls-files', 'notes.txt'), '');
  // Neither the global nor the command-line worktree should redirect checkpoint validation.
  git(home, 'config', '--file', join(home, '.gitconfig'), 'core.worktree', dirname(dir));
  writeFileSync(join(dir, 'private.txt'), 'keep local');
  writeFileSync(join(dir, '.git', 'private excludes'), '/private.txt\n');
  // Use Git's pre-2.31 quoting, understood by both old and new Git.
  await withEnvironment({ HOME: home, GIT_CONFIG_PARAMETERS: "'core.excludesFile=.git/private excludes' 'core.worktree=..'" }, () => checkpoint(dir));
  assert.equal(git(dir, 'show', 'HEAD:notes.txt'), 'first checkpoint');
  assert.equal(git(dir, 'ls-files', 'private.txt'), '');
});

test('host and launcher settings cannot mask the profile’s own worktree redirect', async () => {
  const cwd = application(), dir = profile(cwd), home = sandbox();
  git(dir, 'init', '-q', '-b', 'main');
  git(home, 'config', '--file', join(home, '.gitconfig'), 'core.worktree', '..');
  git(dir, 'config', 'core.worktree', cwd);
  const before = snapshot(cwd);
  await withEnvironment({ HOME: home, GIT_CONFIG_PARAMETERS: "'core.worktree=..'" },
    () => assert.rejects(checkpoint(dir), /Invalid checkpoint repository/));
  assert.deepEqual(snapshot(cwd), before);
});

test('checkpoint keeps the default excludes file when discarding unrelated Git configuration', async () => {
  const dir = profile(application()), xdg = sandbox();
  mkdirSync(join(xdg, 'git')); writeFileSync(join(xdg, 'git', 'ignore'), '/private.txt\n');
  writeFileSync(join(dir, 'private.txt'), 'keep local');
  await withEnvironment({ XDG_CONFIG_HOME: xdg, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.worktree', GIT_CONFIG_VALUE_0: '..' },
    () => checkpoint(dir));
  assert.equal(git(dir, 'ls-files', 'private.txt'), '');
  assert.equal(git(dir, 'show', 'HEAD:notes.txt'), 'first checkpoint');
});

test('checkpoint can stage without a home directory or default excludes file', async () => {
  const dir = profile(application());
  await withEnvironment({ HOME: undefined, XDG_CONFIG_HOME: undefined, GIT_CONFIG_PARAMETERS: "'core.worktree=../..'" }, () => checkpoint(dir));
  assert.equal(git(dir, 'show', 'HEAD:notes.txt'), 'first checkpoint');
});

for (const source of ['home include', 'user attributes', 'quoted driver', 'disabled driver'] as const)
  test(`checkpoint retains the launcher's content filtering with ${source}`, async () => {
    const dir = profile(application()), home = sandbox(), xdg = join(home, '.config');
    git(dir, 'init', '-q', '-b', 'main');
    mkdirSync(join(xdg, 'git'), { recursive: true });
    const attributes = source === 'user attributes' ? join(xdg, 'git', 'attributes') : join(dir, '.gitattributes');
    writeFileSync(attributes, 'notes.txt filter=save\n');
    const clean = "sed 's/first/saved/'";
    if (source === 'home include') {
      git(home, 'config', '--file', join(home, 'local-config'), 'filter.save.clean', clean);
      git(dir, 'config', 'include.path', '~/local-config');
      git(dir, 'config', 'filter.save.required', 'true');
    } else if (source !== 'quoted driver') git(dir, 'config', 'filter.save.clean', clean);
    const disabled = source === 'disabled driver';
    const override = source === 'quoted driver' ? clean : disabled ? '' : undefined;
    const filter = override === undefined ? '' : " 'filter.save.clean=" + override.replaceAll("'", "'\\''") + "'";
    await withEnvironment({ HOME: home, XDG_CONFIG_HOME: xdg,
      GIT_CONFIG_PARAMETERS: "'core.worktree=../..'" + filter }, () => checkpoint(dir));
    assert.equal(git(dir, 'show', 'HEAD:notes.txt'), disabled ? 'first checkpoint' : 'saved checkpoint');
    assert.equal(readFileSync(join(dir, 'notes.txt'), 'utf8'), 'first checkpoint');
  });

test('checkpoint respects Git ownership checks and the launcher’s explicit safe directory', { skip: process.platform === 'win32' }, async t => {
  const dir = profile(application()), bin = sandbox(), home = sandbox();
  git(dir, 'init', '-q', '-b', 'main');
  // Simulate a different owner inside Git itself without changing any filesystem ownership.
  writeFileSync(join(bin, 'git'), '#!/bin/sh\nexport PATH="${PATH#*:}" GIT_TEST_ASSUME_DIFFERENT_OWNER=1\nexec git "$@"\n', { mode: 0o755 });
  const overrides = { PATH: bin + ':' + process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1' };
  const probe = spawnSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: dir, env: { ...env, ...overrides } });
  if (probe.status === 0) return t.skip('Git lacks the ownership check');
  assert.match(probe.stderr.toString(), /dubious ownership/);
  const before = snapshot(dir);
  await withEnvironment(overrides, () => assert.rejects(checkpoint(dir), /dubious ownership/));
  assert.deepEqual(snapshot(dir), before);
  const safe = "'safe.directory=" + realpathSync.native(dir).replaceAll("'", "'\\''") + "'";
  await withEnvironment({ ...overrides, GIT_CONFIG_PARAMETERS: safe }, () => checkpoint(dir));
  assert.equal(git(dir, 'show', 'HEAD:notes.txt'), 'first checkpoint');
});

test('checkpoint keeps local exclusions selected by a conditional launcher include', async t => {
  const dir = profile(application()), remote = 'remote.launch.url=https://example.invalid/profile';
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, '.git', 'private-exclude'), '/private.txt\n');
  writeFileSync(join(dir, 'private.txt'), 'keep local');
  git(dir, 'config', '--file', '.git/conditional', 'core.excludesFile', '.git/private-exclude');
  git(dir, 'config', 'includeIf.hasconfig:remote.*.url:https://example.invalid/**.path', 'conditional');
  if (!git(dir, '-c', remote, 'config', '--list').includes('core.excludesfile=.git/private-exclude'))
    return t.skip('Git lacks includeIf.hasconfig');
  await withEnvironment({ GIT_CONFIG_PARAMETERS: "'" + remote + "'" }, () => checkpoint(dir));
  assert.equal(git(dir, 'ls-files', 'private.txt'), '');
  assert.equal(git(dir, 'show', 'HEAD:notes.txt'), 'first checkpoint');
});

for (const source of ['GIT_TEMPLATE_DIR', 'init.templateDir', 'user template'] as const)
  test('checkpoint keeps first-run exclusions and attributes from ' + source + ' without importing hooks or routing', async () => {
    const dir = profile(application()), template = join(dirname(dir), 'template'), outside = application();
    mkdirSync(join(template, 'info'), { recursive: true });
    mkdirSync(join(template, 'hooks'));
    writeFileSync(join(template, 'info', 'sparse-checkout'), '/*\n!/private.txt\n');
    writeFileSync(join(template, 'info', 'exclude'), '/private.txt\n');
    writeFileSync(join(template, 'info', 'attributes'), 'notes.txt text eol=lf\n');
    if (source === 'init.templateDir') {
      git(template, 'config', '--file', 'config', 'core.excludesFile', '.git/info/exclude');
      git(template, 'config', '--file', 'config', 'core.attributesFile', '.git/info/attributes');
    }
    writeFileSync(join(template, 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    writeFileSync(join(template, 'commondir'), join(outside, '.git') + '\n');
    writeFileSync(join(dir, 'private.txt'), 'keep local');
    writeFileSync(join(dir, 'notes.txt'), 'first\r\ncheckpoint\r\n');
    const before = snapshot(outside);
    const home = sandbox();
    git(home, 'config', '--file', join(home, '.gitconfig'), 'init.templateDir', '../template');
    const overrides = source === 'GIT_TEMPLATE_DIR' ? { GIT_TEMPLATE_DIR: '../template' }
      : source === 'init.templateDir' ? { GIT_CONFIG_PARAMETERS: "'init.templateDir=../template'" } : { HOME: home };
    await withEnvironment(overrides, () => checkpoint(dir));
    assert.deepEqual(snapshot(outside), before);
    assert.equal(readFileSync(join(dir, '.git', 'info', 'sparse-checkout'), 'utf8'), '/*\n!/private.txt\n');
    assert.equal(existsSync(join(dir, '.git', 'hooks', 'pre-commit')), false);
    assert.equal(git(dir, 'ls-files', 'private.txt'), '');
    assert.equal(git(dir, 'check-attr', 'eol', '--', 'notes.txt').trim(), 'notes.txt: eol: lf');
    assert.equal(git(dir, 'show', 'HEAD:notes.txt'), 'first\ncheckpoint\n');
  });

test('checkpoint preserves a launcher’s line-ending conversion guard and target EOL', async () => {
  const dir = profile(application()), contents = 'first\r\ncheckpoint\r\n';
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'core.autocrlf', 'false');
  git(dir, 'config', 'core.eol', 'crlf');
  writeFileSync(join(dir, '.gitattributes'), 'notes.txt text\n');
  writeFileSync(join(dir, 'notes.txt'), contents);
  await withEnvironment({ LC_ALL: 'C', GIT_CONFIG_PARAMETERS: "'core.eol=lf' 'core.safecrlf=true'" },
    () => assert.rejects(checkpoint(dir), /CRLF would be replaced by LF in notes\.txt/));
  assert.equal(git(dir, 'rev-list', '--all', '--count').trim(), '0');
  assert.equal(readFileSync(join(dir, 'notes.txt'), 'utf8'), contents);
});

test('checkpoint honors a launcher’s automatic conversion to LF', async () => {
  const dir = profile(application()), contents = 'first\r\ncheckpoint\r\n';
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(dir, 'notes.txt'), contents);
  await withEnvironment({ GIT_CONFIG_PARAMETERS: "'core.autocrlf=input' 'core.safecrlf=false'" }, () => checkpoint(dir));
  assert.equal(git(dir, 'show', 'HEAD:notes.txt'), 'first\ncheckpoint\n');
  assert.equal(readFileSync(join(dir, 'notes.txt'), 'utf8'), contents);
});

test('checkpoint respects the launcher’s encoding round-trip check', async () => {
  const dir = profile(application());
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, '.gitattributes'), '*.utf16 working-tree-encoding=UTF-16\n');
  // Both byte orders encode the same text. Converting back from UTF-8 cannot reproduce both.
  writeFileSync(join(dir, 'big.utf16'), Buffer.from([0xfe, 0xff, 0, 65]));
  writeFileSync(join(dir, 'little.utf16'), Buffer.from([0xff, 0xfe, 65, 0]));
  await withEnvironment({ LC_ALL: 'C', GIT_CONFIG_PARAMETERS: "'core.checkRoundtripEncoding=UTF-16'" },
    () => assert.rejects(checkpoint(dir), /from UTF-16 to UTF-8 and back is not the same/));
  assert.equal(git(dir, 'rev-list', '--all', '--count').trim(), '0');
});

for (const source of ['GIT_ATTR_SOURCE', 'attr.tree'] as const)
  test('checkpoint respects the profile attribute tree selected with ' + source, async t => {
    const cwd = application(), dir = profile(cwd);
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'filter.redact.clean', "sed 's/first/redacted/'");
    git(dir, 'config', 'filter.redact.required', 'true');
    writeFileSync(join(dir, '.gitattributes'), 'notes.txt filter=redact\n');
    git(dir, 'add', '.gitattributes');
    const tree = git(dir, 'write-tree').trim();
    git(dir, 'rm', '-q', '-f', '.gitattributes');
    const policy = source === 'GIT_ATTR_SOURCE' ? { GIT_ATTR_SOURCE: tree } : { GIT_CONFIG_PARAMETERS: "'attr.tree=" + tree + "'" };
    const selected = execFileSync('git', ['check-attr', 'filter', '--', 'notes.txt'], { cwd: dir, encoding: 'utf8', env: { ...env, ...policy } });
    if (!selected.includes('filter: redact')) return t.skip('Git lacks ' + source);
    await withEnvironment({ ...policy, GIT_DIR: join(cwd, '.git') }, () => checkpoint(dir));
    assert.equal(git(dir, 'show', 'HEAD:notes.txt'), 'redacted checkpoint');
    assert.equal(readFileSync(join(dir, 'notes.txt'), 'utf8'), 'first checkpoint');
  });

test('checkpoint keeps case-insensitive exclusions selected by the launcher', async () => {
  const dir = profile(application());
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'core.ignoreCase', 'false');
  writeFileSync(join(dir, '.gitignore'), '/private.txt\n');
  writeFileSync(join(dir, 'PRIVATE.TXT'), 'keep local');
  await withEnvironment({ GIT_CONFIG_PARAMETERS: "'core.ignoreCase=true'" }, () => checkpoint(dir));
  assert.equal(git(dir, 'ls-files', 'PRIVATE.TXT'), '');
  assert.equal(git(dir, 'show', 'HEAD:notes.txt'), 'first checkpoint');
});

test('checkpoint respects files excluded by a launcher’s sparse checkout', async t => {
  const dir = profile(application());
  git(dir, 'init', '-q', '-b', 'main');
  mkdirSync(join(dir, '.git', 'info'), { recursive: true });
  writeFileSync(join(dir, '.git', 'info', 'sparse-checkout'), '/*\n!/private.txt\n');
  writeFileSync(join(dir, 'private.txt'), 'keep local');
  const policy = { LC_ALL: 'C', GIT_CONFIG_PARAMETERS: "'core.sparseCheckout=true' 'core.sparseCheckoutCone=false'" };
  const probe = spawnSync('git', ['add', '--dry-run', '-A', '--', '.'], { cwd: dir, env: { ...env, ...policy } });
  if (probe.status === 0) return t.skip('Git does not enforce sparse checkout on add');
  assert.match(probe.stderr.toString(), /sparse-checkout/);
  await withEnvironment(policy, () => assert.rejects(checkpoint(dir), /sparse-checkout/));
  assert.equal(git(dir, 'ls-files', 'private.txt'), '');
  assert.equal(git(dir, 'rev-list', '--all', '--count').trim(), '0');
});

test('checkpoint preserves a launcher-only required filter with an equals sign in its name', async () => {
  const dir = profile(application()), config = join(sandbox(), 'filter');
  writeFileSync(join(dir, '.gitattributes'), 'notes.txt filter=save=local\n');
  git(dir, 'config', '--file', config, 'filter.save=local.clean', "sed 's/first/saved/'");
  git(dir, 'config', '--file', config, 'filter.save=local.required', 'true');
  const include = "'include.path=" + config.replaceAll('\\', '/').replaceAll("'", "'\\''") + "'";
  await withEnvironment({ GIT_CONFIG_PARAMETERS: include }, () => checkpoint(dir));
  assert.equal(git(dir, 'show', 'HEAD:notes.txt'), 'saved checkpoint');
  assert.equal(readFileSync(join(dir, 'notes.txt'), 'utf8'), 'first checkpoint');
});

test('a sparse-only template keeps its activation settings without importing repository routing', async t => {
  const template = sandbox(), probeDir = sandbox(), dir = profile(application()), config = join(template, 'config');
  mkdirSync(join(template, 'info'));
  writeFileSync(join(template, 'info', 'sparse-checkout'), '/*\n!/private.txt\n');
  git(template, 'config', '--file', config, 'core.sparseCheckout', 'true');
  git(template, 'config', '--file', config, 'core.sparseCheckoutCone', 'false');
  git(probeDir, 'init', '-q', '-b', 'main', '--template=' + template);
  writeFileSync(join(probeDir, 'private.txt'), 'keep local');
  const probe = spawnSync('git', ['add', '--dry-run', '-A', '--', '.'], { cwd: probeDir, env: { ...env, LC_ALL: 'C' } });
  if (probe.status === 0) return t.skip('Git does not enforce sparse checkout on add');
  assert.match(probe.stderr.toString(), /sparse-checkout/);
  git(template, 'config', '--file', config, 'core.worktree', probeDir);
  writeFileSync(join(dir, 'private.txt'), 'keep local');
  await withEnvironment({ LC_ALL: 'C', GIT_TEMPLATE_DIR: template }, () => assert.rejects(checkpoint(dir), /sparse-checkout/));
  assert.equal(git(dir, 'config', '--local', '--get', 'core.sparseCheckout').trim(), 'true');
  assert.equal(git(dir, 'config', '--local', '--get', 'core.sparseCheckoutCone').trim(), 'false');
  assert.equal(git(dir, 'ls-files', 'private.txt'), '');
  assert.equal(realpathSync.native(git(dir, 'rev-parse', '--show-toplevel').trim()), realpathSync.native(dir));
});

test('an unresolved attribute source names the selection and stops the first checkpoint', async t => {
  const dir = profile(application());
  git(dir, 'init', '-q', '-b', 'main');
  const policy = { GIT_ATTR_SOURCE: 'HEAD' };
  const probe = spawnSync('git', ['check-attr', 'filter', '--', 'notes.txt'], { cwd: dir, env: { ...env, ...policy } });
  if (probe.status === 0) return t.skip('Git lacks GIT_ATTR_SOURCE');
  assert.match(probe.stderr.toString(), /GIT_ATTR_SOURCE/);
  await withEnvironment(policy, () => assert.rejects(checkpoint(dir), /GIT_ATTR_SOURCE="HEAD"/));
  assert.equal(git(dir, 'rev-list', '--all', '--count').trim(), '0');
});

for (const relative of [true, false])
  test('a template alias before .. follows filesystem traversal (relative ' + relative + ')', { skip: process.platform === 'win32' }, async () => {
    const dir = profile(application()), root = dirname(dir), physical = join(root, 'physical');
    mkdirSync(join(physical, 'deep'), { recursive: true });
    symlinkSync(join(physical, 'deep'), join(root, 'alias'), 'dir');
    mkdirSync(join(physical, 'template', 'info'), { recursive: true });
    writeFileSync(join(physical, 'template', 'info', 'exclude'), '/private.txt\n');
    writeFileSync(join(dir, 'private.txt'), 'keep local');
    await withEnvironment({ GIT_TEMPLATE_DIR: (relative ? '..' : root) + '/alias/../template' }, () => checkpoint(dir));
    assert.equal(git(dir, 'ls-files', 'private.txt'), '');
    assert.equal(git(dir, 'show', 'HEAD:notes.txt'), 'first checkpoint');
  });

test('template excludes selected on main are resolved after profile initialization', async () => {
  const template = sandbox(), dir = profile(application()), config = join(template, 'config');
  const fallback = join(template, 'fallback-ignore'), selected = join(template, 'main-ignore');
  writeFileSync(fallback, '/notes.txt\n');
  writeFileSync(selected, '/private.txt\n');
  writeFileSync(join(dir, 'private.txt'), 'keep local');
  git(template, 'config', '--file', config, 'core.excludesFile', fallback);
  git(template, 'config', '--file', config, 'includeIf.onbranch:main.path', 'main-config');
  git(template, 'config', '--file', join(template, 'main-config'), 'core.excludesFile', selected);
  await withEnvironment({ GIT_TEMPLATE_DIR: template, TMPDIR: dir, TMP: dir, TEMP: dir }, () => checkpoint(dir));
  assert.equal(git(dir, 'show', 'HEAD:notes.txt'), 'first checkpoint');
  assert.equal(git(dir, 'ls-files', 'private.txt'), '');
  appendFileSync(join(dir, 'notes.txt'), '\nsecond checkpoint');
  await checkpoint(dir);
  assert.equal(git(dir, 'show', 'HEAD:notes.txt'), 'first checkpoint\nsecond checkpoint');
  assert.equal(git(dir, 'ls-files', 'private.txt'), '');
});

for (const active of [true, false])
  test('a template includeIf.hasconfig cannot freeze launcher-specific rules (active ' + active + ')', async () => {
    const template = sandbox(), dir = profile(application()), config = join(template, 'config');
    const remote = 'remote.launch.url=https://example.invalid/profile', ignore = join(template, 'ignore');
    writeFileSync(ignore, '/private.txt\n');
    writeFileSync(join(dir, 'private.txt'), 'keep local');
    git(template, 'config', '--file', config, 'includeIf.hasconfig:remote.*.url:https://example.invalid/**.path', 'selected');
    git(template, 'config', '--file', join(template, 'selected'), 'core.excludesFile', ignore);
    await withEnvironment({ GIT_TEMPLATE_DIR: template, GIT_CONFIG_PARAMETERS: active ? "'" + remote + "'" : undefined },
      () => assert.rejects(checkpoint(dir), /template.*includeIf\.hasconfig/i));
    await assert.rejects(checkpoint(dir), /template installation did not finish/i);
    assert.equal(git(dir, 'ls-files'), '');
  });

for (const condition of ['gitdir', 'gitdir/i'])
  test('a template includeIf.' + condition + ' could change after a profile move', async () => {
    const template = sandbox(), dir = profile(application());
    git(template, 'config', '--file', join(template, 'config'), 'includeIf.' + condition + ':**/restored/**.path', 'selected');
    writeFileSync(join(template, 'ignore'), '/private.txt\n');
    writeFileSync(join(dir, 'private.txt'), 'keep local');
    git(template, 'config', '--file', join(template, 'selected'), 'core.excludesFile', join(template, 'ignore'));
    await withEnvironment({ GIT_TEMPLATE_DIR: template }, () => assert.rejects(checkpoint(dir), /template.*includeIf\.gitdir/i));
    assert.equal(git(dir, 'ls-files'), '');
  });

test('a failed template installation cannot become an unprotected checkpoint on retry', async () => {
  const template = sandbox(), dir = profile(application());
  writeFileSync(join(template, 'config'), '[incomplete');
  writeFileSync(join(dir, 'private.txt'), 'keep local');
  await withEnvironment({ GIT_TEMPLATE_DIR: template, TMPDIR: dir, TMP: dir, TEMP: dir },
    () => assert.rejects(checkpoint(dir)));
  const before = snapshot(dir);
  await assert.rejects(checkpoint(dir), /template installation did not finish/i);
  assert.deepEqual(snapshot(dir), before);
  assert.equal(git(dir, 'ls-files'), '');
  assert.equal(readdirSync(dir).some(name => name.startsWith('optchat-template-')), false);
});

test('an interruption before git init requires both a valid repository and restored template rules', async () => {
  const dir = profile(application()), metadata = join(dir, '.git'), pending = join(metadata, 'optchat-template.pending');
  mkdirSync(metadata);
  writeFileSync(pending, '');
  writeFileSync(join(dir, 'private.txt'), 'keep local');
  const before = snapshot(dir);
  await assert.rejects(checkpoint(dir), /template installation did not finish/i);
  assert.deepEqual(snapshot(dir), before);
  git(dir, '--git-dir=.git', '--work-tree=.', 'init', '--template=', '-b', 'main', '-q');
  await assert.rejects(checkpoint(dir), /info\/exclude.*info\/attributes.*info\/sparse-checkout.*\.git\/config/);
  mkdirSync(join(metadata, 'info'), { recursive: true });
  writeFileSync(join(metadata, 'info', 'exclude'), '/private.txt\n');
  assert.match(git(dir, 'check-ignore', '-v', '--', 'private.txt'), /private\.txt/);
  rmSync(pending);
  await checkpoint(dir);
  assert.equal(git(dir, 'ls-files', 'private.txt'), '');
  assert.equal(git(dir, 'show', 'HEAD:notes.txt'), 'first checkpoint');
});

test('a missing HEAD before the template marker warns against unprotected recovery', async () => {
  const template = sandbox(), dir = profile(application()), metadata = join(dir, '.git');
  mkdirSync(metadata);
  mkdirSync(join(template, 'info'));
  writeFileSync(join(template, 'info', 'exclude'), '/private.txt\n');
  writeFileSync(join(dir, 'private.txt'), 'keep local');
  const before = snapshot(dir);
  await withEnvironment({ GIT_TEMPLATE_DIR: template }, async () => {
    await assert.rejects(checkpoint(dir), /HEAD is missing.*template.*info\/exclude/);
    assert.deepEqual(snapshot(dir), before);
    renameSync(metadata, join(sandbox(), 'incomplete'));
    await checkpoint(dir);
  });
  assert.equal(git(dir, 'ls-files', 'private.txt'), '');
  assert.equal(git(dir, 'show', 'HEAD:notes.txt'), 'first checkpoint');
});

for (const key of ['core.excludesFile', 'core.attributesFile'] as const)
  test('checkpoint refuses a custom template with an uninstalled companion for ' + key, async () => {
    const template = sandbox(), dir = profile(application()), native = sandbox();
    mkdirSync(join(template, 'info'));
    const exclude = key === 'core.excludesFile';
    writeFileSync(join(template, 'info', 'extra rules'), exclude ? '/private.txt\n' : 'private.txt filter=redact\n');
    git(template, 'config', '--file', join(template, 'config'), key, '.git/info/extra rules');
    git(native, 'init', '-q', '-b', 'main', '--template=' + template);
    writeFileSync(join(native, 'private.txt'), 'keep local');
    if (exclude) assert.match(git(native, 'check-ignore', 'private.txt'), /private\.txt/);
    else assert.match(git(native, 'check-attr', 'filter', '--', 'private.txt'), /filter: redact/);
    writeFileSync(join(dir, 'private.txt'), 'keep local');
    await withEnvironment({ GIT_TEMPLATE_DIR: template }, () => assert.rejects(checkpoint(dir), /template.*core\.(excludesfile|attributesfile).*outside the profile/i));
    assert.equal(git(dir, 'ls-files'), '');
    await assert.rejects(checkpoint(dir), /template installation did not finish/i);
  });

test('a profile alias cannot hide a missing template companion', async () => {
  const template = sandbox(), dir = profile(application()), alias = join(sandbox(), 'alias');
  symlinkSync(dir, alias, process.platform === 'win32' ? 'junction' : 'dir');
  mkdirSync(join(template, 'info', 'policy'), { recursive: true });
  writeFileSync(join(template, 'info', 'policy', 'ignore'), '/private.txt\n');
  git(template, 'config', '--file', join(template, 'config'), 'core.excludesFile', join(alias, '.git', 'info', 'policy', 'ignore'));
  writeFileSync(join(dir, 'private.txt'), 'keep local');
  await withEnvironment({ GIT_TEMPLATE_DIR: template }, () => assert.rejects(checkpoint(dir), /template.*core\.excludesfile/i));
  assert.equal(git(dir, 'ls-files'), '');
});

for (const conditional of [true, false])
  test('checkpoint checks for branch-specific template rules after a manual switch (conditional ' + conditional + ')', async () => {
    const template = sandbox(), dir = profile(application()), config = join(template, 'config');
    git(template, 'config', '--file', config, 'core.eol', 'lf');
    if (conditional) {
      writeFileSync(join(template, 'ignore'), '/private.txt\n');
      git(template, 'config', '--file', config, 'includeIf.onbranch:other.path', 'other');
      git(template, 'config', '--file', join(template, 'other'), 'core.excludesFile', join(template, 'ignore'));
    }
    await withEnvironment({ GIT_TEMPLATE_DIR: template }, () => checkpoint(dir));
    git(dir, 'checkout', '-q', '-b', 'other');
    if (conditional) {
      writeFileSync(join(dir, 'private.txt'), 'keep local');
      const before = snapshot(dir);
      await assert.rejects(checkpoint(dir), /template.*main/i);
      assert.deepEqual(snapshot(dir), before);
    } else {
      appendFileSync(join(dir, 'notes.txt'), '\nsecond checkpoint');
      await checkpoint(dir);
      assert.equal(git(dir, 'show', 'HEAD:notes.txt'), 'first checkpoint\nsecond checkpoint');
    }
  });

for (const routing of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS'] as const)
  test(`checkpoint ignores inherited ${routing} when creating and reopening its repository`, async () => {
    const cwd = application(), outside = application(), dir = profile(cwd);
    const values = {
      GIT_DIR: join(outside, '.git'), GIT_WORK_TREE: outside, GIT_COMMON_DIR: join(outside, '.git'),
      GIT_INDEX_FILE: join(outside, '.git', 'index'), GIT_OBJECT_DIRECTORY: join(outside, '.git', 'objects'),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(outside, '.git', 'objects'), GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_PARAMETERS: `'core.worktree=${outside.replaceAll('\\', '/').replaceAll("'", "'\\''")}'`,
    };
    const overrides = { [routing]: values[routing], ...routing === 'GIT_CONFIG_COUNT' && { GIT_CONFIG_KEY_0: 'core.worktree', GIT_CONFIG_VALUE_0: outside } };
    const before = [snapshot(join(cwd, '.git')), snapshot(outside)];
    await withEnvironment(overrides, async () => {
      await checkpoint(dir);
      appendFileSync(join(dir, 'notes.txt'), '\nsecond checkpoint'); await checkpoint(dir);
    });
    assert.equal(realpathSync.native(git(dir, 'rev-parse', '--show-toplevel').trim()), realpathSync.native(dir));
    assert.equal(git(dir, 'rev-list', '--count', 'HEAD').trim(), '2');
    assert.equal(git(dir, 'show', 'HEAD:notes.txt'), 'first checkpoint\nsecond checkpoint');
    assert.deepEqual([snapshot(join(cwd, '.git')), snapshot(outside)], before, 'other repositories keep their index, refs, objects and contents');
  });
