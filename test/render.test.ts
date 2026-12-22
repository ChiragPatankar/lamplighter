import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildReport, type ReportFile, repoIdentity } from '../src/report.ts';
import { CITY_HEIGHT, CITY_WIDTH, escapeHtml, layoutCity, renderCurve, renderHtml } from '../src/render-html.ts';
import { escapeMarkdown, progressBar, renderMarkdown } from '../src/render-md.ts';
import type { CityData } from '../src/city-data.ts';
import type { FileStatus } from '../src/state.ts';
import { at, externalUrls, promotionLedger, SAMPLE_LESSONS, sampleInputs, sampleLedger } from './report-fixtures.ts';

const EVIL_PATH = 'source/<img src=x onerror=alert(1)>.js';
const EVIL_LESSON = '<script>alert("lesson")</script> & keep "quotes"';

/** The sample night plus a file and a lesson that try to inject HTML. */
function evilModel() {
  const ledger = sampleLedger();
  ledger.files.push({ path: EVIL_PATH, status: 'held', attempts: 2, reason: 'test failed: <b>bold</b>', finishedAt: at('02:10:00') });
  const lessons = [...SAMPLE_LESSONS, { ...SAMPLE_LESSONS[0], id: 'mem_3', text: EVIL_LESSON, tags: ['<i>'], learnedFrom: EVIL_PATH }];
  return buildReport(sampleInputs({ ledger, lessons }));
}

function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/** Each building's status class, by the path in its tooltip. */
function buildingStatuses(html: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of html.matchAll(/<g class="bldg st-([a-z_]+)"[^>]*><title>([^<]*?) · /g)) {
    found.set(match[2], match[1]);
  }
  return found;
}

test('the page is one self-contained document that loads nothing from elsewhere', () => {
  const html = renderHtml(evilModel());

  assert.ok(html.startsWith('<!doctype html>\n<html lang="en">'));
  assert.ok(html.trimEnd().endsWith('</html>'));
  for (const tag of ['<html', '<head>', '<body>', '<style>', '<script>', '<svg id="city"']) {
    assert.equal(count(html, tag), 1, tag);
  }
  assert.doesNotMatch(html, /\b(?:src|href)\s*=\s*["']/i);
  assert.doesNotMatch(html, /<link\b|@import|\burl\((?!#)/i);
  assert.deepEqual(externalUrls(html), []);
});

test('the city has one building per file, coloured by status', () => {
  const model = evilModel();
  const html = renderHtml(model);

  assert.equal(count(html, '<g class="bldg '), model.total);
  const statuses = buildingStatuses(html);
  assert.equal(statuses.size, model.total);
  for (const file of model.files) {
    assert.equal(statuses.get(escapeHtml(file.path)), file.status, file.path);
  }
  assert.equal(count(html, '<g class="lamp">'), model.survived);
  assert.match(html, /\.st-lit \.wins\{fill:#ffb547;filter:url\(#glow\)\}/);
  assert.match(html, /\.st-held \.wins\{fill:#ff5a4e\}/);
  assert.match(html, /<text class="district"[^>]*>The Workshops <tspan>source\/internal\/<\/tspan><\/text>/);
  assert.match(html, /data-start="\d+" data-span="\d+" data-offset="0"/);
});

test('paths, reasons and lessons are escaped, as lessons come from a model', () => {
  const html = renderHtml(evilModel());

  assert.equal(html.includes('<img'), false);
  assert.equal(html.includes('<b>bold'), false);
  assert.equal(html.includes('<i>'), false);
  assert.equal(count(html, '<script>'), 1);
  assert.ok(html.includes('&lt;script&gt;alert(&quot;lesson&quot;)&lt;/script&gt; &amp; keep &quot;quotes&quot;'));
  assert.ok(html.includes(escapeHtml(EVIL_PATH)));
  assert.equal(escapeHtml(`<a href='x'>&</a>`), '&lt;a href=&#39;x&#39;&gt;&amp;&lt;/a&gt;');
});

test('the page tells the night: headline, tiles, held files, lessons and log', () => {
  const html = renderHtml(buildReport(sampleInputs()), { utcOffsetMinutes: 60 });

  assert.ok(html.includes('<h1>Overnight, the crew lit 2 of 6 lamps.</h1>'));
  assert.ok(html.includes('A night of 2 h 15 min · 5 files attempted · 2 held for a human'));
  for (const label of ['Lit', 'Held for you', 'Survived the Saboteur', 'Lessons learned', 'Restarts survived', 'Tirion runs']) {
    assert.ok(html.includes(`<div class="label">${label}</div>`), label);
  }
  assert.ok(html.includes('<td><code>source/add.js</code></td><td class="num">2</td><td><span class="check">saboteur</span> Counterexample: [NaN]</td>'));
  assert.ok(html.includes('taught by <code>source/adjust.js</code> (test)'));
  assert.ok(html.includes('<time datetime="2026-12-19T00:31:05Z">01:31</time><span>Stopped a leftover Tirion from an earlier shift (pid 4242)</span>'));
  assert.ok(html.includes('<span id="clock">03:15</span><small>UTC+01:00</small>'));
  assert.ok(html.includes('Built with Tirion, Omega and SonarQube. Lamplighter, for the Night Shift hackathon.'));
});

test('neither page names the repo by its absolute path, only by its name and a relative location', () => {
  const absolute = '/Users/someone/Desktop/night shift/ramda';
  const ledger = sampleLedger();
  ledger.run.targetRepo = absolute;
  const withRemote = buildReport(sampleInputs({ ledger, repo: repoIdentity(absolute, 'git@github.com:ramda/ramda.git', '/Users/someone/Desktop/night shift/lamplighter') }));
  const withoutRemote = buildReport(sampleInputs({ ledger }));

  for (const model of [withRemote, withoutRemote]) {
    for (const output of [renderHtml(model), renderMarkdown(model)]) {
      assert.equal(output.includes('/Users/'), false);
      assert.equal(output.includes('night shift'), false);
      assert.equal(output.toLowerCase().includes(absolute.toLowerCase()), false);
    }
  }
  const html = renderHtml(withRemote);
  assert.ok(html.includes('<p class="eyebrow">The Morning Ledger · ramda/ramda</p>'));
  assert.ok(html.includes('<span class="hint">unchanged in ../ramda</span>'));
  assert.ok(renderMarkdown(withRemote).includes('_The Morning Ledger for `ramda/ramda`_'));
  assert.ok(renderHtml(withoutRemote).includes('<p class="eyebrow">The Morning Ledger · ramda</p>'));
  assert.ok(renderMarkdown(withoutRemote).includes('unchanged in `ramda`'));
});

test('the eight stat tiles fill every row: 8 in one, two rows of 4, or four pairs', () => {
  const html = renderHtml(buildReport(sampleInputs()));

  assert.equal(count(html, '<div class="tile">'), 8);
  assert.ok(html.indexOf('<div class="label">Lit</div>') < html.indexOf('<div class="tile">', html.indexOf('<div class="tile">') + 1), 'Lit is the first tile');
  assert.match(html, /\.tiles\{display:grid;grid-template-columns:repeat\(8,minmax\(0,1fr\)\)/);
  assert.match(html, /@media \(max-width:1040px\)\{\.tiles\{grid-template-columns:repeat\(4,minmax\(0,1fr\)\)\}\}/);
  // The Tirion cost tile sits next to Tirion runs.
  assert.ok(html.includes('<div class="label">Tirion runs</div><div class="note">2 migrations · 1 attacks · 2,000 tokens each</div></div><div class="tile"><div class="value">–</div><div class="label">Tirion cost</div>'));
  assert.match(html, /@media \(max-width:560px\)\{\.tiles\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\)\}\}/);
  assert.equal(html.includes('grid-column:span 2'), false, 'no tile spans: every row is full');
  assert.equal(html.includes('auto-fit'), false);
});

/** The sample night as the SonarQube Watch left it: one file clean, one fixed overnight, one still flagged. */
function sonarModel() {
  const ledger = sampleLedger();
  const finding = { rule: 'typescript:S1854', severity: 'MAJOR', line: 3, message: 'Remove this useless assignment.' };
  ledger.files[0].sonar = { status: 'clean', issues: [], checkedAt: at('01:00:00') };
  ledger.files[1].sonar = { status: 'fixed', issues: [], fixed: [finding, { ...finding, line: 9 }], fixAttempts: 1, checkedAt: at('02:00:00') };
  ledger.files.push({
    path: EVIL_PATH,
    status: 'lit',
    attempts: 1,
    finishedAt: at('02:05:00'),
    sonar: { status: 'issues', issues: [{ ...finding, message: '<b>Remove</b> this.' }], fixAttempts: 1, checkedAt: at('02:10:00') },
  });
  ledger.sonar = { batches: [], queued: [], fixJobs: [], qualityGate: { status: 'OK', checkedAt: at('02:12:00') } };
  return buildReport(sampleInputs({ ledger }));
}

test('the SonarQube tile, section and notes tell what SonarQube found on the migrated files', () => {
  const model = sonarModel();
  assert.deepEqual(
    { analyzed: model.sonar.analyzed, clean: model.sonar.clean, fixed: model.sonar.fixed, withIssues: model.sonar.withIssues },
    { analyzed: 3, clean: 1, fixed: 1, withIssues: 1 },
  );
  assert.deepEqual(model.sonar.fixedByRule, [{ rule: 'typescript:S1854', count: 2 }]);

  const html = renderHtml(model, { utcOffsetMinutes: 60 });
  assert.ok(html.includes('<div class="value">2/3</div><div class="label">SonarQube clean</div><div class="note">1 fixed overnight · quality gate OK</div>'));
  assert.ok(html.includes('<h2>SonarQube on the migrated files</h2>'));
  assert.ok(html.includes('<strong class="gate-ok">OK</strong> <span class="muted">read at 03:12</span>'));
  assert.ok(html.includes('<tr><td><code>typescript:S1854</code></td><td class="num">2</td></tr>'));
  assert.ok(html.includes('<h3>SonarQube notes</h3>'));
  assert.ok(html.includes('1 finding left after 1 fix attempt<ul><li>typescript:S1854 at line 3: &lt;b&gt;Remove&lt;/b&gt; this.</li></ul>'));
  assert.equal(html.includes('<b>Remove'), false);

  const markdown = renderMarkdown(model);
  assert.ok(markdown.includes('## SonarQube on the migrated files'));
  assert.ok(markdown.includes('2 of 3 analyzed files clean (1 fixed overnight by Tirion) · 1 with findings · 0 not analyzed in time · 0 batches pushed'));
  assert.ok(markdown.includes('| `typescript:S1854` | 2 |'));
  assert.match(markdown, /\| \*\*Count\*\* \| \*\*3\*\* \| \*\*2\*\* \| \*\*1\*\* \| \*\*2\*\* \| \*\*1\*\* \| \*\*3\*\* \| \*\*–\*\* \| \*\*2\/3\*\* \|/);
});

test('both ledgers tell what reached the main branch and what waits in the pull request, and why, with no local path', () => {
  const ledger = promotionLedger();
  ledger.run.targetRepo = '/Users/someone/Desktop/night shift/ramda';
  const model = buildReport(sampleInputs({ ledger, repo: repoIdentity(ledger.run.targetRepo, 'git@github.com:ramda/ramda.git', '/Users/someone/Desktop/night shift/lamplighter') }));
  const html = renderHtml(model);

  assert.ok(
    html.includes(
      '<p class="promotion"><strong>Merged into master: 1 file · Waiting in the pull request: 1 file</strong> · <a class="pr-link" href="https://github.com/ramda/ramda/pull/7">pull request #7</a></p>',
    ),
  );
  const held = html.slice(html.indexOf('<section id="held"'), html.indexOf('<section id="sonar"'));
  assert.ok(held.includes('<h3>Waiting in the pull request</h3>'));
  assert.ok(held.includes('To review them, run <code>git log origin/master..origin/night-shift</code> in <code>../ramda</code>.'));
  assert.ok(
    held.includes(
      '<li>source/internal/_isArray.ts has 1 SonarQube finding (left for a human)<ul><li>typescript:S1854 at line 3: Remove this useless assignment.</li></ul></li>',
    ),
  );
  // Linked under the tiles and under "Needs a human": the only pull request link is the stored one.
  assert.deepEqual([...new Set(externalUrls(html).filter((url) => url.includes('/pull/')))], ['https://github.com/ramda/ramda/pull/7']);

  const markdown = renderMarkdown(model);
  assert.ok(markdown.includes('**Merged into master: 1 file · Waiting in the pull request: 1 file** · [pull request #7](https://github.com/ramda/ramda/pull/7)'));
  assert.ok(markdown.includes('To review them, run `git log origin/master..origin/night-shift` in `../ramda`.'));
  assert.ok(markdown.includes('- source/internal/\\_isArray.ts has 1 SonarQube finding (left for a human): typescript:S1854 at line 3: Remove this useless assignment.'));
  for (const output of [html, markdown]) {
    assert.equal(output.includes('/Users/'), false);
    assert.equal(output.includes('night shift'), false);
  }
});

test('a fast-forward git refused is under "Needs a human" in both ledgers', () => {
  const ledger = promotionLedger();
  if (ledger.sonar) {
    ledger.sonar.mergeRejected = { sha: 'bcd2345efa', at: at('01:40:00'), reason: '! [rejected] bcd2345 -> master (fetch first)' };
  }
  const model = buildReport(sampleInputs({ ledger }));
  const text = 'git refused to fast-forward master to bcd2345: ! [rejected] bcd2345 -&gt; master (fetch first)';
  assert.ok(renderHtml(model).includes(`<span class="check">merge</span> ${text}. Someone else moved <code>master</code>: it needs a human.</p>`));
  assert.ok(renderMarkdown(model).includes('git refused to fast-forward master to bcd2345: ! \\[rejected\\] bcd2345 -\\> master (fetch first). Someone else moved master: it needs a human.'));
  assert.ok(model.incidents.every((incident) => incident.kind !== 'sonar'));
});

test('a night without the Watch says so, in the tile and the section', () => {
  const model = buildReport(sampleInputs());
  assert.equal(model.sonar.watched, false);
  const html = renderHtml(model);
  assert.ok(html.includes('<div class="value">–</div><div class="label">SonarQube clean</div><div class="note">the Watch was off tonight</div>'));
  assert.ok(html.includes('The SonarQube Watch was off tonight'));
  assert.equal(html.includes('SonarQube notes'), false);
  assert.ok(renderMarkdown(model).includes('The SonarQube Watch was off tonight: it runs with `--push`'));
});

test("every file's data, SonarQube status included, is embedded for the page, with no markup inside", () => {
  const model = sonarModel();
  const html = renderHtml(model);

  const match = /<script type="application\/json" id="city-data">([^<]*)<\/script>/.exec(html);
  assert.ok(match);
  const { files } = JSON.parse(match[1]) as CityData;
  assert.equal(files.length, model.total);
  assert.deepEqual(files.map((file) => file.path), model.files.map((file) => file.path));
  assert.deepEqual(files.at(-1)?.sonar?.status, 'issues');
  assert.equal(files.at(-1)?.path, EVIL_PATH);
  assert.equal(files[0].sonar?.status, 'clean');
  assert.equal(files[4].sonar, null);
  // Each building points at its file's entry, and carries the SonarQube status itself.
  assert.match(html, /<g class="bldg st-lit" data-file="0" data-status="lit" data-sonar="clean"/);
  assert.match(html, /<title>source\/internal\/_isArray\.js · lit · 2 attempts · Saboteur: unchallenged · SonarQube: fixed · /);
  assert.equal(html.includes('<img'), false);
});

test('during the replay lit windows switch straight to full amber, and only work in progress flickers', () => {
  const html = renderHtml(buildReport(sampleInputs()));

  assert.equal(/transition:fill/.test(html), false);
  assert.match(html, /\.wins\{fill:#1c2442\}/);
  assert.equal(count(html, 'animation:flicker'), 1);
  assert.match(html, /\.st-in_progress \.wins\{[^}]*animation:flicker/);
});

test('a night with nothing held says so', () => {
  const ledger = sampleLedger();
  ledger.files = ledger.files.filter((file) => file.status !== 'held');
  const html = renderHtml(buildReport(sampleInputs({ ledger })));

  assert.ok(html.includes('Nothing held. Every lamp the crew reached is lit.'));
  assert.equal(html.includes('<table>'), false);
});

test('the learning curve draws a line, or a single value for a single hour', () => {
  const model = buildReport(sampleInputs());
  const chart = renderCurve(model.curve);
  assert.equal(count(chart, '<circle class="dot"'), 2);
  assert.equal(count(chart, '<g class="marker">'), 2);

  const single = renderCurve([{ hour: 1, files: 4, firstAttemptLit: 3, rate: 0.75, lessonsUsed: 2, lessonsLearned: 1 }]);
  assert.equal(single.includes('<svg'), false);
  assert.ok(single.includes('<strong>75%</strong>'));
  assert.ok(single.includes('3 of 4 files lit on the first try'));

  assert.ok(renderCurve([]).includes('No file has finished yet'));
});

test('a big city fits the map, every building on its street', () => {
  const statuses: FileStatus[] = ['lit', 'held', 'pending', 'in_progress', 'deferred'];
  const files: ReportFile[] = Array.from({ length: 369 }, (_, index) => ({
    path: index < 110 ? `source/internal/_f${index}.js` : `source/f${index}.js`,
    status: statuses[index % statuses.length],
    attempts: 1,
    lines: 1 + ((index * 37) % 400),
    lessonsUsed: 0,
  }));
  const layout = layoutCity([
    { path: 'source/internal', name: 'The Workshops', files: files.slice(0, 110) },
    { path: 'source', name: 'The Old Town', files: files.slice(110) },
  ]);

  assert.equal(layout.buildings.length, 369);
  assert.equal(layout.labels.length >= 2, true);
  for (const placed of layout.buildings) {
    assert.ok(placed.x >= 0 && placed.x + placed.width <= CITY_WIDTH, placed.file.path);
    assert.ok(placed.base - placed.height > 100 && placed.base < CITY_HEIGHT, placed.file.path);
  }
  const tallest = layout.buildings.reduce((best, placed) => (placed.height > best.height ? placed : best));
  assert.equal(tallest.file.lines, Math.max(...files.map((file) => file.lines)));
  // Three stepped streets, with the biggest files standing tall enough to read as towers.
  assert.equal(layout.streets.length, 3);
  assert.ok(CITY_HEIGHT >= 520 && CITY_HEIGHT <= 560);
  assert.ok(tallest.height >= 100, `tallest is ${tallest.height}px`);
  const shortest = layout.buildings.reduce((best, placed) => (placed.height < best.height ? placed : best));
  assert.ok(shortest.height < tallest.height / 3);
});

test('the Markdown ledger has the headline, a progress bar and the same sections', () => {
  const markdown = renderMarkdown(evilModel());

  assert.ok(markdown.startsWith('# Overnight, the crew lit 2 of 7 lamps.\n'));
  assert.ok(markdown.includes('```text\n█████████░░░░░░░░░░░░░░░░░░░░░ 2/7 lit\n```'));
  assert.match(markdown, /\| \*\*Count\*\* \| \*\*2\*\* \| \*\*3\*\* \| \*\*1\*\* \| \*\*3\*\* \| \*\*1\*\* \| \*\*3\*\* \|/);
  for (const heading of ['## The crew got better through the night', '## Needs a human', '## Lessons learned tonight', "## The night's log (UTC)"]) {
    assert.ok(markdown.includes(heading), heading);
  }
  assert.ok(markdown.includes('| 4 | – | 0/0 | 0 | 1 |'));
  assert.ok(markdown.includes('- `00:31` Restart \\#1: the crew came back, with 1 lit and 0 held'));
  assert.equal(markdown.includes('<script>'), false);
  assert.ok(markdown.includes('\\<script\\>alert("lesson")\\</script\\> &amp; keep "quotes"'));
  // Paths stay literal inside code spans, which GitHub never renders as HTML.
  assert.ok(markdown.includes('| `source/<img src=x onerror=alert(1)>.js` | 2 | **test** \\<b\\>bold\\</b\\> |'));
});

test('progress bars are 30 characters', () => {
  assert.equal(progressBar(214, 369), `${'█'.repeat(17)}${'░'.repeat(13)} 214/369 lit`);
  assert.equal(progressBar(0, 0), `${'░'.repeat(30)} 0/0 lit`);
  assert.equal(progressBar(5, 5), `${'█'.repeat(30)} 5/5 lit`);
  assert.equal(escapeMarkdown('a|b <c> *d*'), 'a\\|b \\<c\\> \\*d\\*');
});
