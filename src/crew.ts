import type { LamplighterConfig } from './config.ts';
import type { Exec } from './exec.ts';
import type { CrewLessons } from './lessons.ts';
import type { NightLog } from './log.ts';
import type { Ledger } from './state.ts';

export const DEFAULT_MODEL = 'claude-sonnet-5-5';
export const DEFAULT_EFFORT = 'medium';

/** What every agent of the crew shares during a shift. */
export interface Crew {
  config: LamplighterConfig;
  /** The ledger in memory; whoever changes it saves it with saveLedger. */
  ledger: Ledger;
  stateDir: string;
  /** Where the night log and the Morning Ledger go; without it the Morning Ledger is not written. */
  runsDir?: string;
  log: NightLog;
  exec: Exec;
  model: string;
  effort: string;
  clock: () => Date;
  /** The lessons the crew keeps through the night; without them the crew does not learn. */
  lessons?: CrewLessons;
}

/** What the Lamplighter reports for one attempt. */
export type LamplightOutcome = 'done' | 'gave_up' | 'provider_unavailable' | 'error';

export type LamplightResult = {
  outcome: LamplightOutcome;
  reason?: string;
  tokens?: number;
  /** Tirion's estimate of the run's cost at API list prices, in millionths of a dollar, when it reported one. */
  costUsdMicros?: number;
  /** The part of it a subscription plan covered, when Tirion reported it. */
  coveredUsdMicros?: number;
  durationMs: number;
};

export type InspectionCheck = 'lamplight' | 'files' | 'suppressions' | 'typecheck' | 'test';

export type InspectionResult = {
  passed: boolean;
  failedCheck?: InspectionCheck;
  reason?: string;
};

/** The Saboteur's verdict, reached by running its property test itself rather than taking its word. */
export type SabotageVerdict = 'survived' | 'broken' | 'unchallenged' | 'skipped' | 'provider_unavailable';

export type SabotageResult = {
  verdict: SabotageVerdict;
  reason?: string;
  /** The Saboteur's Tirion run's cost at API list prices, in millionths of a dollar, when Tirion reported one. */
  costUsdMicros?: number;
  /** The part of it a subscription plan covered, when Tirion reported it. */
  coveredUsdMicros?: number;
  durationMs: number;
};

/** The ledger status the Night Clerk gave the file. */
export type RecordResult = {
  path: string;
  status: 'lit' | 'pending' | 'held' | 'deferred';
  reason?: string;
  commit?: string;
};
