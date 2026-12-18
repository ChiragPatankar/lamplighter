import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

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

const RELATIVE_IMPORT = /\b(?:import|export)\s+(?:[\w$*{},\s]+?\s+from\s+)?['"](\.\.?\/[^'"]+)['"]/g;

export function parseRelativeImports(source: string): string[] {
  return [...source.matchAll(RELATIVE_IMPORT)].map((match) => match[1]);
}

function listJsFiles(repoDir: string, dir: string): string[] {
  return readdirSync(join(repoDir, dir), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => posix.join(dir, entry.name));
}

function resolveImports(repoDir: string, path: string): string[] {
  const source = readFileSync(join(repoDir, path), 'utf8');
  const resolved = parseRelativeImports(source).map((specifier) => posix.join(posix.dirname(path), specifier));
  return [...new Set(resolved)];
}

function findTestFile(repoDir: string, path: string, sourceRoot: string, testDir: string): string | undefined {
  const prefix = `${sourceRoot}/`;
  if (!path.startsWith(prefix)) {
    return undefined;
  }
  const testFile = posix.join(testDir, path.slice(prefix.length));
  return existsSync(join(repoDir, testFile)) ? testFile : undefined;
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
