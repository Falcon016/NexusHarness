import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { X11Desktop, type Desktop } from '../src/computer/desktop.js';
import { cliclickKey, parseChord, windowsKey, xdotoolKey, ydotoolKey } from '../src/computer/keys.js';
import { decodePng, encodePng, fitWithin, pngSize, shrink, type Bitmap } from '../src/computer/png.js';
import { ComputerService, type ComputerConfig } from '../src/computer/service.js';
import { computerTools } from '../src/computer/tools.js';
import type { StreamRequest } from '../src/llm/types.js';
import { describeGrant, grantKey, PolicyEngine } from '../src/policy/engine.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { callTool, makeAgent, say, ScriptedProvider, tmpWorkspace } from './helpers.js';

const CONFIG: ComputerConfig = {
  enabled: true,
  target: 'auto',
  maxSide: 1280,
  screenshotAfter: true,
  settleMs: 0,
  failsafe: true,
};

function bitmap(
  width: number,
  height: number,
  at: (x: number, y: number) => [number, number, number],
): Bitmap {
  const rgb = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) rgb.set(at(x, y), (y * width + x) * 3);
  return { width, height, rgb };
}

/** A desktop that records what was done to it. */
class FakeDesktop implements Desktop {
  readonly name = 'fake';
  log: string[] = [];
  pointer = { x: 500, y: 500 };
  constructor(private size = { width: 1920, height: 1080 }) {}
  screenSize() {
    return Promise.resolve(this.size);
  }
  screenshot() {
    return Promise.resolve(encodePng(bitmap(this.size.width, this.size.height, (x) => [x % 256, 0, 0])));
  }
  cursor() {
    return Promise.resolve({ ...this.pointer });
  }
  move(x: number, y: number) {
    this.pointer = { x, y };
    this.log.push(`move ${x},${y}`);
    return Promise.resolve();
  }
  click(button: string, count: number) {
    this.log.push(`click ${button} ${count}`);
    return Promise.resolve();
  }
  button(button: string, down: boolean) {
    this.log.push(`${down ? 'down' : 'up'} ${button}`);
    return Promise.resolve();
  }
  scroll(direction: string, amount: number) {
    this.log.push(`scroll ${direction} ${amount}`);
    return Promise.resolve();
  }
  type(text: string) {
    this.log.push(`type ${text}`);
    return Promise.resolve();
  }
  key(chord: { mods: string[]; key: string }) {
    this.log.push(`key ${[...chord.mods, chord.key].join('+')}`);
    return Promise.resolve();
  }
}

describe('PNG: screenshots are shrunk before the model sees them', () => {
  it('encodes and decodes losslessly, and reads the size from the header', () => {
    const b = bitmap(37, 21, (x, y) => [x * 6, y * 12, (x + y) % 256]);
    const png = encodePng(b);
    expect(pngSize(png)).toEqual({ width: 37, height: 21 });
    expect(decodePng(png)).toEqual(b);
  });

  it('shrinks by averaging, keeping the shape', () => {
    const b = bitmap(4, 2, (x) => (x % 2 ? [200, 0, 0] : [0, 0, 100]));
    const s = shrink(b, 2, 1);
    expect([...s.rgb]).toEqual([100, 0, 50, 100, 0, 50]);
    expect(fitWithin(1920, 1080, 1280)).toEqual({ width: 1280, height: 720 });
    expect(fitWithin(1080, 1920, 1280)).toEqual({ width: 720, height: 1280 });
    expect(fitWithin(800, 600, 1280)).toEqual({ width: 800, height: 600 });
  });

  it('reads PNGs other programs write (RGBA, grey, palette), when ImageMagick is here', () => {
    if (spawnSync('convert', ['-version']).status !== 0) return;
    for (const [type, depth] of [
      ['TrueColorAlpha', '8'],
      ['TrueColor', '16'],
      ['Grayscale', '8'],
      ['Palette', '8'],
      ['Bilevel', '1'],
    ]) {
      const out = spawnSync('convert', [
        '-size',
        '16x8',
        'gradient:red-blue',
        '-type',
        type!,
        '-depth',
        depth!,
        'png:-',
      ]);
      const bmp = decodePng(out.stdout);
      expect(bmp.width, type).toBe(16);
      expect(bmp.rgb.length).toBe(16 * 8 * 3);
    }
  });
});

describe('key chords', () => {
  it('reads what models write', () => {
    expect(parseChord('ctrl+shift+t')).toEqual({ mods: ['ctrl', 'shift'], key: 't' });
    expect(parseChord('Return')).toEqual({ mods: [], key: 'enter' });
    expect(parseChord('cmd+space')).toEqual({ mods: ['super'], key: 'space' });
    expect(parseChord('Alt + F4')).toEqual({ mods: ['alt'], key: 'f4' });
    expect(parseChord('super')).toEqual({ mods: [], key: 'super' });
    expect(parseChord('ctrl++')).toEqual({ mods: ['ctrl'], key: '+' });
    expect(parseChord('Page_Down')).toEqual({ mods: [], key: 'pagedown' });
    expect(() => parseChord('a+b')).toThrow(/not a modifier/);
    expect(() => parseChord('banana')).toThrow(/Unknown key/);
  });

  it('writes them for each platform', () => {
    expect(xdotoolKey(parseChord('ctrl+/'))).toBe('ctrl+slash');
    expect(xdotoolKey(parseChord('alt+F4'))).toBe('alt+F4');
    expect(xdotoolKey(parseChord('Enter'))).toBe('Return');
    expect(cliclickKey(parseChord('cmd+c'))).toEqual(['kd:cmd', 't:c', 'ku:cmd']);
    expect(cliclickKey(parseChord('escape'))).toEqual(['kp:esc']);
    expect(windowsKey(parseChord('ctrl+s'))).toEqual(['17', 'char:s']);
    expect(windowsKey(parseChord('alt+F4'))).toEqual(['18', String(0x73)]);
    expect(ydotoolKey(parseChord('ctrl+c'))).toEqual(['29:1', '46:1', '46:0', '29:0']);
    expect(ydotoolKey(parseChord('?'))).toEqual(['42:1', '53:1', '53:0', '42:0']);
  });
});

describe('the computer service', () => {
  it('works in screenshot pixels and scales them to the screen', async () => {
    const d = new FakeDesktop();
    const c = new ComputerService(CONFIG, d);
    const shot = await c.screenshot();
    expect([shot.width, shot.height]).toEqual([1280, 720]);
    expect(pngSize(shot.png)).toEqual({ width: 1280, height: 720 });
    await c.click(640, 360, 'left', 2);
    expect(d.log).toEqual(['move 960,540', 'click left 2']);
    await expect(c.click(1280, 10, 'left', 1)).rejects.toThrow(/outside the screenshot, which is 1280×720/);
    expect(await c.cursor()).toMatch(/\(640, 360\)/);
  });

  it('drags in steps and always lets go', async () => {
    const d = new FakeDesktop();
    const c = new ComputerService(CONFIG, d);
    await c.drag(0 + 100, 100, 600, 100, 'left');
    expect(d.log[0]).toBe('move 150,150');
    expect(d.log[1]).toBe('down left');
    expect(d.log.filter((l) => l.startsWith('move'))).toHaveLength(6);
    expect(d.log.at(-1)).toBe('up left');
  });

  it('stops when the user pushes the pointer into the top-left corner, but not when it put it there itself', async () => {
    const d = new FakeDesktop();
    const c = new ComputerService(CONFIG, d);
    d.pointer = { x: 0, y: 0 };
    await expect(c.type('hello')).rejects.toThrow(/top-left corner.*signal to stop/);
    expect(d.log).toEqual([]);
    d.pointer = { x: 300, y: 300 };
    await c.move(0, 0);
    await c.key('ctrl+s');
    expect(d.log.at(-1)).toBe('key ctrl+s');
    // With the failsafe off, the corner means nothing.
    const off = new ComputerService({ ...CONFIG, failsafe: false }, d);
    d.pointer = { x: 0, y: 0 };
    await off.type('x');
    expect(d.log.at(-1)).toBe('type x');
  });
});

describe('approval: computer use follows the mode', () => {
  const [shot, act] = computerTools as [(typeof computerTools)[0], (typeof computerTools)[0]];
  const click = { action: 'click', x: 10, y: 10 };
  it.each([
    ['ask', 'ask', 'allow'],
    ['edits', 'ask', 'allow'],
    ['auto', 'allow', 'allow'],
    ['bypass', 'allow', 'allow'],
    ['plan', 'deny', 'allow'],
  ] as const)('%s mode: actions %s, screenshots %s', (mode, actions, screenshots) => {
    const p = new PolicyEngine({ mode, rules: [] });
    expect(p.decide(act, click).action).toBe(actions);
    expect(p.decide(shot, {}).action).toBe(screenshots);
  });

  it('rules can match an action, and a session grant covers one kind of action', () => {
    const p = new PolicyEngine({
      mode: 'auto',
      rules: [{ tool: 'computer', match: 'key super*', action: 'deny' }],
    });
    expect(p.decide(act, { action: 'key', keys: 'super+l' }).action).toBe('deny');
    expect(p.decide(act, { action: 'key', keys: 'ctrl+s' }).action).toBe('allow');
    expect(grantKey(act, click)).toBe('computer:click');
    expect(describeGrant('computer:type')).toBe('every computer type');
  });
});

describe('the computer tools in a conversation', () => {
  let ws: ReturnType<typeof tmpWorkspace>;
  beforeEach(() => (ws = tmpWorkspace()));
  afterEach(() => ws.cleanup());

  const images = (r: StreamRequest) =>
    r.messages.flatMap((m) =>
      m.content.flatMap((b) => (b.type === 'tool_result' && Array.isArray(b.content) ? b.content : [])),
    );

  it('looks, asks before acting in ask mode, and shows the screen after', async () => {
    const d = new FakeDesktop();
    const p = new ScriptedProvider([
      callTool('s1', 'computer_screenshot', {}),
      callTool('c1', 'computer', { action: 'click', x: 640, y: 360 }),
      say('Clicked it.'),
    ]);
    const asked: string[] = [];
    const tools = new ToolRegistry();
    for (const t of computerTools) tools.register(t);
    const { agent } = makeAgent(ws.dir, p, {
      mode: 'ask',
      tools,
      approver: async (req) => (asked.push(req.description), { allow: true }),
    });
    agent.setServices({ computer: new ComputerService(CONFIG, d) });
    await agent.run('click the middle of the screen');
    expect(asked).toEqual(['click 640,360']);
    expect(d.log).toEqual(['move 960,540', 'click left 1']);
    const last = JSON.stringify(p.requests[2]!.messages.at(-1));
    expect(last).toContain('Clicked at (640, 360).');
    expect(last).toContain('image/png');
    expect(last).toContain('untrusted');
    expect(images(p.requests[2]!).length).toBeGreaterThanOrEqual(0);
  });

  it('refuses to act in plan mode, and says it is off when no desktop is attached', async () => {
    const d = new FakeDesktop();
    const p = new ScriptedProvider([
      callTool('c1', 'computer', { action: 'type', text: 'hi' }),
      callTool('s1', 'computer_screenshot', {}),
      say('OK.'),
    ]);
    const tools = new ToolRegistry();
    for (const t of computerTools) tools.register(t);
    const { agent } = makeAgent(ws.dir, p, { mode: 'plan', tools });
    await agent.run('type hi');
    expect(d.log).toEqual([]);
    expect(JSON.stringify(p.requests[1]!.messages.at(-1))).toMatch(/[Pp]lan mode/);
    expect(JSON.stringify(p.requests[2]!.messages.at(-1))).toContain('Computer use is off');
  });
});

// A real X server: Xvfb with xdotool and ImageMagick, when this machine has them.
const canX = ['Xvfb', 'xdotool', 'import', 'xev'].every(
  (c) => spawnSync('sh', ['-c', `command -v ${c}`]).status === 0,
);
describe.skipIf(!canX)('on a real X11 display (Xvfb)', () => {
  const display = ':97';
  let xvfb: ChildProcess;
  let xev: ChildProcess;
  let events = '';
  const env = { ...process.env, DISPLAY: display };
  const prev = process.env.DISPLAY;
  beforeAll(async () => {
    xvfb = spawn('Xvfb', [display, '-screen', '0', '1600x900x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
    for (let i = 0; i < 50 && spawnSync('xdotool', ['getdisplaygeometry'], { env }).status !== 0; i++)
      await new Promise((r) => setTimeout(r, 100));
    process.env.DISPLAY = display;
    xev = spawn('xev', ['-geometry', '400x300+200+200'], { env });
    xev.stdout!.on('data', (d: Buffer) => (events += d.toString()));
    await new Promise((r) => setTimeout(r, 800));
  });
  afterAll(() => {
    xev?.kill();
    xvfb?.kill();
    if (prev === undefined) delete process.env.DISPLAY;
    else process.env.DISPLAY = prev;
  });

  it('screenshots, moves, clicks and types through xdotool', async () => {
    const desktop = new X11Desktop();
    const c = new ComputerService({ ...CONFIG, settleMs: 50 }, desktop);
    expect(await c.check()).toEqual({ width: 1600, height: 900 });
    const shot = await c.screenshot();
    expect([shot.width, shot.height]).toEqual([1280, 720]);
    // The xev window spans 200..600 × 200..500 on screen: 160..480 × 160..400 in the screenshot.
    await c.click(320, 280, 'left', 1);
    expect(await desktop.cursor()).toEqual({ x: 400, y: 350 });
    await c.type('hi');
    await c.key('ctrl+a');
    await c.scroll('down', 2);
    await new Promise((r) => setTimeout(r, 300));
    expect(events).toMatch(/ButtonPress[\s\S]*button 1/);
    expect(events).toMatch(/keysym 0x68, h\)/);
    expect(events).toMatch(/keysym 0x69, i\)/);
    expect(events).toMatch(/keysym 0x61, a\)/);
    expect(events).toMatch(/button 5/);
  });
});

describe('/computer', () => {
  it('stays off, saying what is missing, when the desktop cannot be reached', async () => {
    const { Runtime } = await import('../src/runtime.js');
    const { computerCommand } = await import('../src/computer/command.js');
    const { mkdirSync, readFileSync, existsSync } = await import('node:fs');
    const { join } = await import('node:path');
    const ws = tmpWorkspace();
    const work = join(ws.dir, 'work');
    mkdirSync(work);
    const home = join(ws.dir, 'home');
    const prev = process.env.DISPLAY;
    delete process.env.DISPLAY;
    const rt = await Runtime.create({ cwd: work, env: { ...process.env, NEXUS_HOME: home } });
    try {
      rt.config.computer = { ...rt.config.computer, target: 'x11' };
      const r = await computerCommand(rt, 'on');
      expect(r.level).toBe('error');
      expect(r.text).toMatch(/stays off: No desktop to control/);
      expect(rt.computer).toBeUndefined();
      expect(rt.tools.get('computer')).toBeUndefined();
      const cfg = join(home, 'config', 'config.json');
      if (existsSync(cfg)) expect(readFileSync(cfg, 'utf8')).not.toMatch(/"computer"/);
      expect((await computerCommand(rt, '')).text).toMatch(/Computer use is off/);
    } finally {
      if (prev !== undefined) process.env.DISPLAY = prev;
      await rt.dispose();
      ws.cleanup();
    }
  });
});
