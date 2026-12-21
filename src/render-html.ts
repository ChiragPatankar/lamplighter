import {
  briefingSourceText,
  briefingTeaser,
  type District,
  findingText,
  formatClock,
  formatDuration,
  formatNumber,
  fileDurationText,
  fileStatusText,
  formatOffset,
  GAZETTE_FILE,
  type HeldFile,
  headline,
  omegaSentence,
  patchCommand,
  plural,
  promotionSentence,
  type ReportCurvePoint,
  type ReportFile,
  type ReportModel,
  sabotageText,
  sonarNoteText,
  sonarSentence,
  statTiles,
  subline,
} from './report.ts';
import { seeded } from './random.ts';
import { cityData, clientBundle, replayStory, scriptJson } from './render-city3d.ts';
import { replayAt, replayTimeline } from './replay-timeline.ts';

export interface HtmlOptions {
  /** Times are shown at this UTC offset, in minutes. */
  utcOffsetMinutes?: number;
}

/** Escapes text for HTML content and quoted attributes. */
export function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

const esc = escapeHtml;

function round(value: number): string {
  return String(Math.round(value * 10) / 10);
}

// --- The city ---

export const CITY_WIDTH = 1440;
export const CITY_HEIGHT = 540;
const CITY_TOP = 140;
const CITY_BOTTOM = 532;
const MARGIN_X = 36;
const MIN_SLOT = 11;
const MAX_SLOT = 46;
const MAX_ROWS = 5;
const STREET_SPACE = 16;

export interface PlacedBuilding {
  file: ReportFile;
  x: number;
  /** The street the building stands on. */
  base: number;
  width: number;
  height: number;
  row: number;
}

export interface PlacedLabel {
  district: District;
  x: number;
  y: number;
  row: number;
}

export interface Street {
  x1: number;
  x2: number;
  y: number;
  row: number;
}

export interface CityLayout {
  buildings: PlacedBuilding[];
  labels: PlacedLabel[];
  streets: Street[];
}

type Slot = { kind: 'file'; file: ReportFile; district: District; first: boolean } | { kind: 'gap' };

/** Every district's files in order, with an empty lot between districts. */
function slots(districts: readonly District[]): Slot[] {
  const result: Slot[] = [];
  for (const district of districts) {
    if (result.length > 0) {
      result.push({ kind: 'gap' });
    }
    district.files.forEach((file, index) => result.push({ kind: 'file', file, district, first: index === 0 }));
  }
  return result;
}

/** Splits the slots into rows of at most `perRow`, never starting a row with an empty lot. */
function rows(all: readonly Slot[], perRow: number): Slot[][] {
  const result: Slot[][] = [];
  let current: Slot[] = [];
  for (const slot of all) {
    if (current.length === 0 && slot.kind === 'gap') {
      continue;
    }
    current.push(slot);
    if (current.length >= perRow) {
      result.push(current);
      current = [];
    }
  }
  if (current.length > 0) {
    result.push(current);
  }
  return result;
}

/** Height grows with the log of the line count, between `min` and `max`. */
export function buildingHeight(lines: number, minLines: number, maxLines: number, min: number, max: number): number {
  const low = Math.log1p(minLines);
  const high = Math.log1p(maxLines);
  if (high <= low) {
    return (min + max) / 2;
  }
  const share = (Math.log1p(Math.max(minLines, Math.min(maxLines, lines))) - low) / (high - low);
  return min + share * (max - min);
}

/**
 * Lays the city out on terraces, like a town on a hill: the first files stand on the highest street at the back,
 * and every district is a labelled stretch of street.
 */
export function layoutCity(districts: readonly District[]): CityLayout {
  const all = slots(districts);
  const usable = CITY_WIDTH - 2 * MARGIN_X;
  const rowCount = Math.max(1, Math.min(MAX_ROWS, Math.ceil((all.length * MIN_SLOT) / usable)));
  const split = rows(all, Math.ceil(all.length / rowCount));
  const rowSpacing = (CITY_BOTTOM - CITY_TOP) / Math.max(1, split.length);
  const maxHeight = Math.min(rowSpacing - STREET_SPACE, 300);
  const minHeight = Math.max(10, maxHeight * 0.16);
  const files = districts.flatMap((district) => district.files);
  const minLines = Math.min(...files.map((file) => file.lines));
  const maxLines = Math.max(...files.map((file) => file.lines));
  const slotWidth = Math.min(MAX_SLOT, usable / Math.max(1, ...split.map((row) => row.length)));

  const layout: CityLayout = { buildings: [], labels: [], streets: [] };
  split.forEach((row, rowIndex) => {
    const base = CITY_TOP + (rowIndex + 1) * rowSpacing - STREET_SPACE;
    const x0 = (CITY_WIDTH - row.length * slotWidth) / 2;
    layout.streets.push({ x1: x0 - 6, x2: x0 + row.length * slotWidth + 6, y: base, row: rowIndex });
    row.forEach((slot, index) => {
      if (slot.kind === 'gap') {
        return;
      }
      const x = x0 + index * slotWidth;
      if (slot.first) {
        layout.labels.push({ district: slot.district, x, y: base + 12, row: rowIndex });
      }
      const height = buildingHeight(slot.file.lines, minLines, maxLines, minHeight, maxHeight);
      layout.buildings.push({ file: slot.file, x, base, width: slotWidth * 0.8, height, row: rowIndex });
    });
  });
  return layout;
}

function stars(): string {
  const random = seeded(20_261_218);
  const parts: string[] = [];
  for (let index = 0; index < 70; index += 1) {
    const x = random() * CITY_WIDTH;
    const y = random() * 150;
    const r = 0.4 + random() * 1.1;
    const twinkle = index % 5 === 0 ? ' class="twinkle"' : '';
    parts.push(`<circle cx="${round(x)}" cy="${round(y)}" r="${round(r)}"${twinkle}/>`);
  }
  return `<g class="stars">${parts.join('')}</g>`;
}

function moon(): string {
  return [
    '<g class="moon">',
    '<circle cx="1338" cy="62" r="70" fill="url(#moonHalo)"/>',
    '<circle cx="1338" cy="62" r="22" fill="#f3eedb"/>',
    '<circle cx="1330" cy="56" r="4" fill="#e2dcc4" opacity=".7"/>',
    '<circle cx="1345" cy="70" r="2.6" fill="#e2dcc4" opacity=".6"/>',
    '</g>',
  ].join('');
}

/** The building's windows as one path: more columns for wider, more rows for taller (bigger) files. */
function windowsPath({ x, base, width, height }: PlacedBuilding): string {
  const size = Math.max(1.5, Math.min(4.2, width * 0.18));
  const gap = size * 0.8;
  const columns = Math.max(1, Math.floor((width - gap) / (size + gap)));
  const rowsCount = Math.max(1, Math.floor((height - gap * 2) / (size * 1.3 + gap)));
  const inset = (width - (columns * size + (columns - 1) * gap)) / 2;
  const top = base - height + gap * 1.6;
  const cells: string[] = [];
  for (let row = 0; row < rowsCount; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      const wx = x + inset + column * (size + gap);
      const wy = top + row * (size * 1.3 + gap);
      cells.push(`M${round(wx)} ${round(wy)}h${round(size)}v${round(size * 1.3)}h-${round(size)}z`);
    }
  }
  return cells.join('');
}

function lampPost({ x, base, width }: PlacedBuilding): string {
  const lx = x + width + 1.6;
  return `<g class="lamp"><path d="M${round(lx)} ${round(base)}v-11" stroke="#59628a" stroke-width=".8"/><circle cx="${round(lx)}" cy="${round(base - 11.5)}" r="1.7"/></g>`;
}

function tooltip(file: ReportFile): string {
  const status = fileStatusText(file);
  const attempts = plural(file.attempts, 'attempt');
  const duration = fileDurationText(file);
  const sonar = file.sonar ? [`SonarQube: ${file.sonar.status}`] : [];
  return [file.path, status, attempts, sabotageText(file.sabotage), ...sonar, duration, `${formatNumber(file.lines)} lines`].join(' · ');
}

function dataAttributes(file: ReportFile, index: number): string {
  const attributes = [`data-file="${index}"`, `data-status="${file.status}"`];
  if (file.sonar) {
    attributes.push(`data-sonar="${file.sonar.status}"`);
  }
  if (file.startedAt !== undefined) {
    attributes.push(`data-begin="${file.startedAt}"`);
  }
  if (file.finishedAt !== undefined && (file.status === 'lit' || file.status === 'held')) {
    attributes.push(`data-done="${file.finishedAt}"`);
  }
  return attributes.join(' ');
}

function building(placed: PlacedBuilding, index: number, fileIndex: number): string {
  const { file, x, base, width, height } = placed;
  const antenna = index % 7 === 3 && height > 30 ? `<path d="M${round(x + width / 2)} ${round(base - height)}v-6" class="antenna"/>` : '';
  const lamp = file.sabotage === 'survived' ? lampPost(placed) : '';
  return [
    `<g class="bldg st-${file.status}" ${dataAttributes(file, fileIndex)}>`,
    `<title>${esc(tooltip(file))}</title>`,
    antenna,
    `<rect class="body" x="${round(x)}" y="${round(base - height)}" width="${round(width)}" height="${round(height)}"/>`,
    `<path class="wins" d="${windowsPath(placed)}"/>`,
    lamp,
    '</g>',
  ].join('');
}

function districtLabel({ district, x, y }: PlacedLabel): string {
  return `<text class="district" x="${round(x)}" y="${round(y)}">${esc(district.name)} <tspan>${esc(district.path)}/</tspan></text>`;
}

function cityDefs(): string {
  return [
    '<defs>',
    '<linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#070b1a"/><stop offset="1" stop-color="#1a2240"/></linearGradient>',
    '<radialGradient id="moonHalo"><stop offset="0" stop-color="#f3eedb" stop-opacity=".22"/><stop offset="1" stop-color="#f3eedb" stop-opacity="0"/></radialGradient>',
    '<linearGradient id="curveFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffb547" stop-opacity=".22"/><stop offset="1" stop-color="#ffb547" stop-opacity="0"/></linearGradient>',
    '<filter id="glow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="1.3" result="blur"/><feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge></filter>',
    '</defs>',
  ].join('');
}

/** The night-city map: one building per file, one district per folder. */
export function renderCity(model: ReportModel, utcOffsetMinutes: number): string {
  const layout = layoutCity(model.districts);
  const start = Date.parse(model.night.start);
  const rowsDrawn = layout.streets.map((street) => {
    const inRow = layout.buildings.filter((placed) => placed.row === street.row);
    const depth = layout.streets.length - 1 - street.row;
    const fade = round(1 - depth * 0.06);
    return [
      `<g class="row" opacity="${fade}">`,
      inRow.map((placed) => building(placed, layout.buildings.indexOf(placed), model.files.indexOf(placed.file))).join(''),
      `<path class="street" d="M${round(street.x1)} ${round(street.y)}H${round(street.x2)}"/>`,
      layout.labels.filter((label) => label.row === street.row).map(districtLabel).join(''),
      '</g>',
    ].join('');
  });
  return [
    `<svg id="city" class="city" viewBox="0 0 ${CITY_WIDTH} ${CITY_HEIGHT}" role="img" preserveAspectRatio="xMidYMid meet"`,
    ` aria-label="${esc(`A city at night: ${model.counts.lit} of ${model.total} buildings lit`)}"`,
    ` data-start="${start}" data-span="${model.night.durationMs}" data-offset="${utcOffsetMinutes}">`,
    cityDefs(),
    `<rect width="${CITY_WIDTH}" height="${CITY_HEIGHT}" fill="url(#sky)"/>`,
    stars(),
    moon(),
    rowsDrawn.join(''),
    '</svg>',
  ].join('');
}

/** Small marks under the replay's slider: a red one at each power cut, a green one at each merge, each with its caption. */
export function replayTicks(model: ReportModel, utcOffsetMinutes: number): string {
  const { moments, powerCuts } = replayStory(model, utcOffsetMinutes);
  const timeline = replayTimeline(model.night.durationMs, powerCuts.map((cut) => cut.at));
  const tick = (at: number, kind: string, title: string) => {
    const left = ((replayAt(timeline, at) / timeline.total) * 100).toFixed(2);
    return `<i class="tick tick-${kind}" style="left:${left}%" title="${esc(title)}"></i>`;
  };
  const marks = [
    ...powerCuts.map((cut) => tick(cut.at, 'cut', cut.caption)),
    ...moments.filter((moment) => moment.kind === 'merge').map((moment) => tick(moment.at, 'merge', moment.caption)),
  ];
  return marks.length === 0 ? '' : `<div class="ticks">${marks.join('')}</div>`;
}

function replayControls(model: ReportModel, utcOffsetMinutes: number): string {
  const end = formatClock(model.night.end, utcOffsetMinutes);
  return [
    '<div class="replay">',
    '<p id="caption" class="caption" aria-live="polite" hidden></p>',
    '<button type="button" id="play" aria-label="Replay the night">',
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path class="icon-play" d="M4 2.5v11l9-5.5z"/><path class="icon-pause" d="M3.5 2.5h3v11h-3zM9.5 2.5h3v11h-3z"/></svg>',
    '<span>Replay the night</span></button>',
    '<div class="scrub">',
    '<input type="range" id="scrub" min="0" max="1000" value="1000" aria-label="Time of night">',
    replayTicks(model, utcOffsetMinutes),
    '</div>',
    `<div class="clock"><span id="clock">${end}</span><small>${esc(formatOffset(utcOffsetMinutes))}</small></div>`,
    `<div class="tally"><span id="tally">${formatNumber(model.counts.lit)}</span> lit</div>`,
    '</div>',
  ].join('');
}

// --- The ledger below the map ---

function statTilesHtml(model: ReportModel): string {
  const tiles = statTiles(model).map(
    (tile) => `<div class="tile"><div class="value">${esc(tile.value)}</div><div class="label">${esc(tile.label)}</div><div class="note">${esc(tile.note)}</div></div>`,
  );
  return `<section class="tiles" aria-label="The night in numbers">${tiles.join('')}</section>`;
}

function pullRequestLink(model: ReportModel): string {
  const pullRequest = model.sonar.promotion?.pullRequest;
  return pullRequest ? `<a class="pr-link" href="${esc(pullRequest.url)}">pull request #${pullRequest.number}</a>` : 'the pull request';
}

/** "Merged into master: N files · Waiting in the pull request: M files", under the tiles. */
function promotionLine(model: ReportModel): string {
  const promotion = model.sonar.promotion;
  if (!promotion) {
    return '';
  }
  const link = promotion.pullRequest ? ` · ${pullRequestLink(model)}` : '';
  return `<p class="promotion"><strong>${esc(promotionSentence(promotion))}</strong>${link}</p>`;
}

/** What waits in the pull request and why, under "Needs a human"; nothing when everything reached the main branch. */
function promotionNotes(model: ReportModel): string {
  const promotion = model.sonar.promotion;
  if (!promotion || (promotion.waiting === 0 && !promotion.rejected)) {
    return '';
  }
  const count = promotion.waiting === 1 ? '1 file is' : `${formatNumber(promotion.waiting)} files are`;
  const parts = [
    '<h3>Waiting in the pull request</h3>',
    `<p>${count} on <code>${esc(promotion.workBranch)}</code>, not on <code>${esc(promotion.branch)}</code>: ${pullRequestLink(model)}. ` +
      `To review them, run <code>${esc(promotion.reviewCommand)}</code> in <code>${esc(model.repoLocation)}</code>.</p>`,
  ];
  if (promotion.blockers.length > 0) {
    const items = promotion.blockers.map((blocker) => {
      const findings = blocker.findings.map((finding) => `<li>${esc(findingText(finding))}</li>`).join('');
      const list = findings === '' ? '' : `<ul>${findings}</ul>`;
      return `<li>${esc(blocker.reason)}${list}</li>`;
    });
    parts.push(`<p><code>${esc(promotion.branch)}</code> waits because:</p><ul class="sonar-notes">${items.join('')}</ul>`);
  }
  if (promotion.rejected) {
    parts.push(`<p><span class="check">merge</span> ${esc(promotion.rejected)}. Someone else moved <code>${esc(promotion.branch)}</code>: it needs a human.</p>`);
  }
  return parts.join('');
}

function percent(rate: number): string {
  return `${Math.round(rate * 100)}%`;
}

function lessonsWord(count: number): string {
  return `${count} ${count === 1 ? 'lesson' : 'lessons'}`;
}

function singleHour(point: ReportCurvePoint): string {
  const rate = point.rate ?? 0;
  return [
    '<div class="single">',
    `<strong>${percent(rate)}</strong>`,
    `<span>first-attempt success in hour ${point.hour}: ${point.firstAttemptLit} of ${point.files} files lit on the first try`,
    ` · ${lessonsWord(point.lessonsLearned)} learned · ${lessonsWord(point.lessonsUsed)} recalled</span>`,
    '</div>',
  ].join('');
}

const CHART = { width: 640, height: 230, left: 44, right: 20, top: 40, bottom: 34 };

function chartGrid(): string {
  const plotHeight = CHART.height - CHART.top - CHART.bottom;
  return [0, 0.5, 1]
    .map((share) => {
      const y = CHART.top + (1 - share) * plotHeight;
      return `<path class="grid" d="M${CHART.left} ${round(y)}H${CHART.width - CHART.right}"/><text class="axis" x="${CHART.left - 8}" y="${round(y + 4)}" text-anchor="end">${percent(share)}</text>`;
    })
    .join('');
}

function lessonMarker(x: number, count: number): string {
  if (count === 0) {
    return '';
  }
  return `<g class="marker"><title>${lessonsWord(count)} learned</title><path d="M${round(x)} 10l5 5-5 5-5-5z"/><text x="${round(x + 8)}" y="19">${count}</text></g>`;
}

/** First-attempt success per hour as a line, with diamonds for the lessons learned in each hour. */
export function renderCurve(curve: readonly ReportCurvePoint[]): string {
  const rated = curve.filter((point) => point.rate !== undefined);
  if (rated.length === 0) {
    return '<p class="muted">No file has finished yet, so there is no curve to draw.</p>';
  }
  if (curve.length === 1) {
    return singleHour(curve[0]);
  }
  const first = curve[0].hour;
  const last = curve.at(-1)?.hour ?? first;
  const plotWidth = CHART.width - CHART.left - CHART.right;
  const plotHeight = CHART.height - CHART.top - CHART.bottom;
  const xOf = (hour: number) => CHART.left + ((hour - first) / Math.max(1, last - first)) * plotWidth;
  const yOf = (rate: number) => CHART.top + (1 - rate) * plotHeight;
  const line = rated.map((point, index) => `${index === 0 ? 'M' : 'L'}${round(xOf(point.hour))} ${round(yOf(point.rate ?? 0))}`).join('');
  const floor = CHART.top + plotHeight;
  const area = `${line}L${round(xOf(rated.at(-1)?.hour ?? first))} ${floor}L${round(xOf(rated[0].hour))} ${floor}z`;
  const dots = rated.map((point) => {
    const title = `Hour ${point.hour}: ${percent(point.rate ?? 0)} (${point.firstAttemptLit} of ${point.files} on the first try) · ${lessonsWord(point.lessonsUsed)} recalled`;
    return `<circle class="dot" cx="${round(xOf(point.hour))}" cy="${round(yOf(point.rate ?? 0))}" r="4"><title>${esc(title)}</title></circle>`;
  });
  const labels = curve.map(
    (point) => `<text class="axis" x="${round(xOf(point.hour))}" y="${CHART.height - 12}" text-anchor="middle">${point.hour}</text>`,
  );
  return [
    `<svg class="curve" viewBox="0 0 ${CHART.width} ${CHART.height}" role="img" aria-label="First-attempt success per hour of the night">`,
    chartGrid(),
    `<path class="area" d="${area}"/><path class="line" d="${line}"/>`,
    dots.join(''),
    curve.map((point) => lessonMarker(xOf(point.hour), point.lessonsLearned)).join(''),
    labels.join(''),
    '</svg>',
    '<p class="legend"><span class="key-line"></span> first-attempt success, by hour of the night <span class="key-marker"></span> lessons learned that hour</p>',
  ].join('');
}

/** A link to the held file's kept attempt (a local file next to the page), with the command that applies it. */
function patchCell(file: HeldFile, repoLocation: string): string {
  if (!file.patch) {
    return '<span class="muted">–</span>';
  }
  const command = `<code>${esc(patchCommand(file.patch))}</code> in <code>${esc(repoLocation)}</code>`;
  return `<a class="patch-link" href="${esc(file.patch.href)}">${esc(file.patch.file)}</a><div class="patch-command">${command}</div>`;
}

function heldTable(model: ReportModel): string {
  if (model.held.length === 0) {
    return '<p class="calm">Nothing held. Every lamp the crew reached is lit.</p>';
  }
  const rows = model.held.map((file) => {
    const hint = file.commit ? `commit ${file.commit.slice(0, 7)}` : `unchanged in ${model.repoLocation}`;
    return [
      '<tr>',
      `<td><code>${esc(file.path)}</code></td>`,
      `<td class="num">${file.attempts}</td>`,
      `<td><span class="check">${esc(file.check)}</span> ${esc(file.detail)}</td>`,
      `<td><span class="hint">${esc(hint)}</span></td>`,
      `<td>${patchCell(file, model.repoLocation)}</td>`,
      '</tr>',
    ].join('');
  });
  return [
    '<div class="table-wrap"><table>',
    "<thead><tr><th>File</th><th class=\"num\">Attempts</th><th>What stopped it</th><th>Where it stands</th><th>Tirion's last attempt</th></tr></thead>",
    `<tbody>${rows.join('')}</tbody>`,
    '</table></div>',
  ].join('');
}

function sonarNotesList(model: ReportModel): string {
  if (model.sonar.notes.length === 0) {
    return '';
  }
  const items = model.sonar.notes.map((note) => {
    const findings = note.issues.map((issue) => `<li>${esc(findingText(issue))}</li>`).join('');
    return `<li><code>${esc(note.path)}</code> <span class="check">SonarQube</span> ${esc(sonarNoteText(note))}<ul>${findings}</ul></li>`;
  });
  return `<h3>SonarQube notes</h3><ul class="sonar-notes">${items.join('')}</ul>`;
}

function sonarBlock(model: ReportModel, utcOffsetMinutes: number): string {
  const { sonar } = model;
  if (!sonar.watched) {
    return '<p class="muted">The SonarQube Watch was off tonight: it runs with --push, as SonarQube analyzes every push.</p>';
  }
  const gate = sonar.qualityGate
    ? `<p class="gate">Quality gate on the target repo: <strong class="gate-${esc(sonar.qualityGate.status.toLowerCase())}">${esc(sonar.qualityGate.status)}</strong> <span class="muted">read at ${formatClock(sonar.qualityGate.checkedAt, utcOffsetMinutes)}</span></p>`
    : '<p class="gate">Quality gate on the target repo: <span class="muted">not read yet</span></p>';
  const rows = sonar.fixedByRule.map((entry) => `<tr><td><code>${esc(entry.rule)}</code></td><td class="num">${entry.count}</td></tr>`);
  const fixed =
    rows.length === 0
      ? '<p class="muted">No SonarQube findings were fixed overnight.</p>'
      : `<div class="table-wrap"><table><thead><tr><th>Rule</th><th class="num">Findings fixed overnight</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
  return `${gate}<p class="muted">${esc(sonarSentence(sonar))}</p>${fixed}`;
}

// --- The 3D city's stage: everything over the canvas the page's script draws ---

const LEGEND: readonly (readonly [string, string])[] = [
  ['lit', 'lit'],
  ['held', 'held for a human'],
  ['in_progress', 'in progress'],
  ['deferred', 'deferred'],
  ['pending', 'not reached'],
  ['lamp', 'survived the Saboteur'],
  ['sonar', 'SonarQube finding'],
];

/** A link to the Gazette next to the page; the script gives it its target, so the page names nothing to load. */
function gazetteLink(className: string, text: string): string {
  return `<a class="${className}" data-gazette="${esc(GAZETTE_FILE)}">${esc(text)}</a>`;
}

/** The headline, legend and buttons over the 3D city; hidden until the script has a WebGL city to show. */
function stage(model: ReportModel): string {
  const legend = LEGEND.map(([key, label]) => `<li><i class="sw sw-${key}"></i>${esc(label)}</li>`).join('');
  return [
    '<div id="stage" class="stage" hidden>',
    '<div class="stage-intro glass">',
    `<p class="eyebrow">The Morning Ledger · ${esc(model.repoName)}</p>`,
    `<p class="stage-headline">${esc(headline(model))}</p>`,
    model.briefing ? `<p class="stage-briefing">${esc(briefingTeaser(model.briefing.text))}</p>` : '',
    `<ul class="legend3d" aria-label="What the windows show">${legend}</ul>`,
    '<p class="stage-hint">Drag to look around, click a building, click a window</p>',
    gazetteLink('stage-gazette', 'Read the Gazette'),
    '</div>',
    '<div class="stage-actions">',
    '<button type="button" id="back" class="pill-button" hidden>Back to city</button>',
    '<button type="button" id="replay-night" class="pill-button">\u25b6 Replay the night</button>',
    '<button type="button" id="open-dashboard" class="pill-button primary" aria-controls="dashboard" aria-expanded="false">Dashboard</button>',
    '</div>',
    '<div id="hover-label" class="hover-label" hidden></div>',
    '<aside id="info-card" class="info-card glass" aria-live="polite" hidden></aside>',
    '</div>',
  ].join('');
}

/** Every file's data for the page's script, in the ledger's order, as a 2D building's data-file counts them. */
function cityDataScript(model: ReportModel, utcOffsetMinutes: number): string {
  return `<script type="application/json" id="city-data">${scriptJson(cityData(model, utcOffsetMinutes))}</script>`;
}

function lessonsList(model: ReportModel): string {
  if (model.lessons.length === 0) {
    return '<p class="muted">No lessons tonight: nothing failed in a way worth remembering.</p>';
  }
  const items = model.lessons.map((lesson) => {
    const tags = lesson.tags.map((tag) => `<span class="tag">${esc(tag)}</span>`).join('');
    const check = lesson.failedCheck ? ` (${esc(lesson.failedCheck)})` : '';
    const source = lesson.learnedFrom ? `taught by <code>${esc(lesson.learnedFrom)}</code>${check}` : 'source not recorded';
    return `<li><p>${esc(lesson.text)}</p><div class="meta">${tags}<span class="from">${source}</span></div></li>`;
  });
  return `<ol class="lessons">${items.join('')}</ol>`;
}

function incidentLog(model: ReportModel, utcOffsetMinutes: number): string {
  if (model.incidents.length === 0) {
    return '<p class="muted">A quiet night: nothing in the log worth telling.</p>';
  }
  const items = model.incidents.map(
    (incident) =>
      `<li class="incident-${incident.kind}"><time datetime="${esc(incident.at)}">${formatClock(incident.at, utcOffsetMinutes)}</time><span>${esc(incident.text)}</span></li>`,
  );
  return `<ol class="log">${items.join('')}</ol>`;
}

/** The Night Clerk's morning note, at the top of the dashboard. */
function briefingBlock(model: ReportModel): string {
  if (!model.briefing) {
    return '';
  }
  return [
    '<section class="briefing" aria-label="Dawn briefing">',
    '<p class="eyebrow">Dawn briefing</p>',
    `<p class="briefing-text">${esc(model.briefing.text)}</p>`,
    `<p class="briefing-source">${esc(briefingSourceText(model.briefing.source))}</p>`,
    '</section>',
  ].join('');
}

function section(id: string, title: string, body: string): string {
  return `<section id="${id}" class="block"><h2>${esc(title)}</h2>${body}</section>`;
}

const STYLE = `
:root{color-scheme:dark;--bg:#0b1022;--panel:#121a33;--line:#222c4f;--text:#e9ecf5;--muted:#9aa3c2;--amber:#ffb547;--red:#ff5a4e}
*{box-sizing:border-box}
html{background:var(--bg)}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;-webkit-font-smoothing:antialiased}
code{font:0.9em ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#cfd5ea}
.hero{background:#070b1a;border-bottom:1px solid var(--line)}
.city{display:block;width:100%;height:auto;max-height:680px}
.stars circle{fill:#dfe6ff;opacity:.75}
.stars .twinkle{animation:twinkle 4s ease-in-out infinite alternate}
.body{fill:#0f1631;stroke:#222d55;stroke-width:.6}
.antenna{stroke:#2c3762;stroke-width:1}
.street{stroke:#2a3563;stroke-width:1.2}
.district{fill:#aab3d6;font-size:11px;letter-spacing:.14em;text-transform:uppercase}
.district tspan{fill:#6f7aa3;letter-spacing:.04em;text-transform:none}
.wins{fill:#1c2442}
.st-lit .wins{fill:#ffb547;filter:url(#glow)}
.st-held .wins{fill:#ff5a4e}
.st-in_progress .wins{fill:#f6e7c1;animation:flicker 1.6s steps(2,jump-none) infinite}
.lamp{display:none}
.lamp circle{fill:#ffd27a;filter:url(#glow)}
.st-lit .lamp{display:inline}
@keyframes flicker{0%{opacity:.25}50%{opacity:.8}100%{opacity:.45}}
@keyframes twinkle{from{opacity:.25}to{opacity:.9}}
.replay{position:relative;display:flex;align-items:center;gap:18px;max-width:1100px;margin:0 auto;padding:16px 28px 20px}
.replay button{display:inline-flex;align-items:center;gap:10px;background:transparent;color:var(--text);border:1px solid #3a4677;border-radius:999px;padding:8px 16px 8px 12px;font:inherit;font-size:14px;cursor:pointer}
.replay button:hover,.replay button:focus-visible{border-color:var(--amber);outline:none}
.replay button svg{width:14px;height:14px;fill:var(--amber)}
.replay .icon-pause,.replay.playing .icon-play{display:none}
.replay.playing .icon-pause{display:inline}
.scrub{position:relative;flex:1;min-width:120px}
.scrub input{display:block;width:100%;margin:0;accent-color:var(--amber)}
.ticks{position:absolute;left:8px;right:8px;top:100%;height:10px}
.tick{position:absolute;top:2px;width:3px;height:8px;margin-left:-1.5px;border-radius:1px}
.tick-cut{background:var(--red)}
.tick-merge{background:#4fd18b}
.caption{position:absolute;left:50%;bottom:calc(100% + 10px);transform:translateX(-50%);width:max-content;max-width:min(680px,calc(100% - 24px));margin:0;padding:7px 14px;border-radius:10px;background:rgba(9,13,31,.85);border:1px solid rgba(255,181,71,.35);color:var(--text);font-size:14px;line-height:1.4;text-align:center;pointer-events:none;animation:caption-in .3s ease-out}
.caption[data-kind=power_cut],.caption[data-kind=held]{border-color:rgba(255,90,78,.7)}
.caption[data-kind=merge]{border-color:rgba(79,209,139,.7)}
@keyframes caption-in{from{opacity:0}to{opacity:1}}
.city.blackout .bldg .wins{fill:#141a33;filter:none}
.city.blackout .bldg .lamp{display:none}
.gazette-line{margin:12px 0 0;color:var(--muted);font-size:15px}
.gazette-link{color:var(--amber);font-weight:600;text-underline-offset:3px}
.clock{font:600 22px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--amber);font-variant-numeric:tabular-nums}
.clock small{display:block;margin-top:4px;font:11px system-ui,sans-serif;color:var(--muted);letter-spacing:.08em}
.tally{color:var(--muted);font-size:14px;white-space:nowrap}
.tally span{color:var(--text);font-weight:600;font-variant-numeric:tabular-nums}
main{max-width:1100px;margin:0 auto;padding:40px 28px 24px}
.eyebrow{margin:0 0 10px;color:var(--amber);font-size:13px;letter-spacing:.2em;text-transform:uppercase}
h1{margin:0;font-size:clamp(30px,4.4vw,54px);line-height:1.12;font-weight:650;letter-spacing:-.015em}
.sub{margin:14px 0 0;color:var(--muted);font-size:18px}
.briefing{margin:32px 0 0;padding:20px 24px;background:var(--panel);border:1px solid var(--line);border-left:3px solid var(--amber);border-radius:14px}
.briefing .eyebrow{margin:0 0 8px;font-size:12px}
.briefing-text{margin:0;font-size:18px;line-height:1.6}
.briefing-source{margin:10px 0 0;color:var(--muted);font-size:13px}
.patch-link{color:var(--amber);text-underline-offset:3px;word-break:break-all}
.patch-command{margin-top:4px;color:var(--muted);font-size:13px}
.tiles{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:14px;margin:40px 0 16px}
.tile{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:18px 18px 16px}
.tile .value{font-size:34px;font-weight:650;line-height:1.1;color:var(--amber);font-variant-numeric:tabular-nums}
.tile:nth-child(2) .value{color:var(--red)}
.tile .label{margin-top:6px;font-weight:600}
.tile .note{color:var(--muted);font-size:13px;line-height:1.4}
.block{margin-top:56px}
h2{margin:0 0 18px;font-size:22px;font-weight:620;letter-spacing:-.005em}
.curve{display:block;width:100%;max-width:720px;height:auto}
.curve .grid{stroke:var(--line)}
.curve .axis{fill:var(--muted);font-size:12px}
.curve .line{fill:none;stroke:var(--amber);stroke-width:2.5;stroke-linejoin:round}
.curve .area{fill:url(#curveFill)}
.curve .dot{fill:var(--bg);stroke:var(--amber);stroke-width:2.5}
.curve .marker path{fill:#8fb4ff}
.curve .marker text{fill:#8fb4ff;font-size:12px}
.legend{color:var(--muted);font-size:13px}
.key-line{display:inline-block;width:18px;height:3px;background:var(--amber);vertical-align:middle;margin-right:4px}
.key-marker{display:inline-block;width:8px;height:8px;background:#8fb4ff;transform:rotate(45deg);margin:0 6px 0 16px}
.single{display:flex;align-items:baseline;gap:16px;background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:20px 22px}
.single strong{font-size:44px;color:var(--amber);line-height:1}
.single span{color:var(--muted)}
.table-wrap{overflow-x:auto;border:1px solid var(--line);border-radius:14px}
table{width:100%;border-collapse:collapse;font-size:15px}
th,td{text-align:left;padding:12px 16px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:600;font-size:13px;letter-spacing:.04em}
tr:last-child td{border-bottom:0}
.num{text-align:right;font-variant-numeric:tabular-nums}
.check{display:inline-block;color:var(--red);font-weight:600;margin-right:4px}
.hint{color:#8fb4ff;text-decoration:underline;text-decoration-color:#3a4f86;text-underline-offset:3px}
.calm{color:var(--amber);font-size:18px}
h3{margin:28px 0 12px;font-size:17px;font-weight:620}
.sonar-notes{margin:0;padding:0 0 0 18px;display:grid;gap:10px}
.sonar-notes ul{margin:4px 0 0;padding-left:18px;color:var(--muted);font-size:14px}
.promotion{margin:16px 0 0;font-size:16px;color:var(--muted)}
.promotion strong{color:var(--text)}
.pr-link{color:var(--amber);text-underline-offset:3px}
.gate{font-size:18px}
.gate strong{color:var(--amber)}
.gate .gate-error{color:var(--red)}
.muted{color:var(--muted)}
.lessons{margin:0;padding:0;list-style:none;display:grid;gap:12px}
.lessons li{background:var(--panel);border:1px solid var(--line);border-left:3px solid var(--amber);border-radius:10px;padding:14px 18px}
.lessons p{margin:0 0 8px}
.meta{display:flex;flex-wrap:wrap;align-items:center;gap:8px;color:var(--muted);font-size:13px}
.tag{border:1px solid #3a4677;border-radius:999px;padding:1px 9px;color:#cfd5ea}
.log{margin:0;padding:0;list-style:none}
.log li{display:flex;gap:18px;padding:9px 0;border-bottom:1px solid var(--line)}
.log time{flex:none;width:52px;color:var(--amber);font:14px/1.7 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.incident-restart span,.incident-interrupted span{color:#ffd0a8}
footer{max-width:1100px;margin:64px auto 0;padding:24px 28px 48px;border-top:1px solid var(--line);color:var(--muted);font-size:14px}
footer p{margin:4px 0}
@media (max-width:1040px){.tiles{grid-template-columns:repeat(4,minmax(0,1fr))}.tile:first-child{grid-column:span 2}}
@media (max-width:560px){.tiles{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:760px){main{padding:28px 18px 16px}.replay{flex-wrap:wrap;padding:14px 18px 20px}.scrub{order:3;flex-basis:100%}.sub{font-size:16px}.tile .value{font-size:28px}th,td{padding:10px 12px}.log li{gap:12px}}
@media (prefers-reduced-motion:reduce){.stars .twinkle,.st-in_progress .wins,.caption{animation:none}}
`;

/** The 3D city's stage, and the dashboard sliding over it; `.mode-3d` is set by the script once WebGL works. */
const STAGE_STYLE = `
[hidden]{display:none!important}
.mode-3d body{overflow:hidden}
.mode-3d .hero{display:none}
.stage{position:relative;height:100vh;height:100dvh;min-height:420px;overflow:hidden;background:#070b1a;-webkit-user-select:none;user-select:none}
.stage canvas{position:absolute;inset:0;display:block;width:100%;height:100%;touch-action:none;outline:none}
.stage.pointing canvas{cursor:pointer}
.glass{background:rgba(9,13,31,.66);border:1px solid rgba(160,175,230,.14);border-radius:16px;-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px);box-shadow:0 12px 40px rgba(0,0,0,.35)}
.stage-intro{position:absolute;top:18px;left:18px;max-width:min(430px,calc(100% - 190px));padding:16px 20px 14px;pointer-events:none}
.stage-intro .eyebrow{margin:0 0 6px;font-size:11px}
.stage-headline{margin:0;font-size:clamp(19px,2.1vw,26px);line-height:1.22;font-weight:650;letter-spacing:-.01em}
.stage-briefing{margin:8px 0 0;font-size:14px;line-height:1.45;color:#cfd5ea}
.legend3d{display:flex;flex-wrap:wrap;gap:4px 14px;margin:12px 0 0;padding:0;list-style:none;font-size:12.5px;color:var(--muted)}
.legend3d li{display:flex;align-items:center;gap:6px}
.sw{display:inline-block;width:9px;height:12px;border-radius:2px}
.sw-lit{background:#ffb547;box-shadow:0 0 8px #ffb547}
.sw-held{background:#ff5a4e;box-shadow:0 0 8px #ff5a4e}
.sw-in_progress{background:#7fb2ff;box-shadow:0 0 6px #7fb2ff}
.sw-deferred{background:#5d4b91}
.sw-pending{background:#1c2442;box-shadow:inset 0 0 0 1px #3a4677}
.sw-lamp{width:7px;height:7px;border-radius:50%;background:#ffd27a;box-shadow:0 0 6px #ffd27a}
.sw-sonar{width:7px;height:7px;background:#ff3b30}
.stage-hint{margin:10px 0 0;font-size:12.5px;color:#8f99bf}
.stage-gazette{display:inline-block;margin-top:10px;color:var(--amber);font-size:13px;font-weight:600;text-underline-offset:3px;pointer-events:auto}
.stage-actions{position:absolute;top:18px;right:18px;display:flex;flex-wrap:wrap;justify-content:flex-end;gap:10px;max-width:calc(100% - 36px)}
.pill-button{font:inherit;font-size:14px;font-weight:600;color:var(--text);background:rgba(9,13,31,.72);border:1px solid #3a4677;border-radius:999px;padding:9px 18px;cursor:pointer;-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px)}
.pill-button:hover,.pill-button:focus-visible{border-color:var(--amber);outline:none}
.pill-button.primary{background:var(--amber);border-color:var(--amber);color:#1d1406;box-shadow:0 0 24px rgba(255,181,71,.28)}
.pill-button.primary:hover,.pill-button.primary:focus-visible{background:#ffc66e}
.hover-label{position:absolute;left:0;top:0;padding:5px 10px;border-radius:8px;background:rgba(9,13,31,.88);border:1px solid rgba(255,181,71,.35);font-size:13px;white-space:nowrap;pointer-events:none;will-change:transform}
.hover-label small{margin-left:6px;color:var(--muted)}
.info-card{position:absolute;top:76px;right:18px;width:min(360px,calc(100% - 36px));max-height:calc(100% - 190px);overflow:auto;padding:18px 20px 20px;animation:card-in .25s ease-out}
.info-card h2{margin:0 34px 2px 0;font-size:20px;line-height:1.3;word-break:break-all}
.card-path{margin:0 0 10px;color:var(--muted);font-size:13px;word-break:break-all}
.card-close{position:absolute;top:12px;right:12px;width:30px;height:30px;border-radius:50%;border:1px solid #3a4677;background:transparent;color:var(--text);font:18px/1 system-ui,sans-serif;cursor:pointer}
.card-close:hover,.card-close:focus-visible{border-color:var(--amber);outline:none}
.status-pill{display:inline-block;padding:2px 10px;border-radius:999px;font-size:12px;font-weight:650;letter-spacing:.03em;background:#1c2442;color:#cfd5ea}
.status-pill.st-lit{background:rgba(255,181,71,.16);color:#ffc56e}
.status-pill.st-held{background:rgba(255,90,78,.16);color:#ff8b80}
.status-pill.st-in_progress{background:rgba(127,178,255,.16);color:#a9c9ff}
.status-pill.st-deferred{background:rgba(124,103,190,.2);color:#b9a8f0}
.info-card dl{display:grid;grid-template-columns:auto 1fr;gap:6px 14px;margin:14px 0 0;font-size:14px}
.info-card dt{color:var(--muted)}
.info-card dd{margin:0;overflow-wrap:anywhere}
.info-card ul{margin:4px 0 0;padding-left:18px;color:#cfd5ea;font-size:13px}
.card-link{display:inline-block;margin-top:14px;color:var(--amber);font-size:14px;text-underline-offset:3px}
.card-patch{margin-top:14px;font-size:14px}
.card-patch summary{cursor:pointer;color:var(--amber);font-weight:600}
.card-patch p{margin:8px 0 6px;color:var(--muted);font-size:13px}
.card-patch pre{margin:0;max-height:260px;overflow:auto;padding:10px 12px;background:rgba(0,0,0,.35);border:1px solid var(--line);border-radius:8px;font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre;-webkit-user-select:text;user-select:text}
@keyframes card-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
.stage .replay{position:absolute;left:50%;bottom:18px;transform:translateX(-50%);width:min(760px,calc(100% - 36px));max-width:none;margin:0;padding:10px 12px 10px 14px;background:rgba(9,13,31,.7);border:1px solid rgba(160,175,230,.14);border-radius:999px;-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px);box-shadow:0 12px 40px rgba(0,0,0,.35)}
.stage .clock{font-size:18px}
.stage .caption{bottom:calc(100% + 14px);font-size:15px}
.dash-close{position:sticky;top:16px;float:right;z-index:2;margin:16px 18px 0 0}
.mode-3d .dashboard{position:fixed;inset:0;z-index:20;overflow-y:auto;background:var(--bg);transform:translateX(100%);visibility:hidden;transition:transform .5s cubic-bezier(.22,.8,.24,1),visibility 0s linear .5s}
.mode-3d .dashboard.open{transform:none;visibility:visible;transition:transform .5s cubic-bezier(.22,.8,.24,1)}
@media (max-width:640px){.stage-intro{top:70px;max-width:calc(100% - 36px);padding:12px 14px}.legend3d{display:none}.stage .replay{border-radius:22px}.info-card{top:auto;right:12px;bottom:128px;left:12px;width:auto;max-height:42%}}
@media (prefers-reduced-motion:reduce){.mode-3d .dashboard,.mode-3d .dashboard.open{transition:none}.info-card{animation:none}}
`;

/** The Morning Ledger as one self-contained HTML page: no fonts, images, scripts or styles from elsewhere. */
export function renderHtml(model: ReportModel, options: HtmlOptions = {}): string {
  const offset = options.utcOffsetMinutes ?? 0;
  const day = new Date(Date.parse(model.generatedAt) + offset * 60_000).toISOString().slice(0, 10);
  const written = `${formatClock(model.generatedAt, offset)} ${formatOffset(offset)} on ${day}`;
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${esc(`The Morning Ledger · ${model.counts.lit} of ${model.total} lit`)}</title>`,
    `<style>${STYLE}${STAGE_STYLE}</style>`,
    '</head>',
    '<body>',
    stage(model),
    '<header class="hero">',
    renderCity(model, offset),
    replayControls(model, offset),
    '</header>',
    '<div id="dashboard" class="dashboard">',
    '<button type="button" id="close-dashboard" class="pill-button dash-close" hidden>Close</button>',
    '<main>',
    `<p class="eyebrow">The Morning Ledger · ${esc(model.repoName)}</p>`,
    `<h1>${esc(headline(model))}</h1>`,
    `<p class="sub">${esc(subline(model))}</p>`,
    `<p class="gazette-line">${gazetteLink('gazette-link', 'Read the Lamplighter Gazette')} \u00b7 the night on one front page, what went wrong first</p>`,
    briefingBlock(model),
    statTilesHtml(model),
    promotionLine(model),
    section('curve', 'The crew got better through the night', renderCurve(model.curve)),
    section('held', 'Needs a human', heldTable(model) + sonarNotesList(model) + promotionNotes(model)),
    section('sonar', 'SonarQube on the migrated files', sonarBlock(model, offset)),
    section('lessons', 'Lessons learned tonight', lessonsList(model)),
    section('omega', 'Omega under the hood', `<p class="muted">${esc(omegaSentence(model.omega))}</p>`),
    section('log', "The night's log", incidentLog(model, offset)),
    '</main>',
    '<footer>',
    '<p>Built with Tirion, Omega and SonarQube. Lamplighter, for the Night Shift hackathon.</p>',
    `<p>Written at ${esc(written)} from run ${esc(model.runId)} · a night of ${esc(formatDuration(model.night.durationMs))}.</p>`,
    '</footer>',
    '</div>',
    cityDataScript(model, offset),
    `<script>${clientBundle()}</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}
