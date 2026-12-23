import { cleanText } from './clean.js';
import type { AgentEvent } from '../agent/agent.js';
import type { Agent } from '../agent/agent.js';
import type { BrowserEvent } from '../browser/service.js';
import type { Message } from '../llm/types.js';
import { GOAL_TAG, type GoalState } from '../agent/goal.js';
import { withoutLeaks } from '../agent/leaked.js';
import { isHarnessNote } from '../agent/notes.js';
import type { Swarm } from '../swarm/swarm.js';
import type { ToolResult } from '../tools/types.js';
import { oneLine } from '../util/text.js';

export type Level = 'info' | 'warn' | 'error' | 'success';

export type Item =
  | { id: number; kind: 'user'; text: string }
  /** `cont`: a later part of a reply whose start is already printed (`gap`: a blank line comes before it). */
  | { id: number; kind: 'assistant'; text: string; agent: string; cont?: boolean; gap?: boolean }
  | {
      id: number;
      kind: 'tool';
      agent: string;
      name: string;
      description: string;
      status: 'ok' | 'error' | 'denied';
      summary: string;
      detail?: string;
      reason?: string;
    }
  | { id: number; kind: 'notice'; level: Level; text: string }
  | { id: number; kind: 'channel'; from: string; to?: string; text: string; auto?: boolean }
  /** What an agent reasoned before answering; shown in full only while thinking is switched on. */
  | { id: number; kind: 'thinking'; agent: string; text: string; ms: number }
  | { id: number; kind: 'banner' };

export interface LiveTool {
  id: string;
  name: string;
  description: string;
  startedAt: number;
  output: string;
}

export interface LiveAgent {
  name: string;
  text: string;
  thinking: number;
  /** The reasoning streamed so far in this message (the last few thousand characters). */
  thought: string;
  thinkingSince?: number;
  thinkingUntil?: number;
  tools: LiveTool[];
  running: boolean;
  startedAt: number;
  lastTool?: string;
  color?: string;
  role?: string;
  /** What it is doing right now and since when: the activity line under the transcript. */
  activity?: { kind: ActivityKind; since: number };
  /** Last time anything came in for it (tokens, tool output): a long silence is worth showing. */
  activeAt?: number;
  /** Output of the request in flight so far, in characters: reply, reasoning and tool arguments. */
  outChars: number;
  /** A local server's progress through the prompt, while it reads it (llama.cpp reports this). */
  reading?: { total: number; cached: number; processed: number };
  /** A tool call the model is writing now, with what it acts on and the end of what it writes. */
  drafting?: { id: string; name: string; chars: number; target?: string; tail?: string };
}

/**
 * reading: the request is sent and nothing has come back (a local server reads the whole prompt first);
 * thinking, writing (the reply), drafting (a tool call's arguments), tools (running them).
 */
/** How often animations move. */
export const ANIMATION_MS = 100;

/** The frame of an animation that moves every `ms`, by the clock: no timer, the store's heartbeat redraws. */
export const animationFrame = (ms = ANIMATION_MS) => Math.floor(Date.now() / ms);

export type ActivityKind = 'reading' | 'thinking' | 'writing' | 'drafting' | 'tools';

/** A compaction in progress: how full the context was, and the summary being written. */
export interface Compacting {
  pct: number;
  since: number;
  /** Summary written so far, in characters, and whether the model is still reasoning before writing it. */
  chars: number;
  thinking: boolean;
  part: number;
  parts: number;
  /** Messages folded into the summary so far. */
  dropped: number;
}

export interface UiSnapshot {
  items: Item[];
  /** Bumped when the transcript is replaced (/clear, /resume, /tree): the screen starts over. */
  epoch: number;
  live: LiveAgent[];
  swarmActive: boolean;
  browser: { open: boolean; url?: string; holder: 'agent' | 'user'; lastAction?: string };
  contextTokens: number;
  tokens: { input: number; output: number };
  status?: string;
  /** Messages typed while the agent was busy or compacting, not yet delivered. */
  queued: number;
  /** Set while context is being compacted: the chat is paused until it finishes. */
  compacting?: Compacting;
  /** Show agents' reasoning in full (otherwise a one-line "thought for 8s"). */
  showThinking: boolean;
  /** Messages the swarm's agents have sent each other since you last spoke, against the limit (0 = none). */
  swarmBudget?: { used: number; limit: number };
  /** Generation speed: replies streaming now (summed across agents), else the last finished reply. */
  speed?: { tokensPerSecond: number; live: boolean };
  /** The session goal (/goal), while it is set. `checking`: the check after a turn is running. */
  goal?: GoalBadge;
}

export interface GoalBadge {
  status: GoalState['status'];
  condition: string;
  turns: number;
  maxTurns: number;
  checking: boolean;
}

/** How much live reasoning to keep per agent: enough to show its tail, not the whole essay. */
const THOUGHT_TAIL = 6000;

/**
 * How much of a reply being streamed is final and can be printed for good: whole lines, but never part of a
 * code block or a table that is still open (they are printed whole, once they end).
 */
export function settledLength(text: string): number {
  let cut = 0;
  let inFence = false;
  for (let pos = 0, nl = text.indexOf('\n'); nl !== -1; pos = nl + 1, nl = text.indexOf('\n', pos)) {
    const line = text.slice(pos, nl);
    if (/^\s*```/.test(line)) inFence = !inFence;
    if (inFence || /^\s*\|/.test(line)) continue;
    cut = nl + 1;
  }
  return cut;
}

/** A first line of tool output worth showing under the tool call. */
/** 45s, 3m 12s, 1h 04m. */
export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
}

export function summarize(name: string, r: ToolResult): { summary: string; detail?: string } {
  const text = r.content.trim();
  const lines = text ? text.split('\n') : [];
  if (r.isError) return { summary: oneLine(lines[0] ?? 'failed', 140) };
  switch (name) {
    case 'read':
      return { summary: r.images?.length ? 'image' : `${lines.length} lines` };
    case 'write':
    case 'edit':
      return { summary: lines[0] ?? 'done', ...(r.display ? { detail: r.display } : {}) };
    case 'bash':
      return {
        summary: lines.length ? `${lines.length} lines` : 'no output',
        ...(lines.length
          ? {
              detail:
                lines.slice(0, 8).join('\n') + (lines.length > 8 ? `\n… +${lines.length - 8} lines` : ''),
            }
          : {}),
      };
    case 'glob':
    case 'ls':
      return { summary: lines[0] === 'No files matched.' ? 'no matches' : `${lines.length} entries` };
    case 'grep':
      return {
        summary: text === 'No matches.' ? 'no matches' : `${lines.filter((l) => l !== '--').length} matches`,
      };
    default:
      return { summary: oneLine(lines[0] ?? 'done', 100) };
  }
}

type Listener = () => void;

function clearThinking(a: LiveAgent): void {
  a.thinking = 0;
  a.thought = '';
  delete a.thinkingSince;
  delete a.thinkingUntil;
}

/**
 * UI state lives outside React so agent events (which can be very chatty while streaming) are
 * folded into a snapshot and published at most 20 times a second (smooth enough for text, and a third less
 * rendering than 30 while a reply streams).
 */
export class UiStore {
  private items: Item[] = [];
  private live = new Map<string, LiveAgent>();
  private nextId = 1;
  private listeners = new Set<Listener>();
  private timer: NodeJS.Timeout | undefined;
  private dirty = false;
  private snapshot: UiSnapshot;
  private unsubs: (() => void)[] = [];
  private browser: UiSnapshot['browser'] = { open: false, holder: 'agent' };
  private contextTokens = 0;
  private tokens = { input: 0, output: 0 };
  private swarmActive = false;
  private status: string | undefined;
  private queued = 0;
  private compacting: Compacting | undefined;
  private showThinking = false;
  private swarmBudget: { used: number; limit: number } | undefined;
  private goal: GoalBadge | undefined;
  private epoch = 0;
  /** Called when the transcript is replaced, before it is redrawn: the terminal UI clears the screen here. */
  onClear: (() => void) | undefined;
  /** Per agent, for replies printed line by line: whether part is printed, and the full reasoning so far. */
  private streamed = new Map<string, { printed: boolean; thought: string }>();
  /**
   * Per agent, how far `settledLength` has scanned the reply being streamed, so each chunk only scans the new
   * text. Rescanning it all made a long code block (nothing in it is printed until it ends) quadratic.
   */
  private settle = new Map<string, { pos: number; inFence: boolean; cut: number; held?: boolean }>();
  private liveSpeed = new Map<string, number>();
  private lastSpeed: number | undefined;
  /** How long drawing a frame takes, on average (ms): updates are spaced so drawing never takes over the CPU. */
  private frameMs = 0;

  /**
   * `printAsStreamed`: print each finished line of a reply as it arrives, so only the unfinished part stays in
   * the live area (the terminal UI: a live area taller than the window leaves copies behind in scrollback).
   * Swarm agents' replies are still printed whole, so the agents' lines do not interleave.
   */
  constructor(private opts: { printAsStreamed?: boolean } = {}) {
    this.snapshot = this.build();
  }

  subscribe = (l: Listener): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };
  getSnapshot = (): UiSnapshot => this.snapshot;

  private build(): UiSnapshot {
    return {
      items: this.items,
      epoch: this.epoch,
      live: [...this.live.values()],
      swarmActive: this.swarmActive,
      browser: this.browser,
      contextTokens: this.contextTokens,
      tokens: this.tokens,
      queued: this.queued,
      showThinking: this.showThinking,
      ...(this.swarmActive && this.swarmBudget ? { swarmBudget: this.swarmBudget } : {}),
      ...(this.liveSpeed.size
        ? { speed: { tokensPerSecond: [...this.liveSpeed.values()].reduce((a, b) => a + b, 0), live: true } }
        : this.lastSpeed
          ? { speed: { tokensPerSecond: this.lastSpeed, live: false } }
          : {}),
      ...(this.compacting ? { compacting: { ...this.compacting } } : {}),
      ...(this.status ? { status: this.status } : {}),
      ...(this.goal ? { goal: { ...this.goal } } : {}),
    };
  }

  private publish(immediate = false): void {
    this.dirty = true;
    if (immediate) return this.flush();
    this.timer ??= setTimeout(() => this.flush(), this.frameInterval());
  }

  /**
   * Time between updates while text streams in: 50 ms (20 a second) when drawing is quick, longer when it is not
   * (a slow CPU, a big window, a long code block on screen), so drawing takes at most about a quarter of the
   * time. Otherwise a fast model on a slow machine gets the UI drawing frame after frame and falling behind.
   */
  frameInterval(): number {
    return Math.min(250, Math.max(50, Math.round(this.frameMs * 4)));
  }

  /** How long the terminal UI took to draw the last frame (ms). */
  frameDrawn(ms: number): void {
    this.frameMs = this.frameMs ? this.frameMs * 0.8 + ms * 0.2 : ms;
  }

  private flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.dirty) return;
    this.dirty = false;
    this.snapshot = this.build();
    for (const l of this.listeners) l();
    this.beat();
  }

  /**
   * The one clock for animations (spinners, the shimmer): while something is busy, a fresh snapshot at least
   * every 100 ms, or every frame interval if drawing is slow, and none while text is streaming in anyway. The
   * animations read the time when drawn, so they need no timers of their own, and the UI is drawn on one
   * schedule instead of three that keep missing each other.
   */
  private heartbeat: ReturnType<typeof setTimeout> | undefined;
  private beat(): void {
    if (this.heartbeat) clearTimeout(this.heartbeat);
    this.heartbeat = undefined;
    const busy = !!this.compacting || !!this.status || [...this.live.values()].some((a) => a.running);
    if (!busy) return;
    this.heartbeat = setTimeout(
      () => {
        this.heartbeat = undefined;
        this.dirty = true;
        this.flush();
      },
      Math.max(ANIMATION_MS, this.frameInterval()),
    );
    this.heartbeat.unref?.();
  }

  // ---- commit helpers -----------------------------------------------------------------------------

  push(item: DistributiveOmit<Item, 'id'>): void {
    // Everything that reaches the transcript is cleaned for drawing: see cleanText.
    const clean: Record<string, unknown> = { ...item };
    for (const [k, v] of Object.entries(clean)) if (typeof v === 'string') clean[k] = cleanText(v);
    this.items = [...this.items, { ...clean, id: this.nextId++ } as Item];
    this.publish(true);
  }
  notice(text: string, level: Level = 'info'): void {
    this.push({ kind: 'notice', level, text });
  }
  user(text: string): void {
    this.push({ kind: 'user', text });
  }
  setStatus(text: string | undefined): void {
    this.status = text;
    this.publish();
  }
  clear(): void {
    this.items = [];
    this.epoch++;
    this.onClear?.();
    // Live state goes, but every attached agent keeps an entry (the footer and panes look agents up by name).
    for (const [name, a] of this.live) {
      a.text = '';
      a.tools = [];
      clearThinking(a);
      this.streamed.delete(name);
      this.settle.delete(name);
    }
    this.publish(true);
  }

  setShowThinking(on: boolean): void {
    this.showThinking = on;
    this.publish(true);
  }

  /** Note a change of what an agent is doing; its clock restarts only when the kind changes. */
  private setActivity(a: LiveAgent, kind: ActivityKind): void {
    const now = Date.now();
    if (a.activity?.kind !== kind) a.activity = { kind, since: now };
    a.activeAt = now;
  }

  private agentLive(name: string, meta: Partial<LiveAgent> = {}): LiveAgent {
    let a = this.live.get(name);
    if (!a) {
      a = {
        name,
        text: '',
        thinking: 0,
        thought: '',
        tools: [],
        running: false,
        startedAt: Date.now(),
        outChars: 0,
      };
      this.live.set(name, a);
    }
    Object.assign(a, meta);
    return a;
  }

  // ---- event wiring -------------------------------------------------------------------------------

  attachAgent(agent: Agent, name = 'main'): void {
    this.agentLive(name);
    if (name === 'main') this.setGoal(agent.goal, false);
    this.unsubs.push(agent.events.on('event', (e) => this.onAgentEvent(name, e)));
  }

  /** Show the session goal (or none) in the footer; `checking` while the check after a turn runs. */
  setGoal(g: GoalState | undefined, checking: boolean): void {
    const was = this.goal?.checking;
    this.goal = g
      ? { status: g.status, condition: g.condition, turns: g.turns, maxTurns: g.maxTurns, checking }
      : undefined;
    if (checking) this.status = 'Checking the goal…';
    else if (was && this.status === 'Checking the goal…') this.status = undefined;
    // Rare, and the footer should change at once.
    this.publish(true);
  }

  attachSwarm(swarm: Swarm): void {
    this.swarmActive = true;
    this.live.delete('main');
    // Agents may have joined (and the channel started) before the UI attached: seed from current state.
    for (const c of swarm.configs())
      this.agentLive(c.name, { role: c.role, ...(c.color ? { color: c.color } : {}) });
    this.restoreChannel(swarm.log);
    this.swarmBudget = swarm.budget();
    const off: (() => void)[] = [];
    off.push(
      swarm.events.on('budget', (b) => {
        this.swarmBudget = b;
        this.publish();
      }),
      swarm.events.on('agent_added', ({ name, role, color }) => {
        this.agentLive(name, { role, ...(color ? { color } : {}) });
        this.publish(true);
      }),
      swarm.events.on('message', (m) => {
        this.push({
          kind: 'channel',
          from: m.from,
          ...(m.to ? { to: m.to } : {}),
          text: m.text,
          ...(m.auto ? { auto: true } : {}),
        });
      }),
      swarm.events.on('agent_event', ({ name, event }) => this.onAgentEvent(name, event, true)),
    );
    this.unsubs.push(...off);
    this.publish(true);
  }

  /** Replay a saved channel into the transcript when a swarm is resumed. */
  restoreChannel(log: { from: string; to?: string | undefined; text: string; auto?: boolean }[]): void {
    for (const m of log) {
      this.items = [
        ...this.items,
        {
          id: this.nextId++,
          kind: 'channel',
          from: m.from,
          ...(m.to ? { to: m.to } : {}),
          text: m.text,
          ...(m.auto ? { auto: true } : {}),
        },
      ];
    }
    this.publish(true);
  }

  detachSwarm(): void {
    this.swarmActive = false;
    for (const k of [...this.live.keys()]) if (k !== 'main') this.live.delete(k);
    this.agentLive('main');
    this.publish(true);
  }

  attachBrowser(events: { on(e: 'event', h: (e: BrowserEvent) => void): () => void }): void {
    this.unsubs.push(
      events.on('event', (e) => {
        if (e.type === 'opened') this.browser = { ...this.browser, open: true };
        else if (e.type === 'closed') this.browser = { open: false, holder: 'agent' };
        else if (e.type === 'navigated') this.browser = { ...this.browser, open: true, url: e.url };
        else if (e.type === 'action') this.browser = { ...this.browser, lastAction: e.text };
        else if (e.type === 'control') this.browser = { ...this.browser, holder: e.holder };
        else if (e.type === 'blocked') this.notice(`Browser blocked ${e.url}: ${e.reason}`, 'warn');
        this.publish();
      }),
    );
  }

  dispose(): void {
    for (const u of this.unsubs.splice(0)) u();
    if (this.timer) clearTimeout(this.timer);
    if (this.heartbeat) clearTimeout(this.heartbeat);
  }

  private onAgentEvent(name: string, e: AgentEvent, inSwarm = false): void {
    const a = this.agentLive(name);
    switch (e.type) {
      case 'turn_start':
        a.running = true;
        a.startedAt = Date.now();
        a.text = '';
        clearThinking(a);
        delete a.drafting;
        a.activity = { kind: 'reading', since: Date.now() };
        this.streamed.delete(name);
        this.settle.delete(name);
        break;
      case 'request':
        // Sent: until the first token, a local server is reading the whole prompt (minutes, for a long one).
        a.activity = { kind: 'reading', since: Date.now() };
        a.activeAt = Date.now();
        a.outChars = 0;
        delete a.drafting;
        delete a.reading;
        break;
      case 'reading':
        a.reading = { total: e.total, cached: e.cached, processed: e.processed };
        a.activeAt = Date.now();
        break;
      case 'tool_call': {
        if (a.thinkingSince && !a.thinkingUntil) a.thinkingUntil = Date.now();
        a.outChars += e.chars - (a.drafting?.id === e.id ? a.drafting.chars : 0);
        a.drafting = {
          id: e.id,
          name: e.name,
          chars: e.chars,
          ...(e.target ? { target: cleanText(e.target) } : {}),
          ...(e.tail ? { tail: cleanText(e.tail) } : {}),
        };
        this.setActivity(a, 'drafting');
        break;
      }
      case 'context':
        this.contextTokens = e.tokens;
        break;
      case 'text': {
        if (a.thinkingSince && !a.thinkingUntil) a.thinkingUntil = Date.now();
        const delta = cleanText(e.delta);
        a.outChars += delta.length;
        this.setActivity(a, 'writing');
        a.text += delta;
        // Only a chunk with a line break can finish a line. Skipping the rest also matters for speed: searching
        // the reply flattens the string built up chunk by chunk, a copy of all of it each time.
        if (this.opts.printAsStreamed && !inSwarm && delta.includes('\n')) this.printSettled(name, a);
        break;
      }
      case 'thinking': {
        const delta = cleanText(e.delta);
        a.outChars += delta.length;
        this.setActivity(a, 'thinking');
        a.thinking += delta.length;
        a.thinkingSince ??= Date.now();
        a.thought = (a.thought + delta).slice(-THOUGHT_TAIL);
        const s = this.streamed.get(name) ?? { printed: false, thought: '' };
        s.thought += delta;
        this.streamed.set(name, s);
        break;
      }
      case 'assistant': {
        const s = this.streamed.get(name);
        this.streamed.delete(name);
        if (s?.printed) {
          // The start of this reply is printed already: print what is left of it (not the repeats of a reply
          // stopped for repeating itself).
          if (!e.cut) this.pushPart(name, withoutLeaks(a.text), true);
        } else {
          // Commit the reasoning and the streamed text once the message is complete.
          const thought = e.message.content
            .map((b) => (b.type === 'thinking' ? b.text : ''))
            .join('')
            .trim();
          this.pushThought(name, a, thought);
          const text = e.message.content
            .filter((b) => b.type === 'text')
            .map((b) => b.text)
            .join('')
            .trim();
          if (text) this.push({ kind: 'assistant', text, agent: name });
        }
        a.text = '';
        this.settle.delete(name);
        clearThinking(a);
        delete a.drafting;
        break;
      }
      case 'tool_start':
        this.setActivity(a, 'tools');
        a.tools.push({
          id: e.id,
          name: e.name,
          description: cleanText(e.description),
          startedAt: Date.now(),
          output: '',
        });
        a.lastTool = cleanText(e.description);
        break;
      case 'tool_progress': {
        const t = a.tools.find((x) => x.id === e.id);
        if (t) t.output = cleanText(e.text);
        a.activeAt = Date.now();
        break;
      }
      case 'tool_end': {
        const t = a.tools.find((x) => x.id === e.id);
        a.tools = a.tools.filter((x) => x.id !== e.id);
        const s = summarize(e.name, e.result);
        this.push({
          kind: 'tool',
          agent: name,
          name: e.name,
          description: t?.description ?? e.name,
          status: e.result.isError
            ? /^Denied|denied this action|Blocked by/.test(e.result.content)
              ? 'denied'
              : 'error'
            : 'ok',
          summary: s.summary,
          ...(s.detail ? { detail: s.detail } : {}),
        });
        break;
      }
      case 'tool_denied':
        break;
      case 'usage': {
        // Each agent reports its own running total; the footer shows the sum across agents.
        this.perAgent.set(name, { input: e.total.inputTokens, output: e.total.outputTokens });
        this.contextTokens = e.contextTokens;
        let input = 0;
        let output = 0;
        for (const t of this.perAgent.values()) {
          input += t.input;
          output += t.output;
        }
        this.tokens = { input, output };
        this.liveSpeed.delete(name);
        if (e.tokensPerSecond) this.lastSpeed = e.tokensPerSecond;
        break;
      }
      case 'speed':
        this.liveSpeed.set(name, e.tokensPerSecond);
        break;
      case 'queued':
        this.queued = e.count;
        break;
      case 'compaction':
        if (e.phase === 'start') {
          this.compacting = {
            pct: e.pct,
            since: Date.now(),
            chars: 0,
            thinking: false,
            part: 0,
            parts: 0,
            dropped: 0,
          };
          this.contextTokens = e.usedTokens;
        } else if (e.phase === 'progress') {
          if (this.compacting)
            Object.assign(this.compacting, {
              chars: e.chars,
              thinking: e.thinking,
              part: e.part,
              parts: e.parts,
            });
        } else {
          const c = this.compacting;
          this.compacting = undefined;
          this.contextTokens = e.usedTokens;
          if (e.ok)
            this.notice(
              `Context compacted: ${e.beforePct}% → ${e.afterPct}%` +
                (c?.dropped ? `, ${c.dropped} earlier messages summarised` : '') +
                (c ? ` in ${fmtDuration(Date.now() - c.since)}` : '') +
                '. Nothing was lost: the full history stays saved, and the agent can look things up in it.',
              'success',
            );
        }
        break;
      case 'paused':
        this.notice(e.reason, 'error');
        break;
      case 'goal':
        if (inSwarm) break;
        this.setGoal(e.goal, e.checking);
        if (e.message) this.notice(e.message, e.level ?? 'info');
        break;
      case 'compacted':
        if (this.compacting) this.compacting.dropped += e.droppedMessages;
        else this.notice(`Compacted ${e.droppedMessages} earlier messages into a summary.`, 'info');
        break;
      case 'status':
        // What the agent decided and why ("asking the model to update its task list"): worth keeping in the
        // transcript. As a label it stuck there until the turn ended, long after it stopped being true.
        this.notice(e.text, 'info');
        break;
      case 'attached':
        this.notice(
          `Attached ${e.files.length === 1 ? 'the image' : `${e.files.length} images`} ${e.files.join(', ')}: the model sees ${e.files.length === 1 ? 'it' : 'them'} with your message.`,
          'info',
        );
        break;
      case 'error':
        this.notice(e.message, 'error');
        break;
      case 'turn_end':
        this.liveSpeed.delete(name);
        a.running = false;
        a.tools = [];
        a.text = '';
        delete a.activity;
        delete a.drafting;
        this.settle.delete(name);
        this.status = undefined;
        if (e.stopReason === 'aborted') this.notice(`${inSwarm ? name + ': ' : ''}Interrupted.`, 'warn');
        else if (e.stopReason === 'max_tokens')
          this.notice('Response hit the output limit and was cut off.', 'warn');
        break;
    }
    this.publish();
  }

  private perAgent = new Map<string, { input: number; output: number }>();

  private pushThought(name: string, a: LiveAgent, thought: string): void {
    if (!thought) return;
    const ms = a.thinkingSince ? (a.thinkingUntil ?? Date.now()) - a.thinkingSince : 0;
    this.push({ kind: 'thinking', agent: name, text: thought, ms });
  }

  /** Print the finished lines of a reply being streamed; the rest stays live. */
  private printSettled(name: string, a: LiveAgent): void {
    let st = this.settle.get(name);
    if (!st) this.settle.set(name, (st = { pos: 0, inFence: false, cut: 0 }));
    // The same rule as settledLength, continued from where the last chunk left off.
    for (let nl = a.text.indexOf('\n', st.pos); nl !== -1; nl = a.text.indexOf('\n', st.pos)) {
      const line = a.text.slice(st.pos, nl);
      if (/^\s*```/.test(line)) st.inFence = !st.inFence;
      // From raw tool-call markup on, wait for the whole reply: the markup is taken out then.
      if (!st.inFence && withoutLeaks(line) !== line) st.held = true;
      if (!st.held && !st.inFence && !/^\s*\|/.test(line)) st.cut = nl + 1;
      st.pos = nl + 1;
    }
    if (!st.cut) return;
    // Trailing blank lines wait, so the spacing is printed with the line that follows them.
    const part = a.text.slice(0, st.cut).replace(/\n(?:[ \t]*\n)+$/, '\n');
    if (!part.trim()) return;
    const s = this.streamed.get(name) ?? { printed: false, thought: '' };
    if (!s.printed) this.pushThought(name, a, s.thought.trim());
    this.pushPart(name, part, s.printed);
    s.printed = true;
    this.streamed.set(name, s);
    a.text = a.text.slice(part.length);
    st.pos -= part.length;
    st.cut -= part.length;
  }

  private pushPart(name: string, part: string, cont: boolean): void {
    const gap = cont && /^[ \t]*\n/.test(part);
    const text = part
      .replace(/^(?:[ \t]*\n)+/, '')
      .replace(/\n$/, '')
      .trimEnd();
    if (!text.trim()) return;
    this.push({
      kind: 'assistant',
      text,
      agent: name,
      ...(cont ? { cont: true } : {}),
      ...(gap ? { gap: true } : {}),
    });
  }
}

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;

/** Rebuild the on-screen transcript from stored messages (used by /resume and /tree). */
export function replayInto(store: UiStore, messages: Message[]): void {
  store.clear();
  const calls = new Map<string, { name: string; description: string }>();
  for (const m of messages) {
    for (const b of m.content) {
      if (b.type === 'thinking' && b.text.trim()) {
        store.push({ kind: 'thinking', agent: 'main', text: b.text.trim(), ms: 0 });
      } else if (b.type === 'text') {
        if (m.role === 'user') {
          // The goal's own messages are shown as the notices they were when they happened, in one line.
          if (b.text.startsWith(GOAL_TAG)) store.notice(oneLine(b.text).slice(0, 200), 'info');
          else if (!isHarnessNote(b.text)) store.user(b.text);
        } else {
          const text = withoutLeaks(b.text);
          if (text) store.push({ kind: 'assistant', text, agent: 'main' });
        }
      } else if (b.type === 'tool_use') {
        calls.set(b.id, { name: b.name, description: JSON.stringify(b.input).slice(0, 80) });
      } else if (b.type === 'tool_result') {
        const c = calls.get(b.toolUseId);
        const s = summarize(c?.name ?? 'tool', {
          content: b.content,
          ...(b.isError ? { isError: true } : {}),
        });
        store.push({
          kind: 'tool',
          agent: 'main',
          name: c?.name ?? 'tool',
          description: c?.description ?? '',
          status: b.isError ? 'error' : 'ok',
          summary: s.summary,
        });
      }
    }
  }
}
