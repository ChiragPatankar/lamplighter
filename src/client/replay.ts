import { type CityData, clockAt } from '../city-data.ts';
import { byId } from './dom.ts';

/** A picture of the city the replay can move through time. */
export interface ReplayView {
  /** Shows the city `t` ms into the night, or as the night ended; returns how many windows are lit. */
  show(t: number, final: boolean): number;
  /** Told when the replay starts and stops playing. */
  playing?(on: boolean): void;
}

const REPLAY_MS = 20_000;
const STEPS = 1000;

/**
 * "Replay the night": windows light up in the order and at the (compressed) times the files finished, with the
 * clock and the lit count following along. The slider scrubs through the night.
 */
export function setupReplay(data: CityData, view: ReplayView): void {
  const controls = document.querySelector<HTMLElement>('.replay');
  const button = byId<HTMLButtonElement>('play');
  const scrub = byId<HTMLInputElement>('scrub');
  const clock = byId('clock');
  const tally = byId('tally');
  if (!controls || !button || !scrub || !clock || !tally) {
    return;
  }
  const span = Math.max(1, data.span);
  let frame = 0;
  let playedFrom = 0;

  const show = (share: number) => {
    const final = share >= 1;
    const lit = view.show(share * span, final);
    clock.textContent = clockAt(data.start, data.offset, final ? span : share * span);
    tally.textContent = lit.toLocaleString('en-US');
  };
  const stop = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    controls.classList.remove('playing');
    view.playing?.(false);
  };
  const tick = (now: number) => {
    const share = Math.min(1, (now - playedFrom) / REPLAY_MS);
    scrub.value = String(Math.round(share * STEPS));
    show(share);
    if (share < 1) {
      frame = requestAnimationFrame(tick);
    } else {
      stop();
    }
  };

  button.addEventListener('click', () => {
    if (frame) {
      stop();
      return;
    }
    const value = Number(scrub.value);
    const share = value >= STEPS ? 0 : value / STEPS;
    playedFrom = performance.now() - share * REPLAY_MS;
    controls.classList.add('playing');
    view.playing?.(true);
    frame = requestAnimationFrame(tick);
  });
  scrub.addEventListener('input', () => {
    stop();
    show(Number(scrub.value) / STEPS);
  });
}
