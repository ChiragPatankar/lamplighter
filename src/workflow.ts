import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEvent,
  AgentWorkflowRunner,
  defineWorkflow,
  inputStep,
  OmegaRuntime,
  outputStep,
  ProviderRegistry,
  ToolRegistry,
  toolStep,
} from '@future-agi/omega-core';
import type { Crew, RecordResult } from './crew.ts';
import { createInspectTool } from './inspector.ts';
import { createLamplightTool } from './lamplighter.ts';
import { createRecordTool, record } from './nightclerk.ts';
import { createSabotageTool, discardSnapshot } from './saboteur.ts';
import { markFile, saveLedger } from './state.ts';

export const CHECKPOINT_FILE = 'checkpoint.json';

/** The checkpoint of the file in flight, as saved after every step. */
export interface SavedCheckpoint {
  path: string;
  checkpoint: AgentWorkflowCheckpoint;
}

function checkpointPath(stateDir: string): string {
  return join(stateDir, CHECKPOINT_FILE);
}

/** Atomic write, so a crash mid-write leaves the previous checkpoint intact. */
export function saveCheckpoint(stateDir: string, saved: SavedCheckpoint): void {
  mkdirSync(stateDir, { recursive: true });
  const path = checkpointPath(stateDir);
  writeFileSync(`${path}.tmp`, `${JSON.stringify(saved, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}

export function loadCheckpoint(stateDir: string): SavedCheckpoint | undefined {
  const path = checkpointPath(stateDir);
  if (!existsSync(path)) {
    return undefined;
  }
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as SavedCheckpoint;
  } catch {
    return undefined;
  }
}

export function deleteCheckpoint(stateDir: string): void {
  rmSync(checkpointPath(stateDir), { force: true });
}

/** The crew's steps for one file, in the order they run (one per superstep). */
export const CREW_STEPS = ['lamplight', 'inspect', 'sabotage', 'record'] as const;

export function buildFileWorkflow(): AgentWorkflow {
  return defineWorkflow({
    id: 'lamplighter-file',
    name: 'Light one file',
    steps: [
      inputStep(),
      toolStep('lamplight', 'lamplight', { arguments: { path: '{{input.path}}' } }),
      toolStep('inspect', 'inspect', { arguments: { path: '{{input.path}}', lamplight: '{{nodes.lamplight.content}}' } }),
      toolStep('sabotage', 'sabotage', { arguments: { path: '{{input.path}}', inspection: '{{nodes.inspect.content}}' } }),
      toolStep('record', 'record', {
        arguments: {
          path: '{{input.path}}',
          lamplight: '{{nodes.lamplight.content}}',
          inspection: '{{nodes.inspect.content}}',
          sabotage: '{{nodes.sabotage.content}}',
        },
      }),
      outputStep('final', { inputFrom: 'nodes.record.content' }),
    ],
  }).workflow;
}

function createRunner(crew: Crew, path: string): AgentWorkflowRunner {
  const tools = new ToolRegistry();
  tools.register(createLamplightTool(crew));
  tools.register(createInspectTool(crew));
  tools.register(createSabotageTool(crew));
  tools.register(createRecordTool(crew));
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry() });
  return new AgentWorkflowRunner({
    runtime,
    agents: [],
    // Every step is safe to run twice, so a resume simply re-runs the step that was in flight.
    journal: false,
    onEvent: (event: AgentWorkflowStreamEvent) => {
      if (event.kind === 'workflow.checkpointed' && event.checkpoint) {
        saveCheckpoint(crew.stateDir, { path, checkpoint: event.checkpoint });
      }
    },
  });
}

function isRecordResult(value: unknown): value is RecordResult {
  return typeof value === 'object' && value !== null && 'status' in value && 'path' in value;
}

/** The Night Clerk's result, or a recorded failure when the workflow itself did not finish. */
async function finish(crew: Crew, path: string, output: AgentWorkflowRunOutput): Promise<RecordResult> {
  deleteCheckpoint(crew.stateDir);
  if (output.status === 'succeeded' && isRecordResult(output.output)) {
    return output.output;
  }
  const reason = `workflow ${output.status}${output.statusReason ? `: ${output.statusReason}` : ''}`;
  crew.log.line('crew', `${path}: ${reason}`);
  return record(crew, path, { outcome: 'error', reason, durationMs: 0 }, { passed: false, failedCheck: 'lamplight', reason });
}

/** Runs the crew on one file from the start. A file already in progress (after a crash) keeps its attempt count. */
export async function runFile(crew: Crew, path: string): Promise<RecordResult> {
  const file = markFile(crew.ledger, path, {});
  if (file.status !== 'in_progress') {
    markFile(crew.ledger, path, {
      status: 'in_progress',
      attempts: file.attempts + 1,
      startedAt: crew.clock().toISOString(),
      finishedAt: undefined,
      durationMs: undefined,
    });
  }
  saveLedger(crew.stateDir, crew.ledger);
  // The file is migrated afresh, so an attack a crash cut short no longer applies.
  discardSnapshot(crew.stateDir);
  const output = await createRunner(crew, path).run(buildFileWorkflow(), { input: { path } });
  return finish(crew, path, output);
}

/** e.g. "at step inspect (skipping lamplight: already done)" */
export function describeResume(checkpoint: AgentWorkflowCheckpoint): string {
  const done = CREW_STEPS.filter((step) => checkpoint.completedNodeIds.includes(step));
  const next = checkpoint.nextNodeIds[0] ?? 'final';
  return done.length > 0 ? `at step ${next} (skipping ${done.join(', ')}: already done)` : `at step ${next}`;
}

/** Continues a file's workflow from its checkpoint: completed steps do not run again. */
export async function resumeFile(crew: Crew, saved: SavedCheckpoint): Promise<RecordResult> {
  const { path, checkpoint } = saved;
  crew.log.line('crew', `resumed ${path} ${describeResume(checkpoint)}`);
  crew.log.event('crew', 'resume_file', { path, completed: [...checkpoint.completedNodeIds], next: [...checkpoint.nextNodeIds] });
  const output = await createRunner(crew, path).resume(
    buildFileWorkflow(),
    { input: checkpoint.state.input ?? { path } },
    { checkpoint },
  );
  return finish(crew, path, output);
}
