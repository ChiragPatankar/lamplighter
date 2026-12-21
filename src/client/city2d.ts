import { type CityData, type CityStatus, statusAt } from '../city-data.ts';
import type { ReplayView } from './replay.ts';

/**
 * The 2D map, for browsers without WebGL. A building's class changes only when its status does, and windows switch
 * without a transition, so a lit window is the same full amber mid-replay as at the end. A power cut darkens it all.
 */
export function city2dView(data: CityData): ReplayView | undefined {
  const city = document.getElementById('city');
  if (!city) {
    return undefined;
  }
  const buildings = [...city.querySelectorAll<SVGGElement>('.bldg')].flatMap((element) => {
    const file = data.files[Number(element.dataset.file)];
    return file ? [{ element, file }] : [];
  });
  const shown = new Map<SVGGElement, CityStatus>(buildings.map(({ element, file }) => [element, file.status]));
  return {
    power(level) {
      // A power cut: every window and lamp of the map goes dark until the crew is back.
      city.classList.toggle('blackout', level < 0.5);
    },
    show(t, final) {
      let lit = 0;
      for (const { element, file } of buildings) {
        const status = final ? file.status : statusAt(file, t);
        if (shown.get(element) !== status) {
          shown.set(element, status);
          element.setAttribute('class', `bldg st-${status}`);
        }
        lit += status === 'lit' ? 1 : 0;
      }
      return lit;
    },
  };
}
