import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export type AgentName = 'surveyor' | 'lamplighter' | 'inspector' | 'saboteur' | 'nightclerk' | 'sonar' | 'crew';

export type EventData = Record<string, unknown>;

export interface NightLog {
  /** Writes a human-readable line to night-shift.log. */
  line(agent: AgentName, message: string): void;
  /** Records a structured event in events.jsonl. */
  event(agent: AgentName, event: string, data?: EventData): void;
}

export const LOG_FILE = 'night-shift.log';
export const EVENTS_FILE = 'events.jsonl';

/** ISO 8601 in UTC without milliseconds, e.g. 2026-12-19T01:14:07Z. */
export function formatTimestamp(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function formatLine(at: Date, agent: AgentName, message: string): string {
  return `${formatTimestamp(at)} [${agent}] ${message}`;
}

/** A local path and what a published log says instead, e.g. the target repo's folder and "../ramda". */
export type PathReplacement = readonly [path: string, shownAs: string];

function replaceAll(text: string, replacements: readonly PathReplacement[]): string {
  return replacements.reduce((result, [path, shownAs]) => result.replaceAll(path, shownAs), text);
}

/** The same path as it appears inside a JSON string. */
function jsonEscaped([path, shownAs]: PathReplacement): PathReplacement {
  return [JSON.stringify(path).slice(1, -1), JSON.stringify(shownAs).slice(1, -1)];
}

/**
 * A log that never names a local absolute path: the night log and events are published, so every given path is
 * replaced, longest first, in lines and in event data alike. Paths that are too short to be specific are ignored.
 */
export function withoutLocalPaths(log: NightLog, replacements: readonly PathReplacement[]): NightLog {
  const usable = replacements
    .filter(([path]) => path.length > 1 && path !== '/' && path.includes('/'))
    .sort((a, b) => b[0].length - a[0].length);
  const escaped = usable.map(jsonEscaped);
  return {
    line: (agent, message) => log.line(agent, replaceAll(message, usable)),
    event: (agent, event, data = {}) => log.event(agent, event, JSON.parse(replaceAll(JSON.stringify(data), escaped)) as EventData),
  };
}

export function createNightLog(runsDir: string, clock: () => Date = () => new Date()): NightLog {
  mkdirSync(runsDir, { recursive: true });
  const logPath = join(runsDir, LOG_FILE);
  const eventsPath = join(runsDir, EVENTS_FILE);

  return {
    line(agent, message) {
      appendFileSync(logPath, `${formatLine(clock(), agent, message)}\n`);
    },
    event(agent, event, data = {}) {
      const record = { at: formatTimestamp(clock()), agent, event, ...data };
      appendFileSync(eventsPath, `${JSON.stringify(record)}\n`);
    },
  };
}
