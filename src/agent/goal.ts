/**
 * A session goal (/goal): a condition the agent keeps working toward, turn after turn, until a check says it
 * holds. After each turn the same model is asked, as an aside that shares the conversation's cached prefix,
 * whether the goal is met; if not, its reason goes back to the agent as the next message. Optional quality
 * gates (shell commands that must exit 0) are run first, so "done" can mean "the tests pass" and not only
 * "the model thinks so".
 */

import type { Baseline } from '../verify/evidence.js';

export type GoalStatus = 'active' | 'paused' | 'met' | 'impossible';

export interface GoalState {
  condition: string;
  status: GoalStatus;
  /** When the goal was set. */
  setAt: number;
  /** When it was met, found impossible or cleared. */
  endedAt?: number;
  /** Turns the goal started on its own since it was set or last resumed (counted against `maxTurns`). */
  turns: number;
  /** All the turns it started, over the life of the goal. */
  totalTurns: number;
  /** Turns the goal may start on its own before it pauses; resuming grants as many again. 0: no limit. */
  maxTurns: number;
  /** Turns in a row that ended without a single tool call. */
  idleTurns: number;
  /** The last check's reason: what shows the goal is met, or what is still missing. */
  lastReason?: string;
  /** Why the goal paused or ended, in words for the user. */
  note?: string;
  /** Shell commands that must exit 0 before the goal can count as met. */
  gates: string[];
  /** The working tree when the goal was set, for the final check's diff (see src/verify/evidence.ts). */
  base?: Baseline;
  /** Fresh sessions the final check started for this goal (since it was set or resumed). */
  handoffs?: number;
  /** The change the final check last found unfinished: the same change again means no progress. */
  checkedHash?: string;
}

export type Verdict = { verdict: 'met' | 'not_met' | 'impossible'; reason: string };

export interface GateResult {
  command: string;
  ok: boolean;
  /** The end of the command's output, for the check and for the next message. */
  output: string;
}

/** How the goal's own messages to the agent start (kickoff, continuation, resume). */
export const GOAL_TAG = '[Goal]';

/**
 * Turns in a row without a tool call before the next message nudges the model to act: talking about the work is
 * not doing it. The goal does not stop for it; the nudge comes with every further idle turn until a tool is used.
 */
export const IDLE_NUDGE_AFTER = 5;

/** Words that clear the goal, as `/goal <word>`. */
export const CLEAR_WORDS = new Set(['clear', 'stop', 'off', 'cancel', 'reset', 'none']);

export function newGoal(
  condition: string,
  maxTurns: number,
  gates: string[] = [],
  base?: Baseline,
): GoalState {
  return {
    ...(base ? { base } : {}),
    condition: condition.trim(),
    status: 'active',
    setAt: Date.now(),
    turns: 0,
    totalTurns: 0,
    maxTurns,
    idleTurns: 0,
    gates,
  };
}

/** How the message that starts work on a goal begins; the goal itself, in the user's words, follows. */
export const kickoffText = '[Goal] Work on this until it is true:';

/** The message that starts work on a goal that was just set. */
export function kickoff(g: GoalState): string {
  return (
    `${kickoffText}\n${g.condition}\n\n` +
    'After each of your turns a check decides whether it is met; if not, you will be told what is missing and ' +
    'asked to carry on. Show the evidence as you go (run the command, read the file), because the check ' +
    'only counts what it can see in the conversation.'
  );
}

/** The message that sends the agent back to work after a check found the goal not met yet. */
export function continuation(g: GoalState, reason: string, gates: GateResult[] = []): string {
  const nudge =
    g.idleTurns >= IDLE_NUDGE_AFTER
      ? `\n\nYou have gone ${g.idleTurns} turns in a row without using a tool, so nothing has changed. Stop ` +
        'describing the work and do it: make the next tool call now (read the file, run the command, make the ' +
        'edit). If something blocks you, name it exactly.'
      : '';
  const failed = gates.filter((r) => !r.ok);
  const gateText = failed.length
    ? '\n\nThese checks failed:\n' +
      failed.map((r) => `$ ${r.command}\n${r.output || '(no output)'}`).join('\n\n')
    : '';
  return (
    `[Goal] Not met yet (turn ${g.totalTurns + 1}): ${reason}${gateText}\n\n` +
    `Keep working toward: ${g.condition}\n` +
    'Take the next concrete step. If it really cannot be done here, say exactly why.' +
    nudge
  );
}

/** The aside that asks the model whether the goal is met. Not saved to the conversation. */
export function judgePrompt(g: GoalState, gates: GateResult[] = []): string {
  const gateText = gates.length
    ? '\n\nQuality gates (shell commands set by the user), all of which passed just now:\n' +
      gates.map((r) => `$ ${r.command}\n${r.output || '(no output)'}`).join('\n\n')
    : '';
  return (
    '[Goal check] Stop working for a moment: this message only asks for a judgement, and no tools may be used.\n\n' +
    `The goal for this session:\n${g.condition}${gateText}\n\n` +
    'Is the goal met right now? Judge strictly, from the conversation above. Count only evidence you can see ' +
    'in it: tool output, file contents, command results. A statement that the work is done, without output ' +
    'that shows it, is not enough. Partly done is not met.\n' +
    'Say "impossible" only when the goal cannot be reached at all in this environment (it needs access, ' +
    'hardware or information that is not available and cannot be got), never because it is hard or slow.\n\n' +
    'Answer with one line of JSON and nothing else:\n' +
    '{"verdict": "met" | "not_met" | "impossible", "reason": "one sentence: what shows it is met, or what is still missing"}'
  );
}

/**
 * Read the check's answer. Anything unclear counts as not met: a goal that stops too early is worse than one
 * that takes another turn, and the turn budget bounds the cost.
 */
export function parseVerdict(text: string): Verdict {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  for (const m of cleaned.matchAll(/\{[^{}]*\}/g)) {
    try {
      const j = JSON.parse(m[0]) as { verdict?: unknown; reason?: unknown };
      const v = typeof j.verdict === 'string' ? j.verdict.toLowerCase().replace(/[\s-]+/g, '_') : '';
      const reason = typeof j.reason === 'string' && j.reason.trim() ? oneLine(j.reason) : '';
      if (v === 'met' || v === 'not_met' || v === 'impossible')
        return {
          verdict: v,
          reason: reason || (v === 'met' ? 'The check found it met.' : 'No reason given.'),
        };
    } catch {
      /* not JSON: try the next brace pair, then the words */
    }
  }
  const word = /\b(not[_ ]met|impossible|met)\b/i.exec(cleaned)?.[1]?.toLowerCase().replace(' ', '_');
  // A bare "met" with no JSON is too weak to stop on.
  if (word === 'impossible' || word === 'not_met')
    return {
      verdict: word,
      reason: oneLine(cleaned.replace(/\{|\}/g, '')).slice(0, 300) || 'No reason given.',
    };
  return { verdict: 'not_met', reason: 'The goal check gave no clear answer, so the work continues.' };
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/** A short status for /goal and the UIs. */
export function describeGoal(g: GoalState, now = Date.now()): string {
  const age = fmtAge((g.endedAt ?? now) - g.setAt);
  const state = {
    active: 'Active',
    paused: 'Paused',
    met: 'Met',
    impossible: 'Stopped (judged impossible)',
  }[g.status];
  const lines = [
    `${state}: ${g.condition}`,
    `Set ${age} ago · ${g.totalTurns} continuation turn${g.totalTurns === 1 ? '' : 's'}` +
      (g.status === 'active' || g.status === 'paused'
        ? g.maxTurns
          ? ` · ${g.turns}/${g.maxTurns} of this budget used`
          : ' · no turn limit'
        : ''),
  ];
  if (g.gates.length) lines.push(`Gates: ${g.gates.map((c) => `\`${c}\``).join(', ')}`);
  if (g.note) lines.push(g.note);
  if (g.lastReason) lines.push(`Last check: ${g.lastReason}`);
  return lines.join('\n');
}

function fmtAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

/** What /goal needs from the agent (an interface, so this module does not import the agent). */
export interface GoalHost {
  readonly goal: GoalState | undefined;
  startGoal(condition: string): GoalState;
  pauseGoal(note?: string): boolean;
  resumeGoal(): boolean;
  clearGoal(): boolean;
  setGoalGates(gates: string[]): boolean;
}

export const GOAL_USAGE =
  'goal [<condition>|status|pause|resume|clear|gate add <command>|gate list|gate clear]';

/**
 * /goal, the same in every front end (terminal, web, Telegram). Returns what to tell the user; changes of state
 * are also reported through the agent's `goal` events, so those need no text here.
 */
export function goalCommand(
  agent: GoalHost,
  args: string,
  swarm = false,
): { text?: string; level: 'info' | 'success' | 'warn' } {
  const text = args.trim();
  const [sub = '', ...rest] = text.split(/\s+/);
  const word = sub.toLowerCase();
  const g = agent.goal;
  const say = (t: string, level: 'info' | 'success' | 'warn' = 'info') => ({ text: t, level });
  if (swarm)
    return say('/goal works with a single agent; it is not available while a swarm is running.', 'warn');
  if (!text || (word === 'status' && !rest.length))
    return g
      ? say(describeGoal(g))
      : say(
          'No goal set. /goal <condition> sets one, for example: /goal every test in test/ passes and npm run build succeeds',
        );
  if (CLEAR_WORDS.has(word) && !rest.length)
    return agent.clearGoal() ? { level: 'info' } : say('No goal to clear.');
  if (word === 'pause' && !rest.length)
    return agent.pauseGoal()
      ? { level: 'info' }
      : say(g ? `The goal is not running (${g.status}).` : 'No goal set.', 'warn');
  if (word === 'resume' && !rest.length) {
    if (agent.resumeGoal()) return { level: 'info' };
    return say(
      !g
        ? 'No goal set.'
        : g.status === 'met'
          ? 'That goal is already met. Set a new one with /goal <condition>.'
          : 'The goal is already running.',
      'warn',
    );
  }
  if (word === 'gate' || word === 'gates') {
    const [op = 'list', ...cmd] = rest;
    const command = cmd.join(' ').trim();
    if (!g) return say('Set a goal first (/goal <condition>), then add the commands that must pass.', 'warn');
    if (op === 'add' && command) {
      agent.setGoalGates([...g.gates.filter((c) => c !== command), command]);
      return say(
        `Gate added: \`${command}\` must exit 0 before the goal can count as met. It runs after each turn, in the sandbox.`,
        'success',
      );
    }
    if (op === 'clear' || op === 'remove') {
      agent.setGoalGates([]);
      return say('Gates removed.');
    }
    if (op === 'list')
      return say(
        g.gates.length
          ? `Gates (run in order after each turn, in the sandbox):\n${g.gates.map((c) => `  $ ${c}`).join('\n')}`
          : 'No gates. /goal gate add <command> adds one, for example: /goal gate add npm test',
      );
    return say('Usage: /goal gate add <command> | /goal gate list | /goal gate clear', 'warn');
  }
  if (text.length < 4)
    return say('Say what should be true when the work is done, e.g. /goal the build passes', 'warn');
  const replaced = g && g.status !== 'met' ? g.condition : undefined;
  agent.startGoal(text);
  return replaced ? say(`Replaced the previous goal: ${replaced}`) : { level: 'info' };
}
