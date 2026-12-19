import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { type ContentPart, runAgent } from '@future-agi/omega-core';
import { FileMemoryStore, InMemoryMemoryStore, type MemoryRecord, type MemorySearchResult } from '@future-agi/omega-memory';
import type { Crew } from './crew.ts';
import { excerpt } from './exec.ts';

/** A short, reusable lesson the Night Clerk took from a failed attempt. */
export interface Lesson {
  text: string;
  tags: string[];
}

/** What failed, as given to the lesson writer. */
export interface LessonRequest {
  path: string;
  /** The check that failed, e.g. "typecheck", "test" or "saboteur". */
  failedCheck: string;
  failure: string;
}

/** A lesson found for a file, with the file that taught it. */
export interface RecalledLesson {
  id: string;
  text: string;
  score: number;
  learnedFrom?: string;
}

/** A lesson as kept in the book, for the Morning Ledger. */
export interface LearnedLesson {
  id: string;
  text: string;
  tags: string[];
  learnedFrom?: string;
  failedCheck?: string;
  /** When the lesson was stored, ISO 8601. */
  learnedAt: string;
}

export type AddResult = { stored: true; id: string } | { stored: false; duplicateOf: string };

/** Asks a model for a lesson; returns its raw reply. Injectable so tests never need a model. */
export type LessonWriter = (request: LessonRequest, signal: AbortSignal) => Promise<string>;

/** The crew's memory of the night: where lessons are kept and who writes them. */
export interface CrewLessons {
  book: LessonBook;
  writer: LessonWriter;
  /** Cap on one lesson-writing call; defaults to LESSON_TIMEOUT_MS. */
  timeoutMs?: number;
}

export const LESSONS_FILE = 'lessons.json';
export const DEFAULT_LESSON_MODEL = 'ollama:qwen3:8b';
export const LESSON_TIMEOUT_MS = 90_000;
export const LESSON_IMPORTANCE = 0.7;
/** A new lesson whose best match scores at least this share of its own exact-match score is a duplicate. */
export const DUPLICATE_RATIO = 0.8;
/** Keyword scores grow by about 2 per shared keyword; 8 asks for roughly four in common with the file. */
export const MIN_RECALL_SCORE = 8;
export const RECALL_LIMIT = 3;
/** Lines of the file's code that go into the recall query. */
export const RECALL_SOURCE_LINES = 40;
const MAX_LESSON_CHARS = 400;
const MAX_TAGS = 3;
const MAX_FAILURE_CHARS = 1500;

export const LESSON_INSTRUCTIONS = [
  'You are the Night Clerk of a crew that migrates a JavaScript codebase to TypeScript, one file at a time.',
  'An attempt to migrate a file just failed, or SonarQube flagged a migrated file and the fix failed. Write ONE lesson of at most 2 sentences that would help a migrator avoid this kind of failure on OTHER files.',
  'For a SonarQube finding, say what SonarQube flags and what to write instead.',
  'Make it general: do not name this file or its functions, describe the pattern and what to do instead.',
  'Add 1 to 3 short lowercase tags for the topic (for example "curry", "generics", "null").',
  'Reply with JSON only: {"lesson": "...", "tags": ["..."]}',
].join('\n');

/** The lesson writer's input for one failure. */
export function lessonInput({ path, failedCheck, failure }: LessonRequest): string {
  return [`File: ${path}`, `Failing check: ${failedCheck}`, 'Failure:', excerpt(failure, MAX_FAILURE_CHARS)].join('\n');
}

function textOf(content: string | ContentPart[]): string {
  if (typeof content === 'string') {
    return content;
  }
  return content.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

/** A lesson writer backed by an Omega agent, e.g. `ollama:qwen3:8b` or `google:gemini-3.5-flash`. */
export function agentLessonWriter(model: string): LessonWriter {
  return async (request, signal) => {
    const output = await runAgent({ name: 'Night Clerk', instructions: LESSON_INSTRUCTIONS, model }, lessonInput(request), {
      run: { signal },
    });
    return textOf(output.content);
  };
}

const THINK_BLOCK = /<think>[\s\S]*?(?:<\/think>|$)/gi;
const FENCED_BLOCK = /```(?:json)?([\s\S]*?)```/gi;

/** Fenced blocks first, then every span from an opening brace to the last closing brace. */
function jsonCandidates(text: string): string[] {
  const fenced = [...text.matchAll(FENCED_BLOCK)].map((match) => match[1]);
  const end = text.lastIndexOf('}');
  const spans: string[] = [];
  for (let start = text.indexOf('{'); start !== -1 && start < end; start = text.indexOf('{', start + 1)) {
    spans.push(text.slice(start, end + 1));
  }
  return [...fenced, ...spans];
}

function tryParse(candidate: string): unknown {
  try {
    return JSON.parse(candidate);
  } catch {
    return undefined;
  }
}

function normalizeTags(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const tags = value
    .filter((tag): tag is string => typeof tag === 'string')
    .map((tag) => tag.trim().toLowerCase())
    .filter((tag) => tag !== '');
  return [...new Set(tags)].slice(0, MAX_TAGS);
}

function toLesson(value: unknown): Lesson | undefined {
  if (typeof value !== 'object' || value === null || !('lesson' in value) || typeof value.lesson !== 'string') {
    return undefined;
  }
  const text = value.lesson.replaceAll(/\s+/g, ' ').trim();
  if (text === '') {
    return undefined;
  }
  const capped = text.length > MAX_LESSON_CHARS ? `${text.slice(0, MAX_LESSON_CHARS - 1)}…` : text;
  return { text: capped, tags: normalizeTags('tags' in value ? value.tags : undefined) };
}

/** The lesson in a model's reply, which may wrap the JSON in prose, code fences or <think> blocks. */
export function parseLesson(reply: string): Lesson | undefined {
  const text = reply.replace(THINK_BLOCK, '');
  for (const candidate of jsonCandidates(text)) {
    const lesson = toLesson(tryParse(candidate));
    if (lesson) {
      return lesson;
    }
  }
  return undefined;
}

function lessonRecord(lesson: Lesson, source?: LessonRequest): Omit<MemoryRecord, 'id' | 'createdAt' | 'updatedAt'> {
  return {
    scope: 'global',
    kind: 'procedural',
    content: lesson.text,
    tags: lesson.tags,
    importance: LESSON_IMPORTANCE,
    ...(source ? { metadata: { learnedFrom: source.path, failedCheck: source.failedCheck } } : {}),
  };
}

/** `scopes` must be an array, or the store throws. */
function lessonQuery(text: string, limit: number) {
  return { text, limit, scopes: ['global' as const], kinds: ['procedural' as const] };
}

/** The score the lesson would get against an exact copy of itself, the yardstick for duplicates. */
async function selfScore(lesson: Lesson): Promise<number> {
  const scratch = new InMemoryMemoryStore();
  await scratch.put(lessonRecord(lesson));
  const [hit] = await scratch.search(lessonQuery(lesson.text, 1));
  return hit?.score ?? Number.POSITIVE_INFINITY;
}

function metadataString(record: MemoryRecord, key: string): string | undefined {
  const value = record.metadata?.[key];
  return typeof value === 'string' ? value : undefined;
}

function learnedFrom(result: MemorySearchResult): string | undefined {
  return metadataString(result.record, 'learnedFrom');
}

/**
 * The crew's lessons, kept in Omega memory on disk. `put` persists by itself: never call the store's
 * `flush`, which throws in this version.
 */
export class LessonBook {
  private readonly store: FileMemoryStore;

  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true });
    this.store = new FileMemoryStore(file);
  }

  /** Stores the lesson unless the book already holds one that says nearly the same. */
  async add(lesson: Lesson, source: LessonRequest): Promise<AddResult> {
    const [best] = await this.store.search(lessonQuery(lesson.text, 1));
    if (best && best.score >= DUPLICATE_RATIO * (await selfScore(lesson))) {
      return { stored: false, duplicateOf: best.record.content };
    }
    const record = await this.store.put(lessonRecord(lesson, source));
    return { stored: true, id: record.id };
  }

  /** Up to `limit` lessons relevant to the text, best first, each above MIN_RECALL_SCORE. */
  async recall(text: string, limit = RECALL_LIMIT): Promise<RecalledLesson[]> {
    const hits = await this.store.search(lessonQuery(text, limit));
    return hits
      .filter((hit) => hit.score >= MIN_RECALL_SCORE)
      .map((hit) => ({ id: hit.record.id, text: hit.record.content, score: hit.score, learnedFrom: learnedFrom(hit) }));
  }

  /** Every lesson in the book, oldest first. */
  async list(): Promise<LearnedLesson[]> {
    const records = await this.store.list('global');
    return records
      .filter((record) => record.kind === 'procedural')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((record) => ({
        id: record.id,
        text: record.content,
        tags: [...record.tags],
        learnedFrom: metadataString(record, 'learnedFrom'),
        failedCheck: metadataString(record, 'failedCheck'),
        learnedAt: record.createdAt,
      }));
  }
}

const IMPORT_SPECIFIER = /^[ \t]*import\b[^'"\n]*['"]([^'"\n]+)['"]/gm;

/** The modules a file imports, by name: `import _curry3 from './internal/_curry3.js'` gives `_curry3`. */
export function importNames(source: string): string[] {
  const names = [...source.matchAll(IMPORT_SPECIFIER)].map((match) => posix.basename(match[1]).replace(/\.[cm]?js$/, ''));
  return [...new Set(names)];
}

/** What the Lamplighter searches the lessons with: the path, the imported names and the start of the code. */
export function recallQuery(path: string, source: string): string {
  const head = source.split('\n').slice(0, RECALL_SOURCE_LINES).join('\n');
  return [path, importNames(source).join(' '), head].filter((part) => part !== '').join('\n');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readSource(crew: Crew, path: string): string {
  try {
    return readFileSync(join(crew.config.repo, path), 'utf8');
  } catch {
    return '';
  }
}

/** The lessons for a file, logged and recorded as an event. Never throws: no lessons is a fine answer. */
export async function recallLessons(crew: Crew, path: string): Promise<RecalledLesson[]> {
  if (!crew.lessons) {
    return [];
  }
  let lessons: RecalledLesson[];
  try {
    lessons = await crew.lessons.book.recall(recallQuery(path, readSource(crew, path)));
  } catch (error) {
    crew.log.line('lamplighter', `could not recall lessons for ${path}: ${errorMessage(error)}`);
    return [];
  }
  if (lessons.length > 0) {
    crew.log.line('lamplighter', `recalled ${lessons.length} ${lessons.length === 1 ? 'lesson' : 'lessons'} for ${path}`);
  }
  crew.log.event('lamplighter', 'recall', {
    path,
    lessonsUsed: lessons.length,
    lessons: lessons.map(({ id, text, score, learnedFrom }) => ({ id, text, score, learnedFrom })),
  });
  return lessons;
}

/** Runs `work`, aborting it and rejecting once `ms` have passed. */
async function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`timed out after ${Math.round(ms / 1000)}s`));
    }, ms);
  });
  try {
    return await Promise.race([work(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The Night Clerk distils a lesson from a failed attempt and keeps it, unless it already knows it.
 * Never throws: learning must not stop the shift.
 */
export async function learnFromFailure(crew: Crew, request: LessonRequest): Promise<Lesson | undefined> {
  const { lessons, log } = crew;
  if (!lessons) {
    return undefined;
  }
  try {
    const reply = await withTimeout((signal) => lessons.writer(request, signal), lessons.timeoutMs ?? LESSON_TIMEOUT_MS);
    const lesson = parseLesson(reply);
    if (!lesson) {
      log.line('nightclerk', `no lesson from ${request.path}: the reply held none`);
      return undefined;
    }
    const added = await lessons.book.add(lesson, request);
    if (!added.stored) {
      log.line('nightclerk', `already knew: ${added.duplicateOf}`);
      log.event('nightclerk', 'lesson_duplicate', { path: request.path, lesson: lesson.text, duplicateOf: added.duplicateOf });
      return undefined;
    }
    log.line('nightclerk', `learned: ${lesson.text}`);
    log.event('nightclerk', 'lesson_learned', { path: request.path, failedCheck: request.failedCheck, id: added.id, lesson: lesson.text, tags: lesson.tags });
    return lesson;
  } catch (error) {
    log.line('nightclerk', `could not learn from ${request.path}: ${errorMessage(error)}`);
    return undefined;
  }
}
