import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { carriedOver } from '../src/agent/carry.js';
import { isHarnessNote } from '../src/agent/notes.js';
import { announcedStep, EMPTY_NOTE, STEP_NOTE } from '../src/agent/recover.js';
import { Session } from '../src/agent/session.js';
import { FailureWatch, signatureOf } from '../src/learn/lessons.js';
import { OpenAICompatProvider } from '../src/llm/openai.js';
import type { Message, StreamEvent, StreamRequest } from '../src/llm/types.js';
import { AutoProvider, callTool, makeAgent, say, ScriptedProvider, tmpWorkspace } from './helpers.js';

let ws: ReturnType<typeof tmpWorkspace>;
let server: Server | undefined;
beforeEach(() => (ws = tmpWorkspace()));
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = undefined;
  ws.cleanup();
});

const lastText = (r: StreamRequest) =>
  r.messages
    .at(-1)!
    .content.map((b) => (b.type === 'text' ? b.text : ''))
    .join('');
const onlyThought: StreamEvent[] = [
  { type: 'thinking', delta: 'I should write the file now.' },
  { type: 'done', stopReason: 'end_turn' },
];

describe('a reply that stops too early', () => {
  it('sends an empty one back, and gives up after two', async () => {
    const p = new ScriptedProvider([callTool('a', 'ls', {}), onlyThought, say('All done.')]);
    const { agent } = makeAgent(ws.dir, p);
    await agent.run('build it');
    expect(p.requests).toHaveLength(3);
    expect(lastText(p.requests[2]!)).toContain(EMPTY_NOTE);
    expect(isHarnessNote(lastText(p.requests[2]!))).toBe(true);

    const q = new ScriptedProvider([onlyThought, onlyThought, onlyThought, say('never asked')]);
    await makeAgent(ws.dir, q).agent.run('build it');
    expect(q.requests).toHaveLength(3);
  });

  it('sends back one that only announces a step', async () => {
    const p = new ScriptedProvider([
      callTool('a', 'ls', {}),
      say('The folder is empty.\n\nNow let me create the game file:'),
      callTool('b', 'write', { path: 'game.js', content: 'let a = 1;\n' }),
      say('Created game.js.'),
    ]);
    const { agent } = makeAgent(ws.dir, p);
    await agent.run('build it');
    expect(p.requests).toHaveLength(4);
    expect(lastText(p.requests[2]!)).toContain(
      `${STEP_NOTE} You ended your turn right after announcing a step`,
    );
  });

  it('leaves a plan alone in plan mode', async () => {
    const p = new ScriptedProvider([say('The plan:\n1. A\n\nI will now write the file.')]);
    await makeAgent(ws.dir, p, { mode: 'plan' }).agent.run('plan it');
    expect(p.requests).toHaveLength(1);
  });

  it('knows an announcement from a real ending', () => {
    for (const t of [
      'Now let me create the game file:',
      'Good. Let me check the tests.',
      "I'll start by reading the config.",
      'Found it. Next, I’ll fix the import…',
      '**Now I will run the tests**',
      "Let's look at the log",
    ])
      expect(announcedStep(t), t).toBeDefined();
    for (const t of [
      '',
      'Done. Let me know if anything is off.',
      'Let me know what to change.',
      'Should I add tests?',
      "I'll add tests if you want.",
      "I'll wait here.",
      'Once the key is set, I will run the tests.',
      'Let me explain the change.',
      'I created the file. It lets you run the tests.',
      'Let me check the file:\n\nIt looks right, all 12 tests pass.',
      '```\nlet me run it\n```',
    ])
      expect(announcedStep(t), t).toBeUndefined();
  });
});

type Reply = (res: ServerResponse, n: number) => void;
/** A chat server that answers each completion request with the given function. */
async function serve(reply: Reply) {
  let n = 0;
  server = createServer((req, res) => {
    if (!req.url!.includes('chat/completions')) {
      res.statusCode = 404;
      return void res.end('{}');
    }
    req.resume();
    reply(res, ++n);
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    provider: new OpenAICompatProvider({ id: 'x', baseUrl: `http://127.0.0.1:${port}/v1` }),
    count: () => n,
  };
}
const chunk = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
const good = (res: ServerResponse, text = 'fine') => {
  res.setHeader('content-type', 'text/event-stream');
  res.write(chunk({ choices: [{ index: 0, delta: { content: text } }] }));
  res.end(`${chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}data: [DONE]\n\n`);
};

describe('a connection that fails', () => {
  it('asks again when it breaks in the middle of a reply', async () => {
    const s = await serve((res, n) => {
      if (n > 1) return good(res);
      res.setHeader('content-type', 'text/event-stream');
      res.write(chunk({ choices: [{ index: 0, delta: { content: 'Working on' } }] }));
      setTimeout(() => res.destroy(), 30);
    });
    const { agent, events, session } = makeAgent(ws.dir, s.provider);
    await agent.run('hi');
    expect(s.count()).toBe(2);
    expect(events.filter((e) => e.type === 'error')).toEqual([]);
    expect(events.some((e) => e.type === 'status' && e.text.includes('Trying again'))).toBe(true);
    // The half reply is not kept.
    expect(JSON.stringify(session.messages())).not.toContain('Working on');
  });

  it('does not hand half a tool call on as the model’s mistake', async () => {
    const s = await serve((res, n) => {
      if (n > 1) return good(res);
      res.setHeader('content-type', 'text/event-stream');
      const call = { index: 0, id: 'c', function: { name: 'write', arguments: '{"path":"a.txt","cont' } };
      res.end(chunk({ choices: [{ index: 0, delta: { tool_calls: [call] } }] }));
    });
    const { agent, session } = makeAgent(ws.dir, s.provider);
    await agent.run('hi');
    expect(s.count()).toBe(2);
    expect(JSON.stringify(session.messages())).not.toContain('not valid JSON');
  });

  it('gives up after a few tries, with the error', async () => {
    const s = await serve((res) => {
      res.setHeader('content-type', 'text/event-stream');
      res.write(chunk({ choices: [{ index: 0, delta: { content: 'x' } }] }));
      setTimeout(() => res.destroy(), 10);
    });
    const { agent, events } = makeAgent(ws.dir, s.provider);
    await agent.run('hi');
    expect(s.count()).toBe(3); // the tests allow two more tries
    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);
  });

  it('waits for a model that is still loading', async () => {
    const s = await serve((res, n) => {
      if (n > 5) return good(res);
      res.statusCode = 503;
      res.end(JSON.stringify({ error: { code: 503, message: 'Loading model', type: 'unavailable_error' } }));
    });
    const { agent, events } = makeAgent(ws.dir, s.provider);
    await agent.run('hi');
    expect(s.count()).toBe(6);
    expect(events.filter((e) => e.type === 'status' && e.text.includes('still loading'))).toHaveLength(1);
    expect(events.filter((e) => e.type === 'error')).toEqual([]);
  }, 20_000);
});

const user = (text: string): Message => ({ role: 'user', content: [{ type: 'text', text }] });
const wrote = (id: string, name: string, path: string, content: string, isError = false): Message[] => [
  { role: 'assistant', content: [{ type: 'tool_use', id, name, input: { path } }] },
  {
    role: 'user',
    content: [{ type: 'tool_result', toolUseId: id, content, ...(isError ? { isError } : {}) }],
  },
];

describe('what a compaction carries over', () => {
  it('is what the user said and the files that were written, exactly', () => {
    const text = carriedOver(
      [
        user('Make the ball #ff3366 and never touch vendor/'),
        ...wrote('1', 'write', 'src/a.js', 'Created src/a.js (+3 -0)'),
        user('[Task list check] a note from the harness'),
        ...wrote('2', 'edit', 'src/b.js', 'Edited src/b.js (+1 -1)'),
        ...wrote('3', 'edit', 'src/c.js', 'edit failed: old_string was not found', true),
        ...wrote('4', 'edit', 'src/a.js', 'Edited src/a.js (+1 -1)'),
        user('and add sound'),
      ],
      4000,
    );
    expect(text).toContain('- Make the ball #ff3366 and never touch vendor/\n- and add sound');
    expect(text).toContain('src/b.js (changed), src/a.js (created)');
    expect(text).not.toContain('note from the harness');
    expect(text).not.toContain('src/c.js');
  });

  it('retains bracketed user instructions and goal kickoff but excludes generated notes', () => {
    const text = carriedOver(
      [
        user('[Constraint] Do not edit vendor/.'),
        user('[ ] Add tests'),
        user('[Goal] This is my own label.'),
        user('[Task list check] a harness note'),
        user('[The user attached image.png:]'),
        user('[Summary of the earlier conversation. Background only.]'),
        user('[Goal] Work on this until it is true:\nEvery check is green.'),
        user('[Goal] Not met yet (turn 2): some generated explanation'),
        user('[Goal] Resumed by the user. Keep working toward: Every check is green.'),
      ],
      4000,
    );
    expect(text).toContain('- [Constraint] Do not edit vendor/.\n- [ ] Add tests');
    expect(text).toContain('- [Goal] This is my own label.');
    expect(text).toContain('[Goal] Work on this until it is true:\nEvery check is green.');
    expect(text).not.toMatch(
      /harness note|image\.png|Background only|generated explanation|Resumed by the user/,
    );
  });

  it('keeps the first message and the latest ones when there is no room for all', () => {
    const text = carriedOver(
      [user('FIRST'), ...Array.from({ length: 200 }, (_, i) => user(`message ${i}`)), user('LAST')],
      1000,
    );
    expect(text.length).toBeLessThan(1200);
    expect(text).toMatch(/- FIRST\n- … \(\d+ more, in the summary\)\n[\s\S]*- LAST$/);
  });

  it('survives one compaction after another', async () => {
    const session = Session.create(ws.dir);
    session.append(user('[Constraint] The ball must be exactly #ff3366.'));
    const pad = () => {
      for (let i = 0; i < 6; i++) {
        session.append({
          role: 'assistant',
          content: [{ type: 'text', text: `step ${i} ${'a'.repeat(9000)}` }],
        });
        session.append(user(`go on ${i}`));
      }
    };
    const p = new AutoProvider([say('one'), say('two')]);
    const { agent } = makeAgent(ws.dir, p, { window: 16_000, session });
    for (const word of ['first', 'second']) {
      pad();
      await agent.run(word);
    }
    expect(p.summaries.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(p.calls.at(-1)!.messages[0])).toContain(
      '[Constraint] The ball must be exactly #ff3366.',
    );
  });
});

describe('lessons', () => {
  it('see a failed edit as the model’s own mistake, whatever help the error adds', async () => {
    writeFileSync(join(ws.dir, 'a.txt'), 'one\ntwo\n');
    const p = new ScriptedProvider([
      callTool('a', 'read', { path: 'a.txt' }),
      callTool('b', 'edit', { path: 'a.txt', old_string: 'ones', new_string: 'x' }),
      callTool('c', 'edit', { path: 'a.txt', old_string: 'threes', new_string: 'x' }),
      say('ok'),
    ]);
    await makeAgent(ws.dir, p).agent.run('go');
    const errors = p.requests.slice(2).map((r) => {
      const b = r.messages.at(-1)!.content[0]!;
      return b.type === 'tool_result' ? b.content : '';
    });
    expect(signatureOf(errors[0]!)).toBe(signatureOf(errors[1]!));
    expect(errors[0]).toMatch(/^edit failed: old_string was not found/);

    // About how the call was made, so the lesson goes with the model and not with this project.
    const w = new FailureWatch();
    w.observe('edit', { path: 'a.txt' }, { content: errors[0]!, isError: true });
    w.observe('edit', { path: 'a.txt' }, { content: 'Edited a.txt (+1 -1)' });
    expect(w.episodes[0]!.scope).toBe('model');
  });
});
