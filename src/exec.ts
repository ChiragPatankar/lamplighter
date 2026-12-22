import { spawn, spawnSync } from 'node:child_process';

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Set when the program was killed for running past its time limit. */
  timedOut?: boolean;
}

export interface ExecOptions {
  /** Kill the program and everything it started after this long. */
  timeoutMs?: number;
  /** Written to the program's standard input, which is then closed; without it, standard input is empty. */
  input?: string;
  /** The program's whole environment; without it, the program inherits this process's. */
  env?: Readonly<Record<string, string>>;
}

/** Runs a program without a shell; injectable so the agents can be tested with fake results. */
export type Exec = (file: string, args: readonly string[], cwd: string, options?: ExecOptions) => Promise<CommandResult>;

/** How long a killed program's output pipes get to close before the result is given without them. */
const KILL_SETTLE_MS = 2_000;

function killGroup(pid: number | undefined): void {
  if (pid === undefined) {
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

export const execCommand: Exec = (file, args, cwd, options = {}) =>
  new Promise((resolve) => {
    const { timeoutMs, input, env } = options;
    // With a time limit the program leads its own process group, so the kill reaches its children too.
    const child = spawn(file, args, {
      cwd,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      detached: timeoutMs !== undefined,
      ...(env === undefined ? {} : { env }),
    });
    if (input !== undefined && child.stdin) {
      // A program that exits without reading all of it closes the pipe: that is its business, not an error here.
      child.stdin.on('error', () => undefined);
      child.stdin.end(input);
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (result: CommandResult) => {
      clearTimeout(timer);
      resolve(timedOut ? { ...result, timedOut } : result);
    };
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        killGroup(child.pid);
        timer = setTimeout(() => finish({ exitCode: 137, stdout, stderr }), KILL_SETTLE_MS);
      }, timeoutMs);
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => finish({ exitCode: 127, stdout, stderr: `${stderr}${error.message}` }));
    child.on('close', (code) => finish({ exitCode: code ?? 1, stdout, stderr }));
  });

/**
 * Like execCommand, but blocks the event loop until the program exits. A signal handler uses it so the
 * shift cannot take another step (and touch the ledger) while it stops Tirion.
 */
export const execBlocking: Exec = (file, args, cwd, options = {}) => {
  const { input } = options;
  const result = spawnSync(file, args, { cwd, encoding: 'utf8', input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
  const stderr = `${result.stderr ?? ''}${result.error ? result.error.message : ''}`;
  return Promise.resolve({ exitCode: result.error ? 127 : (result.status ?? 1), stdout: result.stdout ?? '', stderr });
};

/** A sleep that blocks the event loop, for use with execBlocking. */
export function sleepBlocking(ms: number): Promise<void> {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  return Promise.resolve();
}

/** Runs a configured command line (from lamplighter.config.json) through /bin/sh. */
export function runShell(exec: Exec, command: string, cwd: string, options?: ExecOptions): Promise<CommandResult> {
  return exec('/bin/sh', ['-c', command], cwd, options);
}

const NOISE_LINE = [
  /^> /, // npm's script echo
  /^[.․·\s]+$/, // dot reporter progress
  /^\d+ passing\b/,
  /^\d+ pending\b/,
];

/** The first useful lines of a command's output, at most `maxChars` long. */
export function excerpt(output: string, maxChars = 600): string {
  const useful = output
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== '' && !NOISE_LINE.some((pattern) => pattern.test(line.trim())))
    .join('\n');
  return useful.length > maxChars ? `${useful.slice(0, maxChars - 1)}…` : useful;
}

export function combinedOutput(result: CommandResult): string {
  return [result.stdout, result.stderr].filter((text) => text.trim() !== '').join('\n');
}
