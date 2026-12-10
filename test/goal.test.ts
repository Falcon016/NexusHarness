import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { goalCommand, newGoal, parseVerdict, type GoalState } from '../src/agent/goal.js';

const newGoalFor = (c: string) => newGoal(c, 0);
import { Session } from '../src/agent/session.js';
import { Learner } from '../src/learn/learner.js';
import type { Provider, StreamEvent, StreamRequest } from '../src/llm/types.js';
import { OpenAICompatProvider } from '../src/llm/openai.js';
import { readTool } from '../src/tools/fs-tools.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { callTool, makeAgent, say, tmpWorkspace, type Turn } from './helpers.js';
import { LlamaEmulator, type ServedRequest } from './support/llama-emulator.js';

let ws: ReturnType<typeof tmpWorkspace>;
beforeEach(() => (ws = tmpWorkspace()));
afterEach(() => ws.cleanup());

const lastText = (r: StreamRequest) => {
  const m = r.messages.at(-1)!;
  return m.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
};
const verdict = (v: string, reason: string): StreamEvent[] => say(JSON.stringify({ verdict: v, reason }));

/** Scripts the work turns and the goal checks separately: a check is the request that asks "[Goal check]". */
class GoalProvider implements Provider {
  readonly id = 'goal';
  requests: StreamRequest[] = [];
  constructor(
    public main: Turn[],
    public judge: Turn[],
  ) {}
  static isJudge(r: StreamRequest) {
    return lastText(r).startsWith('[Goal check]');
  }
  async *stream(req: StreamRequest): AsyncGenerator<StreamEvent> {
    this.requests.push(req);
    const t = GoalProvider.isJudge(req) ? this.judge.shift() : this.main.shift();
    if (!t) throw new Error(`GoalProvider ran out of ${GoalProvider.isJudge(req) ? 'checks' : 'turns'}`);
    const events = typeof t === 'function' ? await t(req) : t;
    for (const e of events) {
      if (req.signal?.aborted) throw new Error('aborted');
      yield e;
    }
  }
  get checks() {
    return this.requests.filter(GoalProvider.isJudge);
  }
  get work() {
    return this.requests.filter((r) => !GoalProvider.isJudge(r));
  }
}

/** A work turn that uses a tool, then says something. */
const worked = (n: number): Turn[] => [callTool(`l${n}`, 'ls', { path: '.' }), say(`Step ${n} done.`)];

describe('/goal: keep working until a check says the goal is met', () => {
  it('stops when the first check finds the goal met, asking on the same cached prefix with thinking off', async () => {
    const p = new GoalProvider([...worked(1)], [verdict('met', 'The ls output shows the folder.')]);
    const { agent, session, events } = makeAgent(ws.dir, p);
    agent.startGoal('the folder is listed');
    await agent.settled();
    expect(agent.goal?.status).toBe('met');
    expect(agent.goal?.lastReason).toBe('The ls output shows the folder.');
    expect(agent.goal?.totalTurns).toBe(0);
    const work = p.work;
    const check = p.checks[0]!;
    expect(lastText(work[0]!)).toContain('[Goal] Work on this until it is true:\nthe folder is listed');
    expect(check.thinking).toBe(false);
    expect(check.system).toBe(work[0]!.system);
    expect(check.tools).toEqual(work[0]!.tools);
    // Everything before the question is the conversation as it stands: the server can reuse its cache.
    expect(check.messages.slice(0, -1)).toEqual(session.messages());
    expect(lastText(check)).toContain('the folder is listed');
    // The check itself is never saved to the conversation.
    expect(JSON.stringify(session.messages())).not.toContain('[Goal check]');
    expect(events.some((e) => e.type === 'goal' && e.message?.startsWith('Goal met'))).toBe(true);
  });

  it('sends the reason back and keeps going until the goal is met', async () => {
    const p = new GoalProvider(
      [...worked(1), ...worked(2)],
      [verdict('not_met', 'The tests were never run.'), verdict('met', 'The test output shows 12 passing.')],
    );
    const { agent } = makeAgent(ws.dir, p);
    agent.startGoal('all tests pass');
    await agent.settled();
    expect(agent.goal?.status).toBe('met');
    expect(agent.goal?.totalTurns).toBe(1);
    const next = lastText(p.work[2]!);
    expect(next).toContain('[Goal] Not met yet (turn 1): The tests were never run.');
    expect(next).toContain('Keep working toward: all tests pass');
    expect(p.checks).toHaveLength(2);
  });

  it('has no turn limit by default: it keeps going for as many turns as the work takes', async () => {
    const turns = 30;
    const p = new GoalProvider(Array.from({ length: turns + 1 }, (_, i) => worked(i)).flat(), [
      ...Array.from({ length: turns }, (_, i) => verdict('not_met', `still going ${i}`)),
      verdict('met', 'done'),
    ]);
    const { agent, events } = makeAgent(ws.dir, p);
    agent.startGoal('a long refactor is finished');
    await agent.settled();
    expect(agent.goal?.status).toBe('met');
    expect(agent.goal?.totalTurns).toBe(turns);
    expect(agent.goal?.maxTurns).toBe(0);
    const notes = events.flatMap((e) => (e.type === 'goal' && e.message ? [e.message] : []));
    expect(notes).toContain('Goal not met yet: still going 29 Continuing (turn 30).');
  });

  it('with a turn limit set, pauses when it is used up, and resume grants another', async () => {
    const p = new GoalProvider(
      [...worked(1), ...worked(2), ...worked(3)],
      [verdict('not_met', 'a'), verdict('not_met', 'b'), verdict('not_met', 'c')],
    );
    const { agent } = makeAgent(ws.dir, p, { config: { goal: { maxTurns: 2 } } });
    agent.startGoal('something hard');
    await agent.settled();
    const g = agent.goal!;
    expect(g.status).toBe('paused');
    expect(g.turns).toBe(2);
    expect(g.note).toContain('Paused after 2 turns');
    expect(p.work).toHaveLength(6);

    p.main.push(...worked(4));
    p.judge.push(verdict('met', 'done now'));
    expect(agent.resumeGoal()).toBe(true);
    await agent.settled();
    expect(agent.goal?.status).toBe('met');
    expect(lastText(p.work[6]!)).toContain('[Goal] Resumed by the user');
    expect(lastText(p.work[6]!)).toContain('The last check said: c');
  });

  it('nudges the model to act after 5 turns without a tool call, every idle turn after, and never pauses for it', async () => {
    const p = new GoalProvider(
      [
        ...[
          'I will do it.',
          'Planning.',
          'Still planning.',
          'Thinking it over.',
          'Almost ready.',
          'Any moment now.',
        ].map((t) => say(t)),
        ...worked(1),
        say('Did it.'),
      ],
      [
        ...Array.from({ length: 7 }, (_, i) => verdict('not_met', `nothing done ${i}`)),
        verdict('met', 'The file is there.'),
      ],
    );
    const { agent, events } = makeAgent(ws.dir, p);
    agent.startGoal('a file exists');
    await agent.settled();
    expect(agent.goal?.status).toBe('met');
    const sent = p.work.map(lastText);
    const nudged = (t: string) => t.includes('without using a tool');
    // Turns 1-4 were idle without a nudge; the message after the 5th idle turn nudges, and so does the next.
    expect(sent.slice(1, 5).some(nudged)).toBe(false);
    expect(sent[5]).toContain('You have gone 5 turns in a row without using a tool');
    expect(sent[6]).toContain('You have gone 6 turns in a row without using a tool');
    // Once it used a tool, the count starts over: no nudge.
    expect(nudged(sent.at(-1)!)).toBe(false);
    expect(
      events.some((e) => e.type === 'goal' && e.level === 'warn' && e.message?.includes('Nudged to act')),
    ).toBe(true);
    expect(events.some((e) => e.type === 'goal' && e.goal?.status === 'paused')).toBe(false);
  });

  it('stops when the check judges the goal impossible', async () => {
    const p = new GoalProvider([...worked(1)], [verdict('impossible', 'No GPU is attached.')]);
    const { agent } = makeAgent(ws.dir, p);
    agent.startGoal('train on the GPU');
    await agent.settled();
    expect(agent.goal?.status).toBe('impossible');
    expect(agent.goal?.lastReason).toBe('No GPU is attached.');
    expect(p.work).toHaveLength(2);
  });

  it('runs quality gates first: a failing gate skips the check and its output goes back to the agent', async () => {
    const gate = `node -e "process.exit(require('fs').existsSync('done.txt') ? 0 : 1)"`;
    const p = new GoalProvider(
      [
        ...worked(1),
        // After hearing the gate failed, it creates the file.
        callTool('w1', 'write', { path: 'done.txt', content: 'ok' }),
        say('Created done.txt.'),
      ],
      [verdict('met', 'The gate passed and done.txt exists.')],
    );
    const { agent } = makeAgent(ws.dir, p, { config: { goal: { finalCheck: false } } });
    agent.startGoal('done.txt exists');
    agent.setGoalGates([gate]);
    await agent.settled();
    expect(agent.goal?.status).toBe('met');
    // Only one check: the first round never got past the gate.
    expect(p.checks).toHaveLength(1);
    const cont = lastText(p.work[2]!);
    expect(cont).toContain('The quality gate');
    expect(cont).toContain(`$ ${gate}`);
    expect(lastText(p.checks[0]!)).toContain('Quality gates');
  });

  it('pauses when the user interrupts a turn', async () => {
    let release!: () => void;
    const p = new GoalProvider(
      [
        async () => {
          await new Promise<void>((r) => (release = r));
          return say('late');
        },
      ],
      [],
    );
    const { agent } = makeAgent(ws.dir, p);
    agent.startGoal('anything at all');
    await new Promise((r) => setTimeout(r, 20));
    agent.abort();
    release();
    await agent.settled();
    expect(agent.goal?.status).toBe('paused');
    expect(agent.goal?.note).toContain('interrupted the turn');
    expect(p.checks).toHaveLength(0);
  });

  it('pauses when the user interrupts the check', async () => {
    let release!: () => void;
    const p = new GoalProvider(
      [...worked(1)],
      [
        async () => {
          await new Promise<void>((r) => (release = r));
          return verdict('met', 'too late');
        },
      ],
    );
    const { agent } = makeAgent(ws.dir, p);
    agent.startGoal('anything at all');
    while (!agent.checkingGoal) await new Promise((r) => setTimeout(r, 5));
    agent.abort();
    release();
    await agent.settled();
    expect(agent.goal?.status).toBe('paused');
    expect(agent.goal?.note).toContain('interrupted the goal check');
  });

  it('a message from the user during the check takes over, and its turn is checked instead', async () => {
    let release!: () => void;
    const p = new GoalProvider(
      [...worked(1), say('Noted, using port 8080.')],
      [
        async () => {
          await new Promise<void>((r) => (release = r));
          return verdict('met', 'stale answer');
        },
        verdict('met', 'Port 8080 is set.'),
      ],
    );
    const { agent } = makeAgent(ws.dir, p);
    agent.startGoal('the server uses port 8080');
    while (!agent.checkingGoal) await new Promise((r) => setTimeout(r, 5));
    const user = agent.run('use port 8080');
    release();
    await user;
    await agent.settled();
    expect(agent.goal?.status).toBe('met');
    expect(agent.goal?.lastReason).toBe('Port 8080 is set.');
  });

  it('is saved with the session and, when the session is reopened, waits for /goal resume', async () => {
    const dir = join(ws.dir, 'sessions');
    const session = Session.create(ws.dir, dir);
    const p = new GoalProvider([...worked(1)], [verdict('not_met', 'not yet')]);
    const { agent } = makeAgent(ws.dir, p, { session, config: { goal: { maxTurns: 1 } } });
    agent.setGoalGates(['echo hi']); // no goal yet: refused
    expect(agent.goal).toBeUndefined();
    p.main.push(...worked(2));
    p.judge.push(verdict('not_met', 'still not'));
    agent.startGoal('keep going');
    // With a budget of one turn: the kickoff, one continuation, then it pauses.
    await agent.settled();
    expect(agent.goal?.status).toBe('paused');

    // Mark it active again (as if the process died mid-pursuit), then reopen the file.
    session.setGoal({ ...agent.goal!, status: 'active' });
    const reopened = Session.load(session.filePath!);
    expect(reopened.goal?.status).toBe('active');
    const { agent: again } = makeAgent(ws.dir, new GoalProvider([], []), { session: reopened });
    expect(again.goal?.status).toBe('paused');
    expect(again.goal?.note).toContain('reopened');
    expect(again.goal?.condition).toBe('keep going');
    expect(Session.load(session.filePath!).goal?.status).toBe('paused');
    // The goal record is not a message: the conversation is unchanged by it.
    expect(reopened.messages().length).toBe(session.messages().length);
  });

  it('a gate added while the check runs is not skipped: the check starts over with it', async () => {
    const gate = `node -e "process.exit(require('fs').existsSync('done.txt') ? 0 : 1)"`;
    let release!: () => void;
    const p = new GoalProvider(
      [...worked(1), callTool('w1', 'write', { path: 'done.txt', content: 'ok' }), say('Created done.txt.')],
      [
        async () => {
          await new Promise<void>((r) => (release = r));
          return verdict('met', 'Looks done (without the new gate).');
        },
        verdict('met', 'The gate passed and done.txt exists.'),
      ],
    );
    const { agent } = makeAgent(ws.dir, p, { config: { goal: { finalCheck: false } } });
    agent.startGoal('done.txt exists');
    while (!agent.checkingGoal) await new Promise((r) => setTimeout(r, 5));
    agent.setGoalGates([gate]);
    release();
    await agent.settled();
    expect(agent.goal?.status).toBe('met');
    expect(agent.goal?.lastReason).toBe('The gate passed and done.txt exists.');
    // The stale "met" was dropped; the gate failed, so the agent was sent back to create the file.
    expect(lastText(p.work[2]!)).toContain('The quality gate');
    expect(existsSync(join(ws.dir, 'done.txt'))).toBe(true);
  });

  it('Esc during the learning reflection after the last reply pauses the goal', async () => {
    writeFileSync(join(ws.dir, 'a.txt'), 'hello');
    const learner = new Learner(
      { enabled: true, budget: 600, maxLessons: 30, skillAfterCalls: 8 },
      join(ws.dir, '.data'),
      'proj',
      'qwen3.8-27b-q4',
    );
    let reflecting = false;
    let release!: () => void;
    const p = new GoalProvider(
      [
        callTool('t1', 'read', {}),
        callTool('t2', 'read', { path: 'a.txt' }),
        say('Done.'),
        async () => {
          reflecting = true;
          await new Promise<void>((r) => (release = r));
          return say('1. Pass the path.');
        },
      ],
      [verdict('met', 'must not be asked')],
    );
    const { agent } = makeAgent(ws.dir, p, { learner });
    agent.startGoal('a.txt is read');
    while (!reflecting) await new Promise((r) => setTimeout(r, 5));
    agent.abort();
    release();
    await agent.settled();
    expect(agent.goal?.status).toBe('paused');
    expect(agent.goal?.note).toContain('interrupted the turn');
    expect(p.checks).toHaveLength(0);
  });

  it("switching sessions tells the UIs about the new session's goal", async () => {
    const p = new GoalProvider([...worked(1)], [verdict('met', 'ok')]);
    const { agent, events } = makeAgent(ws.dir, p);
    agent.startGoal('something to do');
    await agent.settled();
    expect(agent.goal?.status).toBe('met');
    agent.setSession(Session.create(ws.dir));
    const last = events.filter((e) => e.type === 'goal').at(-1);
    expect(last).toMatchObject({ type: 'goal', goal: undefined, checking: false });

    const other = Session.create(ws.dir);
    other.setGoal({ ...newGoalFor('from before'), status: 'paused' });
    agent.setSession(other);
    expect(events.filter((e) => e.type === 'goal').at(-1)).toMatchObject({
      goal: { condition: 'from before', status: 'paused' },
    });
  });

  it('a running turn gets a new goal steered in instead of a second run', async () => {
    let release!: () => void;
    const p = new GoalProvider(
      [
        async () => {
          await new Promise<void>((r) => (release = r));
          return say('first');
        },
        say('Then I did the goal.'),
      ],
      [verdict('met', 'ok')],
    );
    const { agent } = makeAgent(ws.dir, p);
    const first = agent.run('hello');
    await new Promise((r) => setTimeout(r, 10));
    agent.startGoal('say hello back');
    release();
    await first;
    await agent.settled();
    expect(agent.goal?.status).toBe('met');
    const steered = p.work[1]!.messages.map((m) =>
      m.content.map((b) => (b.type === 'text' ? b.text : '')).join(''),
    );
    expect(steered.some((t) => t.startsWith('[Goal] Work on this'))).toBe(true);
  });
});

describe('reading the check', () => {
  it('takes the JSON answer', () => {
    expect(parseVerdict('{"verdict": "met", "reason": "Tests pass."}')).toEqual({
      verdict: 'met',
      reason: 'Tests pass.',
    });
    expect(parseVerdict('Sure.\n```json\n{"verdict":"not met","reason":"no build"}\n```').verdict).toBe(
      'not_met',
    );
    expect(
      parseVerdict('<think>hmm {"verdict":"met"}</think>{"verdict":"impossible","reason":"x"}').verdict,
    ).toBe('impossible');
  });

  it('counts anything unclear as not met, including a bare "met"', () => {
    expect(parseVerdict('').verdict).toBe('not_met');
    expect(parseVerdict('I think it is met.').verdict).toBe('not_met');
    expect(parseVerdict('{"verdict":"probably"}').verdict).toBe('not_met');
    expect(parseVerdict('Not met: the server is down.').verdict).toBe('not_met');
  });
});

describe('the /goal command', () => {
  const host = () => {
    let goal: GoalState | undefined;
    const started: string[] = [];
    return {
      started,
      get goal() {
        return goal;
      },
      startGoal(c: string) {
        started.push(c);
        goal = {
          condition: c,
          status: 'active',
          setAt: 1,
          turns: 0,
          totalTurns: 0,
          maxTurns: 20,
          idleTurns: 0,
          gates: goal?.gates ?? [],
        };
        return goal;
      },
      pauseGoal: () => (goal?.status === 'active' ? ((goal = { ...goal, status: 'paused' }), true) : false),
      resumeGoal: () => (goal?.status === 'paused' ? ((goal = { ...goal, status: 'active' }), true) : false),
      clearGoal: () => (goal ? ((goal = undefined), true) : false),
      setGoalGates: (gates: string[]) => (goal ? ((goal = { ...goal, gates }), true) : false),
    };
  };

  it('sets, shows, pauses, resumes and clears', () => {
    const h = host();
    expect(goalCommand(h, '').text).toContain('No goal set');
    goalCommand(h, 'the build passes');
    expect(h.started).toEqual(['the build passes']);
    expect(goalCommand(h, 'status').text).toContain('Active: the build passes');
    goalCommand(h, 'pause');
    expect(h.goal?.status).toBe('paused');
    expect(goalCommand(h, 'pause').level).toBe('warn');
    goalCommand(h, 'resume');
    expect(h.goal?.status).toBe('active');
    expect(goalCommand(h, 'a different goal').text).toContain('Replaced the previous goal: the build passes');
    goalCommand(h, 'stop');
    expect(h.goal).toBeUndefined();
    expect(goalCommand(h, 'clear').text).toBe('No goal to clear.');
  });

  it('manages gates, which need a goal', () => {
    const h = host();
    expect(goalCommand(h, 'gate add npm test').level).toBe('warn');
    goalCommand(h, 'tests pass');
    goalCommand(h, 'gate add npm test');
    goalCommand(h, 'gate add npm run build');
    expect(h.goal?.gates).toEqual(['npm test', 'npm run build']);
    expect(goalCommand(h, 'gate list').text).toContain('$ npm run build');
    goalCommand(h, 'gate clear');
    expect(h.goal?.gates).toEqual([]);
  });

  it('is not available in a swarm, and refuses a condition too short to mean anything', () => {
    const h = host();
    expect(goalCommand(h, 'tests pass', true).level).toBe('warn');
    expect(goalCommand(h, 'ok').level).toBe('warn');
    expect(h.started).toEqual([]);
  });
});

describe('the goal check on llama.cpp', () => {
  /** Reasoning that reads as reasoning (varied words), not as a loop. */
  const thought = (tag: string, n: number) => {
    const words = ['check', 'file', 'next', 'value', 'plan', 'read', 'line', 'result', 'so', 'then'];
    let seed = [...tag].reduce((a, c) => a * 31 + c.charCodeAt(0), 7) >>> 0;
    let out = `${tag}:`;
    while (out.length < n) {
      seed = (seed * 1103515245 + 12345) >>> 0;
      out += ` ${words[seed % words.length]}${seed % 97}`;
    }
    return `${out}.`;
  };

  // On templates like Qwen 3.5's, any plain user message re-renders the turn before it (its empty reasoning blocks
  // drop out), so the check reads that turn again, as a message from you would. The turn after the check then
  // starts from what the check read: a goal turn costs no more reading than typing "continue" yourself.
  it('costs no more reading than a message from you: the check reads one turn, the next turn reuses it', async () => {
    writeFileSync(join(ws.dir, 'a.txt'), `${'data line\n'.repeat(1500)}`);
    const tmpl = readFileSync(join(import.meta.dirname, 'fixtures', 'templates', 'Qwen3.5-4B.jinja'), 'utf8');
    const emu = new LlamaEmulator({
      template: tmpl,
      hybrid: true,
      replies: [
        { reasoning: thought('plan', 1500), calls: [{ name: 'read', arguments: { path: 'a.txt' } }] },
        { reasoning: thought('done', 800), content: 'I read it.' },
        { content: '{"verdict":"not_met","reason":"It was read but not summarised."}' },
        { reasoning: thought('sum', 800), content: 'Summary: 1500 lines that all say "data line".' },
        { content: '{"verdict":"met","reason":"The summary is in the last reply."}' },
      ],
    });
    const provider = new OpenAICompatProvider({
      id: 'local',
      baseUrl: 'http://llama.local/v1',
      fetchImpl: emu.fetch,
      probeWait: 20,
    });
    const { agent } = makeAgent(ws.dir, provider, { tools: new ToolRegistry().register(readTool) });
    agent.startGoal('a.txt is read and summarised');
    await agent.settled();
    expect(agent.goal?.status).toBe('met');
    const served = emu.served;
    expect(served).toHaveLength(5);
    const checks = served.filter((r) => r.prompt.includes('[Goal check]'));
    expect(checks).toHaveLength(2);
    const [first, second] = checks as [ServedRequest, ServedRequest];
    // Never further back than the start of the turn being checked (the goal's first message).
    expect(first.firstChange).toBeGreaterThanOrEqual(first.prompt.indexOf('[Goal] Work on this'));
    // The turn the check sent back reads only its own new message.
    const next = served[3]!;
    expect(next.prompt.includes('[Goal] Not met yet')).toBe(true);
    expect(next.firstChange).toBeGreaterThanOrEqual(first.prompt.indexOf('[Goal check]') - 40);
    expect(next.freshChars).toBeLessThan(1000);
    // The second check re-reads only that short turn, not the long file read before it.
    expect(second.firstChange).toBeGreaterThan(first.prompt.indexOf('[Goal check]') - 40);
    expect(second.freshChars).toBeLessThan(3000);
    expect(served[2]!.prompt.length).toBeGreaterThan(15000);
  });
});
