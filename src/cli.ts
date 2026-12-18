import { resolve } from 'node:path';
import { createNightLog } from './log.ts';
import { createLedger, loadLedger, saveLedger, summarize } from './state.ts';
import { RAMDA_SURVEY, surveyRepo } from './surveyor.ts';

const RUNS_DIR = 'runs';
const STATE_DIR = 'state';

/** Prepares the night: surveys the target repo (or resumes the ledger) and logs the plan. */
function night(targetRepo: string): void {
  const log = createNightLog(RUNS_DIR);
  const existing = loadLedger(STATE_DIR);

  if (existing) {
    existing.run.resumedCount += 1;
    saveLedger(STATE_DIR, existing);
    log.line('crew', `resuming run ${existing.run.id} (resume #${existing.run.resumedCount})`);
    log.event('crew', 'resume', { runId: existing.run.id, counts: summarize(existing) });
    return;
  }

  const survey = surveyRepo(targetRepo, RAMDA_SURVEY);
  const ledger = createLedger({ targetRepo, files: survey.files.map((file) => file.path) });
  saveLedger(STATE_DIR, ledger);
  log.line('surveyor', `planned ${survey.files.length} files in ${targetRepo}`);
  log.event('surveyor', 'plan', {
    runId: ledger.run.id,
    fileCount: survey.files.length,
    cycleBreaks: survey.cycleBreaks,
  });
}

const [command, target = '../ramda'] = process.argv.slice(2);
if (command === 'night') {
  night(resolve(target));
} else {
  console.error('Usage: tsx src/cli.ts night [targetRepo]');
  process.exitCode = 1;
}
