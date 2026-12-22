import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import { detectShell, killTree } from '../sandbox/shell.js';
import { redact } from '../util/redact.js';
import { cleanOutput, HeadTail, saveOutput } from './output.js';
import { defineTool } from './types.js';

const OUTPUT_LIMIT = 30_000;
/** After the shell has exited: how long its output may stay quiet, and how long to wait for it at most. */
const QUIET_MS = 250;
const LINGER_MS = 2000;

/** Commands left running in the background, stopped with the harness: their output pipe ends with it anyway. */
const background = new Set<number>();
let watchingExit = false;
function leaveRunning(child: ChildProcess): void {
  if (!child.pid) return;
  if (!watchingExit) {
    watchingExit = true;
    process.once('exit', () => background.forEach((pid) => killTree(pid)));
  }
  const pid = child.pid;
  background.add(pid);
  // Keep reading, so it does not block on a full pipe; and do not keep the harness open for it.
  for (const s of [child.stdout, child.stderr]) {
    s?.removeAllListeners('data');
    s?.on('error', () => undefined);
    s?.resume();
    (s as unknown as { unref?: () => void } | null)?.unref?.();
  }
  child.once('close', () => background.delete(pid));
}

export const bashTool = defineTool({
  name: 'bash',
  description: `Run a shell command in the workspace and return its combined output and exit code. Each call is a fresh shell (no state carries over), so use absolute paths or chain with &&. Shell on this machine: ${detectShell().name}. Commands that wait for input will hang until the timeout; pass non-interactive flags. Start a server or watcher in the background, with its output in a file (\`npm run dev > dev.log 2>&1 &\`). Long output is shortened in the middle and retained, redacted output is saved to a file named in the result. If the capture limit is exceeded, the result says so; redirect output to a file for a complete log.`,
  risk: 'exec',
  schema: z.object({
    command: z.string().min(1).describe('The command to run'),
    description: z.string().optional().describe('Short human-readable summary of what this does'),
    timeout_ms: z.number().int().min(1000).max(600_000).optional().describe('Timeout, default 120000'),
  }),
  primaryArg: (i) => i.command,
  describe: (i) => i.description ?? i.command.split('\n')[0]!,
  async execute(input, ctx) {
    const wrapped = ctx.sandbox.wrapExec({ command: input.command, cwd: ctx.cwd, env: process.env });
    const timeout = input.timeout_ms ?? 120_000;
    return new Promise((resolve) => {
      const child = spawn(wrapped.file, wrapped.args, {
        cwd: wrapped.cwd,
        env: wrapped.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
      const buf = new HeadTail();
      let timedOut = false;
      let aborted = false;
      let done = false;
      let lastProgress = 0;
      let lastData = 0;

      const read = (stream: NodeJS.ReadableStream) => {
        // One decoder per stream: a character can arrive in two pieces.
        const decoder = new StringDecoder('utf8');
        stream.on('data', (d: Buffer) => {
          buf.add(decoder.write(d));
          const now = (lastData = Date.now());
          if (now - lastProgress > 100) {
            lastProgress = now;
            ctx.progress(redact(buf.end(2000)));
          }
        });
      };
      read(child.stdout);
      read(child.stderr);

      const kill = () => {
        killTree(child.pid);
        wrapped.kill?.();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeout);
      const onAbort = () => {
        aborted = true;
        kill();
      };
      ctx.signal.addEventListener('abort', onAbort, { once: true });

      const finish = (code: number | null, how: { err?: Error; running?: boolean } = {}) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearInterval(linger);
        ctx.signal.removeEventListener('abort', onAbort);
        if (how.err)
          return resolve({ content: `Failed to start command: ${how.err.message}`, isError: true });
        const full = redact(cleanOutput(buf.text()));
        const limit = Math.min(OUTPUT_LIMIT, Math.max(1000, (ctx.outputLimit ?? OUTPUT_LIMIT) - 400));
        const out =
          full.length > limit || buf.truncated
            ? saveOutput(full, limit, { captureTruncated: buf.truncated })
            : full;
        if (aborted) return resolve({ content: `${out}\n[interrupted by user]`.trim(), isError: true });
        if (timedOut)
          return resolve({
            content:
              `${out}\n[timed out after ${timeout}ms and was killed. If it is a server or watcher, start it in the ` +
              'background with its output in a file; if it needs longer, set timeout_ms]'.trim(),
            isError: true,
          });
        const status =
          (code === 0 ? '' : `\n[exit code ${code}]`) +
          (how.running
            ? '\n[a background process is still running; what it prints from here on is not shown. Send its output to a file to read it later]'
            : '');
        resolve({ content: (out + status).trim() || '(no output)', isError: code !== 0 });
      };

      // `close` waits for everything that holds the output, a server started with & included. Once the shell itself
      // has exited and the output has gone quiet, the command is finished.
      let linger: NodeJS.Timeout | undefined;
      child.on('exit', (code) => {
        const since = Date.now();
        linger = setInterval(() => {
          const now = Date.now();
          if (now - Math.max(since, lastData) < QUIET_MS && now - since < LINGER_MS) return;
          leaveRunning(child);
          finish(code, { running: true });
        }, 50);
      });
      child.on('error', (err) => finish(null, { err }));
      child.on('close', (code) => finish(code));
    });
  },
});

/**
 * Patterns that are never run. `bypass: true` marks the ones bypass mode lets through: clearing out the working
 * folder (`rm -rf *`), which is how an agent cleans up after itself. Deleting the filesystem root or the home
 * folder is never cleanup and stays blocked in every mode.
 */
// The flags part, (?:-[\w-]+\s+)+, cannot backtrack badly: each flag ends at whitespace and the next starts with "-".
const HARD_DENY: [RegExp, string, { bypass?: boolean }?][] = [
  [/\brm\s+(?:-[\w-]+\s+)+(?:\/|~|\$HOME|\$\{HOME\})\/?(?:\s|$)/, 'recursive delete of root or home'],
  [/\brm\s+(?:-[\w-]+\s+)+\*(?:\s|$)/, 'recursive delete of everything here', { bypass: true }],
  [/:\(\)\s*\{\s*:\|:&\s*\};:/, 'fork bomb'],
  [/\bRemove-Item\b[^|;]*-Recurse[^|;]*\s+[a-zA-Z]:\\\s*$/i, 'recursive delete of a drive root'],
  [/\bdel\s+\/[fsq]+\s+[a-zA-Z]:\\/i, 'recursive delete of a drive root'],
];

/**
 * Commands that format, wipe or overwrite a whole disk or partition. Refused in every mode but bypass; there they
 * run only when the user asked for it or the task needs it (Agent checks, without asking the user).
 */
const DISK_FORMAT: [RegExp, string][] = [
  [/\bmkfs(\.\w+)?\b|\bmke2fs\b|\bmkswap\b|\bnewfs(_\w+)?\b/, 'filesystem formatting'],
  [/\bdd\b[^|;&]*\bof=\/dev\/(sd|nvme|hd|disk|mmcblk|vd|xvd)/, 'raw disk write'],
  [/>\s*\/dev\/(sd|nvme|hd|disk|mmcblk|vd|xvd)/, 'raw disk write'],
  [/\bformat(\.com)?\s+[a-zA-Z]:/i, 'drive formatting'],
  [/\b(wipefs|blkdiscard)\b|\bsgdisk\b[^|;&]*(-Z\b|--zap)|\bparted\b[^|;&]*\bmklabel\b/, 'wiping a disk'],
  [
    /\b(Format-Volume|Clear-Disk|Initialize-Disk)\b|\bdiskpart\b|\bdiskutil\s+(eraseDisk|eraseVolume|reformat|zeroDisk|randomDisk)\b/i,
    'drive formatting',
  ],
];

/** Patterns that always require a human, even in auto mode. */
const ESCALATE: [RegExp, string][] = [
  [/\bsudo\b|\bsu\s+-?\w*\b|\bdoas\b/, 'privilege escalation'],
  [
    /\b(curl|wget|iwr|Invoke-WebRequest)\b[^|;]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/i,
    'piping a download into a shell',
  ],
  [/\bgit\s+push\b/, 'pushing to a remote'],
  [/\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--\s|restore\s+\.)/, 'discarding local changes'],
  [
    /\b(npm|pnpm|yarn)\s+publish\b|\bcargo\s+publish\b|\btwine\s+upload\b|\bgh\s+release\b/,
    'publishing a package or release',
  ],
  [/\brm\s+-[a-zA-Z]*r/, 'recursive delete'],
  [/\bchmod\s+-R\b|\bchown\s+-R\b/, 'recursive permission change'],
  [/\b(shutdown|reboot|halt|poweroff)\b/, 'system power command'],
  [/\bdocker\s+(run|exec)\b[^|;]*--privileged/, 'privileged container'],
];

/**
 * Why a command is never run, if it is one of those. Disk formatting counts too, except in bypass mode, where
 * `diskFormatReason` decides instead.
 */
export function hardDenyReason(command: string, opts: { bypass?: boolean } = {}): string | undefined {
  const hit = HARD_DENY.find(([re, , o]) => re.test(command) && !(opts.bypass && o?.bypass));
  if (hit) return hit[1];
  return opts.bypass ? undefined : diskFormatReason(command);
}

/** Why a command formats, wipes or overwrites a disk, if it does. */
export function diskFormatReason(command: string): string | undefined {
  return DISK_FORMAT.find(([re]) => re.test(command))?.[1];
}

export function escalationReason(command: string): string | undefined {
  return ESCALATE.find(([re]) => re.test(command))?.[1];
}
