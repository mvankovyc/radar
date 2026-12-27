import { z } from 'zod';
import { LlmCallError, RequestNotSentError, type LlmClient, type LlmRequest, type LlmResponse, type LlmUsage } from './types.ts';

/**
 * OpenAI Responses API over plain HTTPS, no SDK: the SDK retries twice by default, and every
 * dispatched attempt must be budgeted, so this adapter never retries.
 *
 * Contract (developers.openai.com API reference, checked 2026-12-23):
 * - POST https://api.openai.com/v1/responses, `Authorization: Bearer <key>`
 * - body: model, instructions, input, max_output_tokens ("including visible output tokens and
 *   reasoning tokens"), store, reasoning.effort, text.format { type: "json_schema", name, schema, strict }
 * - response: status (completed|failed|in_progress|cancelled|queued|incomplete),
 *   incomplete_details.reason, error, output[] items of type "message" with content
 *   "output_text" { text } or "refusal" { refusal }, usage { input_tokens,
 *   input_tokens_details.cached_tokens, output_tokens, output_tokens_details.reasoning_tokens }
 * - request id: `x-request-id` response header (openai-node README)
 */

export const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses';
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

const usageSchema = z.object({
  input_tokens: z.int().min(0),
  input_tokens_details: z.object({ cached_tokens: z.int().min(0) }).nullish(),
  output_tokens: z.int().min(0),
  output_tokens_details: z.object({ reasoning_tokens: z.int().min(0) }).nullish(),
});

const contentSchema = z.union([
  z.object({ type: z.literal('output_text'), text: z.string() }),
  z.object({ type: z.literal('refusal'), refusal: z.string() }),
  z.object({ type: z.string() }),
]);

const responseSchema = z.object({
  id: z.string(),
  status: z.enum(['completed', 'failed', 'in_progress', 'cancelled', 'queued', 'incomplete']),
  incomplete_details: z.object({ reason: z.string() }).nullish(),
  error: z.object({ code: z.string().nullish(), message: z.string() }).nullish(),
  output: z.array(z.object({ type: z.string(), content: z.array(contentSchema).nullish() })),
  usage: usageSchema.nullish(),
});

export type FetchLike = (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal; redirect: 'error' }) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

function toUsage(u: z.infer<typeof usageSchema> | null | undefined): LlmUsage | null {
  if (u === null || u === undefined) return null;
  return {
    inputTokens: u.input_tokens,
    cachedInputTokens: u.input_tokens_details?.cached_tokens ?? 0,
    outputTokens: u.output_tokens,
    reasoningTokens: u.output_tokens_details?.reasoning_tokens ?? 0,
  };
}

export function createOpenAiClient(opts: { apiKey: string; timeoutMs: number; fetch: FetchLike; now?: () => number }): LlmClient {
  const now = opts.now ?? Date.now;
  if (opts.apiKey.trim() === '') throw new Error('OpenAI API key is empty');
  return {
    provider: 'openai',
    synthetic: false,
    async generate(req: LlmRequest, signal: AbortSignal): Promise<LlmResponse> {
      const body = {
        model: req.model,
        instructions: req.system,
        input: req.user,
        max_output_tokens: req.maxOutputTokens,
        store: false,
        text: { format: { type: 'json_schema', name: req.schema.name, schema: req.schema.schema, strict: true } },
        ...(req.reasoningEffort === null ? {} : { reasoning: { effort: req.reasoningEffort } }),
      };
      const started = now();
      let res: Awaited<ReturnType<FetchLike>>;
      try {
        res = await opts.fetch(OPENAI_RESPONSES_URL, {
          method: 'POST',
          headers: { authorization: `Bearer ${opts.apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.any([signal, AbortSignal.timeout(opts.timeoutMs)]),
          redirect: 'error',
        });
      } catch (error) {
        if (error instanceof RequestNotSentError) throw new LlmCallError(`OpenAI request refused locally: ${error.message}`, { dispatched: false });
        // The request may have reached the server: billing is uncertain.
        throw new LlmCallError(`OpenAI request failed: ${error instanceof Error ? error.name : 'error'}`, { dispatched: true });
      }
      const requestId = res.headers.get('x-request-id');
      const raw = await res.text().catch(() => '');
      if (raw.length > MAX_RESPONSE_BYTES) throw new LlmCallError('OpenAI response exceeds size limit', { dispatched: true, requestId });
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        throw new LlmCallError(`OpenAI HTTP ${res.status}: unparseable body`, { dispatched: true, requestId });
      }
      if (res.status < 200 || res.status >= 300) {
        const message = z.object({ error: z.object({ message: z.string() }) }).safeParse(json);
        // Never echo the request or headers; only the provider's error message, bounded.
        throw new LlmCallError(`OpenAI HTTP ${res.status}: ${message.success ? message.data.error.message.slice(0, 300) : 'error'}`, { dispatched: true, requestId });
      }
      const parsed = responseSchema.safeParse(json);
      if (!parsed.success) throw new LlmCallError('OpenAI response did not match the documented shape', { dispatched: true, requestId });
      const r = parsed.data;
      const usage = toUsage(r.usage);
      if (r.status !== 'completed' && r.status !== 'incomplete') {
        throw new LlmCallError(`OpenAI response status ${r.status}${r.error ? `: ${r.error.message.slice(0, 300)}` : ''}`, { dispatched: true, requestId, usage });
      }
      let text = '';
      let refusal: string | null = null;
      for (const item of r.output) {
        if (item.type !== 'message') continue;
        for (const c of item.content ?? []) {
          if ('text' in c) text += c.text;
          else if ('refusal' in c) refusal = c.refusal;
        }
      }
      return {
        status: r.status,
        incompleteReason: r.incomplete_details?.reason ?? null,
        text: text === '' ? null : text,
        refusal,
        usage,
        requestId,
        latencyMs: now() - started,
      };
    },
  };
}
