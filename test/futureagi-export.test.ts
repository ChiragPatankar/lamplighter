import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  otlpProjects,
  otlpSpans,
  readOtlpJson,
  STAND_IN_KEYS,
  STAND_IN_PROJECT,
  startTraceReceiver,
  traceUploads,
  withFutureAgiStandIn,
} from '../src/trace-check.ts';
import { CREW_STEPS, runFile } from '../src/workflow.ts';
import { fakeTirion, gitRepo, tempDir, testConfig, testCrew } from './helpers.ts';

/** Runs the crew's per-file workflow on one file with a fake Tirion; the Inspector's checks are `true` and the Saboteur is off. */
async function lightOneFile(): Promise<string> {
  const tirion = fakeTirion(tempDir('futureagi-tirion'));
  const crew = testCrew(testConfig(gitRepo(), { tirionBin: tirion.bin }));
  const result = await runFile(crew, 'source/a.js');
  return result.status;
}

test("with Future AGI keys set, Omega uploads the crew workflow's trace to the Future AGI endpoint", async () => {
  const before = { apiKey: process.env.FI_API_KEY, secretKey: process.env.FI_SECRET_KEY, baseUrl: process.env.FI_BASE_URL };
  const receiver = await startTraceReceiver();
  try {
    // The runtime is built inside, after the variables are set; the stand-in flushes Omega's exporter before returning.
    const status = await withFutureAgiStandIn(receiver, true, lightOneFile);
    assert.equal(status, 'lit');

    const uploads = traceUploads(receiver.requests);
    assert.ok(uploads.length >= 1, `no trace upload among ${receiver.requests.length} requests`);
    assert.equal(uploads.length, receiver.requests.length);
    const spanNames: string[] = [];
    for (const upload of uploads) {
      assert.equal(upload.headers['x-api-key'], STAND_IN_KEYS.FI_API_KEY);
      assert.equal(upload.headers['x-secret-key'], STAND_IN_KEYS.FI_SECRET_KEY);
      assert.ok(upload.bodySize > 0);
      assert.match(String(upload.headers['content-type']), /^application\/json/);
      const text = upload.body.toString('utf8');
      assert.ok(!text.includes(STAND_IN_KEYS.FI_API_KEY) && !text.includes(STAND_IN_KEYS.FI_SECRET_KEY), 'a key value is in the trace body');
      const body = readOtlpJson(upload);
      assert.ok(body, 'the upload is not OTLP JSON');
      assert.deepEqual([...new Set(otlpProjects(body))], [STAND_IN_PROJECT]);
      spanNames.push(...otlpSpans(body).map((span) => span.name ?? ''));
    }
    for (const step of CREW_STEPS) {
      assert.ok(spanNames.includes(`execute_tool ${step}`), `no span for the ${step} step`);
    }
    assert.ok(spanNames.filter((name) => name === 'workflow.checkpointed').length >= CREW_STEPS.length);
  } finally {
    await receiver.close();
  }
  // The environment is restored afterwards.
  assert.deepEqual({ apiKey: process.env.FI_API_KEY, secretKey: process.env.FI_SECRET_KEY, baseUrl: process.env.FI_BASE_URL }, before);
});

test('without Future AGI keys, Omega sends nothing to the Future AGI endpoint', async () => {
  const receiver = await startTraceReceiver();
  try {
    const status = await withFutureAgiStandIn(receiver, false, lightOneFile);
    assert.equal(status, 'lit');
    assert.deepEqual(receiver.requests, []);
  } finally {
    await receiver.close();
  }
});
