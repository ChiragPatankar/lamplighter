import { type CommandResult, type Exec, excerpt, combinedOutput } from './exec.ts';

async function git(exec: Exec, repo: string, args: readonly string[]): Promise<CommandResult> {
  return exec('git', args, repo);
}

async function gitOrThrow(exec: Exec, repo: string, args: readonly string[]): Promise<string> {
  const result = await git(exec, repo, args);
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${excerpt(combinedOutput(result), 300)}`);
  }
  return result.stdout;
}

/** source/adjust.js -> source/adjust.ts */
export function toTsPath(path: string): string {
  return path.replace(/\.js$/, '.ts');
}

/**
 * Puts the working tree back to HEAD: every finished file is committed, so anything
 * else is a half-done attempt. Untracked files are only removed inside `include`.
 */
export async function resetWorkingTree(exec: Exec, repo: string, include: readonly string[]): Promise<void> {
  await gitOrThrow(exec, repo, ['reset', '--hard', 'HEAD']);
  await gitOrThrow(exec, repo, ['clean', '-fd', '--', ...include]);
}

/**
 * The working tree against HEAD as a binary-safe patch, new untracked files under `include` included: they are
 * marked intent-to-add for the diff, then unmarked again, so the index is as it was.
 */
export async function diffAgainstHead(exec: Exec, repo: string, include: readonly string[]): Promise<string> {
  const listed = await gitOrThrow(exec, repo, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...include]);
  const untracked = listed.split('\0').filter((path) => path !== '');
  if (untracked.length > 0) {
    await gitOrThrow(exec, repo, ['add', '--intent-to-add', '--', ...untracked]);
  }
  try {
    return await gitOrThrow(exec, repo, ['diff', '--binary', 'HEAD']);
  } finally {
    if (untracked.length > 0) {
      await gitOrThrow(exec, repo, ['reset', '--quiet', '--', ...untracked]);
    }
  }
}

/** Repo-relative paths that differ from HEAD (renames give both sides), untracked files included. */
export async function changedPaths(exec: Exec, repo: string): Promise<string[]> {
  const stdout = await gitOrThrow(exec, repo, ['status', '--porcelain', '--untracked-files=all']);
  return parsePorcelain(stdout);
}

export function parsePorcelain(stdout: string): string[] {
  return stdout
    .split('\n')
    .filter((line) => line.length > 3)
    .flatMap((line) => line.slice(3).split(' -> '))
    .map(unquote);
}

function unquote(path: string): string {
  return path.startsWith('"') && path.endsWith('"') ? (JSON.parse(path) as string) : path;
}

/** A file's content at HEAD. */
export async function showHead(exec: Exec, repo: string, path: string): Promise<string> {
  return gitOrThrow(exec, repo, ['show', `HEAD:${path}`]);
}

/** Of `paths`, those tracked at HEAD. */
export async function trackedAtHead(exec: Exec, repo: string, paths: readonly string[]): Promise<string[]> {
  if (paths.length === 0) {
    return [];
  }
  const stdout = await gitOrThrow(exec, repo, ['ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', ...paths]);
  return stdout.split('\0').filter((path) => path !== '');
}

/** Puts tracked files back to their HEAD content, in the index and the working tree. */
export async function checkoutFromHead(exec: Exec, repo: string, paths: readonly string[]): Promise<void> {
  if (paths.length > 0) {
    await gitOrThrow(exec, repo, ['checkout', 'HEAD', '--', ...paths]);
  }
}

export async function headMessage(exec: Exec, repo: string): Promise<string> {
  return (await gitOrThrow(exec, repo, ['log', '-1', '--format=%B'])).trim();
}

export async function headSha(exec: Exec, repo: string): Promise<string> {
  return (await gitOrThrow(exec, repo, ['rev-parse', 'HEAD'])).trim();
}

/** Stages every change under `include` and commits it. */
export async function commitAll(exec: Exec, repo: string, include: readonly string[], message: string): Promise<void> {
  await gitOrThrow(exec, repo, ['add', '-A', '--', ...include]);
  await gitOrThrow(exec, repo, ['commit', '-m', message]);
}

/** Whether `ancestor` is `descendant` or one of its ancestors; false too when git does not know either commit. */
export async function isAncestor(exec: Exec, repo: string, ancestor: string, descendant: string): Promise<boolean> {
  const result = await git(exec, repo, ['merge-base', '--is-ancestor', ancestor, descendant]);
  return result.exitCode === 0;
}

export async function push(exec: Exec, repo: string): Promise<CommandResult> {
  return git(exec, repo, ['push']);
}

/** `git push origin <refspec>`, never forced: a push that is not a fast-forward is rejected by git. */
export async function pushToOrigin(exec: Exec, repo: string, refspec: string): Promise<CommandResult> {
  return git(exec, repo, ['push', 'origin', refspec]);
}

/** The origin remote's URL; undefined when there is none or git cannot say. */
export async function originUrl(exec: Exec, repo: string): Promise<string | undefined> {
  const result = await git(exec, repo, ['remote', 'get-url', 'origin']);
  return result.exitCode === 0 ? result.stdout.trim() : undefined;
}
