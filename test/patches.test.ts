import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { CityData } from '../src/city-data.ts';
import type { InspectionResult, LamplightResult } from '../src/crew.ts';
import { diffAgainstHead } from '../src/git.ts';
import { LessonBook, LESSONS_FILE } from '../src/lessons.ts';
import { LEDGER_HTML, LEDGER_MD, readPatches, writeMorningLedger } from '../src/morning.ts';
import { record } from '../src/nightclerk.ts';
import { PATCHES_DIR, patchName } from '../src/patches.ts';
import { buildReport, PATCH_EMBED_CHARS, PATCH_TRUNCATED } from '../src/report.ts';
import { renderHtml } from '../src/render-html.ts';
import { renderMarkdown } from '../src/render-md.ts';
import { LEDGER_FILE, loadLedger, markFile, saveLedger } from '../src/state.ts';
import { execCommand } from '../src/exec.ts';
import { git, gitRepo, tempDir, testConfig, testCrew, writeFiles } from './helpers.ts';
import { sampleInputs, sampleLedger } from './report-fixtures.ts';

const DONE: LamplightResult = { outcome: 'done', durationMs: 1 };
const PASSED: InspectionResult = { passed: true };
const TYPE_ERROR: InspectionResult = { passed: false, failedCheck: 'typecheck', reason: 'TS2322' };
const MIGRATED = 'export default function a(x: number): number {\n  return x;\n}\n';

/** Tirion's work on source/a.js left in the tree, uncommitted: the .js gone and a new, untracked .ts. */
function attemptedCrew(attempts: number) {
  const repo = gitRepo();
  rmSync(join(repo, 'source/a.js'));
  writeFiles(repo, { 'source/a.ts': MIGRATED });
  const crew = testCrew(testConfig(repo));
  crew.runsDir = join(tempDir('runs'), 'runs');
  markFile(crew.ledger, 'source/a.js', { status: 'in_progress', attempts, startedAt: new Date().toISOString() });
  return { repo, crew, runsDir: crew.runsDir };
}

test('the diff against HEAD holds the new untracked file, and leaves it untracked', async () => {
  const { repo } = attemptedCrew(1);
  const before = git(repo, 'status', '--porcelain', '--untracked-files=all');

  const diff = await diffAgainstHead(execCommand, repo, ['source']);

  assert.match(diff, /^diff --git a\/source\/a\.js b\/source\/a\.js\ndeleted file mode/m);
  assert.match(diff, /^diff --git a\/source\/a\.ts b\/source\/a\.ts\nnew file mode/m);
  assert.ok(diff.includes('+export default function a(x: number): number {'));
  assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=all'), before);
});

test("a held file's last attempt is kept as a patch before the reset, and the patch applies", async () => {
  const { repo, crew, runsDir } = attemptedCrew(2);

  const result = await record(crew, 'source/a.js', DONE, TYPE_ERROR);

  assert.equal(result.status, 'held');
  assert.equal(patchName('source/a.js'), 'source__a.js.patch');
  assert.equal(loadLedger(crew.stateDir)?.files[0].patch, 'source__a.js.patch');
  const patchFile = join(runsDir, PATCHES_DIR, 'source__a.js.patch');
  assert.ok(readFileSync(patchFile, 'utf8').includes('+  return x;'));
  // The tree was reset; the kept attempt brings Tirion's work back.
  assert.equal(existsSync(join(repo, 'source/a.ts')), false);
  git(repo, 'apply', patchFile);
  assert.equal(readFileSync(join(repo, 'source/a.ts'), 'utf8'), MIGRATED);
  assert.ok(crew.log.lines.includes("[nightclerk] kept Tirion's last attempt at source/a.js in patches/source__a.js.patch"));
});

test('no patch for a lit file, a file that will be retried, or an attempt that changed nothing', async () => {
  const lit = attemptedCrew(2);
  await record(lit.crew, 'source/a.js', DONE, PASSED);
  const retried = attemptedCrew(1);
  await record(retried.crew, 'source/a.js', DONE, TYPE_ERROR);
  const unchanged = attemptedCrew(2);
  git(unchanged.repo, 'checkout', '--', 'source/a.js');
  rmSync(join(unchanged.repo, 'source/a.ts'));
  await record(unchanged.crew, 'source/a.js', DONE, TYPE_ERROR);

  for (const { crew, runsDir } of [lit, retried, unchanged]) {
    assert.equal(existsSync(join(runsDir, PATCHES_DIR)), false);
    assert.equal(loadLedger(crew.stateDir)?.files[0].patch, undefined);
  }
  assert.equal(loadLedger(unchanged.crew.stateDir)?.files[0].status, 'held');
});

/** The sample night with a kept attempt for source/add.js whose diff tries to close the page's script elements. */
function patchedModel(diff: string) {
  const ledger = sampleLedger();
  ledger.files[2].patch = 'source__add.js.patch';
  const patch = { file: 'source__add.js.patch', href: 'patches/source__add.js.patch', applyPath: '../lamplighter/runs/patches/source__add.js.patch', diff };
  return buildReport(sampleInputs({ ledger, patches: { 'source/add.js': patch } }));
}

function embedded(html: string): CityData {
  const match = /<script type="application\/json" id="city-data">([^<]*)<\/script>/.exec(html);
  assert.ok(match);
  return JSON.parse(match[1]) as CityData;
}

test('a patch is embedded for the window card safely, capped, and linked from both ledgers', () => {
  const evil = '+const s = "</script><script>alert(1)</script>";\n';
  const html = renderHtml(patchedModel(evil));

  assert.equal(html.includes('<script>alert(1)'), false);
  assert.equal(html.toLowerCase().split('</script').length - 1, 2);
  const add = embedded(html).files[2];
  assert.deepEqual(add.held?.patch, {
    name: 'source__add.js.patch',
    href: 'patches/source__add.js.patch',
    command: 'git apply ../lamplighter/runs/patches/source__add.js.patch',
    where: '../ramda',
    diff: evil,
  });
  assert.equal(embedded(html).files[3].held?.patch, null);
  assert.ok(html.includes("<th>Tirion's last attempt</th>"));
  assert.ok(html.includes('<a class="patch-link" href="patches/source__add.js.patch">source__add.js.patch</a>'));
  assert.ok(html.includes('<code>git apply ../lamplighter/runs/patches/source__add.js.patch</code> in <code>../ramda</code>'));

  const markdown = renderMarkdown(patchedModel(evil));
  assert.ok(markdown.includes('[source\\_\\_add.js.patch](patches/source__add.js.patch): `git apply ../lamplighter/runs/patches/source__add.js.patch` in `../ramda`'));
  assert.equal(markdown.includes('alert(1)'), false);

  const long = `+${'x'.repeat(PATCH_EMBED_CHARS + 500)}\n`;
  const capped = embedded(renderHtml(patchedModel(long))).files[2].held?.patch?.diff ?? '';
  assert.equal(capped, `${long.slice(0, PATCH_EMBED_CHARS)}${PATCH_TRUNCATED}`);
});

test('the Morning Ledger reads kept attempts from the runs dir, by a path relative to the target repo', async () => {
  const work = tempDir('ledger');
  const stateDir = join(work, 'state');
  const runsDir = join(work, 'runs');
  const ledger = sampleLedger();
  ledger.run.targetRepo = join(work, '..', 'ramda');
  ledger.files[2].patch = 'source__add.js.patch';
  ledger.files[3].patch = '../../escape.patch';
  saveLedger(stateDir, ledger);
  writeFiles(join(runsDir, PATCHES_DIR), { 'source__add.js.patch': 'diff --git a/x b/x\n' });

  const patches = readPatches(ledger, runsDir);

  assert.deepEqual(Object.keys(patches), ['source/add.js']);
  assert.equal(patches['source/add.js'].applyPath, `../${work.split('/').at(-1)}/runs/patches/source__add.js.patch`);
  const written = await writeMorningLedger({ stateDir, runsDir });
  assert.equal(written?.model.held.find((file) => file.path === 'source/add.js')?.patch?.diff, 'diff --git a/x b/x\n');
  assert.deepEqual(readdirSync(join(runsDir, PATCHES_DIR)), ['source__add.js.patch']);
});

test("the Morning Ledger pages never name the temp workspace's paths, though the ledger and lessons do", async () => {
  const work = tempDir('ledger');
  const stateDir = join(work, 'state');
  const runsDir = join(work, 'runs');
  const repo = join(work, 'ramda');
  mkdirSync(repo);
  const ledger = sampleLedger();
  ledger.run.targetRepo = repo;
  // A stack trace by the real path (macOS's /private/var), and a lesson by the path as configured.
  ledger.files[3].reason = `test failed: Error at ${realpathSync(repo)}/source/adjust.js:3`;
  saveLedger(stateDir, ledger);
  const lesson = { text: `Check ${repo}/source before you export.`, tags: ['paths'] };
  await new LessonBook(join(stateDir, LESSONS_FILE)).add(lesson, { path: 'source/adjust.js', failedCheck: 'test', failure: 'x' });
  const ledgerFile = readFileSync(join(stateDir, LEDGER_FILE), 'utf8');

  await writeMorningLedger({ stateDir, runsDir });

  const html = readFileSync(join(runsDir, LEDGER_HTML), 'utf8');
  const markdown = readFileSync(join(runsDir, LEDGER_MD), 'utf8');
  for (const page of [html, markdown]) {
    assert.ok(page.includes('Error at ramda/source/adjust.js:3'));
    assert.ok(page.includes('Check ramda/source before you export.'));
    for (const local of [repo, work, realpathSync(work), tmpdir(), realpathSync(tmpdir()), homedir()]) {
      assert.equal(page.includes(local), false, `the page names ${local}`);
    }
  }
  // The ledger keeps the reason as it was: only the pages are scrubbed.
  assert.equal(readFileSync(join(stateDir, LEDGER_FILE), 'utf8'), ledgerFile);
});
