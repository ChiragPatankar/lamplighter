import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  importNames,
  learnFromFailure,
  LessonBook,
  lessonInput,
  parseLesson,
  recallLessons,
  recallQuery,
  type LessonRequest,
} from '../src/lessons.ts';
import { fakeLessons, gitRepo, tempDir, testConfig, testCrew } from './helpers.ts';

const CURRY = 'Curried functions built with _curry2 or _curry3 need overloaded signatures or generics, not a single any-typed signature.';
const EXPORTS = 'When a module default-exports a function, keep the export default and do not switch to named exports, or require() callers break.';
const REQUEST: LessonRequest = { path: 'source/adjust.js', failedCheck: 'typecheck', failure: "TS7006: Parameter 'fn' implicitly has an 'any' type." };

function book(): LessonBook {
  return new LessonBook(join(tempDir('lessons'), 'state', 'lessons.json'));
}

test('parseLesson reads plain JSON and normalizes the tags', () => {
  assert.deepEqual(parseLesson(`{"lesson": "  Keep   the default export. ", "tags": ["Exports", "exports", " ", 3, "esm", "cjs", "x"]}`), {
    text: 'Keep the default export.',
    tags: ['exports', 'esm', 'cjs'],
  });
});

test('parseLesson finds JSON in code fences or prose, and tolerates missing tags', () => {
  assert.deepEqual(parseLesson('Here is the lesson:\n```json\n{"lesson": "Type index arguments as number.", "tags": ["index"]}\n```\nGood luck!'), {
    text: 'Type index arguments as number.',
    tags: ['index'],
  });
  assert.deepEqual(parseLesson('Sure {not json} so: {"lesson": "Keep arity.", "tags": "arity"} done'), { text: 'Keep arity.', tags: [] });
});

test('parseLesson strips <think> blocks, closed or not', () => {
  const thinking = '<think>Maybe {"lesson": "wrong one"}? Let me think.</think>\n{"lesson": "Keep null handling identical.", "tags": ["null"]}';
  assert.deepEqual(parseLesson(thinking), { text: 'Keep null handling identical.', tags: ['null'] });
  assert.equal(parseLesson('<think>{"lesson": "unfinished thought"}'), undefined);
});

test('parseLesson finds no lesson in garbage', () => {
  for (const reply of ['', 'I could not think of a lesson.', '{"lesson": ""}', '{"tip": "x"}', '{"lesson": 42}', '[1, 2]', '{broken']) {
    assert.equal(parseLesson(reply), undefined, reply);
  }
});

test('parseLesson caps an overlong lesson', () => {
  const lesson = parseLesson(JSON.stringify({ lesson: 'word '.repeat(200), tags: [] }));
  assert.equal(lesson?.text.length, 400);
  assert.ok(lesson?.text.endsWith('…'));
});

test('lessonInput gives the file, the failing check and the failure', () => {
  assert.equal(
    lessonInput(REQUEST),
    "File: source/adjust.js\nFailing check: typecheck\nFailure:\nTS7006: Parameter 'fn' implicitly has an 'any' type.",
  );
});

test('the recall query holds the path, the imported names and the start of the code', () => {
  const source = "import _curry3 from './internal/_curry3.js';\nimport { a, b } from \"./ab.js\";\nimport './side-effect.mjs';\n" +
    Array.from({ length: 50 }, (_, index) => `line ${index}`).join('\n');
  assert.deepEqual(importNames(source), ['_curry3', 'ab', 'side-effect']);
  const query = recallQuery('source/adjust.js', source).split('\n');
  assert.deepEqual(query.slice(0, 3), ['source/adjust.js', '_curry3 ab side-effect', "import _curry3 from './internal/_curry3.js';"]);
  assert.equal(query.length, 2 + 40);
});

test('the lesson book stores a lesson once and skips near-duplicates', async () => {
  const lessons = book();
  assert.equal((await lessons.add({ text: CURRY, tags: ['curry'] }, REQUEST)).stored, true);

  const again = await lessons.add({ text: CURRY, tags: ['curry'] }, REQUEST);
  const reworded = await lessons.add({ text: 'Curried functions built with _curry2 need overloaded signatures or generics instead of any.', tags: [] }, REQUEST);
  const different = await lessons.add({ text: EXPORTS, tags: ['exports'] }, REQUEST);

  assert.deepEqual(again, { stored: false, duplicateOf: CURRY });
  assert.deepEqual(reworded, { stored: false, duplicateOf: CURRY });
  assert.equal(different.stored, true);
});

test('the lesson book recalls relevant lessons above the minimum score, with the file that taught them', async () => {
  const file = join(tempDir('lessons'), 'lessons.json');
  const lessons = new LessonBook(file);
  await lessons.add({ text: CURRY, tags: ['curry'] }, REQUEST);
  await lessons.add({ text: EXPORTS, tags: ['exports'] }, { ...REQUEST, path: 'source/always.js' });

  // A fresh book on the same file: the lessons are on disk.
  const recalled = await new LessonBook(file).recall('source/propEq.js\nexport default function: keep the default export, named exports break require callers');

  assert.deepEqual(
    recalled.map((lesson) => [lesson.text, lesson.learnedFrom]),
    [[EXPORTS, 'source/always.js']],
  );
  assert.deepEqual(await lessons.recall('banana spaceship'), []);
});

test('the lesson book lists every lesson, oldest first, with its tags and the file that taught it', async () => {
  const file = join(tempDir('lessons'), 'lessons.json');
  const lessons = new LessonBook(file);
  await lessons.add({ text: CURRY, tags: ['curry'] }, REQUEST);
  await lessons.add({ text: EXPORTS, tags: ['exports', 'cjs'] }, { ...REQUEST, path: 'source/always.js', failedCheck: 'test' });

  const listed = await new LessonBook(file).list();

  assert.deepEqual(
    listed.map(({ text, tags, learnedFrom, failedCheck }) => ({ text, tags, learnedFrom, failedCheck })),
    [
      { text: CURRY, tags: ['curry'], learnedFrom: 'source/adjust.js', failedCheck: 'typecheck' },
      { text: EXPORTS, tags: ['exports', 'cjs'], learnedFrom: 'source/always.js', failedCheck: 'test' },
    ],
  );
  assert.ok(listed.every((lesson) => lesson.id !== '' && !Number.isNaN(Date.parse(lesson.learnedAt))));
  assert.deepEqual(await book().list(), []);
});

test('the Night Clerk learns a lesson from a failure', async () => {
  const crew = testCrew(testConfig(gitRepo()));
  const lessons = fakeLessons(crew.stateDir, `<think>hmm</think>{"lesson": "${CURRY}", "tags": ["curry", "generics"]}`);
  crew.lessons = lessons;

  const lesson = await learnFromFailure(crew, REQUEST);

  assert.deepEqual(lesson, { text: CURRY, tags: ['curry', 'generics'] });
  assert.deepEqual(lessons.requests, [REQUEST]);
  assert.deepEqual(crew.log.lines, [`[nightclerk] learned: ${CURRY}`]);
  assert.deepEqual(crew.log.events, [{ agent: 'nightclerk', event: 'lesson_learned' }]);
  assert.equal((await lessons.book.recall(CURRY)).length, 1);
});

test('the Night Clerk does not store a lesson it already knows', async () => {
  const crew = testCrew(testConfig(gitRepo()));
  crew.lessons = fakeLessons(crew.stateDir, JSON.stringify({ lesson: CURRY, tags: ['curry'] }));

  await learnFromFailure(crew, REQUEST);
  assert.equal(await learnFromFailure(crew, { ...REQUEST, path: 'source/update.js' }), undefined);

  assert.equal(crew.log.lines.at(-1), `[nightclerk] already knew: ${CURRY}`);
  assert.equal((await crew.lessons.book.recall(CURRY)).length, 1);
});

test('a failing, empty or hanging lesson writer is logged and never stops the shift', async () => {
  const crew = testCrew(testConfig(gitRepo()));
  const cases: Array<[(request: LessonRequest) => Promise<string>, string]> = [
    [() => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:11434')), 'could not learn from source/adjust.js: connect ECONNREFUSED 127.0.0.1:11434'],
    [() => Promise.resolve('No lesson today.'), 'no lesson from source/adjust.js: the reply held none'],
    [() => new Promise<string>(() => undefined), 'could not learn from source/adjust.js: timed out after 0s'],
  ];
  for (const [reply, line] of cases) {
    crew.lessons = { ...fakeLessons(crew.stateDir, reply), timeoutMs: 50 };
    assert.equal(await learnFromFailure(crew, REQUEST), undefined);
    assert.equal(crew.log.lines.at(-1), `[nightclerk] ${line}`);
  }
});

test('a crew without lessons neither learns nor recalls', async () => {
  const crew = testCrew(testConfig(gitRepo()));
  assert.equal(await learnFromFailure(crew, REQUEST), undefined);
  assert.deepEqual(await recallLessons(crew, 'source/a.js'), []);
  assert.deepEqual([crew.log.lines, crew.log.events], [[], []]);
});
