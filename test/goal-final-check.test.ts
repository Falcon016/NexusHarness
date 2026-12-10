import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Session } from '../src/agent/session.js';
import type { Provider, StreamEvent, StreamRequest } from '../src/llm/types.js';
import { CHECK_SYSTEM, checkMessage, handoff, parseFinal } from '../src/verify/check.js';
import { changeSince, storable, takeBaseline, takeBaselineSync } from '../src/verify/evidence.js';
import { callTool, makeAgent, say, tmpWorkspace, type Turn } from './helpers.js';

const text = (r: StreamRequest) =>
  r.messages
    .at(-1)!
    .content.map((b) => (b.type === 'text' ? b.text : ''))
    .join('');
const kind = (r: StreamRequest) =>
  r.system === CHECK_SYSTEM ? 'final' : text(r).startsWith('[Goal check]') ? 'goal' : 'work';

/** Scripts the work, the goal's own check and the final check separately. */
class Provider3 implements Provider {
  readonly id = 'p3';
  requests: StreamRequest[] = [];
  constructor(public q: Record<'work' | 'goal' | 'final', Turn[]>) {}
  async *stream(req: StreamRequest): AsyncGenerator<StreamEvent> {
    this.requests.push(req);
    const k = kind(req);
    const t = this.q[k].shift();
    if (!t) throw new Error(`ran out of ${k} replies`);
    for (const e of typeof t === 'function' ? await t(req) : t) {
      if (req.signal?.aborted) throw new Error('aborted');
      yield e;
    }
  }
  of(k: ReturnType<typeof kind>) {
    return this.requests.filter((r) => kind(r) === k);
  }
}

const met = () => say(JSON.stringify({ verdict: 'met', reason: 'It looks done.' }));
const notMet = (reason: string) => say(JSON.stringify({ verdict: 'not_met', reason }));
const final = (done: boolean, missing: string[] = [], unrequested: string[] = []) =>
  say(JSON.stringify({ done, missing, unrequested }));
/** A work turn: write a new file, then say it's done. */
const work = (id: string, content = `${id}\n`): Turn[] => [
  callTool(id, 'write', { path: `${id}.txt`, content }),
  say(`Done: wrote ${id}.txt. I could not run the app.`),
];
const lookOnly = (id: string): Turn[] => [
  callTool(id, 'ls', { path: '.' }),
  say('Everything is already done.'),
];

let ws: ReturnType<typeof tmpWorkspace>;
beforeEach(() => {
  ws = tmpWorkspace();
  const git = (...a: string[]) => execFileSync('git', a, { cwd: ws.dir, stdio: 'ignore' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  writeFileSync(join(ws.dir, 'app.txt'), 'version 1\n');
  writeFileSync(join(ws.dir, 'notes.txt'), 'already here, untracked\n');
  git('add', 'app.txt');
  git('commit', '-qm', 'start');
});
afterEach(() => ws.cleanup());

function setup(q: Record<'work' | 'goal' | 'final', Turn[]>, goal: Record<string, unknown> = {}) {
  const p = new Provider3(q);
  const fresh: Session[] = [];
  const box: { agent?: ReturnType<typeof makeAgent>['agent'] } = {};
  const made = makeAgent(ws.dir, p, {
    config: { goal },
    freshSession: () => {
      const s = Session.create(ws.dir);
      fresh.push(s);
      box.agent!.setSession(s);
    },
  });
  box.agent = made.agent;
  const notes = () =>
    made.events.flatMap((e) =>
      e.type === 'goal' && e.message && !e.message.startsWith('Goal set') ? [e.message] : [],
    );
  return { ...made, p, fresh, notes };
}

describe("a goal's final check", () => {
  it('checks the work alone (own system prompt, no conversation, no tools, no reasoning) and then meets the goal', async () => {
    const t = setup({ work: work('w1'), goal: [met()], final: [final(true)] });
    t.agent.startGoal('Add w1.txt');
    await t.agent.settled();
    expect(t.agent.goal?.status).toBe('met');
    const [f] = t.p.of('final');
    expect(f!.system).toBe(CHECK_SYSTEM);
    expect(f!.messages).toHaveLength(1);
    expect(f!.tools).toEqual([]);
    expect(f!.thinking).toBe(false);
    const msg = text(f!);
    expect(msg).toContain('<task>\nAdd w1.txt\n</task>');
    expect(msg).toContain('Done: wrote w1.txt');
    expect(msg).toContain('w1.txt (new file)');
    expect(msg).toContain('+w1');
    // An untracked file that was there before the goal is not part of the change.
    expect(msg).not.toContain('notes.txt');
    expect(t.fresh).toHaveLength(0);
    expect(t.notes().at(-1)).toMatch(/^Goal met: It looks done\. Checked in a separate session/);
  });

  it("never shows the check the agent's reasoning", async () => {
    const reasoning: Turn = [{ type: 'thinking', delta: 'SECRET-REASONING' }, ...say('Done: wrote w1.txt.')];
    const t = setup({
      work: [callTool('w1', 'write', { path: 'w1.txt', content: 'x' }), reasoning],
      goal: [met()],
      final: [final(true)],
    });
    t.agent.startGoal('Add w1.txt');
    await t.agent.settled();
    expect(JSON.stringify(t.p.of('final')[0])).not.toContain('SECRET-REASONING');
    expect(text(t.p.of('final')[0]!)).toContain('Done: wrote w1.txt.');
  });

  it('hands unfinished work to a fresh session with what is done and what is left, then meets the goal', async () => {
    const t = setup({
      work: [...work('w1'), ...work('w2')],
      goal: [met(), met()],
      final: [final(false, ['The changelog entry is missing.']), final(true)],
    });
    t.agent.startGoal('Add w1.txt and a changelog entry');
    await t.agent.settled();
    expect(t.fresh).toHaveLength(1);
    expect(t.agent.session).toBe(t.fresh[0]);
    // The fresh session starts from the handoff alone.
    const first = t.p.of('work')[2]!;
    expect(first.messages).toHaveLength(1);
    const h = text(first);
    expect(h).toMatch(/^\[Goal\] You are picking up a task/);
    expect(h).toContain('Add w1.txt and a changelog entry');
    expect(h).toContain('Done: wrote w1.txt');
    expect(h).toContain('w1.txt (new file)');
    expect(h).toContain('- The changelog entry is missing.');
    expect(h).not.toMatch(/separate check|checker|final check/i);
    // The goal went with it, and the second check reads the change since the goal was set, across sessions.
    expect(t.agent.goal?.status).toBe('met');
    expect(t.agent.goal?.handoffs).toBe(1);
    const second = text(t.p.of('final')[1]!);
    expect(second).toContain('w1.txt (new file)');
    expect(second).toContain('w2.txt (new file)');
    expect(t.notes()).toEqual([
      expect.stringMatching(
        /found work missing:\n- The changelog entry is missing\.\nContinuing in a fresh session \(1 of 2\)/,
      ),
      expect.stringMatching(/^Goal met/),
    ]);
  });

  it('stops after goal.handoffs fresh sessions, even when every one makes progress', async () => {
    const t = setup({
      work: [...work('w1'), ...work('w2'), ...work('w3'), ...work('w4')],
      goal: [met(), met(), met()],
      final: [final(false, ['A.']), final(false, ['B.']), final(false, ['C.'])],
    });
    t.agent.startGoal('Do it all');
    await t.agent.settled();
    expect(t.fresh).toHaveLength(2);
    expect(t.p.of('final')).toHaveLength(3);
    expect(t.agent.goal?.status).toBe('paused');
    expect(t.agent.goal?.note).toMatch(/still unfinished after 2 fresh sessions/);
    expect(t.notes().at(-1)).toMatch(
      /found work missing after 2 fresh sessions, so the goal is paused:\n- C\./,
    );
    expect(t.p.of('work')).toHaveLength(6); // the fourth round of work never ran
  });

  it('stops early when a fresh session changes nothing', async () => {
    const t = setup({
      work: [...work('w1'), ...lookOnly('l1')],
      goal: [met(), met()],
      final: [final(false, ['Missing tests.']), final(false, ['Missing tests, still.'])],
    });
    t.agent.startGoal('Add w1.txt with tests');
    await t.agent.settled();
    expect(t.fresh).toHaveLength(1);
    expect(t.agent.goal?.status).toBe('paused');
    expect(t.agent.goal?.note).toMatch(/the last fresh session changed nothing/);
  });

  it('handoffs: 0 pauses with what is missing instead of starting a fresh session', async () => {
    const t = setup(
      { work: work('w1'), goal: [met()], final: [final(false, [], ['Deleted test/a.test.ts.'])] },
      {
        handoffs: 0,
      },
    );
    t.agent.startGoal('Add w1.txt');
    await t.agent.settled();
    expect(t.fresh).toHaveLength(0);
    expect(t.agent.goal?.status).toBe('paused');
    expect(t.notes().at(-1)).toMatch(/so the goal is paused:\n- Undo: Deleted test\/a\.test\.ts\./);
  });

  it('a check that gives no verdict pauses the goal once (one retry), never starts a fresh session', async () => {
    const t = setup({ work: work('w1'), goal: [met()], final: [say('Looks fine to me!'), say('Sure.')] });
    t.agent.startGoal('Add w1.txt');
    await t.agent.settled();
    expect(t.p.of('final')).toHaveLength(2);
    expect(t.fresh).toHaveLength(0);
    expect(t.agent.goal?.status).toBe('paused');
    expect(t.agent.goal?.note).toMatch(/^Paused because the final check failed: the check gave no verdict/);
  });

  it('skips the check when nothing changed and no gate ran, and when turned off', async () => {
    let t = setup({ work: lookOnly('l1'), goal: [met()], final: [] });
    t.agent.startGoal('Tell me what is here');
    await t.agent.settled();
    expect(t.agent.goal?.status).toBe('met');
    expect(t.p.of('final')).toHaveLength(0);

    t = setup({ work: work('w1'), goal: [met()], final: [] }, { finalCheck: false });
    t.agent.startGoal('Add w1.txt');
    await t.agent.settled();
    expect(t.agent.goal?.status).toBe('met');
    expect(t.agent.goal?.base).toBeUndefined();
  });

  it('passes the gates and their output to the check', async () => {
    const gate = `node -e "console.log('all 3 passed')"`;
    const t = setup({ work: work('w1'), goal: [met()], final: [final(true)] });
    t.agent.startGoal('Add w1.txt');
    t.agent.setGoalGates([gate]);
    await t.agent.settled();
    const msg = text(t.p.of('final')[0]!);
    expect(msg).toContain(`$ ${gate} (passed)`);
    expect(msg).toContain('all 3 passed');
  });

  it('Esc during the check pauses the goal without starting a fresh session', async () => {
    let release!: () => void;
    const t = setup({
      work: work('w1'),
      goal: [met()],
      final: [
        async () => {
          await new Promise<void>((r) => (release = r));
          return final(false, ['x']);
        },
      ],
    });
    t.agent.startGoal('Add w1.txt');
    while (!release) await new Promise((r) => setTimeout(r, 5));
    t.agent.abort();
    release();
    await t.agent.settled();
    expect(t.fresh).toHaveLength(0);
    expect(t.agent.goal?.status).toBe('paused');
  });

  it('a goal that keeps not being met by its own check never reaches the final check', async () => {
    const t = setup({
      work: [...work('w1'), ...work('w2')],
      goal: [notMet('Needs w2.'), met()],
      final: [final(true)],
    });
    t.agent.startGoal('Add w1 and w2');
    await t.agent.settled();
    expect(t.p.of('final')).toHaveLength(1);
    expect(t.agent.goal?.status).toBe('met');
  });
});

describe('reading the verdict', () => {
  it('reads JSON in fences or after a think block; strict about done', () => {
    expect(parseFinal('```json\n{"done": true, "missing": [], "unrequested": []}\n```')).toEqual({
      done: true,
      missing: [],
      unrequested: [],
    });
    expect(parseFinal('<think>{"done": false}</think>{"done": true, "missing": ["x"]}').done).toBe(false);
    expect(parseFinal('{"done": false}').missing[0]).toMatch(/go through the task again/);
    expect(() => parseFinal('done!')).toThrow(/no verdict/);
    expect(() => parseFinal('{"done": "yes"}')).toThrow(/no done/);
  });

  it('builds the message and the handoff', () => {
    expect(checkMessage({ task: 'T', summary: '', changes: '(no changes)' })).toBe(
      '<task>\nT\n</task>\n\n<summary>\n(no summary)\n</summary>\n\n<changes>\n(no changes)\n</changes>',
    );
    const h = handoff({ task: 'T', summary: 'S', stat: 'a.txt | 1 +', work: ['W'], gates: ['npm test'] });
    expect(h).toContain('run `npm test` and make sure it passes');
  });
});

describe('what the check reads', () => {
  it('in git: the diff since the goal was set, plus new files; a sync baseline matches the async one', async () => {
    const base = takeBaselineSync(ws.dir);
    expect(base).toEqual(await takeBaseline(ws.dir));
    writeFileSync(join(ws.dir, 'app.txt'), 'version 2\n');
    writeFileSync(join(ws.dir, 'new.txt'), 'hello\n');
    const c = await changeSince(ws.dir, base, [], 10_000);
    expect(c.diff).toContain('-version 1');
    expect(c.diff).toContain('+version 2');
    expect(c.stat).toContain('new.txt (new file)');
    expect(c.stat).not.toContain('notes.txt');
  });

  it('a long untracked list is not kept with the goal; then only files the tools wrote are read as new', async () => {
    const base = takeBaselineSync(ws.dir);
    const short = storable(base, 0);
    expect(short).toEqual({ ...base, untracked: [], untrackedUnknown: true });
    writeFileSync(join(ws.dir, 'new.txt'), 'hello\n');
    writeFileSync(join(ws.dir, 'wrote.txt'), 'mine\n');
    const c = await changeSince(ws.dir, short, ['wrote.txt'], 10_000);
    expect(c.stat).toContain('wrote.txt (new file)');
    expect(c.stat).not.toContain('new.txt');
    expect(c.stat).not.toContain('notes.txt');
  });

  it('outside git: the files the tools wrote', async () => {
    const plain = tmpWorkspace();
    try {
      writeFileSync(join(plain.dir, 'x.txt'), 'content');
      const base = takeBaselineSync(plain.dir);
      expect(base.commit).toBeUndefined();
      expect((await changeSince(plain.dir, base, ['x.txt'], 10_000)).diff).toContain('+content');
    } finally {
      plain.cleanup();
    }
  });
});
