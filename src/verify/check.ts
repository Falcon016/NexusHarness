/**
 * The final check of a goal. When the goal's own check (which sees the whole conversation) says the goal is met,
 * the running model is asked once more, in a session of its own: no conversation, no tools, no reasoning, only the
 * goal, the agent's summary, the change since the goal was set and the quality gates' output. It answers with a
 * short JSON verdict. Work it finds missing goes to a fresh session (see `handoff`), so the next attempt starts
 * from the files and a plain statement of what is left, not from the conversation that missed it.
 */
import { assemble } from '../llm/assemble.js';
import type { ResolvedModel } from '../llm/registry.js';

export interface Evidence {
  /** The goal condition, in the user's words. */
  task: string;
  /** The agent's last reply: what it says it did. */
  summary: string;
  /** Files changed (a stat) and the diff, or "(no changes)". */
  changes: string;
  /** Quality gate commands and the end of their output. */
  commands?: string;
}

export interface FinalVerdict {
  done: boolean;
  /** Parts of the task not done, or not shown done by the changes. */
  missing: string[];
  /** Changes the task did not ask for that should be undone. */
  unrequested: string[];
}

export const CHECK_SYSTEM = `You check whether a coding task is finished. You see the task, the summary the agent wrote, the changes it made (a diff) and the output of commands. You do not see the conversation. Judge only from this evidence.

Reply with one JSON object and nothing else:
{"done": true or false, "missing": ["..."], "unrequested": ["..."]}

- "missing": each part of the task that the changes do not do. A part the summary claims but the changes do not show is missing. A stub, a TODO or a comment in place of the work is missing. Say each one in a short sentence an engineer can act on.
- "unrequested": changes the task did not ask for that should be undone, such as deleted tests, disabled checks or unrelated edits. Tests, docs or changes the task needs are not unrequested.
- "done" is true only when "missing" and "unrequested" are both empty.
- If the task needs no file changes (for example "make the tests pass" and they already pass), judge it by the command output.`;

/** The message the check reads. */
export function checkMessage(e: Evidence): string {
  return [
    `<task>\n${e.task}\n</task>`,
    `<summary>\n${e.summary || '(no summary)'}\n</summary>`,
    `<changes>\n${e.changes}\n</changes>`,
    ...(e.commands ? [`<command_output>\n${e.commands}\n</command_output>`] : []),
  ].join('\n\n');
}

/** Read the verdict. Throws when there is none: an unreadable answer is never taken as unfinished work. */
export function parseFinal(text: string): FinalVerdict {
  const body = text.replace(/<think>[\s\S]*?<\/think>/g, '');
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('the check gave no verdict');
  let j: unknown;
  try {
    j = JSON.parse(body.slice(start, end + 1));
  } catch {
    throw new Error('the check gave no readable verdict');
  }
  const o = j as Record<string, unknown>;
  const list = (v: unknown) =>
    Array.isArray(v)
      ? v
          .map((x) => String(x).trim())
          .filter(Boolean)
          .slice(0, 12)
      : [];
  const missing = list(o.missing);
  const unrequested = list(o.unrequested);
  if (typeof o.done !== 'boolean') throw new Error('the check gave no done: true/false');
  // Strict: "done" with something listed is not done. Nothing listed but "not done" says nothing to act on, so
  // the agent is asked to go through the task again.
  if (!o.done && !missing.length && !unrequested.length)
    missing.push('Not every part of the task is shown done by the changes: go through the task again.');
  return { done: o.done && !missing.length && !unrequested.length, missing, unrequested };
}

/**
 * Ask the model, alone. Reasoning off, no tools, its own short system prompt: a separate session, so the verdict
 * is not steered by the conversation that produced the work. One retry if the answer is unreadable.
 */
export async function finalCheck(
  model: ResolvedModel,
  e: Evidence,
  signal?: AbortSignal,
): Promise<FinalVerdict> {
  let last: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    const sig = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(180_000)]);
    await model.provider.thinkingInfo?.(model.model, sig, false).catch(() => undefined);
    const r = await assemble(
      model.provider.stream({
        model: model.model,
        system: CHECK_SYSTEM,
        messages: [{ role: 'user', content: [{ type: 'text', text: checkMessage(e) }] }],
        tools: [],
        maxTokens: 700,
        thinking: false,
        signal: sig,
      }),
      {},
    );
    const text = r.message.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
    try {
      return parseFinal(text);
    } catch (err) {
      last = err;
      if (signal?.aborted) break;
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

/** What is left, as lines for the handoff and the user. */
export function workLeft(v: FinalVerdict): string[] {
  return [...v.missing, ...v.unrequested.map((u) => `Undo: ${u}`)];
}

/**
 * The first message of the fresh session that picks the goal up. It describes the state of the work and what is
 * left, the way a colleague would hand it over; it does not mention a check.
 */
export function handoff(o: {
  task: string;
  summary: string;
  stat: string;
  work: string[];
  gates: string[];
}): string {
  return [
    `[Goal] You are picking up a task that an earlier session started. Its changes are already in the files: build on them, do not start over.`,
    '',
    `The task, in the user's words:\n${o.task}`,
    '',
    `What the earlier session said it did:\n${o.summary || '(nothing)'}`,
    '',
    `Files changed so far:\n${o.stat || '(none)'}`,
    '',
    `Still to do:\n${o.work.map((w) => `- ${w}`).join('\n')}`,
    '',
    o.gates.length
      ? `When you are done, run ${o.gates.map((c) => `\`${c}\``).join(' and ')} and make sure ${o.gates.length > 1 ? 'they pass' : 'it passes'}.`
      : 'When you are done, test your work the way the task calls for (build, run, test).',
    'Then reply with: what you changed, the results you saw, and what you could not confirm.',
  ].join('\n');
}
