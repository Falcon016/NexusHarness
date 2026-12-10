/**
 * Computer use: the model sees the screen as a picture and works the mouse and keyboard.
 *
 * Screenshots are shrunk so their longer side is at most `maxSide` pixels (a local model pays for every one), and
 * the model gives coordinates in the picture it saw; they are scaled back to the screen here. Every action goes
 * through the approval mode like any other tool (the agent asks first in ask mode, refuses in plan mode).
 *
 * The stop signal: push the mouse into the top-left corner of the screen. Before each action the pointer is
 * checked, and if it is there (and the agent did not put it there), the action is refused and the agent is
 * told to stop.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { pickDesktop, type Button, type Desktop, type DesktopTarget, type Direction } from './desktop.js';
import { parseChord } from './keys.js';
import { decodePng, encodePng, fitWithin, pngSize, shrink } from './png.js';

export interface ComputerConfig {
  enabled: boolean;
  target: DesktopTarget;
  /** The longer side of a screenshot as the model sees it, in pixels. */
  maxSide: number;
  /** Take a screenshot after each action, so the model sees what happened. */
  screenshotAfter: boolean;
  /** Milliseconds to let the screen settle after an action before that screenshot. */
  settleMs: number;
  /** Refuse actions while the pointer is in the top-left corner (the user's stop signal). */
  failsafe: boolean;
}

export interface Shot {
  png: Buffer;
  /** The picture's size: the coordinates the model works in. */
  width: number;
  height: number;
  /** The screen's size in input coordinates. */
  screen: { width: number; height: number };
}

export class StopSignal extends Error {}

export class ComputerService {
  private view: { width: number; height: number } | undefined;
  private screen: { width: number; height: number } | undefined;
  /** Where the agent last put the pointer (input coordinates), so its own trip to the corner is not a stop. */
  private placed: { x: number; y: number } | undefined;

  constructor(
    readonly config: ComputerConfig,
    private desktop: Desktop = pickDesktop(config.target),
  ) {}

  get name(): string {
    return this.desktop.name;
  }

  /** Reach the desktop once: read the screen size and take a screenshot. Throws with what is missing. */
  async check(): Promise<{ width: number; height: number }> {
    const size = await this.desktop.screenSize();
    this.screen = size;
    pngSize(await this.desktop.screenshot());
    await this.desktop.cursor();
    return size;
  }

  private async screenSize() {
    this.screen ??= await this.desktop.screenSize();
    return this.screen;
  }

  /** The picture size the model works in, before the first screenshot as well. */
  private async viewSize() {
    if (!this.view) {
      const s = await this.screenSize();
      this.view = fitWithin(s.width, s.height, this.config.maxSide);
    }
    return this.view;
  }

  async screenshot(): Promise<Shot> {
    const raw = await this.desktop.screenshot();
    const size = pngSize(raw);
    const screen = await this.screenSize();
    const fit = fitWithin(size.width, size.height, this.config.maxSide);
    const png =
      fit.width === size.width && fit.height === size.height
        ? raw
        : encodePng(shrink(decodePng(raw), fit.width, fit.height));
    // The picture's shape follows the screen's; coordinates in it map onto the input space.
    this.view = fit;
    return { png, width: fit.width, height: fit.height, screen };
  }

  /** A point in the picture, as input coordinates. */
  private async toScreen(x: number, y: number): Promise<{ x: number; y: number }> {
    const view = await this.viewSize();
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= view.width || y >= view.height)
      throw new Error(`(${x}, ${y}) is outside the screenshot, which is ${view.width}×${view.height}`);
    const screen = await this.screenSize();
    return {
      x: Math.min(screen.width - 1, Math.round((x * screen.width) / view.width)),
      y: Math.min(screen.height - 1, Math.round((y * screen.height) / view.height)),
    };
  }

  /** Input coordinates as a point in the picture. */
  private async toView(x: number, y: number): Promise<{ x: number; y: number }> {
    const view = await this.viewSize();
    const screen = await this.screenSize();
    return {
      x: Math.round((x * view.width) / screen.width),
      y: Math.round((y * view.height) / screen.height),
    };
  }

  private async checkStop(): Promise<void> {
    if (!this.config.failsafe) return;
    const p = await this.desktop.cursor();
    const inCorner = p.x <= 2 && p.y <= 2;
    const byAgent = this.placed && Math.abs(this.placed.x - p.x) <= 2 && Math.abs(this.placed.y - p.y) <= 2;
    if (inCorner && !byAgent)
      throw new StopSignal(
        "Stopped: the mouse pointer is in the top-left corner of the screen, which is the user's signal to stop " +
          'computer use. Do not try again; tell the user what you were doing and wait for them.',
      );
  }

  private async moveTo(x: number, y: number): Promise<{ x: number; y: number }> {
    const p = await this.toScreen(x, y);
    await this.desktop.move(p.x, p.y);
    this.placed = p;
    return p;
  }

  async click(x: number, y: number, button: Button, count: number): Promise<string> {
    await this.checkStop();
    await this.moveTo(x, y);
    await sleep(40);
    await this.desktop.click(button, count);
    const what =
      count === 2
        ? 'Double-clicked'
        : count === 3
          ? 'Triple-clicked'
          : button === 'left'
            ? 'Clicked'
            : `${cap(button)}-clicked`;
    return `${what} at (${x}, ${y}).`;
  }

  async move(x: number, y: number): Promise<string> {
    await this.checkStop();
    await this.moveTo(x, y);
    return `Moved the pointer to (${x}, ${y}).`;
  }

  async drag(x: number, y: number, toX: number, toY: number, button: Button): Promise<string> {
    await this.checkStop();
    await this.toScreen(toX, toY); // check the end point before pressing anything
    await this.moveTo(x, y);
    await this.desktop.button(button, true);
    try {
      // In steps, so applications see a drag rather than a jump.
      for (let i = 1; i <= 5; i++) {
        await sleep(30);
        const p = await this.toScreen(x + ((toX - x) * i) / 5, y + ((toY - y) * i) / 5);
        await this.desktop.move(p.x, p.y);
        this.placed = p;
      }
    } finally {
      await this.desktop.button(button, false);
    }
    return `Dragged from (${x}, ${y}) to (${toX}, ${toY}).`;
  }

  async scroll(direction: Direction, amount: number, x?: number, y?: number): Promise<string> {
    await this.checkStop();
    if (x !== undefined && y !== undefined) await this.moveTo(x, y);
    await this.desktop.scroll(direction, amount);
    return `Scrolled ${direction} ${amount} step${amount === 1 ? '' : 's'}${x !== undefined ? ` at (${x}, ${y})` : ''}.`;
  }

  async type(text: string): Promise<string> {
    await this.checkStop();
    await this.desktop.type(text);
    return `Typed ${text.length} character${text.length === 1 ? '' : 's'}.`;
  }

  async key(keys: string): Promise<string> {
    const chord = parseChord(keys);
    await this.checkStop();
    await this.desktop.key(chord);
    return `Pressed ${keys}.`;
  }

  async cursor(): Promise<string> {
    const p = await this.desktop.cursor();
    const v = await this.toView(p.x, p.y);
    return `The pointer is at (${v.x}, ${v.y}) in screenshot coordinates.`;
  }

  /** After an action: let the screen settle, then look. */
  async after(): Promise<Shot | undefined> {
    if (!this.config.screenshotAfter) return undefined;
    await sleep(this.config.settleMs);
    return this.screenshot();
  }
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
