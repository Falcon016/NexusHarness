import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listSessions, transcript } from '../src/agent/history.js';
import { WritingLoop, writingLoopNote } from '../src/agent/loops.js';
import { isHarnessNote, SETTINGS_NOTE, SUMMARY_NOTE, TODO_CHECK } from '../src/agent/notes.js';
import { settingsNote } from '../src/agent/prompt.js';
import { Session } from '../src/agent/session.js';
import { textCallNote, textToolCalls } from '../src/agent/textcalls.js';
import { ThinkingBudget, wrapUpNote } from '../src/agent/thinking.js';
import { GuardSandbox } from '../src/sandbox/guard.js';
import { BUILTINS } from '../src/tui/commands.js';
import { tmpWorkspace } from './helpers.js';

/** Every note the harness writes into the conversation as a user message, built the way the agent builds it. */
const NOTES = {
  settings: settingsNote({ mode: 'auto' }),
  toolCall: textCallNote(['browser_evaluate'], ['read', 'write']),
  loop: writingLoopNote(new WritingLoop('thinking', { role: 'assistant', content: [] })),
  reasoning: wrapUpNote(new ThinkingBudget('I should read the file first.', 4000)),
  taskList: `${TODO_CHECK} Your task list still shows 1 unfinished item:\n- x`,
};

describe('harness notes', () => {
  it('recognises every note the harness writes, and nothing the user writes', () => {
    for (const [kind, text] of Object.entries(NOTES))
      expect([kind, isHarnessNote(text)]).toEqual([kind, true]);
    expect(SETTINGS_NOTE).toBe('[Settings changed]');
    for (const text of [
      'fix the build',
      '[Goal] Work towards this goal',
      '[my tag] please look',
      'Task list check',
    ])
      expect(isHarnessNote(text)).toBe(false);
  });

  it('keeps notes out of /resume and the sessions tool, wherever they fall', () => {
    const ws = tmpWorkspace();
    try {
      const root = join(ws.dir, 'sessions');
      const s = Session.create('/work/app', join(root, 'p'));
      const say = (role: 'user' | 'assistant', text: string) =>
        s.append({ role, content: [{ type: 'text', text }] });
      say('user', 'add a --json flag');
      say('assistant', '<tool_call>{"name":"browser_evaluate"}</tool_call>');
      say('user', NOTES.toolCall);
      say('assistant', 'Done.');
      say('user', 'now the csv flag');
      say('assistant', 'Done too.');
      say('user', NOTES.settings);
      say('user', NOTES.taskList);
      const [info] = listSessions({ root, project: 'p', currentFile: () => undefined });
      expect(info!.first).toBe('add a --json flag');
      expect(info!.last).toBe('now the csv flag');
      const users = transcript(s.filePath!)
        .filter((e) => e.role === 'user')
        .map((e) => e.text);
      expect(users).toEqual(['add a --json flag', 'now the csv flag']);
    } finally {
      ws.cleanup();
    }
  });
});

describe('/export', () => {
  let ws: ReturnType<typeof tmpWorkspace>;
  beforeEach(() => (ws = tmpWorkspace()));
  afterEach(() => ws.cleanup());

  it('leaves the notes out and labels goal messages and summaries for what they are', () => {
    const s = Session.create(ws.dir);
    const say = (role: 'user' | 'assistant', text: string) =>
      s.append({ role, content: [{ type: 'text', text }] });
    say('user', 'fix the login bug');
    say('assistant', 'Looking.');
    for (const n of Object.values(NOTES)) say('user', n);
    say('user', '[Goal] Not met yet: the test still fails.');
    say('user', `${SUMMARY_NOTE}. Background only, not a new request.]\nEarlier: we read the code.`);
    say('assistant', 'Fixed.');
    const notices: string[] = [];
    const runtime = { cwd: ws.dir, agent: { session: s }, sandbox: new GuardSandbox({ cwd: ws.dir }) };
    const store = { notice: (t: string) => notices.push(t) };
    BUILTINS.find((c) => c.name === 'export')!.run('out.md', { runtime, store } as never);
    expect(notices[0]).toMatch(/^Saved /);
    const md = readFileSync(join(ws.dir, 'out.md'), 'utf8');
    expect(md).toContain('**You**\n\nfix the login bug');
    expect(md).toContain('**Goal**\n\n[Goal] Not met yet');
    expect(md).toContain('**Summary**\n\n[Summary of the earlier conversation');
    expect(md.match(/\*\*You\*\*/g)).toHaveLength(1);
    for (const n of Object.values(NOTES)) expect(md).not.toContain(n.slice(0, 40));
  });
});

describe('a tool call written as text', () => {
  it('is not mistaken for a mention of the format in inline code', () => {
    expect(textToolCalls('Qwen writes calls like `<function=read>` with parameters.')).toBeUndefined();
    expect(textToolCalls('The format is `<tool_call>{"name":"x"}</tool_call>`.')).toBeUndefined();
    expect(textToolCalls('Or ``<invoke name="foo">`` in the Anthropic style.')).toBeUndefined();
  });

  it('is still found when it is a call, backticks inside it or not', () => {
    expect(
      textToolCalls('<tool_call>{"name":"bash","arguments":{"command":"echo `date`"}}</tool_call>'),
    ).toEqual(['bash']);
    expect(
      textToolCalls(
        'Running it now.\n<tool_call>\n<function=browser_evaluate>\n<parameter=script>`1`</parameter>\n</function>\n</tool_call>',
      ),
    ).toEqual(['browser_evaluate']);
    expect(
      textToolCalls('See `x` first.\n<function=read>\n<parameter=path>a.ts</parameter>\n</function>'),
    ).toEqual(['read']);
  });
});
