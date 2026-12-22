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
import { buildReport, type HeldPatch, type NightEvent, type ReportModel } from '../src/report.ts';
import { type Ledger, loadLedger } from '../src/state.ts';
import { type FakeGhOptions, fakeGh, fakeGhState, GITHUB_REPO, gitRepo, tempDir, testConfig, testCrew, withGithubOrigin } from './helpers.ts';
import { at, promotionLedger, SAMPLE_EVENTS, sampleInputs } from './report-fixtures.ts';

function promotionModel(ledger: Ledger = promotionLedger()): ReportModel {
  return buildReport(sampleInputs({ ledger, briefing: { runId: 'night-1', text: 'The crew lit 2 of 6 files.', source: 'agent', writtenAt: at('03:00:00') } }));
}

test('the comment says good morning, quotes the briefing, tallies the night and says honestly what went wrong', () => {
  const model = promotionModel();
  const comment = morningComment(model, { utcOffsetMinutes: 0, shift: 1 });

  assert.ok(comment.startsWith('## \u{1F3EE} Good morning from the night shift on `ramda`\n'));
  assert.ok(comment.includes('run `night-1`, shift 1'));
  assert.ok(comment.includes('\n> The crew lit 2 of 6 files.\n'));
  assert.equal(
    tallyLine(model),
    '2 lit · 2 held · 0 SonarQube fixes · 2.3 hours worked · 1 restart survived · 3 Tirion runs · Tirion cost: not recorded',
  );
  assert.ok(comment.includes(`**Tally:** ${tallyLine(model)}`));
  assert.equal(mergeLine(model), 'Merged into master: 1 file · Waiting in this pull request: 1 file');
  assert.ok(comment.includes('**Merged into master: 1 file · Waiting in this pull request: 1 file**'));
  assert.ok(comment.includes('### What went wrong'));
  const wrong = comment.slice(comment.indexOf('### What went wrong'), comment.indexOf('### Your to-do list')).split('\n').filter((line) => line.startsWith('- '));
  assert.deepEqual(wrong, [
    '- **Blocked:** master waits on source/internal/\\_isArray.ts: typescript:S1854 at line 3: Remove this useless assignment. — 1 file waits behind it in pull request \\#7',
    '- **1 held:** the Saboteur found a difference (Counterexample: \\[NaN\\]): source/add.js',
    '- **1 held:** test failed (expected 2): source/adjust.js',
    '- **Power cut:** 00:30 (SIGTERM, but the shutdown did not finish): the crew was back within 1 min, resuming source/internal/\\_isArray.js while the Inspector was checking it, after stopping a leftover Tirion',
    '- **Not reached:** 2 files left for the next night (0 deferred, 2 not reached)',
  ]);
  assert.deepEqual(waitingFiles(model), [
    { path: 'source/internal/_isArray.ts', reason: 'source/internal/_isArray.ts has 1 SonarQube finding (left for a human)', passed: false },
  ]);
  const todo = comment.slice(comment.indexOf('### Your to-do list')).split('\n').filter((line) => line.startsWith('- '));
  assert.deepEqual(todo, [
    '- [ ] Fix the blocking finding in `source/internal/_isArray.ts` (typescript:S1854 at line 3: Remove this useless assignment.): unblocks 1 file',
    "- [ ] Review `source/add.js`, held because the Saboteur found a difference (Counterexample: \\[NaN\\]); Tirion's attempts were not kept, so the Morning Ledger has each reason",
    "- [ ] Review `source/adjust.js`, held because test failed (expected 2); Tirion's attempts were not kept, so the Morning Ledger has each reason",
    '- [ ] Merge or close pull request \\#7 once SonarQube passes it',
  ]);
  assert.ok(comment.includes('<details><summary>The 1 file waiting in this pull request</summary>\n\n`source/internal/_isArray.ts`\n\n</details>'));
  assert.equal(comment.includes('Waiting in this pull request\n'), false);
  assert.equal(comment.includes('at step'), false);
});

test('a stop is "Stopped", a power cut "Power cut"; held files are one line per check, and the to-do list points at the patches', () => {
  const ledger = promotionLedger();
  const patches: Record<string, HeldPatch> = {};
  for (let index = 0; index < 7; index += 1) {
    const path = `source/t${index}.js`;
    ledger.files.push({ path, status: 'held', attempts: 2, reason: 'tests failed: 3 failing in test/invoker.js', finishedAt: at('02:00:00') });
    const name = `source__t${index}.js.patch`;
    patches[path] = { file: name, href: `patches/${name}`, applyPath: `../lamplighter/runs/patches/${name}`, diff: 'diff' };
  }
  const events = [
    ...SAMPLE_EVENTS,
    { at: at('02:30:00'), agent: 'crew', event: 'interrupted', signal: 'SIGINT' },
    { at: at('02:30:31'), agent: 'crew', event: 'resume', resumedCount: 2 },
    { at: at('02:30:33'), agent: 'crew', event: 'resume_file', path: 'source/length.js', completed: ['input', 'lamplight'], next: ['inspect'] },
  ];
  const model = buildReport(sampleInputs({ ledger, events, patches }));
  const comment = morningComment(model, { utcOffsetMinutes: 0 });
  const lines = comment.split('\n');

  const heldLines = lines.filter((line) => line.includes(' held:**'));
  assert.equal(heldLines[0], '- **7 held:** tests failed (3 failing in test/invoker.js): source/t0.js, source/t1.js, source/t2.js, source/t3.js, source/t4.js and 2 more');
  assert.equal(heldLines.length, 3, 'one line per check, not one per file');
  assert.ok(lines.indexOf(heldLines[0]) > lines.findIndex((line) => line.startsWith('- **Blocked:**')));
  assert.ok(lines.includes('- **Stopped:** 02:30 (SIGINT, shut down cleanly): the crew was back 31 s later, resuming source/length.js while the Inspector was checking it'));
  assert.ok(lines.some((line) => line.startsWith('- **Power cut:** 00:30')));
  assert.equal(/power cut[^\n]*power cut/i.test(comment), false);
  assert.ok(
    lines.includes(
      '- [ ] Review the 7 files held because tests failed (3 failing in test/invoker.js); `git apply ../lamplighter/runs/patches/source__t0.js.patch` in `../ramda` picks up `source/t0.js`, and patches for all 7 are in `../lamplighter/runs/patches/`',
    ),
  );
  const todo = lines.filter((line) => line.startsWith('- [ ] '));
  assert.ok(todo[0].startsWith('- [ ] Fix the blocking finding'));
  assert.ok(todo[1].startsWith('- [ ] Review the 7 files held'));
  assert.ok(todo.at(-1)?.startsWith('- [ ] Merge or close pull request'));
});

test('restarts are listed one by one up to 5, then "N more restarts"', () => {
  const events: NightEvent[] = [...SAMPLE_EVENTS];
  for (let index = 0; index < 8; index += 1) {
    const minute = String(10 + index).padStart(2, '0');
    events.push({ at: at(`02:${minute}:00`), agent: 'lamplighter', event: 'lamplight', path: 'source/x.js', outcome: 'done', tokens: 1 });
    events.push({ at: at(`02:${minute}:30`), agent: 'crew', event: 'resume', resumedCount: index + 2, counts: { lit: 1, held: 0 } });
  }
  const comment = morningComment(buildReport(sampleInputs({ ledger: promotionLedger(), events })));
  const restarts = comment.split('\n').filter((line) => line.startsWith('- **Power cut:**') || line.startsWith('- **Stopped:**'));
  assert.equal(restarts.length, 5);
  assert.ok(comment.includes('- **Restarts:** 4 more restarts'));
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
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  const ledger = promotionLedger();
  for (let index = 0; index < 3000; index += 1) {
    // 300 checks, 10 files each.
    const check = `${letters[index % 26]}${letters[Math.floor(index / 26) % 12]}check`;
    ledger.files.push({ path: `source/f${index}.js`, status: 'held', attempts: 2, reason: `${check} failed: ${'TS2322 '.repeat(40)}`, finishedAt: at('02:00:00') });
    ledger.files.push({ path: `source/w${index}.js`, status: 'lit', attempts: 1, sonar: { status: 'clean', issues: [], checkedAt: at('01:30:00') } });
    ledger.sonar?.batches[1].paths.push(`source/w${index}.ts`);
  }
  const model = promotionModel(ledger);
  const comment = morningComment(model);

  assert.ok(comment.length <= COMMENT_MAX_CHARS, `${comment.length} characters`);
  const shown = comment.slice(comment.indexOf('### What went wrong'), comment.indexOf('<details>'));
  assert.equal(shown.split('\n- **').length - 1, SHOWN_TROUBLES);
  assert.match(comment, /<details><summary>[\d,]+ more<\/summary>/);
  assert.match(comment, /\n- and [\d,]+ more\n/);
  // One line per check that held files, not one per file.
  const held = comment.split('\n').filter((line) => / held:\*\* /.test(line));
  assert.ok(held.length > 0 && held.every((line) => line.startsWith('- **9 held:**') || line.startsWith('- **10 held:**')), held[0]);
  assert.ok(comment.includes('### Your to-do list'));
  assert.match(comment, /<summary>The 3,001 files waiting in this pull request<\/summary>\n\n`[^\n]* and [\d,]+ more\n/);
  assert.ok(comment.includes('- [ ] Merge or close pull request \\#7 once SonarQube passes it'));

  // Many files with one check are one line, not one each.
  const one = promotionLedger();
  for (let index = 0; index < 3000; index += 1) {
    one.files.push({ path: `source/f${index}.js`, status: 'held', attempts: 2, reason: 'typecheck failed: TS2322', finishedAt: at('02:00:00') });
  }
  assert.ok(morningComment(promotionModel(one)).includes('- **3,000 held:** typecheck failed (TS2322): source/f0.js, source/f1.js'));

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
