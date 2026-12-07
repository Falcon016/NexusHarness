import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { INSTRUCTIONS_LIMIT } from '../src/agent/prompt.js';
import { Runtime } from '../src/runtime.js';
import { tmpWorkspace } from './helpers.js';

describe('the system prompt holds still during a conversation', () => {
  const cleanups: (() => unknown)[] = [];
  afterEach(async () => {
    vi.useRealTimers();
    for (const c of cleanups.splice(0).reverse()) await c();
  });

  async function boot(instructions: string) {
    const ws = tmpWorkspace();
    cleanups.push(ws.cleanup);
    const work = join(ws.dir, 'work');
    mkdirSync(work);
    const file = join(work, 'AGENTS.md');
    writeFileSync(file, instructions);
    const rt = await Runtime.create({ cwd: work, env: { ...process.env, NEXUS_HOME: join(ws.dir, 'home') } });
    cleanups.push(() => rt.dispose());
    return { rt, file, prompt: () => rt.systemPrompt('main') };
  }

  it('does not change when AGENTS.md is edited or the day rolls over', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2030-01-01T23:59:00Z'));
    const { file, prompt } = await boot('rule one');
    const before = prompt();
    writeFileSync(file, 'rule two');
    vi.setSystemTime(new Date('2030-01-02T00:01:00Z'));
    expect(prompt()).toBe(before);
  });

  it('reads them again for a new conversation, after a compaction and on reload', async () => {
    const { rt, file, prompt } = await boot('rule one');
    expect(prompt()).toContain('rule one');

    writeFileSync(file, 'rule two');
    rt.newSession();
    expect(prompt()).toContain('rule two');

    writeFileSync(file, 'rule three');
    const kept = rt.agent.session.append({ role: 'user', content: [{ type: 'text', text: 'hi' }] });
    expect(prompt()).toContain('rule two');
    rt.agent.session.appendCompaction('summary', kept);
    expect(prompt()).toContain('rule three');

    writeFileSync(file, 'rule four');
    rt.reloadInstructions();
    expect(prompt()).toContain('rule four');
  });

  it('says when a long instruction file is cut off', async () => {
    const { rt, prompt } = await boot('x'.repeat(INSTRUCTIONS_LIMIT + 500));
    expect(prompt()).toContain(`only the first ${INSTRUCTIONS_LIMIT} of ${INSTRUCTIONS_LIMIT + 500}`);
    expect(rt.warnings.join('\n')).toContain('go into the prompt');
  });
});
