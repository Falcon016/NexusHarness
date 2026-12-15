import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { trimOldImages, IMAGE_TRIMMED } from '../src/agent/context.js';
import { LocalFiles } from '../src/browser/files.js';
import {
  closePlaytestPools,
  findPlaytests,
  formatPlaytests,
  PlaytestPool,
  readPlaytests,
  runPlaytests,
  workersFor,
} from '../src/browser/playtest.js';
import { BrowserService } from '../src/browser/service.js';
import { browserTools } from '../src/browser/tools.js';
import {
  describeStep,
  gridFor,
  PageLog,
  pickFrames,
  stepSchema,
  stepsDuration,
} from '../src/browser/visual.js';
import type { Message } from '../src/llm/types.js';
import { GuardSandbox } from '../src/sandbox/guard.js';
import type { ToolContext } from '../src/tools/types.js';
import { frameTimes, videoFramesTool } from '../src/tools/video.js';
import { findBrowser, tmpWorkspace } from './helpers.js';

const ROOT = resolve(import.meta.dirname, '..');
const GAME = 'test/fixtures/game/index.html';
const channel = findBrowser();
const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

/** Width and height of a JPEG, from its frame header. */
const jpegSize = (b64: string) => {
  const b = Buffer.from(b64, 'base64');
  for (let i = 2; i < b.length;) {
    if (b[i] !== 0xff) {
      i++;
      continue;
    }
    const m = b[i + 1]!;
    if (m >= 0xc0 && m <= 0xc3) return { w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5) };
    i += 2 + b.readUInt16BE(i + 2);
  }
  throw new Error('not a JPEG');
};

describe('steps and frames', () => {
  it('reads steps strictly, and says how long they take and what they do', () => {
    const steps = [
      { hold: ['ArrowRight', ' '], ms: 400 },
      { press: 'Space', times: 2 },
      { wait: 250 },
      { click: [10, 20], double: true },
      {
        drag: [
          [0, 0],
          [5, 5],
        ],
        ms: 100,
      },
      { until: 'game.ready' },
      { expect: 'game.x > 1' },
      { screenshot: 'end' },
    ].map((s) => stepSchema.parse(s));
    expect(stepsDuration(steps)).toBe(750);
    expect(steps.map(describeStep)).toEqual([
      'hold ArrowRight+Space 400ms',
      'press Space ×2',
      'wait 250ms',
      'double-click 10,20',
      'drag 0,0 → 5,5',
      'until game.ready',
      'expect game.x > 1',
      'screenshot "end"',
    ]);
    const why = (v: unknown) => {
      const r = stepSchema.safeParse(v);
      return r.success ? 'ok' : r.error.issues[0]!.message;
    };
    expect(why({ hold: 'a', ms: 100, extra: 1 })).toMatch(/extra/);
    expect(why({ tap: 'a' })).toMatch(/tap/);
    expect(why({ press: 'a', wait: 100 })).toBe('A step does one thing; this one has press and wait');
    expect(why({ times: 2 })).toMatch(/^A step needs one of: press, hold/);
    expect(why({ hold: 'a' })).toBe('A hold needs ms: how long to hold');
    expect(why({ hold: 'a', ms: 20_000 })).toBe('A hold is at most 10000 ms');
    expect(why({ click: [1, 2, 3] })).not.toBe('ok');
  });

  it('picks the frame on screen at evenly spaced moments, the last one included', () => {
    const f = (t: number) => ({ data: `f${t}`, t });
    const frames = [f(0), f(100), f(900), f(1000)];
    expect(pickFrames(frames, 3).map((x) => [x.data, x.t])).toEqual([
      ['f0', 0],
      ['f100', 500], // nothing new was painted between 100 and 900 ms: the screen still showed f100
      ['f1000', 1000],
    ]);
    expect(pickFrames(frames, 1).map((x) => x.data)).toEqual(['f1000']);
    expect(pickFrames([], 9)).toEqual([]);
    expect([1, 2, 4, 6, 9, 12, 16].map((n) => gridFor(n).cols)).toEqual([1, 2, 2, 3, 3, 4, 4]);
    expect(frameTimes(3, 0, 6)).toEqual([0, 3, 6]);
  });

  it('counts repeated page errors once, and keeps paths as the project names them', () => {
    const log = new PageLog((l) => l.replaceAll('/PRE/', '/'));
    for (let i = 0; i < 60; i++) log.add('Uncaught TypeError: x is undefined (at step (/PRE/game.js:3:1))');
    log.add('404 GET /PRE/sprites/a.png');
    expect(log.take()).toEqual([
      'Uncaught TypeError: x is undefined (at step (/game.js:3:1)) (×60)',
      '404 GET /sprites/a.png',
    ]);
    expect(log.take()).toEqual([]);
  });
});

describe('older screenshots in the conversation', () => {
  const shot = (i: number): Message[] => [
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: `t${i}`, name: 'browser_screenshot', input: {} }],
    },
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          toolUseId: `t${i}`,
          content: `shot ${i}`,
          images: [{ mediaType: 'image/jpeg', data: `i${i}` }],
        },
      ],
    },
  ];
  const kept = (ms: Message[]) =>
    ms.flatMap((m) => m.content.flatMap((b) => (b.type === 'tool_result' && b.images ? [b.content] : [])));

  it('go in batches, so the conversation before them changes once every few screenshots', () => {
    const conv = (n: number) => [
      { role: 'user', content: [{ type: 'image', mediaType: 'image/png', data: 'mine' }] } as Message,
      ...Array.from({ length: n }, (_, i) => shot(i)).flat(),
    ];
    expect(kept(trimOldImages(conv(8)))).toHaveLength(8); // up to keep + batch - 1
    expect(kept(trimOldImages(conv(9)))).toEqual(['shot 6', 'shot 7', 'shot 8']);
    // The next five screenshots trim nothing more: the start of the conversation stays the same.
    const at9 = JSON.stringify(trimOldImages(conv(9)).slice(0, 13));
    for (const n of [10, 11, 12, 13, 14])
      expect(JSON.stringify(trimOldImages(conv(n)).slice(0, 13))).toBe(at9);
    expect(kept(trimOldImages(conv(15)))).toEqual(['shot 12', 'shot 13', 'shot 14']);
    // What was trimmed says so; the image the user attached stays.
    const t = trimOldImages(conv(9));
    expect(JSON.stringify(t[2])).toContain(IMAGE_TRIMMED.slice(0, 30));
    expect(t[0]).toEqual(conv(9)[0]);
  });
});

describe('playtest files', () => {
  it('finds *.playtest.json, skipping dependencies, and reads one test, a list, or {tests}', () => {
    const ws = tmpWorkspace();
    try {
      const w = (p: string, v: unknown) => {
        mkdirSync(join(ws.dir, p, '..'), { recursive: true });
        writeFileSync(join(ws.dir, p), typeof v === 'string' ? v : JSON.stringify(v));
      };
      const t = { url: 'index.html', steps: [{ wait: 1 }] };
      w('a.playtest.json', t);
      w('tests/b.playtest.json', [t, t]);
      w('tests/c.playtest.json', { tests: [t] });
      w('node_modules/x/d.playtest.json', t);
      w('bad.playtest.json', '{ nope');
      w('worse.playtest.json', { url: 'x', steps: [{ teleport: 1 }] });
      const found = findPlaytests(ws.dir, []).map((p) =>
        p
          .slice(ws.dir.length + 1)
          .split(sep)
          .join('/'),
      );
      expect(found).toEqual([
        'a.playtest.json',
        'bad.playtest.json',
        'tests/b.playtest.json',
        'tests/c.playtest.json',
        'worse.playtest.json',
      ]);
      const read = (p: string) => readPlaytests(join(ws.dir, p));
      expect(read('tests/b.playtest.json')).toEqual({ tests: [t, t] });
      expect(read('tests/c.playtest.json')).toEqual({ tests: [t] });
      expect(read('bad.playtest.json')).toEqual({ error: expect.stringMatching(/^not valid JSON/) });
      expect(read('worse.playtest.json')).toEqual({ error: expect.stringMatching(/steps/) });
      expect(() => findPlaytests(ws.dir, ['missing'])).toThrow(/No such file/);
    } finally {
      ws.cleanup();
    }
  });

  it('a project page keeps its query string', async () => {
    const files = new LocalFiles(ROOT, (p) => p);
    try {
      expect(await files.urlFor(`${GAME}?bug=wall#x`)).toMatch(
        /\/test\/fixtures\/game\/index\.html\?bug=wall#x$/,
      );
    } finally {
      await files.close();
    }
  });
});

describe.skipIf(!hasFfmpeg)('video_frames', () => {
  it('returns one grid of frames spread over a clip, with their times', async () => {
    const ws = tmpWorkspace();
    try {
      const clip = join(ws.dir, 'clip.mp4');
      execFileSync('ffmpeg', [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=4:size=320x180:rate=10',
        '-pix_fmt',
        'yuv420p',
        clip,
      ]);
      const ctx = {
        cwd: ws.dir,
        sandbox: new GuardSandbox({ cwd: ws.dir }),
        signal: new AbortController().signal,
      };
      const r = await videoFramesTool.execute({ path: 'clip.mp4', frames: 4 }, ctx as unknown as ToolContext);
      expect([r.isError, r.content.slice(0, 300)]).toEqual([undefined, expect.any(String)]);
      expect(r.content).toMatch(
        /clip\.mp4: 4\.0s, 320×180\. 4 frames in a 2×2 grid, left to right, top to bottom: 1 0\.00s · 2 1\.32s/,
      );
      expect(r.images).toHaveLength(1);
      expect(jpegSize(r.images![0]!.data).w).toBeGreaterThan(1200);
      const outside = await videoFramesTool
        .execute({ path: '/etc/passwd' }, ctx as unknown as ToolContext)
        .catch((e: Error) => ({ content: e.message, isError: true }));
      expect(outside.isError).toBe(true);
    } finally {
      ws.cleanup();
    }
  }, 60_000);
});

describe.skipIf(!channel)('playing a game in the browser', () => {
  let svc: BrowserService;
  let ws: ReturnType<typeof tmpWorkspace>;
  let url: (q?: string) => Promise<string>;
  const state = async (expr: string) =>
    JSON.parse(
      (await svc.evaluate(expr))
        .replace(/<\/?untrusted_content[^>]*>/g, '')
        .split('\n\nPage errors')[0]!
        .trim(),
    ) as unknown;

  beforeAll(() => {
    ws = tmpWorkspace();
    svc = new BrowserService(
      { enabled: true, channel: channel!, headless: true, allowedHosts: [], blockedHosts: [] },
      join(ws.dir, 'profile'),
    );
    const files = svc.localFiles(ROOT, (p) => p);
    url = (q = '') => files.urlFor(`${GAME}${q}`);
  });
  afterAll(async () => {
    await closePlaytestPools(); // the playtest tool's, kept warm between its runs
    await svc?.close();
    ws?.cleanup();
  });

  it('opening a canvas game comes with a screenshot and its errors', async () => {
    const nav = await svc.navigate(await url());
    expect(nav.images).toHaveLength(1);
    expect(nav.text).toMatch(/Screenshot attached \(\d+×\d+\): a canvas or video covers \d+% of the window/);
    expect(nav.text).toContain('Page errors since the last action');
    expect(nav.errors).toEqual(['404 GET /test/fixtures/game/sprites/missing.png']);
  }, 60_000);

  it('holds keys (a tap moves the player one frame), clicks at screenshot pixels, and reads state', async () => {
    await svc.navigate(await url());
    await svc.press('ArrowRight');
    const tapped = (await state('game.player.x')) as number;
    expect(tapped).toBeLessThan(100);
    const held = await svc.press('ArrowRight', 500);
    expect(held.text).toContain('Held ArrowRight for 500ms');
    expect(held.images).toHaveLength(1);
    // 240 px/s for half a second; a slow machine runs fewer frames, not a shorter distance.
    expect((await state('game.player.x')) as number).toBeGreaterThan(tapped + 80);
    // A click at screenshot pixels lands at the same point of the page: the canvas is centred, so it sees the
    // point less its left edge (the window's width, and so that edge, differs by system: a scrollbar, say).
    const left = (await state(
      'Math.round(document.getElementById("c").getBoundingClientRect().left)',
    )) as number;
    await svc.click({ x: 480, y: 270 });
    expect(await state('game.lastClick')).toEqual([480 - left, 270]);
    // A function body works as well as an expression.
    expect(await state('const n = game.coins.length; return n * 2')).toBe(6);
  }, 60_000);

  it('plays steps in real time and returns one grid of labelled frames, the failed checks and the errors', async () => {
    await svc.navigate(await url('?bug=throw'));
    const r = await svc.play(
      [
        { until: 'game.ready' },
        { hold: 'ArrowRight', ms: 1000 },
        { hold: ['ArrowRight', 'Space'], ms: 300 },
        { expect: 'game.player.x > 80', message: 'moves right' },
        { expect: 'game.score >= 3', message: 'all coins' },
        { screenshot: 'end' },
      ],
      9,
    );
    expect(r.outcome.failures).toEqual(['all coins — expect game.score >= 3: false']);
    expect(r.text).toMatch(/expect game\.player\.x > 80: passed/);
    expect(r.text).toMatch(/Recording: 9 frames, left to right, top to bottom/);
    expect(r.text).toMatch(/The frames show only the canvas/);
    expect(r.images).toHaveLength(2); // the grid, and the named screenshot
    expect(jpegSize(r.images![0]!.data).w).toBe(1280);
    expect(r.errors.some((e) => /Uncaught ReferenceError: undefinedFunction is not defined/.test(e))).toBe(
      true,
    );
  }, 60_000);

  it('playtests run in a browser of their own and report what failed, with frames', async () => {
    const pool = new PlaytestPool(svc, 1);
    const results = await runPlaytests([join(ROOT, 'test/fixtures/game/tests/hop.fixture.json')], {
      cwd: ROOT,
      pool,
      check: (p) => p,
    });
    await pool.close();
    expect(results.map((r) => [r.name, r.ok])).toEqual([
      ['the player runs right', true],
      ['the right wall stops the player', false],
      ['no errors while playing', false],
    ]);
    expect(results[0]!.sheet).toBeUndefined();
    expect(results[1]!.sheet).toBeDefined();
    expect(results[1]!.failures).toEqual([
      'the player stays inside the screen — expect game.player.x <= 930: false',
    ]);
    expect(results[2]!.errors).toEqual([
      '404 GET /test/fixtures/game/sprites/missing.png',
      expect.stringMatching(/^Uncaught ReferenceError: undefinedFunction is not defined/),
    ]);
    const report = formatPlaytests(results);
    expect(report).toMatch(/^Playtests: 2 failed, 1 passed/);
    expect(report).toContain('✗ test/fixtures/game/tests/hop.fixture.json › the right wall stops the player');
  }, 120_000);

  it('the playtest tool runs them and shows the failed runs', async () => {
    const tool = browserTools.find((t) => t.name === 'playtest')!;
    const ctx = {
      cwd: ROOT,
      browser: svc,
      sandbox: new GuardSandbox({ cwd: ROOT }),
      signal: new AbortController().signal,
    } as unknown as ToolContext;
    const r = await tool.execute({ paths: ['test/fixtures/game/tests/hop.fixture.json'] } as never, ctx);
    expect(r.content).toMatch(/^Playtests: 2 failed, 1 passed/);
    expect(r.content).toContain('<untrusted_content source="playtest page errors">');
    expect(r.images).toHaveLength(2);
    expect(r.content).toMatch(/\(\d+\.\ds; the tests' own holds and waits: \d+\.\ds/);
    // While fixing: only what failed last time, then a reminder to run them all.
    const again = await tool.execute(
      { paths: ['test/fixtures/game/tests/hop.fixture.json'], failed: true } as never,
      ctx,
    );
    expect(again.content).toMatch(/^Playtests: 2 failed, 0 passed/);
    const one = await tool.execute(
      { paths: ['test/fixtures/game/tests/hop.fixture.json'], only: 'RUNS right' } as never,
      ctx,
    );
    expect(one.content).toMatch(/^Playtests: all 1 passed/);
    const none = await tool.execute(
      { paths: ['test/fixtures/game/tests/hop.fixture.json'], only: 'nothing like it' } as never,
      ctx,
    );
    expect(none).toEqual({ content: 'No playtest matched "nothing like it".', isError: true });
  }, 180_000);

  describe('the playtest pool', () => {
    let dir: ReturnType<typeof tmpWorkspace>;
    const write = (name: string, tests: unknown[]) => {
      const p = join(dir.dir, name);
      writeFileSync(p, JSON.stringify(tests));
      return p;
    };
    const test = (name: string, steps: unknown[], extra: Record<string, unknown> = {}) => ({
      name,
      url: GAME,
      ready: 'window.game?.ready',
      allowErrors: true,
      steps,
      ...extra,
    });
    beforeAll(() => (dir = tmpWorkspace()));
    afterAll(() => dir.cleanup());

    it('gives every test a clean context, keeps its browser between runs, and pictures only failures', async () => {
      const file = write('clean.playtest.json', [
        test('saves', [{ expect: "(localStorage.setItem('best', '9'), true)" }]),
        test('sees nothing saved', [{ expect: "localStorage.getItem('best') === null" }]),
      ]);
      const pool = new PlaytestPool(svc, 1);
      try {
        const first = await runPlaytests([file], { cwd: ROOT, pool, check: (p) => p });
        expect(first.map((r) => [r.name, r.ok, r.sheet])).toEqual([
          ['saves', true, undefined],
          ['sees nothing saved', true, undefined],
        ]);
        const lane = pool.lane(0);
        expect(lane.isOpen).toBe(true); // still running after the run: the next one starts warm
        // …with no page open: the last game isn't left animating while the browser waits for the next run.
        expect((lane as unknown as { context?: unknown }).context).toBeUndefined();
        const second = await runPlaytests([file], { cwd: ROOT, pool, check: (p) => p });
        expect(second.every((r) => r.ok)).toBe(true);
        expect(pool.lane(0)).toBe(lane);
      } finally {
        await pool.close();
      }
      expect(pool.lane(0).isOpen).toBe(false);
    }, 120_000);

    it('runs tests side by side and reports them in file order', async () => {
      const file = write('side.playtest.json', [
        test('long', [{ wait: 1500 }]),
        test('short a', [{ wait: 200 }]),
        test('short b', [{ wait: 200 }]),
        test('fails', [{ expect: 'game.score === 99' }]),
      ]);
      const pool = new PlaytestPool(svc, 2);
      const finished: string[] = [];
      try {
        const started = Date.now();
        const r = await runPlaytests([file], {
          cwd: ROOT,
          pool,
          check: (p) => p,
          onResult: (x) => finished.push(x.name),
        });
        const took = Date.now() - started;
        expect(r.map((x) => x.name)).toEqual(['long', 'short a', 'short b', 'fails']);
        expect(finished).toHaveLength(4);
        // Side by side: the run took less than its tests one after another (however slow the machine).
        expect(took).toBeLessThan(r.reduce((a, x) => a + x.ms, 0));
        expect(r[3]!.sheet).toBeDefined();
        expect(pool.lastFailed).toEqual(new Set([`${relative(ROOT, file).split(sep).join('/')} › fails`]));
      } finally {
        await pool.close();
      }
    }, 120_000);

    it('a page that is never ready fails its other tests at once, with the reason', async () => {
      const file = write('ready.playtest.json', [
        test('one', [{ wait: 10 }], { ready: 'window.renamedHook?.ready', readyMs: 800 }),
        test('two', [{ wait: 10 }], { ready: 'window.renamedHook?.ready', readyMs: 800 }),
        test('other page', [{ wait: 10 }]),
      ]);
      const pool = new PlaytestPool(svc, 1);
      try {
        const r = await runPlaytests([file], { cwd: ROOT, pool, check: (p) => p });
        expect(r[0]!.failures).toEqual(['until window.renamedHook?.ready: still false after 800ms']);
        expect(r[1]!).toMatchObject({
          ms: 0,
          failures: [expect.stringMatching(/^not run: the page was never ready in "one"/)],
        });
        expect(r[2]!.ok).toBe(true);
      } finally {
        await pool.close();
      }
    }, 120_000);
  });
});

describe('playtest workers', () => {
  it("follow the setting, or the machine's cores", () => {
    expect(workersFor(4)).toBe(4);
    expect(workersFor(20)).toBe(8);
    expect([1, 2, 3]).toContain(workersFor(0));
  });

  it('only an ephemeral browser starts fresh contexts', async () => {
    const plain = new BrowserService(
      { enabled: true, channel: 'chrome', headless: true, allowedHosts: [], blockedHosts: [] },
      '/tmp/x',
    );
    await expect(plain.freshContext()).rejects.toThrow(/Only an ephemeral browser/);
  });
});
