import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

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
