import {
  blockerText,
  briefingSourceText,
  findingText,
  formatClock,
  formatNumber,
  formatOffset,
  GAZETTE_FILE,
  headline,
  omegaSentence,
  patchCommand,
  promotionSentence,
  type ReportModel,
  sonarNoteText,
  sonarSentence,
  statTiles,
  subline,
} from './report.ts';

export interface MarkdownOptions {
  /** Times are shown at this UTC offset, in minutes. */
  utcOffsetMinutes?: number;
}

export const PROGRESS_WIDTH = 30;

/** e.g. "████████████░░░░░░░░░░░░░░░░░░ 214/369 lit" */
export function progressBar(lit: number, total: number, width = PROGRESS_WIDTH): string {
  const filled = total === 0 ? 0 : Math.min(width, Math.round((lit / total) * width));
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)} ${lit}/${total} lit`;
}

/** Text that renders as itself on GitHub: no HTML, links, emphasis or table breaks. */
export function escapeMarkdown(text: string): string {
  return text
    .replaceAll('\n', ' ')
    .replaceAll(/[\\`*_[\]<>|#]/g, (character) => `\\${character}`)
    .replaceAll('&', '&amp;');
}

const md = escapeMarkdown;

/** A path or other literal as inline code, safe in a table. */
export function markdownCode(text: string): string {
  return `\`${text.replaceAll('`', "'").replaceAll('|', '\\|').replaceAll('\n', ' ')}\``;
}

const code = markdownCode;

function table(header: readonly string[], rows: readonly string[][], align: readonly string[]): string[] {
  return [`| ${header.join(' | ')} |`, `|${align.join('|')}|`, ...rows.map((row) => `| ${row.join(' | ')} |`)];
}

function stats(model: ReportModel): string[] {
  const tiles = statTiles(model);
  return table(
    ['', ...tiles.map((tile) => md(tile.label))],
    [['**Count**', ...tiles.map((tile) => `**${md(tile.value)}**`)], ['', ...tiles.map((tile) => md(tile.note))]],
    ['---', ...tiles.map(() => '---:')],
  );
}

function curve(model: ReportModel): string[] {
  if (model.curve.length === 0) {
    return ['No file has finished yet, so there is no curve to draw.'];
  }
  return table(
    ['Hour', 'First-attempt success', 'Files', 'Lessons recalled', 'Lessons learned'],
    model.curve.map((point) => [
      String(point.hour),
      point.rate === undefined ? '–' : `${Math.round(point.rate * 100)}%`,
      `${point.firstAttemptLit}/${point.files}`,
      String(point.lessonsUsed),
      String(point.lessonsLearned),
    ]),
    ['---:', '---:', '---:', '---:', '---:'],
  );
}

function held(model: ReportModel): string[] {
  if (model.held.length === 0) {
    return ['Nothing held. Every lamp the crew reached is lit.'];
  }
  return table(
    ['File', 'Attempts', 'What stopped it', 'Where it stands', "Tirion's last attempt"],
    model.held.map((file) => [
      code(file.path),
      String(file.attempts),
      `**${md(file.check)}** ${md(file.detail)}`,
      file.commit ? `commit ${code(file.commit.slice(0, 7))}` : `unchanged in ${code(model.repoLocation)}`,
      file.patch ? `[${md(file.patch.file)}](${file.patch.href}): ${code(patchCommand(file.patch))} in ${code(model.repoLocation)}` : '–',
    ]),
    ['---', '---:', '---', '---', '---'],
  );
}

function briefing(model: ReportModel): string[] {
  if (!model.briefing) {
    return [];
  }
  return [`> **Dawn briefing** · ${md(briefingSourceText(model.briefing.source))}`, '>', `> ${md(model.briefing.text)}`, ''];
}

function sonarNotes(model: ReportModel): string[] {
  if (model.sonar.notes.length === 0) {
    return [];
  }
  return [
    '',
    'SonarQube notes: lit files SonarQube still flags after Tirion tried to fix them.',
    '',
    ...model.sonar.notes.map(
      (note) => `- ${code(note.path)}: ${md(sonarNoteText(note))}: ${note.issues.map((issue) => md(findingText(issue))).join('; ')}`,
    ),
  ];
}

/** What waits in the pull request and why, under "Needs a human"; nothing when everything reached the main branch. */
function promotionNotes(model: ReportModel): string[] {
  const promotion = model.sonar.promotion;
  if (!promotion || (promotion.waiting === 0 && !promotion.rejected)) {
    return [];
  }
  const where = promotion.pullRequest ? `[pull request #${promotion.pullRequest.number}](${promotion.pullRequest.url})` : 'the pull request';
  const count = promotion.waiting === 1 ? '1 file is' : `${formatNumber(promotion.waiting)} files are`;
  const lines = [
    '',
    `Waiting in ${where}: ${md(count)} on ${md(promotion.workBranch)}, not on ${md(promotion.branch)}. ` +
      `To review them, run ${code(promotion.reviewCommand)} in ${code(model.repoLocation)}.`,
  ];
  if (promotion.blockers.length > 0) {
    lines.push('', `${md(promotion.branch)} waits because:`, '', ...promotion.blockers.map((blocker) => `- ${md(blockerText(blocker))}`));
  }
  if (promotion.rejected) {
    lines.push('', `${md(promotion.rejected)}. Someone else moved ${md(promotion.branch)}: it needs a human.`);
  }
  return lines;
}

function promotionLine(model: ReportModel): string[] {
  const promotion = model.sonar.promotion;
  if (!promotion) {
    return [];
  }
  const link = promotion.pullRequest ? ` · [pull request #${promotion.pullRequest.number}](${promotion.pullRequest.url})` : '';
  return ['', `**${md(promotionSentence(promotion))}**${link}`];
}

function sonar(model: ReportModel, offset: number): string[] {
  const { sonar: summary } = model;
  if (!summary.watched) {
    return ['The SonarQube Watch was off tonight: it runs with `--push`, as SonarQube analyzes every push.'];
  }
  const gate = summary.qualityGate
    ? `Quality gate on the target repo: **${md(summary.qualityGate.status)}** (read at ${formatClock(summary.qualityGate.checkedAt, offset)}).`
    : 'Quality gate on the target repo: not read yet.';
  const fixed =
    summary.fixedByRule.length === 0
      ? ['No SonarQube findings were fixed overnight.']
      : table(
          ['Rule', 'Findings fixed overnight'],
          summary.fixedByRule.map((entry) => [code(entry.rule), String(entry.count)]),
          ['---', '---:'],
        );
  return [gate, '', md(sonarSentence(summary)), '', ...fixed];
}

function lessons(model: ReportModel): string[] {
  if (model.lessons.length === 0) {
    return ['No lessons tonight: nothing failed in a way worth remembering.'];
  }
  return model.lessons.map((lesson, index) => {
    const tags = lesson.tags.map((tag) => code(tag)).join(' ');
    const check = lesson.failedCheck ? ` (${md(lesson.failedCheck)})` : '';
    const source = lesson.learnedFrom ? `taught by ${code(lesson.learnedFrom)}${check}` : 'source not recorded';
    return `${index + 1}. ${md(lesson.text)}  \n   ${[tags, source].filter((part) => part !== '').join(' · ')}`;
  });
}

function log(model: ReportModel, offset: number): string[] {
  if (model.incidents.length === 0) {
    return ['A quiet night: nothing in the log worth telling.'];
  }
  return model.incidents.map((incident) => `- \`${formatClock(incident.at, offset)}\` ${md(incident.text)}`);
}

/** The Morning Ledger as GitHub-flavoured Markdown: the same report as the page, with a text progress bar for the map. */
export function renderMarkdown(model: ReportModel, options: MarkdownOptions = {}): string {
  const offset = options.utcOffsetMinutes ?? 0;
  return [
    `# ${md(headline(model))}`,
    '',
    `_The Morning Ledger for ${code(model.repoName)}_ · ${md(subline(model))}`,
    '',
    `The night on one front page, what went wrong first: [the Lamplighter Gazette](${GAZETTE_FILE}).`,
    '',
    ...briefing(model),
    '```text',
    progressBar(model.counts.lit, model.total),
    '```',
    '',
    ...stats(model),
    ...promotionLine(model),
    '',
    '## The crew got better through the night',
    '',
    ...curve(model),
    '',
    '## Needs a human',
    '',
    ...held(model),
    ...sonarNotes(model),
    ...promotionNotes(model),
    '',
    '## SonarQube on the migrated files',
    '',
    ...sonar(model, offset),
    '',
    '## Lessons learned tonight',
    '',
    ...lessons(model),
    '',
    '## Omega under the hood',
    '',
    md(omegaSentence(model.omega)),
    '',
    `## The night's log (${formatOffset(offset)})`,
    '',
    ...log(model, offset),
    '',
    '---',
    '',
    `Built with Tirion, Omega and SonarQube. Lamplighter, for the Night Shift hackathon. Written ${md(model.generatedAt)} from run ${code(model.runId)}; ${formatNumber(model.total)} files planned.`,
    '',
  ].join('\n');
}
