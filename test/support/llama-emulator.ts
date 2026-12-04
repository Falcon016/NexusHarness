/**
 * A stand-in for a llama.cpp server, for tests and the offline prompt-reuse benchmark. It does what matters for
 * prompt reuse and nothing else: no model runs.
 *
 *  - Renders each request with a real chat template (@huggingface/jinja), after converting the messages the way
 *    llama.cpp does: `reasoning_content` passed on, tool-call arguments parsed, and any content with an image
 *    turned into one string with a media marker (llama.cpp's `contains_media()` path).
 *  - Keeps one slot's cache: the last prompt plus what was generated after it (in the template's own format).
 *    The next request reuses the longest common prefix and "reads" the rest, which is what it reports as
 *    `prompt_progress`, `usage.prompt_tokens_details.cached_tokens` and `timings`.
 *  - Replies from a script, one reply per completed request. A request stopped mid-reply (a reasoning budget)
 *    does not use up its reply: the retry gets it again, without reasoning when the retry turns reasoning off.
 *
 * Tokens are counted as characters / 4; an image counts as IMAGE_CHARS characters.
 */
import { createHash } from 'node:crypto';
import { Template } from '@huggingface/jinja';

export interface ScriptedReply {
  reasoning?: string;
  content?: string;
  calls?: { name: string; arguments: Record<string, unknown> }[];
}

/** What one chat request looked like to the server. */
export interface ServedRequest {
  /** The rendered prompt. */
  prompt: string;
  /** The wire messages as received. */
  messages: Record<string, unknown>[];
  kwargs: Record<string, unknown>;
  progress: boolean;
  /** Where this prompt first differs from what the slot held, and what the slot held there. */
  firstChange: number;
  /** Characters reused from the cache, and read fresh. */
  cachedChars: number;
  freshChars: number;
  /** What the slot held, and what this prompt has, from the first change on (a short excerpt of each). */
  held: string;
  /** The previous request's prompt length: a first change before it means already-read prompt was re-read. */
  previousPromptChars: number;
  aborted: boolean;
  reply: ScriptedReply;
  /** The reasoning budget the request asked the server to keep (`reasoning_budget_tokens`). */
  budget?: number;
}

export const IMAGE_CHARS = 4000;
export const tokens = (chars: number) => Math.ceil(chars / 4);

type Wire = Record<string, unknown>;

/** llama.cpp's message conversion before the template sees them (common/chat.cpp, server-common.cpp). */
export function llamaMessages(messages: Wire[]): Wire[] {
  return messages.map((m) => {
    const out: Wire = { ...m };
    if (Array.isArray(m.content)) {
      const parts = m.content as { type: string; text?: string; image_url?: { url: string } }[];
      if (parts.some((p) => p.type === 'image_url')) {
        // Media in a message: one string, text parts joined by newlines, none around a media marker.
        let text = '';
        let lastMedia = false;
        for (const p of parts) {
          if (p.type === 'image_url') {
            text += `<__media__:${createHash('sha1')
              .update(p.image_url?.url ?? '')
              .digest('hex')
              .slice(0, 8)}>`;
            lastMedia = true;
          } else {
            if (!lastMedia && text) text += '\n';
            text += p.text ?? '';
            lastMedia = false;
          }
        }
        out.content = text;
      }
    }
    if (m.content === null) out.content = '';
    if (typeof m.reasoning_content === 'string' && !m.reasoning_content) delete out.reasoning_content;
    if (Array.isArray(m.tool_calls))
      out.tool_calls = (m.tool_calls as { function: { name: string; arguments: string } }[]).map((c) => ({
        ...c,
        function: { ...c.function, arguments: JSON.parse(c.function.arguments || '{}') as unknown },
      }));
    return out;
  });
}

/** Media markers stand for an image's tokens. */
const expandMedia = (s: string) =>
  s.replace(/<__media__:([0-9a-f]+)>/g, (_, h: string) => `<img ${h}>`.padEnd(IMAGE_CHARS, '.'));

function lcp(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

export interface EmulatorOptions {
  template: string;
  /** One reply per completed request, in order. Past the end: a short final answer. */
  replies: ScriptedReply[];
  /** Characters of streamed reasoning per chunk. */
  chunk?: number;
  /**
   * A hybrid model (Qwen 3.5 and later: linear attention), which cannot rewind to any point of its cache, only to a
   * saved checkpoint. Checkpoints follow llama.cpp's rules (server-context.cpp): one at the start of a user message
   * (no closer than 8,192 tokens to the last, except the last user message), one just before the end of each
   * prompt (within a 512-token batch), at most 32, thinned to the spacing when full.
   */
  hybrid?: boolean;
  /** Where a user message starts in a rendered prompt (ChatML by default). */
  userStart?: RegExp;
  /**
   * False: an older llama.cpp, which ignores `reasoning_budget_tokens`. Otherwise reasoning past the budget is
   * cut there, with `reasoning_budget_message`, and the reply goes on (common_reasoning_budget in sampling).
   */
  reasoningBudget?: boolean;
  /**
   * Characters per token where the server cuts reasoning at its budget (4 by default). More stands for reasoning
   * of indented code, where one token can be a long run of spaces.
   */
  charsPerToken?: number;
}

const MIN_STEP = 8192 * 4;
const UBATCH = 512 * 4;
const MAX_CHECKPOINTS = 32;

export class LlamaEmulator {
  readonly served: ServedRequest[] = [];
  private tmpl: Template;
  private slot = '';
  /** Checkpoints of a hybrid model: positions it can restore to, oldest first. */
  private checkpoints: number[] = [];
  private lastPrompt = 0;
  private next = 0;

  constructor(private o: EmulatorOptions) {
    this.tmpl = new Template(o.template);
  }

  render(messages: Wire[], kwargs: Record<string, unknown> = {}, tools?: unknown, generation = true): string {
    return expandMedia(
      this.tmpl.render({
        messages: llamaMessages(messages),
        ...(tools ? { tools } : {}),
        add_generation_prompt: generation,
        bos_token: '',
        eos_token: '',
        ...kwargs,
      }),
    );
  }

  /** A fetch that answers like llama.cpp at any base URL. */
  readonly fetch = (async (input: string | URL | Request, init?: RequestInit) =>
    this.handle(new Request(input, init), init?.signal ?? undefined)) as typeof fetch;

  async handle(req: Request, signal?: AbortSignal): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (req.method === 'GET' && path === '/props')
      return Response.json({
        chat_template: this.o.template,
        build_info: 'emulator',
        default_generation_settings: { params: { temperature: 0.6 } },
      });
    if (req.method === 'POST' && path === '/apply-template') {
      const body = (await req.json()) as {
        messages: Wire[];
        tools?: unknown;
        chat_template_kwargs?: Record<string, unknown>;
      };
      try {
        return Response.json({ prompt: this.render(body.messages, body.chat_template_kwargs, body.tools) });
      } catch (e) {
        return Response.json({ error: { message: String(e) } }, { status: 500 });
      }
    }
    if (req.method === 'POST' && path.endsWith('/chat/completions'))
      return this.chat((await req.json()) as Wire, signal);
    return new Response('not found', { status: 404 });
  }

  private chat(body: Wire, signal?: AbortSignal): Response {
    const messages = body.messages as Wire[];
    const kwargs = (body.chat_template_kwargs ?? {}) as Record<string, unknown>;
    const thinking = kwargs.enable_thinking !== false && kwargs.thinking !== false;
    const prompt = this.render(messages, kwargs, body.tools);
    const firstChange = lcp(this.slot, prompt);
    // What can be kept: the common prefix, or for a hybrid model whose cache diverges, the last checkpoint before it.
    let reuse = firstChange;
    if (this.o.hybrid && firstChange < this.slot.length) {
      reuse = Math.max(0, ...this.checkpoints.filter((c) => c <= firstChange));
      this.checkpoints = this.checkpoints.filter((c) => c <= reuse);
    }
    if (this.o.hybrid) this.checkpoint(prompt, reuse);
    const served: ServedRequest = {
      prompt,
      messages,
      kwargs,
      progress: body.return_progress === true,
      firstChange,
      held: `${this.slot.slice(firstChange, firstChange + 60)} ≠ ${prompt.slice(firstChange, firstChange + 60)}`,
      cachedChars: reuse,
      freshChars: prompt.length - reuse,
      previousPromptChars: this.lastPrompt,
      aborted: false,
      reply: {},
    };
    this.served.push(served);
    // A request without tools (a compaction summary, a one-off question) is not the model's next step.
    const aside = !Array.isArray(body.tools) || !body.tools.length;
    const reply: ScriptedReply = aside
      ? { content: 'Summary: the user asked for work in this folder; it is in progress.' }
      : { ...(this.o.replies[this.next] ?? { content: 'Done.' }) };
    if (!thinking) delete reply.reasoning;
    const asked = body.reasoning_budget_tokens;
    if (typeof asked === 'number') {
      served.budget = asked;
      if (
        this.o.reasoningBudget !== false &&
        reply.reasoning &&
        reply.reasoning.length > asked * (this.o.charsPerToken ?? 4)
      )
        reply.reasoning = `${reply.reasoning.slice(0, asked * (this.o.charsPerToken ?? 4))}${String(body.reasoning_budget_message ?? '')}`;
    }
    served.reply = reply;
    this.slot = prompt;
    this.lastPrompt = prompt.length;

    // The chunks to stream: progress, reasoning in pieces, content, tool calls, then usage.
    const chunks: Wire[] = [];
    const total = tokens(prompt.length);
    const cached = tokens(reuse);
    if (served.progress) {
      chunks.push({
        choices: [{ index: 0, delta: { role: 'assistant', content: null } }],
        prompt_progress: { total, cache: cached, processed: cached, time_ms: 0 },
      });
      chunks.push({
        choices: [{ index: 0, delta: { role: 'assistant', content: null } }],
        prompt_progress: { total, cache: cached, processed: total, time_ms: 1 },
      });
    }
    const size = this.o.chunk ?? 256;
    const reasoning = reply.reasoning ?? '';
    for (let i = 0; i < reasoning.length; i += size)
      chunks.push({ choices: [{ index: 0, delta: { reasoning_content: reasoning.slice(i, i + size) } }] });
    if (reply.content) chunks.push({ choices: [{ index: 0, delta: { content: reply.content } }] });
    (reply.calls ?? []).forEach((c, index) =>
      chunks.push({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index,
                  id: `call_${this.served.length}_${index}`,
                  type: 'function',
                  function: { name: c.name, arguments: JSON.stringify(c.arguments) },
                },
              ],
            },
          },
        ],
      }),
    );
    const generated = this.generated(messages, kwargs, body.tools, prompt, reply);
    chunks.push({
      choices: [{ index: 0, delta: {}, finish_reason: reply.calls?.length ? 'tool_calls' : 'stop' }],
    });
    chunks.push({
      choices: [],
      usage: {
        prompt_tokens: total,
        completion_tokens: tokens(generated.length),
        prompt_tokens_details: { cached_tokens: cached },
      },
      timings: { cache_n: cached, prompt_n: total - cached, predicted_n: tokens(generated.length) },
    });

    const enc = new TextEncoder();
    let sent = 0;
    let reasoningSent = 0;
    let over = false;
    const finish = (aborted: boolean) => {
      if (over) return;
      over = true;
      if (aborted) {
        served.aborted = true;
        this.slot = prompt + reasoning.slice(0, reasoningSent);
      } else {
        this.slot = prompt + generated;
        if (!aside) this.next++;
      }
    };
    const stream = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        if (signal?.aborted) {
          finish(true);
          controller.error(new DOMException('The operation was aborted.', 'AbortError'));
          return;
        }
        const c = chunks[sent++];
        if (!c) {
          finish(false);
          controller.enqueue(enc.encode('data: [DONE]\n\n'));
          controller.close();
          return;
        }
        const d = (c.choices as { delta?: { reasoning_content?: string } }[])[0]?.delta;
        if (d?.reasoning_content) reasoningSent += d.reasoning_content.length;
        controller.enqueue(enc.encode(`data: ${JSON.stringify(c)}\n\n`));
        // Usage comes once generation is over: a client that stops reading after it stopped nothing.
        if (sent === chunks.length) finish(false);
      },
      cancel: () => finish(true),
    });
    signal?.addEventListener('abort', () => finish(true));
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  }

  /** llama.cpp's checkpoints while reading prompt[from..]: user message starts, and near the end. */
  private checkpoint(prompt: string, from: number) {
    const starts = [...prompt.matchAll(this.o.userStart ?? /<\|im_start\|>user/g)].map((m) => m.index);
    const lastUser = starts.at(-1);
    const add = (pos: number, force: boolean) => {
      const last = this.checkpoints.at(-1) ?? -Infinity;
      if (pos <= last || (!force && this.checkpoints.length && pos <= last + MIN_STEP)) return;
      if (this.checkpoints.length + 1 >= MAX_CHECKPOINTS) {
        // Full: thin to the minimum spacing, then drop the oldest.
        const kept: number[] = [];
        for (const c of this.checkpoints) if (!kept.length || c > kept.at(-1)! + MIN_STEP) kept.push(c);
        this.checkpoints = kept;
      }
      while (this.checkpoints.length >= MAX_CHECKPOINTS) this.checkpoints.shift();
      this.checkpoints.push(pos);
    };
    for (const p of starts) if (p >= from) add(p, p === lastUser);
    const end = prompt.length - UBATCH;
    if (end > from) add(end, true);
  }

  /** What the model generated after the prompt, in the template's own format. */
  private generated(
    messages: Wire[],
    kwargs: Record<string, unknown>,
    tools: unknown,
    prompt: string,
    r: ScriptedReply,
  ) {
    const reply: Wire = {
      role: 'assistant',
      content: r.content ?? '',
      ...(r.reasoning ? { reasoning_content: r.reasoning } : {}),
      ...(r.calls?.length
        ? {
            tool_calls: r.calls.map((c, i) => ({
              id: `g${i}`,
              type: 'function',
              function: { name: c.name, arguments: JSON.stringify(c.arguments) },
            })),
          }
        : {}),
    };
    let full: string;
    try {
      full = this.render([...messages, reply], kwargs, tools, false);
    } catch {
      return `${r.reasoning ?? ''}${r.content ?? ''}`;
    }
    const i = lcp(prompt, full);
    let gen = full.slice(Math.min(i, prompt.length));
    // A template that never shows reasoning still had the model write it.
    if (r.reasoning && !gen.includes(r.reasoning)) gen = `${r.reasoning}\n</think>\n\n${gen}`;
    return gen;
  }
}
