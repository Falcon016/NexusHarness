import { spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

/**
 * A browser of NexusHarness's own, for machines with none it can drive (WSL, servers, a fresh Linux install):
 * Playwright's Chrome Headless Shell, downloaded once (about 100 MB) into NexusHarness's data folder. It is
 * used when no Chrome, Edge or Chromium is found, always headless: enough to open pages, read them and take
 * screenshots to check work.
 */

/** Where the managed browser lives. */
export const managedBrowserDir = (dataDir: string) => join(dataDir, 'browsers');

const EXE = process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell';

/** The managed browser's executable, if it has been downloaded. */
export function findManagedBrowser(dir: string): string | undefined {
  if (!existsSync(dir)) return undefined;
  // chromium_headless_shell-<revision>/chrome-headless-shell-<platform>/chrome-headless-shell, newest first.
  const installs = readdirSync(dir)
    .filter(
      (d) => d.startsWith('chromium_headless_shell-') && existsSync(join(dir, d, 'INSTALLATION_COMPLETE')),
    )
    .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
  for (const d of installs)
    for (const sub of safeList(join(dir, d))) {
      const exe = join(dir, d, sub, EXE);
      if (existsSync(exe) && statSync(exe).isFile()) return exe;
    }
  return undefined;
}

function safeList(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** playwright-core's command line, run with the same Node as NexusHarness (it may not be on PATH). */
function playwrightCli(): string {
  const req = createRequire(import.meta.url);
  return join(dirname(req.resolve('playwright-core/package.json')), 'cli.js');
}

function run(
  args: string[],
  dir: string,
  onLine?: (line: string) => void,
  signal?: AbortSignal,
): Promise<{ code: number; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [playwrightCli(), ...args], {
      env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: dir },
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(signal ? { signal } : {}),
    });
    let out = '';
    const take = (b: Buffer) => {
      const s = b.toString();
      out += s;
      for (const line of stripVTControlCharacters(s).split(/\r?\n|\r/))
        if (line.trim()) onLine?.(line.trim());
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, out }));
  });
}

/**
 * Download the managed browser (once). Progress lines go to `onLine`. Throws with the reason when it fails,
 * for example when the machine is offline or a proxy blocks the download.
 */
export async function installManagedBrowser(
  dir: string,
  onLine?: (line: string) => void,
  signal?: AbortSignal,
): Promise<string> {
  const r = await run(['install', '--no-progress', 'chromium-headless-shell'], dir, onLine, signal).catch(
    (e: Error) => ({ code: 1, out: e.message }),
  );
  const exe = findManagedBrowser(dir);
  if (!exe) {
    const why =
      r.out.split('\n').find((l) => /error|failed/i.test(l)) ?? r.out.trim().split('\n').at(-1) ?? '';
    throw new Error(`Could not download a browser${why ? `: ${why.trim()}` : ''}`);
  }
  return exe;
}

/**
 * On Linux, the system libraries the managed browser needs and the machine lacks, as the command that installs
 * them (Playwright knows the packages for each distribution). Undefined when nothing is missing, or the list
 * cannot be worked out.
 */
export async function missingDeps(dir: string): Promise<{ packages: string[]; command: string } | undefined> {
  if (process.platform !== 'linux') return undefined;
  const r = await run(['install-deps', '--dry-run', 'chromium-headless-shell'], dir).catch(() => undefined);
  if (!r) return undefined;
  const lines = r.out.split('\n');
  const at = lines.findIndex((l) => /^Missing system dependencies/i.test(l.trim()));
  const packages =
    at < 0
      ? []
      : lines
          .slice(at + 1)
          .map((l) => l.trim())
          .filter((l) => /^[a-z0-9][a-z0-9.+-]*$/.test(l));
  const apt = lines.find((l) => /apt-get install/.test(l))?.trim();
  if (!packages.length && !apt) return undefined;
  return {
    packages,
    command: apt ? `sudo ${apt.replace(/^sudo\s+/, '')}` : `sudo apt-get install -y ${packages.join(' ')}`,
  };
}

/**
 * Start the browser once and close it: undefined when it works, otherwise the error. The dependency list
 * Playwright prints names optional libraries too (GL drivers the headless browser does without), so whether it
 * actually starts is the test.
 */
export async function tryManagedBrowser(exe: string): Promise<string | undefined> {
  try {
    const pw = await import('playwright-core');
    const b = await pw.chromium.launch({ executablePath: exe, headless: true, timeout: 30_000 });
    await b.close();
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
}

/** Whether a launch error means system libraries are missing (Linux: "error while loading shared libraries"). */
export const missingLibraries = (message: string) =>
  /error while loading shared libraries|cannot open shared object file|Host system is missing dependencies/i.test(
    message,
  );

/** Whether there is a screen to show a browser window on (on Linux, an X or Wayland display). */
export function hasDisplay(env: NodeJS.ProcessEnv = process.env, platform = process.platform): boolean {
  if (platform !== 'linux') return true;
  return !!(env.DISPLAY || env.WAYLAND_DISPLAY);
}
