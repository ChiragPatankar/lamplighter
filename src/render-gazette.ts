/**
 * The Lamplighter Gazette: the night as an old broadsheet's front page, written next to the Morning Ledger. One
 * self-contained page (no scripts, fonts or images from elsewhere) that reads on a phone and prints on one sheet.
 * Every number comes from the report model; what went wrong comes first.
 */
import { gatherFacts, templateBriefing } from './briefing.ts';
import { heldReason, restartsText } from './night-moments.ts';
import {
  briefingSourceText,
  formatClock,
  formatDuration,
  formatNumber,
  type HeldFile,
  patchCommand,
  plural,
  type ReportModel,
  tirionCostAmount,
  tirionCostLabel,
  tirionCostNote,
} from './report.ts';
import { escapeHtml } from './render-html.ts';
import { NOTHING_WENT_WRONG, type Trouble, TROUBLE_GROUPS, troubles } from './went-wrong.ts';

/** Files a held group names in the Gazette before "and N more, in the Morning Ledger". */
const NAMES_PER_HELD_GROUP = 3;
const LEDGER = 'the Morning Ledger';

const esc = escapeHtml;

export interface GazetteOptions {
  /** Times and the date are shown at this UTC offset, in minutes. */
  utcOffsetMinutes?: number;
}

/** Items a column shows before "and N more", so the page still prints on one sheet. */
const MAX_PER_GROUP = 5;
const MAX_ADS = 6;
const MAX_LESSONS = 4;
const MAX_RULES = 6;
const HOUR_MS = 3_600_000;

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** The night's date at the page's offset, e.g. "Saturday, 19 December 2026". */
export function nightDate(model: ReportModel, utcOffsetMinutes: number): string {
  const day = new Date(Date.parse(model.night.start) + utcOffsetMinutes * 60_000);
  return `${DAYS[day.getUTCDay()]}, ${day.getUTCDate()} ${MONTHS[day.getUTCMonth()]} ${day.getUTCFullYear()}`;
}

/** "RAMDA STREET": the repo's name, as the street the lamps stand on. */
export function streetName(repoName: string): string {
  const name = repoName.slice(repoName.lastIndexOf('/') + 1);
  const words = name
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word !== '')
    .join(' ');
  return `${(words || 'THE MAIN').toUpperCase()} STREET`;
}

/** "RAMDA STREET" as "Ramda Street". */
function titleCase(text: string): string {
  return text
    .toLowerCase()
    .split(' ')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

export type GazetteAngle = 'dark' | 'power_cuts' | 'sonar' | 'held' | 'short' | 'big' | 'steady';

/** The numbers the headline rules look at. */
interface HeadlineFacts {
  lit: number;
  total: number;
  held: number;
  cuts: number;
  found: number;
  fixed: number;
  hours: number;
}

function headlineFacts(model: ReportModel): HeadlineFacts {
  const facts = gatherFacts(model);
  return {
    lit: model.counts.lit,
    total: model.total,
    held: model.counts.held,
    cuts: model.powerCuts.length,
    found: facts.sonar.found,
    fixed: facts.sonar.fixed,
    hours: model.night.durationMs / HOUR_MS,
  };
}

/** The angle of the night, by fixed rules in this order: the same night always gets the same front page. */
export function gazetteAngle(model: ReportModel): GazetteAngle {
  const facts = headlineFacts(model);
  if (facts.lit === 0) {
    return 'dark';
  }
  if (facts.cuts >= 2) {
    return 'power_cuts';
  }
  if (facts.found >= 5) {
    return 'sonar';
  }
  if (facts.held > facts.lit) {
    return 'held';
  }
  if (facts.hours < 2) {
    return 'short';
  }
  return facts.lit >= 100 || facts.lit === facts.total ? 'big' : 'steady';
}

/** The front page's headline, from the night's numbers alone, e.g. "212 LAMPS LIT ON RAMDA STREET". */
export function gazetteHeadline(model: ReportModel): string {
  const facts = headlineFacts(model);
  const street = streetName(model.repoName);
  const lit = formatNumber(facts.lit);
  const lamps = facts.lit === 1 ? 'LAMP' : 'LAMPS';
  switch (gazetteAngle(model)) {
    case 'dark':
      return `THE LAMPS STAYED DARK ON ${street}`;
    case 'power_cuts':
      return `${lit} ${lamps} LIT ON ${street} THROUGH ${restartsText(model.powerCuts).toUpperCase()}`;
    case 'sonar':
      return `SONARQUBE FINDS ${formatNumber(facts.found)} FAULTS ON ${street}; TIRION MENDS ${formatNumber(facts.fixed)}`;
    case 'held':
      return `${formatNumber(facts.held)} LAMPS REFUSE TO LIGHT ON ${street}`;
    case 'short':
      return `${lit} ${lamps} LIT ON ${street} IN A SHORT NIGHT`;
    case 'big':
      return `${lit} ${lamps} LIT ON ${street}`;
    default:
      return `${lit} OF ${formatNumber(facts.total)} LAMPS LIT ON ${street}`;
  }
}

/** The line under the headline: the night in three plain facts. */
export function gazetteDeck(model: ReportModel): string {
  const facts = headlineFacts(model);
  const parts = [
    `${formatNumber(facts.lit)} of ${formatNumber(facts.total)} files migrated in ${formatDuration(model.night.durationMs)}`,
    `${plural(facts.held, 'file')} held for a human`,
  ];
  if (facts.cuts > 0) {
    parts.push(`the crew came back from ${restartsText(model.powerCuts)}`);
  }
  const promotion = model.sonar.promotion;
  if (promotion) {
    parts.push(`${plural(promotion.merged, 'file')} merged into ${promotion.branch} after SonarQube passed ${promotion.merged === 1 ? 'it' : 'them'}`);
  }
  return `${parts.join('; ')}.`;
}

export type Weather = 'clear' | 'storm' | 'clouds' | 'fog' | 'closed';

export interface WeatherReport {
  weather: Weather;
  title: string;
  detail: string;
}

const WEATHER_WORDS: Readonly<Record<Exclude<Weather, 'closed'>, string>> = {
  clear: 'Clear skies over',
  storm: 'Storm over',
  clouds: 'Clouds over',
  fog: 'Fog over',
};

function gateWeather(place: string, gate: { status: string; checkedAt: string } | undefined, utcOffsetMinutes: number): WeatherReport {
  if (!gate) {
    return { weather: 'fog', title: `${WEATHER_WORDS.fog} ${place}`, detail: 'No quality gate reading yet' };
  }
  const weatherByGate: Readonly<Record<string, Exclude<Weather, 'closed'>>> = { OK: 'clear', ERROR: 'storm' };
  const weather = weatherByGate[gate.status] ?? 'clouds';
  return { weather, title: `${WEATHER_WORDS[weather]} ${place}`, detail: `Quality gate ${gate.status}, read at ${formatClock(gate.checkedAt, utcOffsetMinutes)}` };
}

/** The quality gates as weather: the main branch's, then the night's pull request's, as the ledger has them. */
export function weatherReport(model: ReportModel, utcOffsetMinutes = 0): WeatherReport[] {
  const { sonar } = model;
  if (!sonar.watched) {
    return [{ weather: 'closed', title: 'The weather station was closed', detail: 'The SonarQube Watch was off tonight: no quality gate was read' }];
  }
  const reports = [gateWeather(sonar.promotion?.branch ?? 'the main branch', sonar.qualityGate, utcOffsetMinutes)];
  if (sonar.pullRequestGate || sonar.promotion?.pullRequest) {
    reports.push(gateWeather('the pull request', sonar.pullRequestGate, utcOffsetMinutes));
  }
  return reports;
}

/**
 * The thermal receipt's lines: Tirion's own cost estimate ("not recorded" when it kept none), and the Night Clerk's
 * $0.00 only when it ran on a local Ollama model.
 */
export function receiptLines(model: ReportModel): Array<[label: string, value: string]> {
  const facts = gatherFacts(model);
  const lines: Array<[string, string]> = [
    ['Files lit', formatNumber(model.counts.lit)],
    ['Held', formatNumber(model.counts.held)],
    ['Tirion runs', formatNumber(model.tirion.runs)],
    ['SonarQube fixes', formatNumber(facts.sonar.fixed)],
    ['Hours worked', facts.hours.toFixed(1)],
    ['Restarts survived', formatNumber(model.restarts)],
    [tirionCostLabel(model.tirionCost), tirionCostAmount(model.tirionCost)],
  ];
  if (model.clerkModel?.startsWith('ollama:')) {
    lines.push(['Night Clerk (local)', '$0.00']);
  }
  return lines;
}

/** A street lamp, cut in wood. */
const WOODCUT = [
  '<svg class="woodcut" viewBox="0 0 120 160" role="img" aria-label="A street lamp, cut in wood">',
  '<g fill="none" stroke="#1d1a14" stroke-linecap="round">',
  '<path d="M60 16V4M40 24l-8-8M80 24l8-8M32 44H18M88 44h14M36 62l-9 5M84 62l9 5" stroke-width="2"/>',
  '<path d="M42 30h36l-7-9H49z" fill="#1d1a14"/>',
  '<path d="M45 30l5 34h20l5-34z" stroke-width="2.6"/>',
  '<path d="M60 30v34M47 46h26" stroke-width="1.4"/>',
  '<path d="M50 35l2.5 25M70 35l-2.5 25M53 33l1.5 9M67 33l-1.5 9" stroke-width="0.9"/>',
  '<path d="M60 56c-6-5-3-11 0-16 3 5 6 11 0 16z" fill="#1d1a14"/>',
  '<path d="M49 64h22l-4 7H53z" fill="#1d1a14"/>',
  '<path d="M57 71h6v69h-6z" fill="#1d1a14"/>',
  '<path d="M42 86h36" stroke-width="3"/>',
  '<path d="M54 98h12M54 106h12M54 114h12M54 122h12M54 130h12" stroke-width="0.9"/>',
  '<path d="M46 140h28l5 10H41z" fill="#1d1a14"/>',
  '<path d="M14 154h92M24 158h72" stroke-width="1.2"/>',
  '</g></svg>',
].join('');

/** The first `max` items, and how many more there are. */
function capped<T>(items: readonly T[], max: number): { shown: readonly T[]; more: number } {
  return { shown: items.slice(0, max), more: Math.max(0, items.length - max) };
}

function moreLine(more: number, where = LEDGER): string {
  return more === 0 ? '' : `<p class="more">and ${formatNumber(more)} more, in ${esc(where)}</p>`;
}

function troubleItem(trouble: Trouble): string {
  const label = trouble.label === undefined ? '' : `<strong>${esc(trouble.label)}:</strong> `;
  return `<li>${label}${esc(trouble.text)}</li>`;
}

/** A group's lines; the restarts are already cut down to a few and "and N more". */
function troubleList(group: string, items: readonly Trouble[]): string {
  const { shown, more } = capped(items, group === 'power' ? items.length : MAX_PER_GROUP);
  return `<ul>${shown.map(troubleItem).join('')}</ul>${moreLine(more)}`;
}

/** The same list, order and grouping as the pull request's comment, with fewer names per held group. */
function wrongColumn(model: ReportModel, utcOffsetMinutes: number): string {
  const all = troubles(model, { utcOffsetMinutes, names: NAMES_PER_HELD_GROUP, where: LEDGER });
  const body =
    all.length === 0
      ? `<p class="calm">${esc(NOTHING_WENT_WRONG)}</p>`
      : TROUBLE_GROUPS.map(([group, heading]) => {
          const items = all.filter((item) => item.group === group);
          return items.length === 0 ? '' : `<h4>${esc(heading)}</h4>${troubleList(group, items)}`;
        }).join('');
  return `<section class="col wrong" aria-labelledby="wrong"><p class="kicker">First, the bad news</p><h3 id="wrong">What went wrong</h3>${body}</section>`;
}

function leadColumn(model: ReportModel): string {
  const text = model.briefing?.text ?? templateBriefing(gatherFacts(model));
  const byline = model.briefing ? briefingSourceText(model.briefing.source) : 'Written from the night’s numbers';
  return [
    '<section class="col lead" aria-labelledby="lead">',
    '<h3 id="lead">The night in brief</h3>',
    `<p class="byline">By the Night Clerk · ${esc(byline)}</p>`,
    `<p class="dropcap">${esc(text)}</p>`,
    WOODCUT,
    `<p class="cut-caption">One of the ${formatNumber(model.total)} lamps on ${esc(titleCase(streetName(model.repoName)))}.</p>`,
    '</section>',
  ].join('');
}

function weatherBox(model: ReportModel, utcOffsetMinutes: number): string {
  const items = weatherReport(model, utcOffsetMinutes).map(
    (report) => `<li class="w-${report.weather}"><strong>${esc(report.title)}</strong><span>${esc(report.detail)}</span></li>`,
  );
  return `<section class="weather" aria-labelledby="weather"><h3 id="weather">Weather</h3><ul>${items.join('')}</ul></section>`;
}

/** One example message per rule, from the findings Tirion fixed: the ledger's words for what the rule wants. */
function ruleExamples(model: ReportModel): Map<string, string> {
  const examples = new Map<string, string>();
  for (const finding of model.files.flatMap((file) => file.sonar?.fixed ?? [])) {
    if (!examples.has(finding.rule)) {
      examples.set(finding.rule, finding.message);
    }
  }
  return examples;
}

function sonarBeat(model: ReportModel): string {
  const { sonar } = model;
  const heading = '<h3 id="sonar-beat">SonarQube’s beat</h3>';
  if (!sonar.watched) {
    return `<section class="beat" aria-labelledby="sonar-beat">${heading}<p>The SonarQube Watch was off tonight, so nothing was analyzed.</p></section>`;
  }
  const facts = gatherFacts(model);
  const left = facts.sonar.found - facts.sonar.fixed;
  const summary = `SonarQube found ${plural(facts.sonar.found, 'issue')} on the migrated files overnight. Tirion fixed ${formatNumber(facts.sonar.fixed)}; ${formatNumber(left)} ${left === 1 ? 'is' : 'are'} left for a human.`;
  const examples = ruleExamples(model);
  const { shown, more } = capped(sonar.fixedByRule, MAX_RULES);
  const rows = shown.map((entry) => {
    const example = examples.get(entry.rule);
    const what = example ? `<div class="example">${esc(example)}</div>` : '';
    return `<tr><td><code>${esc(entry.rule)}</code>${what}</td><td class="num">${formatNumber(entry.count)}</td></tr>`;
  });
  const table = rows.length === 0 ? '<p>No finding was fixed overnight.</p>' : `<table><thead><tr><th>Rule</th><th class="num">Fixed</th></tr></thead><tbody>${rows.join('')}</tbody></table>`;
  return `<section class="beat" aria-labelledby="sonar-beat">${heading}<p>${esc(summary)}</p>${table}${moreLine(more)}</section>`;
}

function receipt(model: ReportModel, utcOffsetMinutes: number): string {
  const lines = receiptLines(model).map(([label, value]) => `<dt>${esc(label)}</dt><dd>${esc(value)}</dd>`);
  return [
    '<section class="receipt" aria-label="The night’s receipt">',
    '<p class="r-head">LAMPLIGHTER &amp; CO.<br>NIGHT SHIFT RECEIPT</p>',
    `<p class="r-meta">${esc(nightDate(model, utcOffsetMinutes))}<br>${esc(model.runId)}</p>`,
    `<dl>${lines.join('')}</dl>`,
    `<p class="r-total"><span>TOTAL LAMPS LIT</span><span>${formatNumber(model.counts.lit)}</span></p>`,
    '<p class="r-foot">Thank you. Come again tonight.</p>',
    '</section>',
    `<p class="r-note">${esc(tirionCostNote(model.tirionCost))}</p>`,
  ].join('');
}

function notesColumn(model: ReportModel): string {
  const heading = '<h3 id="notes">Notes from the Night Clerk</h3>';
  if (model.lessons.length === 0) {
    return `<section class="col notes" aria-labelledby="notes">${heading}<p class="calm">Nothing failed tonight in a way worth remembering, so the Night Clerk wrote no notes.</p></section>`;
  }
  const { shown, more } = capped(model.lessons, MAX_LESSONS);
  const items = shown.map((lesson) => {
    const from = lesson.learnedFrom ? `<span class="from">learned from <code>${esc(lesson.learnedFrom)}</code></span>` : '';
    return `<li><q>${esc(lesson.text)}</q> ${from}</li>`;
  });
  return `<section class="col notes" aria-labelledby="notes">${heading}<ol>${items.join('')}</ol>${moreLine(more)}</section>`;
}

function advert(held: HeldFile, repoLocation: string): string {
  const pickUp = held.patch
    ? `Tirion’s last attempt is kept: run <code>${esc(patchCommand(held.patch))}</code> in <code>${esc(repoLocation)}</code>.`
    : 'No attempt was kept.';
  return `<div class="ad"><strong>${esc(held.path)}</strong>, held: ${esc(heldReason(held.check))}. ${pickUp}</div>`;
}

function classifieds(model: ReportModel): string {
  const { shown, more } = capped(model.held, MAX_ADS);
  const ads = shown.length === 0 ? ['<div class="ad">Wanted: nothing. No file needs a human this morning.</div>'] : shown.map((held) => advert(held, model.repoLocation));
  const pullRequest = model.sonar.promotion?.pullRequest;
  if (pullRequest) {
    ads.push(`<div class="ad"><strong>The night’s work</strong> awaits review in <a href="${esc(pullRequest.url)}">pull request #${pullRequest.number}</a>.</div>`);
  }
  return `<section class="col classifieds" aria-labelledby="classifieds"><h3 id="classifieds">Classifieds</h3><p class="classified-head">Needs a human</p>${ads.join('')}${moreLine(more)}</section>`;
}

const GAZETTE_STYLE = `
:root{color-scheme:light;--paper:#f2e9d4;--ink:#1d1a14;--faded:#5a5040;--red:#8c1d12}
*{box-sizing:border-box}
html{background:#d6c8aa}
body{margin:0;padding:24px 12px;color:var(--ink);font:16px/1.5 "Iowan Old Style","Palatino Linotype",Palatino,Georgia,"Times New Roman",serif}
.paper{max-width:1100px;margin:0 auto;padding:26px 32px 20px;background:var(--paper);box-shadow:0 2px 18px rgba(40,30,10,.3)}
.ears{display:flex;justify-content:space-between;align-items:center;gap:12px;font-size:11.5px;text-transform:uppercase;letter-spacing:.08em}
.ear{max-width:30%;border:1px solid var(--ink);padding:5px 8px;text-align:center;line-height:1.3}
.title{margin:4px 0;text-align:center;font:400 clamp(34px,7vw,78px)/1.05 "UnifrakturMaguntia","Old English Text MT","Engravers Old English","Goudy Text MT",Georgia,serif}
.dateline{display:flex;justify-content:space-between;flex-wrap:wrap;gap:4px 12px;border-top:3px double var(--ink);border-bottom:1px solid var(--ink);padding:5px 2px;font-size:12.5px;text-transform:uppercase;letter-spacing:.1em}
.headline{margin:16px 0 6px;text-align:center;font:800 clamp(27px,5vw,56px)/1.04 Georgia,"Times New Roman",serif;letter-spacing:-.01em}
.deck{margin:0 auto 14px;max-width:800px;text-align:center;font-style:italic;font-size:18px;color:var(--faded)}
.columns{display:grid;grid-template-columns:1.2fr 1.3fr 1fr;border-top:2px solid var(--ink)}
.columns.lower{grid-template-columns:1fr 1.3fr;border-top:1px solid var(--ink);margin-top:6px}
.col{padding:12px 16px 8px;border-right:1px solid var(--ink);min-width:0}
.col:last-child{border-right:0}
h3{margin:0 0 6px;padding-bottom:3px;border-bottom:1px solid var(--ink);font:700 18px/1.2 Georgia,serif;text-transform:uppercase;letter-spacing:.04em}
h4{margin:10px 0 3px;font:700 15px/1.25 Georgia,serif}
.kicker{margin:0 0 2px;color:var(--red);font-size:11.5px;font-weight:700;text-transform:uppercase;letter-spacing:.14em}
.wrong h3{color:var(--red);border-bottom:2px solid var(--red)}
ul,ol{margin:0 0 6px;padding-left:18px}
li{margin:2px 0;overflow-wrap:anywhere}
.more{margin:0 0 6px;font-size:13px;font-style:italic;color:var(--faded)}
.calm{font-style:italic}
.lead p{text-align:justify;hyphens:auto}
.dropcap::first-letter{float:left;font:700 56px/.8 Georgia,serif;padding:6px 6px 0 0}
.byline{margin:0 0 6px;font-size:13px;font-style:italic;color:var(--faded)}
.woodcut{display:block;width:104px;height:auto;margin:6px auto 2px}
.cut-caption{margin:0 0 6px;text-align:center;font-size:12px;font-style:italic;color:var(--faded)}
.weather ul{padding:0}
.weather li{list-style:none;margin:0 0 7px}
.weather strong{display:block;font-size:16px}
.weather strong::before{margin-right:6px}
.w-clear strong::before{content:"\\2600"}
.w-storm strong::before{content:"\\26C8"}
.w-clouds strong::before,.w-fog strong::before,.w-closed strong::before{content:"\\2601"}
.w-storm strong{color:var(--red)}
.weather span{font-size:13px;color:var(--faded)}
.beat{margin-top:10px}
table{width:100%;border-collapse:collapse;font-size:13.5px}
th,td{text-align:left;padding:3px 4px;border-bottom:1px dotted var(--faded);vertical-align:top}
.num{text-align:right;font-variant-numeric:tabular-nums}
.example{font-size:12.5px;font-style:italic;color:var(--faded)}
code{font:12.5px/1.3 "Courier New",Courier,monospace;overflow-wrap:anywhere}
q{font-style:italic}
.from{display:block;font-size:12.5px;color:var(--faded)}
.receipt{margin:12px auto 6px;max-width:260px;padding:12px 14px 10px;background:#fbfaf5;color:#222;font:13px/1.45 "Courier New",Courier,monospace;box-shadow:0 1px 5px rgba(0,0,0,.28)}
.receipt p{margin:0}
.r-head{text-align:center;font-weight:700}
.receipt .r-meta{text-align:center;font-size:11px;color:#555;margin:2px 0 6px;overflow-wrap:anywhere}
.receipt dl{display:grid;grid-template-columns:minmax(max-content,1fr) auto;margin:0;padding:4px 0;border-top:1px dashed #888;border-bottom:1px dashed #888}
.receipt dt{display:flex;align-items:baseline;white-space:nowrap}
.receipt dt::after{content:"";flex:1 1 auto;min-width:10px;margin:0 2px 0 4px;border-bottom:2px dotted #777}
.receipt dd{margin:0;padding-left:2px;text-align:right;white-space:nowrap}
.receipt .r-total{display:flex;justify-content:space-between;font-weight:700;margin:6px 0 2px}
.r-foot{text-align:center;font-size:11px}
.r-note{margin:0 auto 8px;max-width:260px;text-align:center;font-size:12px;font-style:italic;color:var(--faded)}
.classified-head{margin:0 0 6px;text-align:center;font-weight:700;letter-spacing:.2em;text-transform:uppercase}
.ad{margin:0 0 6px;padding:6px 8px;border:1px solid var(--ink);font-size:14px;overflow-wrap:anywhere}
.ad strong{font-variant:small-caps}
a{color:inherit}
footer{margin-top:8px;padding-top:6px;border-top:3px double var(--ink);font-size:12px;color:var(--faded);text-align:center}
footer p{margin:2px 0}
@media (max-width:820px){body{padding:0}.paper{padding:16px 14px}.columns,.columns.lower{grid-template-columns:1fr}.col{border-right:0;border-bottom:1px solid var(--ink);padding:10px 2px}.ears .ear:last-child{display:none}.ear{max-width:none}.deck{font-size:16px}}
@media print{@page{size:auto;margin:9mm}html,body{background:#fff;padding:0}body{font-size:9.5pt;line-height:1.3}.paper{max-width:none;padding:0;background:#fff;box-shadow:none}.title{font-size:40pt}.headline{margin:6px 0 3px;font-size:22pt}.deck{margin-bottom:6px;font-size:10.5pt}.columns{grid-template-columns:1.2fr 1.3fr 1fr}.columns.lower{grid-template-columns:1fr 1.3fr}.col{padding:5px 9px;border-right:1px solid #000;border-bottom:0}.ears .ear:last-child{display:block}h3{font-size:11.5pt}h4{font-size:10pt}.woodcut{width:64px}.receipt{box-shadow:none;border:1px dashed #000}.ad,.receipt,li{break-inside:avoid}a{text-decoration:none}}
`;

/** The Lamplighter Gazette, as one standalone page. */
export function renderGazette(model: ReportModel, options: GazetteOptions = {}): string {
  const offset = options.utcOffsetMinutes ?? 0;
  const date = nightDate(model, offset);
  const firstWeather = weatherReport(model, offset)[0];
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>The Lamplighter Gazette · ${esc(date)}</title>`,
    `<style>${GAZETTE_STYLE}</style>`,
    '</head>',
    '<body>',
    '<article class="paper">',
    '<header class="masthead">',
    `<div class="ears"><div class="ear">All the lamps that are fit to light</div><div class="ear">${esc(firstWeather.title)}</div></div>`,
    '<h1 class="title">The Lamplighter Gazette</h1>',
    `<div class="dateline"><span>${esc(date)}</span><span>${esc(model.repoName)} edition</span><span>Price: one lamp</span></div>`,
    '</header>',
    `<h2 class="headline">${esc(gazetteHeadline(model))}</h2>`,
    `<p class="deck">${esc(gazetteDeck(model))}</p>`,
    '<div class="columns">',
    wrongColumn(model, offset),
    leadColumn(model),
    `<div class="col side">${weatherBox(model, offset)}${sonarBeat(model)}${receipt(model, offset)}</div>`,
    '</div>',
    '<div class="columns lower">',
    notesColumn(model),
    classifieds(model),
    '</div>',
    '<footer>',
    `<p>Printed from the ledger and the night log of run ${esc(model.runId)}: every number on this page comes from them, none from a model.</p>`,
    '<p>The whole night, file by file: <a href="morning-ledger.html">the Morning Ledger</a>. Built with Tirion, Omega and SonarQube.</p>',
    '</footer>',
    '</article>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}
