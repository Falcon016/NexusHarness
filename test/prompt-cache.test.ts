import { describe, expect, it } from 'vitest';
import { estimateMessages } from '../src/agent/context.js';
import { buildBody, withReasoning } from '../src/llm/openai.js';
import type { Message, StreamRequest } from '../src/llm/types.js';
import { readingDetails } from '../src/tui/activity.js';

const user = (text: string): Message => ({ role: 'user', content: [{ type: 'text', text }] });
const step = (thought: string, id: string): Message => ({
  role: 'assistant',
  content: [
    { type: 'thinking', text: thought },
    { type: 'tool_use', id, name: 'read', input: { path: 'a.ts' } },
  ],
});
const result = (id: string): Message => ({
  role: 'user',
  content: [{ type: 'tool_result', toolUseId: id, content: 'file text' }],
});

// Two turns: the first finished, the second in the middle of its tool calls.
const history: Message[] = [
  user('first task'),
  step('old reasoning', 'a'),
  result('a'),
  { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
  user('second task'),
  step('new reasoning one', 'b'),
  result('b'),
  step('new reasoning two', 'c'),
  result('c'),
];

describe("keeping llama.cpp's prompt cache", () => {
  it("sends back the current turn's reasoning, so the prompt extends the cached one exactly", () => {
    const wire = withReasoning(history);
    const reasoning = wire.filter((m) => m.role === 'assistant').map((m) => m.reasoning_content);
    // The template drops reasoning before the last user message, so it is not sent there either.
    expect(reasoning).toEqual([undefined, undefined, 'new reasoning one', 'new reasoning two']);
  });

  it('counts tool results and their images as part of the turn, not as a new user message', () => {
    const withImage: Message[] = [
      ...history.slice(0, 6),
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            toolUseId: 'b',
            content: 'shot',
            images: [{ mediaType: 'image/png', data: 'AAAA' }],
          },
        ],
      },
      step('after the screenshot', 'c'),
    ];
    const reasoning = withReasoning(withImage)
      .filter((m) => m.role === 'assistant')
      .map((m) => m.reasoning_content);
    expect(reasoning.slice(-2)).toEqual(['new reasoning one', 'after the screenshot']);
  });

  it('only for local servers: hosted APIs get no reasoning_content, and are not asked for progress', () => {
    const req = { messages: history, tools: [], system: 's' } as unknown as StreamRequest;
    const local = buildBody(req, { templateKwargs: true });
    const hosted = buildBody(req);
    expect(JSON.stringify(local.messages)).toContain('reasoning_content');
    expect(JSON.stringify(hosted.messages)).not.toContain('reasoning_content');
    expect(local.return_progress).toBe(true);
    expect(hosted).not.toHaveProperty('return_progress');
  });

  it("does not count earlier turns' reasoning towards the context, since it is never sent", () => {
    const long = 'x'.repeat(40_000);
    const before: Message[] = [user('first'), step(long, 'a'), result('a'), user('second')];
    const now: Message[] = [user('first'), step('', 'a'), result('a'), user('second'), step(long, 'b')];
    expect(estimateMessages(before)).toBeLessThan(1000);
    expect(estimateMessages(now)).toBeGreaterThan(9000);
  });

  it('says how much of the prompt came from the cache, and how far through the rest it is', () => {
    expect(readingDetails({ total: 40_000, cached: 28_000, processed: 34_000 })).toEqual([
      '6k of 12k new tokens (50%)',
      '28k cached',
    ]);
    expect(readingDetails({ total: 5000, cached: 0, processed: 0 })).toEqual(['0 of 5k new tokens (0%)']);
    expect(readingDetails({ total: 900, cached: 900, processed: 900 })).toEqual(['900 tokens', '900 cached']);
  });
});
