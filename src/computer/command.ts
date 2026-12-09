import type { Runtime } from '../runtime.js';

/** /computer, the same in every front end. */
export async function computerCommand(
  runtime: Runtime,
  args: string,
): Promise<{ text: string; level: 'info' | 'success' | 'warn' | 'error' }> {
  const a = args.trim().toLowerCase() || 'status';
  if (a === 'on') {
    try {
      const c = await runtime.setComputer(true);
      const mode = runtime.policy.mode;
      return {
        text:
          `Computer use on (saved): the agent can see the screen and use the mouse and keyboard of ${c?.name ?? 'this desktop'}. ` +
          `It follows the approval mode, now ${mode}` +
          (mode === 'ask' || mode === 'edits'
            ? ': you approve each action.'
            : mode === 'plan'
              ? ': it can look but not act.'
              : ': actions run without asking.') +
          ' To stop it at any moment, push the mouse pointer into the top-left corner of the screen, or press Esc here.' +
          (runtime.sandbox.mode === 'container'
            ? ' The container sandbox is on, so the tools will refuse until you switch the sandbox to guard or off.'
            : ''),
        level: 'success',
      };
    } catch (e) {
      return { text: `Computer use stays off: ${(e as Error).message}`, level: 'error' };
    }
  }
  if (a === 'off') {
    await runtime.setComputer(false);
    return { text: 'Computer use off (saved).', level: 'success' };
  }
  if (a !== 'status') return { text: 'Usage: /computer on | off | status', level: 'warn' };
  const c = runtime.computer;
  return c
    ? {
        text: `Computer use is on: ${c.name}, screenshots at most ${c.config.maxSide}px, approval mode ${runtime.policy.mode}. Stop it by pushing the pointer into the top-left corner.`,
        level: 'info',
      }
    : {
        text: 'Computer use is off. /computer on lets the agent see the screen and use the mouse and keyboard.',
        level: 'info',
      };
}
