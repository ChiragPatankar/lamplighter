import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type CityData, clockAt, statusAt } from '../src/city-data.ts';
import { buildReport, repoIdentity } from '../src/report.ts';
import { cityData, clientBundle, clientBundleBuilds, commitUrl, inlineScript, scriptJson, sonarStatusText } from '../src/render-city3d.ts';
import { renderHtml } from '../src/render-html.ts';
import { at, externalUrls, promotionLedger, sampleInputs, sampleLedger } from './report-fixtures.ts';

const BREAKOUT = 'source/</script><script>alert(1)</script>\u2028.js';

/** The sample night on GitHub, with a file whose name tries to close the data's script element. */
function githubModel() {
  const ledger = sampleLedger();
  ledger.files.push({ path: BREAKOUT, status: 'lit', attempts: 1, finishedAt: at('02:05:00'), commit: 'fedcba9876543' });
  ledger.files[0].sonar = {
    status: 'issues',
    issues: [{ rule: 'typescript:S1854', severity: 'MAJOR', line: 3, message: 'Remove this useless assignment.' }],
    fixAttempts: 1,
    checkedAt: at('01:00:00'),
  };
  return buildReport(sampleInputs({ ledger, repo: repoIdentity('../ramda', 'git@github.com:ramda/ramda.git') }));
}

function embedded(html: string): CityData {
  const match = /<script type="application\/json" id="city-data">([^<]*)<\/script>/.exec(html);
  assert.ok(match, 'the city data is embedded');
  return JSON.parse(match[1]) as CityData;
}

test('the embedded data cannot close its script element, whatever a file is called', () => {
  const html = renderHtml(githubModel());

  assert.equal(html.includes('<script>alert(1)'), false);
  assert.equal(html.toLowerCase().split('</script').length - 1, 2);
  const data = embedded(html);
  assert.equal(data.files.at(-1)?.path, BREAKOUT);
  assert.equal(scriptJson({ path: '</script>&\u2029' }), String.raw`{"path":"\u003c/script\u003e\u0026\u2029"}`);
  assert.equal(inlineScript('a("</script>");b("</SCRIPT >")'), String.raw`a("<\/script>");b("<\/SCRIPT >")`);
});

test('every file carries what its window and info card need, SonarQube data passed through', () => {
  const model = githubModel();
  const data = cityData(model, 60);

  assert.equal(data.files.length, model.total);
  assert.equal(data.headline, 'Overnight, the crew lit 3 of 7 lamps.');
  // The breakout's slash makes it a folder of its own.
  assert.deepEqual(data.districts.slice(0, 2), [
    { name: 'The Workshops', path: 'source/internal' },
    { name: 'The Old Town', path: 'source' },
  ]);
  assert.equal(data.files.at(-1)?.district, 2);
  assert.equal(data.offsetText, 'UTC+01:00');
  for (const file of data.files) {
    for (const key of ['path', 'district', 'status', 'statusText', 'attempts', 'sabotage', 'lessonsUsed', 'finishedText', 'durationText', 'sonar', 'sonarText', 'findings', 'held', 'commitUrl'] as const) {
      assert.ok(key in file, `${file.path} has ${key}`);
    }
  }
  const [curry, isArray, add, adjust, zip, map] = data.files;
  assert.deepEqual(curry.sonar, model.files[0].sonar);
  assert.equal(curry.sonarText, '1 finding left after 1 fix attempt');
  assert.deepEqual(curry.findings, ['typescript:S1854 at line 3: Remove this useless assignment.']);
  assert.equal(curry.sabotage, 'survived');
  assert.equal(curry.finishedText, '01:10');
  assert.equal(curry.durationText, '5 min 0s');
  assert.equal(curry.commitUrl, 'https://github.com/ramda/ramda/commit/abc1234def');
  assert.equal(curry.district, 0);
  assert.equal(isArray.sonar, null);
  assert.equal(isArray.sonarText, 'not checked');
  assert.equal(isArray.commitUrl, null);
  assert.deepEqual(add.held, { check: 'saboteur', detail: 'Counterexample: [NaN]', patch: null });
  assert.equal(add.statusText, 'held for a human');
  assert.deepEqual(adjust.held, { check: 'test', detail: 'expected 2', patch: null });
  assert.equal(zip.statusText, 'not reached');
  assert.equal(zip.finishedText, null);
  assert.equal(map.status, 'in_progress');
  assert.equal(map.startedAt, 7_200_000);
  assert.equal(map.district, 1);
});

test("a lit window's card says whether the file is merged into the main branch or waits in the pull request, and why", () => {
  const data = cityData(buildReport(sampleInputs({ ledger: promotionLedger() })), 0);
  const [curry, isArray, add, , zip] = data.files;
  assert.equal(curry.mergeText, 'Merged into master');
  assert.equal(isArray.mergeText, 'Waiting in the pull request: source/internal/_isArray.ts has 1 SonarQube finding (left for a human)');
  assert.equal(add.mergeText, null);
  assert.equal(zip.mergeText, null);
  assert.ok(cityData(buildReport(sampleInputs()), 0).files.every((file) => file.mergeText === null));
  assert.ok(clientBundle().includes('Main branch'));
});

test('commit links go to GitHub only, and only for something that looks like a commit', () => {
  assert.equal(commitUrl('ramda/ramda', 'abc1234'), 'https://github.com/ramda/ramda/commit/abc1234');
  assert.equal(commitUrl(undefined, 'abc1234'), null);
  assert.equal(commitUrl('ramda/ramda', undefined), null);
  assert.equal(commitUrl('ramda/ramda', 'abc'), null);
  assert.equal(commitUrl('ramda/ramda', 'javascript:alert(1)'), null);
  const withoutGithub = cityData(buildReport(sampleInputs()), 0);
  assert.ok(withoutGithub.files.every((file) => file.commitUrl === null));
});

test('SonarQube in words, for every status', () => {
  const finding = { rule: 'r', severity: 'MAJOR', message: 'm' };
  assert.equal(sonarStatusText(undefined), 'not checked');
  assert.equal(sonarStatusText({ status: 'clean', issues: [], fixed: [], fixAttempts: 0 }), 'clean');
  assert.equal(sonarStatusText({ status: 'fixed', issues: [], fixed: [finding, finding], fixAttempts: 1 }), '2 findings fixed overnight');
  assert.equal(sonarStatusText({ status: 'issues', issues: [finding], fixed: [], fixAttempts: 2 }), '1 finding left after 2 fix attempts');
  assert.equal(sonarStatusText({ status: 'unanalyzed', issues: [], fixed: [], fixAttempts: 0 }), 'not analyzed in time');
});

test('the replay shows each file as it was at that moment of the night', () => {
  const file = { status: 'lit' as const, startedAt: 1000, finishedAt: 5000 };
  assert.deepEqual(
    [0, 1000, 4999, 5000, 9000].map((t) => statusAt(file, t)),
    ['pending', 'in_progress', 'in_progress', 'lit', 'lit'],
  );
  assert.equal(statusAt({ status: 'held', startedAt: null, finishedAt: 300 }, 400), 'held');
  assert.equal(statusAt({ status: 'held', startedAt: null, finishedAt: 300 }, 200), 'pending');
  assert.equal(statusAt({ status: 'in_progress', startedAt: 100, finishedAt: 50 }, 200), 'in_progress');
  assert.equal(statusAt({ status: 'pending', startedAt: 100, finishedAt: 200 }, 300), 'pending');
  assert.equal(clockAt(Date.parse(at('00:00:00')), 90, 3_600_000), '02:30');
});

test('the page carries the bundled 3D city, its data, the Dashboard button and the 2D map to fall back on', () => {
  const html = renderHtml(githubModel(), { utcOffsetMinutes: 60 });

  // The bundle: three.js and the page's own code, inline, in the page's one plain script element.
  const script = html.slice(html.lastIndexOf('<script>') + '<script>'.length, html.lastIndexOf('</script>'));
  assert.equal(script, clientBundle());
  assert.ok(script.length > 200_000, `${script.length} bytes`);
  for (const marker of ['mode-3d', 'city-data', 'WebGLRenderer', 'webgl2']) {
    assert.ok(script.includes(marker), marker);
  }
  assert.equal(html.split('<script>').length - 1, 1);
  assert.equal(embedded(html).files.length, 7);

  assert.ok(html.includes('<button type="button" id="open-dashboard" class="pill-button primary" aria-controls="dashboard" aria-expanded="false">Dashboard</button>'));
  assert.ok(html.includes('<div id="dashboard" class="dashboard">'));
  assert.ok(html.includes('<div id="stage" class="stage" hidden>'));
  assert.ok(html.includes('<p class="stage-headline">Overnight, the crew lit 3 of 7 lamps.</p>'));
  assert.ok(html.includes('Drag to look around, click a building, click a window'));
  for (const label of ['lit', 'held for a human', 'in progress', 'deferred', 'not reached', 'survived the Saboteur', 'SonarQube finding']) {
    assert.ok(html.includes(`</i>${label}</li>`), label);
  }
  // The 2D map and the whole dashboard are in the page as it is, for a browser without WebGL.
  assert.ok(html.indexOf('<svg id="city"') < html.indexOf('<main>'));
  assert.ok(html.includes('<section id="lessons" class="block">'));
});

test('the only links out of the page are commits on GitHub', () => {
  const html = renderHtml(githubModel());
  const urls = externalUrls(html);
  assert.deepEqual(urls.sort(), ['https://github.com/ramda/ramda/commit/abc1234def', 'https://github.com/ramda/ramda/commit/fedcba9876543']);
  assert.doesNotMatch(html, /\b(?:src|href)\s*=\s*["']/i);
});

test('rendering again reuses the bundle built the first time', () => {
  renderHtml(githubModel());
  const builds = clientBundleBuilds();
  const first = clientBundle();
  renderHtml(buildReport(sampleInputs()));
  assert.equal(clientBundleBuilds(), builds);
  assert.equal(builds, 1);
  assert.equal(clientBundle(), first);
});
