import type { ReasoningReplay } from './wire.js';
import type { ThinkingInfo } from './thinking.js';
/** Provider-neutral conversation and streaming types. */

export interface ImageData {
  mediaType: string;
  /** base64 payload */
  data: string;
  /**
   * What the picture is, said to the model just before it ("Zoomed in on 400,300 to 720,480, 4×"). A tool result
   * can carry several images, and they reach the model after all of a turn's results: without a caption it can't
   * tell which is which.
   */
  caption?: string;
}

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string; signature?: string }
  | { type: 'image'; mediaType: string; data: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; toolUseId: string; content: string; isError?: boolean; images?: ImageData[] };

export interface Message {
  role: 'user' | 'assistant';
  content: ContentBlock[];
}

export type JsonSchema = Record<string, unknown>;

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/** Levels for `/effort`, low to high. */
export const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;

export interface Sampling {
  temperature?: number;
  top_p?: number;
  top_k?: number;
  min_p?: number;
  presence_penalty?: number;
  repeat_penalty?: number;
}
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export type StopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'refusal' | 'other';

export interface StreamRequest {
  model: string;
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  /** Omitted = the server's own default (usually: until the context is full). */
  maxTokens?: number;
  temperature?: number;
  /** Extended-thinking token budget (Anthropic). 0 or undefined disables. */
  thinkingBudget?: number;
  /** Reasoning effort for models that take one. Undefined: the model's default. */
  reasoningEffort?: ReasoningEffort;
  /**
   * False: ask the model not to reason before answering, with the switch its chat template reads (see
   * llm/thinking.ts). Used for routine steps in adaptive thinking, after a reasoning budget is spent, and after
   * reasoning went round in circles.
   */
  thinking?: false;
  /** Sampling settings for this model, from the config. */
  sampling?: Sampling;
  /**
   * The step's reasoning budget, for the server to keep itself: at it, the server closes the reasoning and the
   * model goes straight on in the same reply (llama.cpp's `reasoning_budget_tokens`). Nothing is stopped, so
   * nothing is read again. Sent only to servers that keep budgets (Provider.keepsBudget).
   */
  reasoningBudget?: number;
  /**
   * 1–3: discourage repeating, more firmly at each level (a presence penalty). Used for the request after a
   * reply that started repeating itself; local servers only.
   */
  antiRepeat?: number;
  signal?: AbortSignal;
}

export type StreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'thinking'; delta: string }
  | { type: 'signature'; signature: string }
  | { type: 'tool_call_start'; id: string; name: string }
  | { type: 'tool_call_delta'; id: string; json: string }
  | { type: 'usage'; usage: Partial<Usage> }
  /**
   * How far a local server is through reading the prompt (llama.cpp with `return_progress`): tokens in all, how
   * many came from its cache, and how many it has processed so far.
   */
  | { type: 'prompt_progress'; total: number; cached: number; processed: number }
  | { type: 'done'; stopReason: StopReason };

export interface ModelInfo {
  id: string;
  aliases?: string[];
  /** Context window in tokens, when the server reports it. */
  contextWindow?: number;
  /** llama.cpp router / LM Studio: whether the model is currently loaded in memory. */
  loaded?: boolean;
  /** False when the server says this model takes no images (llama.cpp started without a vision projector). */
  vision?: boolean;
  /** Parameter count, when the server reports it (llama.cpp's `meta.n_params`). */
  params?: number;
}

/** How busy a model server is right now, from what it reports (llama.cpp: `/slots`, `/props`, `/metrics`). */
export interface ServerStatus {
  slotsTotal?: number;
  slotsBusy?: number;
  /** Generation speed the server has measured, tokens per second. */
  tokensPerSecond?: number;
  /** 0–1. */
  kvCacheUsage?: number;
  requestsWaiting?: number;
}

export interface Provider {
  readonly id: string;
  stream(req: StreamRequest): AsyncIterable<StreamEvent>;
  listModels?(signal?: AbortSignal): Promise<ModelInfo[]>;
  /** How busy the server is; servers that report nothing give an empty object. */
  status?(signal?: AbortSignal): Promise<ServerStatus>;
  /** How this model's reasoning is switched off, read from its chat template (cached per model). */
  thinkingInfo?(model: string, signal?: AbortSignal, hasTools?: boolean): Promise<ThinkingInfo>;
  /**
   * Which prior reasoning contributes to the next prompt: none (false), current turn (true), or all turns.
   * Providers without this hint use the current-turn estimate.
   */
  promptReasoning?(model: string, hasTools?: boolean): ReasoningReplay;
  /** Whether the server can be asked to keep a step's reasoning budget itself (StreamRequest.reasoningBudget). */
  keepsBudget?(model: string, hasTools?: boolean): boolean;
}

/**
 * A server refusing a request because it holds an image the model cannot take: llama.cpp without `--mmproj`,
 * Ollama, LM Studio and vLLM text-only models, OpenAI-compatible APIs whose model has no vision.
 */
const NO_VISION =
  /image input is not supported|\bmmproj\b|(does not|doesn't|do not) support (images?|image input|vision|multimodal)|not a multimodal model|image_url is only supported|images? (are|is) not supported|vision is not (supported|enabled)|multimodal (input )?is not supported/i;
export const isNoVisionError = (message: string) => NO_VISION.test(message);

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryable = false,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}
