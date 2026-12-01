/**
 * The conversation as an OpenAI-compatible server receives it (`messages` in /chat/completions).
 *
 * `PLAIN_WIRE` sends no reasoning back: what every local server gets. A llama.cpp server then reads part of the
 * history again where its chat template renders replies without the reasoning the model generated, which was
 * faster in practice than sending reasoning back. Only DeepSeek's API gets reasoning back (`'all'`), because it
 * requires it during tool use.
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
