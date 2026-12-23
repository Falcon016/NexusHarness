import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { newId } from '../util/id.js';
import type { ReasoningReplay } from '../llm/wire.js';
import type { Config } from '../config/schema.js';
import { assemble } from '../llm/assemble.js';
import { finalCheck, handoff, workLeft } from '../verify/check.js';
import { changeSince, cut, storable, takeBaselineSync, type Baseline } from '../verify/evidence.js';
import type { ResolvedModel } from '../llm/registry.js';
import {
  REASONING_EFFORTS,
  type ContentBlock,
  type Message,
  type ReasoningEffort,
  type StopReason,
  type StreamEvent,
  type Usage,
} from '../llm/types.js';
import { BUDGET_MESSAGE } from '../llm/thinking.js';
import { isNoVisionError, ProviderError } from '../llm/types.js';
import type { Decision, PolicyEngine } from '../policy/engine.js';
import { describeGrant, grantKey } from '../policy/engine.js';
import { asksForDiskFormat, diskFormatPrompt, parseRequired } from '../policy/disk-format.js';
import type { Sandbox } from '../sandbox/types.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { AnyTool, ToolContext, ToolResult, TodoItem, Question } from '../tools/types.js';
import { Emitter } from '../util/emitter.js';
import { redact } from '../util/redact.js';
import { estimateTokens, truncateMiddle } from '../util/text.js';
import type { BrowserService } from '../browser/service.js';
import type { ComputerService } from '../computer/service.js';
import type { SwarmMember } from '../swarm/types.js';
import { compact, CompactionError, type CompactResult, type SummaryProgress } from './compaction.js';
import {
  COMPACT_THRESHOLD_MAX,
  danglingToolUseIds,
  estimateMessages,
  estimateSpecs,
  reasoningTokens,
  HARD_LIMIT,
  hasImages,
  IMAGE_LEFT_OUT,
  MIN_REPLY_TOKENS,
  sanitizeMessages,
  syntheticResults,
  withoutImages,
  trimOldImages,
} from './context.js';
import type { Session } from './session.js';
import type { HistorySource } from './history.js';
import { draftInfo } from './draft.js';
import { cleanMessage, cleanMessages, isQuoted, leakedReply } from './leaked.js';
import { announcedStep, emptyReplyNote, MAX_EMPTY_NOTES, MAX_STEP_NOTES, stepNote } from './recover.js';
import { MAX_TEXT_CALL_NOTES, textCallNote, textToolCalls } from './textcalls.js';
import { withAttachedImages } from './attachments.js';
import { TODO_CHECK } from './notes.js';
import type { MeshService } from '../mesh/tasks.js';
import {
  emptyStats,
  samplingFor,
  stepBudget,
  ThinkingBudget,
  watchBudget,
  wrapUpNote,
  CHARS_PER_TOKEN,
  type KeyReason,
  type StepBudget,
  type ThinkingStats,
} from './thinking.js';
import type { Learner } from '../learn/learner.js';
import {
  ActionWatch,
  actionLoopNote,
  actionRefusalNote,
  watchRepeats,
  WritingLoop,
  writingLoopNote,
} from './loops.js';
import type { SkillAccess } from '../tools/types.js';
import { bashTool } from '../tools/bash.js';
import {
  continuation,
  GOAL_TAG,
  IDLE_NUDGE_AFTER,
  judgePrompt,
  kickoff,
  newGoal,
  parseVerdict,
  type GateResult,
  type GoalState,
  type Verdict,
} from './goal.js';

export type AgentEvent =
  | { type: 'turn_start' }
  | { type: 'text'; delta: string }
  | { type: 'thinking'; delta: string }
  /** `cut`: the reply was stopped because it started repeating itself; `message` is what was kept of it. */
  | { type: 'assistant'; message: Message; cut?: boolean }
  | { type: 'tool_start'; id: string; name: string; description: string; input: unknown }
  | { type: 'tool_progress'; id: string; text: string }
  | { type: 'tool_end'; id: string; name: string; result: ToolResult }
  | { type: 'tool_denied'; id: string; name: string; reason: string }
  /** `tokensPerSecond`: how fast this reply was generated, from its first token to its last. */
  | { type: 'usage'; usage: Usage; total: Usage; contextTokens: number; tokensPerSecond?: number }
  /** Generation speed while a reply streams (an estimate from the text so far; `usage` has the final figure). */
  | { type: 'speed'; tokensPerSecond: number }
  /** A request was sent; nothing has come back yet (the server is reading the prompt). */
  | { type: 'request' }
  /** A local server's progress through the prompt (see StreamEvent 'prompt_progress'). */
  | { type: 'reading'; total: number; cached: number; processed: number }
  /** A tool call being written: its arguments so far (see draftInfo), reported a few times a second. */
  | { type: 'tool_call'; id: string; name: string; chars: number; target?: string; tail?: string }
  /** The context the next request will use, re-estimated after tool results and compaction. */
  | { type: 'context'; tokens: number }
  | { type: 'compacted'; droppedMessages: number }
  | { type: 'compaction'; phase: 'start'; pct: number; usedTokens: number; windowTokens: number }
  /** The summary being written: its size so far, whether the model is still reasoning, which part of how many. */
  | { type: 'compaction'; phase: 'progress'; chars: number; thinking: boolean; part: number; parts: number }
  | { type: 'compaction'; phase: 'end'; ok: boolean; beforePct: number; afterPct: number; usedTokens: number }
  | { type: 'queued'; count: number }
  | { type: 'paused'; reason: string }
  | { type: 'status'; text: string }
  /** Images the user's message pointed to, attached to it (see attachments.ts). */
  | { type: 'attached'; files: string[] }
  | { type: 'error'; message: string }
  /**
   * The session goal changed or is being checked. `message`: what happened, in words for the transcript.
   * `checking`: the check after a turn is running (the agent is not running a turn meanwhile).
   */
  | {
      type: 'goal';
      goal: GoalState | undefined;
      checking: boolean;
      message?: string;
      level?: 'info' | 'success' | 'warn';
    }
  | { type: 'turn_end'; stopReason: TurnStop };

type TurnStop = StopReason | 'aborted' | 'max_iterations' | 'paused';

export interface ApprovalRequest {
  agentId: string;
  toolName: string;
  /** What the model says the call does. Its own words: show `command` too, which is what will really run. */
  description: string;
  /** The exact command, URL or path the call acts on, when the description is not simply that. */
  command?: string;
  reason: string;
  risk: string;
  preview?: string;
  grantLabel: string;
  /** Offer no "don't ask again": this call asks every time. */
  once?: boolean;
}

export interface ApprovalResponse {
  allow: boolean;
  /** Remember the decision for the rest of the session. */
  always?: boolean;
  /** Message returned to the model when denying. */
  feedback?: string;
}

export type Approver = (req: ApprovalRequest, signal: AbortSignal) => Promise<ApprovalResponse>;

export interface AgentHooks {
  beforeTool?(ev: {
    agentId: string;
    name: string;
    input: Record<string, unknown>;
  }): Promise<{ block?: string; input?: Record<string, unknown> } | void>;
  afterTool?(ev: {
    agentId: string;
    name: string;
    input: Record<string, unknown>;
    result: ToolResult;
  }): Promise<ToolResult | void>;
}

export interface AgentServices {
  ask?: (q: Question) => Promise<string>;
  setTodos?: (todos: TodoItem[]) => void;
  browser?: BrowserService;
  computer?: ComputerService;
  swarm?: SwarmMember;
  skills?: SkillAccess;
  history?: HistorySource;
  mesh?: MeshService;
}

export interface AgentOptions {
  id: string;
  cwd: string;
  config: Config;
  model: ResolvedModel;
  smallModel?: ResolvedModel;
  tools: ToolRegistry;
  policy: PolicyEngine;
  sandbox: Sandbox;
  session: Session;
  approver: Approver;
  system: () => string;
  /**
   * Before each request: a note to add to the conversation when a setting the system prompt describes (approval
   * mode, sandbox) changed. The prompt itself stays as it was, so a local server keeps its cache.
   */
  settingsNote?: () => string | undefined;
  services?: AgentServices;
  hooks?: AgentHooks;
  /** Learning from tool calls (main agent only; docs/learning.md). */
  learner?: Learner;
  /** Delays between compaction retries (tests shorten these). */
  retryDelaysMs?: number[];
  /** Start a fresh session (the main agent's: the runtime's /new). A goal's final check hands unfinished work to one. */
  freshSession?: () => void;
}

const OVERFLOW =
  /prompt is too long|context (length|window|size)|maximum context|too many tokens|exceeds the (model|context|available)|input is too long|n_ctx/i;

/**
 * What a provider's rejection of the requested output size tells us, if it was one:
 * - `maxOutput`: the model's own ceiling for one reply (hosted APIs cap it well below the context window);
 * - `room`: how much the server says is really left in the window after the prompt (our estimate was low).
 * Undefined when the error is about something else, or the prompt alone is too long (that is compaction's job).
 */
export function outputLimitFix(message: string): { maxOutput: number } | { room: number } | undefined {
  const n = (s: string | undefined) => Number(s);
  let m = /supports at most (\d+) completion tokens/i.exec(message); // OpenAI
  if (m) return { maxOutput: n(m[1]) };
  m = /max_tokens:\s*\d+\s*>\s*(\d+)/i.exec(message); // Anthropic
  if (m) return { maxOutput: n(m[1]) };
  let room: number | undefined;
  if ((m = /(\d+)\s*\+\s*\d+\s*>\s*(\d+)/.exec(message)) && /max_tokens/i.test(message))
    room = n(m[2]) - n(m[1]); // Anthropic: "input + max_tokens > limit"
  else if ((m = /maximum context length is (\d+)[^]*?(\d+) in the messages/i.exec(message)))
    room = n(m[1]) - n(m[2]); // vLLM and others: "(P in the messages, C in the completion)"
  else if (
    (m = /maximum context length is (\d+) tokens and your request has (\d+) input tokens/i.exec(message))
  )
    room = n(m[1]) - n(m[2]); // newer vLLM
  if (room !== undefined) return room >= MIN_REPLY_TOKENS ? { room } : undefined;
  // Some other complaint about the output size without numbers: fall back to a size every provider accepts.
  if (
    /\b(max_tokens|max_completion_tokens|max_output_tokens|n_predict|num_predict)\b/i.test(message) &&
    !OVERFLOW.test(message)
  )
    return { maxOutput: 8192 };
  return undefined;
}

/** Marks the harness's reminder to update the task list (a user message the user did not type). */
/** Starts the note of the progress check (see Agent.checkProgress). */
export const PROGRESS_NOTE = '[Progress check]';
/** Rounds of tool calls between progress checks. */
const PROGRESS_EVERY = 20;

/** Tool calls the model itself got wrong (as opposed to ones that were denied or interrupted). */
const MALFORMED = /^(Invalid input for |Tool call arguments were not valid JSON|Unknown tool )/;

export { TODO_CHECK } from './notes.js';

const formatTodos = (todos: TodoItem[]) =>
  todos
    .map(
      (t) => `${t.status === 'completed' ? '[x]' : t.status === 'in_progress' ? '[~]' : '[ ]'} ${t.content}`,
    )
    .join('\n');

/**
 * What a refusal of the reasoning effort says to do: try a lower level (`xhigh` is newer than the rest and not
 * every server or model knows it), or stop sending one to this model. Undefined when the error is about something
 * else.
 */
export function effortFix(message: string, sent: ReasoningEffort): ReasoningEffort | 'none' | undefined {
  if (!/reasoning[_ ]?effort|output_config|\beffort\b|chat_template_kwargs/i.test(message)) return undefined;
  if (
    sent === 'xhigh' &&
    /xhigh|invalid|unsupported value|must be one of|not one of|allowed values/i.test(message)
  )
    return 'high';
  return 'none';
}

/** A model server that went away (stopped, crashed, unplugged), as opposed to one that refused the request. */
export function unreachable(e: unknown): boolean {
  if (e instanceof ProviderError)
    return (
      (e.status === undefined && /^Network error|terminated|ECONNRESET|socket|closed/i.test(e.message)) ||
      e.status === 502 ||
      e.status === 503 ||
      e.status === 504
    );
  return (
    e instanceof Error &&
    /fetch failed|terminated|ECONNRESET|ECONNREFUSED|socket hang up|other side closed/i.test(e.message)
  );
}

/** llama.cpp answers 503 "Loading model" until its model is in memory. */
const isLoading = (e: unknown): boolean =>
  e instanceof ProviderError && e.status === 503 && /loading/i.test(e.message);
const LOADING_WAIT_MS = 15 * 60_000;

/** Wait, or stop waiting when the user interrupts (the caller then finds the signal aborted). */
const pause = (ms: number, signal: AbortSignal): Promise<void> =>
  delay(ms, undefined, { signal }).catch(() => undefined);

/** Said once when a model turns out to take no images. */
export function noVisionNotice(model: string, serverMessage: string): string {
  return (
    `${model} can't see images, so they are left out of the conversation from now on and the model is told ` +
    `where one was.` +
    (/mmproj/i.test(serverMessage)
      ? ' To give a llama.cpp model vision, start the server with its --mmproj projector file.'
      : '')
  );
}

/** Thrown to end a turn without sending anything further, leaving the conversation intact. */
export class PauseTurn extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PauseTurn';
  }
}

export interface EnsureOptions {
  /** Compact even if below the threshold (manual /compact, overflow recovery). */
  force?: boolean;
  /** Report problems as a return value instead of pausing the turn (manual /compact). */
  manual?: boolean;
  /** Called after a finished answer: failures are reported but do not end the turn as an error. */
  quiet?: boolean;
  instructions?: string | undefined;
}

export class Agent {
  readonly id: string;
  readonly events = new Emitter<{ event: AgentEvent }>();
  readonly readState = new Map<string, number>();
  readonly totalUsage: Usage = { inputTokens: 0, outputTokens: 0 };
  contextTokens = 0;

  private steering: string[] = [];
  private followUps: string[] = [];
  private controller: AbortController | undefined;
  private running = false;
  /** Output size of the last request, and the room a provider said is really left (used once, for the retry). */
  private lastMaxTokens: number | undefined;
  /** The effort level sent with the last request (to read a refusal against). */
  private lastEffort: ReasoningEffort | undefined;
  private roomOverride: number | undefined;
  private compacting = false;
  private idleWaiters: (() => void)[] = [];
  /**
   * The prompt size the server reported for the last request, which covered the first `messages` messages, and
   * how much of it was reasoning sent back (estimated).
   */
  private reported: { tokens: number; messages: number; reasoning: number } | undefined;
  /** The task list this agent keeps with todo_write, and whether this run did any work / was reminded of it. */
  private todos: TodoItem[] = [];
  private workedThisRun = false;
  /** This run wrote, edited or ran something (not just read): it is in the middle of the work. */
  private changedThisRun = false;
  private todoReminded = false;
  /** Replies this run that wrote a tool call as text and were told so (see textcalls.ts). */
  private textCallNotes = 0;
  /** Times this run that an empty reply, or one that only announced a step, was sent back (recover.ts). */
  private emptyNotes = 0;
  /** The user has been told that this model's calls arrive as text (leaked.ts): said once. */
  private leakTold = false;
  private stepNotes = 0;
  /** Tool calls seen lately, to notice the model going round in a loop. */
  private actions = new ActionWatch();
  /** Replies in a row stopped for repeating themselves: how firmly the next request discourages it. */
  private writingLoops = 0;
  /** What the request after a stopped reply changes: less repetition, and no reasoning after it looped. */
  private nextRequest: { antiRepeat?: number; thinking?: false } = {};
  /** Set when the latest tool results told the model it is looping (those rounds do not use up the limit). */
  private loopedThisRound = false;
  /** Rounds of tool calls in this run, and what the user asked for, for the progress check. */
  private roundsThisRun = 0;
  private request = '';
  /** Some round of this run went round a loop: not a run to offer as a skill. */
  private loopedThisRun = false;
  /** Why the next step needs real thought (undefined: a routine step). Starts set: a new message is a key step. */
  private keyStep: KeyReason | undefined = 'new message';
  /** The step just wrapped up at its budget: the next request acts on it, with no budget of its own. */
  private wrapping = false;
  /** The latest request asked the server to keep its reasoning budget (StreamRequest.reasoningBudget). */
  private serverBudget = false;
  /**
   * Models ("provider/model") whose server let reasoning run well past a budget it was asked to keep: for those
   * the harness keeps budgets itself. Per model, so a switch to another server asks again.
   */
  private budgetIgnored = new Set<string>();
  /** Reasoning on this session's requests, for /thinking. */
  readonly thinkingStats: ThinkingStats = emptyStats();
  /** The budget the latest request had, for the UI. */
  lastBudget: StepBudget | undefined;
  private warnedGreedy = false;
  private toldWrapUp = false;
  /** Stuck badly enough that a stronger model on the mesh should take over, if there is one. */
  private wantStronger = false;
  /** The model in use before a stronger one took over, to go back to once the work is moving again. */
  private escalatedFrom: ResolvedModel | undefined;
  /** Rounds without a loop since a stronger model took over. */
  private calmRounds = 0;
  /** Counts turns, so a goal check can tell that a newer turn started while it ran. */
  private turnSeq = 0;
  /** The goal check in flight, if any (aborted by Esc or by a new turn). */
  private judging: AbortController | undefined;
  /** Files the tools wrote since the goal was set: outside git, what the goal's final check reads. */
  private goalWritten = new Set<string>();
  /** The full baseline of the goal set in this process (the goal record keeps a short form). */
  private goalBase: { setAt: number; base: Baseline } | undefined;
  /** The latest run(), with the goal turns that followed it, for settled(). */
  private lastRun: Promise<void> | undefined;

  constructor(private o: AgentOptions) {
    this.id = o.id;
    this.holdReopenedGoal();
  }

  get isRunning(): boolean {
    return this.running;
  }
  get isCompacting(): boolean {
    return this.compacting;
  }
  /** Messages typed while the agent was busy or compacting, waiting to be delivered in order. */
  get queued(): number {
    return this.steering.length + this.followUps.length;
  }
  get model(): ResolvedModel {
    return this.o.model;
  }
  get smallModelResolved(): ResolvedModel | undefined {
    return this.o.smallModel;
  }
  get session(): Session {
    return this.o.session;
  }
  /** Working on a turn right now. */
  get busy(): boolean {
    return this.running;
  }

  setModel(m: ResolvedModel): void {
    // A small model that was the same as the old model meant "the same model": it follows the switch, so a
    // compaction does not make a one-model server load the old model again.
    const s = this.o.smallModel;
    if (s && s.providerId === this.o.model.providerId && s.model === this.o.model.model)
      delete this.o.smallModel;
    this.o.model = m;
    this.reported = undefined;
    // Chosen by the user: no automatic switch back.
    this.escalatedFrom = undefined;
  }

  /** A model change the harness made (failover, escalation): the UI is told, the user's choice is not reset. */
  private switchModel(m: ResolvedModel): void {
    this.o.model = m;
    this.reported = undefined;
    this.o.services?.mesh?.switched?.(this.id, m);
  }

  /** Move to a stronger model on the mesh after getting stuck, when there is one. */
  private async escalate(): Promise<void> {
    this.wantStronger = false;
    const mesh = this.o.services?.mesh;
    if (!mesh || this.escalatedFrom) return;
    const up = await mesh
      .stronger(this.o.model, this.promptTokens() + MIN_REPLY_TOKENS)
      .catch(() => undefined);
    if (!up) return;
    const from = this.o.model;
    this.escalatedFrom = from;
    this.calmRounds = 0;
    this.switchModel(up.model);
    this.emit({
      type: 'status',
      text:
        `Stuck on ${from.model}, so ${up.model.model} (${up.why}) is taking over. It reads the conversation once ` +
        `first; once the work is moving again it goes back to ${from.model}.`,
    });
  }

  /** After a stronger model took over: go back once several rounds have passed without a loop. */
  private settleAfterEscalation(): void {
    const back = this.escalatedFrom;
    if (!back) return;
    if (this.loopedThisRound) {
      this.calmRounds = 0;
      return;
    }
    if (++this.calmRounds < 6 || !this.o.services?.mesh?.isUp(back)) return;
    this.escalatedFrom = undefined;
    this.switchModel(back);
    this.emit({ type: 'status', text: `The work is moving again; back to ${back.model}.` });
  }
  setSession(s: Session): void {
    this.judging?.abort();
    this.o.session = s;
    this.holdReopenedGoal();
    // The UIs show the goal of the session they are on: the new one's, or none.
    this.emit({ type: 'goal', goal: this.goal, checking: false });
    this.readState.clear();
    this.reported = undefined;
    this.todos = [];
    // A loop in another conversation says nothing about this one.
    this.actions = new ActionWatch();
    this.nextRequest = {};
  }
  setSandbox(sb: Sandbox): void {
    this.o.sandbox = sb;
  }
  setServices(s: AgentServices): void {
    this.o.services = { ...this.o.services, ...s };
  }

  private emit(event: AgentEvent): void {
    this.events.emit('event', event);
  }
  private emitQueue(): void {
    this.emit({ type: 'queued', count: this.queued });
  }

  /** Inject a message into the running turn (delivered before the next model call, never during compaction). */
  steer(text: string): void {
    this.steering.push(text);
    this.emitQueue();
  }

  /** Queue a message to run after the current turn completes. */
  followUp(text: string): void {
    this.followUps.push(text);
    this.emitQueue();
  }

  abort(): void {
    this.controller?.abort();
    this.judging?.abort();
  }

  // ---- goal (/goal) -------------------------------------------------------------------------------

  /** The session's goal, if one was set (met and stopped goals stay until cleared or replaced). */
  get goal(): GoalState | undefined {
    return this.o.session.goal;
  }
  /** The check after a turn is running. */
  get checkingGoal(): boolean {
    return !!this.judging;
  }

  private saveGoal(g: GoalState | undefined, message?: string, level?: 'info' | 'success' | 'warn'): void {
    this.o.session.setGoal(g);
    this.emit({
      type: 'goal',
      goal: this.o.session.goal,
      checking: false,
      ...(message ? { message } : {}),
      ...(level ? { level } : {}),
    });
  }

  /** A goal left running in a session that is opened again waits for the user instead of starting on its own. */
  private holdReopenedGoal(): void {
    const g = this.o.session.goal;
    if (g?.status !== 'active') return;
    this.o.session.setGoal({
      ...g,
      status: 'paused',
      note: 'Paused when the session was reopened. /goal resume to carry on.',
    });
  }

  /**
   * Set the session goal (replacing any other) and start working on it: a turn starts now, or, if one is
   * running, the goal is steered into it. Quality gates of the goal it replaces are kept.
   */
  startGoal(condition: string): GoalState {
    this.judging?.abort();
    // The working tree as it is now: the final check reads what changed from here.
    const base = this.o.config.goal.finalCheck ? takeBaselineSync(this.o.cwd) : undefined;
    const g = newGoal(condition, this.o.config.goal.maxTurns, this.goal?.gates ?? [], base && storable(base));
    this.goalWritten = new Set();
    this.goalBase = base && { setAt: g.setAt, base };
    this.saveGoal(g, `Goal set: ${g.condition}`, 'info');
    if (this.running) this.steer(kickoff(g));
    else void this.run(kickoff(g));
    return g;
  }

  /** Stop pursuing the goal for now; it stays set. */
  pauseGoal(note = 'Paused by you. /goal resume to carry on.'): boolean {
    const g = this.goal;
    if (!g || g.status !== 'active') return false;
    this.judging?.abort();
    this.saveGoal({ ...g, status: 'paused', note }, `Goal paused. ${note}`, 'warn');
    return true;
  }

  /** Pick a paused (or judged impossible) goal up again, with a fresh turn budget, and start a turn on it. */
  resumeGoal(): boolean {
    const g = this.goal;
    if (!g || g.status === 'active' || g.status === 'met') return false;
    const next: GoalState = {
      ...g,
      status: 'active',
      turns: 0,
      idleTurns: 0,
      maxTurns: this.o.config.goal.maxTurns,
      handoffs: 0,
    };
    delete next.note;
    delete next.endedAt;
    delete next.checkedHash;
    this.saveGoal(next, `Goal resumed: ${g.condition}`, 'info');
    const text =
      `[Goal] Resumed by the user. Keep working toward: ${g.condition}` +
      (g.lastReason ? `\nThe last check said: ${g.lastReason}` : '');
    if (this.running) this.steer(text);
    else void this.run(text);
    return true;
  }

  clearGoal(): boolean {
    if (!this.goal) return false;
    this.judging?.abort();
    this.saveGoal(undefined, 'Goal cleared.', 'info');
    return true;
  }

  /** Add (or, with no command, remove all) quality gates on the current goal. */
  setGoalGates(gates: string[]): boolean {
    const g = this.goal;
    if (!g) return false;
    this.saveGoal({ ...g, gates });
    return true;
  }

  /**
   * After a turn: while the goal is active, check it and, if it is not met, run another turn with the reason.
   * A turn the user starts meanwhile takes over (its own end checks again); Esc or an error pauses the goal.
   */
  private async pursueGoal(stop: TurnStop): Promise<void> {
    for (;;) {
      const g = this.goal;
      if (!g || g.status !== 'active' || this.running) return;
      if (stop === 'aborted') {
        this.pauseGoal('Paused because you interrupted the turn. /goal resume to carry on.');
        return;
      }
      if (stop === 'paused' || stop === 'other') {
        this.pauseGoal('Paused because the turn stopped on an error. /goal resume to try again.');
        return;
      }
      const seq = this.turnSeq;
      const idle = this.workedThisRun ? 0 : g.idleTurns + 1;
      const ctl = new AbortController();
      this.judging = ctl;
      this.emit({ type: 'goal', goal: g, checking: true });
      let verdict: Verdict;
      let gates: GateResult[] = [];
      try {
        gates = await this.runGates(g.gates, ctl.signal);
        const failed = gates.find((r) => !r.ok);
        verdict = failed
          ? { verdict: 'not_met', reason: `The quality gate \`${failed.command}\` failed.` }
          : parseVerdict(await this.aside(judgePrompt(g, gates), 400, ctl.signal));
      } catch (e) {
        if (this.judging === ctl) this.judging = undefined;
        // A newer turn, a cleared or replaced goal: nothing to report, the newer state is in charge.
        if (seq !== this.turnSeq || this.goal?.setAt !== g.setAt || this.goal.status !== 'active') {
          this.emit({ type: 'goal', goal: this.goal, checking: false });
          return;
        }
        this.pauseGoal(
          ctl.signal.aborted
            ? 'Paused because you interrupted the goal check. /goal resume to carry on.'
            : `Paused because the goal check failed: ${friendly(e)} /goal resume to try again.`,
        );
        return;
      }
      if (this.judging === ctl) this.judging = undefined;
      const cur = this.goal;
      if (seq !== this.turnSeq || this.running || cur?.setAt !== g.setAt || cur.status !== 'active') {
        this.emit({ type: 'goal', goal: cur, checking: false });
        return;
      }
      // Gates added or removed while the check ran: its verdict was reached without them. Check again.
      if (cur.gates.join('\0') !== g.gates.join('\0')) continue;
      const next: GoalState = { ...cur, idleTurns: idle, lastReason: verdict.reason };
      if (verdict.verdict === 'met') {
        const after = this.o.config.goal.finalCheck
          ? await this.finalGoalCheck(next, gates, verdict.reason, seq)
          : undefined;
        if (after === undefined) {
          if (!this.o.config.goal.finalCheck)
            this.saveGoal(
              { ...next, status: 'met', endedAt: Date.now() },
              `Goal met: ${verdict.reason}`,
              'success',
            );
          return;
        }
        stop = after;
        continue;
      }
      if (verdict.verdict === 'impossible') {
        this.saveGoal(
          {
            ...next,
            status: 'impossible',
            note: 'Stopped: the check judged it impossible here. /goal resume to try anyway, or /goal clear.',
          },
          `Goal stopped as impossible: ${verdict.reason}`,
          'warn',
        );
        return;
      }
      if (next.maxTurns && next.turns >= next.maxTurns) {
        this.saveGoal(
          {
            ...next,
            status: 'paused',
            note: `Paused after ${next.maxTurns} turns without meeting it. /goal resume allows ${next.maxTurns} more.`,
          },
          `Goal not met after ${next.maxTurns} turns, so it is paused: ${verdict.reason}`,
          'warn',
        );
        return;
      }
      const text = continuation(next, verdict.reason, gates);
      const after: GoalState = { ...next, turns: next.turns + 1, totalTurns: next.totalTurns + 1 };
      this.saveGoal(
        after,
        `Goal not met yet: ${verdict.reason} Continuing (turn ${after.turns}${after.maxTurns ? `/${after.maxTurns}` : ''}).` +
          (idle >= IDLE_NUDGE_AFTER ? ` Nudged to act: ${idle} turns in a row without a tool call.` : ''),
        idle >= IDLE_NUDGE_AFTER ? 'warn' : 'info',
      );
      stop = await this.turn(text);
    }
  }

  /**
   * The goal looks met: check the work once more in a separate session (src/verify/check.ts). Met: the goal is
   * met. Unfinished: a fresh session gets the goal, what was done and what is left, and its turn's stop is
   * returned for the goal loop to carry on. Undefined: nothing more to do here (met, paused, or superseded).
   */
  private async finalGoalCheck(
    g: GoalState,
    gates: GateResult[],
    reason: string,
    seq: number,
  ): Promise<TurnStop | undefined> {
    const cfg = this.o.config.goal;
    const met = (how: string) =>
      this.saveGoal({ ...g, status: 'met', endedAt: Date.now() }, `Goal met: ${reason}${how}`, 'success');
    const ctl = new AbortController();
    this.judging = ctl;
    this.emit({ type: 'goal', goal: g, checking: true });
    this.emit({ type: 'status', text: 'Checking the work in a separate session…' });
    let verdict: Awaited<ReturnType<typeof finalCheck>>;
    let change: Awaited<ReturnType<typeof changeSince>>;
    const summary = this.lastReply();
    try {
      const base = this.goalBase?.setAt === g.setAt ? this.goalBase.base : (g.base ?? { untracked: [] });
      change = await changeSince(this.o.cwd, base, [...this.goalWritten], cfg.diffChars);
      if (change.empty && !gates.length) {
        // Nothing changed and nothing ran: no evidence to judge, so the goal's own check stands.
        if (this.judging === ctl) this.judging = undefined;
        met('');
        return undefined;
      }
      verdict = await finalCheck(
        this.o.model,
        {
          task: g.condition,
          summary: cut(summary, 4000),
          changes: change.empty ? '(no changes)' : `${change.stat}\n\n${change.diff}`,
          ...(gates.length
            ? {
                commands: gates
                  .map((r) => `$ ${r.command} (${r.ok ? 'passed' : 'FAILED'})\n${r.output}`)
                  .join('\n\n'),
              }
            : {}),
        },
        ctl.signal,
      );
    } catch (e) {
      if (this.judging === ctl) this.judging = undefined;
      if (seq !== this.turnSeq || this.goal?.setAt !== g.setAt || this.goal.status !== 'active') {
        this.emit({ type: 'goal', goal: this.goal, checking: false });
        return undefined;
      }
      this.pauseGoal(
        ctl.signal.aborted
          ? 'Paused because you interrupted the final check. /goal resume to carry on.'
          : `Paused because the final check failed: ${friendly(e)} /goal resume to try again.`,
      );
      return undefined;
    }
    if (this.judging === ctl) this.judging = undefined;
    const cur = this.goal;
    if (seq !== this.turnSeq || this.running || cur?.setAt !== g.setAt || cur.status !== 'active') {
      this.emit({ type: 'goal', goal: cur, checking: false });
      return undefined;
    }
    if (ctl.signal.aborted) {
      // Esc landed as the answer came in: the user wants to stop, so no fresh session starts.
      this.pauseGoal('Paused because you interrupted the final check. /goal resume to carry on.');
      return undefined;
    }
    if (verdict.done) {
      met(' Checked in a separate session against the changes.');
      return undefined;
    }
    const left = workLeft(verdict);
    const list = left.map((w) => `- ${w}`).join('\n');
    const used = g.handoffs ?? 0;
    const stopWith = (note: string, message: string) => {
      this.saveGoal({ ...g, status: 'paused', lastReason: left.join(' '), note }, message, 'warn');
      return undefined;
    };
    if (g.checkedHash === change.hash)
      return stopWith(
        'Paused: the last fresh session changed nothing. /goal resume to carry on.',
        `The goal looked met, but a separate check found work missing, and the last fresh session changed nothing, so the goal is paused:\n${list}`,
      );
    if (used >= cfg.handoffs)
      return stopWith(
        `Paused: still unfinished after ${used} fresh session${used === 1 ? '' : 's'}. /goal resume to carry on.`,
        `The goal looked met, but a separate check found work missing` +
          (used ? ` after ${used} fresh session${used === 1 ? '' : 's'}` : '') +
          `, so the goal is paused:\n${list}`,
      );
    const next: GoalState = {
      ...g,
      handoffs: used + 1,
      checkedHash: change.hash,
      lastReason: left.join(' '),
      turns: g.turns + 1,
      totalTurns: g.totalTurns + 1,
    };
    const text = handoff({ task: g.condition, summary, stat: change.stat, work: left, gates: g.gates });
    if (this.o.freshSession) {
      const written = this.goalWritten;
      this.o.freshSession(); // setSession: the new session has no goal until it is saved there below
      this.goalWritten = written;
    }
    this.saveGoal(
      next,
      `The goal looked met, but a separate check found work missing:\n${list}\n` +
        `Continuing in a fresh session (${next.handoffs} of ${cfg.handoffs}).`,
      'info',
    );
    return this.turn(text);
  }

  /** The text of the agent's last reply (its reasoning left out): what it says it did. */
  private lastReply(): string {
    const msgs = this.o.session.messages();
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]!;
      if (m.role !== 'assistant') continue;
      const t = m.content
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join('')
        .trim();
      if (t) return t;
    }
    return '';
  }

  /** Run the goal's quality gates in the sandbox, one after another, stopping at the first that fails. */
  private async runGates(commands: string[], signal: AbortSignal): Promise<GateResult[]> {
    const out: GateResult[] = [];
    for (const command of commands) {
      if (signal.aborted) throw new Error('aborted');
      const r = await bashTool.execute(
        { command, timeout_ms: this.o.config.goal.gateTimeoutSec * 1000 },
        {
          cwd: this.o.cwd,
          signal,
          sandbox: this.o.sandbox,
          config: this.o.config,
          agentId: this.id,
          readState: new Map(),
          progress: () => undefined,
        },
      );
      if (signal.aborted) throw new Error('aborted');
      const output = r.content.length > 1500 ? `…${r.content.slice(-1500)}` : r.content;
      out.push({ command, ok: !r.isError, output });
      if (r.isError) break;
    }
    return out;
  }

  idle(): Promise<void> {
    return this.running ? new Promise((r) => this.idleWaiters.push(r)) : Promise.resolve();
  }

  /**
   * A message from the user as content: the text, and the images it points to (a path to a screenshot), so the
   * model sees the picture the user means. Not for the harness's own messages, and not when the model can't see.
   */
  private userContent(text: string): ContentBlock[] {
    if (this.o.model.vision === false || text.startsWith(GOAL_TAG)) return [{ type: 'text', text }];
    const { blocks, attached } = withAttachedImages(text, {
      cwd: this.o.cwd,
      check: (p) => this.o.sandbox.checkPath(p, 'read'),
      home: homedir(),
    });
    if (attached.length) this.emit({ type: 'attached', files: attached });
    return blocks;
  }

  private drainSteering(): void {
    let any = false;
    while (this.steering.length) {
      this.o.session.append({ role: 'user', content: this.userContent(this.steering.shift()!) }, this.id);
      any = true;
    }
    if (any) {
      this.keyStep ??= 'steered';
      this.emitQueue();
    }
  }

  /**
   * The turn is over: if it fixed failed tool calls, ask the model for a one-line lesson about each (reasoning
   * off, not saved to the conversation), and note whether the turn is worth offering to save as a skill.
   */
  private async learnFromTurn(
    input: string | ContentBlock[],
    stop: string,
    signal: AbortSignal,
  ): Promise<void> {
    const learner = this.o.learner!;
    const prompt = learner.reflection();
    if (prompt) {
      this.emit({ type: 'status', text: 'Noting what fixed the failed tool calls…' });
      try {
        const lessons = learner.learn(await this.aside(prompt, 400, signal));
        if (lessons.length)
          this.emit({
            type: 'status',
            text: `Learned ${lessons.length === 1 ? 'a lesson' : `${lessons.length} lessons`} (see /lessons): ${lessons.join(' · ')}`,
          });
      } catch {
        /* learning is best effort: a failed or cancelled request just learns nothing */
      }
    }
    const task =
      typeof input === 'string' ? input : input.map((b) => (b.type === 'text' ? b.text : '')).join(' ');
    learner.endTurn(task.trim(), stop === 'end_turn' && !this.loopedThisRun);
    if (learner.offer)
      this.emit({
        type: 'status',
        text: learner.offer.update
          ? `The skill "${learner.offer.update}" needed fixing along the way. Run /lessons save to update it with what worked.`
          : `That took ${learner.offer.calls} tool calls. Run /lessons save to keep how it was done as a skill for next time.`,
      });
  }

  /**
   * A one-off request about the conversation, answered without reasoning and not saved to it. It sends the same
   * system prompt, tools and messages as the conversation with one more message at the end, so a llama.cpp
   * server reuses its cache of the conversation instead of processing it again, and keeps that cache afterwards.
   */
  /**
   * Bypass mode, a command that formats or wipes a disk: it runs, without asking the user, if the user asked for
   * disk formatting (in any message of theirs, or the goal) or a separate check finds the task cannot be done
   * without it. Anything unclear refuses.
   */
  private async verifyDiskFormat(command: string, what: string, signal: AbortSignal): Promise<Decision> {
    const asked = [
      ...this.o.session
        .path()
        .flatMap((e) => (e.type === 'message' && e.message.role === 'user' ? [e.message] : []))
        .map((m) =>
          m.content
            .map((b) => (b.type === 'text' ? b.text : ''))
            .join('\n')
            .trim(),
        )
        // The harness's own notes ([Goal], [Loop check], a summary...) are not the user's words.
        .filter((t) => t && !t.startsWith('[')),
      ...(this.goal ? [this.goal.condition] : []),
    ];
    if (asked.some(asksForDiskFormat)) {
      this.emit({ type: 'status', text: `Disk formatting (${what}) runs: you asked for it.` });
      return { action: 'allow', reason: 'Bypass mode: the user asked for disk formatting' };
    }
    this.emit({ type: 'status', text: `Checking that the task needs disk formatting (${what})…` });
    let verdict: { required: boolean; reason: string };
    try {
      verdict = parseRequired(await this.aside(diskFormatPrompt(command), 300, signal, true));
    } catch (e) {
      if (signal.aborted) throw e;
      verdict = { required: false, reason: `the check failed (${friendly(e)})` };
    }
    if (verdict.required) {
      this.emit({ type: 'status', text: `Disk formatting runs: the task needs it (${verdict.reason})` });
      return { action: 'allow', reason: `Bypass mode: the task needs disk formatting (${verdict.reason})` };
    }
    return {
      action: 'deny',
      reason:
        `${what} only runs when the user asked for it or the task cannot be done without it, and a check found ` +
        `it is not needed here: ${verdict.reason.replace(/[.!]?$/, '.')} Do the task another way, or explain why it needs this.`,
    };
  }

  async aside(
    prompt: string,
    maxTokens: number,
    signal?: AbortSignal,
    /** Asked while the last reply's tool calls are pending: leave that reply out, so the request is valid. */
    withoutPendingCalls = false,
  ): Promise<string> {
    const m = this.o.model;
    let messages = this.view();
    if (withoutPendingCalls) {
      // The view closes unanswered calls with stand-in results; drop those and the reply that made the calls.
      const at = messages.findLastIndex((m) => m.role === 'assistant');
      const pending =
        at >= 0 &&
        messages[at]!.content.some((b) => b.type === 'tool_use') &&
        messages.slice(at + 1).every((m) => m.content.every((b) => b.type === 'tool_result'));
      if (pending) messages = messages.slice(0, at);
    }
    const sig = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(120_000)]);
    await m.provider.thinkingInfo?.(m.model, sig, this.o.tools.size > 0).catch(() => undefined);
    const r = await assemble(
      m.provider.stream({
        model: m.model,
        system: this.o.system(),
        messages: [...messages, { role: 'user', content: [{ type: 'text', text: prompt }] }],
        tools: this.o.tools.specs(),
        maxTokens,
        thinking: false,
        signal: sig,
      }),
      {},
    );
    return r.message.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
  }

  /** Close any tool call left unanswered by a crash or abort so the next request is valid. */
  private repairSession(): void {
    const ids = danglingToolUseIds(this.o.session.messages());
    if (ids.length) this.o.session.append(syntheticResults(ids), this.id);
  }

  /**
   * Run one user prompt to completion (model calls + tool loop), then, while a goal is active, keep going
   * until it is met, paused or stopped.
   */
  async run(input: string | ContentBlock[]): Promise<void> {
    if (this.running) {
      if (typeof input === 'string') this.steer(input);
      return;
    }
    const run = (async () => this.pursueGoal(await this.turn(input)))();
    this.lastRun = run;
    await run;
  }

  /** Resolves once the agent is done: no turn running and no goal still being pursued. */
  async settled(): Promise<void> {
    let seen: Promise<void> | undefined;
    while (this.lastRun && seen !== this.lastRun) {
      seen = this.lastRun;
      await seen;
    }
  }

  private async turn(input: string | ContentBlock[]): Promise<TurnStop> {
    this.turnSeq++;
    this.judging?.abort();
    this.running = true;
    this.workedThisRun = false;
    this.changedThisRun = false;
    this.todoReminded = false;
    this.textCallNotes = 0;
    this.emptyNotes = 0;
    this.stepNotes = 0;
    this.loopedThisRun = false;
    this.roundsThisRun = 0;
    this.request = (
      typeof input === 'string' ? input : input.map((b) => (b.type === 'text' ? b.text : '')).join(' ')
    )
      .replace(/\s+/g, ' ')
      .trim();
    // A new message from the user is a fresh start: a loop from before it is not held against the next call
    // (a screenshot the user asks for is never refused because the model had been looping on screenshots),
    // and no sampling penalty from it carries over.
    this.actions = new ActionWatch();
    this.nextRequest = {};
    this.controller = new AbortController();
    const signal = this.controller.signal;
    let stop: TurnStop = 'end_turn';
    try {
      this.emit({ type: 'turn_start' });
      this.repairSession();
      // Anything typed while a previous turn was paused goes first, in the order it was typed.
      this.drainSteering();
      this.o.session.append(
        { role: 'user', content: typeof input === 'string' ? this.userContent(input) : input },
        this.id,
      );
      this.keyStep = 'new message';
      for (;;) {
        stop = await this.loop(signal);
        if (signal.aborted) break;
        // A message steered in after the final model reply must not be lost: run another pass for it.
        if (this.steering.length) continue;
        const next = this.followUps.shift();
        if (!next) break;
        this.emitQueue();
        this.o.session.append({ role: 'user', content: this.userContent(next) }, this.id);
        this.keyStep = 'new message';
      }
      if (!signal.aborted && this.o.learner) await this.learnFromTurn(input, stop, signal);
      // Interrupted: nothing to learn from half a turn, and none of it may leak into the next one.
      else this.o.learner?.endTurn('', false);
    } catch (e) {
      this.o.learner?.endTurn('', false);
      if (signal.aborted) stop = 'aborted';
      else if (e instanceof PauseTurn) {
        stop = 'paused';
        this.emit({ type: 'paused', reason: e.message });
      } else {
        stop = 'other';
        this.emit({ type: 'error', message: friendly(e) });
      }
    } finally {
      // Esc after the last reply (during the learning reflection, say) still interrupted the turn: report it as
      // such, so a goal pauses instead of checking and starting another turn.
      if (signal.aborted) stop = 'aborted';
      this.running = false;
      this.controller = undefined;
      this.emit({ type: 'turn_end', stopReason: stop });
      for (const w of this.idleWaiters.splice(0)) w();
    }
    return stop;
  }

  private async loop(signal: AbortSignal): Promise<StopReason | 'aborted' | 'max_iterations'> {
    const max = this.o.config.maxToolIterations || Infinity; // 0 = no limit
    let recovered = false;
    let outputFixes = 0;
    let effortFixes = 0;
    let failovers = 0;
    let drops = 0;
    let loadingSince = 0;
    for (let iter = 0; iter < max; iter++) {
      if (signal.aborted) return 'aborted';
      if (this.wantStronger) await this.escalate();
      this.drainSteering();
      const note = this.o.settingsNote?.();
      if (note) this.o.session.append({ role: 'user', content: [{ type: 'text', text: note }] }, this.id);
      // How this model's template treats a turn decides what the prompt holds (llm/wire.ts), so the context is
      // measured after it is known. Asked once per model; later calls are answered from memory.
      await this.o.model.provider
        .thinkingInfo?.(this.o.model.model, signal, this.o.tools.size > 0)
        .catch(() => undefined);
      // The chat is held here, before anything is sent, until the context fits.
      await this.ensureRoom(signal);
      if (this.steering.length) {
        // Typed while we were compacting: include it in this very request, then make sure it still fits.
        this.drainSteering();
        await this.ensureRoom(signal);
      }

      let result;
      // Used up by the request; put back if it has to be sent again.
      const once = { next: this.nextRequest, wrapping: this.wrapping };
      try {
        result = await this.callModel(signal);
        drops = 0;
        loadingSince = 0;
      } catch (e) {
        if (signal.aborted) return 'aborted';
        if (e instanceof WritingLoop && this.o.config.loopDetection) {
          this.recoverFromWritingLoop(e);
          iter--;
          continue;
        }
        if (e instanceof ThinkingBudget) {
          if (this.serverBudget) {
            // Asked to keep the budget, the server let the reasoning run on to the backstop: it doesn't keep
            // budgets (an older llama.cpp). From here on the harness stops reasoning at the budget itself.
            this.budgetIgnored.add(`${this.o.model.providerId}/${this.o.model.model}`);
            this.emit({
              type: 'status',
              text:
                "This server doesn't keep reasoning budgets itself (an older llama.cpp?): NexusHarness stops " +
                'reasoning at the budget instead, which costs a re-read of part of the conversation each time.',
            });
          }
          this.wrapUp(e);
          iter--;
          continue;
        }
        const mesh = this.o.services?.mesh;
        if (mesh && unreachable(e) && failovers < 3) {
          // The model server went away: the conversation lives here, so another node can carry it on.
          const next = await mesh
            .failover(this.o.model, this.promptTokens() + MIN_REPLY_TOKENS)
            .catch(() => undefined);
          if (next) {
            failovers++;
            const from = `${this.o.model.providerId}/${this.o.model.model}`;
            this.switchModel(next.model);
            this.emit({
              type: 'status',
              text:
                `${from} stopped answering; carrying on with ${next.model.providerId}/${next.model.model} ` +
                `(${next.why}). It reads the conversation once before replying.`,
            });
            iter--;
            continue;
          }
        }
        if (isLoading(e)) {
          // Restarted, or swapped in by a router: a large model takes minutes to load from disk.
          const now = Date.now();
          if (!loadingSince) {
            loadingSince = now;
            this.emit({ type: 'status', text: 'The server is still loading the model: waiting for it…' });
          }
          if (now - loadingSince < LOADING_WAIT_MS) {
            await pause(this.o.retryDelaysMs?.[0] ?? 5000, signal);
            Object.assign(this, { nextRequest: once.next, wrapping: once.wrapping });
            iter--;
            continue;
          }
        }
        // Before anything was done, a server that cannot be reached is a wrong address or one that is not
        // running: say so at once. In the middle of the work, give it a chance to come back.
        const delays = this.o.retryDelaysMs ?? [1000, 4000, 10_000];
        const midway =
          drops > 0 || iter > 0 || this.workedThisRun || !/^(Network error|HTTP )/.test(friendly(e));
        if (unreachable(e) && midway && drops < delays.length) {
          this.emit({ type: 'assistant', message: { role: 'assistant', content: [] }, cut: true });
          this.emit({
            type: 'status',
            text: `The connection to the model was lost (${friendly(e)}). Trying again (${drops + 1} of ${delays.length})…`,
          });
          await pause(delays[drops++]!, signal);
          Object.assign(this, { nextRequest: once.next, wrapping: once.wrapping });
          iter--;
          continue;
        }
        const sent = this.lastEffort;
        const lower =
          e instanceof ProviderError && e.status === 400 && sent ? effortFix(e.message, sent) : undefined;
        if (lower && effortFixes < 2) {
          // The model refused the effort level: remember what it takes, say so once, and ask again.
          effortFixes++;
          this.o.model.effortCap = lower;
          this.emit({
            type: 'status',
            text:
              lower === 'none'
                ? `${this.o.model.model} takes no reasoning effort setting; continuing without it`
                : `${this.o.model.model} does not take "${sent}"; using "${lower}"`,
          });
          iter--;
          continue;
        }
        if (
          e instanceof ProviderError &&
          this.o.model.vision !== false &&
          isNoVisionError(e.message) &&
          hasImages(this.view())
        ) {
          // The model takes no images. Every later request would carry the same one and fail the same way, so
          // leave images out from now on (the model is told where one was) and ask again.
          this.o.model.vision = false;
          this.emit({ type: 'status', text: noVisionNotice(this.o.model.model, e.message) });
          iter--;
          continue;
        }
        const fix = e instanceof ProviderError && e.status === 400 ? outputLimitFix(e.message) : undefined;
        if (fix && outputFixes < 3) {
          // The reply size we asked for was refused: take the provider's real figure and ask again.
          outputFixes++;
          if ('maxOutput' in fix && fix.maxOutput < (this.lastMaxTokens ?? Infinity))
            this.o.model.maxOutput = fix.maxOutput;
          else if ('room' in fix) this.roomOverride = fix.room;
          else throw e;
          iter--;
          continue;
        }
        const overflow =
          e instanceof ProviderError && (e.status === 400 || e.status === 413) && OVERFLOW.test(e.message);
        if (!recovered && overflow) {
          // The provider's real limit is lower than we believed: learn it, compact harder, retry once.
          recovered = true;
          this.learnWindow();
          this.emit({
            type: 'status',
            text: 'The model reported a smaller context window — compacting and retrying…',
          });
          await this.ensureRoom(signal, { force: true });
          continue;
        }
        throw e;
      }
      const { badToolCalls } = result;
      const { message, stopReason, leaked } = this.readLeaked(result.message, result.stopReason);
      if (message.content.length) this.o.session.append(message, this.id);
      this.emit({ type: 'assistant', message });

      const calls = message.content.filter(
        (b): b is Extract<ContentBlock, { type: 'tool_use' }> => b.type === 'tool_use',
      );
      if (!calls.length) {
        // A call written out as text (usually for a tool the model was not given) is not a finished turn:
        // say what went wrong so the work goes on instead of stopping until the user types "continue".
        const written =
          (stopReason === 'end_turn' || stopReason === 'other') && this.textCallNotes < MAX_TEXT_CALL_NOTES
            ? (leaked ??
              textToolCalls(message.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n')))
            : undefined;
        if (written) {
          this.textCallNotes++;
          const note = textCallNote(
            written,
            this.o.tools.all().map((t) => t.name),
          );
          this.o.session.append({ role: 'user', content: [{ type: 'text', text: note }] }, this.id);
          this.emit({
            type: 'status',
            text: written.length
              ? `The model wrote a call to ${written.join(', ')} as text: telling it and asking again`
              : 'The model wrote a tool call as text: telling it and asking again',
          });
          continue;
        }
        const said = message.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
        const ended = stopReason === 'end_turn' || stopReason === 'other';
        // After the task list check there may be nothing left to say: it asks not to repeat the answer.
        if (ended && !said.trim() && !this.todoReminded && this.emptyNotes < MAX_EMPTY_NOTES) {
          this.emptyNotes++;
          this.o.session.append(
            { role: 'user', content: [{ type: 'text', text: emptyReplyNote() }] },
            this.id,
          );
          this.emit({ type: 'status', text: 'The model sent an empty reply: asking it to carry on' });
          continue;
        }
        const reminder = stopReason === 'end_turn' ? this.todoReminder() : undefined;
        if (reminder) {
          // The list still shows open items after the work is done: one nudge to bring it up to date.
          this.todoReminded = true;
          this.o.session.append({ role: 'user', content: [{ type: 'text', text: reminder }] }, this.id);
          this.emit({ type: 'status', text: 'Asking the model to bring its task list up to date' });
          continue;
        }
        // In plan mode the reply is the plan, and what it announces waits for the user.
        const step =
          stopReason === 'end_turn' &&
          this.stepNotes < MAX_STEP_NOTES &&
          this.o.tools.size > 0 &&
          this.o.policy.mode !== 'plan'
            ? announcedStep(said)
            : undefined;
        if (step) {
          this.stepNotes++;
          this.o.session.append({ role: 'user', content: [{ type: 'text', text: stepNote(step) }] }, this.id);
          this.emit({ type: 'status', text: 'The model announced a step and stopped: asking it to do it' });
          continue;
        }
        // Compact right after a long answer so the pause happens now, not in the middle of the next request.
        await this.ensureRoom(signal, { quiet: true });
        return stopReason === 'max_tokens' ? 'max_tokens' : stopReason;
      }

      if (calls.some((c) => c.name !== 'todo_write')) this.workedThisRun = true;
      if (calls.some((c) => c.name !== 'todo_write' && (this.o.tools.get(c.name)?.risk ?? 'read') !== 'read'))
        this.changedThisRun = true;
      this.loopedThisRound = false;
      const results = await this.runTools(calls, badToolCalls, signal);
      if (this.loopedThisRound) this.loopedThisRun = true;
      this.checkProgress(results);
      this.o.session.append({ role: 'user', content: results }, this.id);
      // What the next step is: a failed call or a loop needs thought; a round that went fine is routine.
      this.keyStep = this.loopedThisRound
        ? 'loop'
        : results.some((b) => b.type === 'tool_result' && b.isError) || badToolCalls.size
          ? 'error'
          : undefined;
      this.emit({ type: 'context', tokens: this.promptTokens() });
      if (signal.aborted) return 'aborted';
      // Going round a loop is not progress, so it never uses up the tool-call limit and stops the work.
      if (this.loopedThisRound) iter--;
      this.settleAfterEscalation();
    }
    this.emit({ type: 'status', text: `Stopped after ${max} tool iterations. Send a message to continue.` });
    return 'max_iterations';
  }

  /**
   * A reply was stopped because it started repeating itself. Keep what it said before the repetition, tell the
   * model what happened, and ask again, discouraging repetition a little more each time it happens in a row
   * (and without reasoning, when the reasoning was what looped). The turn carries on; nothing is undone.
   */
  private recoverFromWritingLoop(e: WritingLoop): void {
    this.writingLoops++;
    if (this.writingLoops === 3) this.wantStronger = true;
    if (e.kept.content.length) this.o.session.append(e.kept, this.id);
    this.emit({ type: 'assistant', message: e.kept, cut: true });
    this.o.session.append({ role: 'user', content: [{ type: 'text', text: writingLoopNote(e) }] }, this.id);
    this.nextRequest = {
      antiRepeat: Math.min(3, this.writingLoops),
      ...(e.kind === 'thinking' || this.writingLoops >= 3 ? { thinking: false as const } : {}),
    };
    const where =
      e.kind === 'thinking'
        ? 'its reasoning'
        : e.kind === 'tool'
          ? `a ${e.tool?.name ?? 'tool'} call${e.tool?.target ? ` (${e.tool.target})` : ''}`
          : 'its reply';
    this.emit({
      type: 'status',
      text:
        `Loop stopped: the model started repeating itself in ${where}. ` +
        (e.kind === 'text'
          ? 'Kept what came before the repeats and asked it to carry on.'
          : 'Asked it to carry on.'),
    });
  }

  /**
   * A step's reasoning ran past its budget. Hand the model where its reasoning got to and ask it to act on it,
   * with reasoning off for that one request. Nothing is lost but the rest of the deliberation.
   */
  private wrapUp(e: ThinkingBudget): void {
    this.thinkingStats.wrapped++;
    this.emit({ type: 'assistant', message: { role: 'assistant', content: [] }, cut: true });
    this.o.session.append({ role: 'user', content: [{ type: 'text', text: wrapUpNote(e) }] }, this.id);
    this.wrapping = true;
    if (!this.toldWrapUp) {
      this.toldWrapUp = true;
      this.emit({
        type: 'status',
        text:
          `Reasoning wrapped up at its budget (${e.budget} tokens): the model carries on from where its reasoning ` +
          'got to. /reasoning shows how often this happens and sets the budgets.',
      });
    }
  }

  /** The task the model is on, from its list, to name in a loop reminder. */
  /**
   * Every PROGRESS_EVERY rounds of tool calls in one run, a short note on the round's last result asks the model
   * to hold what it has against what was asked: stop if it is done, otherwise name what is left and do only
   * that. Local models in particular drift from finishing a request into improving it without end; this keeps
   * the request in view. It never stops anything: a model with work left carries on.
   */
  private checkProgress(results: ContentBlock[]): void {
    this.roundsThisRun++;
    if (this.roundsThisRun % PROGRESS_EVERY !== 0 || this.o.services?.swarm) return;
    const last = [...results].reverse().find((b) => b.type === 'tool_result');
    if (!last || last.type !== 'tool_result') return;
    const ask = this.request.length > 240 ? `${this.request.slice(0, 240)}…` : this.request;
    last.content +=
      `\n\n${PROGRESS_NOTE} ${this.roundsThisRun} rounds of tool calls into this request${ask ? `: "${ask}"` : ''}. ` +
      'Compare what exists now with what was asked. If it is done (checked once), stop here and give the user a ' +
      'short summary. If something that was asked for is still missing, say in one line what it is and do only ' +
      'that. Do not start improvements that were not asked for.';
    this.emit({
      type: 'status',
      text: `Progress check after ${this.roundsThisRun} rounds: is the request done?`,
    });
  }

  private currentTask(): string | undefined {
    return (
      this.todos.find((t) => t.status === 'in_progress') ?? this.todos.find((t) => t.status !== 'completed')
    )?.content;
  }

  /**
   * A reminder to update the task list, when a run that did work is about to end with items still open on it.
   * Once per run, and only when the model can update it.
   */
  private todoReminder(): string | undefined {
    // Swarm members report with their final words, which the reminder's short answer would replace.
    if (this.todoReminded || !this.workedThisRun || this.o.services?.swarm || !this.o.tools.get('todo_write'))
      return undefined;
    const open = this.todos.filter((t) => t.status !== 'completed');
    if (!open.length) return undefined;
    return (
      `${TODO_CHECK} Your task list still shows ${open.length} unfinished item${open.length === 1 ? '' : 's'}:\n` +
      `${formatTodos(open)}\n` +
      (this.changedThisRun
        ? // In the middle of the work: finish it rather than stopping with the list half done.
          'First call todo_write so the list matches what was actually done (mark finished items completed). ' +
          'If an item the request needs is still to do and nothing stops you, carry on with it now, and keep ' +
          'the list current as you go. Items that are extras the request does not need: remove them from the ' +
          'list rather than doing them. If one cannot be done, leave it pending and say why in one short line. '
        : 'Call todo_write with the complete list so it matches what was actually done: mark finished items ' +
          'completed. If an item was not done, leave it pending and say so in one short line. ') +
      'Do not repeat your previous answer.'
    );
  }

  // ---- context accounting & compaction -------------------------------------------------------------

  /**
   * A reply whose tool calls came through as raw text (leaked.ts): with real calls in their place when they can be
   * read for certain, and in any case without the markup. `leaked`: the tools it tried to call, when they cannot.
   */
  private readLeaked(
    message: Message,
    stopReason: StopReason,
  ): { message: Message; stopReason: StopReason; leaked?: string[] } {
    const text = message.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
    const tools = this.o.tools.specs();
    const leak = leakedReply(text, tools);
    if (!leak) return { message, stopReason };
    const clean = cleanMessage(message);
    // The server did read the call, and only left some of the markup behind.
    if (message.content.some((b) => b.type === 'tool_use')) return { message: clean, stopReason };
    const whole = stopReason === 'end_turn' || stopReason === 'other';
    if (!whole || !leak.calls || isQuoted(text, this.o.session.messages()))
      return { message: clean, stopReason, leaked: leak.names };
    if (!this.leakTold) {
      this.leakTold = true;
      this.emit({
        type: 'status',
        text:
          "The model's tool calls arrive as raw text, so NexusHarness reads them itself. Updating the model " +
          'server, or using a larger quantization, may fix the cause (docs/tool-feedback.md).',
      });
    }
    return {
      message: {
        role: 'assistant',
        content: [
          ...clean.content,
          ...leak.calls.map((c) => ({ type: 'tool_use' as const, id: newId('call_'), ...c })),
        ],
      },
      stopReason: 'tool_use',
    };
  }

  /** What we send: valid by construction (see sanitizeMessages). */
  private view(): Message[] {
    const msgs = sanitizeMessages(cleanMessages(this.o.session.messages()));
    return this.o.model.vision === false ? withoutImages(msgs) : trimOldImages(msgs);
  }

  /** Whether the model's reasoning in the current turn goes back to it (llm/wire.ts); assumed when unknown. */
  private promptReasoning(hasTools: boolean) {
    const m = this.o.model;
    return m.provider.promptReasoning?.(m.model, hasTools) ?? true;
  }

  /**
   * Tokens the next request would use: provider-reported when available, else a conservative estimate. The
   * reported figure is carried forward without the reasoning the next request no longer sends (a new message
   * from the user ends the turn, and templates drop its reasoning), and with what was added since, counted the
   * way it will be sent: the reply just generated keeps its reasoning only if it goes back to the model.
   */
  private promptTokens(msgs = this.view(), system = this.o.system(), tools = this.o.tools.specs()): number {
    const reasoning = this.promptReasoning(tools.length > 0);
    const fixed = estimateTokens(system) + estimateSpecs(tools);
    const est = fixed + estimateMessages(msgs, { reasoning });
    const r = this.reported;
    if (r && msgs.length >= r.messages) {
      const carried = r.tokens - r.reasoning + reasoningTokens(msgs, { reasoning, to: r.messages });
      return Math.max(
        carried + estimateMessages(msgs, { reasoning, from: r.messages }),
        Math.floor(est * 0.85),
      );
    }
    return est;
  }

  /** Bind usage to the exact prefix sent, before sanitization can synthesize a pending tool result. */
  private noteReported(u: Usage, sent: Message[], reasoning: ReasoningReplay): void {
    const prompt = u.inputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
    // Some local servers omit usage; without it we keep estimating.
    if (prompt <= 0) {
      this.reported = undefined;
      return;
    }
    this.reported = {
      tokens: prompt,
      messages: sent.length,
      reasoning: reasoningTokens(sent, { reasoning }),
    };
  }

  /** The compaction trigger (never above 80% of the window) and the hard ceiling a request must stay under. */
  limits(): { window: number; target: number; hard: number } {
    const w = this.o.model.contextWindow;
    if (w <= 0) return { window: 0, target: Infinity, hard: Infinity };
    const reserve = Math.min(this.o.config.maxTokens || Infinity, Math.floor(w * 0.2));
    const threshold = Math.min(this.o.config.compaction.threshold, COMPACT_THRESHOLD_MAX);
    return {
      window: w,
      target: Math.min(Math.floor(w * threshold), w - reserve),
      hard: Math.min(Math.floor(w * HARD_LIMIT), w - MIN_REPLY_TOKENS),
    };
  }

  private learnWindow(): void {
    const used = this.promptTokens();
    const learned = Math.max(2048, Math.floor(used * 0.97));
    if (this.o.model.contextWindow <= 0 || learned < this.o.model.contextWindow) {
      this.o.model.contextWindow = learned;
    }
  }

  /**
   * Guarantee the next request fits. If the context is at/over the compaction threshold the turn is
   * held, the older conversation is summarised (transactionally), and only then does it continue.
   * If that is impossible the turn is paused instead: nothing is sent and nothing is changed.
   */
  async ensureRoom(signal: AbortSignal, opts: EnsureOptions = {}): Promise<{ compacted: boolean }> {
    const { window, target, hard } = this.limits();
    if (window <= 0 || this.compacting) return { compacted: false };
    let used = this.promptTokens();
    if (!opts.force && used < target) return { compacted: false };

    const pct = (t: number) => Math.round((t / window) * 100);
    const before = used;
    this.compacting = true;
    this.emit({ type: 'compaction', phase: 'start', pct: pct(used), usedTokens: used, windowTokens: window });
    let compacted = false;
    let failure: string | undefined;
    try {
      const k = this.o.config.compaction.keepRecent;
      for (const keep of [...new Set([k, Math.ceil(k / 2), 2, 1])]) {
        let res: CompactResult | undefined;
        try {
          res = await this.compactOnce(keep, signal, opts.instructions);
          // After a compaction the model works from a summary: worth a moment's thought.
          this.keyStep ??= 'compacted';
        } catch (e) {
          if (signal.aborted) throw e;
          failure = friendly(e);
          break;
        }
        if (!res) continue; // nothing cuttable (or nothing gained) at this depth: try keeping less
        compacted = true;
        failure = undefined;
        this.reported = undefined;
        this.emit({ type: 'compacted', droppedMessages: res.droppedMessages });
        used = this.promptTokens();
        if (used < target) break;
      }
    } finally {
      this.compacting = false;
      this.emit({
        type: 'compaction',
        phase: 'end',
        ok: compacted,
        beforePct: pct(before),
        afterPct: pct(used),
        usedTokens: used,
      });
    }

    if (opts.manual) {
      if (failure) this.emit({ type: 'error', message: `Compaction failed: ${failure}` });
      return { compacted };
    }
    const stuck = failure
      ? `Auto-compaction failed (${failure}).`
      : used >= hard
        ? `The context is ${pct(used)}% full and could not be reduced safely.`
        : undefined;
    if (stuck && opts.quiet) {
      this.emit({ type: 'status', text: `${stuck} It will be retried before the next message.` });
    } else if (stuck) {
      throw new PauseTurn(
        `${stuck} The chat is paused and the conversation is intact — nothing was lost or sent. ` +
          `Fix the cause (or switch to a larger-context model with /model) and send a message to continue.`,
      );
    } else if (used >= target && !opts.force) {
      this.emit({ type: 'status', text: `Context is still ${pct(used)}% full after compaction.` });
    }
    return { compacted };
  }

  /** One compaction attempt at a given depth, retrying transient provider failures. */
  private async compactOnce(
    keep: number,
    signal: AbortSignal,
    instructions?: string,
  ): Promise<CompactResult | undefined> {
    const small = this.o.smallModel ?? this.o.model;
    const delays = this.o.retryDelaysMs ?? [1000, 3000];
    for (let attempt = 0; ; attempt++) {
      try {
        return await compact({
          session: this.o.session,
          provider: small.provider,
          model: small.model,
          window: small.contextWindow > 0 ? small.contextWindow : 8192,
          keepRecent: keep,
          signal,
          ...(instructions ? { instructions } : {}),
          onProgress: this.summaryProgress(),
          // A summary needs no deliberation: outside "always", it is asked for without reasoning.
          ...(this.o.config.reasoning.mode !== 'always' ? { noThinking: true } : {}),
          // The summary replaces the todo_write calls that held the list, so carry the list itself over.
          ...(this.todos.length
            ? {
                appendix: `Task list when this summary was written (keep it current with todo_write):\n${formatTodos(this.todos)}`,
              }
            : {}),
        });
      } catch (e) {
        if (signal.aborted) throw e;
        if (e instanceof CompactionError && !e.retryable) return undefined;
        if (attempt >= delays.length) throw e;
        await new Promise((r) => setTimeout(r, delays[attempt]));
      }
    }
  }

  /**
   * Summary progress for UIs: a change of state (reasoning → writing, the next part) at once, the growing size
   * of the summary a few times a second.
   */
  private summaryProgress(): (p: SummaryProgress) => void {
    let last = 0;
    let state = '';
    return (p) => {
      const t = Date.now();
      const now = `${p.part}/${p.parts}:${p.thinking}`;
      if (now === state && t - last < 250) return;
      state = now;
      last = t;
      this.emit({ type: 'compaction', phase: 'progress', ...p });
    };
  }

  /** Manual /compact. Returns false when there was nothing to do or it could not be done. */
  async compactNow(signal?: AbortSignal, instructions?: string): Promise<boolean> {
    if (this.running || this.compacting) {
      this.emit({ type: 'status', text: 'Finish or interrupt the current turn before compacting.' });
      return false;
    }
    const ctrl = new AbortController();
    signal?.addEventListener('abort', () => ctrl.abort(), { once: true });
    this.controller = ctrl;
    try {
      this.repairSession();
      return (await this.ensureRoom(ctrl.signal, { force: true, manual: true, instructions })).compacted;
    } finally {
      this.controller = undefined;
    }
  }

  private async callModel(signal: AbortSignal) {
    const m = this.o.model;
    const { window } = this.limits();
    const messages = this.view();
    const tools = this.o.tools.specs();
    const system = this.o.system();
    const used = this.promptTokens(messages, system, tools);
    // As much output as the window holds on top of the prompt (less a margin for estimation error), unless the
    // config or the provider's own ceiling asks for less. With no known window, the server decides.
    let room = window > 0 ? window - used - Math.max(256, Math.floor(window * 0.01)) : Infinity;
    if (this.roomOverride !== undefined) {
      room = Math.min(room, this.roomOverride - 64);
      this.roomOverride = undefined;
    }
    const want = Math.min(this.o.config.maxTokens || Infinity, m.maxOutput ?? Infinity, room);
    const maxTokens = Number.isFinite(want) ? Math.max(MIN_REPLY_TOKENS, want) : undefined;
    this.lastMaxTokens = maxTokens;
    const effort = this.effortFor(m);
    this.lastEffort = effort;
    // Its own stop as well as the user's, so a reply that starts repeating itself can be ended at once.
    const own = new AbortController();
    const extra = this.nextRequest;
    this.nextRequest = {};
    // How much this step may reason (agent/thinking.ts), switched off the way this model's template reads.
    const tcfg = this.o.config.reasoning;
    // Asked once per model (later calls are answered from memory). Besides the reasoning switch, it tells the
    // provider how this model's template treats a turn, which decides how the conversation is sent (llm/wire.ts).
    const info = await m.provider
      .thinkingInfo?.(m.model, signal, this.o.tools.size > 0)
      .catch(() => undefined);
    const budget = this.wrapping
      ? { tokens: undefined, key: false }
      : stepBudget(tcfg, this.o.config.reasoningEffort, info?.switch, this.keyStep);
    this.lastBudget = budget;
    const thinkingOff = extra.thinking === false || this.wrapping || budget.tokens === 0;
    this.wrapping = false;
    this.thinkingStats.requests++;
    if (thinkingOff) this.thinkingStats.off++;
    if (budget.key) this.thinkingStats.key++;
    const sampling = samplingFor(this.o.config.sampling, `${m.providerId}/${m.model}`);
    if (
      info?.temperature !== undefined &&
      info.temperature <= 0.15 &&
      info.reasons &&
      !sampling?.temperature &&
      !this.warnedGreedy
    ) {
      this.warnedGreedy = true;
      this.emit({
        type: 'status',
        text:
          `${m.model} is sampled almost greedily (temperature ${info.temperature}). Reasoning models then tend to ` +
          'think in circles; their model cards recommend around 0.6 when reasoning. Set it on the server, or under ' +
          '"sampling" in your config (docs/reasoning.md).',
      });
    }
    const reasoning = m.provider.promptReasoning?.(m.model, tools.length > 0) ?? true;
    // A server that keeps the budget closes the reasoning itself and the reply goes on: nothing is stopped and
    // nothing re-read. Stopping it here instead needs a new request with a note, and Qwen 3.5's template rewrites
    // the turn at that note, so the server re-read the turn at every wrap-up.
    const serverBudget =
      !thinkingOff &&
      !this.budgetIgnored.has(`${m.providerId}/${m.model}`) &&
      budget.tokens !== undefined &&
      budget.tokens > 0 &&
      (m.provider.keepsBudget?.(m.model, tools.length > 0) ?? false);
    this.serverBudget = serverBudget;
    const stream = m.provider.stream({
      model: m.model,
      system,
      messages,
      tools,
      ...(maxTokens ? { maxTokens } : {}),
      ...(this.o.config.thinkingBudget ? { thinkingBudget: this.o.config.thinkingBudget } : {}),
      ...(effort ? { reasoningEffort: effort } : {}),
      ...extra,
      ...(thinkingOff ? { thinking: false as const } : {}),
      ...(serverBudget ? { reasoningBudget: budget.tokens } : {}),
      ...(sampling ? { sampling } : {}),
      signal: AbortSignal.any([signal, own.signal]),
    });
    this.emit({ type: 'request' });
    this.emit({ type: 'context', tokens: used });
    const speed = new SpeedMeter((tps) => this.emit({ type: 'speed', tokensPerSecond: tps }));
    let watched = this.watchToolCalls(speed.watch(stream));
    // Where the server keeps the budget, this only stops reasoning it let run far past it (a server that
    // ignores the field), and stops watching once the server has closed the reasoning with its line.
    if (!thinkingOff && budget.tokens !== undefined && budget.tokens > 0)
      watched = serverBudget
        ? watchBudget(
            watched,
            Math.ceil(budget.tokens * 2.5) + 256,
            () => own.abort(),
            budget.tokens,
            BUDGET_MESSAGE.trim(),
          )
        : watchBudget(watched, budget.tokens, () => own.abort());
    const r = await assemble(
      this.o.config.loopDetection ? watchRepeats(watched, () => own.abort()) : watched,
      {
        onText: (delta) => this.emit({ type: 'text', delta }),
        onThinking: (delta) => {
          this.thinkingStats.reasoningTokens += delta.length / CHARS_PER_TOKEN;
          this.emit({ type: 'thinking', delta });
        },
      },
    );
    if (this.o.model === m) this.noteReported(r.usage, messages, reasoning);
    // The server closed the reasoning at the budget (its line is in it): a wrap-up, for /reasoning's counts.
    if (
      serverBudget &&
      r.message.content.some((b) => b.type === 'thinking' && b.text.includes(BUDGET_MESSAGE.trim()))
    )
      this.thinkingStats.wrapped++;
    this.totalUsage.inputTokens += r.usage.inputTokens + (r.usage.cacheReadTokens ?? 0);
    this.totalUsage.outputTokens += r.usage.outputTokens;
    this.contextTokens =
      r.usage.inputTokens +
      (r.usage.cacheReadTokens ?? 0) +
      (r.usage.cacheWriteTokens ?? 0) +
      r.usage.outputTokens;
    const tokensPerSecond = speed.final(r.usage.outputTokens);
    this.writingLoops = 0;
    this.emit({
      type: 'usage',
      usage: r.usage,
      total: { ...this.totalUsage },
      contextTokens: this.contextTokens,
      ...(tokensPerSecond ? { tokensPerSecond } : {}),
    });
    return r;
  }

  /** Report tool calls while their arguments stream in, so a long file write shows what is being written. */
  private async *watchToolCalls(stream: AsyncIterable<StreamEvent>): AsyncGenerator<StreamEvent> {
    const calls = new Map<string, { name: string; json: string; shown: number }>();
    const report = (id: string, c: { name: string; json: string }) =>
      this.emit({ type: 'tool_call', id, name: c.name, chars: c.json.length, ...draftInfo(c.json) });
    for await (const e of stream) {
      if (e.type === 'prompt_progress') {
        this.emit({ type: 'reading', total: e.total, cached: e.cached, processed: e.processed });
        continue;
      }
      if (e.type === 'tool_call_start') {
        const c = { name: e.name, json: '', shown: Date.now() };
        calls.set(e.id, c);
        report(e.id, c);
      } else if (e.type === 'tool_call_delta') {
        const c = calls.get(e.id);
        if (c) {
          c.json += e.json;
          if (Date.now() - c.shown >= 250) {
            c.shown = Date.now();
            report(e.id, c);
          }
        }
      }
      yield e;
    }
  }

  /** The configured effort, held to what this model has shown it accepts. */
  private effortFor(m: ResolvedModel): ReasoningEffort | undefined {
    const want = this.o.config.reasoningEffort;
    const cap = m.effortCap;
    if (!want || cap === 'none') return undefined;
    return cap && REASONING_EFFORTS.indexOf(want) > REASONING_EFFORTS.indexOf(cap) ? cap : want;
  }

  // ---- tool execution ---------------------------------------------------------------------------

  private toolContext(signal: AbortSignal, id: string, outputLimit = this.toolOutputCap()): ToolContext {
    const s = this.o.services ?? {};
    return {
      cwd: this.o.cwd,
      signal,
      sandbox: this.o.sandbox,
      config: this.o.config,
      agentId: this.id,
      readState: this.readState,
      outputLimit,
      progress: (text) => this.emit({ type: 'tool_progress', id, text }),
      ...(s.ask ? { ask: s.ask } : {}),
      setTodos: (todos) => {
        this.todos = todos;
        s.setTodos?.(todos);
      },
      ...(s.browser ? { browser: s.browser } : {}),
      ...(s.computer ? { computer: s.computer } : {}),
      ...(s.swarm ? { swarm: s.swarm } : {}),
      ...(s.skills ? { skills: s.skills } : {}),
      ...(s.history ? { history: s.history } : {}),
      ...(s.mesh ? { mesh: s.mesh } : {}),
    };
  }

  private async runTools(
    calls: Extract<ContentBlock, { type: 'tool_use' }>[],
    bad: Map<string, string>,
    signal: AbortSignal,
  ): Promise<ContentBlock[]> {
    interface Prepared {
      call: (typeof calls)[number];
      tool?: AnyTool;
      input?: Record<string, unknown>;
      early?: ToolResult;
      /** To add to the result: a parameter that was left out of the call. */
      note?: string;
    }
    const prepared: Prepared[] = [];
    // Many parallel calls must not add up to more than a slice of the window either: the reads among them page to
    // a share of it, so nothing has to be cut out of their middle afterwards.
    const batchCap = this.toolOutputCap() * 3;
    const reads = calls.filter((c) => this.o.tools.get(c.name)?.parallel).length;
    const limit = Math.min(this.toolOutputCap(), Math.max(1500, Math.floor(batchCap / Math.max(1, reads))));

    // Pass 1: validate, apply hooks, decide, and gather approvals one at a time.
    for (const call of calls) {
      const p: Prepared = { call };
      prepared.push(p);
      if (signal.aborted) {
        p.early = { content: 'Interrupted by user before this tool ran.', isError: true };
        continue;
      }
      if (bad.has(call.id)) {
        p.early = {
          content: `Tool call arguments were not valid JSON (possibly truncated by the output limit): ${truncateMiddle(bad.get(call.id)!, 300)}${
            call.name === 'write'
              ? '\nIf the file is too long for one reply, write its first part now and add the rest with edit, a part at a time.'
              : ''
          }`,
          isError: true,
        };
        continue;
      }
      const parsed = this.o.tools.parse(call.name, call.input);
      if (!parsed.ok) {
        p.early = { content: parsed.error, isError: true };
        continue;
      }
      let input = parsed.input as Record<string, unknown>;
      if (parsed.note) p.note = parsed.note;
      const tool = this.o.tools.get(call.name)!;
      const hook = await this.o.hooks?.beforeTool?.({ agentId: this.id, name: call.name, input });
      if (hook?.block) {
        p.early = { content: `Blocked by extension: ${hook.block}`, isError: true };
        this.emit({ type: 'tool_denied', id: call.id, name: call.name, reason: hook.block });
        continue;
      }
      if (hook?.input) input = hook.input;
      p.tool = tool;
      p.input = input;
      const description = safeDescribe(tool, input);
      this.emit({ type: 'tool_start', id: call.id, name: call.name, description, input });

      let decision = this.o.policy.decide(tool, input);
      if (decision.action === 'verify') {
        let command = '';
        try {
          command = tool.primaryArg?.(input as never) ?? '';
        } catch {
          /* no primary argument */
        }
        decision = await this.verifyDiskFormat(command, decision.reason, signal);
      }
      if (decision.action === 'deny') {
        p.early = { content: `Denied: ${decision.reason}`, isError: true };
        this.emit({ type: 'tool_denied', id: call.id, name: call.name, reason: decision.reason });
      } else if (decision.action === 'ask') {
        let preview: string | undefined;
        try {
          preview = await tool.preview?.(input as never, this.toolContext(signal, call.id));
        } catch (e) {
          preview = `(preview unavailable: ${(e as Error).message})`;
        }
        const key = grantKey(tool, input);
        let command: string | undefined;
        try {
          command = tool.primaryArg?.(input as never);
        } catch {
          /* no primary argument */
        }
        const resp = await this.o.approver(
          {
            agentId: this.id,
            toolName: call.name,
            description,
            // A command's description is the model's own words (bash takes one): show what will really run too.
            ...(command && tool.risk === 'exec' && command.trim() !== description.trim() ? { command } : {}),
            reason: decision.reason,
            risk: tool.risk,
            ...(preview ? { preview } : {}),
            grantLabel: describeGrant(key),
            // A tool that asks every time: "don't ask again" would mean nothing.
            ...(tool.approval?.(input as never) ? { once: true } : {}),
          },
          signal,
        );
        if (!resp.allow) {
          const why = resp.feedback
            ? `The user denied this action: ${resp.feedback}`
            : 'The user denied this action.';
          p.early = { content: why, isError: true };
          this.emit({
            type: 'tool_denied',
            id: call.id,
            name: call.name,
            reason: resp.feedback ?? 'denied by user',
          });
        } else if (resp.always && !tool.approval?.(input as never)) this.o.policy.grant(tool, input);
      }
    }

    // Pass 2: execute, running consecutive parallel-safe tools together.
    const results = new Map<string, ToolResult>();
    const exec = async (p: Prepared) => {
      if (p.early) {
        // A call the model got wrong (not one that was denied or interrupted) is something to learn from.
        const note = MALFORMED.test(p.early.content)
          ? (this.o.learner?.observe(p.call.name, p.call.input, p.early) ?? '')
          : '';
        results.set(p.call.id, note ? { ...p.early, content: p.early.content + note } : p.early);
        return;
      }
      // A call the model keeps repeating after several reminders is answered with the loop note instead of
      // being run again (see ActionWatch.refuse): the loop stops costing time, and the model has to move on.
      const refused = this.o.config.loopDetection ? this.actions.refuse(p.call.name, p.input) : undefined;
      if (refused) {
        this.loopedThisRound = true;
        this.nextRequest = { ...this.nextRequest, antiRepeat: 3 };
        const r: ToolResult = { content: actionRefusalNote(refused, this.currentTask()), isError: true };
        results.set(p.call.id, r);
        this.emit({
          type: 'status',
          text: `Loop: ${safeDescribe(p.tool!, p.input!)} not run again (reminder ${refused.strike}); the model has to take another step.`,
        });
        this.emit({ type: 'tool_end', id: p.call.id, name: p.call.name, result: r });
        return;
      }
      let result = await this.o.tools.run(p.call.name, p.input, this.toolContext(signal, p.call.id, limit));
      if (p.note) result = { ...result, content: `${result.content}\n${p.note}` };
      if (this.goal?.status === 'active' && p.tool?.risk === 'edit' && !result.isError) {
        const path = p.tool.primaryArg?.(p.input as never);
        if (path) this.goalWritten.add(path);
      }
      const after = await this.o.hooks?.afterTool?.({
        agentId: this.id,
        name: p.call.name,
        input: p.input!,
        result,
      });
      if (after) result = after;
      if (result.images?.length && this.o.model.vision === false) {
        // Not kept for later: the model is told now that it cannot see it.
        const { images: _images, ...rest } = result;
        result = { ...rest, content: `${result.content}\n${IMAGE_LEFT_OUT}` };
      }
      result = { ...result, content: truncateMiddle(redact(result.content), this.toolOutputCap()) };
      const loop = this.o.config.loopDetection
        ? this.actions.observe(p.call.name, p.input, result)
        : undefined;
      if (loop) {
        // Told in the result itself, every time round: nothing is stopped, skipped or undone.
        this.loopedThisRound = true;
        if (loop.strike === 3) this.wantStronger = true;
        // From the second reminder, the next request discourages repetition a little, as after a writing loop.
        if (loop.strike >= 2)
          this.nextRequest = { ...this.nextRequest, antiRepeat: Math.min(3, loop.strike - 1) };
        result = { ...result, content: result.content + actionLoopNote(loop, this.currentTask()) };
        const what = safeDescribe(p.tool!, p.input!);
        this.emit({
          type: 'status',
          text:
            `Loop: ${what} ` +
            (loop.kind === 'same'
              ? `made ${loop.count} times in a row`
              : loop.kind === 'repeat'
                ? `gave the same result ${loop.count} times`
                : loop.period === 1
                  ? `repeated ${loop.count} times in a row with the same result`
                  : `is part of a ${loop.period}-call cycle repeated ${loop.count} times`) +
            (loop.strike === 1
              ? '. Asked the model to change approach.'
              : `. Reminded it again (${loop.strike}).`),
        });
      }
      const lesson = this.o.learner?.observe(p.call.name, p.input, result);
      if (lesson) result = { ...result, content: result.content + lesson };
      results.set(p.call.id, result);
      this.emit({ type: 'tool_end', id: p.call.id, name: p.call.name, result });
    };
    for (let i = 0; i < prepared.length;) {
      const p = prepared[i]!;
      if (p.tool?.parallel && !p.early) {
        const batch = [p];
        while (prepared[i + batch.length]?.tool?.parallel && !prepared[i + batch.length]!.early)
          batch.push(prepared[i + batch.length]!);
        await Promise.all(batch.map(exec));
        i += batch.length;
      } else {
        await exec(p);
        i++;
      }
      if (p.early)
        this.emit({
          type: 'tool_end',
          id: p.call.id,
          name: p.call.name,
          result: results.get(p.call.id) ?? p.early,
        });
    }

    const contents = calls.map((c) => (results.get(c.id) ?? { content: 'No result.' }).content);
    const total = contents.reduce((n, c) => n + c.length, 0);
    const share = total > batchCap ? batchCap / total : 1;

    return calls.map((c, idx): ContentBlock => {
      const r = results.get(c.id) ?? { content: 'No result.', isError: true };
      return {
        type: 'tool_result',
        toolUseId: c.id,
        content:
          share < 1
            ? truncateMiddle(contents[idx]!, Math.max(500, Math.floor(contents[idx]!.length * share)))
            : contents[idx]!,
        ...(r.isError ? { isError: true } : {}),
        ...(r.images?.length ? { images: r.images } : {}),
      };
    });
  }

  /** Largest single tool result (characters) that may enter the context: a slice of the window. */
  private toolOutputCap(): number {
    const w = this.o.model.contextWindow;
    return w > 0 ? Math.max(3000, Math.floor(w * 0.08 * 3.5)) : 100_000;
  }
}

/** The same rate as estimateTokens, without building a string. */
const charsToTokens = (chars: number) => Math.ceil(chars / 3.5);

/**
 * Generation speed of one reply, timed from its first output token to its last (so the wait for the prompt to
 * be read is not counted). While it streams, an estimate from the characters so far is reported twice a second;
 * at the end the provider's token count replaces it (or the estimate, when the server reports no usage).
 */
export class SpeedMeter {
  private first = 0;
  private last = 0;
  private chars = 0;
  private reported = 0;
  constructor(
    private onLive: (tokensPerSecond: number) => void,
    private now: () => number = () => performance.now(),
  ) {}

  async *watch(stream: AsyncIterable<StreamEvent>): AsyncGenerator<StreamEvent> {
    for await (const e of stream) {
      const n =
        e.type === 'text' || e.type === 'thinking'
          ? e.delta.length
          : e.type === 'tool_call_delta'
            ? e.json.length
            : e.type === 'tool_call_start'
              ? e.name.length
              : 0;
      if (n) this.add(n);
      yield e;
    }
  }

  add(chars: number): void {
    const t = this.now();
    if (!this.first) this.first = t;
    this.last = t;
    this.chars += chars;
    if (t - this.reported >= 500 && t - this.first >= 500) {
      this.reported = t;
      this.onLive(Math.round(charsToTokens(this.chars) / ((t - this.first) / 1000)));
    }
  }

  /** Tokens per second for the whole reply, or undefined when it was too short to time. */
  final(outputTokens: number): number | undefined {
    const seconds = (this.last - this.first) / 1000;
    const tokens = outputTokens > 0 ? outputTokens : charsToTokens(this.chars);
    if (seconds < 0.25 || tokens < 8) return undefined;
    return Math.round(tokens / seconds);
  }
}

function safeDescribe(tool: AnyTool, input: unknown): string {
  try {
    return tool.describe(input as never);
  } catch {
    return tool.name;
  }
}

function friendly(e: unknown): string {
  if (e instanceof ProviderError) return e.message;
  return e instanceof Error ? e.message : String(e);
}
