/**
 * The conversation as an OpenAI-compatible server receives it (`messages` in /chat/completions).
 *
 * A local server keeps the prompt it last processed and reuses it when the next request starts the same way, so
 * the next step only reads what is new. That reuse breaks wherever the chat template renders an earlier part of
 * the conversation differently from last time; the server then reads everything from there again.
 *
 * `PLAIN_WIRE` is the format every server got before reasoning was sent back, and what most still get: servers we
 * know nothing about, and llama.cpp models whose template renders a turn the same way with or without reasoning
 * (Qwen 3, GLM, MiniMax, Nemotron, Gemma 4, gpt-oss). For those, sending reasoning back made the template rewrite
 * the whole turn at every user message, a reasoning-budget note or a tool image included, and the server read it
 * all again.
 *
 * `reasoning`: the model's reasoning goes back as `reasoning_content` on its replies since the last user message,
 * for templates that put a reasoning block on each of those replies anyway (Qwen 3.5 and later, empty when none is
 * sent) and drop them all at the next user message whatever is sent. There it costs nothing extra, the prompt
 * matches what the model generated, and each step extends the cached prompt exactly. The template is checked once
 * per model: `templateTraits` and `wireMode` in llm/thinking.ts.
 */
import type { Message } from './types.js';

export type ReasoningReplay = boolean | 'all';

export interface WireMode {
  /** Replay no reasoning, the current turn, or all turns as required by the provider. */
  reasoning: ReasoningReplay;
}

/** The format from before reasoning was sent back. */
export const PLAIN_WIRE: WireMode = { reasoning: false };

export type WireMsg = Record<string, unknown>;

/**
 * Where reasoning sent back starts: just after the last message that goes to the server as a user message. That
 * is anything the user or the harness writes (a note included) and a tool result with images, whose images
 * follow it as a user message. Chat templates drop the reasoning of every reply before such a message.
 */
export function replayStart(messages: Message[], reasoning: ReasoningReplay = true): number {
  if (reasoning === 'all') return 0;
  if (!reasoning) return messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (
      m.role === 'user' &&
      m.content.some(
        (b) => b.type === 'text' || b.type === 'image' || (b.type === 'tool_result' && !!b.images?.length),
      )
    )
      return i + 1;
  }
  return 0;
}

export function toWireMessages(messages: Message[], mode: WireMode = PLAIN_WIRE): WireMsg[] {
  const start = replayStart(messages, mode.reasoning);
  return messages.flatMap((m, i) => toWire(m, i >= start));
}

function toWire(m: Message, reasoning: boolean): WireMsg[] {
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
