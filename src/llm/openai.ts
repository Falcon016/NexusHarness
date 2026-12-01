import { newId } from '../util/id.js';
import { parseSse } from '../util/sse.js';
import { postJsonStream } from './http.js';
import type {
  Message,
  ModelInfo,
  Provider,
  ServerStatus,
  StopReason,
  StreamEvent,
  StreamRequest,
} from './types.js';
import { ProviderError } from './types.js';
import {
  cacheVerdict,
  detectSwitch,
  offFields,
  PROBE_MESSAGES,
  type ThinkingInfo,
  type ThinkingSwitch,
} from './thinking.js';

export interface OpenAIOptions {
  id: string;
  baseUrl: string;
  apiKey?: string | undefined;
  headers?: Record<string, string> | undefined;
  fetchImpl?: typeof fetch;
}

/** Any OpenAI-compatible /chat/completions endpoint: OpenAI, Ollama, LM Studio, Unsloth Studio, vLLM, OpenRouter... */
export class OpenAICompatProvider implements Provider {
  readonly id: string;
  private baseUrl: string;

  constructor(private opts: OpenAIOptions) {
    this.id = opts.id;
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
  }

  /** What each model's template says about switching reasoning off (see thinkingInfo). */
  private thinking = new Map<string, ThinkingInfo>();
  private thinkingAsked = new Map<string, Promise<ThinkingInfo>>();

  /**
   * How this model's reasoning is switched off, read from its chat template, and whether switching keeps the
   * cached conversation. Asked once per model; servers other than llama.cpp give `unknown`.
   */
  thinkingInfo(model: string, signal?: AbortSignal): Promise<ThinkingInfo> {
    let p = this.thinkingAsked.get(model);
    if (!p) {
      p = this.readThinking(model, signal).then((info) => {
        this.thinking.set(model, info);
        return info;
      });
      this.thinkingAsked.set(model, p);
    }
    return p;
  }

  private async readThinking(model: string, signal?: AbortSignal): Promise<ThinkingInfo> {
    if (/^https:\/\/api\.openai\.com\//.test(this.baseUrl))
      return { switch: 'reasoning_effort', cache: 'unverified' };
    const f = this.opts.fetchImpl ?? fetch;
    const origin = this.baseUrl.replace(/\/v1$/, '');
    const init = { headers: this.headers(), ...(signal ? { signal } : {}) };
    // A router serves several models: ask about this one.
    const props =
      (await getJson<{
        chat_template?: string;
        default_generation_settings?: { params?: { temperature?: number } };
      }>(f, `${origin}/props?model=${encodeURIComponent(model)}`, init)) ?? undefined;
    const template = props?.chat_template;
    const sw = detectSwitch(template);
    const temperature = props?.default_generation_settings?.params?.temperature;
    const base: ThinkingInfo = {
      switch: sw,
      cache: 'unverified',
      ...(template
        ? { reasons: /<think>|\[THINK\]|<\|channel\|>|reasoning_content|thinking/.test(template) }
        : {}),
      ...(typeof temperature === 'number' ? { temperature } : {}),
    };
    if (!template || sw === 'unknown') return base;
    // Render the same conversation with reasoning on and off, and see where they part.
    const render = async (on: boolean): Promise<string | undefined> => {
      try {
        const res = await f(`${origin}/apply-template`, {
          method: 'POST',
          headers: { ...this.headers(), 'content-type': 'application/json' },
          body: JSON.stringify({
            model,
            messages: PROBE_MESSAGES,
            ...(on ? {} : { chat_template_kwargs: offFields(sw).kwargs }),
          }),
          ...(signal ? { signal } : {}),
        });
        if (!res.ok) return undefined;
        return ((await res.json()) as { prompt?: string }).prompt;
      } catch {
        return undefined;
      }
    };
    const [on, off] = await Promise.all([render(true), render(false)]);
    return { ...base, cache: cacheVerdict(on, off) };
  }

  private headers(): Record<string, string> {
    return {
      ...(this.opts.apiKey ? { authorization: `Bearer ${this.opts.apiKey}` } : {}),
      ...(this.opts.headers ?? {}),
    };
  }

  async *stream(req: StreamRequest): AsyncGenerator<StreamEvent> {
    const res = await postJsonStream({
      url: `${this.baseUrl}/chat/completions`,
      headers: this.headers(),
      body: buildBody(req, {
        templateKwargs: !/^https:\/\/api\.openai\.com\//.test(this.baseUrl),
        switch: this.thinking.get(req.model)?.switch ?? 'unknown',
      }),
      signal: req.signal,
      ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
    });
    if (!res.body) throw new ProviderError('Empty response body');

    // OpenAI streams tool calls by index; map index -> our stable id.
    const calls = new Map<number, { id: string; started: boolean; name: string; pending: string }>();
    let stop: StopReason = 'other';
    const think = new ThinkTagSplitter();
    for await (const sse of parseSse(res.body, req.signal)) {
      if (sse.data === '[DONE]') break;
      let chunk: Chunk;
      try {
        chunk = JSON.parse(sse.data) as Chunk;
      } catch {
        continue;
      }
      if (chunk.error) throw new ProviderError(chunk.error.message ?? 'stream error');
      const pp = chunk.prompt_progress;
      if (pp && typeof pp.total === 'number' && typeof pp.processed === 'number')
        yield { type: 'prompt_progress', total: pp.total, cached: pp.cache ?? 0, processed: pp.processed };
      if (chunk.usage) {
        yield {
          type: 'usage',
          usage: {
            inputTokens: chunk.usage.prompt_tokens ?? 0,
            outputTokens: chunk.usage.completion_tokens ?? 0,
          },
        };
      }
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const d = choice.delta;
      const reasoning = d?.reasoning_content ?? d?.reasoning;
      if (reasoning) yield { type: 'thinking', delta: reasoning };
      // Some local models write their reasoning inline as <think>...</think> instead of a separate field.
      if (d?.content) yield* think.push(d.content);
      for (const tc of d?.tool_calls ?? []) {
        const idx = tc.index ?? 0;
        let c = calls.get(idx);
        if (!c) {
          c = { id: tc.id || newId('call_'), started: false, name: '', pending: '' };
          calls.set(idx, c);
        }
        if (tc.function?.name) c.name += tc.function.name;
        if (tc.function?.arguments) c.pending += tc.function.arguments;
        if (!c.started && c.name) {
          c.started = true;
          yield { type: 'tool_call_start', id: c.id, name: c.name };
        }
        if (c.started && c.pending) {
          yield { type: 'tool_call_delta', id: c.id, json: c.pending };
          c.pending = '';
        }
      }
      if (choice.finish_reason) stop = mapStop(choice.finish_reason, calls.size > 0);
    }
    yield* think.flush();
    // Some local servers report finish_reason "stop" even when calling tools.
    if (calls.size > 0 && stop !== 'max_tokens') stop = 'tool_use';
    yield { type: 'done', stopReason: stop };
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const f = this.opts.fetchImpl ?? fetch;
    const init = { headers: this.headers(), ...(signal ? { signal } : {}) };
    const res = await f(`${this.baseUrl}/models`, init);
    if (!res.ok) throw new ProviderError(`HTTP ${res.status}`, res.status);
    const j = (await res.json()) as { data?: RawModel[] };
    const models: ModelInfo[] = (j.data ?? []).map(toModelInfo);

    // Single-model llama.cpp servers report their window on /props instead of per model, and whether the
    // model was given a vision projector.
    const origin = this.baseUrl.replace(/\/v1$/, '');
    const llamacpp = (j.data ?? []).some((m) => m.owned_by === 'llamacpp');
    if (llamacpp || models.some((m) => !m.contextWindow)) {
      const props = await getJson<{
        default_generation_settings?: { n_ctx?: number };
        modalities?: { vision?: boolean };
      }>(f, `${origin}/props`, init);
      const nctx = props?.default_generation_settings?.n_ctx;
      if (nctx && nctx > 0) for (const m of models) m.contextWindow ??= nctx;
      // One model per server: what /props says is about it. A router's /props describes no model.
      if (props?.modalities?.vision === false && models.length === 1) models[0]!.vision = false;
    }
    // Ollama reports the context of models currently loaded.
    if (models.some((m) => !m.contextWindow)) {
      const ps = await getJson<{ models?: { name?: string; model?: string; context_length?: number }[] }>(
        f,
        `${origin}/api/ps`,
        init,
      );
      for (const p of ps?.models ?? []) {
        const hit = models.find((m) => m.id === p.name || m.id === p.model);
        if (hit && p.context_length) hit.contextWindow ??= p.context_length;
      }
    }
    return models;
  }

  async status(signal?: AbortSignal): Promise<ServerStatus> {
    const f = this.opts.fetchImpl ?? fetch;
    const init = { headers: this.headers(), ...(signal ? { signal } : {}) };
    const origin = this.baseUrl.replace(/\/v1$/, '');
    const [slots, props, metrics] = await Promise.all([
      getJson<{ is_processing?: boolean; state?: number }[]>(f, `${origin}/slots`, init),
      getJson<{ total_slots?: number }>(f, `${origin}/props`, init),
      (async () => {
        try {
          const r = await f(`${origin}/metrics`, init);
          return r.ok ? await r.text() : undefined;
        } catch {
          return undefined;
        }
      })(),
    ]);
    const out: ServerStatus = {};
    if (Array.isArray(slots)) {
      out.slotsTotal = slots.length;
      out.slotsBusy = slots.filter((x) => x.is_processing ?? x.state === 1).length;
    } else if (props?.total_slots) out.slotsTotal = props.total_slots;
    if (metrics) {
      const tps = metric(metrics, 'llamacpp:predicted_tokens_seconds');
      const kv = metric(metrics, 'llamacpp:kv_cache_usage_ratio');
      const busy = metric(metrics, 'llamacpp:requests_processing');
      const waiting = metric(metrics, 'llamacpp:requests_deferred');
      if (tps) out.tokensPerSecond = tps;
      if (kv !== undefined) out.kvCacheUsage = kv;
      if (busy !== undefined && out.slotsBusy === undefined) out.slotsBusy = busy;
      if (waiting !== undefined) out.requestsWaiting = waiting;
    }
    return out;
  }
}

interface RawModel {
  id: string;
  owned_by?: string;
  aliases?: string[];
  loaded_context_length?: number;
  max_context_length?: number;
  state?: string;
  status?: { value?: string; args?: string[]; preset?: string };
  meta?: { n_ctx?: number; n_params?: number };
}

async function getJson<T>(f: typeof fetch, url: string, init: RequestInit): Promise<T | undefined> {
  try {
    const res = await f(url, init);
    return res.ok ? ((await res.json()) as T) : undefined;
  } catch {
    return undefined;
  }
}

/** The context size a server was *started with*: llama.cpp router args, LM Studio, or `meta.n_ctx`. */
export function contextFromArgs(args: string[] | undefined, preset: string | undefined): number | undefined {
  if (args) {
    for (let i = 0; i < args.length - 1; i++) {
      if (['--ctx-size', '-c', '--ctx_size'].includes(args[i]!)) {
        const n = Number(args[i + 1]);
        if (Number.isFinite(n) && n > 0) return n;
      }
    }
  }
  const m = preset ? /^ctx-size\s*=\s*(\d+)/m.exec(preset) : null;
  return m ? Number(m[1]) : undefined;
}

function toModelInfo(m: RawModel): ModelInfo {
  const ctx = contextFromArgs(m.status?.args, m.status?.preset) ?? m.loaded_context_length ?? m.meta?.n_ctx;
  const state = m.status?.value ?? m.state;
  return {
    id: m.id,
    ...(m.aliases?.length ? { aliases: m.aliases } : {}),
    ...(ctx ? { contextWindow: ctx } : {}),
    ...(state ? { loaded: state === 'loaded' } : {}),
    ...(m.meta?.n_params ? { params: m.meta.n_params } : {}),
  };
}

/** A value from a Prometheus text page (llama.cpp's `/metrics`, when it was started with `--metrics`). */
export function metric(text: string, name: string): number | undefined {
  const m = new RegExp(
    `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\{[^}]*\\})?\\s+([0-9.eE+-]+)`,
    'm',
  ).exec(text);
  const n = m ? Number(m[1]) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

/**
 * `templateKwargs`: also pass the effort to the chat template (`chat_template_kwargs`), which is how vLLM and
 * llama.cpp templates read it. OpenAI's own API refuses fields it does not know, so it gets `reasoning_effort` only.
 */
export function buildBody(
  req: StreamRequest,
  opts: { templateKwargs?: boolean; switch?: ThinkingSwitch } = {},
): Record<string, unknown> {
  // Reasoning off, the way this model's template understands (llm/thinking.ts).
  const off = req.thinking === false && opts.templateKwargs ? offFields(opts.switch ?? 'unknown') : undefined;
  const kwargs = {
    ...(req.reasoningEffort ? { reasoning_effort: req.reasoningEffort } : {}),
    ...(off?.kwargs ?? {}),
  };
  const s = req.sampling ?? {};
  const tools = req.tools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.inputSchema },
  }));
  return {
    model: req.model,
    stream: true,
    stream_options: { include_usage: true },
    ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(req.reasoningEffort ? { reasoning_effort: req.reasoningEffort } : {}),
    ...(off?.body ?? {}),
    ...(opts.templateKwargs && Object.keys(kwargs).length ? { chat_template_kwargs: kwargs } : {}),
    // llama.cpp reports its progress through a long prompt, and how much it took from its cache; other local
    // servers ignore the field.
    ...(opts.templateKwargs ? { return_progress: true } : {}),
    // Sampling from the config. top_k, min_p and repeat_penalty are local-server extensions; OpenAI's API
    // refuses fields it does not know, so it gets only the standard ones.
    ...(s.temperature !== undefined && req.temperature === undefined ? { temperature: s.temperature } : {}),
    ...(s.top_p !== undefined ? { top_p: s.top_p } : {}),
    ...(opts.templateKwargs
      ? {
          ...(s.top_k !== undefined ? { top_k: s.top_k } : {}),
          ...(s.min_p !== undefined ? { min_p: s.min_p } : {}),
          ...(s.repeat_penalty !== undefined ? { repeat_penalty: s.repeat_penalty } : {}),
        }
      : {}),
    // OpenAI's reasoning models refuse a presence penalty; local servers all take it. After a reply that
    // repeated itself, the anti-repetition level wins over the configured value when it is higher.
    ...(opts.templateKwargs && (req.antiRepeat || s.presence_penalty !== undefined)
      ? {
          presence_penalty: Math.max(
            s.presence_penalty ?? 0,
            req.antiRepeat ? Math.min(1.5, 0.5 * req.antiRepeat) : 0,
          ),
        }
      : {}),
    messages: [
      { role: 'system', content: req.system },
      ...(opts.templateKwargs ? withReasoning(req.messages) : req.messages.flatMap((m) => toWire(m))),
    ],
    ...(tools.length ? { tools } : {}),
  };
}

/**
 * The conversation for a local server, with the model's own reasoning sent back on its replies in the current
 * turn (`reasoning_content`, which llama.cpp hands to the chat template).
 *
 * Without it, the template renders each earlier reply without the reasoning the model generated, so the prompt
 * no longer matches what the server has cached from the middle of the last reply on. Most models then re-read
 * that much. Hybrid and recurrent models (Qwen 3.5 and later, and others with linear attention) cannot rewind
 * their state to the middle of the cache, and re-read the whole conversation, every step. With the reasoning
 * sent back, each request extends the cached one exactly.
 *
 * Templates (Qwen's among them) keep reasoning only after the last user message, so it is sent only there:
 * earlier reasoning would cost context and be dropped anyway.
 */
export function withReasoning(messages: Message[]): WireMsg[] {
  const wire = messages.flatMap((m) => toWire(m, true));
  // The template's idea of the last user message: a user message whose content is plain text (tool results and
  // the images that follow them do not count).
  let last = -1;
  for (let i = wire.length - 1; i >= 0; i--)
    if (wire[i]!.role === 'user' && typeof wire[i]!.content === 'string') {
      last = i;
      break;
    }
  for (let i = 0; i < last; i++) delete wire[i]!.reasoning_content;
  return wire;
}

type WireMsg = Record<string, unknown>;

function toWire(m: Message, reasoning = false): WireMsg[] {
  if (m.role === 'assistant') {
    const text = m.content
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('');
    const thought = reasoning
      ? m.content
          .filter((b) => b.type === 'thinking')
          .map((b) => b.text)
          .join('')
      : '';
    const toolCalls = m.content.flatMap((b) =>
      b.type === 'tool_use'
        ? [{ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input) } }]
        : [],
    );
    if (!text && !toolCalls.length) return [];
    return [
      {
        role: 'assistant',
        content: text || null,
        ...(thought ? { reasoning_content: thought } : {}),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      },
    ];
  }
  const out: WireMsg[] = [];
  const images: unknown[] = [];
  const userParts: unknown[] = [];
  for (const b of m.content) {
    if (b.type === 'tool_result') {
      out.push({ role: 'tool', tool_call_id: b.toolUseId, content: b.content || '(no output)' });
      for (const img of b.images ?? []) {
        images.push({ type: 'image_url', image_url: { url: `data:${img.mediaType};base64,${img.data}` } });
      }
    } else if (b.type === 'text') userParts.push({ type: 'text', text: b.text });
    else if (b.type === 'image') {
      userParts.push({ type: 'image_url', image_url: { url: `data:${b.mediaType};base64,${b.data}` } });
    }
  }
  // Chat-completions tool messages are text-only, so tool images ride along in a follow-up user message.
  if (images.length)
    out.push({ role: 'user', content: [{ type: 'text', text: '(image output from tool)' }, ...images] });
  if (userParts.length) {
    const onlyText = userParts.every((p) => (p as { type: string }).type === 'text');
    out.push({
      role: 'user',
      content: onlyText ? userParts.map((p) => (p as { text: string }).text).join('\n') : userParts,
    });
  }
  return out;
}

function mapStop(r: string, hasCalls: boolean): StopReason {
  if (r === 'tool_calls' || r === 'function_call') return 'tool_use';
  if (r === 'length') return 'max_tokens';
  if (r === 'content_filter') return 'refusal';
  if (r === 'stop') return hasCalls ? 'tool_use' : 'end_turn';
  return 'other';
}

interface Chunk {
  error?: { message?: string };
  /** llama.cpp, asked with `return_progress`: progress through the prompt before the first token. */
  prompt_progress?: { total?: number; cache?: number; processed?: number; time_ms?: number };
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  choices?: {
    finish_reason?: string | null;
    delta?: {
      content?: string | null;
      reasoning_content?: string;
      reasoning?: string;
      tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
    };
  }[];
}

/**
 * Splits streamed content into reasoning and answer when a model wraps its reasoning in <think> tags (Qwen,
 * DeepSeek-R1 and others, when the server does not separate it out). Tags can arrive split across chunks, so
 * anything that might be the start of a tag is held back until the next chunk decides it.
 */
export class ThinkTagSplitter {
  private buf = '';
  private inThink = false;
  /** Only reasoning at the very start of a reply counts; a "<think>" later on is just text. */
  private seenText = false;

  *push(chunk: string): Generator<StreamEvent> {
    this.buf += chunk;
    for (;;) {
      const tag = this.inThink ? '</think>' : '<think>';
      if (!this.inThink && this.seenText) {
        if (this.buf) yield { type: 'text', delta: this.buf };
        this.buf = '';
        return;
      }
      const i = this.buf.indexOf(tag);
      if (i >= 0) {
        const before = this.buf.slice(0, i);
        if (this.inThink) {
          if (before) yield { type: 'thinking', delta: before };
        } else if (before.trim()) {
          // Text came first: this reply has no leading reasoning block.
          this.seenText = true;
          continue;
        }
        this.buf = this.buf.slice(i + tag.length);
        if (this.inThink) this.buf = this.buf.replace(/^\s+/, ''); // the answer starts after the block
        this.inThink = !this.inThink;
        if (!this.inThink) this.seenText = true;
        continue;
      }
      // Keep a possible partial tag at the end for the next chunk.
      let keep = 0;
      for (let k = Math.min(tag.length - 1, this.buf.length); k > 0; k--) {
        if (tag.startsWith(this.buf.slice(-k))) {
          keep = k;
          break;
        }
      }
      const out = this.buf.slice(0, this.buf.length - keep);
      this.buf = this.buf.slice(this.buf.length - keep);
      if (out) {
        if (this.inThink) yield { type: 'thinking', delta: out };
        else if (out.trim()) {
          this.seenText = true;
          yield { type: 'text', delta: out };
        } else this.buf = out + this.buf; // leading whitespace before a possible <think>
      }
      return;
    }
  }

  *flush(): Generator<StreamEvent> {
    if (this.buf) yield { type: this.inThink ? 'thinking' : 'text', delta: this.buf };
    this.buf = '';
  }
}
