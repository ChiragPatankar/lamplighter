import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newSky, rgb, skyAt } from '../src/dawn.ts';
import { downtimeText, powerCutText, powerCuts, restartsText, settleTally, stepText } from '../src/night-moments.ts';
import { CREW_STEPS } from '../src/workflow.ts';
import { buildReport, type ReportInputs } from '../src/report.ts';
import { cityData } from '../src/render-city3d.ts';
import { renderHtml } from '../src/render-html.ts';
import {
  BLACKOUT_MS,
  blackoutAt,
  blackoutWindows,
  DARK,
  MAX_REPLAY_MS,
  nightAt,
  powerAt,
  REPLAY_RUN_MS,
  replayAt,
  replayTimeline,
} from '../src/replay-timeline.ts';
import { at, promotionLedger, PROMOTION_FINDING, SAMPLE_EVENTS, sampleInputs } from './report-fixtures.ts';

const SECOND = { rule: 'typescript:S4325', severity: 'MINOR', line: 7, message: 'This assertion is unnecessary.' };

/**
 * The sample night with the SonarQube Watch's batches and two restarts: a SIGTERM at 00:30 (back at 00:31, resuming
 * _isArray at inspect, a leftover Tirion stopped) and a kill after 01:10 (back at 01:11). Batch 1 (_curry1) had two
 * findings Tirion fixed and was merged; batch 2 (_isArray) has one finding still open.
 */
function storyInputs(): ReportInputs {
  const ledger = promotionLedger();
  ledger.files[0].sonar = { status: 'fixed', issues: [], fixed: [PROMOTION_FINDING, SECOND], fixAttempts: 1, checkedAt: at('00:40:00') };
  const events = [
    ...SAMPLE_EVENTS,
    { at: at('00:39:00'), agent: 'sonar', event: 'batch_analyzed', batch: 1, clean: 0, fixed: 0, issues: 1, findings: 2 },
    { at: at('00:41:00'), agent: 'sonar', event: 'batch_merged', batches: [1], sha: 'abc1234def', branch: 'master', files: 1, paths: ['source/internal/_curry1.ts'] },
    { at: at('01:11:00'), agent: 'crew', event: 'resume', resumedCount: 2, counts: { lit: 1, held: 0 } },
    { at: at('01:11:02'), agent: 'crew', event: 'resume_file', path: 'source/add.js', completed: ['input'], next: ['lamplight'] },
    { at: at('01:30:00'), agent: 'sonar', event: 'batch_analyzed', batch: 2, clean: 0, fixed: 0, issues: 1, findings: 1 },
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return sampleInputs({ ledger, events });
}

test('every restart in the log is a stop or a power cut, at the real times the crew stopped and came back', () => {
  const model = buildReport(storyInputs());

  assert.deepEqual(model.powerCuts, [
    {
      at: at('00:30:00'),
      backAt: at('00:31:00'),
      downMs: 60_000,
      how: 'interrupted',
      // Stopped by a signal, but a leftover Tirion was still running: the shutdown did not finish, so a power cut.
      kind: 'power_cut',
      signal: 'SIGTERM',
      staleTirion: true,
      resumed: { path: 'source/internal/_isArray.js', step: 'inspect' },
    },
    // Killed without a word: the cut is the last sign of life before the restart.
    {
      at: at('01:10:00'),
      backAt: at('01:11:00'),
      downMs: 60_000,
      how: 'killed',
      kind: 'power_cut',
      staleTirion: false,
      resumed: { path: 'source/add.js', step: 'lamplight' },
    },
  ]);
  assert.deepEqual([downtimeText(40_000), downtimeText(60_000), downtimeText(12 * 60_000), downtimeText(125 * 60_000)], ['40 s', '1 min', '12 min', '2 h 5 min']);
});

test("the replay's captions tell the night's moments from the log and the ledger, clock first, at most one each", () => {
  const data = cityData(buildReport(storyInputs()), 60);

  assert.deepEqual(
    data.moments.map((moment) => [moment.kind, moment.caption]),
    [
      ['shift', '01:00 · the night began: 6 files planned'],
      [
        'power_cut',
        '01:30 · Power cut (SIGTERM, but the shutdown did not finish) — the crew was back within 1 min, resuming source/internal/_isArray.js while the Inspector was checking it, after stopping a leftover Tirion',
      ],
      ['sonar', '01:39 · SonarQube found 2 issues in batch 1 — Tirion fixed both'],
      ['merge', '01:41 · SonarQube passed batch 1 — merged 1 file into master'],
      ['break', '02:05 · provider limit on source/add.js — the crew took a 10 minute break'],
      ['power_cut', '02:10 · Power cut (no clean shutdown in the log) — the crew was back within 1 min, resuming source/add.js while Tirion was migrating it'],
      ['sonar', '02:30 · SonarQube found 1 issue in batch 2 — still open'],
      ['held', '02:40 · source/add.js held after 2 attempts: the Saboteur found a difference'],
      ['held', '02:50 · source/adjust.js held after 2 attempts: test failed'],
    ],
  );
  const add = data.files.findIndex((file) => file.path === 'source/add.js');
  assert.equal(data.moments.find((moment) => moment.kind === 'held')?.file, add);
  assert.ok(data.moments.every((moment, index) => index === 0 || moment.at >= data.moments[index - 1].at));
  assert.deepEqual(
    data.powerCuts.map((cut) => [cut.at, cut.back]),
    [
      [30 * 60_000, 31 * 60_000],
      [70 * 60_000, 71 * 60_000],
    ],
  );
  assert.ok(data.powerCuts[1].caption.startsWith('02:10 · Power cut (no clean shutdown in the log) — '));
});

test('settles are moments: the replay tells when the crew paused to settle, and the end of the shift counts them', () => {
  const settled = { agent: 'sonar', event: 'settle_ended', outcome: 'merged', branch: 'master' };
  const events = [
    ...SAMPLE_EVENTS,
    { at: at('01:14:00'), agent: 'sonar', event: 'settle_started', batches: [3, 4, 5], reason: 'master is 3 batches behind' },
    { ...settled, at: at('01:20:00'), batches: [3, 4, 5, 6], files: 40, minutes: 6, startedAt: at('01:14:00') },
    { ...settled, at: at('01:58:00'), outcome: 'deadline', batches: [], files: 0, minutes: 30, startedAt: at('01:28:00') },
    { at: at('02:18:00'), agent: 'crew', event: 'shift_end', processed: 3, stopReason: 'hours up', counts: { lit: 2, held: 2 } },
  ];

  const captions = cityData(buildReport(sampleInputs({ events })), 60).moments.map((moment) => moment.caption);

  assert.ok(captions.includes('02:20 · The crew paused to settle: 40 files reached master'), captions.join('\n'));
  assert.ok(captions.includes('02:58 · The crew paused to settle for 30 min; master still waits'), captions.join('\n'));
  assert.ok(captions.includes('03:18 · the shift ended (hours up): 2 lit, 2 held; 2 settles merged 40 files'), captions.join('\n'));
  assert.deepEqual(settleTally(events), { settles: 2, files: 40 });
  // A later shift counts only its own settles.
  const next = { at: at('05:00:00'), agent: 'crew', event: 'shift_end', stopReason: 'all files done' };
  assert.deepEqual(settleTally([...events, next], next), { settles: 0, files: 0 });
});

test('a clean stop after a signal is a Stop, not a power cut; the blackout plays for both, and the caption says which', () => {
  const events = [
    { at: at('00:30:00'), agent: 'crew', event: 'interrupted', signal: 'SIGINT' },
    { at: at('00:30:40'), agent: 'crew', event: 'resume', resumedCount: 1 },
    { at: at('00:30:45'), agent: 'crew', event: 'resume_file', path: 'source/call.js', completed: ['input'], next: ['lamplight'] },
    { at: at('01:00:00'), agent: 'lamplighter', event: 'lamplight', path: 'source/call.js', outcome: 'done' },
    { at: at('01:05:00'), agent: 'crew', event: 'resume', resumedCount: 2 },
    { at: at('01:05:03'), agent: 'crew', event: 'resume_file', path: 'source/x.js', completed: ['input', 'lamplight', 'inspect'], next: ['sabotage'] },
  ];
  const cuts = powerCuts(events);

  assert.deepEqual(
    cuts.map((cut) => cut.kind),
    ['stop', 'power_cut'],
  );
  assert.equal(powerCutText(cuts[0]), 'Stopped (SIGINT, shut down cleanly) — the crew was back 40 s later, resuming source/call.js while Tirion was migrating it');
  assert.equal(
    powerCutText(cuts[1]),
    'Power cut (no clean shutdown in the log) — the crew was back within 5 min, resuming source/x.js while the Saboteur was testing it',
  );
  for (const cut of cuts) {
    assert.equal(powerCutText(cut).toLowerCase().includes('power cut — power cut'), false);
    assert.equal(powerCutText(cut).includes('at step'), false);
  }
  assert.equal(restartsText(cuts), '1 power cut and 1 stop');
  assert.equal(restartsText([]), 'no restarts');

  const data = cityData(buildReport(sampleInputs({ events })), 0);
  assert.equal(data.powerCuts.length, 2, 'a blackout for each');
  assert.ok(data.powerCuts[0].caption.startsWith('00:30 · Stopped (SIGINT, shut down cleanly)'));
  assert.ok(data.powerCuts[1].caption.startsWith('01:00 · Power cut (no clean shutdown in the log)'));
});

test("every step of the crew's workflow is told in plain words; an unknown one keeps its name", () => {
  assert.deepEqual(
    CREW_STEPS.map(stepText),
    ['while Tirion was migrating it', 'while the Inspector was checking it', 'while the Saboteur was testing it', 'while the Night Clerk was recording it'],
  );
  assert.equal(stepText('final'), 'at step final');
  assert.equal(stepText('toString'), 'at step toString');
});

test('each power cut is a blackout of about 1.5 s of replay time at its moment, and the replay stays 20 to 30 s long', () => {
  const span = 135 * 60_000;
  const timeline = replayTimeline(span, [70 * 60_000, 30 * 60_000]);

  assert.deepEqual(timeline.cuts, [30 * 60_000, 70 * 60_000]);
  assert.equal(timeline.hold, BLACKOUT_MS);
  assert.equal(timeline.total, REPLAY_RUN_MS + 2 * BLACKOUT_MS);
  const windows = blackoutWindows(timeline);
  const first = (30 / 135) * REPLAY_RUN_MS;
  const second = (70 / 135) * REPLAY_RUN_MS + BLACKOUT_MS;
  assert.deepEqual(windows, [
    [first, first + BLACKOUT_MS],
    [second, second + BLACKOUT_MS],
  ]);
  // The night stands still while the city is dark, and goes on from there.
  assert.equal(nightAt(timeline, first + 700), 30 * 60_000);
  assert.equal(blackoutAt(timeline, first + 700), 0);
  assert.equal(powerAt(timeline, first + 700), DARK);
  assert.equal(powerAt(timeline, first - 1), 1);
  assert.equal(powerAt(timeline, first + BLACKOUT_MS), 1);
  assert.equal(blackoutAt(timeline, second + 10), 1);
  assert.ok(Math.abs(nightAt(timeline, first + BLACKOUT_MS) - 30 * 60_000) < 1);
  assert.equal(nightAt(timeline, timeline.total), span);
  assert.equal(replayAt(timeline, 30 * 60_000), first);
  assert.equal(replayAt(timeline, span), timeline.total);
  for (const ms of [0, 1000, first + 200, 15_000, second + 900, 26_000]) {
    assert.ok(Math.abs(replayAt(timeline, nightAt(timeline, ms)) - ms) <= BLACKOUT_MS, `${ms}`);
  }

  for (const cuts of [0, 1, 4, 8, 20, 200]) {
    const long = replayTimeline(8 * 3_600_000, Array.from({ length: cuts }, (_, index) => index * 60_000));
    assert.ok(long.total >= 20_000 && long.total <= MAX_REPLAY_MS, `${cuts} cuts: ${long.total} ms`);
    assert.ok(cuts > 8 || long.hold === (cuts === 0 ? 0 : BLACKOUT_MS), `${cuts} cuts: ${long.hold} ms hold`);
  }
  assert.equal(replayTimeline(0, []).total, REPLAY_RUN_MS);
});

test("the sky goes from the page's own night palette to first light, with a warm glow at the end", () => {
  const night = skyAt(0);
  assert.deepEqual(night.top, rgb(0x03050e));
  assert.deepEqual(night.middle, rgb(0x0a1130));
  assert.deepEqual(night.horizon, rgb(0x1b2249));
  assert.deepEqual(night.ground, rgb(0x080c1d));
  assert.deepEqual([night.glowStrength, night.stars, night.moon, night.hemisphereIntensity], [0, 1, 1, 2.4]);

  const midnight = skyAt(0.5);
  assert.equal(midnight.glowStrength, 0);
  assert.equal(midnight.stars, 1);
  for (const channel of [0, 1, 2]) {
    assert.ok(midnight.horizon[channel] >= night.horizon[channel] && midnight.horizon[channel] < night.horizon[channel] + 0.04);
  }
  assert.ok(midnight.top[2] < 0.1, 'still deep night at half way');

  const dawn = skyAt(1);
  assert.equal(dawn.glowStrength, 1);
  assert.ok(dawn.stars < 0.2);
  const [red, , blue] = dawn.horizon;
  assert.ok(red > blue, 'a warm horizon');
  assert.ok(dawn.glow[0] > 0.9 && dawn.glow[2] < 0.5, 'an orange glow');
  assert.ok(dawn.top[2] > night.top[2] * 3, 'the sky overhead lightens');

  // Out of range and reused: no new objects for the page's frame loop.
  const out = newSky();
  assert.equal(skyAt(2, out), out);
  assert.deepEqual(out, dawn);
  assert.deepEqual(skyAt(-1), night);
  assert.deepEqual(skyAt(Number.NaN), night);
});

test('the scrubber has a red tick at each power cut and a green one at each merge, and the overview a replay button', () => {
  const html = renderHtml(buildReport(storyInputs()));

  const ticks = [...html.matchAll(/<i class="tick tick-(cut|merge)" style="left:([\d.]+)%" title="([^"]*)"><\/i>/g)].map((match) => [match[1], match[3]]);
  assert.deepEqual(
    ticks.map(([kind]) => kind),
    ['cut', 'cut', 'merge'],
  );
  assert.ok(ticks[1][1].startsWith('01:10 · Power cut (no clean shutdown in the log) — the crew was back within 1 min'));
  assert.ok(ticks[2][1].startsWith('00:41 · SonarQube passed batch 1'));
  assert.ok(html.includes('<p id="caption" class="caption" aria-live="polite" hidden></p>'));
  assert.ok(html.includes('<button type="button" id="replay-night" class="pill-button">\u25b6 Replay the night</button>'));
  assert.ok(html.includes('<a class="stage-gazette" data-gazette="morning-gazette.html">Read the Gazette</a>'));
  assert.ok(html.includes('<a class="gazette-link" data-gazette="morning-gazette.html">Read the Lamplighter Gazette</a>'));
  // A quiet night has no ticks.
  assert.equal(renderHtml(buildReport(sampleInputs({ events: [] }))).includes('class="ticks"'), false);
});
