import { spawn, spawnSync } from 'node:child_process';

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Runs a program without a shell; injectable so the agents can be tested with fake results. */
export type Exec = (file: string, args: readonly string[], cwd: string) => Promise<CommandResult>;

export const execCommand: Exec = (file, args, cwd) =>
  new Promise((resolve) => {
    const child = spawn(file, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => resolve({ exitCode: 127, stdout, stderr: `${stderr}${error.message}` }));
    child.on('close', (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));
  });

/**
 * Like execCommand, but blocks the event loop until the program exits. A signal handler uses it so the
 * shift cannot take another step (and touch the ledger) while it stops Tirion.
 */
export const execBlocking: Exec = (file, args, cwd) => {
  const result = spawnSync(file, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const stderr = `${result.stderr ?? ''}${result.error ? result.error.message : ''}`;
  return Promise.resolve({ exitCode: result.error ? 127 : (result.status ?? 1), stdout: result.stdout ?? '', stderr });
};

/** A sleep that blocks the event loop, for use with execBlocking. */
export function sleepBlocking(ms: number): Promise<void> {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  return Promise.resolve();
}

/** Runs a configured command line (from lamplighter.config.json) through /bin/sh. */
export function runShell(exec: Exec, command: string, cwd: string): Promise<CommandResult> {
  return exec('/bin/sh', ['-c', command], cwd);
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
