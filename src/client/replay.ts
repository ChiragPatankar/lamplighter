import { type CityData, clockAt } from '../city-data.ts';
import { nightAt, powerAt, replayAt, replayTimeline } from '../replay-timeline.ts';
import { byId } from './dom.ts';

/** A picture of the city the replay can move through time. */
export interface ReplayView {
  /** Shows the city `t` ms into the night, or as the night ended; returns how many windows are lit. */
  show(t: number, final: boolean): number;
  /** Told when the replay starts and stops playing. */
  playing?(on: boolean): void;
  /** The sky `share` of the way through the night, from night to first light. */
  dawn?(share: number | null): void;
  /** The city's lights at `level`: 1 normally, near 0 during a power cut. */
  power?(level: number): void;
}

export interface Replay {
  /** Plays the night from the start (or from where the slider is), as the play button does. */
  start(): void;
}

const STEPS = 1000;
/** How long a caption stays, in replay time. */
const CAPTION_MS = 3500;

/**
 * "Replay the night": windows light up in the order and at the (compressed) times the files finished, with the clock
 * and the lit count following along, the sky moving from night to first light, the city going dark at every power
 * cut, and a caption for each of the night's moments. The slider scrubs through it.
 */
export function setupReplay(data: CityData, view: ReplayView): Replay | undefined {
  const controls = document.querySelector<HTMLElement>('.replay');
  const button = byId<HTMLButtonElement>('play');
  const scrub = byId<HTMLInputElement>('scrub');
  const clock = byId('clock');
  const tally = byId('tally');
  if (!controls || !button || !scrub || !clock || !tally) {
    return undefined;
  }
  const caption = byId('caption');
  const span = Math.max(1, data.span);
  const timeline = replayTimeline(span, data.powerCuts.map((cut) => cut.at));
  // When each caption comes up, in replay time; computed once, so a frame only compares numbers.
  const momentAt = data.moments.map((moment) => replayAt(timeline, moment.at));
  let frame = 0;
  let playedFrom = 0;
  let shownCaption = -1;
  let level = 1;
  let hideTimer = 0;

  const setCaption = (index: number) => {
    if (index === shownCaption || !caption) {
      return;
    }
    shownCaption = index;
    caption.hidden = index < 0;
    caption.textContent = index < 0 ? '' : data.moments[index].caption;
    caption.dataset.kind = index < 0 ? '' : data.moments[index].kind;
  };
  /** The newest moment the replay has passed in the last few seconds, or -1: one caption at a time. */
  const captionAt = (ms: number) => {
    let newest = -1;
    for (let index = 0; index < momentAt.length && momentAt[index] <= ms; index += 1) {
      if (ms - momentAt[index] < CAPTION_MS) {
        newest = index;
      }
    }
    return newest;
  };
  const setPower = (next: number) => {
    if (next !== level) {
      level = next;
      view.power?.(next);
    }
  };
  const show = (ms: number) => {
    const final = ms >= timeline.total;
    const t = final ? span : nightAt(timeline, ms);
    const lit = view.show(t, final);
    clock.textContent = clockAt(data.start, data.offset, t);
    tally.textContent = lit.toLocaleString('en-US');
    setPower(final ? 1 : powerAt(timeline, ms));
    view.dawn?.(t / span);
    setCaption(captionAt(Math.min(ms, timeline.total)));
  };
  const stop = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    controls.classList.remove('playing');
    view.playing?.(false);
  };
  const tick = (now: number) => {
    const ms = Math.min(timeline.total, now - playedFrom);
    scrub.value = String(Math.round((ms / timeline.total) * STEPS));
    show(ms);
    if (ms < timeline.total) {
      frame = requestAnimationFrame(tick);
    } else {
      stop();
      // The last caption stays its few seconds, then the city is quiet.
      hideTimer = globalThis.setTimeout(() => setCaption(-1), CAPTION_MS);
    }
  };
  const start = () => {
    if (frame) {
      return;
    }
    clearTimeout(hideTimer);
    const value = Number(scrub.value);
    const share = value >= STEPS ? 0 : value / STEPS;
    playedFrom = performance.now() - share * timeline.total;
    controls.classList.add('playing');
    view.playing?.(true);
    frame = requestAnimationFrame(tick);
  };

  button.addEventListener('click', () => {
    if (frame) {
      stop();
    } else {
      start();
    }
  });
  scrub.addEventListener('input', () => {
    stop();
    clearTimeout(hideTimer);
    show((Number(scrub.value) / STEPS) * timeline.total);
  });
  return { start };
}
