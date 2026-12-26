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
  const run = (args: string[]) => exec('git', [...prefix, ...args], { maxBuffer: 1_000_000, env });
  // Keep the user's home for local ~/ includes and default attributes and excludes. A replaced
  // config file must not cause writes to load the system or user defaults in its place.
  const global = process.env.GIT_CONFIG_GLOBAL !== undefined, system = process.env.GIT_CONFIG_SYSTEM !== undefined;
  env.GIT_CONFIG_NOSYSTEM = system ? '1' : process.env.GIT_CONFIG_NOSYSTEM;
  env.GIT_ATTR_NOSYSTEM = process.env.GIT_ATTR_NOSYSTEM;
  if (global) env.GIT_CONFIG_GLOBAL = '/dev/null';
  const overridden = global || system || !!process.env.GIT_CONFIG_PARAMETERS || Number(process.env.GIT_CONFIG_COUNT) > 0;
  const launcher = overridden ? Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^GIT_/i.test(key) || /^GIT_CONFIG_/i.test(key))) : undefined;
  if (launcher) prefix.push('-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=');

  // Only this read-only query sees launcher config. Ask Git to resolve precedence and includes
  // so ignoring unrelated overrides won't stage private files or reactivate a disabled filter.
  const configure = async () => {
    if (!launcher) return;
    // Git for Windows accepts /dev/null but rejects Node's native null device as a config path.
    for (const key of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM']) if (launcher[key] === devNull) launcher[key] = '/dev/null';
    const { stdout } = await exec('git', [...prefix, '--work-tree=.', 'config', '--null', '--show-scope', '--get-regexp',
      '^core\\.(attributesfile|excludesfile)$|^filter\\.[^=[:cntrl:]]+\\.(clean|process|required)$'], { env: launcher })
      .catch(error => { if (error.code === 1 && !error.stderr) return { stdout: '' }; throw error; });
    const fields = stdout.split('\0'), policy = new Map<string, string>();
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const scope = fields[i], pair = fields[i + 1], key = pair.split('\n', 1)[0];
      if (scope === 'command' || (global && scope === 'global') || (system && scope === 'system')) {
        policy.set(key, pair.replace('\n', '='));
      } else policy.delete(key); // A later value already applies to the isolated writes.
    }
    // Git's pre-2.31 quoting works on both old and new Git. Keep filter commands out of argv.
    if (policy.size) env.GIT_CONFIG_PARAMETERS = [...policy.values()].map(pair => "'" + pair.replaceAll("'", "'\\''") + "'").join(' ');
  };
  return { run, configure };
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
  const { run, configure } = checkpointGit(directory);
  if (!lstatSync(join(directory, '.git'), { throwIfNoEntry: false })) await run(['--work-tree=.', 'init', '-q', '-b', 'main']);
  await validateCheckpointRepository(directory, run);
  await configure();
  const git = (args: string[]) => run(['--work-tree=.', ...args]);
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
