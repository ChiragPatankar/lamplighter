import type { SonarConfig } from './config.ts';
import type { SonarFinding } from './state.ts';

/** One SonarQube analysis of the branch: `revision` is the git commit it analyzed. */
export interface SonarAnalysis {
  key: string;
  date: string;
  revision: string;
}

/** An open SonarQube finding, with the repo-relative path of its file. */
export interface SonarIssue extends SonarFinding {
  path: string;
}

/** What the SonarQube Watch asks SonarQube; injectable so tests never touch the network. */
export interface SonarClient {
  /** The branch's latest analyses, newest first. */
  latestAnalyses(): Promise<SonarAnalysis[]>;
  /** Open findings on the given repo-relative paths. */
  openIssues(paths: readonly string[]): Promise<SonarIssue[]>;
  /** The branch's quality gate status, e.g. "OK", "ERROR" or "NONE". */
  qualityGate(): Promise<string>;
}

/** SonarQube could not be asked: an HTTP error, a network failure, a timeout or an unreadable reply. */
export class SonarUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SonarUnavailableError';
  }
}

export const SONAR_TIMEOUT_MS = 20_000;
/** SonarQube's component keys go in the URL, so a request names at most this many files. */
export const ISSUE_PATHS_PER_REQUEST = 25;
const ISSUE_PAGE_SIZE = 500;
const ANALYSIS_PAGE_SIZE = 10;
const COMMIT_SHA = /^[0-9a-f]{7,64}$/i;

export interface SonarClientOptions extends Pick<SonarConfig, 'host' | 'projectKey' | 'branch'> {
  /** Sent as a bearer token when set; never logged. */
  token?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null;
}

function list(value: unknown, key: string): Json[] {
  const items = isObject(value) ? value[key] : undefined;
  return Array.isArray(items) ? items.filter(isObject) : [];
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    result.push(items.slice(start, start + size));
  }
  return result;
}

/** The analyses in a project_analyses/search reply; one without a commit sha for a revision is left out. */
export function parseAnalyses(body: unknown): SonarAnalysis[] {
  return list(body, 'analyses').flatMap((analysis) => {
    const revision = text(analysis.revision);
    return revision && COMMIT_SHA.test(revision) ? [{ key: text(analysis.key) ?? '', date: text(analysis.date) ?? '', revision }] : [];
  });
}

/** The findings in an issues/search reply whose component is a file of the project. */
export function parseIssues(body: unknown, projectKey: string): SonarIssue[] {
  const prefix = `${projectKey}:`;
  return list(body, 'issues').flatMap((issue) => {
    const component = text(issue.component);
    if (!component?.startsWith(prefix)) {
      return [];
    }
    const line = typeof issue.line === 'number' ? issue.line : undefined;
    return [
      {
        path: component.slice(prefix.length),
        rule: text(issue.rule) ?? 'unknown rule',
        severity: text(issue.severity) ?? 'UNKNOWN',
        ...(line === undefined ? {} : { line }),
        message: text(issue.message) ?? '',
      },
    ];
  });
}

/** The status in a qualitygates/project_status reply. */
export function parseQualityGate(body: unknown): string {
  const status = isObject(body) && isObject(body.projectStatus) ? text(body.projectStatus.status) : undefined;
  if (!status) {
    throw new SonarUnavailableError('the quality gate reply held no status');
  }
  return status;
}

/** A client for SonarQube's Web API, e.g. SonarQube Cloud's public projects (no token needed). */
export function createSonarClient(options: SonarClientOptions): SonarClient {
  const { host, projectKey, branch, token, timeoutMs = SONAR_TIMEOUT_MS } = options;
  const fetchImpl = options.fetch ?? fetch;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  async function getJson(path: string, params: Record<string, string>): Promise<unknown> {
    const url = new URL(path, host);
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }
    let response: Response;
    try {
      response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new SonarUnavailableError(`could not reach SonarQube: ${errorMessage(error)}`);
    }
    if (!response.ok) {
      throw new SonarUnavailableError(`SonarQube answered HTTP ${response.status}`);
    }
    try {
      return await response.json();
    } catch {
      throw new SonarUnavailableError('SonarQube sent a reply that is not JSON');
    }
  }

  return {
    async latestAnalyses() {
      const params = { project: projectKey, branch, ps: String(ANALYSIS_PAGE_SIZE) };
      return parseAnalyses(await getJson('/api/project_analyses/search', params));
    },
    async openIssues(paths) {
      const issues: SonarIssue[] = [];
      for (const group of chunks(paths, ISSUE_PATHS_PER_REQUEST)) {
        const componentKeys = group.map((path) => `${projectKey}:${path}`).join(',');
        const params = { componentKeys, branch, resolved: 'false', ps: String(ISSUE_PAGE_SIZE) };
        issues.push(...parseIssues(await getJson('/api/issues/search', params), projectKey));
      }
      return issues;
    },
    async qualityGate() {
      return parseQualityGate(await getJson('/api/qualitygates/project_status', { projectKey, branch }));
    },
  };
}
