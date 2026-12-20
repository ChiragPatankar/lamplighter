import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSonarClient, parseAnalyses, parseIssues, parsePullRequestAnalysis, SonarUnavailableError } from '../src/sonar.ts';

const OPTIONS = { host: 'https://sonarcloud.io', projectKey: 'ChiragPatankar_ramda', branch: 'master' };

interface RecordedRequest {
  url: URL;
  headers: Record<string, string>;
}

/** A fetch that answers every request with `reply` and records what it was asked. */
function fakeFetch(reply: () => Response | Promise<Response>): { fetch: typeof fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    requests.push({ url: new URL(String(input)), headers: { ...(init?.headers as Record<string, string>) } });
    return reply();
  }) as typeof fetch;
  return { fetch: fetchImpl, requests };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('latestAnalyses asks for the branch and keeps analyses with a commit sha, newest first', async () => {
  const { fetch, requests } = fakeFetch(() =>
    json({ analyses: [{ key: 'A2', date: '2026-12-19T02:00:00+0000', revision: 'a1b2c3d4e5' }, { key: 'A1', date: 'x' }, { key: 'A0', revision: '--help' }] }),
  );
  const client = createSonarClient({ ...OPTIONS, fetch });

  assert.deepEqual(await client.latestAnalyses(), [{ key: 'A2', date: '2026-12-19T02:00:00+0000', revision: 'a1b2c3d4e5' }]);
  const [{ url, headers }] = requests;
  assert.equal(url.origin + url.pathname, 'https://sonarcloud.io/api/project_analyses/search');
  assert.deepEqual(Object.fromEntries(url.searchParams), { project: 'ChiragPatankar_ramda', branch: 'master', ps: '10' });
  assert.equal(headers.Authorization, undefined);
});

test('openIssues asks about at most 25 files per request and gives each finding its path', async () => {
  const paths = Array.from({ length: 30 }, (_, index) => `source/f${index}.ts`);
  const { fetch, requests } = fakeFetch(() =>
    json({
      total: 2,
      issues: [
        { key: 'I1', rule: 'typescript:S1854', severity: 'MAJOR', type: 'CODE_SMELL', component: 'ChiragPatankar_ramda:source/f1.ts', line: 4, message: 'Remove it.' },
        { key: 'I2', rule: 'typescript:S100', severity: 'MINOR', component: 'ChiragPatankar_ramda:source/f2.ts', message: 'Rename it.' },
        { key: 'I3', rule: 'x', component: 'OtherProject:source/f3.ts', message: 'not ours' },
      ],
    }),
  );
  const client = createSonarClient({ ...OPTIONS, token: 'secret-token', fetch });

  const issues = await client.openIssues(paths);

  assert.equal(requests.length, 2);
  const keys = requests.map((request) => request.url.searchParams.get('componentKeys')?.split(',') ?? []);
  assert.deepEqual(keys.map((group) => group.length), [25, 5]);
  assert.equal(keys[0][0], 'ChiragPatankar_ramda:source/f0.ts');
  assert.deepEqual(
    { branch: requests[0].url.searchParams.get('branch'), resolved: requests[0].url.searchParams.get('resolved'), ps: requests[0].url.searchParams.get('ps') },
    { branch: 'master', resolved: 'false', ps: '500' },
  );
  assert.equal(requests[0].headers.Authorization, 'Bearer secret-token');
  assert.deepEqual(issues.slice(0, 2), [
    { path: 'source/f1.ts', rule: 'typescript:S1854', severity: 'MAJOR', line: 4, message: 'Remove it.' },
    { path: 'source/f2.ts', rule: 'typescript:S100', severity: 'MINOR', message: 'Rename it.' },
  ]);
  assert.equal(issues.length, 4);
});

test('qualityGate reads the project status', async () => {
  const { fetch, requests } = fakeFetch(() => json({ projectStatus: { status: 'ERROR', conditions: [] } }));
  assert.equal(await createSonarClient({ ...OPTIONS, fetch }).qualityGate(), 'ERROR');
  assert.equal(requests[0].url.pathname, '/api/qualitygates/project_status');
  assert.deepEqual(Object.fromEntries(requests[0].url.searchParams), { projectKey: 'ChiragPatankar_ramda', branch: 'master' });
});

test("pullRequestAnalysis reads the stored pull request's analyzed commit and gate from the project's pull request list", async () => {
  const pullRequests = [
    // An old, closed pull request is listed too, analyzed later than the one asked for.
    { key: '3', analysisDate: '2026-12-19T03:00:00+0000', commit: { sha: 'ffffffff01' }, status: { qualityGateStatus: 'ERROR' } },
    { key: '12', branch: 'night-shift', analysisDate: '2026-12-19T02:00:00+0000', commit: { sha: 'a1b2c3d4e5' }, status: { qualityGateStatus: 'OK' } },
    { key: '13', commit: { sha: '--help' } },
    { key: '14' },
  ];
  const { fetch, requests } = fakeFetch(() => json({ pullRequests }));
  const client = createSonarClient({ ...OPTIONS, fetch });

  assert.deepEqual(await client.pullRequestAnalysis(12), { key: '12', date: '2026-12-19T02:00:00+0000', revision: 'a1b2c3d4e5', qualityGate: 'OK' });
  assert.equal(await client.pullRequestAnalysis(13), undefined);
  assert.equal(await client.pullRequestAnalysis(14), undefined);
  assert.equal(await client.pullRequestAnalysis(99), undefined);
  const [{ url }] = requests;
  assert.equal(url.origin + url.pathname, 'https://sonarcloud.io/api/project_pull_requests/list');
  assert.deepEqual(Object.fromEntries(url.searchParams), { project: 'ChiragPatankar_ramda' });
  assert.deepEqual(parsePullRequestAnalysis({ pullRequests: [{ key: '1', commit: { sha: 'abcdef1' } }] }, 1), { key: '1', date: '', revision: 'abcdef1' });
  assert.equal(parsePullRequestAnalysis(null, 1), undefined);
});

test('findings and the quality gate of a pull request are asked for by its number, not the branch', async () => {
  const { fetch, requests } = fakeFetch(() => json({ issues: [], projectStatus: { status: 'OK' } }));
  const client = createSonarClient({ ...OPTIONS, fetch });

  await client.openIssues(['source/a.ts'], 12);
  assert.equal(await client.qualityGate(12), 'OK');

  assert.deepEqual(Object.fromEntries(requests[0].url.searchParams), {
    componentKeys: 'ChiragPatankar_ramda:source/a.ts',
    pullRequest: '12',
    resolved: 'false',
    ps: '500',
  });
  assert.equal(requests[1].url.pathname, '/api/qualitygates/project_status');
  assert.deepEqual(Object.fromEntries(requests[1].url.searchParams), { projectKey: 'ChiragPatankar_ramda', pullRequest: '12' });
});

test('HTTP errors, network failures, timeouts and unreadable replies all mean SonarQube is unavailable', async () => {
  const cases: Array<[() => Response | Promise<Response>, RegExp]> = [
    [() => json({ errors: [] }, 500), /^SonarQube answered HTTP 500$/],
    [() => json({ errors: [] }, 401), /^SonarQube answered HTTP 401$/],
    [() => Promise.reject(new TypeError('fetch failed')), /^could not reach SonarQube: fetch failed$/],
    [() => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError')), /^could not reach SonarQube: The operation timed out\.$/],
    [() => new Response('<html>busy</html>', { status: 200 }), /^SonarQube sent a reply that is not JSON$/],
    [() => json({}), /^the quality gate reply held no status$/],
  ];
  for (const [reply, message] of cases) {
    const client = createSonarClient({ ...OPTIONS, token: 'secret-token', fetch: fakeFetch(reply).fetch });
    await assert.rejects(client.qualityGate(), (error: unknown) => {
      assert.ok(error instanceof SonarUnavailableError);
      assert.match(error.message, message);
      assert.equal(error.message.includes('secret-token'), false);
      return true;
    });
  }
});

test('the parsers tolerate replies of the wrong shape', () => {
  assert.deepEqual(parseAnalyses(null), []);
  assert.deepEqual(parseAnalyses({ analyses: 'no' }), []);
  assert.deepEqual(parseIssues({ issues: [null, 42, { component: 7 }] }, 'p'), []);
});
