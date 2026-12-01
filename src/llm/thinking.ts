/**
 * How to turn a model's reasoning off for one request, read from its own chat template, so it works across
 * model families rather than guessing:
 *
 *  - `enable_thinking`: Qwen 3 and later, GLM, and most hybrid models built on their templates.
 *  - `thinking`: DeepSeek V3.1 and later, Granite, and templates that copied theirs.
 *  - `reasoning_effort`: gpt-oss and others whose reasoning has levels but cannot be switched off; "off" asks
 *    for the lowest level.
 *  - `unknown`: no template to read (a server other than llama.cpp, or a router): both of the first two are sent.
 *    Templates ignore variables they do not use, so this is harmless where it does nothing.
 *
 * It also checks that switching reasoning off changes only the end of the prompt, so the server can keep the
 * conversation it has cached: a template that rewrites earlier turns would make every switch a full re-read.
 */

export type ThinkingSwitch = 'enable_thinking' | 'thinking' | 'reasoning_effort' | 'unknown';

export interface ThinkingInfo {
  switch: ThinkingSwitch;
  /**
   * `safe`: only the end of the prompt changes; `unsafe`: earlier turns change too (switching costs a re-read);
   * `unverified`: the server could not show it.
   */
  cache: 'safe' | 'unsafe' | 'unverified';
  /** The template has a reasoning section at all (`<think>` and the like). */
  reasons?: boolean;
  /** The server's default sampling temperature, when it says. */
  temperature?: number;
  /** The server answered as llama.cpp (`/props`): it can report its progress through a prompt. */
  server?: 'llama.cpp';
  /** What the chat template does with reasoning and mid-turn messages (see templateTraits). */
  traits?: TemplateTraits;
}

/**
 * How a chat template treats a turn of tool calls, rendered by the server itself:
 *
 *  - `keepsReasoning`: it shows the model its reasoning on an earlier tool call of the same turn.
 *  - `plainBreaks`: a user message after a tool result changes how the turn before it renders, even with no
 *    reasoning sent (Qwen 3.5 drops the empty `<think></think>` it gave each reply). The server then reads the
 *    turn again whatever is sent.
 */
export interface TemplateTraits {
  keepsReasoning: boolean;
  plainBreaks: boolean;
}

const REASONING_MARK = 'zq-reasoning-7f3a';
const RESULT_MARK = 'zq-result-7f3a';
/** A turn with one tool call, with or without its reasoning sent back. */
const traitTurn = (reasoning: boolean) => [
  { role: 'system', content: 'You are a helpful assistant.' },
  { role: 'user', content: 'List the files.' },
  {
    role: 'assistant',
    content: '',
    ...(reasoning ? { reasoning_content: `I should list them. ${REASONING_MARK}` } : {}),
    tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'ls', arguments: '{"path":"."}' } }],
  },
  { role: 'tool', tool_call_id: 'call_1', content: `a.txt\nb.txt ${RESULT_MARK}` },
];

/** Whether `after` still renders everything up to the end of the tool result exactly as `before` did. */
function keepsTurn(before: string, after: string): boolean {
  const end = before.indexOf(RESULT_MARK);
  if (end < 0) return false;
  for (let i = 0; i < end + RESULT_MARK.length; i++) if (before[i] !== after[i]) return false;
  return true;
}

/**
 * Render a turn with the server's own template three ways (with its reasoning; without it; without it and with a
 * user message after the tool result) and read off what the template does. Undefined when it can't be rendered.
 */
export async function templateTraits(
  render: (messages: unknown[]) => Promise<string | undefined>,
): Promise<TemplateTraits | undefined> {
  const note = { role: 'user', content: 'Carry on.' };
  const [plain, replay, plainNote] = await Promise.all([
    render(traitTurn(false)),
    render(traitTurn(true)),
    render([...traitTurn(false), note]),
  ]);
  if (plain === undefined || replay === undefined || plainNote === undefined) return undefined;
  return { keepsReasoning: replay.includes(REASONING_MARK), plainBreaks: !keepsTurn(plain, plainNote) };
}

/**
 * The wire format for a model (llm/wire.ts). Reasoning goes back only where the template shows it on the turn's
 * replies and rewrites the turn at the next user message even without it (Qwen 3.5 and later): there it costs no
 * extra reading and every step extends the cached prompt exactly. Where the template renders a turn the same with
 * or without it (Qwen 3, GLM, MiniMax, Nemotron, Gemma 4), sending it would make every user message, note or tool
 * image re-read the turn, so they get the plain format, as does anything not checked.
 */
export function wireMode(info: ThinkingInfo | undefined): WireMode {
  const t = info?.server === 'llama.cpp' ? info.traits : undefined;
  return t?.keepsReasoning && t.plainBreaks ? { reasoning: true } : PLAIN_WIRE;
}

import { PLAIN_WIRE, type WireMode } from './wire.js';

/** Which switch a chat template reads. */
export function detectSwitch(template: string | undefined): ThinkingSwitch {
  if (!template) return 'unknown';
  if (/\benable_thinking\b/.test(template)) return 'enable_thinking';
  if (
    /\{%-?\s*(?:if|elif)\s+(?:not\s+)?thinking\b|\bthinking\s+is\s+(?:defined|true|false|not)|\bthinking\s*==/.test(
      template,
    )
  )
    return 'thinking';
  if (/\breasoning_effort\b/.test(template)) return 'reasoning_effort';
  return 'unknown';
}

/** The request fields that turn reasoning off with a given switch. */
export function offFields(sw: ThinkingSwitch): {
  kwargs: Record<string, unknown>;
  body: Record<string, unknown>;
} {
  switch (sw) {
    case 'enable_thinking':
      return { kwargs: { enable_thinking: false }, body: {} };
    case 'thinking':
      return { kwargs: { thinking: false }, body: {} };
    case 'reasoning_effort':
      return { kwargs: { reasoning_effort: 'low' }, body: { reasoning_effort: 'low' } };
    case 'unknown':
      return { kwargs: { enable_thinking: false, thinking: false }, body: {} };
  }
}

/** Match the tool used in both template probes so llama.cpp selects its tool-use template. */
export const PROBE_TOOL = {
  type: 'function',
  function: {
    name: 'ls',
    description: 'List files at a path.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
};

/** A short conversation with a tool call, ending in a marked user message. */
const MARK = 'zq-cache-check-7f3a';
export const PROBE_MESSAGES = [
  { role: 'system', content: 'You are a helpful assistant.' },
  { role: 'user', content: 'List the files.' },
  {
    role: 'assistant',
    content: '',
    tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'ls', arguments: '{"path":"."}' } }],
  },
  { role: 'tool', tool_call_id: 'call_1', content: 'a.txt\nb.txt' },
  { role: 'assistant', content: 'There are two files.' },
  { role: 'user', content: `Thanks. ${MARK}` },
];

/**
 * Whether two renderings of the same conversation (reasoning on, reasoning off) differ only after its last
 * message: then switching keeps the cached prefix.
 */
export function cacheVerdict(on: string | undefined, off: string | undefined): ThinkingInfo['cache'] {
  if (on === undefined || off === undefined) return 'unverified';
  if (on === off) return 'unverified'; // the server ignored the switch here
  let i = 0;
  while (i < on.length && i < off.length && on[i] === off[i]) i++;
  const last = Math.max(on.lastIndexOf(MARK), off.lastIndexOf(MARK));
  return last >= 0 && i >= last + MARK.length ? 'safe' : 'unsafe';
}
