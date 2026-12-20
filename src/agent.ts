import { type ContentPart, runAgent } from '@future-agi/omega-core';

/** What the Night Clerk's agents share: one Omega agent call, its reply as text, and a time limit. */

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function textOf(content: string | ContentPart[]): string {
  if (typeof content === 'string') {
    return content;
  }
  return content.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

const THINK_BLOCK = /<think>[\s\S]*?(?:<\/think>|$)/gi;

/** A local model's reply without its <think> blocks, an unclosed one included. */
export function stripThinking(reply: string): string {
  return reply.replace(THINK_BLOCK, '');
}

/** Runs one Omega agent once, e.g. on `ollama:qwen3:8b` or `google:gemini-3.5-flash`, and returns its reply as text. */
export async function agentReply(name: string, instructions: string, model: string, input: string, signal: AbortSignal): Promise<string> {
  const output = await runAgent({ name, instructions, model }, input, { run: { signal } });
  return textOf(output.content);
}

/** Runs `work`, aborting it and rejecting once `ms` have passed. */
export async function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      // Rejected first, so the race gives the time limit as the reason, not the work's own abort error.
      reject(new Error(`timed out after ${Math.round(ms / 1000)}s`));
      controller.abort();
    }, ms);
  });
  try {
    return await Promise.race([work(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
