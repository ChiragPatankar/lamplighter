import type { CityData } from '../city-data.ts';
import { city2dView } from './city2d.ts';
import type { City3d } from './city3d.ts';
import { startCity3d } from './city3d.ts';
import { setupDashboard } from './dashboard.ts';
import { byId } from './dom.ts';
import { type Replay, setupReplay } from './replay.ts';

function readData(): CityData | undefined {
  const text = byId('city-data')?.textContent;
  if (!text) {
    return undefined;
  }
  try {
    return JSON.parse(text) as CityData;
  } catch {
    return undefined;
  }
}

/** True when this browser can draw WebGL 2, which three.js needs. */
function hasWebGl(): boolean {
  try {
    const context = document.createElement('canvas').getContext('webgl2');
    context?.getExtension('WEBGL_lose_context')?.loseContext();
    return context !== null;
  } catch {
    return false;
  }
}

/** Shows the stage and builds the 3D city on it; undefined, with the page as it was, when that fails. */
function show3d(data: CityData): City3d | undefined {
  const stage = byId('stage');
  if (!stage || !hasWebGl()) {
    return undefined;
  }
  const root = document.documentElement;
  root.classList.add('mode-3d');
  stage.hidden = false;
  try {
    const city = startCity3d(stage, data);
    const replay = document.querySelector('.replay');
    if (replay) {
      stage.append(replay);
    }
    return city;
  } catch {
    // WebGL started but the city could not be built on it: the 2D map is still a fine city.
    root.classList.remove('mode-3d');
    stage.hidden = true;
    stage.querySelector('canvas')?.remove();
    return undefined;
  }
}

/** The Gazette sits next to the page: its links get their target here, so the page itself names no file to load. */
function linkGazette(): void {
  for (const link of document.querySelectorAll<HTMLAnchorElement>('a[data-gazette]')) {
    link.href = link.dataset.gazette ?? '';
  }
}

/** The overview's "Replay the night" button, and #replay in the URL, start the replay; the deep link once `ready`. */
function replayEntry(replay: Replay | undefined, ready: (then: () => void) => void): void {
  if (!replay) {
    return;
  }
  byId<HTMLButtonElement>('replay-night')?.addEventListener('click', () => replay.start());
  if (location.hash === '#replay') {
    ready(() => replay.start());
  }
}

function main(): void {
  linkGazette();
  const data = readData();
  if (!data) {
    return;
  }
  const city = show3d(data);
  if (!city) {
    const map = city2dView(data);
    if (map) {
      replayEntry(setupReplay(data, map), (then) => then());
    }
    return;
  }
  // Nothing to draw while the dashboard covers the city.
  const dashboard = setupDashboard((open) => city.setCovered(open));
  replayEntry(setupReplay(data, city), (then) => city.whenSettled(then));
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') {
      return;
    }
    if (dashboard?.isOpen()) {
      dashboard.close();
    } else {
      city.escape();
    }
  });
}

main();
