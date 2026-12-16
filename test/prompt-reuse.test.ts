/**
 * Prompt reuse on llama.cpp: each request should start the way the server's cache does, so it reads only what is
 * new. These drive the real agent and provider against an emulated llama.cpp server (test/support) that renders
 * real chat templates and keeps a slot cache, and look at the rendered prompts of consecutive requests.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '../src/agent/agent.js';
import { estimateMessages } from '../src/agent/context.js';
import { BUDGET_MESSAGE } from '../src/llm/thinking.js';
import { buildBody, OpenAICompatProvider } from '../src/llm/openai.js';
import { assemble } from '../src/llm/assemble.js';
import type { Message, StreamRequest } from '../src/llm/types.js';
import { replayStart, toWireMessages, type WireMsg } from '../src/llm/wire.js';
import { readTool } from '../src/tools/fs-tools.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { readingDetails } from '../src/tui/activity.js';
import { callTool, makeAgent, resolved, say, ScriptedProvider, testConfig, tmpWorkspace } from './helpers.js';
import { LlamaEmulator, type ScriptedReply, type ServedRequest } from './support/llama-emulator.js';

let ws: ReturnType<typeof tmpWorkspace>;
beforeEach(() => (ws = tmpWorkspace()));
afterEach(() => ws.cleanup());

const template = (f: string) => readFileSync(join(import.meta.dirname, 'fixtures', 'templates', f), 'utf8');
const QWEN35 = template('Qwen3.5-4B.jinja');
const QWEN3 = template('Qwen-Qwen3-0.6B.jinja');
const GPT_OSS = template('openai-gpt-oss-120b.jinja');

/** Reasoning of a given length, tagged so it can be found in a prompt, and varied so it reads as no loop. */
function thought(tag: string, n: number): string {
  const words = [
    'check',
    'file',
    'the',
    'next',
    'value',
    'plan',
    'read',
    'then',
    'line',
    'maybe',
    'result',
    'so',
  ];
  let seed = [...tag].reduce((a, c) => a * 31 + c.charCodeAt(0), 7) >>> 0;
  let out = `${tag}:`;
  while (out.length < n) {
    seed = (seed * 1103515245 + 12345) >>> 0;
    out += ` ${words[seed % words.length]}${seed % 97}`;
  }
  return `${out.slice(0, n - 1).trimEnd()}.`;
}
const CODENAME = 'AMBER-HERON-62';

/**
 * Turn 1: three reads with reasoning; a fourth step whose reasoning runs past the routine budget (wrapped up and
 * retried without reasoning) and reads an image; then an answer that depends on the first file read.
 * Turn 2: a new message from the user.
 */
const SCRIPT: ScriptedReply[] = [
  { reasoning: thought('plan', 3000), calls: [{ name: 'read', arguments: { path: 'config.txt' } }] },
  { reasoning: thought('second', 3000), calls: [{ name: 'read', arguments: { path: 'app.js' } }] },
  { reasoning: thought('third', 3000), calls: [{ name: 'read', arguments: { path: 'util.js' } }] },
  { reasoning: thought('overlong', 12000), calls: [{ name: 'read', arguments: { path: 'shot.png' } }] },
  { reasoning: thought('answer', 600), content: `The release codename is ${CODENAME}.` },
  { reasoning: thought('again', 400), content: `It is still ${CODENAME}.` },
];
// Request by request: 0-2 reads, 3 stopped at the budget, 4 its retry after the wrap-up note, 5 after the image,
// 6 the new message.
const [, , , OVER, WRAPPED, AFTER_IMAGE, NEW_TURN] = [0, 1, 2, 3, 4, 5, 6];

function files() {
  writeFileSync(join(ws.dir, 'config.txt'), `release codename: ${CODENAME}\n${'filler line\n'.repeat(80)}`);
  writeFileSync(join(ws.dir, 'app.js'), `export function main() {}\n${'// app\n'.repeat(150)}`);
  writeFileSync(join(ws.dir, 'util.js'), `export const add = (a, b) => a + b;\n${'// util\n'.repeat(150)}`);
  writeFileSync(join(ws.dir, 'shot.png'), Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
}

/** The session above, against an emulated llama.cpp with this template (or a server that isn't llama.cpp). */
async function run(
  tmpl: string,
  opts: {
    unknownServer?: boolean;
    /** An older llama.cpp, which ignores `reasoning_budget_tokens`: the harness stops reasoning itself. */
    oldServer?: boolean;
    /** Characters per token where the server cuts reasoning at the budget (see LlamaEmulator). */
    charsPerToken?: number;
    /** Hold the template check until this resolves (a server still loading the model). */
    holdCheck?: Promise<void>;
  } = {},
) {
  files();
  const emu = new LlamaEmulator({
    template: tmpl,
    replies: SCRIPT,
    reasoningBudget: !opts.oldServer,
    ...(opts.charsPerToken ? { charsPerToken: opts.charsPerToken } : {}),
  });
  const fetchImpl = (async (u: string | URL | Request, init?: RequestInit) => {
    const path = new URL(u instanceof Request ? u.url : u).pathname;
    if (opts.holdCheck && !path.endsWith('/chat/completions')) await opts.holdCheck;
    // Some other OpenAI-compatible server: no /props, no /apply-template.
    if (opts.unknownServer && !path.endsWith('/chat/completions')) return new Response('', { status: 404 });
    return emu.fetch(u, init);
  }) as typeof fetch;
  const provider = new OpenAICompatProvider({
    id: 'local',
    baseUrl: 'http://llama.local/v1',
    fetchImpl,
    probeWait: 20,
  });
  const { agent, events } = makeAgent(ws.dir, provider, {
    tools: new ToolRegistry().register(readTool),
    // Routine steps may reason 1000 tokens (4000 characters): the fourth step goes over.
    config: {
      reasoning: { ...testConfig().reasoning, mode: 'adaptive', routineBudget: 1000, keyBudget: 4096 },
    },
  });
  await agent.run(
    'Read config.txt, app.js, util.js and look at shot.png. Then tell me the release codename.',
  );
  await agent.run('What was the codename again? Answer from what you read.');
  return { emu, served: emu.served, events, agent };
}

/** Everything up to the end of the last tool result in a prompt. */
const throughLastResult = (r: ServedRequest, content: string) =>
  r.prompt.lastIndexOf(content) + content.length;
const firstDiff = (a: string, b: string) => {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return i;
};
/** A history rendered with #39's format: reasoning after the last plain-text user message. */
function as39(emu: LlamaEmulator, system: WireMsg, history: Message[]): string {
  const wire = toWireMessages(history, { reasoning: true });
  let last = -1;
  wire.forEach((m, i) => {
    if (m.role === 'user' && typeof m.content === 'string') last = i;
  });
  wire.forEach((m, i) => {
    if (i < last) delete m.reasoning_content;
  });
  return emu.render([system, ...wire]);
}
const contexts = (events: AgentEvent[]) =>
  events
    .flatMap((e, i) => (e.type === 'request' ? [events[i + 1]] : []))
    .map((e) => (e?.type === 'context' ? e.tokens : NaN));
const hasReasoning = (r: ServedRequest) => r.messages.some((m) => 'reasoning_content' in m);
describe('no reasoning goes back to a local server, whatever its template', () => {
  it.each([
    ['Qwen 3.5', QWEN35],
    ['Qwen 3', QWEN3],
    ['gpt-oss', GPT_OSS],
  ])('%s', async (_, tmpl) => {
    const { served } = await run(tmpl);
    expect(served.some(hasReasoning)).toBe(false);
    // The answer still has what it needs from the first file it read.
    expect(served.at(-1)!.prompt).toContain(`release codename: ${CODENAME}`);
  });
});

describe('Qwen 3, on a llama.cpp that does not keep budgets: a wrap-up note', () => {
  it('a reasoning-budget wrap-up leaves the earlier messages exactly as they were', async () => {
    const { served } = await run(QWEN3, { oldServer: true });
    expect(served).toHaveLength(7);
    expect(served.some(hasReasoning)).toBe(false);
    expect(served[OVER]!.aborted).toBe(true);
    expect(served[WRAPPED]!.kwargs).toMatchObject({ enable_thinking: false });
    // Up to the end of the last tool result, the retry after the note renders exactly like the stopped request:
    // the server reads only the note.
    const end = throughLastResult(served[OVER]!, '// util\n');
    expect(served[WRAPPED]!.prompt.slice(0, end)).toBe(served[OVER]!.prompt.slice(0, end));
    expect(served[WRAPPED]!.firstChange).toBeGreaterThanOrEqual(end);
    expect(served[WRAPPED]!.freshChars).toBeLessThan(3500);
  });

  it('where #39 changed the prompt: at the first reply of the turn, which lost the reasoning #39 had sent', () => {
    const emu = new LlamaEmulator({ template: QWEN3, replies: [] });
    const system = { role: 'system', content: 'S' };
    const turn: Message[] = [
      user('Read the files.'),
      ...[0, 1, 2].flatMap((i) => [step(SCRIPT[i]!.reasoning!, `c${i}`), result(`c${i}`)]),
    ];
    const note = user('[Reasoning budget] Act now.');
    const before = as39(emu, system, turn);
    const after = as39(emu, system, [...turn, note]);
    expect(firstDiff(before, after)).toBeLessThanOrEqual(before.indexOf(SCRIPT[0]!.reasoning!));
    // With the plain format, nothing before the note changes.
    const plainBefore = emu.render([system, ...toWireMessages(turn)]);
    const plainAfter = emu.render([system, ...toWireMessages([...turn, note])]);
    expect(firstDiff(plainBefore, plainAfter)).toBeGreaterThan(plainBefore.indexOf('result c2'));
  });

  it('a tool image and a new user message do not re-read the turn either', async () => {
    const { served } = await run(QWEN3, { oldServer: true });
    // Only the end of the previous prompt changes (an empty <think></think> that the reply without reasoning was
    // generated after, which the template leaves out), never the turn before it.
    expect(served[AFTER_IMAGE]!.firstChange).toBeGreaterThanOrEqual(served[WRAPPED]!.prompt.length - 20);
    expect(served[NEW_TURN]!.firstChange).toBeGreaterThanOrEqual(served[AFTER_IMAGE]!.prompt.length - 20);
    // And the answer still has what it needs from the first file it read.
    expect(served[NEW_TURN]!.prompt).toContain(`release codename: ${CODENAME}`);
  });
});

describe('Qwen 3.5: the template, not the harness, rewrites the turn', () => {
  it('at a wrap-up note the turn changes at its first reply, as it did before #39', async () => {
    const { served } = await run(QWEN35, { oldServer: true });
    // Qwen 3.5 gives each reply in the turn an empty <think></think> and drops them at any user message.
    const firstReply = (p: string) => p.indexOf('<|im_start|>assistant\n') + '<|im_start|>assistant\n'.length;
    const at = firstDiff(served[OVER]!.prompt, served[WRAPPED]!.prompt) - firstReply(served[OVER]!.prompt);
    expect(at).toBeGreaterThanOrEqual(0);
    expect(at).toBeLessThan(4);
  });
});

describe('a reasoning budget on current llama.cpp: the server keeps it', () => {
  it.each([
    ['Qwen 3.5', QWEN35],
    ['Qwen 3', QWEN3],
  ])('%s: the reply goes on past the budget in one request, and nothing is read again', async (_, tmpl) => {
    const { served, agent } = await run(tmpl);
    // Six requests, not seven: no stopped request, no retry after a note.
    expect(served).toHaveLength(6);
    expect(served.some((r) => r.aborted)).toBe(false);
    // Every step with a budget asks the server to keep it; the over-budget reasoning was closed at it.
    expect(served.slice(1).every((r) => r.budget !== undefined)).toBe(true);
    expect(served[OVER]!.reply.reasoning).toContain(BUDGET_MESSAGE);
    expect(served[OVER]!.reply.reasoning!.length).toBeLessThan(4000 + BUDGET_MESSAGE.length + 1);
    // Each next step reads only what is new: the change is at the end of the previous prompt at the earliest,
    // the over-budget step included. (After it comes the screenshot, sent as a user message: Qwen 3.5's template
    // rewrites the turn at any user message, as it always has.)
    for (let i = 1; i <= OVER; i++)
      expect(served[i]!.firstChange).toBeGreaterThanOrEqual(served[i - 1]!.prompt.length - 20);
    expect(JSON.stringify(agent.session.messages())).not.toContain('[Reasoning budget]');
    expect(agent.thinkingStats.wrapped).toBe(1);
    expect(served.at(-1)!.prompt).toContain(`release codename: ${CODENAME}`);
  });

  it('a server that ignores the budget is stopped at a backstop, then the harness keeps budgets itself', async () => {
    const { served, events } = await run(QWEN35, { oldServer: true });
    expect(served[OVER]!.budget).toBe(1000);
    expect(served[OVER]!.aborted).toBe(true);
    // Let run to the backstop (1.5 times the budget), not stopped at it.
    expect(served[WRAPPED]!.messages.at(-1)).toMatchObject({ role: 'user' });
    expect(served.slice(WRAPPED + 1).every((r) => r.budget === undefined)).toBe(true);
    expect(events.some((e) => e.type === 'status' && /doesn't keep reasoning budgets/.test(e.text))).toBe(
      true,
    );
  });

  it('remembers a server that ignores budgets per model: another server is asked again', async () => {
    const { agent } = await run(QWEN35, { oldServer: true });
    const current = new LlamaEmulator({
      template: QWEN35,
      replies: [
        { reasoning: thought('fresh', 6000), calls: [{ name: 'read', arguments: { path: 'app.js' } }] },
      ],
    });
    const provider = new OpenAICompatProvider({
      id: 'other',
      baseUrl: 'http://other.local/v1',
      fetchImpl: current.fetch,
    });
    agent.setModel({ ...resolved(provider), providerId: 'other', model: 'other-model' });
    await agent.run('Read app.js again.');
    expect(current.served.length).toBeGreaterThan(0);
    expect(current.served.every((r) => r.budget !== undefined && !r.aborted)).toBe(true);
  });

  it('reasoning of long tokens (indented code) that the server cut at its budget is not taken for an ignored budget', async () => {
    // 10 characters a token: the server's cut comes at 10,000 characters, past where 1.5 times the budget counted
    // in characters would have stopped it and concluded the server ignores budgets.
    const { served, events } = await run(QWEN35, { charsPerToken: 10 });
    expect(served.some((r) => r.aborted)).toBe(false);
    expect(served[OVER]!.reply.reasoning).toContain(BUDGET_MESSAGE);
    expect(served.slice(1).every((r) => r.budget !== undefined)).toBe(true);
    expect(events.some((e) => e.type === 'status' && /doesn't keep reasoning budgets/.test(e.text))).toBe(
      false,
    );
  });

  it('a template check that is slow (a model still loading) does not hold requests, and is used once done', async () => {
    let release = () => {};
    const holdCheck = new Promise<void>((r) => (release = r));
    const emu = new LlamaEmulator({ template: QWEN35, replies: [] });
    const provider = new OpenAICompatProvider({
      id: 'l',
      baseUrl: 'http://l/v1',
      probeWait: 20,
      fetchImpl: (async (u: string | URL | Request, init?: RequestInit) => {
        await holdCheck;
        return emu.fetch(u, init);
      }) as typeof fetch,
    });
    // The first request waits briefly, then goes out as to an unknown server; the next does not wait at all.
    expect(await provider.thinkingInfo('m')).toMatchObject({ switch: 'unknown' });
    const t = performance.now();
    expect(await provider.thinkingInfo('m')).toMatchObject({ switch: 'unknown' });
    expect(performance.now() - t).toBeLessThan(15);
    expect(provider.keepsBudget('m')).toBe(false);
    // The check carries on, and once done it is used: no minute-long wait before asking again.
    release();
    await new Promise((r) => setTimeout(r, 50));
    expect(await provider.thinkingInfo('m')).toMatchObject({
      server: 'llama.cpp',
      switch: 'enable_thinking',
    });
    expect(provider.keepsBudget('m')).toBe(true);
  });

  it('a session that starts while the check is slow gets server budgets as soon as it is done', async () => {
    files();
    let release = () => {};
    const holdCheck = new Promise<void>((r) => (release = r));
    const emu = new LlamaEmulator({ template: QWEN35, replies: SCRIPT });
    const provider = new OpenAICompatProvider({
      id: 'l',
      baseUrl: 'http://l/v1',
      probeWait: 20,
      fetchImpl: (async (u: string | URL | Request, init?: RequestInit) => {
        if (!new URL(String(u)).pathname.endsWith('/chat/completions')) await holdCheck;
        return emu.fetch(u, init);
      }) as typeof fetch,
    });
    const { agent } = makeAgent(ws.dir, provider, {
      tools: new ToolRegistry().register(readTool),
      config: {
        reasoning: { ...testConfig().reasoning, mode: 'adaptive', routineBudget: 1000, keyBudget: 4096 },
      },
    });
    await agent.run(
      'Read config.txt, app.js, util.js and look at shot.png. Then tell me the release codename.',
    );
    const before = emu.served.length;
    expect(emu.served.every((r) => r.budget === undefined)).toBe(true);
    release();
    await new Promise((r) => setTimeout(r, 50));
    await agent.run('What was the codename again? Answer from what you read.');
    expect(emu.served.length).toBeGreaterThan(before);
    expect(emu.served.slice(before).every((r) => r.budget !== undefined && r.progress)).toBe(true);
  });

  it('sends the budget only when told the server keeps it', () => {
    const req = { model: 'm', system: 's', messages: [], tools: [] } as unknown as StreamRequest;
    expect(buildBody(req, { templateKwargs: true, reasoningBudget: 512 })).toMatchObject({
      reasoning_budget_tokens: 512,
      reasoning_budget_message: BUDGET_MESSAGE,
    });
    expect(buildBody(req, { templateKwargs: true })).not.toHaveProperty('reasoning_budget_tokens');
  });
});

describe('progress and unknown servers', () => {
  it('gpt-oss on llama.cpp: no reasoning sent back, but progress is still asked for', async () => {
    const { served } = await run(GPT_OSS);
    for (const r of served) {
      expect(r.progress).toBe(true);
      expect(hasReasoning(r)).toBe(false);
    }
  });

  it('an unknown OpenAI-compatible server gets the format from before #39, and no progress field', async () => {
    const { served } = await run(QWEN35, { unknownServer: true });
    expect(served).toHaveLength(7);
    for (const r of served) {
      expect(r.progress).toBe(false);
      expect(hasReasoning(r)).toBe(false);
      expect(r.budget).toBeUndefined();
    }
    expect(served[WRAPPED]!.messages.at(-1)).toMatchObject({ role: 'user' });
    // Each tool image after a line naming its tool and what it shows (see wire.ts imageCaption).
    expect(JSON.stringify(served[AFTER_IMAGE]!.messages)).toMatch(/"text":"Image from [a-z_]+: /);
  });

  it('progress is asked for only when the server is llama.cpp, whatever the reasoning format', () => {
    const req = { model: 'm', system: 's', messages: [], tools: [] } as unknown as StreamRequest;
    expect(buildBody(req, { templateKwargs: true })).not.toHaveProperty('return_progress');
    expect(buildBody(req, { templateKwargs: true, progress: true }).return_progress).toBe(true);
  });
});

// ---- the wire format itself ---------------------------------------------------------------------------------

function user(text: string): Message {
  return { role: 'user', content: [{ type: 'text', text }] };
}
function step(reasoning: string, id: string): Message {
  return {
    role: 'assistant',
    content: [
      { type: 'thinking', text: reasoning },
      { type: 'tool_use', id, name: 'read', input: { path: `${id}.txt` } },
    ],
  };
}
function result(id: string, images = false): Message {
  return {
    role: 'user',
    content: [
      {
        type: 'tool_result',
        toolUseId: id,
        content: `result ${id}`,
        ...(images ? { images: [{ mediaType: 'image/png', data: 'AAAA' }] } : {}),
      },
    ],
  };
}
const call = (id: string) => ({
  id,
  type: 'function',
  function: { name: 'read', arguments: JSON.stringify({ path: `${id}.txt` }) },
});

const history: Message[] = [
  user('first task'),
  step('old reasoning', 'a'),
  result('a'),
  { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
  user('second task'),
  step('reasoning one', 'b'),
  result('b'),
  step('reasoning two', 'c'),
  result('c'),
];

describe('the wire format', () => {
  it('plain: byte for byte what every server got before #39', () => {
    const wire = toWireMessages([
      ...history,
      user('[Reasoning budget] act'),
      step('r', 'd'),
      result('d', true),
    ]);
    expect(wire).toEqual([
      { role: 'user', content: 'first task' },
      { role: 'assistant', content: null, tool_calls: [call('a')] },
      { role: 'tool', tool_call_id: 'a', content: 'result a' },
      { role: 'assistant', content: 'done' },
      { role: 'user', content: 'second task' },
      { role: 'assistant', content: null, tool_calls: [call('b')] },
      { role: 'tool', tool_call_id: 'b', content: 'result b' },
      { role: 'assistant', content: null, tool_calls: [call('c')] },
      { role: 'tool', tool_call_id: 'c', content: 'result c' },
      { role: 'user', content: '[Reasoning budget] act' },
      { role: 'assistant', content: null, tool_calls: [call('d')] },
      { role: 'tool', tool_call_id: 'd', content: 'result d' },
      {
        role: 'user',
        content: [
          // Since images got captions: a line naming the tool and what the image is, before each one.
          { type: 'text', text: 'Image from read: result d' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ],
      },
    ]);
  });

  it('reasoning goes back only after the last message sent as a user: a note or tool images count', () => {
    const reasoning = (msgs: Message[]) =>
      toWireMessages(msgs, { reasoning: true })
        .filter((m) => m.role === 'assistant')
        .map((m) => m.reasoning_content);
    expect(reasoning(history)).toEqual([undefined, undefined, 'reasoning one', 'reasoning two']);
    // Tool images go as a user message, which the template takes as the last query: only what follows.
    const withImage = [...history.slice(0, 6), result('b', true), step('three', 'e')];
    expect(replayStart(withImage)).toBe(7);
    expect(reasoning(withImage)).toEqual([undefined, undefined, undefined, 'three']);
  });
});

describe('context accounting', () => {
  it('counts reasoning only where it is sent: since the last user message, and only when it goes back', () => {
    const long = 'x'.repeat(40_000);
    const msgs: Message[] = [user('first'), step(long, 'a'), result('a'), user('second'), step(long, 'b')];
    const sent = estimateMessages(msgs, { reasoning: true });
    const notSent = estimateMessages(msgs, { reasoning: false });
    expect(sent - notSent).toBeGreaterThan(9000);
    expect(sent - notSent).toBeLessThan(12_000); // the first turn's reasoning is not counted
    // After a note (a user message) none of it is sent.
    expect(
      estimateMessages([...msgs, result('b'), user('[Reasoning budget] act')], { reasoning: true }),
    ).toBeLessThan(sent);
  });
});

describe('progress display', () => {
  it('says how much of the prompt came from the cache, and how far through the rest it is', () => {
    expect(readingDetails({ total: 40_000, cached: 28_000, processed: 34_000 })).toEqual([
      '6k of 12k new tokens (50%)',
      '28k cached',
    ]);
    expect(readingDetails({ total: 5000, cached: 0, processed: 0 })).toEqual(['0 of 5k new tokens (0%)']);
    expect(readingDetails({ total: 900, cached: 900, processed: 900 })).toEqual(['900 tokens', '900 cached']);
  });
});

it('calibrates context against the sent prompt before a tool call creates a synthetic result', async () => {
  const call = callTool('w', 'write', { path: 'report.txt', content: 'a'.repeat(7000) });
  const provider = new ScriptedProvider([
    [
      { type: 'thinking', delta: 'r'.repeat(14000) },
      ...call.slice(0, -1),
      { type: 'usage', usage: { inputTokens: 22000, outputTokens: 6000 } },
      { type: 'done', stopReason: 'tool_use' },
    ],
    say('done'),
  ]);
  const { agent, events } = makeAgent(ws.dir, provider, {
    config: {
      loopDetection: false,
      reasoning: { mode: 'always' },
    },
  });
  await agent.run('write the report');
  expect(provider.requests).toHaveLength(2);
  const sent = provider.requests[0]!.messages.length;
  const next = provider.requests[1]!.messages;
  expect(contexts(events)[1]).toBe(22000 + estimateMessages(next, { from: sent }));
});

it('discovers tool and chat templates independently and caches both', async () => {
  const chat = new LlamaEmulator({ template: QWEN3, replies: [] });
  const tools = new LlamaEmulator({ template: QWEN35, replies: [] });
  let renders = 0;
  const provider = new OpenAICompatProvider({
    id: 'local',
    baseUrl: 'http://localhost/v1',
    fetchImpl: async (url, init) => {
      if (String(url).includes('/props'))
        return Response.json({ chat_template: QWEN3, chat_template_tool_use: QWEN35 });
      const body = JSON.parse(String(init?.body));
      renders++;
      if (body.tools) expect(body.tools[0].function.name).toBe('ls');
      return Response.json({
        prompt: (body.tools ? tools : chat).render(body.messages, body.chat_template_kwargs, body.tools),
      });
    },
  });
  const [withTools, chatOnly] = await Promise.all(
    [true, false].map((hasTools) => provider.thinkingInfo('dual', undefined, hasTools)),
  );
  expect(withTools!.server).toBe('llama.cpp');
  expect(chatOnly!.server).toBe('llama.cpp');
  // Either way, no reasoning goes back to a local server.
  expect(provider.promptReasoning('dual', true)).toBe(false);
  expect(provider.promptReasoning('dual', false)).toBe(false);
  const initial = renders;
  await provider.thinkingInfo('dual');
  expect(renders).toBe(initial);
});

it('retries discovery after a user cancels the initial probe', async () => {
  const emu = new LlamaEmulator({ template: QWEN35, replies: [] });
  const provider = new OpenAICompatProvider({
    id: 'local',
    baseUrl: 'http://local/v1',
    fetchImpl: emu.fetch,
  });
  await provider.thinkingInfo('m', AbortSignal.abort());
  const info = await provider.thinkingInfo('m');
  expect(info).toMatchObject({ server: 'llama.cpp', switch: 'enable_thinking' });
});

it('preserves required DeepSeek reasoning across multiple turns when tools are supplied', async () => {
  const bodies: Record<string, unknown>[] = [];
  const provider = new OpenAICompatProvider({
    id: 'custom',
    baseUrl: 'https://api.deepseek.com/v1',
    fetchImpl: async (url, init) => {
      expect(String(url)).toBe('https://api.deepseek.com/v1/chat/completions');
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      if (body.tools && !body.messages.some((m: WireMsg) => m.reasoning_content === 'old reasoning'))
        return new Response('missing reasoning_content', { status: 400 });
      return new Response('data: [DONE]\n\n');
    },
  });
  await provider.thinkingInfo('test');
  const opts = { model: 'test', messages: history, system: 's', thinking: false as const };
  await assemble(
    provider.stream({ ...opts, tools: [{ name: 'read', description: 'read file', inputSchema: {} }] }),
  );
  await assemble(provider.stream({ ...opts, tools: [] }));
  const wire = bodies[0]!.messages as WireMsg[];
  expect(wire.map((m) => m.reasoning_content).filter(Boolean)).toEqual([
    'old reasoning',
    'reasoning one',
    'reasoning two',
  ]);
  expect(bodies[0]!.thinking).toEqual({ type: 'disabled' });
  expect(JSON.stringify(bodies[1]!.messages)).not.toContain('reasoning_content');
  expect(provider.promptReasoning('test', true)).toBe('all');
  expect(provider.promptReasoning('test', false)).toBe(false);
  const oldTurn = [user('one'), step('x'.repeat(14000), 'a'), result('a'), user('two')];
  expect(
    estimateMessages(oldTurn, { reasoning: 'all' }) - estimateMessages(oldTurn, { reasoning: true }),
  ).toBe(4000);
});
