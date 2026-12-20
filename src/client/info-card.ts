import type { CityData, CityFile, CityPatch, CityStatus } from '../city-data.ts';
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
  if (file.mergeText) {
    add('Main branch', file.mergeText);
  }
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

/** Tirion's last attempt at a held file, collapsed until asked for: the diff and the command to pick it up. */
function lastAttempt(patch: CityPatch | null | undefined): HTMLElement[] {
  if (!patch) {
    return [];
  }
  const details = element('details', 'card-patch');
  const how = element('p', undefined, `To pick it up, run in ${patch.where}: `);
  how.append(element('code', undefined, patch.command));
  const link = element('a', undefined, patch.name);
  link.href = patch.href;
  const file = element('p', undefined, 'The patch file: ');
  file.append(link);
  details.append(element('summary', undefined, "Tirion's last attempt"), how, file, element('pre', undefined, patch.diff));
  return [details];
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
    ...lastAttempt(file.held?.patch),
    ...commitLink(file),
  );
  card.hidden = false;
}
