import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type { LamplighterConfig } from '../src/config.ts';
import type { Crew } from '../src/crew.ts';
import { execCommand, type Exec } from '../src/exec.ts';
import { type CrewLessons, LessonBook, type LessonRequest, type LessonWriter } from '../src/lessons.ts';
import type { AgentName, NightLog } from '../src/log.ts';
import { createLedger, type Ledger } from '../src/state.ts';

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

/** The PATH the helpers run programs with: fixed system directories, then the directory of the Node running the tests. */
export const FIXED_PATH = ['/usr/bin', '/bin', '/usr/sbin', '/sbin', dirname(process.execPath)].join(delimiter);

export function git(repo: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, PATH: FIXED_PATH } }).trim();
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
    maxAttempts: 2,
    timeoutSeconds: 60,
    // Off unless a test turns it on; a fake Saboteur's tests are plain Node scripts.
    saboteur: { enabled: false, command: 'node', timeoutSeconds: 30 },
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
}

export function memoryLog(): MemoryLog {
  const lines: string[] = [];
  const events: { agent: AgentName; event: string }[] = [];
  return {
    lines,
    events,
    line: (agent, message) => lines.push(`[${agent}] ${message}`),
    event: (agent, event) => events.push({ agent, event }),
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
  /** One JSON line per migration call: the full task Tirion was given. */
  tasksFile: string;
}

export interface FakeTirionOptions {
  hangOn?: string;
  providerDownOnce?: boolean;
  /** Paths the fake Saboteur breaks: its test prints a counterexample and fails. Every other file survives. */
  breaks?: string[];
}

/**
 * A stand-in for Tirion: reads the task from stdin, records the path, does the `git mv`
 * and prints a result-json report. With `hangOn`, the first call for that path hangs, writing to
 * `heartbeatFile` like a Tirion still at work, and keeps going if its parent is killed; with
 * `providerDownOnce`, the first call exits 75 as if the provider were unreachable. A retry
 * (a task that names a previous failure) is recorded as `<path> retry`.
 * Given the Saboteur's task instead, it writes a test (a plain Node script) that passes when the old copy
 * is in place, or fails with a counterexample for a path in `breaks`.
 */
export function fakeTirion(dir: string, options: FakeTirionOptions = {}): FakeTirion {
  const bin = join(dir, 'fake-tirion.mjs');
  const callsFile = join(dir, 'tirion-calls.log');
  const sabotageCallsFile = join(dir, 'saboteur-calls.log');
  const pidFile = join(dir, 'tirion-hang.pid');
  const heartbeatFile = join(dir, 'tirion-heartbeat.log');
  const tasksFile = join(dir, 'tirion-tasks.jsonl');
  const marker = join(dir, 'tirion-hung');
  const script = `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname } from 'node:path';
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
  process.stdout.write(JSON.stringify({ outcome: { status: 'completed' }, final_text: broken ? 'BROKEN: [-1]' : 'SURVIVED' }));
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
  process.stdout.write(JSON.stringify({ outcome: { status: 'completed' }, final_text: 'Migrated.\\nDONE', usage: { input_tokens: 10, output_tokens: 5 } }));
}
`;
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  return { bin, callsFile, pidFile, heartbeatFile, sabotageCallsFile, tasksFile };
}
