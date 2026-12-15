/**
 * `nexus playtest [paths…]`: run the project's playtests (docs/game-testing.md) and exit 0 when all pass, 1 when
 * one fails, 2 when there are none. Made for /goal gates and CI: `/goal gate add nexus playtest`.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from '../config/load.js';
import { appPaths } from '../paths.js';
import { BIN } from '../version.js';
import { managedBrowserDir } from './install.js';
import { findPlaytests, formatPlaytests, PLAYTEST_SUFFIX, runPlaytests } from './playtest.js';
import { saveScreenshot } from './screenshots.js';
import { BrowserService } from './service.js';

export async function playtestCommand(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { frames: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
  });
  if (values.help) {
    console.log(
      `Usage: ${BIN} playtest [files or folders…] [--frames n]\n\n` +
        `Runs every *${PLAYTEST_SUFFIX} under the given folders (default: this one) in a headless browser.\n` +
        'Exit code 0: all passed; 1: one failed; 2: none found. See docs/game-testing.md.',
    );
    return 0;
  }
  const cwd = process.cwd();
  let files: string[];
  try {
    files = findPlaytests(cwd, positionals);
  } catch (e) {
    console.error((e as Error).message);
    return 2;
  }
  if (!files.length) {
    console.error(`No playtests found (files named *${PLAYTEST_SUFFIX}).`);
    return 2;
  }
  const { config } = loadConfig({ cwd });
  const profile = mkdtempSync(join(tmpdir(), 'nexus-playtest-base-'));
  const base = new BrowserService(config.browser, profile, undefined, managedBrowserDir(appPaths().data));
  // Only the project's own files are served to the pages.
  const check = (p: string) => {
    const abs = resolve(cwd, p);
    const rel = relative(cwd, abs);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`Outside the project folder: ${p}`);
    return abs;
  };
  try {
    const results = await runPlaytests(files, {
      cwd,
      browser: base,
      check,
      ...(values.frames ? { frames: Number(values.frames) || 9 } : {}),
      onResult: (r) =>
        console.log(`${r.ok ? '✓' : '✗'} ${r.file} › ${r.name} (${(r.ms / 1000).toFixed(1)}s)`),
    });
    console.log(`\n${formatPlaytests(results)}`);
    for (const r of results) if (r.sheet) console.log(`Frames from "${r.name}": ${saveScreenshot(r.sheet)}`);
    return results.every((r) => r.ok) ? 0 : 1;
  } catch (e) {
    console.error(`Playtests could not run: ${(e as Error).message.split('\n')[0]}`);
    return 1;
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}
