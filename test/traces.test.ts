import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { agentBriefingWriter, loadBriefing } from '../src/briefing.ts';
import { identityEnv } from '../src/lamplighter.ts';
import { LEDGER_HTML, LEDGER_MD } from '../src/morning.ts';
import { runNight } from '../src/night.ts';
import { countTraceEvents, defaultTraceFile, futureAgiTracing, TRACE_FILE, traceFile } from '../src/traces.ts';
import { fakeTirion, gitRepo, memoryLog, tempDir, testConfig } from './helpers.ts';

interface TraceEvent {
  kind: string;
  data?: Record<string, unknown>;
}

test('the night defaults OMEGA_TRACE_FILE to the state dir, and keeps one that is set', () => {
  const stateDir = join(tempDir('trace'), 'state');
  const unset: Record<string, string | undefined> = { OMEGA_TRACE_FILE: '  ' };
  assert.equal(defaultTraceFile(stateDir, unset), join(stateDir, TRACE_FILE));
  assert.equal(unset.OMEGA_TRACE_FILE, join(stateDir, TRACE_FILE));
  const chosen = { OMEGA_TRACE_FILE: '/elsewhere/trace.json' };
  assert.equal(defaultTraceFile(stateDir, chosen), '/elsewhere/trace.json');
  assert.equal(traceFile(stateDir, chosen), '/elsewhere/trace.json');
});

test('Future AGI tracing is on only with both keys, and Tirion never gets them', () => {
  const keys = { FI_API_KEY: 'fi-key', FI_SECRET_KEY: 'fi-secret' };
  assert.equal(futureAgiTracing(keys), true);
  assert.equal(futureAgiTracing({ ...keys, FI_SECRET_KEY: '' }), false);
  assert.equal(futureAgiTracing({}), false);
  assert.deepEqual(identityEnv({ ...keys, USER: 'night', OMEGA_TRACE_FILE: '/t.json' }), { USER: 'night' });
});

test('trace events are counted in a whole file and in one cut short mid-write', () => {
  const events = [{ kind: 'workflow.started' }, { kind: 'workflow.checkpointed' }, { kind: 'workflow.checkpointed' }];
  const text = `[\n${events.map((event) => JSON.stringify(event)).join(',\n')}\n]\n`;
  assert.deepEqual(countTraceEvents(text), { events: 3, checkpoints: 2 });
  assert.deepEqual(countTraceEvents(text.slice(0, text.lastIndexOf('{') + 5)), { events: 2, checkpoints: 1 });
  assert.deepEqual(countTraceEvents(''), { events: 0, checkpoints: 0 });
});

test("a real night's workflow and the Night Clerk's agent write their trace events to the state dir's file", async () => {
  delete process.env.OMEGA_TRACE_FILE;
  delete process.env.FI_API_KEY;
  delete process.env.FI_SECRET_KEY;
  const work = tempDir('trace-night');
  const stateDir = join(work, 'state');
  const runsDir = join(work, 'runs');
  // As the night command does, before any Omega runtime is created.
  const file = defaultTraceFile(stateDir);
  const tirion = fakeTirion(work);
  const log = memoryLog();

  // Omega's offline `echo` model stands in for the Night Clerk's model.
  await runNight({ config: testConfig(gitRepo(), { tirionBin: tirion.bin }), stateDir, runsDir, log, briefing: { writer: agentBriefingWriter('echo') } });

  assert.equal(file, join(stateDir, TRACE_FILE));
  const events = JSON.parse(readFileSync(file, 'utf8')) as TraceEvent[];
  const kinds = events.map((event) => event.kind);
  assert.equal(kinds.filter((kind) => kind === 'workflow.started').length, 3);
  assert.ok(kinds.filter((kind) => kind === 'workflow.checkpointed').length >= 12);
  assert.ok(kinds.includes('tool.finished'));
  const clerk = events.filter((event) => event.kind === 'run.started' && event.data?.agentName === 'Night Clerk');
  assert.equal(clerk.length, 1);
  assert.ok(kinds.includes('model.responded'));
  assert.ok(loadBriefing(stateDir, JSON.parse(readFileSync(join(stateDir, 'ledger.json'), 'utf8')).run.id));
  assert.ok(log.lines.includes('[crew] Omega traces written to omega-trace.json; Future AGI tracing off'));

  const { events: count, checkpoints } = countTraceEvents(readFileSync(file, 'utf8'));
  const markdown = readFileSync(join(runsDir, LEDGER_MD), 'utf8');
  assert.ok(markdown.includes(`Omega recorded ${count} trace events, ${checkpoints} of them workflow checkpoints. Future AGI tracing: off (no keys).`));
  assert.ok(readFileSync(join(runsDir, LEDGER_HTML), 'utf8').includes('<h2>Omega under the hood</h2>'));
});
