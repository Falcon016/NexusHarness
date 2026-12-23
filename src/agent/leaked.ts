/**
 * Tool calls that reach us as raw text in Muse Glimmer's own format.
 *
 * Muse Glimmer addresses every message to someone ("<|start|>assistant to=ls<|message|>…") and writes a call as
 * <atem:function_calls>. The model server turns that into a structured call. It cannot when the model skips a piece
 * of the framing, which small quantizations do, or when the server is too old to know the format. The whole thing
 * then arrives as the reply's text, with two results: the turn looks finished, and the broken call goes back to the
 * model as something it said, so it writes the next one the same way, and every "continue" gets stuck again.
 *
 * So the call is read from the text where nothing about it is in doubt, and the markup never goes back to the model.
 * What is read is held to the same rules as any call: an offered tool, valid input, the user's approval mode.
 */
import type { ContentBlock, Message, ToolSpec } from '../llm/types.js';

export interface LeakedReply {
  /** What the reply says to the user, without the markup. */
  text: string;
  /** The calls in it, when every one of them is complete and nothing else is mixed in. */
  calls?: { name: string; input: Record<string, unknown> }[];
  /** Tools it tried to call, for the note when the calls cannot be read. */
  names: string[];
}

const MARKUP = /<\|start\|>\s*assistant\b|<\/?atem:(?:function_calls|invoke|parameter)\b/;
/** Code in a reply is an example, not a call. Blanked rather than removed, so positions stay the same. */
const CODE = /```[\s\S]*?```|(`{1,2})[^`\n]+?\1/g;
const PARAM = /<atem:parameter name="([\w.$-]+)">([\s\S]*?)<\/atem:parameter>/g;
const INVOKE = /<atem:invoke name="([\w.:-]+)">([\s\S]*?)<\/atem:invoke>/g;
/** The tags around a call, whole or cut short ("<atem:invoke name..."). */
const WRAPPER = /<\/?atem:(?:function_calls|invoke)[^>\n]*>?/g;
const CONTROL = /<\|(?:message|eom|eot)\|>/g;

const start = (text: string): number =>
  text.includes('<|start|>') || text.includes('atem:')
    ? text.replace(CODE, (c) => ' '.repeat(c.length)).search(MARKUP)
    : -1;

/** A value as the tool expects it: text stays as it is, anything else is written as JSON in this format. */
function value(raw: string, schema: unknown): unknown {
  const type = (schema as { type?: unknown } | undefined)?.type;
  if (type === undefined || type === 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw; // the tool's own check says what is wrong with it
  }
}

/** The markup in a reply's text, read; undefined when there is none. */
export function leakedReply(text: string, tools: ToolSpec[] = []): LeakedReply | undefined {
  const at = start(text);
  if (at < 0) return undefined;
  const said = [text.slice(0, at)];
  const calls: NonNullable<LeakedReply['calls']> = [];
  const names: string[] = [];
  let clear = true;

  const add = (name: string, body: string) => {
    names.push(name);
    const spec = tools.find((t) => t.name === name);
    const props = (spec?.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties;
    const input: Record<string, unknown> = {};
    for (const [, key, raw] of body.matchAll(PARAM)) {
      if (Object.hasOwn(input, key!)) clear = false;
      input[key!] = value(raw!, props?.[key!]);
    }
    if (!spec || body.replace(PARAM, '').replace(WRAPPER, '').trim()) clear = false;
    calls.push({ name, input });
  };

  for (const part of text.slice(at).split(/<\|start\|>\s*assistant\b/)) {
    const head = /^\s*(?:to=([\w.-]+))?:?/.exec(part)!;
    const to = head[1];
    const body = part.slice(head[0].length).replace(CONTROL, '');
    if (to === 'self') continue; // reasoning
    if (to === 'user') {
      const markup = start(body);
      said.push(markup < 0 ? body : body.slice(0, markup));
      if (markup >= 0) clear = false;
      continue;
    }
    const invokes = [...body.matchAll(INVOKE)];
    if (invokes.length) {
      for (const [, name, inner] of invokes) add(name!, inner!);
      if (body.replace(INVOKE, '').replace(WRAPPER, '').trim()) clear = false;
      if (to && invokes.some(([, name]) => name !== to)) clear = false;
    } else if (to && body.includes('<atem:parameter')) add(to, body);
    else if (body.replace(WRAPPER, '').trim()) clear = false;
    else if (to && tools.some((t) => t.name === to)) {
      // A tool was addressed and nothing followed: there is a call here that cannot be known.
      names.push(to);
      clear = false;
    }
  }
  return {
    text: said
      .map((s) => s.trim())
      .filter(Boolean)
      .join('\n\n'),
    ...(clear && calls.length ? { calls } : {}),
    names: [...new Set(names)],
  };
}

/** A reply's text without leaked markup; the same string when there is none. */
export const withoutLeaks = (text: string): string => leakedReply(text)?.text ?? text;

/** Whether the calls repeat something from a tool result or from the user: quoted text is not the model's own call. */
export function isQuoted(text: string, messages: Message[]): boolean {
  const params = [...text.matchAll(PARAM)].map((m) => m[0]);
  return messages.some(
    (m) =>
      m.role === 'user' &&
      m.content.some((b) => {
        const t = b.type === 'text' ? b.text : b.type === 'tool_result' ? b.content : '';
        return t.includes('<atem:parameter') && params.some((p) => t.includes(p));
      }),
  );
}

/** A reply with the markup taken out of its text. The same message when there is none. */
export function cleanMessage(m: Message): Message {
  if (m.role !== 'assistant' || !m.content.some((b) => b.type === 'text' && start(b.text) >= 0)) return m;
  return {
    role: 'assistant',
    content: m.content.flatMap((b): ContentBlock[] => {
      if (b.type !== 'text') return [b];
      const text = withoutLeaks(b.text);
      return text ? [{ ...b, text }] : [];
    }),
  };
}

/** The conversation for the model, without broken calls from before they were caught: it copies what it sees. */
export function cleanMessages(messages: Message[]): Message[] {
  return messages.map(cleanMessage).filter((m) => m.content.length);
}
