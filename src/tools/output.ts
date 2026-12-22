/** What a command printed, made ready for the model: readable, within its limit, and never lost. */
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HEAD = 200_000;
const TAIL = 800_000;

/** Output as it arrives: the start and the end are kept, and the middle goes once there is too much of it. */
export class HeadTail {
  private head = '';
  private tail = '';
  private dropped = 0;

  constructor(
    private readonly maxHead = HEAD,
    private readonly maxTail = TAIL,
  ) {}

  add(s: string): void {
    const room = this.maxHead - this.head.length;
    if (room > 0) {
      this.head += s.slice(0, room);
      s = s.slice(room);
    }
    if (!s) return;
    this.tail += s;
    // Cut now and then rather than for every piece: each cut copies what is kept.
    if (this.tail.length > this.maxTail * 1.25) {
      this.dropped += this.tail.length - this.maxTail;
      this.tail = this.tail.slice(-this.maxTail);
    }
  }

  end(chars: number): string {
    return (this.tail.length >= chars ? this.tail : this.head + this.tail).slice(-chars);
  }

  text(): string {
    return this.dropped
      ? `${this.head}\n[… ${this.dropped} characters dropped …]\n${this.tail}`
      : this.head + this.tail;
  }
}

// Colours, cursor moves, window titles.
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

/** Output as it would end up on a screen: no colour codes, and a progress bar only in its last state. */
export function cleanOutput(text: string): string {
  const plain = text.includes('\x1b') ? text.replace(ANSI, '') : text;
  if (!plain.includes('\r')) return plain;
  return plain
    .replace(/\r+\n/g, '\n')
    .split('\n')
    .map((l) => (l.includes('\r') ? (l.split('\r').findLast((p) => p.trim()) ?? '') : l))
    .join('\n');
}

/** Inside the temporary folder the sandbox lets the file tools use, like the screenshots. */
export const OUTPUT_DIR = join(tmpdir(), 'nexusharness', 'output');
const KEEP = 20;
let counter = 0;

/**
 * Output that is too long for one result: its start (where the first error is) and its end (the summary), with the
 * whole of it in a file for `grep` and `read`.
 */
export function saveOutput(text: string, limit: number, dir = OUTPUT_DIR): string {
  let path: string | undefined;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    path = join(dir, `output-${stamp}-${process.pid}-${++counter}.txt`);
    writeFileSync(path, text, { mode: 0o600 });
    prune(dir);
  } catch {
    path = undefined; // a full or read-only disk: the shortened output still goes to the model
  }
  return shorten(text, limit, path);
}

/** The first third and the last two thirds of what fits, cut between lines. */
export function shorten(text: string, limit: number, path?: string): string {
  if (text.length <= limit) return text;
  const room = Math.max(200, limit - 200 - (path?.length ?? 0));
  let head = text.slice(0, Math.floor(room / 3));
  let tail = text.slice(-Math.floor((room * 2) / 3));
  // Whole lines, unless that would lose most of the piece (output that is one long line).
  const cut = head.lastIndexOf('\n');
  if (cut > head.length / 2) head = head.slice(0, cut);
  const nl = tail.indexOf('\n');
  if (nl !== -1 && nl < tail.length / 2) tail = tail.slice(nl + 1);
  const middle = text.slice(head.length, text.length - tail.length);
  const lines = middle.split('\n').length - 1;
  const what = lines > 1 ? `${lines} lines` : `${middle.length} characters`;
  return `${head}\n[… ${what} left out here${path ? `; the full output is in ${path} (grep or read it)` : ''} …]\n${tail}`;
}

function prune(dir: string): void {
  readdirSync(dir)
    .filter((f) => /^output-.*\.txt$/.test(f))
    .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t)
    .slice(KEEP)
    .forEach((x) => rmSync(join(dir, x.f), { force: true }));
}
