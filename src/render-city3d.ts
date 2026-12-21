import { buildSync } from 'esbuild';
import { fileURLToPath } from 'node:url';
import type { CityData, CityFile, CityMoment, CityPatch, CityPowerCut, CitySonar } from './city-data.ts';
import { powerCutText } from './night-moments.ts';
import {
  fileDurationText,
  fileStatusText,
  findingText,
  formatClock,
  formatOffset,
  type HeldFile,
  headline,
  patchCommand,
  plural,
  type ReportFile,
  type ReportModel,
  type ReportSonar,
  sonarNoteText,
} from './report.ts';

/** The page's script: the 3D city, its 2D fallback, the replay and the dashboard. */
const CLIENT_ENTRY = fileURLToPath(new URL('client/main.ts', import.meta.url));

let cachedBundle: string | undefined;
let builds = 0;

/** Makes script text safe inside a script element: nothing in it can close the element. */
export function inlineScript(js: string): string {
  return js.replaceAll(/<\/(script)/gi, String.raw`<\/$1`);
}

/**
 * The browser code as one minified script, bundled with three.js on first use and kept in memory, so writing the
 * ledger after every file stays fast.
 */
export function clientBundle(): string {
  if (cachedBundle === undefined) {
    const result = buildSync({
      entryPoints: [CLIENT_ENTRY],
      bundle: true,
      minify: true,
      format: 'iife',
      platform: 'browser',
      target: ['chrome100', 'edge100', 'firefox100', 'safari15'],
      legalComments: 'none',
      write: false,
      logLevel: 'silent',
    });
    builds += 1;
    cachedBundle = inlineScript(result.outputFiles[0].text.trimEnd());
  }
  return cachedBundle;
}

/** How many times the bundle was built in this process. */
export function clientBundleBuilds(): number {
  return builds;
}

/** JSON that is safe inside a script element: no markup characters, so no file path can close the element. */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('<', String.raw`\u003c`)
    .replaceAll('>', String.raw`\u003e`)
    .replaceAll('&', String.raw`\u0026`)
    .replaceAll('\u2028', String.raw`\u2028`)
    .replaceAll('\u2029', String.raw`\u2029`);
}

const COMMIT_SHA = /^[0-9a-f]{7,40}$/i;

/** The commit's page on GitHub, when the repo is on GitHub and the commit looks like a commit. */
export function commitUrl(github: string | undefined, commit: string | undefined): string | null {
  if (!github || !commit || !COMMIT_SHA.test(commit)) {
    return null;
  }
  return `https://github.com/${github}/commit/${commit}`;
}

/** What SonarQube said, in words: "clean", "2 findings fixed overnight", "1 finding left after 1 fix attempt". */
export function sonarStatusText(sonar: ReportSonar | undefined): string {
  switch (sonar?.status) {
    case undefined:
      return 'not checked';
    case 'clean':
      return 'clean';
    case 'fixed':
      return `${plural(sonar.fixed.length, 'finding')} fixed overnight`;
    case 'issues':
      return sonarNoteText({ path: '', issues: sonar.issues, fixAttempts: sonar.fixAttempts });
    default:
      return 'not analyzed in time';
  }
}

function citySonar(sonar: ReportSonar | undefined): CitySonar | null {
  return sonar ? { status: sonar.status, issues: sonar.issues, fixed: sonar.fixed, fixAttempts: sonar.fixAttempts } : null;
}

function cityPatch(held: HeldFile, repoLocation: string): CityPatch | null {
  const { patch } = held;
  return patch ? { name: patch.file, href: patch.href, command: patchCommand(patch), where: repoLocation, diff: patch.diff } : null;
}

function finishedText(file: ReportFile, start: number, offset: number): string | null {
  const done = file.status !== 'pending' && file.status !== 'in_progress';
  return done && file.finishedAt !== undefined ? formatClock(start + file.finishedAt, offset) : null;
}

function cityFile(model: ReportModel, file: ReportFile, district: number, offset: number): CityFile {
  const start = Date.parse(model.night.start);
  const held = model.held.find((entry) => entry.path === file.path);
  return {
    path: file.path,
    district,
    status: file.status,
    statusText: fileStatusText(file),
    attempts: file.attempts,
    lines: file.lines,
    sabotage: file.sabotage ?? null,
    lessonsUsed: file.lessonsUsed,
    startedAt: file.startedAt ?? null,
    finishedAt: file.finishedAt ?? null,
    finishedText: finishedText(file, start, offset),
    durationMs: file.durationMs ?? null,
    durationText: fileDurationText(file),
    sonar: citySonar(file.sonar),
    sonarText: sonarStatusText(file.sonar),
    findings: (file.sonar?.issues ?? []).map(findingText),
    mergeText: file.merge ?? null,
    held: file.status === 'held' && held ? { check: held.check, detail: held.detail, patch: cityPatch(held, model.repoLocation) } : null,
    commit: file.commit ?? null,
    commitUrl: commitUrl(model.repoGithub, file.commit),
  };
}

/** Milliseconds from the night's start to `iso`; never before the start. */
function sinceStart(model: ReportModel, iso: string): number {
  return Math.max(0, Date.parse(iso) - Date.parse(model.night.start));
}

/** "01:12 · power cut — …": a caption, its wall-clock time first. */
export function captionText(iso: string, text: string, utcOffsetMinutes: number): string {
  return `${formatClock(iso, utcOffsetMinutes)} · ${text}`;
}

/** The replay's captions and blackouts, from the report's moments and power cuts. */
export function replayStory(model: ReportModel, utcOffsetMinutes: number): { moments: CityMoment[]; powerCuts: CityPowerCut[] } {
  const fileIndex = new Map(model.files.map((file, index) => [file.path, index]));
  return {
    moments: model.moments.map((moment) => ({
      at: sinceStart(model, moment.at),
      kind: moment.kind,
      caption: captionText(moment.at, moment.text, utcOffsetMinutes),
      file: moment.path === undefined ? null : (fileIndex.get(moment.path) ?? null),
    })),
    powerCuts: model.powerCuts.map((cut) => ({
      at: sinceStart(model, cut.at),
      back: sinceStart(model, cut.backAt),
      caption: captionText(cut.at, powerCutText(cut), utcOffsetMinutes),
    })),
  };
}

/** Everything the page's city needs, file by file in the ledger's order. */
export function cityData(model: ReportModel, utcOffsetMinutes: number): CityData {
  const districtOf = new Map<ReportFile, number>();
  model.districts.forEach((district, index) => district.files.forEach((file) => districtOf.set(file, index)));
  return {
    headline: headline(model),
    repoName: model.repoName,
    start: Date.parse(model.night.start),
    span: model.night.durationMs,
    offset: utcOffsetMinutes,
    offsetText: formatOffset(utcOffsetMinutes),
    districts: model.districts.map(({ name, path }) => ({ name, path })),
    files: model.files.map((file) => cityFile(model, file, districtOf.get(file) ?? 0, utcOffsetMinutes)),
    ...replayStory(model, utcOffsetMinutes),
  };
}
