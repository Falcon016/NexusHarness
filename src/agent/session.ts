import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { ContentBlock, Message } from '../llm/types.js';
import type { GoalState } from './goal.js';
import { SUMMARY_NOTE } from './notes.js';
import { sortableId } from '../util/id.js';

export type Entry =
  | { type: 'message'; id: string; parentId: string | null; ts: number; message: Message; agentId?: string }
  | {
      type: 'compaction';
      id: string;
      parentId: string | null;
      ts: number;
      summary: string;
      firstKeptId: string;
    }
  | { type: 'label'; id: string; parentId: string | null; ts: number; label: string };

interface Header {
  type: 'session';
  version: 1;
  id: string;
  cwd: string;
  ts: number;
  parent?: string;
}

export interface SessionSummary {
  id: string;
  file: string;
  cwd: string;
  ts: number;
  updated: number;
  preview: string;
}

/**
 * A conversation stored as a tree (like pi): every entry points at its parent, so you can
 * return to any earlier point and branch without losing the original path. Persisted as JSONL.
 */
export class Session {
  readonly id: string;
  private entries = new Map<string, Entry>();
  private order: string[] = [];
  private leafId: string | null = null;
  private needsNewline = false;
  /** The session's goal (/goal). Saved as its own record, outside the message tree: setting it moves no leaf. */
  private goalState: GoalState | undefined;

  private constructor(
    readonly cwd: string,
    private file: string | undefined,
    id: string,
    readonly createdAt: number,
  ) {
    this.id = id;
  }

  /** Where this session is saved (undefined for in-memory sessions). */
  get filePath(): string | undefined {
    return this.file;
  }

  static create(cwd: string, dir?: string): Session {
    const id = sortableId();
    const ts = Date.now();
    const file = dir ? join(dir, `${id}.jsonl`) : undefined;
    const s = new Session(cwd, file, id, ts);
    if (file) {
      mkdirSync(dir!, { recursive: true });
      const header: Header = { type: 'session', version: 1, id, cwd, ts };
      appendFileSync(file, JSON.stringify(header) + '\n');
    }
    return s;
  }

  /** Open a session at a fixed path, creating it if it does not exist yet (used by swarm members). */
  static open(file: string, cwd: string): Session {
    if (existsSync(file)) return Session.load(file);
    const id = sortableId();
    mkdirSync(dirname(file), { recursive: true });
    const header: Header = { type: 'session', version: 1, id, cwd, ts: Date.now() };
    appendFileSync(file, JSON.stringify(header) + '\n');
    return new Session(cwd, file, id, header.ts);
  }

  static load(file: string): Session {
    const raw = readFileSync(file, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    const header = JSON.parse(lines[0] ?? '{}') as Header;
    if (header.type !== 'session') throw new Error(`${file} is not a NexusHarness session file`);
    const s = new Session(header.cwd, file, header.id, header.ts);
    s.needsNewline = !raw.endsWith('\n');
    for (const line of lines.slice(1)) {
      try {
        const e = JSON.parse(line) as
          Entry | { type: 'leaf'; id: string | null } | { type: 'goal'; goal: GoalState | null };
        if (e.type === 'leaf') s.leafId = e.id;
        else if (e.type === 'goal') s.goalState = e.goal ?? undefined;
        else {
          s.entries.set(e.id, e);
          s.order.push(e.id);
          s.leafId = e.id;
        }
      } catch {
        /* skip a torn trailing line from a crash */
      }
    }
    return s;
  }

  /**
   * Saved sessions in `dir`, newest first. Only the start of each file is read (the header and the first
   * prompt), so listing stays quick however long the conversations are.
   */
  static list(dir: string): SessionSummary[] {
    if (!existsSync(dir)) return [];
    const out: SessionSummary[] = [];
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.jsonl')) continue;
      const file = join(dir, f);
      try {
        const lines = readHead(file).split('\n');
        const header = JSON.parse(lines[0] ?? '{}') as Partial<Header>;
        if (header.type !== 'session') continue;
        let preview: string | undefined;
        for (const line of lines.slice(1)) {
          if (!line.includes('"role":"user"')) continue;
          try {
            const e = JSON.parse(line) as Entry;
            const t = e.type === 'message' ? e.message.content.find((b) => b.type === 'text') : undefined;
            if (t?.type === 'text' && t.text.trim()) {
              preview = t.text;
              break;
            }
          } catch {
            /* a line cut where the read stopped */
          }
        }
        if (preview === undefined && statSync(file).size > 64 * 1024) {
          // The first prompt is longer than the part read (a big paste): read the whole file this once.
          const first = Session.load(file)
            .path()
            .find((e) => e.type === 'message' && e.message.role === 'user');
          const t =
            first?.type === 'message' ? first.message.content.find((b) => b.type === 'text') : undefined;
          if (t?.type === 'text') preview = t.text;
        }
        out.push({
          id: header.id ?? f.slice(0, -6),
          file,
          cwd: header.cwd ?? '',
          ts: header.ts ?? 0,
          updated: statSync(file).mtimeMs,
          preview: preview ? preview.replace(/\s+/g, ' ').trim().slice(0, 80) : '(empty)',
        });
      } catch {
        /* ignore unreadable files */
      }
    }
    return out.sort((a, b) => b.updated - a.updated);
  }

  private write(obj: unknown): void {
    if (!this.file) return;
    const record = JSON.stringify(obj) + '\n';
    try {
      appendFileSync(this.file, this.needsNewline ? '\n' + record : record);
      this.needsNewline = false;
    } catch (err) {
      // A short write can leave a partial line. Keep a retry on its own line.
      this.needsNewline = true;
      throw err;
    }
  }

  private add(e: Entry): Entry {
    this.write(e);
    this.entries.set(e.id, e);
    this.order.push(e.id);
    this.leafId = e.id;
    return e;
  }

  get goal(): GoalState | undefined {
    return this.goalState;
  }

  /** Set, update or clear (undefined) the session's goal. The last record in the file wins on load. */
  setGoal(goal: GoalState | undefined): void {
    this.goalState = goal ? { ...goal, gates: [...goal.gates] } : undefined;
    this.write({ type: 'goal', goal: this.goalState ?? null });
  }

  get leaf(): string | null {
    return this.leafId;
  }

  append(message: Message, agentId?: string): string {
    const id = sortableId();
    this.add({
      type: 'message',
      id,
      parentId: this.leafId,
      ts: Date.now(),
      message,
      ...(agentId ? { agentId } : {}),
    });
    return id;
  }

  appendCompaction(summary: string, firstKeptId: string): void {
    this.add({
      type: 'compaction',
      id: sortableId(),
      parentId: this.leafId,
      ts: Date.now(),
      summary,
      firstKeptId,
    });
  }

  /** The latest compaction on the current branch, if there has been one. */
  get compactionId(): string | undefined {
    for (const e of this.ancestors()) if (e.type === 'compaction') return e.id;
    return undefined;
  }

  /** Move the leaf to an earlier entry; the next append starts a new branch from there. */
  branchTo(entryId: string | null): void {
    if (entryId !== null && !this.entries.has(entryId)) throw new Error(`No such entry ${entryId}`);
    this.write({ type: 'leaf', id: entryId });
    this.leafId = entryId;
  }

  /** Entries from the root to the current leaf. */
  path(): Entry[] {
    return [...this.ancestors()].reverse();
  }

  private *ancestors(): Generator<Entry> {
    let cur = this.leafId;
    let count = 0;
    while (cur) {
      const e = this.entries.get(cur);
      if (!e) break;
      if (++count > this.entries.size) throw new Error('Cyclic parent links in session history');
      yield e;
      cur = e.parentId;
    }
  }

  /** Branch points: entries that have more than one child. */
  childrenOf(id: string | null): Entry[] {
    return this.order.map((i) => this.entries.get(i)!).filter((e) => e.parentId === id);
  }

  /** User-message entries on the current path, for /tree style navigation. */
  userTurns(): { id: string; text: string }[] {
    return this.path().flatMap((e) => {
      if (e.type !== 'message' || e.message.role !== 'user') return [];
      const t = e.message.content.find((b) => b.type === 'text');
      return t && t.type === 'text' ? [{ id: e.id, text: t.text }] : [];
    });
  }

  /** The conversation to send to the model: compaction summary + kept tail. */
  messages(): Message[] {
    const messages: Message[] = [];
    let comp: Extract<Entry, { type: 'compaction' }> | undefined;
    for (const entry of this.ancestors()) {
      if (entry.type === 'message') messages.push(entry.message);
      if (!comp && entry.type === 'compaction') comp = entry;
      if (entry.id === comp?.firstKeptId) break;
    }
    if (!comp) return messages.reverse();
    const summary: Message = {
      role: 'user',
      content: [
        {
          type: 'text',
          // Sent as a user message, so say plainly that it is background: small models otherwise take the goal it
          // restates for a fresh request and start the finished work over.
          text:
            `${SUMMARY_NOTE}. Background only, not a new request.]\n${comp.summary}\n` +
            '[End of summary. Work it lists as done is finished; do not redo it. Continue from the messages below.]',
        },
      ],
    };
    messages.push(summary);
    return messages.reverse();
  }

  /** Raw message entries on the current path (ids needed to choose a compaction cut). */
  messageEntries(): Extract<Entry, { type: 'message' }>[] {
    return this.path().filter((e): e is Extract<Entry, { type: 'message' }> => e.type === 'message');
  }
}

/** The first 64 KB of a file. */
function readHead(file: string, bytes = 64 * 1024): string {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

export function isToolResultOnly(content: ContentBlock[]): boolean {
  return content.length > 0 && content.every((b) => b.type === 'tool_result');
}

export function sessionDir(dataDir: string, projectKey: string): string {
  return join(dataDir, 'sessions', projectKey);
}
