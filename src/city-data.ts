/**
 * The data the Morning Ledger embeds for its night city, shared by the renderer (which writes it) and the browser
 * code (which reads it). Pure: no Node and no DOM, so both sides compile it.
 */

export type CityStatus = 'pending' | 'in_progress' | 'lit' | 'held' | 'deferred';

export type CitySonarStatus = 'clean' | 'issues' | 'fixed' | 'unanalyzed';

export interface CitySonarFinding {
  rule: string;
  severity: string;
  line?: number;
  message: string;
}

/** What SonarQube said about a lit file, as the ledger has it. */
export interface CitySonar {
  status: CitySonarStatus;
  issues: CitySonarFinding[];
  fixed: CitySonarFinding[];
  fixAttempts: number;
}

/** One file: one window in the city. Words are written by the renderer, so the page only shows them. */
export interface CityFile {
  path: string;
  /** Index into `CityData.districts`. */
  district: number;
  status: CityStatus;
  /** The status in plain words, e.g. "held for a human". */
  statusText: string;
  attempts: number;
  lines: number;
  sabotage: 'survived' | 'broken' | 'unchallenged' | null;
  lessonsUsed: number;
  /** Milliseconds since the night started; null when unknown. */
  startedAt: number | null;
  finishedAt: number | null;
  /** When it finished, as a wall-clock time at the page's UTC offset, e.g. "02:14". */
  finishedText: string | null;
  durationMs: number | null;
  /** e.g. "3 min 5s", or "no time recorded". */
  durationText: string;
  /** The ledger's SonarQube record, passed through; null when the Watch never checked the file. */
  sonar: CitySonar | null;
  /** e.g. "clean", "1 open finding", or "not checked". */
  sonarText: string;
  /** The open findings, one line each. */
  findings: string[];
  /** "Merged into master" or "Waiting in the pull request: <reason>"; null when the file was not pushed. */
  mergeText: string | null;
  /** Why a held file was held, and Tirion's last attempt at it when one was kept. */
  held: { check: string; detail: string; patch: CityPatch | null } | null;
  commit: string | null;
  /** The migration commit on GitHub, when both the repo and the commit are known. */
  commitUrl: string | null;
}

/** A held file's last attempt, as a patch: shown as text only, never as markup. */
export interface CityPatch {
  /** The patch's file name. */
  name: string;
  /** The patch file, relative to the page. */
  href: string;
  /** e.g. "git apply ../lamplighter/runs/patches/source__add.js.patch". */
  command: string;
  /** Where to run the command, relative to Lamplighter, e.g. "../ramda". */
  where: string;
  /** The diff, cut short past a limit. */
  diff: string;
}

export interface CityDistrict {
  name: string;
  /** The folder, e.g. "source/internal". */
  path: string;
}

export type CityMomentKind = 'shift' | 'power_cut' | 'sonar' | 'merge' | 'held' | 'break';

/** One moment of the night, for the replay's caption line. */
export interface CityMoment {
  /** Milliseconds since the night started. */
  at: number;
  kind: CityMomentKind;
  /** The caption, clock first, e.g. "02:41 · SonarQube passed batches 3–4 — merged 16 files into master". */
  caption: string;
  /** The file it is about (an index into `CityData.files`), or null. */
  file: number | null;
}

/** A restart from the log: the city goes dark at `at` (ms since the night started); the crew was back at `back`. */
export interface CityPowerCut {
  at: number;
  back: number;
  caption: string;
}

export interface CityData {
  headline: string;
  repoName: string;
  /** The night's start, in ms since the epoch. */
  start: number;
  /** The night's length in ms. */
  span: number;
  /** The page's UTC offset in minutes, and in words. */
  offset: number;
  offsetText: string;
  districts: CityDistrict[];
  files: CityFile[];
  /** The night's moments, oldest first, from the log and the ledger. */
  moments: CityMoment[];
  /** Every restart, oldest first. */
  powerCuts: CityPowerCut[];
}

export const STATUS_LABELS: Readonly<Record<CityStatus, string>> = {
  pending: 'not reached',
  in_progress: 'in progress',
  lit: 'lit',
  held: 'held for a human',
  deferred: 'deferred',
};

type Timed = Pick<CityFile, 'status' | 'startedAt' | 'finishedAt'>;

/** What a file's window shows `t` ms into the night, during a replay. */
export function statusAt(file: Timed, t: number): CityStatus {
  if (file.status === 'pending') {
    return 'pending';
  }
  if (file.status !== 'in_progress' && file.finishedAt !== null && t >= file.finishedAt) {
    return file.status;
  }
  if (file.startedAt !== null && t >= file.startedAt) {
    return 'in_progress';
  }
  return 'pending';
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** The wall-clock time `t` ms into a night that started at `start`, at a UTC offset in minutes, e.g. "01:42". */
export function clockAt(start: number, offsetMinutes: number, t: number): string {
  const at = new Date(start + t + offsetMinutes * 60_000);
  return `${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())}`;
}
