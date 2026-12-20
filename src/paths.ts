import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/**
 * Resolves `candidate` against `base` and returns the absolute result, or throws unless it stays inside `base`.
 * Every path that comes from the command line or the config file goes through here before it reaches the file
 * system, so a malicious value (`../../etc`, an absolute path elsewhere, a NUL byte) is refused at the boundary.
 */
export function resolveInside(base: string, candidate: string, what = 'path'): string {
  if (base.includes('\0') || candidate.includes('\0')) {
    throw new Error(`${what} must not contain a NUL byte`);
  }
  const root = resolve(base);
  const resolved = resolve(root, candidate);
  const prefix = root.endsWith(sep) ? root : root + sep;
  if (resolved !== root && !resolved.startsWith(prefix)) {
    throw new Error(`${what} must stay inside ${root}, got "${candidate}"`);
  }
  return resolved;
}

/** True when `dir` is an absolute path, free of NUL bytes, to a directory holding a `.git` entry. */
export function isGitRepo(dir: string): boolean {
  if (dir.includes('\0') || !isAbsolute(dir) || !existsSync(dir) || !statSync(dir).isDirectory()) {
    return false;
  }
  return existsSync(join(dir, '.git'));
}

/**
 * The target repo named in a config file: resolved against the config file's folder, and confined to that folder's
 * parent (the workspace holding both lamplighter and the target repo). It must be a git working tree, and must not
 * reach outside the workspace through a symbolic link either.
 */
export function resolveRepo(configPath: string, repo: string): string {
  const configDir = dirname(resolve(configPath));
  const workspace = dirname(configDir);
  const resolved = resolveInside(workspace, resolve(configDir, repo), 'repo');
  if (!isGitRepo(resolved)) {
    throw new Error(`repo must be a directory holding a git repository (with a .git entry), got "${repo}"`);
  }
  resolveInside(realpathSync(workspace), realpathSync(resolved), 'repo');
  return resolved;
}

/** A local path and what a published page or log says instead, e.g. the target repo's folder and "../ramda". */
export type PathReplacement = readonly [path: string, shownAs: string];

/** The folders a night works in, as named on this machine. */
export interface LocalPlaces {
  repo: string;
  /** How the repo is named when its path cannot be shown relative to `cwd`, e.g. "ramda/ramda". */
  repoName: string;
  stateDir: string;
  runsDir?: string;
  /** Lamplighter's own folder; defaults to the current directory. */
  cwd?: string;
  /** The home folder; defaults to this user's. */
  home?: string;
}

/**
 * A local path as it is published: relative to Lamplighter's folder when it is inside it or beside it ("runs",
 * "../ramda"), else `fallback`, as a path that climbs further out would still spell out the absolute one.
 */
function shownAs(path: string, cwd: string, fallback: string): string {
  const fromCwd = relative(cwd, path);
  if (fromCwd === '') {
    return '.';
  }
  return isAbsolute(fromCwd) || fromCwd.startsWith(`..${sep}..`) ? fallback : fromCwd;
}

/** The local paths a night could leave in its output, each also by its real path (macOS's /var is /private/var). */
export function localPaths({ repo, repoName, stateDir, runsDir, cwd = process.cwd(), home = homedir() }: LocalPlaces): PathReplacement[] {
  const named: PathReplacement[] = [
    [repo, shownAs(repo, cwd, repoName)],
    [stateDir, shownAs(stateDir, cwd, basename(stateDir))],
    ...(runsDir ? [[runsDir, shownAs(runsDir, cwd, basename(runsDir))] as const] : []),
    [cwd, '.'],
    [home, '~'],
  ];
  const real = named.filter(([path]) => existsSync(path)).map(([path, shown]): PathReplacement => [realpathSync(path), shown]);
  return [...named, ...real];
}

/** Replaces the given paths, longest first, in a text and in any data made of objects, arrays and strings. */
export interface PathScrubber {
  text(text: string): string;
  /** A copy of the value as JSON would see it, every string (keys too) scrubbed; undefined properties are kept. */
  value<T>(value: T): T;
}

function hasToJson(value: object): value is { toJSON(): unknown } {
  return typeof (value as { toJSON?: unknown }).toJSON === 'function';
}

/** A scrubber for published output; paths too short to be specific ("/", relative ones) are ignored. */
export function pathScrubber(replacements: readonly PathReplacement[]): PathScrubber {
  const usable = replacements
    .filter(([path]) => path.length > 1 && path !== '/' && path.includes('/'))
    .sort((a, b) => b[0].length - a[0].length);
  const text = (input: string): string => usable.reduce((result, [path, shown]) => result.replaceAll(path, shown), input);
  const scrub = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return text(value);
    }
    if (Array.isArray(value)) {
      return value.map(scrub);
    }
    if (value === null || typeof value !== 'object') {
      return value;
    }
    if (hasToJson(value)) {
      return scrub(value.toJSON());
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [text(key), scrub(item)]));
  };
  return { text, value: <T>(value: T) => scrub(value) as T };
}
