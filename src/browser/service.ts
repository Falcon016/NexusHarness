import { existsSync, mkdirSync } from 'node:fs';
import type * as PlaywrightModule from 'playwright-core';
import type { BrowserContext, CDPSession, Page } from 'playwright-core';
import type { Config } from '../config/schema.js';
import type { ImageData } from '../llm/types.js';
import { Emitter } from '../util/emitter.js';
import { LocalFiles } from './files.js';
import {
  findManagedBrowser,
  hasDisplay,
  installManagedBrowser,
  missingDeps,
  missingLibraries,
} from './install.js';
import { globMatch } from '../util/glob.js';
import { redact } from '../util/redact.js';
import { truncateMiddle } from '../util/text.js';
import { wrapUntrusted } from '../util/untrusted.js';
import {
  contactSheet,
  gridStep,
  withGrid,
  VISUAL,
  type Visual,
  describeStep,
  gridFor,
  MAX_PLAY_MS,
  PageLog,
  pickFrames,
  Recorder,
  runSteps,
  stepAt,
  stepsDuration,
  watchPage,
  type Step,
  type StepOutcome,
} from './visual.js';

/** What a browser action returns: the page as text, and a screenshot when the page is drawn rather than written. */
export interface Action {
  text: string;
  images?: ImageData[];
  /** The page's errors reported in `text` (playtests count them). */
  errors?: string[];
}

/** A page whose largest canvas or video covers at least this much of the window gets a screenshot with every action. */
const VISUAL_COVERAGE = 0.25;
/** A snapshot shorter than this says next to nothing about the page (a game drawn in divs, an empty shell). */
const BARE_SNAPSHOT = 120;

interface BrowserCandidate {
  label: string;
  channel?: string;
  executablePath?: string;
  /** Can only run headless (NexusHarness's own headless shell). */
  headless?: boolean;
}

const MANAGED_LABEL = 'headless browser (NexusHarness)';
const NOT_INSTALLED = /not found|doesn't exist|does not exist|is not found|no such file|install/i;

/**
 * Browsers to try, the configured one first: the other branded ones, a Chromium installed on the system (often
 * the only one on Linux), then Playwright's own Chromium if it was downloaded.
 */
export function browserCandidates(
  preferred: 'chrome' | 'msedge' | 'chromium',
  exists: (p: string) => boolean = existsSync,
  platform: NodeJS.Platform = process.platform,
): BrowserCandidate[] {
  const branded: BrowserCandidate[] = [
    { label: 'chrome', channel: 'chrome' },
    { label: 'msedge', channel: 'msedge' },
  ];
  const system = (
    platform === 'darwin'
      ? ['/Applications/Chromium.app/Contents/MacOS/Chromium']
      : platform === 'win32'
        ? []
        : [
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/usr/lib/chromium/chromium',
            '/snap/bin/chromium',
          ]
  )
    .filter((p) => exists(p))
    .slice(0, 1)
    .map((p) => ({ label: `chromium (${p})`, executablePath: p }));
  const bundled: BrowserCandidate = { label: 'chromium' };
  const all = [...branded, ...system, bundled];
  const first = all.find((c) => c.label === preferred) ?? bundled;
  return [first, ...all.filter((c) => c !== first)];
}

/** Screenshots for the model: at most this wide (CSS pixels), and a full page at most this tall. */
const SHOT_WIDTH = 1280;
/** JPEG quality of screenshots: thin edges and light gradients survive at 90 and blur at 70. */
const SHOT_QUALITY = 90;
const SHOT_FULL_HEIGHT = 4000;
const SHOT_TIMEOUT_MS = 15_000;

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export type BrowserEvent =
  | { type: 'opened' }
  | { type: 'closed' }
  | { type: 'navigated'; url: string; title: string }
  | { type: 'action'; text: string }
  | { type: 'control'; holder: 'agent' | 'user' }
  | { type: 'blocked'; url: string; reason: string };

export type BrowserConfig = Omit<Config['browser'], 'autoInstall'> & { autoInstall?: boolean };

type Playwright = typeof PlaywrightModule;

export class BrowserError extends Error {}

const SNAPSHOT_LIMIT = 14_000;

/** Pure URL policy so it can be unit tested without a browser. */
export function checkUrl(raw: string, cfg: Pick<BrowserConfig, 'allowedHosts' | 'blockedHosts'>): void {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new BrowserError(`Invalid URL: ${raw}`);
  }
  if (u.protocol === 'about:' && u.href === 'about:blank') return;
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new BrowserError(`Blocked scheme "${u.protocol}". Only http(s) pages can be opened.`);
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === '169.254.169.254' || host.startsWith('169.254.') || host === 'metadata.google.internal') {
    throw new BrowserError('Blocked: cloud metadata addresses are never reachable from the browser.');
  }
  if (cfg.blockedHosts.some((g) => globMatch(g, host)))
    throw new BrowserError(`Host ${host} is blocked by browser.blockedHosts.`);
  if (cfg.allowedHosts.length && !cfg.allowedHosts.some((g) => globMatch(g, host))) {
    throw new BrowserError(`Host ${host} is not in browser.allowedHosts.`);
  }
}

/**
 * Live browser session driven by the agent. A real (headed) Chrome/Edge window opens so the user can
 * watch every step, and can take control at any time with /browser takeover.
 */
export class BrowserService {
  readonly events = new Emitter<{ event: BrowserEvent }>();
  private context: BrowserContext | undefined;
  private launching: Promise<BrowserContext> | undefined;
  private holder: 'agent' | 'user' = 'agent';
  private activePage: Page | undefined;

  constructor(
    private cfg: BrowserConfig,
    private profileDir: string,
    private load: () => Promise<Playwright> = () => import('playwright-core'),
    /** Where NexusHarness keeps a headless browser of its own (see browser/install.ts). */
    private browsersDir?: string,
  ) {}

  /**
   * A browser of its own, headless, with the profile in `profileDir` and the same settings otherwise: for
   * playtests, which must not depend on what this one has saved (or show windows while they run).
   */
  isolated(profileDir: string): BrowserService {
    return new BrowserService({ ...this.cfg, headless: true }, profileDir, this.load, this.browsersDir);
  }

  get isOpen(): boolean {
    return !!this.context;
  }
  get controlledBy(): 'agent' | 'user' {
    return this.holder;
  }
  get currentUrl(): string | undefined {
    return this.activePage?.url();
  }

  private emit(e: BrowserEvent) {
    this.events.emit('event', e);
  }

  setControl(holder: 'agent' | 'user'): void {
    this.holder = holder;
    this.emit({ type: 'control', holder });
  }

  private assertAgentControl(): void {
    if (this.holder === 'user') {
      throw new BrowserError(
        'The user has taken control of the browser. Wait for them to hand it back, or ask them what to do.',
      );
    }
  }

  private async ensure(): Promise<Page> {
    this.assertAgentControl();
    if (!this.context) {
      this.launching ??= this.launch();
      try {
        this.context = await this.launching;
      } finally {
        this.launching = undefined;
      }
    }
    const pages = this.context.pages();
    if (!this.activePage || this.activePage.isClosed())
      this.activePage = pages.at(-1) ?? (await this.context.newPage());
    this.logOf(this.activePage);
    return this.activePage;
  }

  /** Each page's errors, collected from when it was first seen (see visual.ts). */
  private logs = new WeakMap<Page, PageLog>();
  private logOf(page: Page): PageLog {
    let log = this.logs.get(page);
    if (!log) {
      // Paths as the project names them: without the local file server's address and private prefix.
      log = new PageLog((line) => this.files?.unprefix(line) ?? line);
      this.logs.set(page, log);
      watchPage(page, log);
    }
    return log;
  }

  /** The page's errors since the last action, as a block for a tool result (or '' when there are none). */
  private errorsOf(page: Page, lines = this.logOf(page).take()): string {
    if (!lines.length) return '';
    return `\n\nPage errors since the last action:\n${wrapUntrusted(`browser:${page.url()}`, lines.map((l) => `- ${l}`).join('\n'))}`;
  }

  private async launch(): Promise<BrowserContext> {
    let pw: Playwright;
    try {
      pw = await this.load();
    } catch {
      throw new BrowserError(
        'playwright-core is not installed. Run `npm install playwright-core` in the NexusHarness install directory.',
      );
    }
    mkdirSync(this.profileDir, { recursive: true });
    let ctx: BrowserContext | undefined;
    // The configured browser first; when it is not installed, the others this machine has, so a machine with
    // Chromium but not Chrome (common on Linux) still gets browser tools instead of an error.
    const tried: string[] = [];
    const managed = this.browsersDir ? findManagedBrowser(this.browsersDir) : undefined;
    const candidates = [
      ...browserCandidates(this.cfg.channel),
      ...(managed ? [{ label: MANAGED_LABEL, executablePath: managed, headless: true }] : []),
    ];
    let notInstalled = true;
    for (const c of candidates) {
      try {
        ctx = await this.launchWith(pw, c);
        if (c.label !== this.cfg.channel)
          this.emit({ type: 'action', text: `using ${c.label} (${this.cfg.channel} is not installed)` });
        this.using = c.label;
        break;
      } catch (e) {
        const msg = (e as Error).message.split('\n')[0]!;
        tried.push(`${c.label}: ${msg}`);
        // Installed but failed to start: say why, rather than trying a different browser.
        if (!NOT_INSTALLED.test(msg)) {
          notInstalled = false;
          if (c.label === MANAGED_LABEL) throw await this.launchError(e as Error);
          break;
        }
      }
    }
    // No browser on this machine at all: download one of NexusHarness's own, once, and use that.
    if (!ctx && notInstalled && !managed && this.browsersDir && this.cfg.autoInstall !== false) {
      ctx = await this.installAndLaunch(pw, this.browsersDir);
    }
    if (!ctx)
      throw new BrowserError(
        `Could not start a browser (${tried.join('; ')}). Install Google Chrome, Microsoft Edge or Chromium` +
          (this.browsersDir ? ', or run `nexus browser install` for a headless browser of its own.' : '.'),
      );
    if (this.noDisplay) this.emit({ type: 'action', text: 'no display found: the browser runs headless' });
    await this.guardContext(ctx);
    return ctx;
  }

  /** The browser runs headless because there is no screen, although the config asks for a window. */
  private noDisplay = false;

  private async installAndLaunch(pw: Playwright, dir: string): Promise<BrowserContext> {
    this.emit({
      type: 'action',
      text: 'no browser found: downloading a headless one for pages and screenshots (once, about 100 MB)…',
    });
    let last = 0;
    let exe: string;
    try {
      exe = await installManagedBrowser(dir, (line) => {
        // Progress, a few times a minute at most.
        if (Date.now() - last > 5000 && /%|MiB|MB/.test(line)) {
          last = Date.now();
          this.emit({ type: 'action', text: `downloading the browser: ${line.slice(0, 80)}` });
        }
      });
    } catch (e) {
      throw new BrowserError(
        `${(e as Error).message}. Install Google Chrome or Chromium, or try again with \`nexus browser install\`.`,
      );
    }
    this.emit({ type: 'action', text: 'browser downloaded' });
    try {
      const ctx = await this.launchWith(pw, { label: MANAGED_LABEL, executablePath: exe, headless: true });
      this.using = MANAGED_LABEL;
      return ctx;
    } catch (e) {
      throw await this.launchError(e as Error);
    }
  }

  /** Why the managed browser did not start, with the command that fixes missing system libraries. */
  private async launchError(e: Error): Promise<BrowserError> {
    const first = e.message.split('\n')[0]!;
    if (missingLibraries(e.message) && this.browsersDir) {
      const deps = await missingDeps(this.browsersDir);
      if (deps)
        return new BrowserError(
          `The headless browser needs some system libraries this machine lacks (${deps.packages.slice(0, 6).join(', ')}` +
            `${deps.packages.length > 6 ? '…' : ''}). Ask the user to run this once, then try again:\n${deps.command}`,
        );
    }
    return new BrowserError(`The headless browser did not start: ${first}`);
  }

  /** Which browser is running: the configured one, or what was found instead. */
  using: string | undefined;

  private launchWith(pw: Playwright, c: BrowserCandidate): Promise<BrowserContext> {
    // No screen to show a window on (WSL without a display, a server, SSH): run headless whatever the config says.
    const headless = c.headless || this.cfg.headless || !hasDisplay();
    this.noDisplay = headless && !this.cfg.headless && !c.headless;
    return pw.chromium.launchPersistentContext(this.profileDir, {
      headless,
      ...(c.channel ? { channel: c.channel } : {}),
      ...(c.executablePath ? { executablePath: c.executablePath } : {}),
      viewport: null,
      acceptDownloads: false,
      permissions: [],
      args: [
        '--no-first-run',
        '--no-default-browser-check',
        // A headless browser has no window to size itself by: give pages a laptop-sized one, not 800×600.
        ...(headless ? ['--window-size=1280,800'] : []),
        // Keep drawing while the window is covered, minimized or in the background: otherwise Chrome stops
        // producing frames and a screenshot waits for one until it times out.
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--disable-background-timer-throttling',
      ],
    });
  }

  private async guardContext(ctx: BrowserContext): Promise<void> {
    // Enforce the host policy on every top-level navigation, including redirects and link clicks.
    await ctx.route('**/*', async (route) => {
      const req = route.request();
      if (req.resourceType() === 'document') {
        try {
          if (!this.files?.owns(req.url())) checkUrl(req.url(), this.cfg);
        } catch (e) {
          const reason = (e as Error).message;
          this.emit({ type: 'blocked', url: req.url(), reason });
          // Answer with a notice instead of aborting, so the tab shows why (not an opaque browser error page).
          return route.fulfill({
            status: 403,
            contentType: 'text/html; charset=utf-8',
            body: `<!doctype html><title>Blocked</title><h1>Blocked by NexusHarness policy</h1><p>${reason.replace(/[<>&]/g, '')}</p>`,
          });
        }
      }
      return route.continue();
    });
    ctx.on('close', () => {
      this.context = undefined;
      this.activePage = undefined;
      this.emit({ type: 'closed' });
    });
    ctx.on('page', (p) => {
      this.activePage = p;
      this.logOf(p);
    });
    this.emit({ type: 'opened' });
  }

  /**
   * After an action: the page as text, its errors since the last action, and, when the page is drawn rather than
   * written (a canvas or video covering much of the window, or a snapshot with next to nothing in it), a
   * screenshot. A game's accessibility snapshot is empty: without the picture the model would act blind.
   */
  private async afterAction(page: Page, text: string): Promise<Action> {
    this.emit({ type: 'action', text });
    await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => undefined);
    const title = await page.title().catch(() => '');
    this.emit({ type: 'navigated', url: page.url(), title });
    const raw = await this.rawSnapshot(page);
    let out = `${text}\nPage: ${title || '(untitled)'} — ${page.url()}\n\n${this.wrapSnapshot(page, raw)}`;
    const coverage = (await this.visualOf(page)).cover;
    const visual = coverage >= VISUAL_COVERAGE || raw.replace(/\s+/g, '').length < BARE_SNAPSHOT;
    let images: ImageData[] | undefined;
    if (visual) {
      await this.settle(page);
      try {
        const shot = await this.capture(page, false);
        images = [{ ...shot.image, caption: `the page after: ${text.split('\n')[0]} (${shot.note})` }];
        out +=
          `\n\nScreenshot attached (${shot.note}): ` +
          (coverage >= VISUAL_COVERAGE
            ? `a canvas or video covers ${Math.round(coverage * 100)}% of the window, so the text above shows little of the page. `
            : 'the text above shows little of the page. ') +
          'Click at its pixels with browser_click x/y; use browser_play to hold keys and watch it move.';
      } catch {
        /* the text is still there */
      }
    }
    const errors = this.logOf(page).take();
    out += this.errorsOf(page, errors);
    return { text: out, ...(images ? { images } : {}), ...(errors.length ? { errors } : {}) };
  }

  /** The largest canvas or video on the page, and how much of the window it covers. */
  private async visualOf(page: Page): Promise<Visual> {
    const none = { cover: 0, x: 0, y: 0, w: 1, h: 1 };
    return ((await page.evaluate(VISUAL).catch(() => none)) as Visual | undefined) ?? none;
  }

  /** Let a page draw what the last input changed: two animation frames, at most half a second. */
  private async settle(page: Page): Promise<void> {
    await page
      .evaluate(
        `new Promise((r) => { let n = 0; const f = () => (++n >= 2 ? r(0) : requestAnimationFrame(f)); requestAnimationFrame(f); setTimeout(() => r(0), 500); })`,
      )
      .catch(() => undefined);
  }

  private async rawSnapshot(page: Page): Promise<string> {
    return page.ariaSnapshot({ mode: 'ai' }).catch(() => '');
  }
  private wrapSnapshot(page: Page, snap: string): string {
    return wrapUntrusted(`browser:${page.url()}`, truncateMiddle(redact(snap), SNAPSHOT_LIMIT));
  }
  private async snapshotOf(page: Page): Promise<string> {
    return this.wrapSnapshot(page, await this.rawSnapshot(page));
  }

  /**
   * Serves the project's files to the browser (see LocalFiles), set up by the navigate tool with the sandbox's
   * read check.
   */
  private files: LocalFiles | undefined;
  localFiles(root: string, check: (path: string) => string): LocalFiles {
    this.files ??= new LocalFiles(root, check);
    return this.files;
  }

  async navigate(url: string): Promise<Action> {
    if (!this.files?.owns(url)) checkUrl(url, this.cfg);
    const page = await this.ensure();
    this.emit({ type: 'action', text: `navigate ${url}` });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    return this.afterAction(page, `Navigated to ${url}`);
  }

  async snapshot(): Promise<string> {
    const page = await this.ensure();
    return `Page: ${await page.title().catch(() => '')} — ${page.url()}\n\n${await this.snapshotOf(page)}`;
  }

  /** Click an element by ref, or a point given in the screenshot's pixels (inside a canvas, say). */
  async click(
    target: { ref: string } | { x: number; y: number },
    element?: string,
    double = false,
    button: 'left' | 'right' | 'middle' = 'left',
  ): Promise<Action> {
    const page = await this.ensure();
    if ('ref' in target) {
      const loc = page.getByRef(target.ref);
      this.emit({ type: 'action', text: `click ${element ?? target.ref}` });
      await (double ? loc.dblclick({ timeout: 8000, button }) : loc.click({ timeout: 8000, button }));
      return this.afterAction(page, `Clicked ${element ?? target.ref}`);
    }
    const [x, y] = await this.toCss(page, [target.x, target.y]);
    const what = element ?? `${target.x},${target.y}`;
    this.emit({ type: 'action', text: `click ${what}` });
    await page.mouse.click(x, y, { button, clickCount: double ? 2 : 1 });
    return this.afterAction(page, `Clicked ${what}`);
  }

  /** Screenshot pixels to the page's CSS pixels: screenshots are scaled to SHOT_WIDTH (see capture). */
  private async toCss(page: Page, [x, y]: [number, number]): Promise<[number, number]> {
    const w = Number(await page.evaluate('window.innerWidth').catch(() => 0)) || SHOT_WIDTH;
    const scale = Math.min(1, SHOT_WIDTH / w);
    return [x / scale, y / scale];
  }

  async type(ref: string, text: string, opts: { submit?: boolean; clear?: boolean } = {}): Promise<Action> {
    const page = await this.ensure();
    const loc = page.getByRef(ref);
    this.emit({ type: 'action', text: `type into ${ref}` });
    if (opts.clear ?? true) await loc.fill(text, { timeout: 8000 });
    else await loc.pressSequentially(text, { timeout: 8000 });
    if (opts.submit) await loc.press('Enter', { timeout: 8000 });
    return this.afterAction(page, `Typed into ${ref}${opts.submit ? ' and pressed Enter' : ''}`);
  }

  /** Press a key, or hold it down for `holdMs` (a game reads held keys frame by frame; a tap may move it once). */
  async press(key: string, holdMs = 0): Promise<Action> {
    const page = await this.ensure();
    this.emit({ type: 'action', text: holdMs ? `hold ${key} ${holdMs}ms` : `press ${key}` });
    if (holdMs > 0) {
      await page.keyboard.down(key);
      try {
        await page.waitForTimeout(holdMs);
      } finally {
        await page.keyboard.up(key);
      }
    } else await page.keyboard.press(key);
    return this.afterAction(page, holdMs ? `Held ${key} for ${holdMs}ms` : `Pressed ${key}`);
  }

  /** Run a JavaScript expression (or function body) in the page and return its value as JSON. */
  async evaluate(expression: string): Promise<string> {
    const page = await this.ensure();
    this.emit({ type: 'action', text: 'evaluate' });
    const value = await this.evalIn(page, expression);
    let json: string;
    try {
      json = value === undefined ? 'undefined' : (JSON.stringify(value, null, 1) ?? String(value));
    } catch {
      json = String(value);
    }
    return wrapUntrusted(`browser:${page.url()}`, truncateMiddle(redact(json), 6000)) + this.errorsOf(page);
  }

  /** An expression, or failing that a function body (with `return`), awaited. */
  private async evalIn(page: Page, expression: string): Promise<unknown> {
    try {
      return await page.evaluate(`(async () => (${expression}\n))()`);
    } catch (e) {
      if (!/SyntaxError|Unexpected token|missing \)/i.test((e as Error).message)) throw e;
      return page.evaluate(`(async () => { ${expression}\n })()`);
    }
  }

  /**
   * Run timed input in real time while recording the screen, and return what happened: a log of the steps,
   * failed expectations, the page's errors, and a grid of `frames` frames spread over the play (one image).
   */
  async play(
    steps: Step[],
    frames = 9,
    opts: {
      stopOnFailure?: boolean;
      signal?: AbortSignal;
      /** Count errors reported before the play began (and not yet read) as the play's: a playtest's load. */
      includeEarlier?: boolean;
    } = {},
  ): Promise<Action & { outcome: StepOutcome; errors: string[] }> {
    const ms = stepsDuration(steps);
    if (ms > MAX_PLAY_MS)
      throw new BrowserError(`The steps take ${ms / 1000}s; at most ${MAX_PLAY_MS / 1000}s in one play.`);
    const page = await this.ensure();
    this.emit({ type: 'action', text: `play ${steps.length} step${steps.length === 1 ? '' : 's'}` });
    const earlier = this.logOf(page).take(); // from before the play: not its own, unless asked
    const n = Math.max(1, Math.min(16, frames));
    const { cols } = gridFor(n);
    const tile = Math.ceil(SHOT_WIDTH / cols);
    let rec: Recorder | undefined;
    try {
      rec = n > 1 ? await Recorder.start(page, tile * 2, tile * 2) : undefined;
    } catch {
      rec = undefined; // not Chromium: the steps still run, with a screenshot at the end
    }
    const started = Date.now();
    let outcome: StepOutcome;
    try {
      outcome = await runSteps(page, steps, {
        toCss: (p) => this.toCss(page, p),
        evaluate: (e) => this.evalIn(page, e),
        shot: async () => (await this.capture(page, false)).image,
        ...(opts.stopOnFailure ? { stopOnFailure: true } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    } catch (e) {
      await rec?.stop();
      throw e;
    }
    await this.settle(page);
    const last = await this.capture(page, false);
    const recorded = rec ? await rec.stop(last.image.data) : [];
    const lines = [
      `Played ${steps.length} step${steps.length === 1 ? '' : 's'} in ${((Date.now() - started) / 1000).toFixed(1)}s:`,
      ...outcome.log,
    ];
    if (outcome.failures.length)
      lines.push('', `${outcome.failures.length} failed:`, ...outcome.failures.map((f) => `- ${f}`));
    const images: ImageData[] = [];
    const picked = pickFrames(recorded, n);
    if (picked.length > 1) {
      const labels = picked.map(
        (f, i) => `${i + 1}  ${(f.t / 1000).toFixed(2)}s  ${stepAt(outcome.marks, f.t)}`,
      );
      // A game on a canvas in a bigger page: show the canvas, bigger, rather than the page around it.
      const v = await this.visualOf(page);
      const crop = v.cover >= VISUAL_COVERAGE && v.w * v.h < 0.9 ? v : undefined;
      try {
        const sheet = await contactSheet(page, picked, labels, SHOT_WIDTH, crop);
        images.push({
          ...sheet.image,
          caption: `a recording of the play: ${picked.length} frames, left to right, top to bottom, each labelled under it with its number, time and step`,
        });
        if (crop)
          lines.push(
            '',
            `The frames show only the canvas (at ${Math.round(crop.x * 100)}%,${Math.round(crop.y * 100)}% of the ` +
              `window, ${Math.round(crop.w * 100)}%×${Math.round(crop.h * 100)}% of it); click in screenshot pixels.`,
          );
        lines.push(
          '',
          `Recording: ${picked.length} frames, left to right, top to bottom, each labelled under it with its number, ` +
            `time and the step running then (${recorded.length} painted in all; a page that did not change repeats a frame).`,
        );
      } catch {
        images.push({ ...last.image, caption: `the page at the end of the play (${last.note})` });
        lines.push('', `The frames could not be put together; this is the last one (${last.note}).`);
      }
    } else {
      images.push({ ...last.image, caption: `the page at the end of the play (${last.note})` });
      lines.push('', `Screenshot at the end (${last.note}).`);
    }
    for (const s of outcome.shots.slice(0, 2))
      images.push({ ...s.image, caption: `the screenshot "${s.name}"` });
    if (outcome.shots.length)
      lines.push(
        `Screenshots taken: ${outcome.shots.map((s) => `"${s.name}"`).join(', ')} (after the recording, in order).`,
      );
    const errorLines = [...(opts.includeEarlier ? earlier : []), ...this.logOf(page).take()];
    if (errorLines.length)
      lines.push(
        '',
        'Page errors during the play:',
        wrapUntrusted(`browser:${page.url()}`, errorLines.map((l) => `- ${l}`).join('\n')),
      );
    this.emit({ type: 'action', text: `played ${steps.map(describeStep).join(', ').slice(0, 80)}` });
    return { text: lines.join('\n'), images, outcome, errors: errorLines };
  }

  /** Set the page's size in CSS pixels (a playtest's fixed window), or back to the window's own with null. */
  async setViewport(size: [number, number] | null): Promise<void> {
    const page = await this.ensure();
    if (size) await page.setViewportSize({ width: size[0], height: size[1] });
  }

  /** A screenshot at the size the model sees, for playtest reports. */
  async shot(): Promise<{ image: ImageData; note: string }> {
    return this.capture(await this.ensure(), false);
  }

  async select(ref: string, values: string[]): Promise<Action> {
    const page = await this.ensure();
    this.emit({ type: 'action', text: `select ${values.join(', ')}` });
    await page.getByRef(ref).selectOption(values, { timeout: 8000 });
    return this.afterAction(page, `Selected ${values.join(', ')}`);
  }

  async scroll(direction: 'up' | 'down', pages = 1): Promise<Action> {
    const page = await this.ensure();
    const h = Number(await page.evaluate('window.innerHeight')) || 800;
    this.emit({ type: 'action', text: `scroll ${direction}` });
    await page.mouse.wheel(0, (direction === 'down' ? 1 : -1) * h * 0.85 * pages);
    return this.afterAction(page, `Scrolled ${direction}`);
  }

  async back(): Promise<Action> {
    const page = await this.ensure();
    await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15_000 });
    return this.afterAction(page, 'Went back');
  }

  async wait(opts: { seconds?: number; text?: string }): Promise<Action> {
    const page = await this.ensure();
    if (opts.text) await page.getByText(opts.text).first().waitFor({ timeout: 15_000 });
    else await page.waitForTimeout(Math.min(30, opts.seconds ?? 2) * 1000);
    return this.afterAction(page, 'Waited');
  }

  /** Screenshot for the dashboard's live view. Never launches the browser, and never blocks on the user's control. */
  async screenshotIfOpen(): Promise<ImageData | undefined> {
    const page = this.activePage;
    if (!this.context || !page || page.isClosed()) return undefined;
    try {
      // CSS pixels: on a HiDPI screen, device pixels are four times the data for the same picture.
      const buf = await page.screenshot({ type: 'jpeg', quality: 55, scale: 'css', timeout: 4000 });
      return { mediaType: 'image/jpeg', data: buf.toString('base64') };
    } catch {
      return undefined;
    }
  }

  /**
   * A screenshot sized for a vision model: CSS pixels (not the screen's device pixels), at most SHOT_WIDTH wide,
   * and a full page cut at SHOT_FULL_HEIGHT. An image's cost to a local vision model grows with its pixels: a
   * full-window screenshot on a HiDPI screen is several thousand image tokens, and a long page tens of thousands,
   * each one slow to process and some past what the server accepts.
   */
  async screenshot(fullPage = false): Promise<{ image: ImageData; note: string }> {
    const page = await this.ensure();
    try {
      return await this.capture(page, fullPage);
    } catch (e) {
      // A window that is minimized or behind others may produce no frames to capture, and Chrome sometimes has
      // none ready just after a page loads ("Unable to capture screenshot"): bring the tab to the front, give
      // it a moment, and try once more.
      if (!/timeout|timed out|unable to capture/i.test((e as Error).message)) throw e;
      await page.bringToFront().catch(() => {});
      await page.waitForTimeout(300).catch(() => {});
      try {
        return await this.capture(page, fullPage);
      } catch (again) {
        throw new BrowserError(
          `The screenshot failed (${(again as Error).message.split('\n')[0]}). The browser window may be ` +
            'minimized; use browser_snapshot to read the page instead.',
        );
      }
    }
  }

  private async capture(page: Page, fullPage: boolean): Promise<{ image: ImageData; note: string }> {
    // A string, so it runs in the page without the DOM's types in this build.
    const m = (await page.evaluate(`({
      w: window.innerWidth,
      h: window.innerHeight,
      x: window.scrollX,
      y: window.scrollY,
      docH: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0),
      dpr: window.devicePixelRatio || 1,
    })`)) as { w: number; h: number; x: number; y: number; docH: number; dpr: number };
    const height = fullPage ? Math.min(m.docH, SHOT_FULL_HEIGHT) : m.h;
    const scale = Math.min(1, SHOT_WIDTH / Math.max(1, m.w));
    // Chrome multiplies the clip's scale by the screen's pixel ratio (2 on a HiDPI screen): divide it out.
    const clip = { x: fullPage ? 0 : m.x, y: fullPage ? 0 : m.y, width: m.w, height, scale: scale / m.dpr };
    let data: string;
    try {
      // Chrome draws the picture at the size asked for, so nothing has to be resized afterwards.
      const r = await this.withSession(page, (cdp) =>
        withTimeout(
          cdp.send('Page.captureScreenshot', {
            format: 'jpeg',
            // High enough that thin edges and smooth light gradients survive: what alignment and lighting are
            // judged by. (The model's cost is the picture's size, not its file size.)
            quality: SHOT_QUALITY,
            clip,
            captureBeyondViewport: fullPage,
          }),
          SHOT_TIMEOUT_MS,
          'Screenshot',
        ),
      );
      data = r.data;
    } catch (e) {
      if (/timeout|timed out/i.test((e as Error).message)) throw e;
      // Not Chromium's protocol (or it refused): Playwright's own, in CSS pixels, without the scaling.
      const buf = await page.screenshot({
        type: 'jpeg',
        quality: SHOT_QUALITY,
        scale: 'css',
        timeout: SHOT_TIMEOUT_MS,
        ...(fullPage ? { fullPage: true, clip: { x: 0, y: 0, width: m.w, height } } : {}),
      });
      data = buf.toString('base64');
    }
    const w = Math.round(m.w * scale);
    const h = Math.round(height * scale);
    const notes = [`${w}×${h}`];
    if (scale < 1) notes.push(`scaled to ${Math.round(scale * 100)}% of the ${m.w}px-wide window`);
    if (fullPage && m.docH > height) notes.push(`the top ${height}px of a ${m.docH}px page`);
    return { image: { mediaType: 'image/jpeg', data }, note: notes.join(', ') };
  }

  /**
   * Each page's latest screenshot the model asked for, for a before/after comparison. Not the ones that come with
   * actions: reloading after a change takes one, and comparing with that would be after against after.
   */
  private lastShots = new WeakMap<Page, { image: ImageData; at: number; url: string }>();

  /**
   * A screenshot that looks closer: `region` [x, y, w, h] in the latest screenshot's pixels, captured again at up to
   * 4× (the page re-drawn at that size, so text and edges are sharp, and a canvas enlarged) and up to 1280 pixels
   * on its longest side; `grid` draws a labelled coordinate grid over it; `compare` puts the previous screenshot of
   * the page next to this one.
   */
  async look(opts: {
    fullPage?: boolean;
    region?: [number, number, number, number];
    grid?: boolean;
    compare?: boolean;
  }): Promise<Action> {
    const page = await this.ensure();
    this.emit({ type: 'action', text: opts.region ? `zoom ${opts.region.join(',')}` : 'screenshot' });
    const before = this.lastShots.get(page);
    if (opts.region) {
      const [x, y, w, h] = opts.region;
      const m = (await page.evaluate(
        '({ w: window.innerWidth, h: window.innerHeight, x: window.scrollX, y: window.scrollY, dpr: window.devicePixelRatio || 1 })',
      )) as { w: number; h: number; x: number; y: number; dpr: number };
      const shotScale = Math.min(1, SHOT_WIDTH / Math.max(1, m.w));
      // The region in CSS pixels, kept inside the window.
      const cx = Math.max(0, x / shotScale),
        cy = Math.max(0, y / shotScale);
      const cw = Math.min(m.w - cx, w / shotScale),
        ch = Math.min(m.h - cy, h / shotScale);
      if (cw < 4 || ch < 4)
        throw new BrowserError(`The region ${opts.region.join(',')} is outside the window.`);
      const zoom = Math.max(1, Math.min(4, SHOT_WIDTH / Math.max(cw, ch)));
      const r = await this.withSession(page, (cdp) =>
        withTimeout(
          cdp.send('Page.captureScreenshot', {
            format: 'jpeg',
            quality: SHOT_QUALITY,
            clip: { x: m.x + cx, y: m.y + cy, width: cw, height: ch, scale: zoom / m.dpr },
          }),
          SHOT_TIMEOUT_MS,
          'Screenshot',
        ),
      );
      const data = r.data;
      let image: ImageData = { mediaType: 'image/jpeg', data };
      // Back in screenshot pixels: where the region starts, and how many screenshot pixels one picture pixel is.
      const x0 = cx * shotScale,
        y0 = cy * shotScale,
        perPx = shotScale / zoom;
      if (opts.grid) image = await withGrid(page, image, { x0, y0, perPx, step: gridStep(cw * shotScale) });
      const pw = Math.round(cw * zoom),
        ph = Math.round(ch * zoom);
      const caption =
        `a close-up of ${Math.round(x0)},${Math.round(y0)} to ${Math.round(x0 + cw * shotScale)},` +
        `${Math.round(y0 + ch * shotScale)} of the screenshot, ${zoom.toFixed(1)}× larger` +
        (opts.grid ? ", with a grid labelled in the full screenshot's pixels" : '');
      return {
        text:
          `Zoomed in on ${Math.round(x0)},${Math.round(y0)} to ${Math.round(x0 + cw * shotScale)},` +
          `${Math.round(y0 + ch * shotScale)} of the screenshot, ${zoom.toFixed(1)}× (${pw}×${ph}).` +
          (opts.grid ? " The grid is labelled in the full screenshot's pixels: click at those." : '') +
          (m.dpr < zoom ? ' A canvas is enlarged, not re-drawn, beyond its own pixels.' : '') +
          this.errorsOf(page),
        images: [{ ...image, caption }],
      };
    }
    let shot = await this.screenshot(opts.fullPage ?? false);
    const plain = shot.image;
    const images: ImageData[] = [];
    let text = `Screenshot of ${page.url()} (${shot.note}).`;
    if (opts.grid && !opts.fullPage) {
      const w = Number((shot.note.match(/^(\d+)×/) ?? [])[1]) || SHOT_WIDTH;
      shot = {
        ...shot,
        image: await withGrid(page, shot.image, { x0: 0, y0: 0, perPx: 1, step: gridStep(w, 12) }),
      };
      text += ' A coordinate grid is drawn over it, labelled in screenshot pixels.';
    }
    if (opts.compare) {
      if (before && before.url === page.url()) {
        const sheet = await contactSheet(
          page,
          [
            { data: before.image.data, t: 0 },
            { data: plain.data, t: 0 },
          ],
          [`before (${((Date.now() - before.at) / 1000).toFixed(0)}s ago)`, 'now'],
          SHOT_WIDTH,
        );
        images.push({
          ...sheet.image,
          caption: `two screenshots of ${page.url()} side by side: before (left, ${((Date.now() - before.at) / 1000).toFixed(0)}s ago) and now (right)`,
        });
        text +=
          ' Side by side with the previous screenshot of this page: before on the left, now on the right.';
      } else {
        images.push({ ...shot.image, caption: text });
        text +=
          ' (No earlier screenshot of this page to compare with: take one before a change, then compare after.)';
      }
    } else images.push({ ...shot.image, caption: text });
    if (!opts.fullPage) this.lastShots.set(page, { image: plain, at: Date.now(), url: page.url() });
    return { text: text + this.errorsOf(page), images };
  }

  /** The sessions holding a page's pixel-ratio override (see resize). */
  private densitySessions = new WeakMap<
    Page,
    { cdp: CDPSession; width: number; height: number; ratio: number }
  >();

  /**
   * Run `fn` with a DevTools session on the page: the one holding its pixel-ratio override if there is one. Chrome
   * takes a scaled screenshot by changing the page's device metrics for a moment and restoring what *that*
   * session had set, so a capture through any other session would drop the override.
   */
  private async withSession<T>(page: Page, fn: (cdp: CDPSession) => Promise<T>): Promise<T> {
    const held = this.densitySessions.get(page)?.cdp;
    if (held) return fn(held);
    const cdp = await page.context().newCDPSession(page);
    try {
      return await fn(cdp);
    } finally {
      await cdp.detach().catch(() => {});
    }
  }

  /**
   * Set the page's size in CSS pixels, and optionally its pixel ratio, to see it as the user does: layout and
   * alignment can depend on the size, and a HiDPI screen (ratio 1.25–2) shows a game drawn with more pixels than a
   * plain one. A game reads the ratio when it starts, so it takes a reload.
   */
  async resize(width: number, height: number, pixelRatio?: number): Promise<Action> {
    const page = await this.ensure();
    this.emit({ type: 'action', text: `resize ${width}×${height}${pixelRatio ? ` @${pixelRatio}x` : ''}` });
    if (pixelRatio) {
      // Chrome drops an override when the session that set it closes: this one stays open with the page.
      const cdp = this.densitySessions.get(page)?.cdp ?? (await page.context().newCDPSession(page));
      this.densitySessions.set(page, { cdp, width, height, ratio: pixelRatio });
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: pixelRatio,
        mobile: false,
      });
    } else {
      const d = this.densitySessions.get(page);
      this.densitySessions.delete(page);
      await d?.cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
      await d?.cdp.detach().catch(() => {});
      await page.setViewportSize({ width, height });
    }
    return this.afterAction(
      page,
      `Resized the page to ${width}×${height}` +
        (pixelRatio
          ? ` at ${pixelRatio}× pixel density. A game reads it when it starts: reload the page (browser_navigate to it again) so it draws at it.`
          : ''),
    );
  }

  async tabs(action: 'list' | 'new' | 'select' | 'close', index?: number, url?: string): Promise<string> {
    await this.ensure();
    const ctx = this.context!;
    if (action === 'new') {
      if (url) checkUrl(url, this.cfg);
      const p = await ctx.newPage();
      this.activePage = p;
      if (url) await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    } else if (action === 'select' || action === 'close') {
      const p = ctx.pages()[index ?? -1];
      if (!p) throw new BrowserError(`No tab at index ${index}`);
      if (action === 'close') {
        await p.close();
        this.activePage = ctx.pages().at(-1);
      } else {
        this.activePage = p;
        await p.bringToFront();
      }
    }
    const pages = ctx.pages();
    const lines = await Promise.all(
      pages.map(
        async (p, i) =>
          `${p === this.activePage ? '*' : ' '} [${i}] ${await p.title().catch(() => '')} — ${p.url()}`,
      ),
    );
    return lines.join('\n') || '(no tabs)';
  }

  async close(): Promise<void> {
    const ctx = this.context;
    this.context = undefined;
    this.activePage = undefined;
    await ctx?.close().catch(() => undefined);
    await this.files?.close();
    this.files = undefined;
  }
}
