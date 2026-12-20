import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CommandResult, Exec, ExecOptions } from '../src/exec.ts';
import {
  createPullRequest,
  GH_TIMEOUT_MS,
  githubRepoOf,
  openPullRequests,
  PULL_REQUEST_TITLE,
  pullRequestNumber,
  pullRequestUrl,
} from '../src/github.ts';

test("origin's owner/name is read from its https and ssh URLs on github.com", () => {
  const cases: Array<[string, string]> = [
    ['https://github.com/ChiragPatankar/ramda.git', 'ChiragPatankar/ramda'],
    ['https://github.com/ChiragPatankar/ramda', 'ChiragPatankar/ramda'],
    ['https://github.com/ChiragPatankar/ramda/', 'ChiragPatankar/ramda'],
    ['https://x-access-token:secret@github.com/ChiragPatankar/ramda.git', 'ChiragPatankar/ramda'],
    ['https://GitHub.com/ramda/ramda.git\n', 'ramda/ramda'],
    ['git@github.com:ChiragPatankar/ramda.git', 'ChiragPatankar/ramda'],
    ['git@github.com:ChiragPatankar/ramda', 'ChiragPatankar/ramda'],
    ['ssh://git@github.com/ChiragPatankar/ramda.git', 'ChiragPatankar/ramda'],
    ['ssh://git@github.com:22/ChiragPatankar/my.repo_1.git', 'ChiragPatankar/my.repo_1'],
  ];
  for (const [url, repo] of cases) {
    assert.deepEqual(githubRepoOf(url), { repo }, url);
  }
});

test('anything that is not a repo on github.com is refused, with the reason and never the URL', () => {
  const cases: Array<[string | undefined, string]> = [
    [undefined, 'origin has no URL'],
    ['', 'origin has no URL'],
    ['/tmp/lamplighter-origin-x', 'origin is not a remote URL (a local path?)'],
    ['../origin.git', 'origin is not a remote URL (a local path?)'],
    ['file:///github.com/o/n.git', 'origin is not a remote URL (a local path?)'],
    ['https://gitlab.com/o/n.git', 'origin is on gitlab.com, not github.com'],
    ['git@gitlab.com:o/n.git', 'origin is on gitlab.com, not github.com'],
    ['https://github.com.evil.example/o/n.git', 'origin is on github.com.evil.example, not github.com'],
    ['https://github.com/o', 'origin does not name a GitHub repo as owner/name'],
    ['https://github.com/o/n/tree/main', 'origin does not name a GitHub repo as owner/name'],
    ['git@github.com:-o/n.git', 'origin does not name a GitHub repo as owner/name'],
    ['https://github.com/o/%2e%2e', 'origin does not name a GitHub repo as owner/name'],
  ];
  for (const [url, refused] of cases) {
    assert.deepEqual(githubRepoOf(url), { refused }, String(url));
  }
});

test("the pull request's number is read from the URL gh prints", () => {
  assert.equal(pullRequestNumber('https://github.com/o/n/pull/12\n'), 12);
  assert.equal(pullRequestNumber('Creating pull request for night-shift into master\n\nhttps://github.com/o/n/pull/7'), 7);
  assert.equal(pullRequestNumber('https://github.com/o/n/pull/'), undefined);
  assert.equal(pullRequestNumber('https://github.com/o/n/pull/1e3'), undefined);
  assert.equal(pullRequestNumber('no URL here'), undefined);
  assert.equal(pullRequestUrl('o/n', 12), 'https://github.com/o/n/pull/12');
});

interface Call {
  file: string;
  args: readonly string[];
  cwd: string;
  options?: ExecOptions;
}

function fakeExec(results: CommandResult[]): { exec: Exec; calls: Call[] } {
  const calls: Call[] = [];
  const exec: Exec = async (file, args, cwd, options) => {
    calls.push({ file, args, cwd, options });
    return results.shift() ?? { exitCode: 0, stdout: '', stderr: '' };
  };
  return { exec, calls };
}

const TARGET = { repo: 'ChiragPatankar/ramda', base: 'master', head: 'night-shift' };

test('gh runs through exec, in the target repo, with the repo, base and head named', async () => {
  const { exec, calls } = fakeExec([
    { exitCode: 0, stdout: '[{"number":4},{"number":"5"},{"number":9}]\n', stderr: '' },
    { exitCode: 0, stdout: 'https://github.com/ChiragPatankar/ramda/pull/10\n', stderr: '' },
  ]);

  assert.deepEqual(await openPullRequests(exec, '/opt/gh', '/work/ramda', TARGET), [4, 9]);
  assert.equal(await createPullRequest(exec, '/opt/gh', '/work/ramda', TARGET), 10);

  assert.deepEqual(calls[0], {
    file: '/opt/gh',
    args: ['pr', 'list', '--repo', 'ChiragPatankar/ramda', '--head', 'night-shift', '--state', 'open', '--json', 'number'],
    cwd: '/work/ramda',
    options: { timeoutMs: GH_TIMEOUT_MS },
  });
  const { args } = calls[1];
  assert.deepEqual(args.slice(0, 10), ['pr', 'create', '--repo', 'ChiragPatankar/ramda', '--base', 'master', '--head', 'night-shift', '--title', PULL_REQUEST_TITLE]);
  assert.equal(args[10], '--body');
  assert.ok(args[11].includes('`master` only moves forward'));
});

test('gh failing, missing, timing out or answering nonsense is an error with its reason', async () => {
  const cases: Array<[CommandResult, RegExp]> = [
    [{ exitCode: 1, stdout: '', stderr: 'error connecting to api.github.com' }, /: gh pr list failed: error connecting to api\.github\.com$/],
    [{ exitCode: 127, stdout: '', stderr: 'spawn gh ENOENT' }, /: gh pr list failed: spawn gh ENOENT$/],
    [{ exitCode: 137, stdout: '', stderr: '', timedOut: true }, /: gh pr list failed: timed out$/],
    [{ exitCode: 0, stdout: 'not json', stderr: '' }, /: gh pr list failed: its reply is not JSON$/],
    [{ exitCode: 0, stdout: '{}', stderr: '' }, /: gh pr list failed: its reply is not a list$/],
  ];
  for (const [result, message] of cases) {
    await assert.rejects(openPullRequests(fakeExec([result]).exec, 'gh', '/work', TARGET), message);
  }
  await assert.rejects(createPullRequest(fakeExec([{ exitCode: 0, stdout: 'done', stderr: '' }]).exec, 'gh', '/work', TARGET), /printed no pull request URL/);
});
