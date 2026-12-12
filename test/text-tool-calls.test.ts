import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StreamRequest } from '../src/llm/types.js';
import { textCallNote, textToolCalls, TOOL_CALL_NOTE } from '../src/agent/textcalls.js';
import { AutoProvider, callTool, makeAgent, say, standardTools, tmpWorkspace } from './helpers.js';

let ws: ReturnType<typeof tmpWorkspace>;
beforeEach(() => (ws = tmpWorkspace()));
afterEach(() => ws.cleanup());

const lastUserText = (r: StreamRequest) => {
  const m = r.messages.at(-1)!;
  return m.role === 'user' ? m.content.map((b) => (b.type === 'text' ? b.text : '')).join('') : '';
};

// What a Qwen-style model wrote in a real session when it reached for a tool it was not given.
const QWEN_CALL =
  '<tool_call>\n<function=browser_evaluate>\n<parameter=code>\nreturn {a: [1, 2].map(v=>+v.toFixed(1))};\n' +
  '</parameter>\n</function>\n</tool_call>';

describe('textToolCalls', () => {
  it('finds the tool named in a Qwen/Hermes style call', () => {
    expect(textToolCalls(QWEN_CALL)).toEqual(['browser_evaluate']);
  });

  it('finds a JSON call inside <tool_call>', () => {
    expect(textToolCalls('<tool_call>{"name": "read", "arguments": {"path": "a"}}</tool_call>')).toEqual([
      'read',
    ]);
  });

  it('finds an <invoke name="…"> call', () => {
    expect(textToolCalls('<invoke name="bash"><parameter name="command">ls</parameter></invoke>')).toEqual([
      'bash',
    ]);
  });

  it('reports a call whose tool cannot be read as an empty list', () => {
    expect(textToolCalls('<tool_call>\nnot json\n</tool_call>')).toEqual([]);
  });

  it('lists each tool once', () => {
    expect(textToolCalls(`${QWEN_CALL}\n${QWEN_CALL}`)).toEqual(['browser_evaluate']);
  });

  it('ignores ordinary text and calls shown inside a code fence', () => {
    expect(textToolCalls('All done. I edited the file.')).toBeUndefined();
    expect(
      textToolCalls('The format looks like this:\n```xml\n' + QWEN_CALL + '\n```\nHope that helps.'),
    ).toBeUndefined();
  });
});

describe('textCallNote', () => {
  it('says a missing tool is not a tool and points at the similar ones', () => {
    const note = textCallNote(['browser_evaluate'], ['read', 'browser_navigate', 'browser_click']);
    expect(note.startsWith(TOOL_CALL_NOTE)).toBe(true);
    expect(note).toContain('"browser_evaluate" is not a tool you have');
    expect(note).toContain('Similar tools: browser_navigate, browser_click');
    expect(note).not.toContain('read,');
  });

  it('lists every tool when none looks like the missing one', () => {
    const note = textCallNote(['frobnicate'], ['read', 'bash']);
    expect(note).toContain('Available tools: read, bash');
  });

  it('tells the model to use the tool interface when the tool exists but the call was text', () => {
    const note = textCallNote(['read'], ['read', 'bash']);
    expect(note).toContain('not as text');
    expect(note).not.toContain('not a tool you have');
  });
});

describe('a call written as text', () => {
  it('does not end the turn: the model is told, and carries on with a real call', async () => {
    const p = new AutoProvider([
      say(QWEN_CALL), // the model's call comes back as text, stop reason end_turn
      callTool('l1', 'ls', { path: '.' }),
      say('Listed the directory.'),
    ]);
    const { agent, events } = makeAgent(ws.dir, p, { tools: standardTools() });
    await agent.run('look around');
    expect(p.calls).toHaveLength(3);
    const note = lastUserText(p.calls[1]!);
    expect(note.startsWith(TOOL_CALL_NOTE)).toBe(true);
    expect(note).toContain('"browser_evaluate" is not a tool you have');
    expect(events.some((e) => e.type === 'status' && e.text.includes('browser_evaluate'))).toBe(true);
    expect(events.filter((e) => e.type === 'turn_end').at(-1)).toMatchObject({ stopReason: 'end_turn' });
  });

  it('gives up after two notes in a row, so a stubborn model cannot loop the harness', async () => {
    const p = new AutoProvider([say(QWEN_CALL), say(QWEN_CALL), say(QWEN_CALL), say('unreachable')]);
    const { agent } = makeAgent(ws.dir, p, { tools: standardTools() });
    await agent.run('look around');
    expect(p.calls).toHaveLength(3); // the original reply, then two retries, then the turn ends
  });

  it('leaves an answer that merely quotes the format alone', async () => {
    const p = new AutoProvider([say('Example:\n```\n' + QWEN_CALL + '\n```')]);
    const { agent } = makeAgent(ws.dir, p, { tools: standardTools() });
    await agent.run('show me the format');
    expect(p.calls).toHaveLength(1);
  });

  it('counts afresh for each message from the user', async () => {
    const p = new AutoProvider([
      say(QWEN_CALL),
      say(QWEN_CALL),
      say(QWEN_CALL),
      say(QWEN_CALL), // second request: this one is noted again
      say('fine'),
    ]);
    const { agent } = makeAgent(ws.dir, p, { tools: standardTools() });
    await agent.run('first');
    await agent.run('second');
    expect(p.calls).toHaveLength(5);
    expect(lastUserText(p.calls[4]!).startsWith(TOOL_CALL_NOTE)).toBe(true);
  });
});
