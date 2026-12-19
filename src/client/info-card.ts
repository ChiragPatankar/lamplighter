import type { CityData, CityFile, CityStatus } from '../city-data.ts';
import { baseName, element } from './dom.ts';

function finished(file: CityFile, data: CityData): string {
  return file.finishedText ? `${file.finishedText} (${data.offsetText})` : 'not finished';
}

function sonar(file: CityFile): HTMLElement {
  const value = element('dd', undefined, file.sonarText);
  if (file.findings.length > 0) {
    const list = element('ul');
    list.append(...file.findings.map((finding) => element('li', undefined, finding)));
    value.append(list);
  }
  return value;
}

function details(file: CityFile, data: CityData): HTMLElement {
  const list = element('dl');
  const add = (label: string, value: string | HTMLElement) => {
    list.append(element('dt', undefined, label), typeof value === 'string' ? element('dd', undefined, value) : value);
  };
  add('Attempts', String(file.attempts));
  add('Finished', finished(file, data));
  add('Took', file.durationText);
  add('Saboteur', file.sabotage ?? 'not attacked');
  add('SonarQube', sonar(file));
  add('Lessons used', String(file.lessonsUsed));
  add('District', data.districts[file.district]?.name ?? 'unknown');
  if (file.held) {
    add('Held because', `${file.held.check}: ${file.held.detail}`);
  }
  if (file.commit && !file.commitUrl) {
    add('Commit', file.commit.slice(0, 7));
  }
  return list;
}

function commitLink(file: CityFile): HTMLElement[] {
  if (!file.commitUrl || !file.commit) {
    return [];
  }
  const link = element('a', 'card-link', `Migration commit ${file.commit.slice(0, 7)} on GitHub`);
  link.href = file.commitUrl;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return [link];
}

/** Fills the side panel with one file's night: everything is set as text, so no file name can inject markup. */
export function showInfoCard(card: HTMLElement, data: CityData, index: number, shown: CityStatus, onClose: () => void): void {
  const file = data.files[index];
  const close = element('button', 'card-close', '×');
  close.type = 'button';
  close.setAttribute('aria-label', 'Close');
  close.addEventListener('click', onClose);
  const replaying = shown === file.status ? '' : ' (at the end of the night)';
  card.replaceChildren(
    close,
    element('h2', undefined, baseName(file.path)),
    element('p', 'card-path', file.path),
    element('span', `status-pill st-${file.status}`, `${file.statusText}${replaying}`),
    details(file, data),
    ...commitLink(file),
  );
  card.hidden = false;
}
