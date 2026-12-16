import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { imagePaths, withAttachedImages } from '../src/agent/attachments.js';
import { isHarnessNote } from '../src/agent/notes.js';
import { BrowserService } from '../src/browser/service.js';
import { gridStep } from '../src/browser/visual.js';
import type { Message } from '../src/llm/types.js';
import { toWireMessages } from '../src/llm/wire.js';
import { findBrowser, makeAgent, say, ScriptedProvider, tmpWorkspace } from './helpers.js';

const ROOT = resolve(import.meta.dirname, '..');
const channel = findBrowser();
// A 1×1 PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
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

describe('images the user points to', () => {
  it('finds @-mentions, quoted paths, Windows paths with spaces and plain ones, in order, not URLs', () => {
    expect(
      imagePaths(
        'the sail in @shots/sail.png is off; compare "art/ref image.jpg" and ' +
          'C:\\Users\\me\\Pictures\\Screenshots\\Screenshot 2026-12-15 193301.png, also ./a.webp and ' +
          'https://example.com/x.png and @shots/sail.png again',
      ),
    ).toEqual([
      'shots/sail.png',
      'art/ref image.jpg',
      'C:\\Users\\me\\Pictures\\Screenshots\\Screenshot 2026-12-15 193301.png',
      './a.webp',
    ]);
    expect(imagePaths('no pictures here, just main.ts and a sentence.')).toEqual([]);
  });

  it('attaches what exists and is allowed, with a line naming each, at most four', () => {
    const ws = tmpWorkspace();
    try {
      mkdirSync(join(ws.dir, 'shots'));
      for (const n of ['a', 'b', 'c', 'd', 'e']) writeFileSync(join(ws.dir, 'shots', `${n}.png`), PNG);
      writeFileSync(join(ws.dir, 'shots', 'empty.png'), '');
      writeFileSync(join(ws.dir, 'secret.png'), PNG);
      const check = (p: string) => {
        if (p.endsWith('secret.png')) throw new Error('denied');
        return p;
      };
      const one = withAttachedImages(
        'look at @shots/a.png and @missing.png and @secret.png and @shots/empty.png',
        {
          cwd: ws.dir,
          check,
        },
      );
      expect(one.attached).toEqual(['shots/a.png']);
      expect(one.blocks).toEqual([
        { type: 'text', text: 'look at @shots/a.png and @missing.png and @secret.png and @shots/empty.png' },
        { type: 'text', text: '[The user attached shots/a.png:]' },
        { type: 'image', mediaType: 'image/png', data: PNG.toString('base64') },
      ]);
      expect(isHarnessNote('[The user attached shots/a.png:]')).toBe(true);
      const many = withAttachedImages('@shots/a.png @shots/b.png @shots/c.png @shots/d.png @shots/e.png', {
        cwd: ws.dir,
        check,
      });
      expect(many.attached).toHaveLength(4);
    } finally {
      ws.cleanup();
    }
  });

  it("the agent attaches them to the user's message, says so, and leaves its own messages alone", async () => {
    const ws = tmpWorkspace();
    try {
      writeFileSync(join(ws.dir, 'bug.png'), PNG);
      const p = new ScriptedProvider([say('I see it.'), say('Ok.')]);
      const { agent, events } = makeAgent(ws.dir, p);
      await agent.run('the sail is off, see @bug.png');
      const first = p.requests[0]!.messages.at(-1)!;
      expect(first.content.map((b) => b.type)).toEqual(['text', 'text', 'image']);
      expect(events).toContainEqual({ type: 'attached', files: ['bug.png'] });
      await agent.run('[Goal] keep going with @bug.png');
      expect(p.requests[1]!.messages.at(-1)!.content.map((b) => b.type)).toEqual(['text']);
    } finally {
      ws.cleanup();
    }
  });
});

describe('images as the model server gets them', () => {
  it('each tool image comes after a line naming its tool and what it is', () => {
    const img = (data: string, caption?: string) => ({
      mediaType: 'image/jpeg',
      data,
      ...(caption ? { caption } : {}),
    });
    const msgs: Message[] = [
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'a', name: 'browser_play', input: {} },
          { type: 'tool_use', id: 'b', name: 'browser_screenshot', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            toolUseId: 'a',
            content: 'Played 3 steps in 1.2s:\n…',
            images: [img('g', 'a recording of the play: 9 frames'), img('s')],
          },
          { type: 'tool_result', toolUseId: 'b', content: '\nZoomed in on 1,2 to 3,4.', images: [img('z')] },
        ],
      },
    ];
    const wire = toWireMessages(msgs);
    expect(wire.map((m) => m.role)).toEqual(['assistant', 'tool', 'tool', 'user']);
    const parts = (wire[3]!.content as { type: string; text?: string; image_url?: { url: string } }[]).map(
      (p) => (p.type === 'text' ? p.text : p.image_url!.url),
    );
    expect(parts).toEqual([
      'Image 1 of 2 from browser_play: a recording of the play: 9 frames',
      'data:image/jpeg;base64,g',
      'Image 2 of 2 from browser_play: Played 3 steps in 1.2s:',
      'data:image/jpeg;base64,s',
      'Image from browser_screenshot: Zoomed in on 1,2 to 3,4.',
      'data:image/jpeg;base64,z',
    ]);
  });

  it('grid steps give a handful of lines', () => {
    expect([80, 240, 800, 1280, 4000].map((s) => gridStep(s))).toEqual([10, 50, 100, 200, 250]);
    expect(gridStep(1280, 12)).toBe(200);
  });
});

describe.skipIf(!channel)('looking closely in the browser', () => {
  let svc: BrowserService;
  let ws: ReturnType<typeof tmpWorkspace>;
  let url: string;
  const value = async (expr: string) =>
    JSON.parse(
      (await svc.evaluate(expr)).replace(/<\/?untrusted_content[^>]*>/g, '').split('\n\nPage errors')[0]!,
    ) as unknown;

  beforeAll(async () => {
    ws = tmpWorkspace();
    svc = new BrowserService(
      { enabled: true, channel: channel!, headless: true, allowedHosts: [], blockedHosts: [] },
      join(ws.dir, 'profile'),
    );
    url = await svc.localFiles(ROOT, (p) => p).urlFor('test/fixtures/game/index.html');
  });
  afterAll(async () => {
    await svc?.close();
    ws?.cleanup();
  });

  it('draws a grid, zooms on a region, and compares with the previous screenshot', async () => {
    await svc.navigate(url);
    const plain = await svc.look({});
    expect(plain.images![0]!.caption).toMatch(/^Screenshot of .* \(\d+×\d+\)\.$/);
    const grid = await svc.look({ grid: true });
    expect(grid.text).toContain('A coordinate grid is drawn over it');
    expect(jpegSize(grid.images![0]!.data)).toEqual(jpegSize(plain.images![0]!.data));
    expect(grid.images![0]!.data).not.toBe(plain.images![0]!.data);

    const zoom = await svc.look({ region: [400, 380, 240, 120], grid: true });
    expect(zoom.text).toMatch(/^Zoomed in on 400,380 to 640,500 of the screenshot, 4\.0× \(960×480\)/);
    expect(jpegSize(zoom.images![0]!.data)).toEqual({ w: 960, h: 480 });
    expect(zoom.images![0]!.caption).toMatch(/^a close-up of 400,380 to 640,500 .*with a grid/);
    await expect(svc.look({ region: [5000, 5000, 10, 10] })).rejects.toThrow(/outside the window/);

    await svc.press('ArrowRight', 400);
    const cmp = await svc.look({ compare: true });
    expect(cmp.text).toContain('before on the left, now on the right');
    expect(jpegSize(cmp.images![0]!.data).w).toBe(1280);
    expect(cmp.images![0]!.caption).toMatch(/side by side: before \(left, \d+s ago\) and now \(right\)$/);
  }, 90_000);

  it('a pixel ratio set with resize lasts through reloads and screenshots, and a plain resize clears it', async () => {
    await svc.navigate(url);
    const r = await svc.resize(1280, 720, 2);
    expect(r.text).toMatch(/at 2× pixel density.*reload the page/);
    await svc.navigate(url);
    expect(await value('[devicePixelRatio, innerWidth]')).toEqual([2, 1280]);
    await svc.look({ region: [0, 0, 200, 100] });
    await svc.look({});
    expect(await value('devicePixelRatio')).toBe(2);
    await svc.resize(1024, 640);
    expect(await value('[devicePixelRatio, innerWidth]')).toEqual([1, 1024]);
  }, 90_000);
});
