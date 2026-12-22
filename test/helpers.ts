import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { LamplighterConfig } from '../src/config.ts';
import type { Crew } from '../src/crew.ts';
import { execCommand, type Exec } from '../src/exec.ts';
import { type CrewLessons, LessonBook, type LessonRequest, type LessonWriter } from '../src/lessons.ts';
import type { AgentName, NightLog } from '../src/log.ts';
import { createLedger, type Ledger } from '../src/state.ts';
import { FIX_TASK_START } from '../src/watch.ts';

export const SOURCE_FILES: Record<string, string> = {
  'source/a.js': 'export default function a(x) {\n  return x;\n}\n',
  'source/b.js': "import a from './a.js';\nexport default function b(x) {\n  return a(x) + 1;\n}\n",
  'source/c.js': "import b from './b.js';\nexport default function c(x) {\n  return b(x) * 2;\n}\n",
};

export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `lamplighter-${prefix}-`));
}

export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
  }
}

/** Where git lives on macOS and Linux; run by absolute path so no PATH lookup happens. */
export const GIT = '/usr/bin/git';

export function git(repo: string, ...args: string[]): string {
  return execFileSync(GIT, args, {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
  }).trim();
}

/** A git repo with the given files committed on main. */
export function gitRepo(files: Record<string, string> = SOURCE_FILES): string {
  const repo = tempDir('repo');
  writeFiles(repo, files);
  git(repo, 'init', '--quiet', '--initial-branch=main');
  git(repo, 'config', 'user.email', 'night@example.com');
  git(repo, 'config', 'user.name', 'Night Shift');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'add', '-A');
  git(repo, 'commit', '--quiet', '-m', 'initial');
  return repo;
}

/** Gives the repo a bare origin to push to, with main pushed and tracked; returns the origin's path. */
export function withOrigin(repo: string): string {
  const origin = tempDir('origin');
  git(origin, 'init', '--quiet', '--bare', '--initial-branch=main');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '--quiet', '-u', 'origin', 'main');
  return origin;
}

/** The GitHub repo a GitHub-like origin names. */
export const GITHUB_REPO = 'night/ramda';

/**
 * Gives the repo a bare origin whose URL names a GitHub repo (as `git remote get-url origin` shows it) while pushes
 * go to the bare repo, through origin's push URL; returns the bare repo's path.
 */
export function withGithubOrigin(repo: string): string {
  const origin = withOrigin(repo);
  git(repo, 'remote', 'set-url', 'origin', `https://github.com/${GITHUB_REPO}.git`);
  git(repo, 'config', 'remote.origin.pushurl', origin);
  return origin;
}

export interface FakeGh {
  bin: string;
  /** One JSON line per call: gh's arguments. */
  callsFile: string;
  /** The pull requests it opened (with their descriptions) and the comments posted on them, as JSON. */
  stateFile: string;
}

export interface FakeGhOptions {
  /** This many first calls fail, as without a network. */
  failures?: number;
  /** `pr comment` and `pr edit` fail, as when the token may not write to the repo. */
  refuseWrites?: boolean;
}

/** What the fake gh holds: its pull requests and the comments posted on them. */
export interface FakeGhState {
  pullRequests: { number: number; repo: string; base: string; head: string; state: string; body: string }[];
  comments: { number: number; repo: string; body: string }[];
}

export function fakeGhState(gh: FakeGh): FakeGhState {
  return existsSync(gh.stateFile) ? (JSON.parse(readFileSync(gh.stateFile, 'utf8')) as FakeGhState) : { pullRequests: [], comments: [] };
}

/**
 * A stand-in for GitHub's CLI over a bare origin: `pr create` opens a pull request and prints its URL, `pr list`
 * prints the open ones from a head branch. Like GitHub, a pull request whose base holds its head is merged.
 * `pr view --json body` prints a description, `pr comment` and `pr edit` read theirs from standard input
 * (`--body-file -`), merged pull requests included.
 */
export function fakeGh(dir: string, origin: string, options: FakeGhOptions = {}): FakeGh {
  const bin = join(dir, 'fake-gh.mjs');
  const callsFile = join(dir, 'gh-calls.jsonl');
  const stateFile = join(dir, 'gh-state.json');
  const script = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + '\\n');
const file = ${JSON.stringify(stateFile)};
const state = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { failures: ${options.failures ?? 0}, next: 1, pullRequests: [], comments: [] };
const save = () => writeFileSync(file, JSON.stringify(state, null, 2));
if (state.failures > 0) {
  state.failures -= 1;
  save();
  process.stderr.write('error connecting to api.github.com\\n');
  process.exit(1);
}
const flag = (name) => args[args.indexOf(name) + 1];
const holds = (base, head) => {
  try {
    execFileSync(${JSON.stringify(GIT)}, ['merge-base', '--is-ancestor', 'refs/heads/' + head, 'refs/heads/' + base], { cwd: ${JSON.stringify(origin)}, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
for (const pr of state.pullRequests) {
  if (pr.state === 'OPEN' && holds(pr.base, pr.head)) {
    pr.state = 'MERGED';
  }
}
if (args[0] === 'pr' && args[1] === 'list') {
  save();
  const open = state.pullRequests.filter((pr) => pr.state === 'OPEN' && pr.repo === flag('--repo') && pr.head === flag('--head'));
  process.stdout.write(JSON.stringify(open.map((pr) => ({ number: pr.number }))) + '\\n');
} else if (args[0] === 'pr' && args[1] === 'create') {
  const pr = { number: state.next, repo: flag('--repo'), base: flag('--base'), head: flag('--head'), state: 'OPEN', body: flag('--body') };
  state.next += 1;
  state.pullRequests.push(pr);
  save();
  process.stdout.write('https://github.com/' + pr.repo + '/pull/' + pr.number + '\\n');
} else if (args[0] === 'pr' && ['view', 'comment', 'edit'].includes(args[1])) {
  const pr = state.pullRequests.find((candidate) => candidate.number === Number(args[2]) && candidate.repo === flag('--repo'));
  if (!pr) {
    save();
    process.stderr.write('GraphQL: Could not resolve to a PullRequest with the number of ' + args[2] + '\\n');
    process.exit(1);
  }
  if (args[1] === 'view') {
    save();
    process.stdout.write(JSON.stringify({ body: pr.body }) + '\\n');
  } else if (${JSON.stringify(options.refuseWrites ?? false)}) {
    save();
    process.stderr.write('GraphQL: Resource not accessible by integration\\n');
    process.exit(1);
  } else {
    const body = flag('--body-file') === '-' ? readFileSync(0, 'utf8') : '';
    if (args[1] === 'comment') {
      state.comments.push({ number: pr.number, repo: pr.repo, body });
    } else {
      pr.body = body;
    }
    save();
  }
} else {
  process.stderr.write('unknown command: ' + args.join(' ') + '\\n');
  process.exit(2);
}
`;
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  return { bin, callsFile, stateFile };
}

export function commitSubjects(repo: string): string[] {
  return git(repo, 'log', '--format=%s').split('\n');
}

export function testConfig(repo: string, overrides: Partial<LamplighterConfig> = {}): LamplighterConfig {
  return {
    repo,
    include: ['source'],
    exclude: [],
    typecheck: 'true',
    test: 'true',
    tirionBin: 'tirion',
    ghBin: 'gh',
    maxAttempts: 2,
    timeoutSeconds: 60,
    // Off unless a test turns it on; a fake Saboteur's tests are plain Node scripts.
    saboteur: { enabled: false, command: 'node', timeoutSeconds: 30 },
    sonar: {
      enabled: true,
      host: 'https://sonar.invalid',
      projectKey: 'night_ramda',
      branch: 'main',
      workBranch: 'night-shift',
      batchSize: 8,
      analysisTimeoutMinutes: 20,
      maxFixAttempts: 1,
      settleAfterBatches: 3,
    },
    ...overrides,
  };
}

/** A lesson writer that answers every failure with `reply`, and the requests it was given. */
export function fakeLessons(
  stateDir: string,
  reply: string | ((request: LessonRequest) => Promise<string>),
): CrewLessons & { requests: LessonRequest[] } {
  const requests: LessonRequest[] = [];
  const writer: LessonWriter = async (request) => {
    requests.push(request);
    return typeof reply === 'string' ? reply : reply(request);
  };
  return { book: new LessonBook(join(stateDir, 'lessons.json')), writer, requests };
}

export interface MemoryLog extends NightLog {
  lines: string[];
  events: { agent: AgentName; event: string }[];
  /** The same events with their fields. */
  details: { agent: AgentName; event: string; data: Record<string, unknown> }[];
}

export function memoryLog(): MemoryLog {
  const lines: string[] = [];
  const events: { agent: AgentName; event: string }[] = [];
  const details: MemoryLog['details'] = [];
  return {
    lines,
    events,
    details,
    line: (agent, message) => lines.push(`[${agent}] ${message}`),
    event: (agent, event, data = {}) => {
      events.push({ agent, event });
      details.push({ agent, event, data });
    },
  };
}

export function testCrew(config: LamplighterConfig, options: { ledger?: Ledger; exec?: Exec } = {}): Crew & { log: MemoryLog } {
  return {
    config,
    ledger: options.ledger ?? createLedger({ targetRepo: config.repo, files: Object.keys(SOURCE_FILES) }),
    stateDir: tempDir('state'),
    log: memoryLog(),
    exec: options.exec ?? execCommand,
    model: 'test-model',
    effort: 'low',
    clock: () => new Date(),
  };
}

export interface FakeTirion {
  bin: string;
  /** One line per call: the path Tirion was asked to migrate. */
  callsFile: string;
  /** Written with the hanging process's pid when it starts hanging. */
  pidFile: string;
  /** The hanging process appends a line here every 50 ms until it is stopped. */
  heartbeatFile: string;
  /** One line per Saboteur call: the path it attacked. */
  sabotageCallsFile: string;
  /** One JSON line per `tirion savings` call: its arguments, folder and environment's names. */
  savingsCallsFile: string;
  /** One JSON line per migration call: the full task Tirion was given. */
  tasksFile: string;
  /** One JSON line per SonarQube fix call: the full task Tirion was given. */
  fixTasksFile: string;
}

export interface FakeTirionOptions {
  hangOn?: string;
  providerDownOnce?: boolean;
  /** Paths the fake Saboteur breaks: its test prints a counterexample and fails. Every other file survives. */
  breaks?: string[];
  /** .ts paths whose SonarQube fix hides the findings behind a NOSONAR comment instead of fixing them. */
  suppressesFindings?: string[];
  /** Each run reports this cost in `usage.turn`, all of it covered by a subscription plan; without it, no cost. */
  costUsdMicros?: number;
  /** What `tirion savings` prints; without it, the cost report fails (exit 1). */
  savingsCsv?: string;
}

/** The line the fake Tirion's SonarQube fix appends; a fake SonarQube reports no findings on a file holding it. */
export const SONAR_FIX_LINE = '// fixed for SonarQube';

/**
 * A stand-in for Tirion: reads the task from stdin, records the path, does the `git mv`
 * and prints a result-json report. With `hangOn`, the first call for that path hangs, writing to
 * `heartbeatFile` like a Tirion still at work, and keeps going if its parent is killed; with
 * `providerDownOnce`, the first call exits 75 as if the provider were unreachable. A retry
 * (a task that names a previous failure) is recorded as `<path> retry`.
 * Given the Saboteur's task instead, it writes a test (a plain Node script) that passes when the old copy
 * is in place, or fails with a counterexample for a path in `breaks`.
 * Given a SonarQube fix task, it appends SONAR_FIX_LINE to the file, or a NOSONAR comment for a path in
 * `suppressesFindings`.
 */
export function fakeTirion(dir: string, options: FakeTirionOptions = {}): FakeTirion {
  const bin = join(dir, 'fake-tirion.mjs');
  const callsFile = join(dir, 'tirion-calls.log');
  const sabotageCallsFile = join(dir, 'saboteur-calls.log');
  const pidFile = join(dir, 'tirion-hang.pid');
  const heartbeatFile = join(dir, 'tirion-heartbeat.log');
  const tasksFile = join(dir, 'tirion-tasks.jsonl');
  const fixTasksFile = join(dir, 'tirion-fix-tasks.jsonl');
  const marker = join(dir, 'tirion-hung');
  const savingsCallsFile = join(dir, 'tirion-savings-calls.jsonl');
  const cost = options.costUsdMicros;
  const turn = cost === undefined ? undefined : { estimated_usd_micros: cost, subscription_covered_usd_micros: cost, usd_origin: 'local_estimate' };
  const script = `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname } from 'node:path';
if (process.argv[2] === 'savings') {
  appendFileSync(${JSON.stringify(savingsCallsFile)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), env: Object.keys(process.env) }) + '\\n');
  const csv = ${JSON.stringify(options.savingsCsv ?? null)};
  if (csv === null) {
    process.stderr.write('no cost report here\\n');
    process.exit(1);
  }
  process.stdout.write(csv);
  process.exit(0);
}
const turn = ${JSON.stringify(turn ?? null)};
const withCost = (usage) => (turn ? { ...usage, turn } : usage);
const task = readFileSync(0, 'utf8');
if (task.startsWith('You are the Saboteur')) {
  const path = task.match(/crew\\. (.+) was just migrated to /)[1];
  const oldCopy = task.match(/The old implementation is at (.+)\\. Your job/)[1];
  const testFile = task.match(/test file at (\\S+) in the same/)[1];
  appendFileSync(${JSON.stringify(sabotageCallsFile)}, path + '\\n');
  const broken = ${JSON.stringify(options.breaks ?? [])}.includes(path);
  mkdirSync(dirname(testFile), { recursive: true });
  writeFileSync(testFile, broken
    ? "console.log('Property failed after 3 tests');\\nconsole.log('  Counterexample: [-1]');\\nprocess.exit(1);\\n"
    : 'process.exit(require("node:fs").existsSync(' + JSON.stringify(oldCopy) + ') ? 0 : 2);\\n');
  process.stdout.write(JSON.stringify({ outcome: { status: 'completed' }, final_text: broken ? 'BROKEN: [-1]' : 'SURVIVED', usage: withCost({}) }));
  process.exit(0);
}
if (task.startsWith(${JSON.stringify(FIX_TASK_START)})) {
  const tsPath = task.split('\\n')[0].slice(${FIX_TASK_START.length + 1}, -1);
  appendFileSync(${JSON.stringify(fixTasksFile)}, JSON.stringify(task) + '\\n');
  const suppress = ${JSON.stringify(options.suppressesFindings ?? [])}.includes(tsPath);
  appendFileSync(tsPath, (suppress ? '// NOSONAR' : ${JSON.stringify(SONAR_FIX_LINE)}) + '\\n');
  process.stdout.write(JSON.stringify({ outcome: { status: 'completed' }, final_text: 'Fixed.\\nDONE', usage: withCost({}) }));
  process.exit(0);
}
const path = task.match(/TypeScript: (.+)\\.$/m)[1];
const retry = task.includes('A previous attempt failed') ? ' retry' : '';
appendFileSync(${JSON.stringify(callsFile)}, path + retry + '\\n');
appendFileSync(${JSON.stringify(tasksFile)}, JSON.stringify(task) + '\\n');
if (${JSON.stringify(options.providerDownOnce ?? false)} && !existsSync(${JSON.stringify(marker)})) {
  writeFileSync(${JSON.stringify(marker)}, '');
  process.exit(75);
}
if (path === ${JSON.stringify(options.hangOn ?? null)} && !existsSync(${JSON.stringify(marker)})) {
  writeFileSync(${JSON.stringify(marker)}, '');
  writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
  setInterval(() => appendFileSync(${JSON.stringify(heartbeatFile)}, 'working\\n'), 50);
  setTimeout(() => process.exit(1), 60000);
} else {
  const tsPath = path.replace(/\\.js$/, '.ts');
  execFileSync('git', ['mv', path, tsPath]);
  appendFileSync(tsPath, 'export type Lit = true;\\n');
  process.stdout.write(JSON.stringify({ outcome: { status: 'completed' }, final_text: 'Migrated.\\nDONE', usage: withCost({ input_tokens: 10, output_tokens: 5 }) }));
}
`;
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  return { bin, callsFile, pidFile, heartbeatFile, sabotageCallsFile, tasksFile, fixTasksFile, savingsCallsFile };
}
