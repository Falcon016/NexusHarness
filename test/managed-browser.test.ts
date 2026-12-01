import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findManagedBrowser, hasDisplay, missingLibraries } from '../src/browser/install.js';
import { BrowserService } from '../src/browser/service.js';
import { tmpWorkspace } from './helpers.js';

let ws: ReturnType<typeof tmpWorkspace>;
beforeEach(() => (ws = tmpWorkspace()));
afterEach(() => ws.cleanup());

const exeName = process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell';
const fakeInstall = (dir: string, rev: number, complete = true) => {
  const sub = join(dir, `chromium_headless_shell-${rev}`, 'chrome-headless-shell-linux64');
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, exeName), '');
  if (complete) writeFileSync(join(dir, `chromium_headless_shell-${rev}`, 'INSTALLATION_COMPLETE'), '');
  return join(sub, exeName);
};

describe("NexusHarness's own headless browser", () => {
  it('finds the newest complete download, and ignores one that never finished', () => {
    const dir = join(ws.dir, 'browsers');
    expect(findManagedBrowser(dir)).toBeUndefined();
    const older = fakeInstall(dir, 1243);
    fakeInstall(dir, 1250, false);
    expect(findManagedBrowser(dir)).toBe(older);
    const newer = fakeInstall(dir, 1248);
    expect(findManagedBrowser(dir)).toBe(newer);
  });

  it('knows when there is no screen, and when libraries are missing', () => {
    expect(hasDisplay({}, 'linux')).toBe(false);
    expect(hasDisplay({ DISPLAY: ':0' }, 'linux')).toBe(true);
    expect(hasDisplay({ WAYLAND_DISPLAY: 'wayland-0' }, 'linux')).toBe(true);
    expect(hasDisplay({}, 'darwin')).toBe(true);
    expect(
      missingLibraries('error while loading shared libraries: libnss3.so: cannot open shared object file'),
    ).toBe(true);
    expect(missingLibraries('Timeout 30000ms exceeded')).toBe(false);
  });

  it('is used, headless and laptop-sized, when no other browser is installed', async () => {
    const dir = join(ws.dir, 'browsers');
    const exe = fakeInstall(dir, 1248);
    const launched: Record<string, unknown>[] = [];
    const pw = {
      chromium: {
        launchPersistentContext: (_p: string, o: Record<string, unknown>) => {
          launched.push(o);
          if (o.executablePath !== exe)
            return Promise.reject(
              new Error(`Chromium distribution '${String(o.channel)}' is not found at /x`),
            );
          return Promise.reject(new Error('stop here'));
        },
      },
    };
    const svc = new BrowserService(
      { enabled: true, channel: 'chrome', headless: false, allowedHosts: [], blockedHosts: [] },
      join(ws.dir, 'profile'),
      async () => pw as never,
      dir,
    );
    await expect(svc.navigate('https://example.com')).rejects.toThrow(
      /headless browser did not start: stop here/,
    );
    const mine = launched.find((o) => o.executablePath === exe)!;
    expect(mine.headless).toBe(true);
    expect(mine.args).toContain('--window-size=1280,800');
    // Chrome, Edge and Playwright's Chromium were tried first.
    expect(launched.length).toBeGreaterThanOrEqual(4);
  });

  it('is not downloaded when that is switched off, and says how to get a browser', async () => {
    const pw = {
      chromium: {
        launchPersistentContext: (_p: string, o: Record<string, unknown>) =>
          Promise.reject(new Error(`Chromium distribution '${String(o.channel)}' is not found at /x`)),
      },
    };
    const svc = new BrowserService(
      {
        enabled: true,
        channel: 'chrome',
        headless: false,
        autoInstall: false,
        allowedHosts: [],
        blockedHosts: [],
      },
      join(ws.dir, 'profile'),
      async () => pw as never,
      join(ws.dir, 'browsers'),
    );
    await expect(svc.navigate('https://example.com')).rejects.toThrow(/nexus browser install/);
  });
});
