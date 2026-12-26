import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appendFileSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { devNull } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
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

/** Scope writes to the profile. Let Git discover the repository only for read-only validation. */
function checkpointGit(directory: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  // Leave HOME and XDG_CONFIG_HOME alone for local ~/ includes and default attributes and excludes.
  const global = process.env.GIT_CONFIG_GLOBAL !== undefined, system = process.env.GIT_CONFIG_SYSTEM !== undefined;
  env.GIT_CONFIG_NOSYSTEM = system ? '1' : process.env.GIT_CONFIG_NOSYSTEM;
  env.GIT_ATTR_NOSYSTEM = process.env.GIT_ATTR_NOSYSTEM;
  env.GIT_ATTR_SOURCE = process.env.GIT_ATTR_SOURCE; // Resolved in the profile repository only.
  if (global) env.GIT_CONFIG_GLOBAL = '/dev/null';
  const overridden = global || system || !!process.env.GIT_CONFIG_PARAMETERS || Number(process.env.GIT_CONFIG_COUNT) > 0;
  const prefix = ['-C', directory];
  if (overridden) prefix.push('-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=');
  const fixed = [...prefix, '--git-dir=.git', '--work-tree=.'];
  const git = (args: string[]) => exec('git', [...fixed, ...args], { maxBuffer: 1_000_000, env }).catch(error => {
    if (env.GIT_ATTR_SOURCE && error.stderr?.includes('GIT_ATTR_SOURCE'))
      throw new Error('Cannot resolve GIT_ATTR_SOURCE=' + JSON.stringify(env.GIT_ATTR_SOURCE) + ' in the checkpoint repository.', { cause: error });
    throw error;
  });

  // --git-dir bypasses Git's ownership check. For rev-parse, allow discovery up to the profile
  // with the launcher's safe.directory policy, but without inherited repository paths.
  const launcher = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^GIT_/i.test(key) || /^GIT_CONFIG_/i.test(key)));
  launcher.GIT_CEILING_DIRECTORIES = dirname(realpathSync.native(directory));
  // Git for Windows accepts /dev/null but rejects Node's native null device as a config path.
  for (const key of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM']) if (launcher[key] === devNull) launcher[key] = '/dev/null';
  const probe = async (option: string) => {
    const { stdout } = await exec('git', [...prefix, 'rev-parse', option], { env: launcher });
    return stdout.replace(/\n$/, '');
  };
  const config = async (args: string[], template?: string) => {
    const include = template ? ['-c', 'include.path=' + template] : [];
    const { stdout } = await exec('git', [...fixed, ...include, 'config', '--null', ...args], { env: launcher })
      .catch(error => { if (error.code === 1 && !error.stderr) return { stdout: '' }; throw error; });
    return stdout;
  };

  // Use only settings that determine which content Git stages, even for conditional includes.
  const stagingPolicy = async (template?: string) => {
    const values = await config(['--get-regexp', '^core\\.(attributesfile|excludesfile|ignorecase|sparsecheckout(cone)?)$'
      + '|^core\\.(autocrlf|eol|safecrlf|checkroundtripencoding)$'
      + '|^includeif\\.onbranch:.*\\.path$|^include\\.path$|^attr\\.tree$|^filter\\.[^[:cntrl:]]+\\.(clean|process|required)$'], template);
    const pairs = values.split('\0'), policy = new Map<string, string>();
    // Include the template last so its conditions see the actual repository and launcher.
    // Only the entries following that include belong in the new repository's config.
    if (template) {
      const start = pairs.lastIndexOf('include.path\n' + template);
      if (start < 0) throw new Error('Git did not read the template config at ' + template);
      pairs.splice(0, start + 1);
    }
    let onBranch = false;
    for (const pair of pairs) {
      const key = pair.split('\n', 1)[0];
      if (key.startsWith('includeif.onbranch:')) onBranch = true;
      else if (key && key !== 'include.path') policy.set(key, pair);
    }
    return { policy, onBranch };
  };
  const appendPolicy = (path: string, policy: Map<string, string>) => {
    const quote = (s: string) => '"' + s.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n') + '"';
    const lines: string[] = [];
    for (const [key, pair] of policy) {
      const parts = key.split('.'), section = parts.shift(), name = parts.pop();
      lines.push('[' + section + (parts.length ? ' ' + quote(parts.join('.')) : '') + ']');
      lines.push('\t' + name + (pair === key ? '' : ' = ' + quote(pair.slice(key.length + 1))));
    }
    if (lines.length) appendFileSync(path, '\n' + lines.join('\n') + '\n', { mode: 0o600 });
  };

  // Git normally copies the whole template. An omitted companion file can silently
  // disable an exclusion or a filter. Leave optional paths outside .git alone.
  const checkTemplateFiles = async (metadata: string, template: string, policy: Map<string, string>) => {
    for (const key of ['core.excludesfile', 'core.attributesfile']) {
      if (!policy.has(key)) continue;
      const configured = await config(['--path', '--get', key], template);
      const target = resolve(directory, configured.slice(0, -1));
      for (const root of [metadata, realpathSync.native(metadata)]) {
        const name = relative(root, target);
        if (!name || isAbsolute(name) || name === '..' || name.startsWith('..' + sep)) continue;
        if (!existsSync(target) && lstatSync(join(dirname(template), name), { throwIfNoEntry: false })) {
          const rules = key === 'core.excludesfile' ? 'info/exclude' : 'info/attributes';
          throw new Error('Git template ' + key + ' needs ' + target + ', which OptChat does not install. Use ' + rules + ' and follow docs/storage.md to recover.');
        }
        break;
      }
    }
  };

  const prepare = async () => {
    const metadata = join(directory, '.git'), pending = join(metadata, 'optchat-template.pending');
    const mainOnly = join(metadata, 'optchat-template.main');
    const existing = lstatSync(metadata, { throwIfNoEntry: false });
    // A stop between creating .git and writing the marker leaves only an empty directory.
    if (existing?.isDirectory()) {
      const marked = lstatSync(pending, { throwIfNoEntry: false });
      if (marked || !lstatSync(join(metadata, 'HEAD'), { throwIfNoEntry: false })) {
        const reason = marked ? 'Git template installation did not finish.' : 'HEAD is missing. Setup may have stopped before the template marker.';
        throw new Error('Invalid checkpoint repository at ' + metadata + '. ' + reason + ' Close Pi and verify the profile repository. '
          + 'Restore the applicable template rules in .git/info/exclude, .git/info/attributes, .git/info/sparse-checkout and .git/config. '
          + 'Follow docs/storage.md before restarting, rolling back or removing .git/optchat-template.pending if present.');
      }
    }
    let source: string | undefined;
    if (!existing) {
      source = process.env.GIT_TEMPLATE_DIR;
      if (source === undefined) {
        const configured = await config(['--path', '--get', 'init.templateDir']);
        if (configured) source = configured.slice(0, -1);
      }
      // Never let init install a custom hook or redirect. An interrupted install must not
      // turn into an ordinary checkpoint without its exclusions on the next turn.
      mkdirSync(metadata, { mode: 0o700 });
      if (source) writeFileSync(pending, '', { flag: 'wx', mode: 0o600 });
      const args = ['init', '-q', '-b', 'main'];
      if (source !== undefined) args.push('--template=');
      await git(args);
    }
    await validateCheckpointRepository(directory, probe);
    if (!source) {
      if (existsSync(mainOnly)) {
        const { stdout } = await git(['symbolic-ref', '-q', 'HEAD'])
          .catch(error => { if (error.code === 1) return { stdout: '' }; throw error; });
        if (stdout.trim() !== 'refs/heads/main') throw new Error('The Git template staging rules for this profile apply only on main.');
      }
      return;
    }
    // Git needs the initialized HEAD to resolve includeIf.onbranch. Install the selected
    // rules directly in the validated metadata, with no scratch copies in the worktree.
    let onBranch = false;
    mkdirSync(join(metadata, 'info'), { recursive: true });
    for (const file of ['info/exclude', 'info/attributes', 'info/sparse-checkout', 'config']) {
      const path = resolve(directory, source, file), stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isFile()) throw new Error('Expected a regular Git template file at ' + path);
      if (file === 'config') {
        const settings = await stagingPolicy(path);
        await checkTemplateFiles(metadata, path, settings.policy);
        appendPolicy(join(metadata, file), settings.policy);
        onBranch = settings.onBranch;
      } else copyFileSync(path, join(metadata, file), constants.COPYFILE_EXCL);
    }
    // The selected values are a snapshot. A different branch could need other protections.
    if (onBranch) renameSync(pending, mainOnly);
    else rmSync(pending);
  };

  const withPolicy = async (save: () => Promise<void>) => {
    if (!overridden) return save();
    const { policy } = await stagingPolicy();
    if (![...policy.keys()].some(key => key.includes('='))) {
      // Git's pre-2.31 quoting works on both old and new Git. Keep filter commands out of argv.
      if (policy.size) env.GIT_CONFIG_PARAMETERS = [...policy.values()]
        .map(pair => "'" + pair.replace('\n', '=').replaceAll("'", "'\\''") + "'").join(' ');
      return save();
    }
    // Older Git splits key=value at the first equals sign. A private config include preserves
    // such driver names without exposing the file to git add, even if TMPDIR is in the profile.
    const temp = mkdtempSync(resolve(directory, '.git', 'optchat-')), path = join(temp, 'config');
    try {
      appendPolicy(path, policy);
      fixed.push('-c', 'include.path=' + path);
      await save();
    } finally { rmSync(temp, { recursive: true, force: true }); }
  };
  return { git, prepare, withPolicy };
}

async function validateCheckpointRepository(directory: string, probe: (option: string) => Promise<string>) {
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
        // Allow an existing config link only to a regular file kept inside this same repository.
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
  const [gitDir, common, worktree, bare] = await Promise.all(['--absolute-git-dir', '--git-common-dir', '--show-toplevel', '--is-bare-repository'].map(probe))
    .catch(error => { throw invalid(error.message); });
  if (!gitDir || !common || !worktree || bare !== 'false') throw invalid('Expected a non-bare profile-local repository.');
  // Windows can name the same directory with different casing or an 8.3 alias (RUNNER~1). Normalize both sides natively.
  const physical = (path: string) => realpathSync.native(resolve(directory, path));
  if (physical(gitDir) !== repository || physical(common) !== repository || physical(worktree) !== realpathSync.native(directory))
    throw invalid('Git directory, common directory and worktree must match the selected profile.');
}

export async function checkpoint(directory: string) {
  const { git, prepare, withPolicy } = checkpointGit(directory);
  await prepare();
  await withPolicy(() => saveCheckpoint(directory, git));
}

async function saveCheckpoint(directory: string, git: ReturnType<typeof checkpointGit>['git']) {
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
