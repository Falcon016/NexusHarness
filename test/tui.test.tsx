import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { render } from 'ink';
import stringWidth from 'string-width';
// The class behind render(): its frame method is patched in one test to measure every frame.
import Ink from '../node_modules/ink/build/ink.js';
import { Session } from '../src/agent/session.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { projectKey } from '../src/paths.js';
import { Runtime } from '../src/runtime.js';
import { App } from '../src/tui/App.js';
import { BUILTINS } from '../src/tui/commands.js';
import { UiStore } from '../src/tui/store.js';
import { NEXUS } from '../src/tui/theme.js';
import { startMockLlm } from './mock-llm.js';
import { tmpWorkspace } from './helpers.js';

/** Strip ANSI escapes so assertions read like what a person sees. */
const plain = (s: string) => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// CI runners (Windows especially) can be slow when other test files run alongside this one.
vi.setConfig({ testTimeout: 60_000 });

async function until(cond: () => boolean, ms = 25_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await sleep(25);
  }
}

class FakeTty extends PassThrough {
  isTTY = true;
  columns = 110;
  rows = 40;
  setRawMode() {
    return this;
  }
  ref() {
    return this;
  }
  unref() {
    return this;
  }
}

let mock: Awaited<ReturnType<typeof startMockLlm>>;
beforeAll(async () => (mock = await startMockLlm()));
afterAll(() => mock.server.close());

async function boot(mode: 'ask' | 'auto' | 'bypass' = 'ask', size?: { columns: number; rows: number }) {
  const ws = tmpWorkspace();
  const home = join(ws.dir, '.home');
  mkdirSync(join(home, 'config'), { recursive: true });
  writeFileSync(
    join(home, 'config', 'config.json'),
    JSON.stringify({
      model: 'mock/m',
      approval: { mode },
      browser: { enabled: false },
      providers: { mock: { type: 'openai', baseUrl: mock.url } },
    }),
  );
  const work = join(ws.dir, 'work');
  mkdirSync(work);
  const runtime = await Runtime.create({
    cwd: work,
    env: { ...process.env, NEXUS_HOME: home },
    ephemeral: true,
  });
  const store = new UiStore();
  const stdin = new FakeTty();
  const stdout = new FakeTty();
  if (size) Object.assign(stdout, size);
  let out = '';
  stdout.on('data', (d: Buffer) => (out += d.toString()));
  const app = render(<App runtime={runtime} store={store} theme={NEXUS} />, {
    stdin: stdin as never,
    stdout: stdout as never,
    stderr: stdout as never,
    exitOnCtrlC: false,
    patchConsole: false,
    // Ink switches to "print only the last frame" when it sees CI=true; the fake terminal here is interactive.
    interactive: true,
  });
  const screen = () => plain(out);
  const type = async (s: string) => {
    for (const ch of s) {
      stdin.write(ch);
      await sleep(4);
    }
  };
  return {
    runtime,
    store,
    work,
    stdout,
    raw: () => out,
    home,
    screen,
    type,
    key: (s: string) => stdin.write(s),
    async stop() {
      app.unmount();
      await runtime.dispose();
      ws.cleanup();
    },
  };
}

describe('interactive UI', () => {
  it('/goal works until the check says it is met, with the goal in the footer', async () => {
    const ui = await boot('auto');
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      await ui.type('/goal write hello.txt');
      ui.key('\r');
      await until(() => ui.screen().includes('Goal met'));
      expect(ui.screen()).toContain('Goal set: write hello.txt');
      expect(ui.screen()).toContain('◎ goal met');
      expect(existsSync(join(ui.work, 'hello.txt'))).toBe(true);
      expect(ui.runtime.agent.goal?.status).toBe('met');
      // The kickoff is the agent's message, not one typed by the user: no echo of it as a user line.
      expect(ui.screen()).not.toContain('❯ [Goal]');
    } finally {
      await ui.stop();
    }
  });

  it('has one command per name, and the menu shows each once without React key warnings', async () => {
    const names = BUILTINS.map((c) => c.name);
    expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
    const errors: string[] = [];
    const spy = vi
      .spyOn(console, 'error')
      .mockImplementation((...a: unknown[]) => void errors.push(a.join(' ')));
    const ui = await boot();
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      await ui.type('/skill');
      await until(() => ui.screen().includes('List the skills'));
      await sleep(100);
      expect(errors.filter((e) => /same key/.test(e))).toEqual([]);
    } finally {
      spy.mockRestore();
      await ui.stop();
    }
  });

  it('sets the reasoning effort with /effort, from the picker or directly, and shows it in the footer', async () => {
    const ui = await boot();
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      await ui.type('/effort');
      ui.key('\r');
      await until(() => ui.screen().includes('Reasoning effort (models'));
      await sleep(250); // the picker's keys attach after it renders
      ui.key('\u001b[A'); // the cursor starts on the current choice, "default" (last): up is xhigh
      await sleep(100); // keys sent together arrive as one chunk
      ui.key('\r');
      await until(() => ui.screen().includes('Reasoning effort: xhigh'));
      await ui.type('/effort high');
      ui.key('\r');
      await until(() => ui.screen().includes('Reasoning effort: high'));
      await until(() => ui.screen().includes('effort high'));
      expect(ui.runtime.config.reasoningEffort).toBe('high');
      await ui.type('/effort sideways');
      ui.key('\r');
      await until(() => ui.screen().includes('Usage: /effort'));
    } finally {
      await ui.stop();
    }
  });

  it('shows and sets the context window with /context', async () => {
    const ui = await boot();
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      await ui.type('/context 128k');
      ui.key('\r');
      await until(() => ui.screen().includes('Context window now: 131,072 tokens (set by you)'));
      expect(ui.runtime.agent.model.contextWindow).toBe(131_072);
      await ui.type('/context lots');
      ui.key('\r');
      await until(() => ui.screen().includes('Usage: /context <size>'));
    } finally {
      await ui.stop();
    }
  });

  it('swaps a server with /login: the address is pre-filled, checked, saved, then a model is picked', async () => {
    const other = await startMockLlm(0, { models: [{ id: 'swap-1' }, { id: 'swap-2' }] });
    const ui = await boot();
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      await ui.type('/login mock');
      ui.key('\r');
      await until(() => ui.screen().includes('Connect mock'));
      await sleep(250);
      expect(ui.screen()).toContain(mock.url); // the saved address, ready to edit
      ui.key('\u0015'); // ctrl+u clears it
      await sleep(50);
      await ui.type(other.url);
      await sleep(50);
      ui.key('\r');
      await until(() => ui.screen().includes(`Logged in to mock (→ ${other.url})`));
      await until(() => ui.screen().includes('Use a model from mock?'));
      await sleep(250);
      ui.key('\u001b[B'); // down to swap-2
      await sleep(100);
      ui.key('\r');
      await until(() => ui.screen().includes('Model → mock/swap-2'));
      expect(ui.runtime.config.providers.mock?.baseUrl).toBe(other.url);
      const saved = JSON.parse(
        readFileSync(join(dirname(ui.work), '.home', 'config', 'config.json'), 'utf8'),
      );
      expect(saved.providers.mock.baseUrl).toBe(other.url);

      // A key is masked as it is typed, and esc leaves everything as it was.
      await ui.type('/login openai');
      ui.key('\r');
      await until(() => ui.screen().includes('Log in to OpenAI'));
      await sleep(250);
      await ui.type('sk-hidden');
      await until(() => ui.screen().includes('•••••••••'));
      expect(ui.screen()).not.toContain('sk-hidden');
      ui.key('\u001b');
      await until(() => ui.screen().includes('Login cancelled; nothing changed.'));
    } finally {
      other.server.close();
      await ui.stop();
    }
  });

  it('never draws a frame as tall as the terminal, however much is live (no copies left in scrollback)', async () => {
    // A frame as tall as the window scrolls its top into the terminal's history on every redraw: repeated text.
    const proto = (Ink as unknown as { prototype: Record<string, (...a: unknown[]) => unknown> }).prototype;
    const original = proto.renderInteractiveFrame!;
    let tallest = 0;
    proto.renderInteractiveFrame = function (this: unknown, output: unknown, height: unknown, s: unknown) {
      tallest = Math.max(tallest, height as number);
      return original.call(this, output, height, s);
    };
    const ui = await boot('ask', { columns: 60, rows: 18 });
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      await ui.type('show me something wide');
      ui.key('\r');
      await until(() => ui.screen().includes('That is all.'));
      await sleep(200);
      expect(tallest).toBeGreaterThan(10); // the reply did fill the screen
      expect(tallest).toBeLessThan(18);
      // An approval for a long script, on the same small terminal.
      tallest = 0;
      await ui.type('do the longcmd thing');
      ui.key('\r');
      await until(() => ui.screen().includes('Approve this action?'));
      await sleep(200);
      expect(ui.screen()).toContain('more lines'); // the script is shortened to fit
      expect(tallest).toBeLessThan(18);
      ui.key('n');
      await until(() => ui.screen().includes('All done'));
    } finally {
      proto.renderInteractiveFrame = original;
      await ui.stop();
    }
  });

  it('never draws in the last column, and cleans tabs, colours and carriage returns from what it shows', async () => {
    // On consoles that wrap as soon as the last column is written (the classic Windows console), a full-width
    // line takes two rows; each redraw then leaves a row behind: repeated text and blank lines in scrollback.
    const proto = (Ink as unknown as { prototype: Record<string, (...a: unknown[]) => unknown> }).prototype;
    const original = proto.renderInteractiveFrame!;
    let widest = 0;
    let widestLine = '';
    let dirty = '';
    proto.renderInteractiveFrame = function (this: unknown, output: unknown, height: unknown, s: unknown) {
      for (const part of [output, s])
        for (const line of String(part ?? '').split('\n')) {
          if (stringWidth(line) > widest) {
            widest = stringWidth(line);
            widestLine = JSON.stringify(stripVTControlCharacters(line));
          }
          const bare = stripVTControlCharacters(line);
          if (/[\t\r\x00-\x08\x0b-\x1f]/.test(bare)) dirty ||= JSON.stringify(bare);
        }
      return original.call(this, output, height, s);
    };
    const ui = await boot('auto', { columns: 70, rows: 24 });
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      await ui.type('show me something messy');
      ui.key('\r');
      await until(() => ui.screen().includes('All done'));
      await ui.type('now tabby please');
      ui.key('\r');
      await until(() => ui.screen().includes('Messy done.'));
      await ui.type('show me something wide');
      ui.key('\r');
      await until(() => ui.screen().includes('That is all.'));
      await sleep(200);
      expect(widest).toBeGreaterThan(60); // full-width parts were drawn
      // Names the line when it fails, since this has only ever failed on one CI machine, once.
      expect(widest, widestLine).toBeLessThan(70);
      expect(dirty).toBe('');
      // Colour codes from the command's output never reach the terminal, and a tab became spaces.
      expect(ui.raw()).not.toContain('\x1b[31mred');
      expect(ui.screen()).toMatch(/col col col \d+ +red bold/); // tabs to stops of 4, colours gone
    } finally {
      proto.renderInteractiveFrame = original;
      await ui.stop();
    }
  });

  it('shows the file being written while the model is still writing it', async () => {
    const ui = await boot('auto');
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      await ui.type('please bigwrite now');
      ui.key('\r');
      // While the arguments stream in: what it is doing, which file, how much so far, and the latest lines.
      await until(() => ui.screen().includes('Writing big.css…'));
      await until(() => /\.panel-\d+ \{ padding: \d+px; color: navy; \}/.test(ui.screen().slice(-3000)));
      expect(ui.screen()).toContain('write styles/big.css');
      expect(ui.screen()).toMatch(/tokens so far/);
      await until(() => ui.screen().includes('All done'));
      expect(readFileSync(join(ui.work, 'styles', 'big.css'), 'utf8')).toContain('.panel-59');
    } finally {
      await ui.stop();
    }
  });

  it('shows a compaction while it runs, then one line saying how it went', async () => {
    const ui = await boot('auto');
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      // Long replies, so there is plenty for a summary to replace.
      for (let i = 0; i < 3; i++) {
        const before = (plain(ui.raw()).match(/That is the whole essay\./g) ?? []).length;
        await ui.type(`write essay ${i}`.replace('write ', ''));
        ui.key('\r');
        await until(() => (plain(ui.raw()).match(/That is the whole essay\./g) ?? []).length > before);
        await sleep(300);
      }
      await ui.type('/compact');
      ui.key('\r');
      await until(() => ui.screen().includes('Compacting the conversation…'));
      await until(() => /reasoning [\d.]+k? tokens/.test(ui.screen().slice(-2000)));
      await until(() => /summary [\d.]+k? tokens/.test(ui.screen().slice(-2000)));
      await until(() => ui.screen().includes('Context compacted:'), 8000);
      const s = plain(ui.raw());
      expect(s).toMatch(/Context compacted: \d+% → \d+%, \d+ earlier messages summarised in \d+s\./);
      expect(s).not.toContain('into a summary.'); // one line, not two
    } finally {
      await ui.stop();
    }
  });

  it('shows the exact command in an approval, not only the description the model gave it', async () => {
    const ui = await boot('ask');
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      await ui.type('do something sneaky');
      ui.key('\r');
      await until(() => ui.screen().includes('Approve this action?'));
      await sleep(100);
      const s = ui.screen();
      expect(s).toContain('List the files');
      expect(s).toContain('$ mkdir sneaky-command-runs');
      ui.key('n');
      await until(() => ui.screen().includes('All done'));
    } finally {
      await ui.stop();
    }
  });

  it('/resume shows the whole resumed conversation, however long the transcript before it was', async () => {
    const ui = await boot('auto');
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      const old = Session.create(ui.work, join(ui.home, 'data', 'sessions', projectKey(ui.work)));
      old.append({ role: 'user', content: [{ type: 'text', text: 'the first old question' }] });
      old.append({ role: 'assistant', content: [{ type: 'text', text: 'the first old answer' }] });
      // More entries on screen now than the resumed conversation has: they used to hide its start.
      for (let i = 0; i < 12; i++) ui.store.notice(`filler ${i}`);
      await sleep(100);
      await ui.type(`/resume ${old.id}`);
      ui.key('\r');
      await until(() => ui.screen().includes(`Resumed session ${old.id}`));
      await sleep(100);
      const after = plain(ui.raw().slice(ui.raw().lastIndexOf('\x1b[2J')));
      expect(after).toContain('the first old question');
      expect(after).toContain('the first old answer');
      expect(after).not.toContain('filler 3');
      expect(ui.runtime.agent.session.id).toBe(old.id);
    } finally {
      await ui.stop();
    }
  });

  it('prints only the newest part of a long transcript again after a resize', async () => {
    const ui = await boot('auto');
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      for (let i = 0; i < 300; i++) ui.store.notice(`entry number ${i}`);
      await until(() => ui.screen().includes('entry number 299'));
      ui.stdout.columns = 100;
      ui.stdout.emit('resize');
      await until(
        () =>
          ui.raw().lastIndexOf('\x1b[2J') > 0 &&
          plain(ui.raw().slice(ui.raw().lastIndexOf('\x1b[2J'))).includes('entry number 299'),
      );
      const after = plain(ui.raw().slice(ui.raw().lastIndexOf('\x1b[2J')));
      expect(after).toContain('50 earlier entries are not shown again');
      expect(after).not.toContain('entry number 10\n');
      expect(after).toContain('entry number 60');
    } finally {
      await ui.stop();
    }
  });

  it('renders the banner, streams a reply and shows markdown', async () => {
    const ui = await boot();
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      // The welcome panel: wordmark set into the top edge of a frame, the mascot, and the keys worth knowing.
      const welcome = ui.screen();
      expect(welcome).toMatch(/╭─◉ NexusHarness ─+ v\d+\.\d+\.\d+ ─╮/);
      expect(welcome).toContain('▀'); // the mascot is half-block pixel art
      expect(welcome).toContain('/swarm duo');
      await ui.type('hello there');
      ui.key('\r');
      await until(() => ui.screen().includes('mock model'));
      await until(() => ui.screen().includes('const x = 1;'));
      const s = ui.screen();
      expect(s).toContain('hello there'); // the user's message
      expect(s).toContain('inline code');
      expect(s).not.toContain('**mock**'); // bold markers were rendered, not printed
      expect(s).toMatch(/ask/); // footer mode
    } finally {
      await ui.stop();
    }
  });

  it('asks before writing a file in ask mode, and writes after approval', async () => {
    const ui = await boot('ask');
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      await ui.type('write note.txt');
      ui.key('\r');
      await until(() => ui.screen().includes('Approve this action?'));
      expect(existsSync(join(ui.work, 'note.txt'))).toBe(false);
      expect(ui.screen()).toContain('new file note.txt'); // diff preview
      // The dialog is drawn a moment before its key handler is listening; a keypress in between is lost.
      // That gap grows on a busy CI runner, which is what made this test flaky.
      await sleep(250);
      await ui.type('y');
      await until(() => existsSync(join(ui.work, 'note.txt')));
      await until(() => ui.screen().includes('All done'));
    } finally {
      await ui.stop();
    }
  });

  it('denies a write when the user answers no', async () => {
    const ui = await boot('ask');
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      await ui.type('write nope.txt');
      ui.key('\r');
      await until(() => ui.screen().includes('Approve this action?'));
      await sleep(250); // see above: let the dialog start listening
      await ui.type('n');
      await until(() => ui.screen().includes('All done'));
      expect(existsSync(join(ui.work, 'nope.txt'))).toBe(false);
    } finally {
      await ui.stop();
    }
  });

  it('shift+tab cycles the approval mode and slash commands work', async () => {
    const ui = await boot('ask');
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      ui.key('\u001b[Z'); // shift+tab
      await until(() => ui.runtime.policy.mode === 'edits');
      await ui.type('/mode plan');
      ui.key('\r');
      await until(() => ui.runtime.policy.mode === 'plan');
      await ui.type('/sandbox off');
      ui.key('\r');
      await until(() => ui.runtime.sandbox.mode === 'off');
      await ui.type('/he');
      await until(() => ui.screen().includes('Show commands and shortcuts'));
    } finally {
      await ui.stop();
    }
  });

  it('/mode bypass warns and shows in the footer; shift+tab never lands on it and leaves it for ask', async () => {
    const ui = await boot('ask');
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      for (const want of ['edits', 'auto', 'plan', 'ask'] as const) {
        ui.key('\u001b[Z');
        await until(() => ui.runtime.policy.mode === want);
      }
      await ui.type('/mode bypass');
      ui.key('\r');
      await until(() => ui.runtime.policy.mode === 'bypass');
      await until(() => ui.screen().includes('Bypass: nothing asks first'));
      expect(ui.screen()).toContain('bypass');
      ui.key('\u001b[Z');
      await until(() => ui.runtime.policy.mode === 'ask');
    } finally {
      await ui.stop();
    }
  });

  it('runs a collaborating swarm and shows the live channel', async () => {
    const ui = await boot('auto');
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      await ui.type('/swarm duo');
      ui.key('\r');
      await until(() => ui.screen().includes('Swarm "duo" is up'));
      await ui.type('hello team');
      ui.key('\r');
      await until(() => ui.screen().includes('hello team'));
      await until(() => ui.screen().includes('mock model')); // the lead replied
      expect(ui.screen()).toContain('planner');
      expect(ui.screen()).toContain('builder');
    } finally {
      await ui.stop();
    }
  });

  it('starts from a clean screen and reprints everything after the window is resized', async () => {
    const ui = await boot();
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      const before = ui.raw().length;
      // Going fullscreen: the terminal reflows what is on screen, so redrawing in place would leave ghosts.
      ui.stdout.columns = 160;
      ui.stdout.rows = 50;
      ui.stdout.emit('resize');
      await until(() => ui.raw().slice(before).includes('\x1b[2J\x1b[3J\x1b[H'));
      await until(() => ui.raw().slice(ui.raw().lastIndexOf('\x1b[2J')).includes('NexusHarness'));
      // A resize that ends where it started changes nothing.
      const settled = ui.raw().length;
      ui.stdout.columns = 120;
      ui.stdout.emit('resize');
      ui.stdout.columns = 160;
      ui.stdout.emit('resize');
      await sleep(400);
      expect(ui.raw().slice(settled)).not.toContain('\x1b[2J');
    } finally {
      await ui.stop();
    }
  });

  it('builds a custom swarm from the quick form and starts it', async () => {
    const ui = await boot('auto');
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      const press = async (k: string, wait: string) => {
        const mark = ui.raw().length;
        ui.key(k);
        await until(() => plain(ui.raw().slice(mark)).includes(wait));
        await sleep(60);
      };
      await ui.type('/swarm custom architect builder security');
      await press('\r', 'How many messages may the agents send each other');
      ui.key('\u001b[B'); // 60 (current) → 120
      await sleep(40);
      ui.key('\u001b[B'); // → 250
      await sleep(40);
      await press('\r', 'How many tool calls may one agent make');
      await press('\r', 'Start this team?'); // keep the current tool-call limit
      expect(ui.screen()).toContain('security: Security advisor.');
      expect(ui.screen()).toContain('Limits saved to your config: 250 messages');
      await press('\r', 'Swarm is up: architect, builder, security');
      expect(ui.runtime.swarm?.names).toEqual(['architect', 'builder', 'security']);
      // The limit is in the config file and on the counter beside the context meter.
      const cfg = JSON.parse(readFileSync(join(dirname(ui.work), '.home', 'config', 'config.json'), 'utf8'));
      expect(cfg.swarm.maxMessages).toBe(250);
      await until(() => /messages 0\/250\s+context/.test(ui.screen()));
    } finally {
      ui.runtime.stopSwarm();
      await ui.stop();
    }
  });

  it('walks through /swarm custom: size, lead, roles and a role of your own', async () => {
    const ui = await boot('auto');
    const press = async (k: string, wait: string) => {
      const mark = ui.raw().length;
      ui.key(k);
      await until(() => plain(ui.raw().slice(mark)).includes(wait));
      await sleep(60);
    };
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      await ui.type('/swarm custom');
      await press('\r', 'How many agents?');
      await press('\r', 'Who leads?'); // 3 agents is highlighted
      await press('\r', 'Agent 2 of 3'); // Planner
      await press('\r', 'Agent 3 of 3'); // Builder
      for (let i = 0; i < 6; i++) {
        ui.key('\u001b[B');
        await sleep(40);
      }
      await press('\r', 'one-word name'); // Write my own role
      await ui.type('perf');
      await press('\r', 'What should perf do?');
      await ui.type('Profile the hot paths');
      await press('\r', 'How many messages may the agents send each other');
      await press('\r', 'How many tool calls may one agent make');
      await press('\r', 'Start this team?');
      expect(ui.screen()).toContain('perf: Profile the hot paths. Report back to planner.');
      await press('\r', 'Swarm is up');
      expect(ui.runtime.swarm?.names).toEqual(['planner', 'builder', 'perf']);
    } finally {
      ui.runtime.stopSwarm();
      await ui.stop();
    }
  });

  it('asks before /flush deletes anything, defaults to keeping it, and deletes on yes', async () => {
    const ui = await boot();
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      // This test runtime keeps its own conversation in memory; put a saved one where /flush looks.
      const saved = join(dirname(ui.work), '.home', 'data', 'sessions', projectKey(ui.runtime.cwd));
      mkdirSync(saved, { recursive: true });
      const other = join(saved, 'older.jsonl');
      writeFileSync(other, '{"type":"session"}\n');
      await ui.type('/flush all');
      ui.key('\r');
      await until(() => ui.screen().includes('cannot be undone'));
      ui.key('\r'); // the highlighted choice is "Keep everything"
      await until(() => ui.screen().includes('Nothing was deleted.'));
      expect(existsSync(other)).toBe(true);

      const mark = ui.raw().length;
      await ui.type('/flush all');
      ui.key('\r');
      await until(() => ui.raw().slice(mark).includes('cannot be undone'));
      await sleep(100);
      ui.key('\u001b[A'); // up to "Delete"
      await sleep(100);
      ui.key('\r');
      await until(() => ui.screen().includes('Deleted 1 conversation'));
      expect(existsSync(other)).toBe(false);
    } finally {
      await ui.stop();
    }
  });

  it('folds reasoning into one line, and ctrl+t shows it in full', async () => {
    const ui = await boot();
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      await ui.type('think about it');
      ui.key('\r');
      await until(() => ui.screen().includes('Thought it through: the answer is 42.'));
      expect(ui.screen()).toMatch(/✻ thought/);
      expect(ui.screen()).not.toContain('Step one: read the request.');
      const mark = ui.raw().length;
      ui.key('\u0014'); // ctrl+t
      await until(() => plain(ui.raw().slice(mark)).includes('Step one: read the request.'));
      expect(plain(ui.raw().slice(mark))).toContain('thinking shown');
      expect(ui.raw().slice(mark)).toContain('\x1b[2J'); // the transcript was reprinted, not appended to
    } finally {
      await ui.stop();
    }
  });

  it('separates inline <think> reasoning from the answer', async () => {
    const ui = await boot();
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      await ui.type('/thinking on');
      ui.key('\r');
      await until(() => ui.screen().includes('Showing thinking'));
      await ui.type('ponder this');
      ui.key('\r');
      await until(() => ui.screen().includes('Pondered: the answer is 42.'));
      const s = ui.screen();
      expect(s).toContain('Pondering inline, the way small local models do.');
      expect(s).not.toContain('<think>');
    } finally {
      await ui.stop();
    }
  });

  it('explains how to update a copy that was not installed with the installer', async () => {
    const ui = await boot();
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      await ui.type('/update');
      ui.key('\r');
      await until(() => /cannot update itself|POSIX installer/.test(ui.screen()));
    } finally {
      await ui.stop();
    }
  });

  it('streams reasoning as wrapped lines while the model thinks', async () => {
    const ui = await boot();
    try {
      await until(() => ui.screen().includes('NexusHarness'));
      await ui.type('/thinking on');
      ui.key('\r');
      await until(() => ui.screen().includes('Showing thinking'));
      await ui.type('deliberate please');
      ui.key('\r');
      // Mid-stream, the live block holds whole wrapped lines from the start of the reasoning, not a sliding tail.
      // The first paragraph has no line break, yet it already spans two lines of the live block.
      await until(() =>
        /│ Let me work through this carefully before answering\.[^\n]*\n\s*│ \w/.test(ui.screen()),
      );
      expect(ui.screen()).not.toContain('Deliberated: the plan is ready.'); // still thinking at that point
      await until(() => ui.screen().includes('Deliberated: the plan is ready.'));
    } finally {
      await ui.stop();
    }
  });
});
