import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { execCommand } from '../src/exec.ts';
import {
  bodyWithLastNight,
  COMMENT_MAX_CHARS,
  LAST_NIGHT_END,
  LAST_NIGHT_START,
  lastNightSection,
  mergeLine,
  morningComment,
  postMorningReport,
  SHOWN_TROUBLES,
  tallyLine,
  waitingFiles,
} from '../src/morning-post.ts';
import { buildReport, type ReportModel } from '../src/report.ts';
import { type Ledger, loadLedger } from '../src/state.ts';
import { type FakeGhOptions, fakeGh, fakeGhState, GITHUB_REPO, gitRepo, tempDir, testConfig, testCrew, withGithubOrigin } from './helpers.ts';
import { at, promotionLedger, sampleInputs } from './report-fixtures.ts';

function promotionModel(ledger: Ledger = promotionLedger()): ReportModel {
  return buildReport(sampleInputs({ ledger, briefing: { runId: 'night-1', text: 'The crew lit 2 of 6 files.', source: 'agent', writtenAt: at('03:00:00') } }));
}

test('the comment says good morning, quotes the briefing, tallies the night and says honestly what went wrong', () => {
  const model = promotionModel();
  const comment = morningComment(model, { utcOffsetMinutes: 0, shift: 1 });

  assert.ok(comment.startsWith('## \u{1F3EE} Good morning from the night shift on `ramda`\n'));
  assert.ok(comment.includes('run `night-1`, shift 1'));
  assert.ok(comment.includes('\n> The crew lit 2 of 6 files.\n'));
  assert.equal(tallyLine(model), '2 lit · 2 held · 0 SonarQube fixes · 2.3 hours worked · 1 restart survived · 3 Tirion runs');
  assert.ok(comment.includes(`**Tally:** ${tallyLine(model)}`));
  assert.equal(mergeLine(model), 'Merged into master: 1 file · Waiting in this pull request: 1 file');
  assert.ok(comment.includes('**Merged into master: 1 file · Waiting in this pull request: 1 file**'));
  assert.ok(comment.includes('### What went wrong'));
  assert.ok(comment.includes('- **Held** source/add.js: the Saboteur found a difference after 2 attempts (Counterexample: \\[NaN\\])'));
  assert.ok(comment.includes('- **SonarQube** source/internal/\\_isArray.ts: 1 finding left after 1 fix attempt'));
  assert.ok(comment.includes('- **Power cut** 00:30: the shift was stopped (SIGTERM) — the crew was back 1 min later'));
  assert.equal(comment.includes('<details>'), false, 'nothing to fold with fewer than 10 items');
  assert.deepEqual(waitingFiles(model), [
    { path: 'source/internal/_isArray.ts', reason: 'source/internal/_isArray.ts has 1 SonarQube finding (left for a human)', passed: false },
  ]);
  assert.ok(comment.includes('- [ ] `source/internal/_isArray.ts`: source/internal/\\_isArray.ts has 1 SonarQube finding (left for a human)'));
});

test('the description gets a "Last night" section with the same tally, replaced on a later night, not added twice', () => {
  const model = promotionModel();
  const section = lastNightSection(model, { shift: 2 });

  assert.ok(section.startsWith(`${LAST_NIGHT_START}\n### Last night\n`));
  assert.ok(section.includes(`**Tally:** ${tallyLine(model)}`));
  assert.ok(section.includes('**Merged into master: 1 file · Waiting in this pull request: 1 file**'));
  assert.ok(section.endsWith(LAST_NIGHT_END));
  const once = bodyWithLastNight('The crew migrates this repo.\n', section);
  assert.equal(once, `The crew migrates this repo.\n\n${section}`);
  const later = bodyWithLastNight(`${once}\n\nA note someone added.`, lastNightSection(model, { shift: 3 }));
  assert.equal(later.split(LAST_NIGHT_START).length, 2);
  assert.ok(later.includes('shift 3') && !later.includes('shift 2'));
  assert.ok(later.endsWith('A note someone added.'));
  assert.equal(bodyWithLastNight('', section), section);
});

test('a long night stays under 60,000 characters: the rest of what went wrong is folded and cut with "and N more"', () => {
  const ledger = promotionLedger();
  for (let index = 0; index < 3000; index += 1) {
    ledger.files.push({ path: `source/f${index}.js`, status: 'held', attempts: 2, reason: `typecheck failed: ${'TS2322 '.repeat(40)}`, finishedAt: at('02:00:00') });
  }
  const model = promotionModel(ledger);
  const comment = morningComment(model);

  assert.ok(comment.length <= COMMENT_MAX_CHARS, `${comment.length} characters`);
  const shown = comment.slice(comment.indexOf('### What went wrong'), comment.indexOf('<details>'));
  assert.equal(shown.split('\n- **').length - 1, SHOWN_TROUBLES);
  assert.match(comment, /<details><summary>2,996 more<\/summary>/);
  assert.match(comment, /\n- and [\d,]+ more\n/);
  assert.ok(comment.includes('### Waiting in this pull request'));

  const tiny = morningComment(model, { maxChars: 2_000 });
  assert.ok(tiny.length <= 2_000);
  assert.ok(tiny.startsWith('## \u{1F3EE} Good morning'));
});

interface PostSetup {
  repo: string;
  crew: ReturnType<typeof testCrew>;
  gh: ReturnType<typeof fakeGh>;
}

/** A target repo whose origin is night/ramda on GitHub, with pull request #1 already merged there, as the ledger has it. */
async function postSetup(ghOptions: FakeGhOptions = {}, prRepo = GITHUB_REPO): Promise<PostSetup> {
  const repo = gitRepo();
  const origin = withGithubOrigin(repo);
  const gh = fakeGh(tempDir('gh'), origin, ghOptions);
  await execCommand(gh.bin, ['pr', 'create', '--repo', GITHUB_REPO, '--base', 'main', '--head', 'night-shift', '--title', 't', '--body', 'The crew migrates this repo.'], repo);
  const crew = testCrew(testConfig(repo, { ghBin: gh.bin }));
  crew.ledger.sonar = {
    batches: [],
    queued: [],
    fixJobs: [],
    branch: 'main',
    workBranch: 'night-shift',
    pullRequest: { repo: prRepo, number: 1, openedAt: at('00:21:00'), mergedAt: at('02:00:00') },
  };
  return { repo, crew, gh };
}

function ghCalls(gh: ReturnType<typeof fakeGh>): string[][] {
  return readFileSync(gh.callsFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as string[]);
}

test('the morning report is posted once per shift, on the merged pull request too, and not again after a restart', async () => {
  const { crew, gh } = await postSetup();
  const model = promotionModel();

  await postMorningReport(crew, model, { processed: 3, utcOffsetMinutes: 0 });

  let state = fakeGhState(gh);
  assert.equal(state.comments.length, 1);
  assert.equal(state.comments[0].body, morningComment(model, { utcOffsetMinutes: 0, shift: 0 }));
  assert.equal(state.pullRequests[0].body, bodyWithLastNight('The crew migrates this repo.', lastNightSection(model, { shift: 0 })));
  assert.deepEqual(ghCalls(gh).slice(1), [
    ['pr', 'comment', '1', '--repo', GITHUB_REPO, '--body-file', '-'],
    ['pr', 'view', '1', '--repo', GITHUB_REPO, '--json', 'body'],
    ['pr', 'edit', '1', '--repo', GITHUB_REPO, '--body-file', '-'],
  ]);
  const saved = loadLedger(crew.stateDir)?.morningReport;
  assert.deepEqual(
    { ...saved, startedAt: undefined, finishedAt: undefined },
    { runId: crew.ledger.run.id, shift: 0, pullRequest: { repo: GITHUB_REPO, number: 1 }, state: 'posted', commented: true, described: true, startedAt: undefined, finishedAt: undefined },
  );
  assert.ok(crew.log.lines.includes(`[nightclerk] posted the morning report on pull request #1 in ${GITHUB_REPO}, with "Last night" in its description`));

  // The same shift again, then a restart after the shift ended that does nothing new: nothing is posted.
  await postMorningReport(crew, model, { processed: 3 });
  crew.ledger.run.resumedCount += 1;
  await postMorningReport(crew, model, { processed: 0 });
  state = fakeGhState(gh);
  assert.equal(state.comments.length, 1);
  assert.equal(crew.log.lines.filter((line) => line.endsWith('pull request #1; not posting it again')).length, 2);

  // A later shift that lit more files reports again, and replaces the description's section.
  await postMorningReport(crew, model, { processed: 2 });
  state = fakeGhState(gh);
  assert.equal(state.comments.length, 2);
  assert.equal(state.pullRequests[0].body.split(LAST_NIGHT_START).length, 2);
  assert.equal(loadLedger(crew.stateDir)?.morningReport?.shift, 1);
});

test('gh failing is logged and recorded, never thrown; a pull request outside origin is never touched', async () => {
  const refused = await postSetup({ refuseWrites: true });
  await postMorningReport(refused.crew, promotionModel(), { processed: 1 });

  const record = loadLedger(refused.crew.stateDir)?.morningReport;
  assert.equal(record?.state, 'failed');
  assert.deepEqual([record?.commented, record?.described], [false, false]);
  assert.match(record?.reason ?? '', /gh pr comment failed: GraphQL: Resource not accessible by integration/);
  assert.ok(refused.crew.log.lines.some((line) => line.startsWith(`[nightclerk] could not finish the morning report on pull request #1 in ${GITHUB_REPO}, carrying on: gh pr comment failed`)));
  assert.equal(fakeGhState(refused.gh).comments.length, 0);

  const elsewhere = await postSetup({}, 'upstream/ramda');
  await postMorningReport(elsewhere.crew, promotionModel(), { processed: 1 });
  assert.ok(elsewhere.crew.log.lines.includes(`[nightclerk] not posting the morning report on pull request #1: origin is ${GITHUB_REPO}, not upstream/ramda`));
  assert.equal(ghCalls(elsewhere.gh).length, 1, 'only the setup');
  assert.equal(elsewhere.crew.ledger.morningReport, undefined);
});
