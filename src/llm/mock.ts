import { estimateTokens } from '../budget/ledger.ts';
import type { ModelPricing } from '../schemas/config.ts';
import type { LlmClient, LlmRequest, LlmResponse } from './types.ts';

/**
 * Offline model stand-in. It produces structurally valid outputs from a handler so the whole
 * pipeline (budget, validation, repair, verification, rendering) can run without a provider.
 * Its outputs are not model judgments; reports produced with it say so.
 */

/** A handler returns the output text, an Error (call fails), or `{ incomplete }` to simulate a truncated response. */
export type MockHandler = (request: LlmRequest, attempt: number) => string | Error | { incomplete: string };

export interface MockLlmClient extends LlmClient {
  readonly calls: { roleId: string; user: string; system: string; maxOutputTokens: number }[];
}

/** Synthetic price table so budget arithmetic is exercised offline. Not a provider price. */
export const MOCK_PRICING: ModelPricing = {
  inputMicrosPerMillionTokens: 1_000_000,
  cachedInputMicrosPerMillionTokens: null,
  outputMicrosPerMillionTokens: 4_000_000,
  sourceUrl: 'https://example.invalid/synthetic-mock-pricing',
  verifiedAt: '2026-01-01',
};
export const MOCK_MODEL = 'mock-model';
export const MOCK_PRICING_VERSION = 'synthetic-mock-pricing-v1';

export function createMockLlmClient(handlers: Partial<Record<string, MockHandler>>): MockLlmClient {
  const calls: MockLlmClient['calls'] = [];
  const attempts = new Map<string, number>();
  return {
    provider: 'mock',
    synthetic: true,
    calls,
    generate(request: LlmRequest): Promise<LlmResponse> {
      calls.push({ roleId: request.roleId, user: request.user, system: request.system, maxOutputTokens: request.maxOutputTokens });
      const attempt = (attempts.get(request.roleId) ?? 0) + 1;
      attempts.set(request.roleId, attempt);
      const handler = handlers[request.roleId];
      if (handler === undefined) return Promise.reject(new Error(`mock has no handler for role ${request.roleId}`));
      const out = handler(request, attempt);
      if (out instanceof Error) return Promise.reject(out);
      if (typeof out !== 'string') {
        return Promise.resolve({
          status: 'incomplete', incompleteReason: out.incomplete, text: null, refusal: null,
          usage: { inputTokens: Math.floor(estimateTokens(request.system + request.user) * 0.8), cachedInputTokens: 0, outputTokens: request.maxOutputTokens, reasoningTokens: 0 },
          requestId: `mock-${String(calls.length)}`, latencyMs: 0,
        });
      }
      const outputTokens = Math.min(request.maxOutputTokens, estimateTokens(out));
      return Promise.resolve({
        status: 'completed',
        incompleteReason: null,
        text: out,
        refusal: null,
        // Deterministic usage below the reservation: the estimate the ledger reserved against.
        usage: { inputTokens: Math.floor(estimateTokens(request.system + request.user) * 0.8), cachedInputTokens: 0, outputTokens, reasoningTokens: 0 },
        requestId: `mock-${String(calls.length)}`,
        latencyMs: 0,
      });
    },
  };
}
