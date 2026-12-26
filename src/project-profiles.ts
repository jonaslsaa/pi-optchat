import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { record } from './core/cache.ts';
import { checkSocketPath, createProfileDirectory, PROJECT_ID, profilePath, profileSocket } from './profiles.ts';

export interface ProjectProfile { kind: 'project'; dir: string; id?: string }
const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
export type ProfileSelection = string | ProjectProfile;
/** null explicitly keeps a session in plain Pi, even inside a project. */
export type ProfileChoice = ProfileSelection | null;
const relative = '.pi/optchat';
const outputLine = (text: string) => text.replace(/\r?\n$/, '');
const environment = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
function git(cwd: string, args: string[]) {
  return spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 3000, env: { ...environment(), LC_ALL: 'C' } });
}
/** Git resolves subdirectories, submodules and linked worktrees to their own root. Discovery never creates a profile. */
export function projectLocation(cwd: string): ProjectProfile | undefined {
  const result = git(cwd, ['rev-parse', '--show-toplevel']);
  if (result.status !== 0) {
    if ((result.error && 'code' in result.error && result.error.code === 'ENOENT') || /not a git repository|must be run in a work tree/.test(result.stderr ?? '')) return undefined;
    throw new Error(`Could not find the project root: ${result.error?.message ?? result.stderr.trim()}`);
  }
  return { kind: 'project', dir: join(realpathSync(outputLine(result.stdout)), '.pi', 'optchat') };
}
function projectRoot(profile: ProjectProfile) {
  const dir = profile.dir;
  if (!isAbsolute(dir) || resolve(dir) !== dir || basename(dir) !== 'optchat' || basename(dirname(dir)) !== '.pi')
    throw new Error('Invalid project profile binding.');
  return dirname(dirname(dir));
}
export function resolveProfile(profile: ProfileSelection) {
  if (typeof profile === 'string') return { name: profile, dir: profilePath(profile) };
  const root = projectRoot(profile);
  return { name: basename(root).replace(/[\x00-\x1f\x7f-\x9f]/g, '?') || root, dir: profile.dir };
}
// Older versions read only name. An invalid global name makes them refuse a resume
// instead of treating a bound session as unbound and choosing a different memory.
export const profileBinding = (profile: ProfileChoice) => profile === null ? { kind: 'none', name: '(none)' }
  : typeof profile === 'string' ? { name: profile } : { ...profile, name: '(project)' };
export function parseProfileBinding(value: unknown): ProfileChoice | undefined {
  if (!record(value)) return undefined;
  if (value.kind === 'none') return null;
  if (value.kind === 'project') {
    if (typeof value.dir !== 'string') throw new Error('Invalid project profile binding.');
    const profile: ProjectProfile = { kind: 'project', dir: value.dir };
    if (value.id !== undefined) {
      if (!validId(value.id)) throw new Error('Invalid project profile binding.');
      profile.id = value.id;
    }
    projectRoot(profile); return profile;
  }
  return (value.kind === undefined || value.kind === 'global') && typeof value.name === 'string' ? value.name : undefined;
}
export const sameProfile = (a: ProfileChoice | undefined, b: ProfileChoice) => a !== undefined
  && (a === null || b === null || typeof a === 'string' || typeof b === 'string' ? a === b : a.dir === b.dir && a.id === b.id);

function directory(path: string) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry && !entry.isDirectory()) throw new Error(`Project profile requires a real directory, not a file or symlink: ${path}`);
  return entry !== undefined;
}
function projectDirectoryExists(profile: ProjectProfile) {
  const root = projectRoot(profile);
  if (!directory(dirname(profile.dir)) || !directory(profile.dir)) return false;
  if (realpathSync(root) !== root) throw new Error(`The project profile no longer belongs to its original worktree: ${root}`);
  directory(join(profile.dir, '.git')); // Checkpoints must not follow a linked Git directory.
  return true;
}
/** A creator may have died before writing both required files. Never adopt or overwrite a partial profile. */
function readProjectProfile(dir: string): ProjectProfile {
  for (const file of ['config.json', 'AGENTS.md']) {
    if (!lstatSync(join(dir, file), { throwIfNoEntry: false })?.isFile())
      throw new Error(`Incomplete project profile: restore ${file} in ${dir} or move the directory aside before creating a new profile.`);
  }
  const path = join(dir, PROJECT_ID), entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return { kind: 'project', dir }; // Profiles created before IDs have matching path-only bindings.
  const id = entry.isFile() && readFileSync(path, 'utf8').trim();
  if (!validId(id)) throw new Error(`Invalid project profile identity: ${path}`);
  return { kind: 'project', dir, id };
}
export function projectProfileAt(location: ProjectProfile) {
  return projectDirectoryExists(location) ? readProjectProfile(location.dir) : undefined;
}
export function discoverProjectProfile(cwd: string) {
  const profile = projectLocation(cwd);
  return profile && projectProfileAt(profile);
}
/** Keep private memory out of the source repository without editing tracked .gitignore files. */
function protectProjectProfile(profile: ProjectProfile) {
  for (const purpose of ['lock', 'windows', 'remote'] as const) checkSocketPath(profileSocket(profile.dir, purpose));
  const root = projectRoot(profile), current = projectLocation(root);
  // A saved session can outlive its repository, but it must never move into another worktree.
  if (current && current.dir !== profile.dir)
    throw new Error(`The project profile no longer belongs to its original worktree: ${root}`);
  if (!current) return;
  const tracked = git(root, ['ls-files', '--', relative]);
  if (tracked.status !== 0 || tracked.stdout) throw new Error('Project profile files are tracked by Git. Remove them from the index before opening this profile.');
  const ignored = () => {
    const probe = git(root, ['check-ignore', '--no-index', '-q', '--', `${relative}/`]);
    if (probe.status !== 0 && probe.status !== 1) throw new Error(`Could not check project ignores: ${probe.error?.message ?? probe.stderr.trim()}`);
    return probe.status === 0;
  };
  if (ignored()) return;
  const found = git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude']);
  if (found.status !== 0) throw new Error(`Could not find Git's exclude file: ${found.error?.message ?? found.stderr.trim()}`);
  const path = outputLine(found.stdout), stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error(`Git's exclude file must be a regular file: ${path}`);
  const text = stat ? readFileSync(path, 'utf8') : '', newline = text.includes('\r\n') ? '\r\n' : '\n';
  mkdirSync(dirname(path), { recursive: true });
  if (!text.split(/\r?\n/).includes(`/${relative}/`)) appendFileSync(path, `${text && !text.endsWith('\n') ? newline : ''}/${relative}/${newline}`);
  if (!ignored()) throw new Error(`Project .gitignore rules expose ${relative}. Add /${relative}/ to the project .gitignore before opening its profile.`);
}
/** A missing or replaced project can be restored while Pi is still open. */
export class ProjectIdentityError extends Error {}
/** A window may outlive its owner. Recheck the on-disk identity without running Git or changing ignores. */
export function checkProjectIdentity(profile: ProfileSelection) {
  if (typeof profile === 'string') return;
  let current: ProjectProfile | undefined;
  try { current = projectProfileAt(profile); }
  catch (cause) { throw new ProjectIdentityError(cause instanceof Error ? cause.message : String(cause), { cause }); }
  if (!current) throw new ProjectIdentityError(`Project profile does not exist: ${profile.dir}`);
  if (!sameProfile(current, profile)) throw new ProjectIdentityError(`This session belongs to a different project profile. Restore the original profile at ${profile.dir}.`);
}
/** Validate before opening a profile or connecting to its owner. Picker labels only need resolveProfile. */
export function prepareProfile(profile: ProfileSelection) {
  checkProjectIdentity(profile);
  if (typeof profile !== 'string') protectProjectProfile(profile);
  return resolveProfile(profile);
}
export function createProjectProfile(cwd: string): ProjectProfile {
  const profile = projectLocation(cwd);
  if (!profile) throw new Error('Project profiles require a Git worktree.');
  const exists = projectDirectoryExists(profile);
  protectProjectProfile(profile);
  if (exists) return readProjectProfile(profile.dir);
  const id = randomUUID();
  createProfileDirectory(profile.dir, resolveProfile(profile).name, id);
  return { ...profile, id };
}
