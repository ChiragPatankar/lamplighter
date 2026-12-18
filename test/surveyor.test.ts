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

test('surveys the real Ramda checkout', { skip: !existsSync(join(ramdaDir, 'source')) && 'no ../ramda checkout' }, () => {
  const paths = surveyRepo(ramdaDir, RAMDA_SURVEY).files.map((file) => file.path);

  assert.ok(paths.length > 300, `expected more than 300 files, found ${paths.length}`);
  assert.ok(!paths.includes('source/index.js'));
  assert.ok(paths.indexOf('source/internal/_curry1.js') < paths.indexOf('source/always.js'));
  assert.ok(paths.indexOf('source/internal/_curry1.js') >= 0);
});
