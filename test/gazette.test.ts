import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LessonBook, LESSONS_FILE } from '../src/lessons.ts';
import { GAZETTE_HTML, LEDGER_MD, writeMorningLedger } from '../src/morning.ts';
import { buildReport, type ReportModel } from '../src/report.ts';
import { gazetteAngle, gazetteHeadline, receiptLines, renderGazette, streetName, weatherReport } from '../src/render-gazette.ts';
import { saveLedger } from '../src/state.ts';
import { NOTHING_WENT_WRONG, troubles } from '../src/went-wrong.ts';
import { tempDir } from './helpers.ts';
import { at, externalUrls, promotionLedger, SAMPLE_EVENTS, SAMPLE_LESSONS, sampleInputs, sampleLedger } from './report-fixtures.ts';

const FINDING = { rule: 'typescript:S1854', severity: 'MAJOR', line: 3, message: 'Remove this useless assignment.' };

function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/** The sample night with some numbers changed, to try each headline rule. */
function withNumbers(model: ReportModel, change: Partial<ReportModel>): ReportModel {
  return { ...model, ...change };
}

test('the headline is picked from the night’s numbers by fixed rules, so each night reads differently', () => {
  const model = buildReport(sampleInputs());
  assert.equal(streetName('ChiragPatankar/ramda'), 'RAMDA STREET');
  assert.equal(streetName('o/date-fns'), 'DATE FNS STREET');

  // 2 of 6 lit over 2 h 15 min with one power cut: a steady night.
  assert.equal(gazetteAngle(model), 'steady');
  assert.equal(gazetteHeadline(model), '2 OF 6 LAMPS LIT ON RAMDA STREET');

  const cut = model.powerCuts[0];
  const cuts = withNumbers(model, { powerCuts: [cut, { ...cut, at: at('01:10:00') }, { ...cut, at: at('01:20:00') }] });
  assert.equal(gazetteHeadline(cuts), '2 LAMPS LIT ON RAMDA STREET THROUGH 3 POWER CUTS');

  const files = model.files.map((file, index) =>
    index === 0 ? { ...file, sonar: { status: 'fixed' as const, issues: [], fixed: [FINDING, FINDING, FINDING, FINDING], fixAttempts: 1 } } : file,
  );
  files[1] = { ...files[1], sonar: { status: 'issues', issues: [FINDING], fixed: [], fixAttempts: 1 } };
  assert.equal(gazetteHeadline(withNumbers(model, { files })), 'SONARQUBE FINDS 5 FAULTS ON RAMDA STREET; TIRION MENDS 4');

  assert.equal(gazetteHeadline(withNumbers(model, { counts: { ...model.counts, lit: 0 } })), 'THE LAMPS STAYED DARK ON RAMDA STREET');
  assert.equal(gazetteHeadline(withNumbers(model, { counts: { ...model.counts, held: 3 } })), '3 LAMPS REFUSE TO LIGHT ON RAMDA STREET');
  assert.equal(gazetteHeadline(withNumbers(model, { night: { ...model.night, durationMs: 50 * 60_000 } })), '2 LAMPS LIT ON RAMDA STREET IN A SHORT NIGHT');
  assert.equal(gazetteHeadline(withNumbers(model, { counts: { ...model.counts, lit: 212 }, total: 369 })), '212 LAMPS LIT ON RAMDA STREET');
  // The rules come in order: power cuts beat a big night.
  assert.equal(gazetteAngle(withNumbers(cuts, { counts: { ...model.counts, lit: 212 } })), 'power_cuts');
});

test('"What went wrong" comes first, and leads with what keeps master waiting, then held files grouped by check, then restarts', () => {
  const ledger = promotionLedger();
  const model = buildReport(sampleInputs({ ledger }));
  const html = renderGazette(model, { utcOffsetMinutes: 60 });

  const wrong = html.slice(html.indexOf('<section class="col wrong"'), html.indexOf('<section class="col lead"'));
  assert.ok(html.indexOf('<h3 id="wrong">What went wrong</h3>') < html.indexOf('<h3 id="lead">The night in brief</h3>'));
  const headings = [...wrong.matchAll(/<h4>([^<]*)<\/h4>/g)].map((match) => match[1]);
  assert.deepEqual(headings, ['Keeping the main branch waiting', 'Held for a human', 'Power cuts and stops', 'Left for the next night']);
  assert.ok(
    wrong.includes(
      '<li>master waits on source/internal/_isArray.ts: typescript:S1854 at line 3: Remove this useless assignment. — 1 file waits behind it in pull request #7</li>',
    ),
  );
  // The blocking finding is not told twice under "SonarQube findings left for a human".
  assert.equal(count(wrong, 'Remove this useless assignment.'), 1);
  assert.ok(wrong.includes('<li><strong>1 held:</strong> the Saboteur found a difference (Counterexample: [NaN]): source/add.js</li>'));
  assert.ok(wrong.includes('<li><strong>1 held:</strong> test failed (expected 2): source/adjust.js</li>'));
  assert.ok(
    wrong.includes(
      '<li><strong>Power cut:</strong> 01:30 (SIGTERM, but the shutdown did not finish): the crew was back within 1 min, resuming source/internal/_isArray.js while the Inspector was checking it, after stopping a leftover Tirion</li>',
    ),
  );
  assert.ok(wrong.includes('2 files left for the next night (0 deferred, 2 not reached)'));
  assert.equal(wrong.includes(NOTHING_WENT_WRONG), false);
  assert.equal(wrong.includes('at step'), false);
  // The lead story is the template from the facts when there is no briefing.
  assert.ok(html.includes('<p class="dropcap">The crew lit 2 of 6 files in 2.3 hours'));
});

test('a held group names at most 3 files in the Gazette, then points to the Morning Ledger; findings not blocking master are listed', () => {
  const ledger = promotionLedger();
  for (let index = 0; index < 7; index += 1) {
    ledger.files.push({ path: `source/t${index}.js`, status: 'held', attempts: 2, reason: 'tests failed: 3 failing in test/invoker.js', finishedAt: at('02:00:00') });
  }
  ledger.files.push({
    path: 'source/other.js',
    status: 'lit',
    attempts: 1,
    sonar: { status: 'issues', issues: [{ ...FINDING, line: 9 }], fixAttempts: 1, checkedAt: at('01:30:00') },
  });
  const model = buildReport(sampleInputs({ ledger }));
  const html = renderGazette(model);
  const wrong = html.slice(html.indexOf('<section class="col wrong"'), html.indexOf('<section class="col lead"'));

  assert.ok(wrong.includes('<li><strong>7 held:</strong> tests failed (3 failing in test/invoker.js): source/t0.js, source/t1.js, source/t2.js and 4 more, in the Morning Ledger</li>'));
  assert.ok(wrong.indexOf('7 held') < wrong.indexOf('1 held'), 'the biggest group first');
  assert.ok(wrong.indexOf('Keeping the main branch waiting') < wrong.indexOf('SonarQube findings left for a human'));
  assert.ok(wrong.indexOf('SonarQube findings left for a human') < wrong.indexOf('Held for a human'));
  assert.ok(wrong.includes('source/other.ts: 1 finding left after 1 fix attempt: typescript:S1854 at line 9'));
  assert.equal(count(wrong, 'source/t'), 3);
});

test('a night where nothing went wrong says so plainly', () => {
  const ledger = sampleLedger();
  ledger.files = ledger.files.filter((file) => file.status === 'lit');
  const events = SAMPLE_EVENTS.filter((event) => !['interrupted', 'resume', 'resume_file', 'stale_tirion_stopped'].includes(event.event));
  const model = buildReport(sampleInputs({ ledger, events, briefing: { runId: 'night-1', text: 'All lit.', source: 'agent', writtenAt: at('03:00:00') } }));

  assert.deepEqual(troubles(model), []);
  const html = renderGazette(model);
  assert.ok(html.includes(`<p class="calm">${NOTHING_WENT_WRONG}</p>`));
  assert.ok(html.includes('<p class="dropcap">All lit.</p>'));
  assert.ok(html.includes('Classifieds') && html.includes('Wanted: nothing. No file needs a human this morning.'));
});

test('the weather report is the quality gates: clear skies for OK, a storm for ERROR, as the ledger has them', () => {
  const ledger = promotionLedger();
  if (ledger.sonar?.pullRequest) {
    ledger.sonar.pullRequest.qualityGate = { status: 'ERROR', revision: 'bcd2345efa', checkedAt: at('01:31:00') };
  }
  const model = buildReport(sampleInputs({ ledger }));

  assert.deepEqual(weatherReport(model), [
    { weather: 'clear', title: 'Clear skies over master', detail: 'Quality gate OK, read at 00:42' },
    { weather: 'storm', title: 'Storm over the pull request', detail: 'Quality gate ERROR, read at 01:31' },
  ]);
  const html = renderGazette(model);
  assert.ok(html.includes('<li class="w-storm"><strong>Storm over the pull request</strong><span>Quality gate ERROR, read at 01:31</span></li>'));
  assert.deepEqual(weatherReport(buildReport(sampleInputs())).map((report) => report.weather), ['closed']);
  delete ledger.sonar?.pullRequest?.qualityGate;
  assert.deepEqual(weatherReport(buildReport(sampleInputs({ ledger })))[1].title, 'Fog over the pull request');
});

test('the receipt adds up the night, with the Night Clerk at $0.00 only when it ran on a local Ollama model', () => {
  const clerk = (model: string) => ({ at: at('00:00:01'), agent: 'nightclerk', event: 'clerk', model });
  const local = buildReport(sampleInputs({ events: [...SAMPLE_EVENTS, clerk('ollama:qwen3:8b')] }));

  assert.deepEqual(receiptLines(local), [
    ['Files lit', '2'],
    ['Held', '2'],
    ['Tirion runs', '3'],
    ['SonarQube fixes', '0'],
    ['Hours worked', '2.3'],
    ['Restarts survived', '1'],
    ['Tirion', 'not recorded'],
    ['Night Clerk (local)', '$0.00'],
  ]);
  const html = renderGazette(local);
  assert.ok(html.includes('<dt>Night Clerk (local)</dt><dd>$0.00</dd>'));
  assert.ok(html.includes('</section><p class="r-note">Tirion did not record its cost for this run.</p>'));
  assert.equal(html.includes('Model cost'), false);
  // Labels take the room their text needs; the value column only what the values need, and the leader fills the gap.
  assert.ok(html.includes('.receipt dl{display:grid;grid-template-columns:minmax(max-content,1fr) auto;'));
  assert.ok(html.includes('.receipt dt::after{content:"";flex:1 1 auto;'));
  assert.equal(/\.receipt dt\{[^}]*overflow:hidden/.test(html), false);
  assert.ok(html.includes('<p class="r-total"><span>TOTAL LAMPS LIT</span><span>2</span></p>'));
  for (const model of [buildReport(sampleInputs({ events: [...SAMPLE_EVENTS, clerk('google:gemini-3.5-flash')] })), buildReport(sampleInputs())]) {
    assert.equal(receiptLines(model).some(([label]) => label.startsWith('Night Clerk')), false);
    assert.equal(renderGazette(model).includes('Night Clerk (local)'), false);
  }
});

test('the Gazette is one standalone page: everything escaped, no scripts, nothing loaded from elsewhere, and it prints', () => {
  const ledger = promotionLedger();
  const evil = 'source/<img src=x onerror=alert(1)>.js';
  ledger.files.push({ path: evil, status: 'held', attempts: 2, reason: 'typecheck failed: <b>bold</b> & "quotes"', finishedAt: at('02:10:00') });
  const lessons = [...SAMPLE_LESSONS, { ...SAMPLE_LESSONS[0], id: 'mem_3', text: '<script>alert("x")</script>', learnedFrom: evil }];
  const html = renderGazette(buildReport(sampleInputs({ ledger, lessons })));

  assert.ok(html.startsWith('<!doctype html>\n<html lang="en">'));
  assert.equal(count(html.toLowerCase(), '<script'), 0);
  assert.equal(html.includes('<img'), false);
  assert.equal(html.includes('<b>bold'), false);
  assert.ok(html.includes('source/&lt;img src=x onerror=alert(1)&gt;.js'));
  assert.ok(html.includes('&lt;b&gt;bold&lt;/b&gt; &amp; &quot;quotes&quot;'));
  assert.doesNotMatch(html, /\bsrc\s*=\s*["']/i);
  assert.doesNotMatch(html, /<link\b|@import|\burl\(/i);
  assert.deepEqual(externalUrls(html), ['https://github.com/ramda/ramda/pull/7']);
  assert.ok(html.includes('<h1 class="title">The Lamplighter Gazette</h1>'));
  assert.ok(html.includes('<span>Saturday, 19 December 2026</span>'));
  assert.ok(html.includes('Price: one lamp'));
  assert.ok(html.includes('<svg class="woodcut"'));
  assert.ok(html.includes('@media (max-width:820px){body{padding:0}.paper{padding:16px 14px}.columns,.columns.lower{grid-template-columns:1fr}'));
  assert.match(html, /@media print\{@page\{size:auto;margin:9mm\}/);
});

test('the Gazette is written next to the ledger, linked from it, and never names a local path', async () => {
  const work = tempDir('gazette');
  const stateDir = join(work, 'state');
  const runsDir = join(work, 'runs');
  const repo = join(work, 'ramda');
  mkdirSync(repo);
  const ledger = sampleLedger();
  ledger.run.targetRepo = repo;
  ledger.files[3].reason = `test failed: Error at ${realpathSync(repo)}/source/adjust.js:3`;
  saveLedger(stateDir, ledger);
  await new LessonBook(join(stateDir, LESSONS_FILE)).add({ text: `Check ${repo}/source before you export.`, tags: ['paths'] }, { path: 'source/adjust.js', failedCheck: 'test', failure: 'x' });

  const written = await writeMorningLedger({ stateDir, runsDir });

  assert.equal(written?.gazette, join(runsDir, GAZETTE_HTML));
  const gazette = readFileSync(join(runsDir, GAZETTE_HTML), 'utf8');
  assert.ok(gazette.includes('test failed (Error at ramda/source/adjust.js:3): source/adjust.js'));
  assert.ok(gazette.includes('Check ramda/source before you export.'));
  for (const local of [repo, work, realpathSync(work), tmpdir(), realpathSync(tmpdir()), homedir()]) {
    assert.equal(gazette.includes(local), false, `the Gazette names ${local}`);
  }
  assert.ok(readFileSync(join(runsDir, LEDGER_MD), 'utf8').includes('[the Lamplighter Gazette](morning-gazette.html)'));
});
