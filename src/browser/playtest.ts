/**
 * Playtests: checks of a game (or any page) written once as files and run again after every change, by the
 * playtest tool, by `nexus playtest`, or as a /goal gate. A playtest opens a page, waits for it to be ready,
 * plays timed steps (the same as browser_play's) and checks JavaScript expressions on the game's state; it fails
 * on a failed check, a wait that never came true, or an error on the page. A failing test comes back with a grid
 * of frames recorded while it ran, so what went wrong can be seen.
 *
 * Each run uses a headless browser of its own with a fresh profile: nothing saved by an earlier run (or the
 * user's own browsing) changes the result.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import type { ImageData } from '../llm/types.js';
import { looksLocal } from './files.js';
import type { BrowserService } from './service.js';
import { stepSchema, type Step } from './visual.js';

export const PLAYTEST_SUFFIX = '.playtest.json';

export const playtestSchema = z
  .object({
    name: z.string().min(1).max(120).optional(),
    /** A file in the project (relative to the project folder, a query allowed: "game/index.html?level=2"), or a URL. */
    url: z.string().min(1),
    /** The page's size in CSS pixels. */
    size: z.tuple([z.number().int().min(200).max(3840), z.number().int().min(200).max(2160)]).optional(),
    /** An expression that is true once the game can be played (default: the page has loaded). */
    ready: z.string().min(1).optional(),
    readyMs: z.number().int().min(100).max(60_000).optional(),
    steps: z.array(stepSchema).min(1).max(200),
    /** Errors on the page fail the test unless this is true. */
    allowErrors: z.boolean().optional(),
  })
  .strict();
export type Playtest = z.infer<typeof playtestSchema>;

/** A file holds one test, a list of them, or {"tests": [...]}: the shape picks the schema, so errors are precise. */
const listSchema = z.array(playtestSchema).min(1);
const testsSchema = z.object({ tests: listSchema }).strict();

export interface PlaytestResult {
  file: string;
  name: string;
  ok: boolean;
  ms: number;
  failures: string[];
  log: string[];
  errors: string[];
  /** Frames from the run, for a failed test. */
  sheet?: ImageData;
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', 'target']);

/** Playtest files under `paths` (files, or folders searched for *.playtest.json), relative to `cwd`. */
export function findPlaytests(cwd: string, paths: string[]): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names.sort()) {
      if (n.startsWith('.') || SKIP_DIRS.has(n)) continue;
      const p = join(dir, n);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (depth < 8) walk(p, depth + 1);
      } else if (n.endsWith(PLAYTEST_SUFFIX)) out.push(p);
    }
  };
  for (const p of paths.length ? paths : ['.']) {
    const abs = resolve(cwd, p);
    let st;
    try {
      st = statSync(abs);
    } catch {
      throw new Error(`No such file or folder: ${p}`);
    }
    if (st.isDirectory()) walk(abs, 0);
    else out.push(abs);
  }
  return [...new Set(out)];
}

/** Read a playtest file; a file that does not parse is one failed test that says why. */
export function readPlaytests(path: string): { tests: Playtest[] } | { error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    return { error: `not valid JSON: ${(e as Error).message}` };
  }
  const shape = Array.isArray(raw)
    ? listSchema
    : raw && typeof raw === 'object' && 'tests' in raw
      ? testsSchema
      : playtestSchema;
  const r = shape.safeParse(raw);
  if (!r.success)
    return {
      error: r.error.issues
        .slice(0, 4)
        .map((i) => `${i.path.join('.') || '(file)'}: ${i.message}`)
        .join('; '),
    };
  const d = r.data;
  return { tests: Array.isArray(d) ? d : 'tests' in d ? d.tests : [d] };
}

/** Run every test in `files`, in order, in a browser of its own (see BrowserService.isolated). */
export async function runPlaytests(
  files: string[],
  opts: {
    cwd: string;
    browser: BrowserService;
    /** The sandbox's read check, for the project files the pages load. */
    check: (path: string) => string;
    frames?: number;
    signal?: AbortSignal;
    onResult?: (r: PlaytestResult) => void;
  },
): Promise<PlaytestResult[]> {
  const results: PlaytestResult[] = [];
  const add = (r: PlaytestResult) => {
    results.push(r);
    opts.onResult?.(r);
  };
  const profile = mkdtempSync(join(tmpdir(), 'nexus-playtest-'));
  const svc = opts.browser.isolated(profile);
  try {
    const files_ = svc.localFiles(opts.cwd, opts.check);
    for (const file of files) {
      // Forward slashes on every system: the report names files the way the project's docs and tests do.
      const rel = (relative(opts.cwd, file) || basename(file)).split(sep).join('/');
      const parsed = readPlaytests(opts.check(file));
      if ('error' in parsed) {
        add({ file: rel, name: '(file)', ok: false, ms: 0, failures: [parsed.error], log: [], errors: [] });
        continue;
      }
      for (const [i, t] of parsed.tests.entries()) {
        if (opts.signal?.aborted) return results;
        const name = t.name ?? `test ${i + 1}`;
        const started = Date.now();
        const failures: string[] = [];
        let log: string[] = [];
        let errors: string[] = [];
        let sheet: ImageData | undefined;
        try {
          await svc.setViewport(t.size ?? [1280, 720]);
          const opened = await svc.navigate(looksLocal(t.url) ? await files_.urlFor(t.url) : t.url);
          const steps: Step[] = [
            ...(t.ready ? [{ until: t.ready, ms: t.readyMs ?? 10_000 }] : []),
            ...t.steps,
          ];
          // Errors while the page loaded count too: a missing sprite is a bug.
          const loadErrors = opened.errors ?? [];
          const played = await svc.play(steps, opts.frames ?? 9, {
            stopOnFailure: true,
            includeEarlier: true,
            ...(opts.signal ? { signal: opts.signal } : {}),
          });
          log = played.outcome.log;
          errors = [...loadErrors, ...played.errors];
          failures.push(...played.outcome.failures);
          if (errors.length && !t.allowErrors)
            failures.push(
              `${errors.length} error${errors.length === 1 ? '' : 's'} on the page (allowErrors is off)`,
            );
          if (failures.length) sheet = played.images?.[0];
        } catch (e) {
          failures.push((e as Error).message.split('\n')[0]!);
        }
        add({
          file: rel,
          name,
          ok: !failures.length,
          ms: Date.now() - started,
          failures,
          log,
          errors,
          ...(sheet ? { sheet } : {}),
        });
      }
    }
  } finally {
    await svc.close();
    rmSync(profile, { recursive: true, force: true });
  }
  return results;
}

/** The report, as text: a summary line, then each test; the failed ones with why, their steps and errors. */
export function formatPlaytests(
  results: PlaytestResult[],
  /** How page errors are shown: the tool marks them as page content (untrusted). */
  wrapErrors: (text: string) => string = (t) => t,
): string {
  const failed = results.filter((r) => !r.ok);
  const secs = (results.reduce((a, r) => a + r.ms, 0) / 1000).toFixed(1);
  const lines = [
    failed.length
      ? `Playtests: ${failed.length} failed, ${results.length - failed.length} passed (${secs}s)`
      : `Playtests: all ${results.length} passed (${secs}s)`,
  ];
  for (const r of results) {
    lines.push(`${r.ok ? '✓' : '✗'} ${r.file} › ${r.name} (${(r.ms / 1000).toFixed(1)}s)`);
    if (r.ok) continue;
    for (const f of r.failures) lines.push(`    ✗ ${f}`);
    if (r.errors.length)
      lines.push(
        wrapErrors(
          r.errors
            .slice(0, 8)
            .map((e) => `    ! ${e}`)
            .join('\n'),
        ),
      );
    if (r.log.length) lines.push(`    steps: ${r.log.join(' | ')}`);
  }
  return lines.join('\n');
}
