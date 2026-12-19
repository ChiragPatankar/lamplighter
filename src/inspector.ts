import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tool, type JsonObject, type ToolDefinition } from '@future-agi/omega-core';
import type { Crew, InspectionCheck, InspectionResult, LamplightResult } from './crew.ts';
import { combinedOutput, excerpt, runShell } from './exec.ts';
import { changedPaths, toTsPath } from './git.ts';

export const SUPPRESSIONS = ['@ts-ignore', '@ts-expect-error', '@ts-nocheck'] as const;

function failed(failedCheck: InspectionCheck, reason: string): InspectionResult {
  return { passed: false, failedCheck, reason };
}

/** Only the rename of `path` to its .ts file may differ from HEAD. */
export function checkChangedFiles(path: string, changed: readonly string[], repo: string): InspectionResult | undefined {
  const tsPath = toTsPath(path);
  const others = [...new Set(changed)].filter((candidate) => candidate !== path && candidate !== tsPath);
  if (others.length > 0) {
    return failed('files', `touched other files: ${others.join(', ')}`);
  }
  if (!existsSync(join(repo, tsPath))) {
    return failed('files', `${tsPath} was not created`);
  }
  if (existsSync(join(repo, path))) {
    return failed('files', `${path} still exists`);
  }
  return undefined;
}

export function checkSuppressions(source: string): InspectionResult | undefined {
  const found = SUPPRESSIONS.filter((comment) => source.includes(comment));
  return found.length > 0 ? failed('suppressions', `uses ${found.join(', ')}`) : undefined;
}

/** SonarQube's own suppression comment; a SonarQube fix must never use it. */
export const SONAR_SUPPRESSION = 'NOSONAR';

/** Only `tsPath` may differ from HEAD, and it must have changed. */
export function checkFixedFile(tsPath: string, changed: readonly string[], repo: string): InspectionResult | undefined {
  const others = [...new Set(changed)].filter((candidate) => candidate !== tsPath);
  if (others.length > 0) {
    return failed('files', `touched other files: ${others.join(', ')}`);
  }
  if (!existsSync(join(repo, tsPath))) {
    return failed('files', `${tsPath} was deleted`);
  }
  return changed.length === 0 ? failed('files', `${tsPath} was not changed`) : undefined;
}

export function checkFixSuppressions(source: string): InspectionResult | undefined {
  if (source.toUpperCase().includes(SONAR_SUPPRESSION)) {
    return failed('suppressions', `uses ${SONAR_SUPPRESSION}`);
  }
  return checkSuppressions(source);
}

async function checkCommand(crew: Crew, check: 'typecheck' | 'test'): Promise<InspectionResult | undefined> {
  const result = await runShell(crew.exec, crew.config[check], crew.config.repo);
  if (result.exitCode === 0) {
    return undefined;
  }
  return failed(check, excerpt(combinedOutput(result)) || `exit ${result.exitCode}`);
}

/**
 * Checks the Lamplighter's work without trusting its word, stopping at the first failure.
 * Read-only, so it is safe to run twice after a crash.
 */
export async function inspect(crew: Crew, path: string, lamplight: LamplightResult): Promise<InspectionResult> {
  if (lamplight.outcome !== 'done') {
    return failed('lamplight', lamplight.reason ?? lamplight.outcome);
  }
  const { repo } = crew.config;
  const fileProblem = checkChangedFiles(path, await changedPaths(crew.exec, repo), repo);
  if (fileProblem) {
    return fileProblem;
  }
  const suppressionProblem = checkSuppressions(readFileSync(join(repo, toTsPath(path)), 'utf8'));
  if (suppressionProblem) {
    return suppressionProblem;
  }
  return (await checkCommand(crew, 'typecheck')) ?? (await checkCommand(crew, 'test')) ?? { passed: true };
}

/**
 * Checks Tirion's fix of SonarQube findings in one migrated file: only that file changed, no suppression of any
 * kind (NOSONAR included), and the typecheck and tests still pass. Stops at the first failure.
 */
export async function inspectFix(crew: Crew, tsPath: string, lamplight: LamplightResult): Promise<InspectionResult> {
  if (lamplight.outcome !== 'done') {
    return failed('lamplight', lamplight.reason ?? lamplight.outcome);
  }
  const { repo } = crew.config;
  const problem =
    checkFixedFile(tsPath, await changedPaths(crew.exec, repo), repo) ?? checkFixSuppressions(readFileSync(join(repo, tsPath), 'utf8'));
  if (problem) {
    return problem;
  }
  return (await checkCommand(crew, 'typecheck')) ?? (await checkCommand(crew, 'test')) ?? { passed: true };
}

async function inspectAndLog(crew: Crew, path: string, lamplight: LamplightResult): Promise<InspectionResult> {
  let result: InspectionResult;
  try {
    result = await inspect(crew, path, lamplight);
  } catch (error) {
    result = failed('files', error instanceof Error ? error.message : String(error));
  }
  if (result.passed) {
    crew.log.line('inspector', `${path}: passed`);
  } else if (result.failedCheck !== 'lamplight') {
    crew.log.line('inspector', `${path}: failed ${result.failedCheck}: ${result.reason?.split('\n')[0]}`);
  }
  crew.log.event('inspector', 'inspect', { path, ...result });
  return result;
}

export function createInspectTool(crew: Crew): ToolDefinition {
  return tool({
    name: 'inspect',
    description: "Independently checks a migrated file: changed files, suppressions, typecheck and tests.",
    inputSchema: { path: 'string', lamplight: { type: 'object' } },
    execute: async ({ path, lamplight }: { path: string; lamplight: JsonObject }) =>
      inspectAndLog(crew, path, lamplight as unknown as LamplightResult),
  }) as ToolDefinition;
}
