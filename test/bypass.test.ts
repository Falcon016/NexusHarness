import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { asksForDiskFormat, parseRequired } from '../src/policy/disk-format.js';
import type { StreamRequest } from '../src/llm/types.js';
import { callTool, makeAgent, say, ScriptedProvider, tmpWorkspace } from './helpers.js';

let ws: ReturnType<typeof tmpWorkspace>;
beforeEach(() => (ws = tmpWorkspace()));
afterEach(() => ws.cleanup());

const lastText = (r: StreamRequest) =>
  r.messages
    .at(-1)!
    .content.map((b) => (b.type === 'text' ? b.text : ''))
    .join('');
const toolResult = (r: StreamRequest) =>
  r.messages
    .at(-1)!
    .content.map((b) => (b.type === 'tool_result' ? String(b.content) : ''))
    .join('');
// Harmless: it only prints, but it reads as disk formatting to the policy.
const FORMAT = 'echo mkfs.ext4 /dev/sdz9';

describe('bypass mode: disk formatting without asking the user', () => {
  it('runs when the user asked for it, with no check and no approval', async () => {
    let asked = 0;
    const p = new ScriptedProvider([callTool('f1', 'bash', { command: FORMAT }), say('Formatted.')]);
    const { agent } = makeAgent(ws.dir, p, {
      mode: 'bypass',
      approver: async () => (asked++, { allow: false }),
    });
    await agent.run('Format the USB drive at /dev/sdz9 as ext4, please.');
    expect(asked).toBe(0);
    expect(p.requests).toHaveLength(2);
    expect(toolResult(p.requests[1]!)).toContain('mkfs.ext4 /dev/sdz9');
    expect(toolResult(p.requests[1]!)).not.toContain('Denied');
  });

  it('otherwise asks the model, on the conversation without the pending call, and runs when the task needs it', async () => {
    let asked = 0;
    const p = new ScriptedProvider([
      callTool('f1', 'bash', { command: FORMAT }),
      say(
        '{"required": true, "reason": "The new partition has no filesystem yet and the task is to mount it."}',
      ),
      say('Done.'),
    ]);
    const { agent, session } = makeAgent(ws.dir, p, {
      mode: 'bypass',
      approver: async () => (asked++, { allow: false }),
    });
    await agent.run('Mount the new partition /dev/sdz9 at /mnt/data.');
    expect(asked).toBe(0);
    const check = p.requests[1]!;
    expect(lastText(check)).toContain('[Safety check]');
    expect(lastText(check)).toContain(`$ ${FORMAT}`);
    expect(check.thinking).toBe(false);
    // The reply holding the call is left out; the rest is the conversation as it was.
    expect(check.messages.slice(0, -1)).toEqual(p.requests[0]!.messages);
    expect(toolResult(p.requests[2]!)).toContain('mkfs.ext4 /dev/sdz9');
    expect(JSON.stringify(session.messages())).not.toContain('[Safety check]');
  });

  it('refuses when the check says the task does not need it, or gives no clear answer', async () => {
    for (const answer of [
      '{"required": false, "reason": "Deleting the old files is enough."}',
      'Probably fine.',
    ]) {
      const p = new ScriptedProvider([
        callTool('f1', 'bash', { command: FORMAT }),
        say(answer),
        say('Understood.'),
      ]);
      const { agent } = makeAgent(ws.dir, p, { mode: 'bypass' });
      await agent.run('Clean up the old build output.');
      const result = toolResult(p.requests[2]!);
      expect(result).toContain('Denied');
      expect(result).toContain('filesystem formatting only runs when the user asked for it');
    }
  });

  it('is refused outright in auto mode, with no check', async () => {
    const p = new ScriptedProvider([callTool('f1', 'bash', { command: FORMAT }), say('OK.')]);
    const { agent } = makeAgent(ws.dir, p, { mode: 'auto' });
    await agent.run('Format the USB drive at /dev/sdz9 as ext4.');
    expect(p.requests).toHaveLength(2);
    expect(toolResult(p.requests[1]!)).toContain('Blocked: filesystem formatting');
  });
});

describe('reading a request for disk formatting', () => {
  it('needs a formatting verb and a disk in the same sentence', () => {
    for (const t of [
      'format the usb drive as fat32',
      'Please wipe /dev/sdb and repartition it.',
      'Reformat my D: drive',
      'Erase the SD card and flash the image.',
      'run mkfs on it',
      'partition the new NVMe disk with one ext4 partition',
    ])
      expect(asksForDiskFormat(t), t).toBe(true);
    for (const t of [
      'format the json output nicely',
      'clean up the build folder',
      'The disk is almost full. Format the report as a table.',
      'wipe the cache directory',
      'Mount the new partition at /mnt/data.',
      'Mount the new partition /dev/sdz9 at /mnt/data.',
    ])
      expect(asksForDiskFormat(t), t).toBe(false);
  });

  it('reads the check strictly', () => {
    expect(parseRequired('{"required": true, "reason": "x"}')).toEqual({ required: true, reason: 'x' });
    expect(parseRequired('{"required": "yes"}').required).toBe(false);
    expect(parseRequired('yes, required').required).toBe(false);
    expect(
      parseRequired('<think>{"required": true}</think>{"required": false, "reason": "no"}').required,
    ).toBe(false);
  });
});
