import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { parseRelativeImports, RAMDA_SURVEY, surveyRepo } from '../src/surveyor.ts';

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
  }
}

function fakeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'lamplighter-survey-'));
  writeFiles(root, {
    'source/internal/_curry1.js': 'export default function _curry1(fn) { return fn; }\n',
    'source/internal/_helper.js': "import _curry1 from './_curry1.js';\nexport default _curry1;\n",
    'source/always.js': "import _curry1 from './internal/_curry1.js';\nexport default _curry1;\n",
    'source/even.js': "import odd from './odd.js';\nexport default odd;\n",
    'source/odd.js': "import {\n  default as even\n} from './even.js';\nimport _helper from './internal/_helper.js';\nexport default even;\n",
    'source/index.js': "export { default as always } from './always.js';\n",
    'test/always.js': '',
    'test/odd.js': '',
  });
  return root;
}

test('parses relative imports and re-exports', () => {
  const source = [
    "import _curry2 from './internal/_curry2.js';",
    "import { a,\n  b } from '../shared.js';",
    "export { default as map } from './map.js';",
    "export * from './all.js';",
    "import './side-effect.js';",
    "import fs from 'node:fs';",
    "export default function f() { return './not-an-import.js'; }",
  ].join('\n');
  assert.deepEqual(parseRelativeImports(source), [
    './internal/_curry2.js',
    '../shared.js',
    './map.js',
    './all.js',
    './side-effect.js',
  ]);
});

test('pins which import forms count, and which do not', () => {
  const source = [
    'import * as R from "./index.js";',
    "import def, { x as y, $z } from './double.js';",
    "export { a }\nfrom './split.js';",
    "import\tdefault_ from\t'./tabs.js'",
    "import x from 'pkg'; import y from './after-package.js';",
    "import{ a } from './no-space-after-keyword.js';",
    "import x from'./no-space-after-from.js';",
    "import from './from-alone.js';",
    "import x as './no-from.js';",
    "export const path = './assigned.js';",
    "reimport './not-a-keyword.js';",
    "import './';",
    "import '.hidden.js';",
    "import '../up.js'; export * from \"../../two-up.js\";",
    "import 'unclosed.js",
  ].join('\n');
  assert.deepEqual(parseRelativeImports(source), [
    './index.js',
    './double.js',
    './split.js',
    './tabs.js',
    './after-package.js',
    '../up.js',
    '../../two-up.js',
  ]);
  assert.deepEqual(parseRelativeImports("import a from './a.js"), []);
  assert.deepEqual(parseRelativeImports(''), []);
});

test('parses a long run of whitespace after the keyword in linear time', () => {
  const source = `import${' '.repeat(100_000)}x`;
  assert.deepEqual(parseRelativeImports(`${source}\nimport './a.js';`), ['./a.js']);
  assert.deepEqual(parseRelativeImports(`import${'\t'.repeat(100_000)}'./b.js'`), ['./b.js']);
});

test('refuses to survey a directory outside the repo', () => {
  const repo = fakeRepo();
  assert.throws(() => surveyRepo(repo, { include: ['../elsewhere'] }), /repo file must stay inside/);
  assert.throws(() => surveyRepo(repo, { include: [resolve(repo, '..')] }), /repo file must stay inside/);
});

test('orders files leaves first, breaking cycles alphabetically', () => {
  const survey = surveyRepo(fakeRepo(), RAMDA_SURVEY);
  assert.deepEqual(
    survey.files.map((file) => file.path),
    ['source/internal/_curry1.js', 'source/always.js', 'source/internal/_helper.js', 'source/even.js', 'source/odd.js'],
  );
  assert.deepEqual(survey.cycleBreaks, ['source/even.js']);
});

test('maps files to their tests and counts imports', () => {
  const survey = surveyRepo(fakeRepo(), RAMDA_SURVEY);
  const byPath = new Map(survey.files.map((file) => [file.path, file]));

  assert.equal(byPath.get('source/always.js')?.testFile, 'test/always.js');
  assert.equal(byPath.get('source/odd.js')?.testFile, 'test/odd.js');
  assert.equal(byPath.get('source/even.js')?.testFile, undefined);
  assert.equal(byPath.get('source/internal/_helper.js')?.testFile, undefined);

  assert.deepEqual(byPath.get('source/odd.js')?.imports, ['source/even.js', 'source/internal/_helper.js']);
  assert.equal(byPath.get('source/odd.js')?.importCount, 2);
  assert.equal(byPath.get('source/internal/_curry1.js')?.importCount, 0);
  assert.equal(byPath.has('source/index.js'), false);
});

const ramdaDir = resolve('../ramda');

/** Why the real-checkout survey cannot run: no ../ramda, or one a night shift has already migrated in part. */
function ramdaSkip(): string | false {
  if (!existsSync(join(ramdaDir, 'source'))) {
    return 'no ../ramda checkout';
  }
  return existsSync(join(ramdaDir, 'source/internal/_curry1.js')) ? false : '../ramda is already migrated in part';
}

test('surveys the real Ramda checkout', { skip: ramdaSkip() }, () => {
  const paths = surveyRepo(ramdaDir, RAMDA_SURVEY).files.map((file) => file.path);

  assert.ok(paths.length > 300, `expected more than 300 files, found ${paths.length}`);
  assert.ok(!paths.includes('source/index.js'));
  assert.ok(paths.indexOf('source/internal/_curry1.js') < paths.indexOf('source/always.js'));
  assert.ok(paths.indexOf('source/internal/_curry1.js') >= 0);
});
