import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { resolveInside } from './paths.ts';
import { isWhitespace } from './text.ts';

export interface SurveyOptions {
  /** Directories (relative to the repo, not recursive) whose .js files are migrated. */
  include: readonly string[];
  /** Files (relative to the repo) to leave out. */
  exclude?: readonly string[];
  /** Root that test paths mirror: source/adjust.js -> test/adjust.js. */
  sourceRoot?: string;
  testDir?: string;
}

export interface SurveyedFile {
  path: string;
  /** Relative imports, resolved to repo-relative paths. */
  imports: string[];
  importCount: number;
  testFile?: string;
}

export interface Survey {
  /** Files in dependency order: every file comes after the files it imports. */
  files: SurveyedFile[];
  /** Files placed before some of their dependencies to break an import cycle. */
  cycleBreaks: string[];
}

export const RAMDA_SURVEY: SurveyOptions = {
  include: ['source', 'source/internal'],
  exclude: ['source/index.js'],
};

/** Where an import or re-export may begin: the keyword, followed by whitespace. */
const IMPORT_KEYWORD = /\b(?:import|export)(?=\s)/g;
/** The characters of an import clause such as `{ a, b as c }`, `* as ns` or `def, { x }`. */
const CLAUSE_CHARS = /^[\w$*{},\s]*$/;
/** A relative module specifier: `./` or `../` and at least one more character. */
const RELATIVE_SPECIFIER = /^\.\.?\/[^'"]/;

function indexOfQuote(source: string, from: number): number {
  for (let index = from; index < source.length; index += 1) {
    if (source[index] === "'" || source[index] === '"') {
      return index;
    }
  }
  return -1;
}

/** Whether the text between the keyword and the quote is whitespace, or whitespace, a clause, and ` from `. */
function isImportGap(gap: string): boolean {
  const beforeFrom = gap.trimEnd();
  if (beforeFrom === '') {
    return true;
  }
  if (beforeFrom.length === gap.length || !beforeFrom.endsWith('from')) {
    return false;
  }
  // Whitespace, a clause of at least one character, then whitespace before `from`.
  const clause = beforeFrom.slice(0, -'from'.length);
  return clause.length >= 3 && isWhitespace(clause[0]) && isWhitespace(clause.at(-1) ?? '') && CLAUSE_CHARS.test(clause);
}

/**
 * The relative specifiers of a module's imports and re-exports, in source order: `import x from './x.js'`,
 * `import './y.js'`, `export * from '../z.js'`. The specifier is the first quoted string after the keyword.
 */
export function parseRelativeImports(source: string): string[] {
  const specifiers: string[] = [];
  const keyword = new RegExp(IMPORT_KEYWORD);
  for (let match = keyword.exec(source); match !== null; match = keyword.exec(source)) {
    const afterKeyword = match.index + match[0].length;
    const open = indexOfQuote(source, afterKeyword);
    const close = open === -1 ? -1 : indexOfQuote(source, open + 1);
    if (close === -1) {
      break;
    }
    const specifier = source.slice(open + 1, close);
    if (isImportGap(source.slice(afterKeyword, open)) && RELATIVE_SPECIFIER.test(specifier)) {
      specifiers.push(specifier);
      keyword.lastIndex = close + 1;
    }
  }
  return specifiers;
}

/** The absolute path of a repo-relative path, refused unless it stays inside the repo. */
function inRepo(repoDir: string, path: string): string {
  return resolveInside(repoDir, path, 'repo file');
}

function listJsFiles(repoDir: string, dir: string): string[] {
  return readdirSync(inRepo(repoDir, dir), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => posix.join(dir, entry.name));
}

function resolveImports(repoDir: string, path: string): string[] {
  const source = readFileSync(inRepo(repoDir, path), 'utf8');
  const resolved = parseRelativeImports(source).map((specifier) => posix.join(posix.dirname(path), specifier));
  return [...new Set(resolved)];
}

function findTestFile(repoDir: string, path: string, sourceRoot: string, testDir: string): string | undefined {
  const prefix = `${sourceRoot}/`;
  if (!path.startsWith(prefix)) {
    return undefined;
  }
  const testFile = posix.join(testDir, path.slice(prefix.length));
  return existsSync(inRepo(repoDir, testFile)) ? testFile : undefined;
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : Number(a > b);
}

function alphabeticallyFirst(values: Iterable<string>): string {
  return [...values].sort(compareCodePoints)[0];
}

/** Walks unmet dependencies until a file repeats; returns the alphabetically first file on that cycle. */
function findCycleFile(unmet: Map<string, Set<string>>): string {
  const walked: string[] = [];
  let current = alphabeticallyFirst(unmet.keys());
  while (!walked.includes(current)) {
    walked.push(current);
    current = alphabeticallyFirst(unmet.get(current) ?? []);
  }
  return alphabeticallyFirst(walked.slice(walked.indexOf(current)));
}

/** Topological order, leaves first, ties and cycle breaks resolved alphabetically. */
export function dependencyOrder(dependencies: Map<string, Set<string>>): { order: string[]; cycleBreaks: string[] } {
  const unmet = new Map([...dependencies].map(([file, deps]) => [file, new Set(deps)]));
  const order: string[] = [];
  const cycleBreaks: string[] = [];

  while (unmet.size > 0) {
    const ready = [...unmet].filter(([, deps]) => deps.size === 0).map(([file]) => file);
    let next: string;
    if (ready.length > 0) {
      next = alphabeticallyFirst(ready);
    } else {
      next = findCycleFile(unmet);
      cycleBreaks.push(next);
    }
    order.push(next);
    unmet.delete(next);
    for (const deps of unmet.values()) {
      deps.delete(next);
    }
  }
  return { order, cycleBreaks };
}

export function surveyRepo(repoDir: string, options: SurveyOptions): Survey {
  const { include, exclude = [], sourceRoot = 'source', testDir = 'test' } = options;
  const paths = include.flatMap((dir) => listJsFiles(repoDir, dir)).filter((path) => !exclude.includes(path));
  const inScope = new Set(paths);

  const imports = new Map(paths.map((path) => [path, resolveImports(repoDir, path)]));
  const dependencies = new Map(
    [...imports].map(([path, targets]) => [path, new Set(targets.filter((target) => inScope.has(target)))]),
  );
  const { order, cycleBreaks } = dependencyOrder(dependencies);

  const files = order.map((path) => {
    const fileImports = imports.get(path) ?? [];
    return {
      path,
      imports: fileImports,
      importCount: fileImports.length,
      testFile: findTestFile(repoDir, path, sourceRoot, testDir),
    };
  });
  return { files, cycleBreaks };
}
