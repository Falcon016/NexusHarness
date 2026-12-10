/**
 * What the checker reads: the change since the task started. In a git repository that is the diff against a
 * snapshot taken when the task began (`git stash create` records the working tree without touching it), plus
 * files that are new since then. Elsewhere it is the files the agent's tools wrote, as they are now.
 */
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';

export interface Baseline {
  /** A commit holding the working tree as it was, or undefined outside git. */
  commit?: string;
  /** Untracked files that already existed. */
  untracked: string[];
  /**
   * The list of untracked files was too long to keep with the goal and is lost (the harness restarted): new
   * untracked files can't be told from old ones, so only those the tools wrote are read.
   */
  untrackedUnknown?: boolean;
}

/** The baseline as it is saved with the goal: a long untracked list is left out of every goal record. */
export function storable(b: Baseline, max = 500): Baseline {
  return b.untracked.length > max ? { ...b, untracked: [], untrackedUnknown: true } : b;
}

export interface Change {
  /** `git diff --stat`, or the list of written files. */
  stat: string;
  /** The diff (or the written files' contents), cut to the budget. */
  diff: string;
  /** Changes nothing between two checks: the same hash means no progress. */
  hash: string;
  empty: boolean;
}

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(
      'git',
      args,
      { cwd, maxBuffer: 32 * 1024 * 1024, timeout: 30_000, windowsHide: true },
      (err, out) => (err ? reject(err) : resolve(out)),
    ),
  );
}

export async function takeBaseline(cwd: string): Promise<Baseline> {
  try {
    await git(cwd, ['rev-parse', '--is-inside-work-tree']);
  } catch {
    return { untracked: [] };
  }
  try {
    const stash = (await git(cwd, ['stash', 'create'])).trim();
    const commit = stash || (await git(cwd, ['rev-parse', 'HEAD'])).trim();
    const untracked = (await git(cwd, ['ls-files', '--others', '--exclude-standard']))
      .split('\n')
      .filter(Boolean);
    return { commit, untracked };
  } catch {
    return { untracked: [] }; // a repository with no commits yet
  }
}

/**
 * The same, synchronously: taken the moment a goal is set, before its first turn can write anything. `git stash
 * create` writes a dangling commit object and leaves the working tree, the index and the stash list alone.
 */
export function takeBaselineSync(cwd: string): Baseline {
  const run = (args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 30_000,
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    });
  try {
    run(['rev-parse', '--is-inside-work-tree']);
  } catch {
    return { untracked: [] };
  }
  try {
    const commit = run(['stash', 'create']).trim() || run(['rev-parse', 'HEAD']).trim();
    const untracked = run(['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean);
    return { commit, untracked: untracked.slice(0, 20_000) };
  } catch {
    return { untracked: [] };
  }
}

/** Cut text to `max` characters, keeping the start and saying how much was left out. */
export function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n[… ${text.length - max} more characters left out]`;
}

export async function changeSince(
  cwd: string,
  base: Baseline,
  written: string[],
  budget: number,
): Promise<Change> {
  let stat = '';
  let diff = '';
  if (base.commit) {
    stat = (await git(cwd, ['diff', '--stat', base.commit]).catch(() => '')).trim();
    diff = await git(cwd, ['diff', '--no-color', '--unified=2', base.commit]).catch(() => '');
    const now = (await git(cwd, ['ls-files', '--others', '--exclude-standard']).catch(() => ''))
      .split('\n')
      .filter(Boolean);
    const before = new Set(base.untracked);
    const wrote = new Set(written.map((p) => (isAbsolute(p) ? relative(cwd, p) : p).replaceAll('\\', '/')));
    const added = now.filter((f) => (base.untrackedUnknown ? wrote.has(f) : !before.has(f)));
    for (const f of added) {
      stat += `\n ${f} (new file)`;
      diff += `\n--- /dev/null\n+++ b/${f}\n${fileHead(join(cwd, f))}`;
    }
  } else {
    const files = [...new Set(written)].map((p) => (isAbsolute(p) ? p : join(cwd, p)));
    stat = files.map((f) => ` ${relative(cwd, f)}`).join('\n');
    diff = files.map((f) => `+++ ${relative(cwd, f)}\n${fileHead(f)}`).join('\n');
  }
  const hash = createHash('sha256').update(diff).digest('hex');
  return { stat: stat.trim(), diff: cut(diff.trim(), budget), hash, empty: !diff.trim() };
}

function fileHead(path: string): string {
  try {
    if (!existsSync(path) || statSync(path).size > 2_000_000) return '(not shown)';
    const text = readFileSync(path, 'utf8');
    if (text.includes('\u0000')) return '(binary file)';
    return cut(text, 4000)
      .split('\n')
      .map((l) => `+${l}`)
      .join('\n');
  } catch {
    return '(unreadable)';
  }
}
