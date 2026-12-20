import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { type PathReplacement, pathScrubber } from './paths.ts';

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

/**
 * A log that never names a local absolute path: the night log and events are published, so every given path is
 * replaced, longest first, in lines and in event data alike.
 */
export function withoutLocalPaths(log: NightLog, replacements: readonly PathReplacement[]): NightLog {
  const scrub = pathScrubber(replacements);
  return {
    line: (agent, message) => log.line(agent, scrub.text(message)),
    event: (agent, event, data = {}) => log.event(agent, event, scrub.value(data)),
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
