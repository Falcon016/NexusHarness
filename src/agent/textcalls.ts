/**
 * Tool calls a model wrote out as plain text instead of making them.
 *
 * Servers turn a model's call into a structured one only when it names a tool that was offered. A model that
 * reaches for a tool it was not given (`browser_evaluate` from another harness, say) gets its call back as
 * ordinary text. With no structured call the turn looks finished, so the work silently stops and the user is
 * left typing "continue". The agent uses this to spot that case and tell the model what went wrong.
 */

/** Starts the note sent to the model when it wrote a tool call as text. */
export const TOOL_CALL_NOTE = '[Tool call check]';

/** Nudges per request from the user: a model that keeps doing it is not helped by a third reminder. */
export const MAX_TEXT_CALL_NOTES = 2;

const FENCE = /```[\s\S]*?```/g;
// Inline code: `x` or ``x``, on one line. A reply that names the format in backticks is talking about it.
const INLINE_CODE = /(`{1,2})[^`\n]+?\1/g;
// The shapes models use: Qwen/Hermes `<tool_call>`, `<function=name>`, and Anthropic-style `<invoke name="…">`.
const FUNCTION_TAG = /<function=([\w.:-]+)\s*>/g;
const INVOKE_TAG = /<invoke\s+name\s*=\s*["']([\w.:-]+)["']\s*>/g;
const CALL_BLOCK = /<tool_call>([\s\S]*?)<\/tool_call>/g;
const JSON_NAME = /"name"\s*:\s*"([\w.:-]+)"/;

/**
 * The tool names written as a call in a reply's text, or undefined when the reply holds no such call.
 * Examples inside code fences or inline code are ignored: an answer about the format is not a call. The list can be empty
 * when a call was written but its tool could not be read.
 */
export function textToolCalls(text: string): string[] | undefined {
  const t = text.replace(FENCE, '').replace(INLINE_CODE, '');
  const names: string[] = [];
  for (const m of t.matchAll(FUNCTION_TAG)) names.push(m[1]!);
  for (const m of t.matchAll(INVOKE_TAG)) names.push(m[1]!);
  for (const m of t.matchAll(CALL_BLOCK)) {
    const inner = m[1]!;
    if (inner.includes('<function=')) continue; // already counted above
    const j = JSON_NAME.exec(inner);
    if (j) names.push(j[1]!);
  }
  const wrote = names.length > 0 || /<tool_call>[\s\S]*?<\/tool_call>/.test(t);
  return wrote ? [...new Set(names)] : undefined;
}

/** What to tell the model: which names are not tools (and what is), and that the call did not run. */
export function textCallNote(written: string[], available: string[]): string {
  const unknown = written.filter((n) => !available.includes(n));
  const head = `${TOOL_CALL_NOTE} Your last reply wrote a tool call as plain text, so it was not run. `;
  if (!unknown.length) {
    return (
      head +
      `Call the tool through the tool-calling interface, not as text in your reply. ` +
      `Nothing was done yet: make the call again.`
    );
  }
  // Tools that start like the missing one (`browser_`…) are the likely meant ones; otherwise list them all.
  const prefixes = unknown.map((n) => n.split('_')[0]! + '_');
  const near = available.filter((a) => prefixes.some((p) => a.startsWith(p)));
  const list = (near.length ? near : available).join(', ');
  return (
    head +
    `${unknown.map((n) => `"${n}"`).join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not a tool you have. ` +
    `${near.length ? 'Similar tools' : 'Available tools'}: ${list}. ` +
    `Use one of those with the tool-calling interface, or do it another way (for example by running a script). ` +
    `Do not write tool calls as text.`
  );
}
