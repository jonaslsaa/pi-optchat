import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { devNull } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { atomicWrite } from './store.ts';
const exec = promisify(execFile);
// Each checkpoint stores the whole day log again as a loose object. Git's own auto gc counts loose objects, not bytes, and waits for about 6,700 of them (some 1,000 checkpoints), so the checkpoint packs them itself once they pass this size.
const LOOSE_LIMIT_KIB = 16_384;
// A host that stops Pi with SIGTERM and SIGKILL a second later can kill git mid-checkpoint, and git never removes the lock it leaves (#220).
// Index and ref updates take seconds at most, so no live git plausibly holds a lock this old. A younger one may still belong to a git that a
// killed Pi left running (a big `git add` or gc), so that checkpoint is skipped and the next one, after the next turn, looks again.
const STALE_LOCK_MS = 10 * 60_000;
const LOCKS = ['index.lock', 'HEAD.lock', 'refs/heads/main.lock'];
// The subscription's limits as last counted (limits.ts): a new one with nearly every answer, and nothing to keep.
const LOCAL = '/limits.json';

/** Checkpoint Git must never discover the parent repository or inherit routing to a different one. */
function checkpointGit(directory: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
  const prefix = ['-C', directory, '--git-dir=.git'];
  // Dropping a config override could restore a hook or config file the launcher disabled.
  // Ignore replacement files and per-command config without falling back to those defaults.
  const overrides = !!process.env.GIT_CONFIG_PARAMETERS || Number(process.env.GIT_CONFIG_COUNT) > 0;
  const global = overrides || process.env.GIT_CONFIG_GLOBAL !== undefined;
  const system = overrides || process.env.GIT_CONFIG_SYSTEM !== undefined;
  const launcher = global || system ? Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^GIT_/i.test(key) || /^GIT_CONFIG_/i.test(key))) : undefined;
  // Git before 2.32 ignores GIT_CONFIG_GLOBAL and looks in HOME and XDG_CONFIG_HOME.
  if (global) env.GIT_CONFIG_GLOBAL = env.HOME = env.XDG_CONFIG_HOME = '/dev/null';
  env.GIT_CONFIG_NOSYSTEM = system ? '1' : process.env.GIT_CONFIG_NOSYSTEM;
  if (launcher) prefix.push('-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=');
  const run = (args: string[]) => exec('git', [...prefix, ...args], { maxBuffer: 1_000_000, env });
  // Let Git resolve only the effective ignore file with the launcher's config. Passing arbitrary
  // config on to add or commit could redirect them. Dropping the ignore file could stage private data.
  const exclusions = async () => {
    if (!launcher) return [];
    // Git for Windows accepts /dev/null but rejects Node's native null device as a config path.
    for (const key of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM']) if (launcher[key] === devNull) launcher[key] = '/dev/null';
    const fallback = `${launcher.XDG_CONFIG_HOME || '~/.config'}/git/ignore`;
    const { stdout } = await exec('git', [...prefix, '--work-tree=.', 'config', '--null', '--path',
      `--default=${fallback}`, '--get', 'core.excludesFile'], { env: launcher });
    return ['-c', `core.excludesFile=${stdout.slice(0, -1)}`];
  };
  return { run, exclusions };
}

async function validateCheckpointRepository(directory: string, run: ReturnType<typeof checkpointGit>['run']) {
  const metadata = join(directory, '.git');
  const invalid = (reason: string) => new Error(`Invalid checkpoint repository at ${metadata}: ${reason}`);
  if (!lstatSync(metadata, { throwIfNoEntry: false })?.isDirectory()) throw invalid('.git must be a real directory, not a symlink or file.');
  const repository = realpathSync.native(metadata);
  // Git reports a local .git even when a nested link sends locks, excludes, objects or refs elsewhere.
  // Read in bounded batches so checking the loose object buckets doesn't block Pi's event loop.
  const pending = [metadata];
  const checkLinks = async (dir: string) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
      if (dir !== metadata && error.code === 'ENOENT') return []; // Git can remove emptied directories.
      throw invalid(error.message);
    });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        const path = join(dir, entry.name);
        // Checkpoints only read config. Allow a regular file kept inside this same repository.
        if (dir === metadata && entry.name === 'config' && statSync(path, { throwIfNoEntry: false })?.isFile()
          && realpathSync.native(path).startsWith(repository + sep)) continue;
        throw invalid(`Linked Git metadata: ${path}`);
      }
      if (!entry.isDirectory()) continue;
      if (dir === metadata && !['info', 'objects', 'refs', 'logs', 'reftable'].includes(entry.name.toLowerCase())) continue;
      pending.push(join(dir, entry.name));
    }
  };
  while (pending.length) await Promise.all(pending.splice(-16).map(checkLinks));

  // Probe last, in case the repository itself disappeared during the walk.
  // Paths may contain newlines. Git before 2.31 also reports the common directory relative to -C.
  const probe = async (option: string) => {
    const { stdout } = await run(['rev-parse', option]);
    return stdout.replace(/\n$/, '');
  };
  const [gitDir, common, worktree, bare] = await Promise.all(['--absolute-git-dir', '--git-common-dir', '--show-toplevel', '--is-bare-repository'].map(probe))
    .catch(error => { throw invalid(error.message); });
  if (!gitDir || !common || !worktree || bare !== 'false') throw invalid('Expected a non-bare profile-local repository.');
  // Windows can name the same directory with different casing or an 8.3 alias (RUNNER~1). Normalize both sides natively.
  const physical = (path: string) => realpathSync.native(resolve(directory, path));
  if (physical(gitDir) !== repository || physical(common) !== repository || physical(worktree) !== realpathSync.native(directory))
    throw invalid('Git directory, common directory and worktree must match the selected profile.');
}

export async function checkpoint(directory: string) {
  const { run, exclusions } = checkpointGit(directory);
  if (!lstatSync(join(directory, '.git'), { throwIfNoEntry: false })) await run(['--work-tree=.', 'init', '-q', '-b', 'main']);
  await validateCheckpointRepository(directory, run);
  const excludeConfig = await exclusions();
  const git = (args: string[]) => run(['--work-tree=.', ...excludeConfig, ...args]);
  if (!existsSync(join(directory, '.gitignore'))) atomicWrite(join(directory, '.gitignore'), '/runs/\n/memory.html\n/usage.jsonl\n*.tmp\n');
  // What is no memory and came after the ignore file, which is written once and may be the user's by now, is left out through git's own list.
  const exclude = join(directory, '.git', 'info', 'exclude'), excluded = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  if (!excluded.split('\n').includes(LOCAL)) atomicWrite(exclude, `${excluded}${excluded && !excluded.endsWith('\n') ? '\n' : ''}${LOCAL}\n`);
  const locks = LOCKS.flatMap(name => {
    const path = join(directory, '.git', name), stat = statSync(path, { throwIfNoEntry: false });
    return stat ? [{ path, age: Date.now() - stat.mtimeMs }] : [];
  });
  if (locks.some(lock => lock.age < STALE_LOCK_MS)) return;
  // A lock that cannot go (Windows EBUSY) makes git fail below, and the next turn tries again.
  for (const { path } of locks) try { rmSync(path, { force: true }); } catch { /* next turn retries */ }
  await git(['add', '-A', '--', '.']);
  const status = await git(['diff', '--cached', '--name-only']);
  if (!status.stdout.trim()) return;
  await git(['-c', 'user.name=OptChat', '-c', 'user.email=optchat@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'Save OptChat memory']);
  const loose = Number(/^size: (\d+)$/m.exec((await git(['count-objects', '-v'])).stdout)?.[1]);
  // Cruft packs keep young unreachable objects packed instead of loose, which is the default only from git 2.40; without them every later checkpoint would gc again.
  // A failed gc, such as one blocked by another gc's lock, loses nothing: the commit has landed and the next checkpoint tries again.
  if (loose > LOOSE_LIMIT_KIB) await git(['-c', 'gc.cruftPacks=true', 'gc', '--quiet']).catch(() => {});
}
