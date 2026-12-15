/**
 * Playtests: checks of a game (or any page) written once as files and run again after every change, by the
 * playtest tool, by `nexus playtest`, or as a /goal gate. A playtest opens a page, waits for it to be ready,
 * plays timed steps (the same as browser_play's) and checks JavaScript expressions on the game's state; it fails
 * on a failed check, a wait that never came true, or an error on the page. A failing test comes back with a grid
 * of frames recorded while it ran, so what went wrong can be seen.
 *
 * Each test runs in a clean context of a headless browser of its own: nothing saved by another test, an earlier
 * run or the user's own browsing changes the result. The browsers stay up between runs (PlaytestPool), and tests
 * run side by side when the machine has the cores for it.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import type { ImageData } from '../llm/types.js';
import { looksLocal } from './files.js';
import type { BrowserService } from './service.js';
import { stepSchema, stepsDuration, type Step } from './visual.js';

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
  /** Of `ms`, the holds and waits the test asks for: the rest is loading and the harness. */
  playMs: number;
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

/** How many tests run side by side: the setting, or by the machine's cores (one on a two-core laptop). */
export function workersFor(setting: number): number {
  if (setting > 0) return Math.min(8, setting);
  const cores = availableParallelism();
  return cores >= 8 ? 3 : cores >= 4 ? 2 : 1;
}

const pools = new Set<PlaytestPool>();

/** Close every pool (the runtime calls this when it shuts down). */
export async function closePlaytestPools(): Promise<void> {
  await Promise.allSettled([...pools].map((p) => p.close()));
}

/**
 * Headless browsers kept running between playtest runs: a session runs the playtests dozens of times, and
 * starting Chrome takes seconds (more on an old laptop) where a fresh context takes milliseconds. Each test still
 * gets a clean context (no storage, cookies or cache), so keeping the browser changes no result. One browser per
 * worker, so tests can run side by side. Closed after a few idle minutes, to give the memory back.
 */
export class PlaytestPool {
  private lanes: BrowserService[] = [];
  private timer: NodeJS.Timeout | undefined;
  /** Tests that failed in the last run, as "file › name": what `failed: true` runs again. */
  lastFailed = new Set<string>();

  constructor(
    private base: BrowserService,
    readonly workers: number,
    private idleMs = 5 * 60_000,
  ) {
    pools.add(this);
  }

  lane(i: number): BrowserService {
    this.lanes[i] ??= this.base.isolated();
    return this.lanes[i];
  }

  /** In use: hold off closing. */
  busy(): void {
    clearTimeout(this.timer);
  }

  /** Done for now: close after `idleMs` unless used again. */
  idle(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.close(), this.idleMs);
    this.timer.unref?.();
  }

  async close(): Promise<void> {
    clearTimeout(this.timer);
    const lanes = this.lanes;
    this.lanes = [];
    await Promise.allSettled(lanes.map((l) => l?.close()));
  }
}

interface Job {
  file: string;
  name: string;
  test?: Playtest;
  /** A file that could not be read: one failed result. */
  error?: string;
}

export const testKey = (file: string, name: string) => `${file} › ${name}`;

/**
 * Run the tests in `files` on the pool's browsers, up to `pool.workers` side by side, each in a clean context.
 * `only` picks tests by file and name. Results come back in file order; `onResult` hears them as they finish.
 */
export async function runPlaytests(
  files: string[],
  opts: {
    cwd: string;
    pool: PlaytestPool;
    /** The sandbox's read check, for the project files the pages load. */
    check: (path: string) => string;
    frames?: number;
    signal?: AbortSignal;
    only?: (file: string, name: string) => boolean;
    onResult?: (r: PlaytestResult) => void;
  },
): Promise<PlaytestResult[]> {
  const jobs: Job[] = [];
  for (const file of files) {
    // Forward slashes on every system: the report names files the way the project's docs and tests do.
    const rel = (relative(opts.cwd, file) || basename(file)).split(sep).join('/');
    const parsed = readPlaytests(opts.check(file));
    if ('error' in parsed) jobs.push({ file: rel, name: '(file)', error: parsed.error });
    else
      for (const [i, test] of parsed.tests.entries()) {
        const name = test.name ?? `test ${i + 1}`;
        if (!opts.only || opts.only(rel, name)) jobs.push({ file: rel, name, test });
      }
  }
  const results: (PlaytestResult | undefined)[] = new Array(jobs.length);
  // A page whose `ready` never came true in one test won't in the next: those fail at once, with the same reason,
  // rather than each waiting out its own timeout (twenty tests on a renamed hook would take minutes).
  const notReady = new Map<string, string>();
  let next = 0;
  const pool = opts.pool;
  pool.busy();
  const worker = async (lane: number) => {
    while (next < jobs.length && !opts.signal?.aborted) {
      const k = next++;
      const job = jobs[k]!;
      const key = job.test?.ready ? `${job.test.url.split(/[?#]/)[0]} ${job.test.ready}` : undefined;
      const known = key ? notReady.get(key) : undefined;
      const failed = (why: string): PlaytestResult => ({
        file: job.file,
        name: job.name,
        ok: false,
        ms: 0,
        playMs: 0,
        failures: [why],
        log: [],
        errors: [],
      });
      const r = !job.test
        ? failed(job.error!)
        : known
          ? failed(known)
          : await runOne(pool.lane(lane), job.file, job.name, job.test, opts);
      const first = r.failures[0];
      if (key && !known && first?.startsWith(`until ${job.test!.ready}:`))
        notReady.set(key, `not run: the page was never ready in "${job.name}" (${first})`);
      results[k] = r;
      opts.onResult?.(r);
    }
  };
  try {
    const n = Math.max(1, Math.min(pool.workers, jobs.filter((j) => j.test).length));
    await Promise.all(Array.from({ length: n }, (_, i) => worker(i)));
  } finally {
    pool.idle();
  }
  const done = results.filter((r): r is PlaytestResult => !!r);
  // Remember what failed, for `failed: true`; a run of a few tests only updates those.
  for (const r of done) {
    const key = testKey(r.file, r.name);
    if (r.ok) pool.lastFailed.delete(key);
    else pool.lastFailed.add(key);
  }
  return done;
}

async function runOne(
  svc: BrowserService,
  file: string,
  name: string,
  t: Playtest,
  opts: { cwd: string; check: (path: string) => string; frames?: number; signal?: AbortSignal },
): Promise<PlaytestResult> {
  const started = Date.now();
  const failures: string[] = [];
  let log: string[] = [];
  let errors: string[] = [];
  let sheet: ImageData | undefined;
  const steps: Step[] = [...(t.ready ? [{ until: t.ready, ms: t.readyMs ?? 10_000 }] : []), ...t.steps];
  try {
    // A clean context for every test: nothing another test (or an earlier run) saved is there.
    await svc.freshContext();
    await svc.setViewport(t.size ?? [1280, 720]);
    const files = svc.localFiles(opts.cwd, opts.check);
    // Only loaded: a playtest needs no snapshot or screenshot of the page as it opens.
    const opened = await svc.navigate(looksLocal(t.url) ? await files.urlFor(t.url) : t.url, { look: false });
    // Errors while the page loaded count too: a missing sprite is a bug.
    const loadErrors = opened.errors ?? [];
    const played = await svc.play(steps, opts.frames ?? 9, {
      stopOnFailure: true,
      includeEarlier: true,
      light: true,
      // Frames only for a test that failed: a passing one is a line in the report.
      pictures: (o, errs) =>
        o.failures.length > 0 || ((loadErrors.length > 0 || errs.length > 0) && !t.allowErrors),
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
  } finally {
    // Close the game: a browser kept warm for the next run must not keep it animating meanwhile.
    await svc.endContext().catch(() => undefined);
  }
  return {
    file,
    name,
    ok: !failures.length,
    ms: Date.now() - started,
    playMs: stepsDuration(steps.filter((s) => s.until === undefined)),
    failures,
    log,
    errors,
    ...(sheet ? { sheet } : {}),
  };
}

/** The report, as text: a summary line, then each test; the failed ones with why, their steps and errors. */
export function formatPlaytests(
  results: PlaytestResult[],
  /** How page errors are shown: the tool marks them as page content (untrusted). */
  wrapErrors: (text: string) => string = (t) => t,
  /** How long the run took, and how many tests ran at once. */
  run?: { wallMs: number; workers: number },
): string {
  const failed = results.filter((r) => !r.ok);
  const play = (results.reduce((a, r) => a + r.playMs, 0) / 1000).toFixed(1);
  const took = run
    ? `${(run.wallMs / 1000).toFixed(1)}s; the tests' own holds and waits: ${play}s${run.workers > 1 ? `; up to ${run.workers} at a time` : ''}`
    : `${(results.reduce((a, r) => a + r.ms, 0) / 1000).toFixed(1)}s`;
  const lines = [
    failed.length
      ? `Playtests: ${failed.length} failed, ${results.length - failed.length} passed (${took})`
      : `Playtests: all ${results.length} passed (${took})`,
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
