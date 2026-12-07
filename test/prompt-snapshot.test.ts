import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SETTINGS_NOTE } from '../src/agent/prompt.js';
import { Runtime } from '../src/runtime.js';
import { callTool, makeAgent, say, ScriptedProvider, tmpWorkspace } from './helpers.js';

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

  it('includes a long instruction file whole', async () => {
    const long = `${'rule '.repeat(10_000)}LAST RULE`;
    const { rt, prompt } = await boot(long);
    expect(prompt()).toContain(long);
    expect(rt.warnings.join('\n')).not.toContain('AGENTS.md');
  });

  it('keeps stating the approval mode and sandbox it started with; a change is told in one note', async () => {
    const { rt, prompt } = await boot('rule one');
    const before = prompt();
    expect(before).toContain('Approval mode: ask.');
    expect(rt.settingsNoteFor('main')).toBeUndefined();

    rt.setApprovalMode('bypass');
    expect(prompt()).toBe(before);
    const note = rt.settingsNoteFor('main')!;
    expect(note.startsWith(SETTINGS_NOTE)).toBe(true);
    expect(note).toContain('Approval mode is now bypass.');
    expect(note).not.toContain('Sandbox');
    // Told once.
    expect(rt.settingsNoteFor('main')).toBeUndefined();

    // Cycled through and back to what it was last told before a request went out: nothing to tell.
    rt.setApprovalMode('plan');
    rt.setApprovalMode('bypass');
    expect(rt.settingsNoteFor('main')).toBeUndefined();

    rt.setSandboxMode('off');
    expect(prompt()).toBe(before);
    expect(rt.settingsNoteFor('main')).toContain('Sandbox is now: ');

    // A new conversation states the settings as they are now, with nothing left to tell.
    rt.newSession();
    expect(prompt()).toContain('Approval mode: bypass.');
    expect(rt.settingsNoteFor('main')).toBeUndefined();
  });

  it('the agent adds the note before its next request, mid-turn too, and the system prompt stays the same', async () => {
    const ws = tmpWorkspace();
    cleanups.push(ws.cleanup);
    let pending: string | undefined;
    const p = new ScriptedProvider([
      () => {
        // The user switches mode while the model is working.
        pending = `${SETTINGS_NOTE} The user changed a setting.\n- Approval mode is now plan.`;
        return callTool('l1', 'ls', { path: '.' });
      },
      say('Done.'),
    ]);
    const { agent } = makeAgent(ws.dir, p, {
      settingsNote: () => {
        const n = pending;
        pending = undefined;
        return n;
      },
    });
    await agent.run('list the files');
    const [first, second] = p.requests;
    expect(JSON.stringify(first!.messages)).not.toContain(SETTINGS_NOTE);
    const last = second!.messages.at(-1)!;
    expect(last.role).toBe('user');
    expect(last.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('now plan') });
    // Everything before the note is what the server already has.
    expect(second!.messages.slice(0, first!.messages.length)).toEqual(first!.messages);
    expect(second!.system).toBe(first!.system);
  });
});
