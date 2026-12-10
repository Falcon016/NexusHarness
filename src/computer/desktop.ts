/**
 * The desktop, per platform: screenshots and mouse and keyboard input through each system's own tools.
 *
 * - Linux on X11 (Linux Mint, Ubuntu on Xorg…): xdotool, plus one screenshot tool (ImageMagick's import, maim,
 *   scrot or gnome-screenshot).
 * - Linux on Wayland: grim and ydotool. Untested: Wayland does not let ordinary programs read the pointer, so
 *   its position is tracked here.
 * - Windows, and WSL driving the Windows desktop: PowerShell with a small C# helper (compiled once into %TEMP%).
 * - macOS: screencapture and cliclick (brew install cliclick); scrolling through JavaScript for Automation.
 *
 * Coordinates here are the input system's own (X11/Windows pixels, macOS points). Scaling to what the model sees
 * is the service's job.
 */
import { execFile } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliclickKey, parseChord, windowsKey, xdotoolKey, ydotoolKey, type Chord } from './keys.js';
import { WINDOWS_HELPER } from './windows-helper.js';

export type Button = 'left' | 'right' | 'middle';
export type Direction = 'up' | 'down' | 'left' | 'right';

export interface Desktop {
  readonly name: string;
  /** The input coordinate space: what move() and click() take. */
  screenSize(): Promise<{ width: number; height: number }>;
  /** A PNG of the (primary) screen, at whatever resolution the system gives. */
  screenshot(): Promise<Buffer>;
  cursor(): Promise<{ x: number; y: number }>;
  move(x: number, y: number): Promise<void>;
  /** Click at the pointer, `count` times (2 = double click). */
  click(button: Button, count: number): Promise<void>;
  /** Hold or let go of a button at the pointer (for dragging). */
  button(button: Button, down: boolean): Promise<void>;
  scroll(direction: Direction, amount: number): Promise<void>;
  type(text: string): Promise<void>;
  key(chord: Chord): Promise<void>;
}

/** Runs a program and returns its output. Replaceable in tests. */
export type Runner = (
  cmd: string,
  args: string[],
  opts?: { input?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv },
) => Promise<Buffer>;

export const runProgram: Runner = (cmd, args, opts = {}) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      cmd,
      args,
      {
        encoding: 'buffer',
        maxBuffer: 64 * 1024 * 1024,
        timeout: opts.timeoutMs ?? 20_000,
        windowsHide: true,
        ...(opts.env ? { env: opts.env } : {}),
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = stderr.toString().trim().split('\n').slice(-3).join(' ');
          const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
          reject(new Error(missing ? `${cmd} is not installed` : `${cmd} failed: ${detail || err.message}`));
        } else resolve(stdout);
      },
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });

async function has(run: Runner, cmd: string): Promise<boolean> {
  try {
    await run('sh', ['-c', `command -v ${cmd}`], { timeoutMs: 5000 });
    return true;
  } catch {
    return false;
  }
}

function tempFile(ext: string): string {
  return join(tmpdir(), `nexus-screen-${process.pid}-${Date.now()}.${ext}`);
}

// ---- X11 --------------------------------------------------------------------------------------------

const X_BUTTON: Record<Button, string> = { left: '1', middle: '2', right: '3' };
const X_WHEEL: Record<Direction, string> = { up: '4', down: '5', left: '6', right: '7' };

export class X11Desktop implements Desktop {
  readonly name = 'X11';
  private shooter: string | undefined;
  constructor(private run: Runner = runProgram) {}

  private xdo(args: string[]): Promise<Buffer> {
    return this.run('xdotool', args);
  }
  async screenSize() {
    const [w, h] = (await this.xdo(['getdisplaygeometry'])).toString().trim().split(/\s+/).map(Number);
    if (!w || !h) throw new Error('xdotool did not report the screen size');
    return { width: w, height: h };
  }
  async screenshot(): Promise<Buffer> {
    this.shooter ??= await this.pickShooter();
    if (this.shooter === 'import') return this.run('import', ['-silent', '-window', 'root', 'png:-']);
    if (this.shooter === 'maim') return this.run('maim', ['--hidecursor', '--format', 'png']);
    const file = tempFile('png');
    try {
      if (this.shooter === 'scrot') await this.run('scrot', ['--overwrite', file]);
      else await this.run('gnome-screenshot', ['-f', file]);
      return readFileSync(file);
    } finally {
      rmSync(file, { force: true });
    }
  }
  private async pickShooter(): Promise<string> {
    for (const c of ['import', 'maim', 'scrot', 'gnome-screenshot']) if (await has(this.run, c)) return c;
    throw new Error(
      'No screenshot tool found. Install one: sudo apt install imagemagick (or maim, scrot, gnome-screenshot)',
    );
  }
  async cursor() {
    const out = (await this.xdo(['getmouselocation', '--shell'])).toString();
    return { x: Number(/X=(\d+)/.exec(out)?.[1] ?? 0), y: Number(/Y=(\d+)/.exec(out)?.[1] ?? 0) };
  }
  async move(x: number, y: number) {
    await this.xdo(['mousemove', '--sync', String(x), String(y)]);
  }
  async click(button: Button, count: number) {
    await this.xdo(['click', '--repeat', String(count), '--delay', '90', X_BUTTON[button]]);
  }
  async button(button: Button, down: boolean) {
    await this.xdo([down ? 'mousedown' : 'mouseup', X_BUTTON[button]]);
  }
  async scroll(direction: Direction, amount: number) {
    await this.xdo(['click', '--repeat', String(amount), '--delay', '30', X_WHEEL[direction]]);
  }
  async type(text: string) {
    await this.xdo(['type', '--delay', '12', '--', text]);
  }
  async key(chord: Chord) {
    await this.xdo(['key', '--clearmodifiers', xdotoolKey(chord)]);
  }
}

// ---- Wayland (untested) -----------------------------------------------------------------------------

const Y_BUTTON: Record<Button, number> = { left: 0x00, right: 0x01, middle: 0x02 };

export class WaylandDesktop implements Desktop {
  readonly name = 'Wayland (grim + ydotool)';
  private at = { x: 0, y: 0 };
  private size: { width: number; height: number } | undefined;
  constructor(private run: Runner = runProgram) {}

  async screenSize() {
    if (!this.size) {
      const png = await this.screenshot();
      this.size = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
    }
    return this.size;
  }
  screenshot() {
    return this.run('grim', ['-t', 'png', '-']);
  }
  cursor() {
    return Promise.resolve({ ...this.at });
  }
  async move(x: number, y: number) {
    // Absolute moves are unreliable with pointer acceleration: go to the corner, then move by the distance.
    await this.run('ydotool', ['mousemove', '--absolute', '-x', '0', '-y', '0']);
    await this.run('ydotool', ['mousemove', '-x', String(x), '-y', String(y)]);
    this.at = { x, y };
  }
  async click(button: Button, count: number) {
    await this.run('ydotool', [
      'click',
      '--repeat',
      String(count),
      '--next-delay',
      '90',
      `0x${(0xc0 | Y_BUTTON[button]).toString(16)}`,
    ]);
  }
  async button(button: Button, down: boolean) {
    await this.run('ydotool', ['click', `0x${((down ? 0x40 : 0x80) | Y_BUTTON[button]).toString(16)}`]);
  }
  async scroll(direction: Direction, amount: number) {
    const dy = direction === 'up' ? amount : direction === 'down' ? -amount : 0;
    const dx = direction === 'right' ? amount : direction === 'left' ? -amount : 0;
    await this.run('ydotool', ['mousemove', '--wheel', '-x', String(dx), '-y', String(dy)]);
  }
  async type(text: string) {
    await this.run('ydotool', ['type', '--key-delay', '12', '--', text]);
  }
  async key(chord: Chord) {
    await this.run('ydotool', ['key', ...ydotoolKey(chord)]);
  }
}

// ---- macOS ------------------------------------------------------------------------------------------

export class MacDesktop implements Desktop {
  readonly name = 'macOS';
  constructor(private run: Runner = runProgram) {}

  private cli(args: string[]): Promise<Buffer> {
    return this.run('cliclick', args).catch((e: Error) => {
      throw /not installed/.test(e.message)
        ? new Error('cliclick is not installed: brew install cliclick')
        : e;
    });
  }
  async screenSize() {
    // In points, which is what cliclick takes (a Retina screenshot has twice as many pixels).
    const out = (
      await this.run('osascript', ['-e', 'tell application "Finder" to get bounds of window of desktop'])
    ).toString();
    const n = out.split(',').map((s) => Number(s.trim()));
    if (n.length < 4 || !n[2] || !n[3]) throw new Error('Could not read the screen size');
    return { width: n[2], height: n[3] };
  }
  async screenshot(): Promise<Buffer> {
    const file = tempFile('png');
    try {
      await this.run('screencapture', ['-x', '-m', '-t', 'png', file]);
      return readFileSync(file);
    } finally {
      rmSync(file, { force: true });
    }
  }
  async cursor() {
    const [x, y] = (await this.cli(['p'])).toString().trim().split(',').map(Number);
    return { x: x ?? 0, y: y ?? 0 };
  }
  async move(x: number, y: number) {
    await this.cli([`m:${x},${y}`]);
  }
  async click(button: Button, count: number) {
    if (button === 'middle') throw new Error('Middle click is not available on macOS (cliclick)');
    const cmd = button === 'right' ? 'rc' : count >= 3 ? 'tc' : count === 2 ? 'dc' : 'c';
    await this.cli([`${cmd}:.`]);
  }
  async button(button: Button, down: boolean) {
    if (button !== 'left') throw new Error('Only the left button can drag on macOS (cliclick)');
    await this.cli([`${down ? 'dd' : 'du'}:.`]);
  }
  async scroll(direction: Direction, amount: number) {
    const dy = direction === 'up' ? amount : direction === 'down' ? -amount : 0;
    const dx = direction === 'left' ? amount : direction === 'right' ? -amount : 0;
    const js = `ObjC.import('CoreGraphics'); $.CGEventPost(0, $.CGEventCreateScrollWheelEvent(null, 0, 2, ${dy * 3}, ${dx * 3}));`;
    await this.run('osascript', ['-l', 'JavaScript', '-e', js]);
  }
  async type(text: string) {
    await this.cli(['-w', '12', `t:${text}`]);
  }
  async key(chord: Chord) {
    await this.cli(cliclickKey(chord));
  }
}

// ---- Windows (native, or from WSL) ----------------------------------------------------------------------

export class WindowsDesktop implements Desktop {
  readonly name: string;
  constructor(
    private run: Runner = runProgram,
    private exe = process.platform === 'win32' ? 'powershell.exe' : 'powershell.exe',
    wsl = process.platform !== 'win32',
  ) {
    this.name = wsl ? 'Windows (from WSL)' : 'Windows';
  }

  /** One PowerShell run of the helper with one request; returns what it prints. */
  private async call(req: Record<string, unknown>): Promise<string> {
    const json = JSON.stringify(req).replace(/'/g, "''");
    const script = `$ErrorActionPreference = 'Stop'\n$req = '${json}' | ConvertFrom-Json\n${WINDOWS_HELPER}`;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const out = await this.run(
      this.exe,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      {
        timeoutMs: 30_000,
      },
    );
    return out.toString().trim();
  }
  async screenSize() {
    const [w, h] = (await this.call({ op: 'size' })).split(/\s+/).map(Number);
    if (!w || !h) throw new Error('Could not read the screen size');
    return { width: w, height: h };
  }
  async screenshot() {
    return Buffer.from(await this.call({ op: 'shot' }), 'base64');
  }
  async cursor() {
    const [x, y] = (await this.call({ op: 'cursor' })).split(/\s+/).map(Number);
    return { x: x ?? 0, y: y ?? 0 };
  }
  async move(x: number, y: number) {
    await this.call({ op: 'move', x, y });
  }
  async click(button: Button, count: number) {
    await this.call({ op: 'click', button, count });
  }
  async button(button: Button, down: boolean) {
    await this.call({ op: down ? 'down' : 'up', button });
  }
  async scroll(direction: Direction, amount: number) {
    await this.call({ op: 'scroll', direction, amount });
  }
  async type(text: string) {
    await this.call({ op: 'type', text });
  }
  async key(chord: Chord) {
    await this.call({ op: 'key', keys: windowsKey(chord) });
  }
}

export type DesktopTarget = 'auto' | 'x11' | 'wayland' | 'windows' | 'macos';

function isWsl(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    return /microsoft/i.test(readFileSync('/proc/version', 'utf8'));
  } catch {
    return false;
  }
}

/** The desktop for this machine, or an error that says what is missing. */
export function pickDesktop(
  target: DesktopTarget = 'auto',
  env = process.env,
  run: Runner = runProgram,
): Desktop {
  const t =
    target !== 'auto'
      ? target
      : process.platform === 'win32' || isWsl()
        ? 'windows'
        : process.platform === 'darwin'
          ? 'macos'
          : env.WAYLAND_DISPLAY && !env.DISPLAY
            ? 'wayland'
            : 'x11';
  if (t === 'windows') return new WindowsDesktop(run);
  if (t === 'macos') return new MacDesktop(run);
  if (t === 'wayland') return new WaylandDesktop(run);
  if (!env.DISPLAY)
    throw new Error(
      'No desktop to control: DISPLAY is not set (no X11 session). Run NexusHarness from a terminal inside your desktop session.',
    );
  return new X11Desktop(run);
}

export { parseChord };
