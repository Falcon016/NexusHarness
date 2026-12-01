import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PROGRESS_NOTE } from '../src/agent/agent.js';
import { buildSystemPrompt } from '../src/agent/prompt.js';
import { rewriteNote } from '../src/tools/fs-tools.js';
import { AutoProvider, callTool, makeAgent, say, tmpWorkspace } from './helpers.js';

let ws: ReturnType<typeof tmpWorkspace>;
beforeEach(() => (ws = tmpWorkspace()));
afterEach(() => ws.cleanup());

const resultsOf = (msgs: { content: { type: string }[] }[]) =>
  msgs
    .flatMap((m) => m.content)
    .filter((b): b is { type: 'tool_result'; content: string } => b.type === 'tool_result');

describe('finishing the request', () => {
  it('tells the model to do what was asked, decide what done means, and stop when it is', () => {
    const p = buildSystemPrompt({
      cwd: ws.dir,
      configDir: ws.dir,
      mode: 'auto',
      sandboxDescription: 'guard',
      toolNames: ['read', 'edit', 'write', 'todo_write'],
      skills: [],
    });
    expect(p).toContain('# Scope and finishing');
    expect(p).toContain('Do what was asked: nothing more, nothing less.');
    expect(p).toContain('decide what "done" means');
    expect(p).toContain('stop: reply with a short summary');
    expect(p).toContain('the steps the request needs, not extra ideas');
  });

  it('asks every 20 rounds whether the request is done, keeping the request in view, and never stops the work', async () => {
    for (let i = 0; i < 25; i++) writeFileSync(join(ws.dir, `f${i}.txt`), `file ${i}`);
    const p = new AutoProvider([
      ...Array.from({ length: 25 }, (_, i) => callTool(`r${i}`, 'read', { path: `f${i}.txt` })),
      say('Built the page; it loads and the button works.'),
    ]);
    const { agent, events, session } = makeAgent(ws.dir, p);
    await agent.run('make a page with a button that counts clicks');
    const results = resultsOf(session.messages());
    expect(results).toHaveLength(25);
    const checked = results.filter((r) => r.content.includes(PROGRESS_NOTE));
    expect(checked).toHaveLength(1);
    expect(results[19]!.content).toContain(
      `${PROGRESS_NOTE} 20 rounds of tool calls into this request: "make a page with a button that counts clicks"`,
    );
    expect(results[19]!.content).toContain('Do not start improvements that were not asked for.');
    // All 25 reads ran and the turn ended with the model's own answer.
    expect(results.every((r) => r.content.startsWith('file') || r.content.includes('file'))).toBe(true);
    expect(
      events.some((e) => e.type === 'status' && e.text.startsWith('Progress check after 20 rounds')),
    ).toBe(true);
  });
});

describe('rewriting a whole file for a small change', () => {
  const big = Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n');

  it('points the model at edit when most of the file was already there', () => {
    const changed = big.replace('line 50', 'line fifty');
    expect(rewriteNote(big, changed, 1)).toContain('use edit');
    expect(rewriteNote(big, changed, 1)).toContain('199 of these 200 lines were already there');
  });

  it('says nothing for a new file, a small file, or a real rewrite', () => {
    expect(rewriteNote(undefined, big, 200)).toBe('');
    expect(rewriteNote('a\nb', 'a\nc', 1)).toBe('');
    expect(rewriteNote(big, big, 150)).toBe('');
  });
});
