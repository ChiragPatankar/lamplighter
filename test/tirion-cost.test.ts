import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { factsText, gatherFacts } from '../src/briefing.ts';
import type { CommandResult, Exec, ExecOptions } from '../src/exec.ts';
import { parseTirionRun, tirionRunCost } from '../src/lamplighter.ts';
import { EVENTS_FILE } from '../src/log.ts';
import { askTirionCostReport, costReportEnv, TIRION_COST_REPORT_TIMEOUT_MS } from '../src/morning.ts';
import { morningComment, tallyLine } from '../src/morning-post.ts';
import {
  buildReport,
  type NightEvent,
  type ReportModel,
  sumHourlyCost,
  TIRION_COST_REPORT_ARGS,
  type TirionCost,
  tirionCost,
  tirionCostTally,
} from '../src/report.ts';
import { receiptLines, renderGazette } from '../src/render-gazette.ts';
import { renderMarkdown } from '../src/render-md.ts';
import { memoryLog, tempDir } from './helpers.ts';
import { at, SAMPLE_EVENTS, sampleInputs } from './report-fixtures.ts';

const report = (usage: Record<string, unknown>) => JSON.stringify({ outcome: { status: 'completed' }, final_text: 'DONE', usage });

test('a run’s cost is read from usage.turn, else usage.session; a result without one has no cost', () => {
  const turn = { input_tokens: 10, output_tokens: 5, turn: { estimated_usd_micros: 1_250_000, subscription_covered_usd_micros: 1_250_000, usd_origin: 'local_estimate' } };
  assert.deepEqual(parseTirionRun({ exitCode: 0, stdout: report(turn), stderr: '' }, 1), {
    outcome: 'done',
    tokens: 15,
    costUsdMicros: 1_250_000,
    coveredUsdMicros: 1_250_000,
    durationMs: 1,
  });

  assert.deepEqual(parseTirionRun({ exitCode: 0, stdout: report({ input_tokens: 10, output_tokens: 5 }), stderr: '' }, 1), {
    outcome: 'done',
    tokens: 15,
    durationMs: 1,
  });

  // Only the session has the cost (and no coverage): the session's estimate, without a covered part.
  const session = { session: { input_tokens: 100, output_tokens: 20, estimated_usd_micros: 900_000 }, turn: { input_tokens: 1, output_tokens: 1 } };
  assert.deepEqual(parseTirionRun({ exitCode: 0, stdout: report(session), stderr: '' }, 1), {
    outcome: 'done',
    tokens: 120,
    costUsdMicros: 900_000,
    durationMs: 1,
  });

  // A cost that is not a number, no JSON at all, or a provider that reports nothing: no cost.
  assert.deepEqual(tirionRunCost({ stdout: report({ turn: { estimated_usd_micros: 'lots' } }) }), {});
  assert.deepEqual(tirionRunCost({ stdout: 'panic' }), {});
  assert.deepEqual(tirionRunCost({ stdout: report(turn) }), { costUsdMicros: 1_250_000, coveredUsdMicros: 1_250_000 });
});

/** Columns in another order than Tirion's, to prove they are found by name; CRLF line ends. */
const HOURLY_CSV = [
  'event_count,estimated_usd_micros,saved_bytes,bucket_start_at',
  '97,7000000,1,2026-12-18T22:00:00Z',
  '10,2000000,1,2026-12-19T00:00:00Z',
  '12,3000000,1,2026-12-19T01:00:00Z',
  '3,-,1,2026-12-19T02:00:00Z',
  '40,5000000,1,2026-12-19T03:00:00Z',
].join('\r\n');

test('the hourly cost report is summed by header name over the run’s hours, its partial first hour included', () => {
  const start = Date.parse(at('00:20:00'));
  const end = Date.parse(at('02:30:00'));
  // 00:00 (the hour the run started in) + 01:00 + 02:00 (unpriced); not the day before, not 03:00.
  assert.equal(sumHourlyCost(HOURLY_CSV, start, end), 5_000_000);
  assert.equal(sumHourlyCost(`${HOURLY_CSV}\n`, Date.parse(at('01:00:00')), Date.parse(at('01:59:59'))), 3_000_000);

  assert.equal(sumHourlyCost(HOURLY_CSV, Date.parse(at('05:00:00')), Date.parse(at('06:00:00'))), undefined, 'no bucket in the run');
  assert.equal(sumHourlyCost('bucket_start_at,event_count\n2026-12-19T00:00:00Z,3', start, end), undefined, 'no cost column');
  assert.equal(sumHourlyCost('bucket_start_at,estimated_usd_micros\n2026-12-19T00:00:00Z,lots', start, end), undefined, 'unreadable cost');
  assert.equal(sumHourlyCost('bucket_start_at,estimated_usd_micros\nyesterday,5', start, end), undefined, 'unreadable hour');
  assert.equal(sumHourlyCost('', start, end), undefined);
});

const SPAN = { start: Date.parse(at('00:20:00')), end: Date.parse(at('02:30:00')) };

function costed(event: string, costUsdMicros: number, coveredUsdMicros?: number, extra: Record<string, unknown> = {}): NightEvent {
  return { at: at('01:00:00'), agent: 'lamplighter', event, ...extra, costUsdMicros, ...(coveredUsdMicros === undefined ? {} : { coveredUsdMicros }) };
}

test('the night’s cost comes from the runs when all recorded one, else Tirion’s hourly report, else it is unknown', () => {
  const tirion = { at: at('00:00:00'), agent: 'lamplighter', event: 'tirion', model: 'claude-opus-5-5' };
  const runs = [
    tirion,
    costed('lamplight', 300_000_000, 300_000_000),
    costed('fix_attempt', 50_000_000, 50_000_000),
    costed('sabotage', 5_700_000, 5_700_000, { verdict: 'survived' }),
    // A skipped attack ran no Tirion: it needs no cost.
    { at: at('01:30:00'), agent: 'saboteur', event: 'sabotage', verdict: 'skipped' },
  ];
  assert.deepEqual(tirionCost(runs, HOURLY_CSV, SPAN), {
    source: 'runs',
    usdMicros: 355_700_000,
    coveredUsdMicros: 355_700_000,
    approximate: false,
    plan: 'Claude plan',
  });

  const uncovered = [costed('lamplight', 12_000_000), costed('fix_attempt', 400_000)];
  assert.deepEqual(tirionCost(uncovered, undefined, SPAN), { source: 'runs', usdMicros: 12_400_000, approximate: false });

  // One fix attempt without a cost (recorded before Tirion's costs were): the hourly report stands in.
  const mixed = [...runs, { at: at('02:00:00'), agent: 'sonar', event: 'fix_attempt', outcome: 'done' }];
  assert.deepEqual(tirionCost(mixed, HOURLY_CSV, SPAN), { source: 'tirion-hourly', usdMicros: 5_000_000, approximate: true });

  for (const csv of [undefined, '', 'not,a,report', HOURLY_CSV.replace('estimated_usd_micros', 'usd')]) {
    assert.deepEqual(tirionCost(mixed, csv, SPAN), { source: 'unknown', approximate: false });
  }
  // No Tirion run in the events at all: no claim of $0 either.
  assert.deepEqual(tirionCost([], undefined, SPAN), { source: 'unknown', approximate: false });
});

test('the report model carries the cost: the sample night recorded none, so Tirion’s hourly report is used', () => {
  const csv = 'bucket_start_at,estimated_usd_micros\n2026-12-18T23:00:00Z,9000000\n2026-12-19T00:00:00Z,355698745\n';
  assert.deepEqual(buildReport(sampleInputs({ tirionCostCsv: csv })).tirionCost, { source: 'tirion-hourly', usdMicros: 355_698_745, approximate: true });
  assert.deepEqual(buildReport(sampleInputs()).tirionCost, { source: 'unknown', approximate: false });
});

function withCost(cost: TirionCost, events: readonly NightEvent[] = SAMPLE_EVENTS): ReportModel {
  return { ...buildReport(sampleInputs({ events: [...events] })), tirionCost: cost };
}

const COVERED: TirionCost = { source: 'runs', usdMicros: 355_698_745, coveredUsdMicros: 355_698_745, approximate: false, plan: 'Claude plan' };
const APPROXIMATE: TirionCost = { source: 'tirion-hourly', usdMicros: 355_698_745, approximate: true };
const UNCOVERED: TirionCost = { source: 'runs', usdMicros: 12_400_000, approximate: false };
const UNKNOWN: TirionCost = { source: 'unknown', approximate: false };

function costLines(model: ReportModel): Array<[string, string]> {
  return receiptLines(model).filter(([label]) => label.startsWith('Tirion (') || label === 'Tirion' || label.startsWith('Night Clerk'));
}

test('the receipt shows Tirion’s own estimate next to the Night Clerk’s local model, and a line under it says whose figure it is', () => {
  const ollama = [...SAMPLE_EVENTS, { at: at('00:00:01'), agent: 'nightclerk', event: 'clerk', model: 'ollama:qwen3:8b' }];

  const covered = withCost(COVERED, ollama);
  assert.deepEqual(costLines(covered), [
    ['Tirion (Claude plan)', '$356'],
    ['Night Clerk (local)', '$0.00'],
  ]);
  assert.ok(renderGazette(covered).includes('<p class="r-note">Tirion&#39;s own estimate at API list prices; the Claude plan covered it.</p>'));

  const approximate = withCost(APPROXIMATE, ollama);
  assert.deepEqual(costLines(approximate), [
    ['Tirion', '~$356'],
    ['Night Clerk (local)', '$0.00'],
  ]);
  assert.ok(renderGazette(approximate).includes('Tirion&#39;s own estimate at API list prices, from its hourly cost report for the night’s hours.</p>'));

  const uncovered = withCost(UNCOVERED);
  assert.deepEqual(costLines(uncovered), [['Tirion', '$12']]);
  assert.ok(renderGazette(uncovered).includes('<p class="r-note">Tirion&#39;s own estimate at API list prices.</p>'));

  const unknown = withCost(UNKNOWN);
  assert.deepEqual(costLines(unknown), [['Tirion', 'not recorded']]);
  assert.ok(renderGazette(unknown).includes('<p class="r-note">Tirion did not record its cost for this run.</p>'));

  // A plan that covered part of it says how much; a cost under a dollar is not rounded to $0.
  const part = withCost({ source: 'runs', usdMicros: 100_000_000, coveredUsdMicros: 40_000_000, approximate: false, plan: 'Claude plan' });
  assert.ok(renderGazette(part).includes('the Claude plan covered $40 of it.</p>'));
  assert.deepEqual(costLines(withCost({ source: 'runs', usdMicros: 300_000, approximate: false })), [['Tirion', 'under $1']]);
});

test('the Markdown tally table and the pull request’s tally line carry the same figure', () => {
  const covered = withCost(COVERED);
  const markdown = renderMarkdown(covered);
  assert.ok(markdown.includes('| Tirion runs | Tirion cost | SonarQube clean |'));
  assert.ok(markdown.includes('| **3** | **$356** | **–** |'));
  assert.ok(markdown.includes("| Tirion's estimate at API list prices · covered by the Claude plan |"));
  assert.ok(renderMarkdown(withCost(APPROXIMATE)).includes("| **~$356** |"));
  assert.ok(renderMarkdown(withCost(APPROXIMATE)).includes("Tirion's estimate at API list prices · from its hourly cost report |"));

  assert.equal(tirionCostTally(COVERED), 'Tirion cost: $356 at API list prices, covered by the Claude plan');
  assert.equal(tirionCostTally({ ...COVERED, approximate: true }), 'Tirion cost: ~$356 at API list prices, covered by the Claude plan');
  assert.equal(tirionCostTally(APPROXIMATE), 'Tirion cost: ~$356 at API list prices');
  assert.equal(tirionCostTally(UNKNOWN), 'Tirion cost: not recorded');
  assert.ok(tallyLine(covered).endsWith(' · 3 Tirion runs · Tirion cost: $356 at API list prices, covered by the Claude plan'));
  assert.ok(morningComment(covered, { utcOffsetMinutes: 0, shift: 1 }).includes('Tirion cost: $356 at API list prices, covered by the Claude plan'));
});

test('the dawn briefing’s facts hold the cost, so the numbers check lets a note mention it', () => {
  const facts = gatherFacts(withCost(COVERED));
  assert.deepEqual(facts.tirionCost, { dollars: 356, approximate: false, coveredBy: 'Claude plan' });
  assert.ok(factsText(facts).includes("Tirion's cost: $356 at API list prices (Tirion's own estimate), covered by the Claude plan."));
  assert.ok(factsText(gatherFacts(withCost(APPROXIMATE))).includes("Tirion's cost: about $356 at API list prices (Tirion's own estimate)."));
  const unknown = gatherFacts(withCost(UNKNOWN));
  assert.equal(unknown.tirionCost, undefined);
  assert.ok(factsText(unknown).includes("Tirion's cost: not recorded for this run."));
});

/** A fake exec answering `tirion savings` with `answer`, and the calls it was given. */
function savingsExec(answer: CommandResult | Error): { exec: Exec; calls: Array<{ file: string; args: readonly string[]; cwd: string; options?: ExecOptions }> } {
  const calls: Array<{ file: string; args: readonly string[]; cwd: string; options?: ExecOptions }> = [];
  const exec: Exec = async (file, args, cwd, options) => {
    calls.push({ file, args, cwd, options });
    if (answer instanceof Error) {
      throw answer;
    }
    return answer;
  };
  return { exec, calls };
}

function runsDirWith(events: readonly NightEvent[]): string {
  const runsDir = join(tempDir('cost'), 'runs');
  mkdirSync(runsDir, { recursive: true });
  writeFileSync(join(runsDir, EVENTS_FILE), events.map((event) => JSON.stringify(event)).join('\n'));
  return runsDir;
}

test('Tirion’s cost report is asked for in the target repo, with a time limit and no keys, only when a run lacks a cost', async () => {
  const runsDir = runsDirWith(SAMPLE_EVENTS);
  const { exec, calls } = savingsExec({ exitCode: 0, stdout: HOURLY_CSV, stderr: '' });
  const csv = await askTirionCostReport({ exec, tirionBin: '/opt/tirion', repo: '../ramda', runsDir });
  assert.equal(csv, HOURLY_CSV);
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.deepEqual([call.file, call.args, call.cwd], ['/opt/tirion', TIRION_COST_REPORT_ARGS, '../ramda']);
  assert.deepEqual(TIRION_COST_REPORT_ARGS, ['savings', '--scope', 'workspace', '--by', 'time', '--time-bucket', 'hourly', '--format', 'csv']);
  assert.equal(call.options?.timeoutMs, TIRION_COST_REPORT_TIMEOUT_MS);
  assert.equal(TIRION_COST_REPORT_TIMEOUT_MS, 60_000);
  assert.ok(call.options?.env);

  const env = costReportEnv({ USER: 'night', HOME: '/home/night', PATH: '/usr/bin', FI_API_KEY: 'k', FI_SECRET_KEY: 's', ANTHROPIC_API_KEY: 'a' });
  assert.deepEqual(env, { USER: 'night', HOME: '/home/night', PATH: '/usr/bin' });

  // Every run recorded its cost: nothing to ask.
  const recorded = savingsExec({ exitCode: 0, stdout: HOURLY_CSV, stderr: '' });
  const allCosted = runsDirWith([costed('lamplight', 1_000_000, 1_000_000)]);
  assert.equal(await askTirionCostReport({ exec: recorded.exec, tirionBin: 'tirion', repo: '../ramda', runsDir: allCosted }), undefined);
  assert.equal(recorded.calls.length, 0);
});

test('a cost report Tirion cannot give is logged without its output, never thrown', async () => {
  const runsDir = runsDirWith(SAMPLE_EVENTS);
  const cases: Array<[CommandResult | Error, string]> = [
    [{ exitCode: 2, stdout: '', stderr: 'error at /Users/someone/secret/path' }, 'exit 2'],
    [{ exitCode: 137, stdout: '', stderr: '', timedOut: true }, 'it timed out'],
    [new Error('spawn tirion ENOENT'), 'it could not be run'],
  ];
  for (const [answer, why] of cases) {
    const log = memoryLog();
    const { exec } = savingsExec(answer);
    assert.equal(await askTirionCostReport({ exec, tirionBin: 'tirion', repo: '../ramda', runsDir, log }), undefined);
    assert.deepEqual(log.lines, [`[nightclerk] could not read Tirion's cost report (${why}); the report says the cost was not recorded`]);
  }
});
