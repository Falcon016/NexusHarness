/**
 * Seeing what a page does over time, for games and other pages drawn on a canvas: timed input (keys held, clicks
 * at a point in the screenshot), a recording of the frames while it runs, laid out as one numbered grid (a
 * "contact sheet": motion at the cost of about one screenshot), and the page's errors since the last look.
 */
import type { CDPSession, Page } from 'playwright-core';
import { z } from 'zod';
import type { ImageData } from '../llm/types.js';
import { redact } from '../util/redact.js';

// ---- steps ------------------------------------------------------------------------------------------------

// Kept bare: this schema goes to the model with every request, and the tool's description explains it once.
/** [x, y] in the screenshot's pixels. */
const point = z.array(z.number()).length(2) as unknown as z.ZodType<[number, number]>;
/** A key name: "ArrowRight", "Space", "a", "Shift". */
const key = z.string().min(1);

/** One timed input. Coordinates are in the pixels of the screenshots the model sees. */
/** The keys that name what a step does: each step has exactly one. */
const ACTIONS = [
  'press',
  'hold',
  'wait',
  'click',
  'move',
  'drag',
  'type',
  'until',
  'expect',
  'screenshot',
] as const;

/**
 * One timed input. Coordinates are in the pixels of the screenshots the model sees. One flat object rather than a
 * union of ten: the same checks, at a third of the size in every request's tool list.
 */
export const stepSchema = z
  .object({
    press: key.optional(),
    times: z.number().int().min(1).max(50).optional(),
    hold: z.union([key, z.array(key).min(1).max(4)]).optional(),
    wait: z.number().int().min(0).max(30_000).optional(),
    click: point.optional(),
    button: z.enum(['left', 'right', 'middle']).optional(),
    double: z.boolean().optional(),
    move: point.optional(),
    drag: (z.array(point).length(2) as unknown as z.ZodType<[[number, number], [number, number]]>).optional(),
    type: z.string().min(1).max(500).optional(),
    until: z.string().min(1).optional(),
    expect: z.string().min(1).optional(),
    message: z.string().optional(),
    screenshot: z.string().min(1).max(60).optional(),
    ms: z.number().int().min(0).max(30_000).optional(),
  })
  .strict()
  .superRefine((s, ctx) => {
    const set = ACTIONS.filter((a) => s[a] !== undefined);
    if (set.length !== 1)
      ctx.addIssue({
        code: 'custom',
        message: set.length
          ? `A step does one thing; this one has ${set.join(' and ')}`
          : `A step needs one of: ${ACTIONS.join(', ')}`,
      });
    else if (s.hold !== undefined && s.ms === undefined)
      ctx.addIssue({ code: 'custom', message: 'A hold needs ms: how long to hold' });
    else if (s.hold !== undefined && s.ms! > 10_000)
      ctx.addIssue({ code: 'custom', message: 'A hold is at most 10000 ms' });
    else if (s.drag !== undefined && s.ms !== undefined && s.ms > 5000)
      ctx.addIssue({ code: 'custom', message: 'A drag takes at most 5000 ms' });
  });
export type Step = z.infer<typeof stepSchema>;

/** How long the steps take at least, from their holds and waits: the play is real time. */
export function stepsDuration(steps: Step[]): number {
  let ms = 0;
  for (const s of steps) {
    if (s.hold !== undefined) ms += s.ms ?? 0;
    else if (s.wait !== undefined) ms += s.wait;
    else if (s.drag !== undefined) ms += s.ms ?? 200;
  }
  return ms;
}
export const MAX_PLAY_MS = 60_000;

/** A key as people write it: " " is Space. */
const keyName = (k: string) => (k === ' ' ? 'Space' : k);

export function describeStep(s: Step): string {
  if (s.press !== undefined)
    return `press ${keyName(s.press)}${s.times && s.times > 1 ? ` ×${s.times}` : ''}`;
  if (s.hold !== undefined) return `hold ${[s.hold].flat().map(keyName).join('+')} ${s.ms}ms`;
  if (s.wait !== undefined) return `wait ${s.wait}ms`;
  if (s.click !== undefined)
    return `${s.double ? 'double-' : ''}${s.button && s.button !== 'left' ? `${s.button}-` : ''}click ${s.click.join(',')}`;
  if (s.move !== undefined) return `move to ${s.move.join(',')}`;
  if (s.drag !== undefined) return `drag ${s.drag[0].join(',')} → ${s.drag[1].join(',')}`;
  if (s.type !== undefined) return `type "${s.type.length > 30 ? `${s.type.slice(0, 30)}…` : s.type}"`;
  if (s.until !== undefined) return `until ${s.until}`;
  if (s.expect !== undefined) return `expect ${s.expect}`;
  return `screenshot "${s.screenshot}"`;
}

export interface StepOutcome {
  /** Seconds from the start, and what happened. */
  log: string[];
  /** Expectations and waits that failed. */
  failures: string[];
  /** When each step started, ms from the start: labels the frames. */
  marks: { t: number; label: string }[];
  shots: { name: string; image: ImageData }[];
}

/**
 * Run steps in real time. `toCss` turns screenshot pixels into the page's; `evaluate` runs an expression in the
 * page; `shot` takes a screenshot. A failed expectation is recorded and the steps go on (a playtest stops at the
 * first, see playtest.ts, through `stopOnFailure`).
 */
export async function runSteps(
  page: Page,
  steps: Step[],
  io: {
    toCss: (p: [number, number]) => Promise<[number, number]>;
    evaluate: (expr: string) => Promise<unknown>;
    shot: () => Promise<ImageData>;
    stopOnFailure?: boolean;
    signal?: AbortSignal;
  },
): Promise<StepOutcome> {
  const out: StepOutcome = { log: [], failures: [], marks: [], shots: [] };
  const t0 = Date.now();
  const at = () => `${((Date.now() - t0) / 1000).toFixed(2)}s`;
  const truthy = async (expr: string): Promise<{ ok: boolean; error?: string }> => {
    try {
      return { ok: !!(await io.evaluate(expr)) };
    } catch (e) {
      return { ok: false, error: firstLine(e) };
    }
  };
  for (const s of steps) {
    if (io.signal?.aborted) {
      out.log.push(`${at()} stopped`);
      break;
    }
    const label = describeStep(s);
    out.marks.push({ t: Date.now() - t0, label });
    const when = at();
    if (s.press !== undefined)
      for (let i = 0; i < (s.times ?? 1); i++) await page.keyboard.press(s.press, { delay: 30 });
    else if (s.hold !== undefined) {
      const keys = [s.hold].flat();
      for (const k of keys) await page.keyboard.down(k);
      try {
        await page.waitForTimeout(s.ms ?? 0);
      } finally {
        for (const k of [...keys].reverse()) await page.keyboard.up(k);
      }
    } else if (s.wait !== undefined) await page.waitForTimeout(s.wait);
    else if (s.click !== undefined) {
      const [x, y] = await io.toCss(s.click);
      await page.mouse.click(x, y, { button: s.button ?? 'left', clickCount: s.double ? 2 : 1 });
    } else if (s.move !== undefined) {
      const [x, y] = await io.toCss(s.move);
      await page.mouse.move(x, y, { steps: 5 });
    } else if (s.drag !== undefined) {
      const [a, b] = [await io.toCss(s.drag[0]), await io.toCss(s.drag[1])];
      const ms = s.ms ?? 200;
      const n = Math.max(2, Math.round(ms / 16));
      await page.mouse.move(a[0], a[1]);
      await page.mouse.down();
      for (let i = 1; i <= n; i++) {
        await page.mouse.move(a[0] + ((b[0] - a[0]) * i) / n, a[1] + ((b[1] - a[1]) * i) / n);
        await page.waitForTimeout(ms / n);
      }
      await page.mouse.up();
    } else if (s.type !== undefined) await page.keyboard.type(s.type, { delay: 20 });
    else if (s.until !== undefined) {
      const limit = s.ms ?? 5000;
      const start = Date.now();
      let r = await truthy(s.until);
      while (!r.ok && !r.error && Date.now() - start < limit) {
        await page.waitForTimeout(50);
        r = await truthy(s.until);
      }
      if (!r.ok) {
        const why = r.error ? `threw ${r.error}` : `still false after ${limit}ms`;
        out.failures.push(`until ${s.until}: ${why}`);
        out.log.push(`${when} ${label}: FAILED (${why})`);
        if (io.stopOnFailure) break;
        continue;
      }
      out.log.push(`${when} ${label}: after ${Date.now() - start}ms`);
      continue;
    } else if (s.expect !== undefined) {
      const r = await truthy(s.expect);
      if (!r.ok) {
        const why = r.error ? `threw ${r.error}` : 'false';
        out.failures.push(`${s.message ? `${s.message} — ` : ''}expect ${s.expect}: ${why}`);
        out.log.push(`${when} ${label}: FAILED (${why})`);
        if (io.stopOnFailure) break;
      } else out.log.push(`${when} ${label}: passed`);
      continue;
    } else if (s.screenshot !== undefined) {
      out.shots.push({ name: s.screenshot, image: await io.shot() });
    }
    out.log.push(`${when} ${label}`);
  }
  return out;
}

const firstLine = (e: unknown) => (e instanceof Error ? e.message : String(e)).split('\n')[0]!.slice(0, 300);

// ---- recording --------------------------------------------------------------------------------------------

export interface Frame {
  data: string;
  /** ms from the start of the recording. */
  t: number;
}

/** Frames as Chrome paints them (its screencast), from start() to stop(). Only Chromium can do this. */
export class Recorder {
  private frames: Frame[] = [];
  private t0 = Date.now();
  private constructor(private cdp: CDPSession) {}

  static async start(page: Page, maxWidth: number, maxHeight: number): Promise<Recorder> {
    const cdp = await page.context().newCDPSession(page);
    const r = new Recorder(cdp);
    cdp.on('Page.screencastFrame', (f: { data: string; sessionId: number }) => {
      // Keep at most ~2 minutes at 60 fps; past that the oldest go (a play is at most a minute).
      if (r.frames.length >= 7200) r.frames.shift();
      r.frames.push({ data: f.data, t: Date.now() - r.t0 });
      cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
    });
    await cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: 85,
      maxWidth,
      maxHeight,
      everyNthFrame: 1,
    });
    return r;
  }

  /** Stop, and return the frames, with `last` (a capture taken now) as the final one. */
  async stop(last?: string): Promise<Frame[]> {
    await this.cdp.send('Page.stopScreencast').catch(() => {});
    await this.cdp.detach().catch(() => {});
    if (last) this.frames.push({ data: last, t: Date.now() - this.t0 });
    return this.frames;
  }
}

/**
 * Pick `n` frames evenly over the recording: for each moment, the frame that was on screen then (the latest one
 * painted at or before it). A page that did not change has few frames; the same one may then stand for several
 * moments, which is what the screen showed.
 */
export function pickFrames(frames: Frame[], n: number): Frame[] {
  if (!frames.length) return [];
  const end = frames.at(-1)!.t;
  if (n <= 1 || end <= 0) return [frames.at(-1)!];
  const out: Frame[] = [];
  for (let k = 0; k < n; k++) {
    const at = (end * k) / (n - 1);
    let f = frames[0]!;
    for (const x of frames) {
      if (x.t <= at) f = x;
      else break;
    }
    out.push({ data: f.data, t: Math.round(at) });
  }
  return out;
}

/** The step running at `t` (ms), for a frame's label. */
export function stepAt(marks: { t: number; label: string }[], t: number): string {
  let label = '';
  for (const m of marks) if (m.t <= t) label = m.label;
  return label;
}

/** Grid layout for n tiles: as square as it gets, at most 4 across. */
export function gridFor(n: number): { cols: number; rows: number } {
  const cols = n <= 1 ? 1 : n <= 4 ? 2 : n <= 9 ? 3 : 4;
  return { cols, rows: Math.ceil(n / cols) };
}

/** Composes the grid in the page itself (OffscreenCanvas): no image library needed, and it is a Chromium page. */
const COMPOSE = `async ({ frames, labels, cols, width, crop }) => {
  const bmps = await Promise.all(frames.map((b64) => {
    const bin = atob(b64); const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
  }));
  // Each frame with its label in a strip under it, never over the picture (a score or a health bar is often in a
  // corner, just where a label would go).
  const pad = 4, strip = 18, rows = Math.ceil(bmps.length / cols);
  const tileW = Math.floor((width - pad * (cols + 1)) / cols);
  // The part of each frame to show: all of it, or the game's canvas when it fills most of the page.
  // Frames can differ in size (the last is a full screenshot): crop each by its own.
  const part = (b) => [crop.x * b.width, crop.y * b.height, Math.max(1, crop.w * b.width), Math.max(1, crop.h * b.height)];
  const [, , sw0, sh0] = part(bmps[0]);
  const tileH = Math.round(tileW * sh0 / sw0);
  const cv = new OffscreenCanvas(width, rows * (tileH + strip) + pad * (rows + 1));
  const g = cv.getContext('2d');
  g.fillStyle = '#ffffff'; g.fillRect(0, 0, cv.width, cv.height);
  g.font = 'bold 13px sans-serif'; g.textBaseline = 'top';
  bmps.forEach((b, i) => {
    const x = pad + (i % cols) * (tileW + pad), y = pad + Math.floor(i / cols) * (tileH + strip + pad);
    g.drawImage(b, ...part(b), x, y, tileW, tileH);
    g.fillStyle = '#111111'; g.fillText(labels[i], x + 2, y + tileH + 3, tileW - 4);
  });
  const blob = await cv.convertToBlob({ type: 'image/jpeg', quality: 0.9 });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return { data: btoa(s), width: cv.width, height: cv.height };
}`;

/** One image of numbered, labelled frames, `width` pixels wide. */
export async function contactSheet(
  page: Page,
  frames: Frame[],
  labels: string[],
  width = 1280,
  crop: { x: number; y: number; w: number; h: number } = { x: 0, y: 0, w: 1, h: 1 },
): Promise<{ image: ImageData; width: number; height: number }> {
  const { cols } = gridFor(frames.length);
  const arg = JSON.stringify({ frames: frames.map((f) => f.data), labels, cols, width, crop });
  const r = (await page.evaluate(`(${COMPOSE})(${arg})`)) as { data: string; width: number; height: number };
  return { image: { mediaType: 'image/jpeg', data: r.data }, width: r.width, height: r.height };
}

// ---- page errors ------------------------------------------------------------------------------------------

/** A page's errors since they were last read: repeated ones counted, not repeated (a game loop throws each frame). */
export class PageLog {
  private lines = new Map<string, number>();
  constructor(private clean: (line: string) => string = (l) => l) {}
  add(line: string): void {
    const l = redact(this.clean(line)).replace(/\s+/g, ' ').slice(0, 300);
    if (this.lines.has(l)) this.lines.set(l, this.lines.get(l)! + 1);
    else if (this.lines.size < 40) this.lines.set(l, 1);
  }
  take(): string[] {
    const out = [...this.lines].map(([l, n]) => (n > 1 ? `${l} (×${n})` : l));
    this.lines.clear();
    return out;
  }
}

const shortUrl = (u: string) => {
  try {
    const x = new URL(u);
    return x.origin === 'null' ? u.slice(0, 120) : `${x.pathname}${x.search}`.slice(0, 120);
  } catch {
    return u.slice(0, 120);
  }
};

/** Collect what a developer would see in the console: uncaught errors, console.error, and files that failed. */
export function watchPage(page: Page, log: PageLog): void {
  page.on('pageerror', (e) => {
    const where = (e.stack ?? '')
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.startsWith('at '));
    // The script's address without the server part: "at step (/game/main.js:34:59)".
    const at = where?.replace(/\bhttps?:\/\/[^/\s)]+/g, '');
    log.add(`Uncaught ${e.name || 'Error'}: ${e.message}${at ? ` (${at})` : ''}`);
  });
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const text = m.text();
    // The failed file is reported below with its address; Chrome's own line for it says less.
    if (/^Failed to load resource/.test(text)) return;
    log.add(`console.error: ${text}`);
  });
  page.on('response', (r) => {
    if (r.status() >= 400) log.add(`${r.status()} ${r.request().method()} ${shortUrl(r.url())}`);
  });
  page.on('requestfailed', (r) => {
    const why = r.failure()?.errorText ?? 'failed';
    // Navigating away cancels what was loading: not an error of the page.
    if (/ERR_ABORTED/.test(why)) return;
    log.add(`Failed to load ${shortUrl(r.url())}: ${why}`);
  });
}

/** The largest canvas, video or embedded frame in the window: how much of it it covers, and where (fractions). */
export interface Visual {
  cover: number;
  x: number;
  y: number;
  w: number;
  h: number;
}
export const VISUAL = `(() => {
  const vw = window.innerWidth, vh = window.innerHeight;
  const best = { cover: 0, x: 0, y: 0, w: 1, h: 1 };
  if (!vw || !vh) return best;
  for (const el of document.querySelectorAll('canvas, video, iframe, embed, object')) {
    const r = el.getBoundingClientRect();
    const x0 = Math.max(r.left, 0), y0 = Math.max(r.top, 0);
    const w = Math.max(0, Math.min(r.right, vw) - x0), h = Math.max(0, Math.min(r.bottom, vh) - y0);
    const cover = (w * h) / (vw * vh);
    if (cover > best.cover) Object.assign(best, { cover, x: x0 / vw, y: y0 / vh, w: w / vw, h: h / vh });
  }
  return best;
})()`;

// ---- annotation -------------------------------------------------------------------------------------------

/**
 * A coordinate grid drawn over a picture: thin lines every `step` units, labelled along the top and left edge in
 * the coordinates the model clicks with (the full screenshot's pixels, also on a zoomed region). Small models judge
 * "is this lined up" and "where is it" far better against a ruler than by eye.
 */
const ANNOTATE = `async ({ data, x0, y0, perPx, step }) => {
  const bin = atob(data); const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const img = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
  const cv = new OffscreenCanvas(img.width, img.height);
  const g = cv.getContext('2d');
  g.drawImage(img, 0, 0);
  // Picture pixels per screenshot unit, and the first line at or after the picture's origin.
  const unit = 1 / perPx;
  const lines = (from, size) => {
    const out = [];
    for (let v = Math.ceil(from / step) * step; (v - from) * unit <= size; v += step) out.push(v);
    return out;
  };
  const xs = lines(x0, img.width), ys = lines(y0, img.height);
  // Dark under light: visible on a bright sky and on a night scene alike.
  for (const [style, width] of [['rgba(0,0,0,0.55)', 3], ['rgba(0,255,255,0.85)', 1]]) {
    g.strokeStyle = style; g.lineWidth = width; g.beginPath();
    for (const v of xs) { const p = Math.round((v - x0) * unit) + 0.5; g.moveTo(p, 0); g.lineTo(p, img.height); }
    for (const v of ys) { const p = Math.round((v - y0) * unit) + 0.5; g.moveTo(0, p); g.lineTo(img.width, p); }
    g.stroke();
  }
  g.font = 'bold 12px sans-serif'; g.textBaseline = 'top';
  const label = (text, x, y) => {
    const w = g.measureText(text).width + 6;
    g.fillStyle = 'rgba(0,0,0,0.75)'; g.fillRect(x, y, w, 16);
    g.fillStyle = '#ffffff'; g.fillText(text, x + 3, y + 2);
  };
  for (const v of xs) label(String(v), Math.round((v - x0) * unit) + 2, 0);
  for (const v of ys) if ((v - y0) * unit > 16) label(String(v), 0, Math.round((v - y0) * unit) + 2);
  const blob = await cv.convertToBlob({ type: 'image/jpeg', quality: 0.9 });
  const out = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < out.length; i += 0x8000) s += String.fromCharCode.apply(null, out.subarray(i, i + 0x8000));
  return btoa(s);
}`;

/** A grid step that gives about `lines` lines across `span` units: 10, 20, 25, 50, 100, 200 or 250. */
export function gridStep(span: number, lines = 8): number {
  const want = span / lines;
  return [10, 20, 25, 50, 100, 200, 250].find((s) => s >= want) ?? 250;
}

/**
 * Draw the grid on a JPEG. (x0, y0) is the picture's top-left corner and `perPx` the units per picture pixel, both
 * in the full screenshot's pixels: a region zoomed 3× has perPx 1/3, and its labels still read as click targets.
 */
export async function withGrid(
  page: Page,
  image: ImageData,
  o: { x0: number; y0: number; perPx: number; step: number },
): Promise<ImageData> {
  const arg = JSON.stringify({ data: image.data, ...o });
  const data = (await page.evaluate(`(${ANNOTATE})(${arg})`)) as string;
  return { mediaType: 'image/jpeg', data };
}
