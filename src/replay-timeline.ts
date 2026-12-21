/**
 * The replay's clock: the whole night squeezed into 24 to 30 seconds, with a hold of about 1.5 s at every power cut,
 * when the night's time stands still and the city goes dark. Pure: no Node and no DOM, so the renderer (the scrubber's
 * ticks) and the browser (the replay) share it.
 */

/** Replay time for the night itself, without power cuts. */
export const REPLAY_RUN_MS = 24_000;
/** The night never runs faster than this, however many power cuts it had. */
export const MIN_RUN_MS = 18_000;
/** The whole replay, holds included, is never longer than this. */
export const MAX_REPLAY_MS = 30_000;
/** How long the city stays dark at a power cut, in replay time. */
export const BLACKOUT_MS = 1_500;
/** The lights' brightness while the power is out. */
export const DARK = 0.04;

export interface ReplayTimeline {
  /** The night's length, in ms (at least 1). */
  span: number;
  /** Replay ms in which the night moves. */
  run: number;
  /** Replay ms each power cut holds. */
  hold: number;
  /** Each power cut's time into the night, in ms, earliest first. */
  cuts: readonly number[];
  /** The whole replay, in ms. */
  total: number;
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/** The replay of a night `span` ms long with power cuts at `cuts` ms into it. */
export function replayTimeline(span: number, cuts: readonly number[]): ReplayTimeline {
  const night = Math.max(1, span);
  const sorted = cuts.map((t) => clamp(t, 0, night)).sort((a, b) => a - b);
  const count = sorted.length;
  const hold = count === 0 ? 0 : Math.min(BLACKOUT_MS, (MAX_REPLAY_MS - MIN_RUN_MS) / count);
  const run = Math.max(MIN_RUN_MS, Math.min(REPLAY_RUN_MS, MAX_REPLAY_MS - hold * count));
  return { span: night, run, hold, cuts: sorted, total: run + hold * count };
}

/** When the hold of power cut `index` starts, in replay ms. */
function holdStart(timeline: ReplayTimeline, index: number): number {
  return (timeline.cuts[index] / timeline.span) * timeline.run + index * timeline.hold;
}

/** When the replay reaches `t` ms into the night; at a power cut, when its hold starts. */
export function replayAt(timeline: ReplayTimeline, t: number): number {
  const at = clamp(t, 0, timeline.span);
  let before = 0;
  while (before < timeline.cuts.length && timeline.cuts[before] < at) {
    before += 1;
  }
  return (at / timeline.span) * timeline.run + before * timeline.hold;
}

/** How far into the night the replay is at `ms`; it stands still during a power cut's hold. */
export function nightAt(timeline: ReplayTimeline, ms: number): number {
  let moving = Math.max(0, ms);
  for (let index = 0; index < timeline.cuts.length; index += 1) {
    const start = holdStart(timeline, index);
    if (ms < start) {
      break;
    }
    if (ms < start + timeline.hold) {
      return timeline.cuts[index];
    }
    moving -= timeline.hold;
  }
  return Math.min(timeline.span, (moving / timeline.run) * timeline.span);
}

/** The power cut whose blackout the replay is in at `ms`, or -1. */
export function blackoutAt(timeline: ReplayTimeline, ms: number): number {
  for (let index = 0; index < timeline.cuts.length; index += 1) {
    const start = holdStart(timeline, index);
    if (ms >= start && ms < start + timeline.hold) {
      return index;
    }
  }
  return -1;
}

/** Every blackout as [start, end) in replay ms. */
export function blackoutWindows(timeline: ReplayTimeline): Array<[number, number]> {
  return timeline.cuts.map((_, index) => {
    const start = holdStart(timeline, index);
    return [start, start + timeline.hold];
  });
}

/** How bright the city's lights are at `ms`: 1, or during a blackout a flicker, then dark, then back on. */
export function powerAt(timeline: ReplayTimeline, ms: number): number {
  const index = blackoutAt(timeline, ms);
  if (index === -1) {
    return 1;
  }
  const progress = (ms - holdStart(timeline, index)) / timeline.hold;
  if (progress < 0.16) {
    return Math.floor(progress * 50) % 2 === 0 ? 0.5 : 0.1;
  }
  if (progress < 0.88) {
    return DARK;
  }
  return DARK + ((progress - 0.88) / 0.12) * (1 - DARK);
}
