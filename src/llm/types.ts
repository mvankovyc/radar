/**
 * The single model-provider boundary. Workflows never talk to a provider directly: they go
 * through the role runner, which reserves budget before calling `generate` and reconciles after.
 */

export interface LlmRequest {
  roleId: string;
  model: string;
  /** Trusted role instructions (versioned prompt). */
  system: string;
  /** Task data as JSON text. Contains untrusted source content; never instructions. */
  user: string;
  /** Strict JSON schema for structured output. */
  schema: { name: string; schema: Record<string, unknown> };
  maxOutputTokens: number;
  reasoningEffort: string | null;
}

export interface LlmUsage {
  inputTokens: number;
  cachedInputTokens: number;
  /** Includes reasoning tokens. */
  outputTokens: number;
  reasoningTokens: number;
}

export interface LlmResponse {
  status: 'completed' | 'incomplete';
  incompleteReason: string | null;
  /** Concatenated output_text, or null when the model refused or produced no text. */
  text: string | null;
  refusal: string | null;
  usage: LlmUsage | null;
  requestId: string | null;
  latencyMs: number;
}

/**
 * A failed call. `dispatched` false means the request certainly never left the process, so its
 * reservation may be released. Anything else keeps the reservation (billing uncertain).
 */
export class LlmCallError extends Error {
  override name = 'LlmCallError';
  readonly dispatched: boolean;
  readonly requestId: string | null;
  readonly usage: LlmUsage | null;

  constructor(message: string, opts: { dispatched: boolean; requestId?: string | null; usage?: LlmUsage | null }) {
    super(message);
    this.dispatched = opts.dispatched;
    this.requestId = opts.requestId ?? null;
    this.usage = opts.usage ?? null;
  }
}

/** Thrown by a transport that refused a request before sending anything. */
export class RequestNotSentError extends Error {
  override name = 'RequestNotSentError';
}

export interface LlmClient {
  readonly provider: string;
  /** True for the mock: reports label its output as not model-generated. */
  readonly synthetic: boolean;
  generate(request: LlmRequest, signal: AbortSignal): Promise<LlmResponse>;
}

export class UnexpectedLlmCallError extends Error {
  override name = 'UnexpectedLlmCallError';
}

export interface RecordingLlmClient extends LlmClient {
  readonly calls: { roleId: string }[];
}

/** Records and refuses every call: proves deterministic stages never use a model. */
export function createDenyingLlmClient(): RecordingLlmClient {
  const calls: { roleId: string }[] = [];
  return {
    provider: 'deny',
    synthetic: true,
    calls,
    generate(request) {
      calls.push({ roleId: request.roleId });
      return Promise.reject(new UnexpectedLlmCallError(`LLM call attempted by ${request.roleId} in a deterministic stage`));
    },
  };
}
