import { combinedOutput, type Exec, excerpt } from './exec.ts';

/** The title of the night's pull request. */
export const PULL_REQUEST_TITLE = 'Lamplighter night shift';
/** gh asks GitHub over the network: a call that takes longer is stopped, and counts as failed. */
export const GH_TIMEOUT_MS = 60_000;

const NAME_PART = /^[A-Za-z0-9_.-]+$/;
const URL_PROTOCOLS: readonly string[] = ['https:', 'http:', 'ssh:', 'git:'];

/** origin's repo on GitHub as "owner/name", or why it cannot be one. The URL itself is never put in the reason. */
export type GithubRemote = { repo: string } | { refused: string };

function stripEnd(path: string, suffix: string): string {
  return path.endsWith(suffix) ? path.slice(0, -suffix.length) : path;
}

/** Host and path of a remote URL: a URL with a scheme, or scp-style "user@host:path"; undefined for a local path. */
function hostAndPath(url: string): { host: string; path: string } | undefined {
  if (url.includes('://')) {
    try {
      const { protocol, hostname, pathname } = new URL(url);
      return URL_PROTOCOLS.includes(protocol) ? { host: hostname.toLowerCase(), path: pathname } : undefined;
    } catch {
      return undefined;
    }
  }
  const colon = url.indexOf(':');
  if (colon <= 0) {
    return undefined;
  }
  const host = url.slice(url.indexOf('@') + 1, colon);
  return host === '' ? undefined : { host: host.toLowerCase(), path: url.slice(colon + 1) };
}

/** "owner/name" of a github.com remote, in its https or ssh form, with or without ".git"; anything else is refused. */
export function githubRepoOf(url: string | undefined): GithubRemote {
  const trimmed = url?.trim() ?? '';
  if (trimmed === '') {
    return { refused: 'origin has no URL' };
  }
  const remote = hostAndPath(trimmed);
  if (!remote) {
    return { refused: 'origin is not a remote URL (a local path?)' };
  }
  if (remote.host !== 'github.com') {
    return { refused: `origin is on ${remote.host}, not github.com` };
  }
  const path = stripEnd(stripEnd(remote.path, '/'), '.git');
  const parts = (path.startsWith('/') ? path.slice(1) : path).split('/');
  const usable = parts.length === 2 && parts.every((part) => NAME_PART.test(part) && !part.startsWith('-') && !part.startsWith('.'));
  return usable ? { repo: parts.join('/') } : { refused: 'origin does not name a GitHub repo as owner/name' };
}

/** The pull request's page on GitHub. */
export function pullRequestUrl(repo: string, number: number): string {
  return `https://github.com/${repo}/pull/${number}`;
}

/** The number in the pull request URL gh prints, e.g. https://github.com/o/n/pull/12; undefined without one. */
export function pullRequestNumber(output: string): number | undefined {
  const marker = '/pull/';
  const line = output.trim().split('\n').at(-1) ?? '';
  const at = line.lastIndexOf(marker);
  const digits = at === -1 ? '' : stripEnd(line.slice(at + marker.length), '/');
  const number = Number(digits);
  return digits !== '' && [...digits].every((char) => char >= '0' && char <= '9') && Number.isSafeInteger(number) && number > 0
    ? number
    : undefined;
}

export function pullRequestBody(base: string, head: string): string {
  return [
    `Lamplighter's crew migrates this repo to TypeScript overnight, one file at a time, with Tirion, and pushes the night's work to \`${head}\`.`,
    `SonarQube analyzes this pull request after every push. \`${base}\` only moves forward, as a fast-forward, to commits SonarQube has passed.`,
  ].join('\n\n');
}

/** Where the pull request goes: from `head` into `base`, in the GitHub repo `repo` ("owner/name"). */
export interface PullRequestTarget {
  repo: string;
  base: string;
  head: string;
}

/** Runs gh through `exec`, like git; throws with gh's own words when it fails, is missing or times out. */
async function gh(exec: Exec, ghBin: string, cwd: string, args: readonly string[], input?: string): Promise<string> {
  const result = await exec(ghBin, args, cwd, input === undefined ? { timeoutMs: GH_TIMEOUT_MS } : { timeoutMs: GH_TIMEOUT_MS, input });
  if (result.exitCode !== 0) {
    const said = result.timedOut ? 'timed out' : excerpt(combinedOutput(result), 200) || `exit code ${result.exitCode}`;
    throw new Error(`gh ${args.slice(0, 2).join(' ')} failed: ${said}`);
  }
  return result.stdout;
}

/** The numbers of the open pull requests from `head`, in the repo. */
export async function openPullRequests(exec: Exec, ghBin: string, cwd: string, { repo, head }: Omit<PullRequestTarget, 'base'>): Promise<number[]> {
  const stdout = await gh(exec, ghBin, cwd, ['pr', 'list', '--repo', repo, '--head', head, '--state', 'open', '--json', 'number']);
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    throw new Error('gh pr list failed: its reply is not JSON');
  }
  if (!Array.isArray(value)) {
    throw new Error('gh pr list failed: its reply is not a list');
  }
  return value.flatMap((entry: unknown) => {
    const number = typeof entry === 'object' && entry !== null ? (entry as { number?: unknown }).number : undefined;
    return typeof number === 'number' && Number.isSafeInteger(number) && number > 0 ? [number] : [];
  });
}

/** One pull request, in the GitHub repo `repo` ("owner/name"): always named with --repo, so gh never guesses upstream. */
export interface PullRequestRef {
  repo: string;
  number: number;
}

/** Posts a comment on the pull request; the body goes on standard input, so no length or quoting limit applies. */
export async function commentOnPullRequest(exec: Exec, ghBin: string, cwd: string, { repo, number }: PullRequestRef, body: string): Promise<void> {
  await gh(exec, ghBin, cwd, ['pr', 'comment', String(number), '--repo', repo, '--body-file', '-'], body);
}

/** The pull request's description as it is now. */
export async function pullRequestDescription(exec: Exec, ghBin: string, cwd: string, { repo, number }: PullRequestRef): Promise<string> {
  const stdout = await gh(exec, ghBin, cwd, ['pr', 'view', String(number), '--repo', repo, '--json', 'body']);
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    throw new Error('gh pr view failed: its reply is not JSON');
  }
  const body = typeof value === 'object' && value !== null ? (value as { body?: unknown }).body : undefined;
  if (typeof body !== 'string') {
    throw new Error('gh pr view failed: its reply has no body');
  }
  return body;
}

/** Replaces the pull request's description; the body goes on standard input. */
export async function editPullRequestDescription(exec: Exec, ghBin: string, cwd: string, { repo, number }: PullRequestRef, body: string): Promise<void> {
  await gh(exec, ghBin, cwd, ['pr', 'edit', String(number), '--repo', repo, '--body-file', '-'], body);
}

/** Opens the pull request and returns its number. */
export async function createPullRequest(exec: Exec, ghBin: string, cwd: string, { repo, base, head }: PullRequestTarget): Promise<number> {
  const args = ['pr', 'create', '--repo', repo, '--base', base, '--head', head, '--title', PULL_REQUEST_TITLE, '--body', pullRequestBody(base, head)];
  const number = pullRequestNumber(await gh(exec, ghBin, cwd, args));
  if (number === undefined) {
    throw new Error('gh pr create failed: it printed no pull request URL');
  }
  return number;
}
