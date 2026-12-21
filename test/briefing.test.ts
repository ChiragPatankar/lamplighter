import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  BRIEFING_FILE,
  briefingProblem,
  composeBriefing,
  factsText,
  gatherFacts,
  loadBriefing,
  numbersIn,
  saveBriefing,
  templateBriefing,
} from '../src/briefing.ts';
import { LEDGER_HTML, LEDGER_MD, writeMorningLedger } from '../src/morning.ts';
import { buildReport } from '../src/report.ts';
import { renderHtml } from '../src/render-html.ts';
import { renderMarkdown } from '../src/render-md.ts';
import { saveLedger } from '../src/state.ts';
import { at, PROMOTION_FINDING, promotionLedger, sampleInputs, sampleLedger } from './report-fixtures.ts';
import { tempDir } from './helpers.ts';

const NOW = new Date(at('02:30:00'));

function sampleModel() {
  return buildReport(sampleInputs());
}

/** A reply that keeps to the sample night's facts, wrapped as a local model writes it. */
const GOOD_REPLY =
  '<think>The facts say 2 lit, maybe mention 99 percent?</think>\nThe crew lit 2 of 6 files overnight.\n' +
  '2 files need you: 1 was stopped by the Saboteur and 1 by a test. The crew learned 2 lessons.';

test('the facts are gathered from the report model alone, the same every time', () => {
  const facts = gatherFacts(sampleModel());

  assert.deepEqual(facts, {
    total: 6,
    lit: 2,
    held: 2,
    deferred: 0,
    waiting: 2,
    hours: 2.3,
    restarts: 1,
    saboteur: { survived: 1, broke: 1, unchallenged: 1 },
    sonar: { watched: false, found: 0, fixed: 0 },
    lessons: 2,
    heldBy: [
      { check: 'saboteur', count: 1, paths: ['source/add.js'] },
      { check: 'test', count: 1, paths: ['source/adjust.js'] },
    ],
    curve: {
      first: { hour: 1, percent: 100, files: 1, firstAttemptLit: 1 },
      last: { hour: 2, percent: 0, files: 3, firstAttemptLit: 0 },
    },
  });
  assert.deepEqual(gatherFacts(sampleModel()), facts);
  const text = factsText(facts);
  assert.ok(text.includes('Files: 2 lit, 2 held for a human, 0 deferred, 2 not reached yet, of 6 planned.'));
  assert.ok(text.includes('- saboteur: 1 (e.g. source/add.js)'));
  assert.ok(text.includes('first-attempt success was 100% in hour 1 (1 of 1 files) and 0% in hour 2 (0 of 3 files)'));
});

test('the facts, their numbers check and the template tell what reached the main branch and what waits, and why', () => {
  const model = buildReport(sampleInputs({ ledger: promotionLedger() }));
  const reason = 'source/internal/_isArray.ts has 1 SonarQube finding (left for a human)';
  assert.deepEqual(model.sonar.promotion, {
    branch: 'master',
    workBranch: 'night-shift',
    merged: 1,
    waiting: 1,
    blockers: [{ reason, path: 'source/internal/_isArray.ts', findings: [PROMOTION_FINDING] }],
    pullRequest: { number: 7, url: 'https://github.com/ramda/ramda/pull/7' },
    reviewCommand: 'git log origin/master..origin/night-shift',
  });

  const facts = gatherFacts(model);
  assert.deepEqual(facts.sonar, { watched: true, found: 1, fixed: 0, qualityGate: 'OK', merge: { branch: 'master', merged: 1, waiting: 1, reason } });
  assert.ok(factsText(facts).includes(`Files merged into master after SonarQube passed them: 1. Files waiting in the pull request: 1, because ${reason}.`));
  const template = templateBriefing(facts);
  assert.ok(template.includes(`1 file reached master; 1 file waits in the pull request, because ${reason}.`), template);
  assert.equal(briefingProblem(template, facts), undefined);
  assert.equal(briefingProblem('The crew merged 7 files into master.', facts), 'numbers not in the facts: 7');

  // Everything merged: nothing waits, so no reason is given.
  const ledger = promotionLedger();
  ledger.files[1].sonar = { status: 'clean', issues: [], checkedAt: at('01:30:00') };
  Object.assign(ledger.sonar?.batches[1] ?? {}, { status: 'merged', mergedAt: at('01:31:00'), mergedSha: 'bcd2345efa' });
  const done = gatherFacts(buildReport(sampleInputs({ ledger })));
  assert.deepEqual(done.sonar.merge, { branch: 'master', merged: 2, waiting: 0 });
  assert.ok(templateBriefing(done).includes('2 files reached master once SonarQube passed them.'));
});

test('the numbers check accepts the facts and rejects any number the facts do not hold', () => {
  const facts = gatherFacts(sampleModel());

  assert.deepEqual(numbersIn('1,234 files in 2.50 hours, 3%'), ['1234', '2.5', '3']);
  assert.equal(briefingProblem('The crew lit 2 of 6 files in 2.3 hours; 100% first try in hour 1.', facts), undefined);
  assert.equal(briefingProblem('The crew lit 2 of 7 files.', facts), 'numbers not in the facts: 7');
  assert.equal(briefingProblem('Success rose to 85% by 04:30.', facts), 'numbers not in the facts: 85, 4, 30');
  assert.equal(briefingProblem('Great night 🎉', facts), 'the reply had emojis');
  assert.equal(briefingProblem('', facts), 'the reply was empty');
  // The template itself only says what the facts say.
  assert.equal(briefingProblem(templateBriefing(facts), facts), undefined);
});

test("the agent's briefing is used when its numbers check out, without its <think> block", async () => {
  const inputs: string[] = [];
  const briefing = await composeBriefing(sampleModel(), {
    now: NOW,
    writer: async (input) => {
      inputs.push(input);
      return GOOD_REPLY;
    },
  });

  assert.deepEqual(briefing, {
    runId: 'night-1',
    writtenAt: NOW.toISOString(),
    source: 'agent',
    text: 'The crew lit 2 of 6 files overnight. 2 files need you: 1 was stopped by the Saboteur and 1 by a test. The crew learned 2 lessons.',
  });
  assert.deepEqual(inputs, [factsText(gatherFacts(sampleModel()))]);
});

test('an invented number, a failing agent or a slow one falls back to the template', async () => {
  const model = sampleModel();
  const template = templateBriefing(gatherFacts(model));
  const cases: [Parameters<typeof composeBriefing>[1]['writer'], string][] = [
    [async () => 'The crew lit 2 of 6 files and saved you 40 hours.', 'numbers not in the facts: 40'],
    [async () => Promise.reject(new Error('ollama is not running')), 'ollama is not running'],
    [(_input, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))), 'timed out after 0s'],
    [undefined, 'no briefing writer'],
  ];
  for (const [writer, rejected] of cases) {
    const briefing = await composeBriefing(model, { writer, timeoutMs: 20, now: NOW });
    assert.deepEqual([briefing.source, briefing.text, briefing.rejected], ['template', template, rejected]);
  }
  assert.equal(
    template,
    'The crew lit 2 of 6 files in 2.3 hours, coming back from 1 restart. 2 files need you: 1 stopped by saboteur, 1 by test. ' +
      '2 files wait for the next night. 1 lit file survived the Saboteur; the SonarQube Watch was off. ' +
      'The crew learned 2 lessons, and first-attempt success went from 100% in hour 1 to 0% in hour 2.',
  );
});

test('the briefing is shown at the top of the dashboard, in the city overlay and atop the Markdown ledger', () => {
  const text = 'The crew lit 2 of 6 files. <script>alert(1)</script> needs you & more.';
  const model = buildReport(sampleInputs({ briefing: { runId: 'night-1', text, source: 'agent', writtenAt: NOW.toISOString() } }));
  const html = renderHtml(model);

  const block = html.indexOf('<section class="briefing" aria-label="Dawn briefing">');
  assert.ok(block > html.indexOf('<h1>') && block < html.indexOf('<section class="tiles"'));
  assert.ok(html.includes('<p class="briefing-text">The crew lit 2 of 6 files. &lt;script&gt;alert(1)&lt;/script&gt; needs you &amp; more.</p>'));
  assert.ok(html.includes('<p class="stage-briefing">The crew lit 2 of 6 files.</p>'));
  assert.ok(html.includes('Written by the Night Clerk, an Omega agent'));
  assert.equal(html.includes('<script>alert(1)'), false);

  const markdown = renderMarkdown(model);
  const quote = '> The crew lit 2 of 6 files. \\<script\\>alert(1)\\</script\\> needs you &amp; more.';
  assert.ok(markdown.indexOf(quote) > 0 && markdown.indexOf(quote) < markdown.indexOf('```text'));
  assert.ok(markdown.includes('> **Dawn briefing** · Written by the Night Clerk'));

  // A briefing of another run is never shown, and no briefing means no section.
  const stale = buildReport(sampleInputs({ briefing: { runId: 'night-0', text, source: 'template', writtenAt: NOW.toISOString() } }));
  for (const output of [renderHtml(stale), renderMarkdown(stale), renderHtml(sampleModel())]) {
    assert.equal(output.includes('Dawn briefing'), false);
  }
});

test('`ledger` shows the stored briefing without asking the agent again, and none when there is none', async () => {
  const work = tempDir('briefing');
  const stateDir = join(work, 'state');
  const runsDir = join(work, 'runs');
  saveLedger(stateDir, sampleLedger());

  await writeMorningLedger({ stateDir, runsDir, now: NOW });
  assert.equal(readFileSync(join(runsDir, LEDGER_MD), 'utf8').includes('Dawn briefing'), false);

  const briefing = await composeBriefing(sampleModel(), { now: NOW });
  saveBriefing(stateDir, briefing);
  assert.ok(existsSync(join(stateDir, BRIEFING_FILE)));
  assert.deepEqual(loadBriefing(stateDir, 'night-1'), briefing);
  assert.equal(loadBriefing(stateDir, 'night-2'), undefined);

  const written = await writeMorningLedger({ stateDir, runsDir, now: NOW });
  assert.deepEqual(written?.model.briefing, { text: briefing.text, source: 'template' });
  assert.ok(readFileSync(join(runsDir, LEDGER_MD), 'utf8').includes(`> ${briefing.text.slice(0, 30)}`));
  assert.ok(readFileSync(join(runsDir, LEDGER_HTML), 'utf8').includes('<p class="eyebrow">Dawn briefing</p>'));
});
