import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  AgentWorkflowRunner,
  closeFutureAgiTracing,
  defineWorkflow,
  FUTURE_AGI_TRACES_PATH,
  inputStep,
  OmegaRuntime,
  outputStep,
  ProviderRegistry,
  tool,
  type ToolDefinition,
  ToolRegistry,
  toolStep,
} from '@future-agi/omega-core';

/** Stand-in keys for the local receiver. They are not Future AGI keys and are never printed. */
export const STAND_IN_KEYS = { FI_API_KEY: 'test-api-key', FI_SECRET_KEY: 'test-secret-key' } as const;
export const STAND_IN_PROJECT = 'lamplighter-test';

/** One request the local stand-in received. */
export interface ReceivedRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  bodySize: number;
  body: Buffer;
}

/** A local HTTP server on 127.0.0.1 that records every request and answers 200. */
export interface TraceReceiver {
  /** e.g. http://127.0.0.1:53111 */
  baseUrl: string;
  requests: ReceivedRequest[];
  close: () => Promise<void>;
}

export async function startTraceReceiver(): Promise<TraceReceiver> {
  const requests: ReceivedRequest[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
      requests.push({ method: request.method ?? '', path, headers: request.headers, bodySize: body.length, body });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** The receiver's requests that are trace uploads: POSTs to Future AGI's traces path. */
export function traceUploads(requests: readonly ReceivedRequest[]): ReceivedRequest[] {
  return requests.filter((request) => request.method === 'POST' && request.path === FUTURE_AGI_TRACES_PATH);
}

interface OtlpAttribute {
  key: string;
  value?: { stringValue?: string };
}

interface OtlpSpan {
  name?: string;
  attributes?: OtlpAttribute[];
}

/** The OTLP/HTTP JSON request body, as far as this check reads it. */
export interface OtlpTraceRequest {
  resourceSpans?: { resource?: { attributes?: OtlpAttribute[] }; scopeSpans?: { spans?: OtlpSpan[] }[] }[];
}

/** An upload's OTLP JSON body, or undefined when it is not JSON (protobuf, say). */
export function readOtlpJson(upload: ReceivedRequest): OtlpTraceRequest | undefined {
  if (!String(upload.headers['content-type'] ?? '').includes('json')) {
    return undefined;
  }
  try {
    return JSON.parse(upload.body.toString('utf8')) as OtlpTraceRequest;
  } catch {
    return undefined;
  }
}

/** Every span in an upload. */
export function otlpSpans(body: OtlpTraceRequest): OtlpSpan[] {
  return (body.resourceSpans ?? []).flatMap((resource) => (resource.scopeSpans ?? []).flatMap((scope) => scope.spans ?? []));
}

/** The `project_name` resource attributes an upload names. */
export function otlpProjects(body: OtlpTraceRequest): string[] {
  return (body.resourceSpans ?? []).flatMap((resource) =>
    (resource.resource?.attributes ?? [])
      .filter((attribute) => attribute.key === 'project_name')
      .map((attribute) => attribute.value?.stringValue ?? ''),
  );
}

/**
 * The variables that decide where Omega's runtime sends traces. Inside the stand-in they point at the receiver or are
 * unset, so nothing leaves 127.0.0.1 and nothing is written to the night's trace file.
 */
const TRACING_VARIABLES = [
  'FI_API_KEY',
  'FI_SECRET_KEY',
  'FI_BASE_URL',
  'FI_TRACES_URL',
  'FI_PROJECT_NAME',
  'OMEGA_FI_TRACING',
  'OMEGA_TRACE_EXPORT_MODE',
  'OMEGA_TRACE_FILE',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
] as const;

/**
 * Runs `work` with Omega's tracing variables pointed at the receiver (with the stand-in keys when `withKeys`), then
 * flushes and closes Omega's Future AGI sinks, so every upload has arrived when it returns. The environment is restored
 * afterwards. Omega reads the variables when a runtime is built, so `work` must build its runtimes itself.
 */
export async function withFutureAgiStandIn<T>(receiver: TraceReceiver, withKeys: boolean, work: () => Promise<T>): Promise<T> {
  const saved = new Map(TRACING_VARIABLES.map((name) => [name, process.env[name]]));
  for (const name of TRACING_VARIABLES) {
    delete process.env[name];
  }
  process.env.FI_BASE_URL = receiver.baseUrl;
  process.env.FI_PROJECT_NAME = STAND_IN_PROJECT;
  if (withKeys) {
    Object.assign(process.env, STAND_IN_KEYS);
  }
  try {
    return await work();
  } finally {
    await closeFutureAgiTracing();
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}

function createLightTool(): ToolDefinition {
  return tool({
    name: 'light',
    description: 'Lights one lamp.',
    inputSchema: { lamp: 'string' },
    execute: async ({ lamp }: { lamp: string }) => ({ lamp, lit: true }),
  }) as ToolDefinition;
}

/** A tiny workflow in the shape of the crew's: input, one tool step, output. */
async function runTinyWorkflow(): Promise<string> {
  const tools = new ToolRegistry();
  tools.register(createLightTool());
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry() });
  const { workflow } = defineWorkflow({
    id: 'lamplighter-trace-check',
    name: 'Light one lamp',
    steps: [
      inputStep(),
      toolStep('light', 'light', { arguments: { lamp: '{{input.lamp}}' } }),
      outputStep('final', { inputFrom: 'nodes.light.content' }),
    ],
  });
  const output = await new AgentWorkflowRunner({ runtime, agents: [], journal: false }).run(workflow, { input: { lamp: 'trace-check' } });
  return output.status;
}

/** What the stand-in received, without any key value. */
export interface TraceCheckResult {
  url: string;
  workflowStatus: string;
  uploads: number;
  spans: number;
  keyHeaders: boolean;
}

/** Runs one tiny traced workflow against a local stand-in for Future AGI's endpoint, with the stand-in keys. */
export async function runTraceCheck(): Promise<TraceCheckResult> {
  const receiver = await startTraceReceiver();
  try {
    const workflowStatus = await withFutureAgiStandIn(receiver, true, runTinyWorkflow);
    const uploads = traceUploads(receiver.requests);
    const keyHeaders =
      uploads.length > 0 &&
      uploads.every((upload) => upload.headers['x-api-key'] === STAND_IN_KEYS.FI_API_KEY && upload.headers['x-secret-key'] === STAND_IN_KEYS.FI_SECRET_KEY);
    const spans = uploads.reduce((sum, upload) => {
      const body = readOtlpJson(upload);
      return sum + (body === undefined ? 0 : otlpSpans(body).length);
    }, 0);
    return { url: `${receiver.baseUrl}${FUTURE_AGI_TRACES_PATH}`, workflowStatus, uploads: uploads.length, spans, keyHeaders };
  } finally {
    await receiver.close();
  }
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** The check's report: counts, the stand-in's URL and the header names, never a key value. */
export function describeTraceCheck(result: TraceCheckResult): string {
  if (result.uploads === 0) {
    return `Omega sent no trace uploads to the local Future AGI stand-in at ${result.url} (workflow ${result.workflowStatus}).`;
  }
  const headers = result.keyHeaders ? 'with the X-Api-Key and X-Secret-Key headers' : 'but without the expected X-Api-Key and X-Secret-Key headers';
  return (
    `Omega sent ${plural(result.uploads, 'trace upload', 'trace uploads')} (${plural(result.spans, 'span', 'spans')}) ` +
    `to the local Future AGI stand-in at ${result.url}, ${headers}. With real keys in .env, the same traces go to Future AGI.`
  );
}
