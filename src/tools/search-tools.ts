import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { z } from 'zod';
import { globMatch } from '../util/glob.js';
import { defineTool, type ToolContext, type ToolResult } from './types.js';

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  '.cache',
  'coverage',
]);

interface WalkOptions {
  root: string;
  signal: AbortSignal;
  includeSkipped?: boolean;
  /** Walk into hidden folders (.config, .cache, .mozilla …) too. */
  hidden?: boolean;
  limit?: number;
  check: (path: string) => boolean;
}

/**
 * Depth-first file walk with a hard cap, skipping dependency/build directories and, unless asked, hidden ones:
 * run from a home folder, a search would otherwise spend its time in browser profiles, caches and app data.
 */
async function* walk({
  root,
  signal,
  includeSkipped,
  hidden,
  limit = 50_000,
  check,
}: WalkOptions): AsyncGenerator<string> {
  let seen = 0;
  const stack = [root];
  while (stack.length) {
    if (signal.aborted) return;
    const dir = stack.pop()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => b.name.localeCompare(a.name));
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (!includeSkipped && SKIP_DIRS.has(e.name)) continue;
        if (!hidden && e.name.startsWith('.')) continue;
        stack.push(full);
      } else if (e.isFile() && check(full)) {
        if (++seen > limit) return;
        yield full;
      }
    }
  }
}

const toRel = (root: string, p: string) => relative(root, p).replaceAll('\\', '/');

/**
 * The answer for a path that is not there: the error, and the files it may have meant. A wrong folder or ending is
 * then put right in the next call, not after a round of ls and glob.
 */
export async function missingPath(
  tool: string,
  path: string,
  error: NodeJS.ErrnoException | string,
  ctx: ToolContext,
): Promise<ToolResult> {
  const message = `${tool} failed: ${typeof error === 'string' ? error : error.message}`;
  if (typeof error !== 'string' && error.code !== 'ENOENT') return { content: message, isError: true };
  const near = await similarPaths(path, ctx).catch(() => []);
  return {
    content: near.length ? `${message}\nFiles with a similar name: ${near.join(', ')}` : message,
    isError: true,
  };
}

async function similarPaths(path: string, ctx: ToolContext): Promise<string[]> {
  const name = basename(path.replaceAll('\\', '/')).toLowerCase();
  const stem = name.replace(/\.[^.]*$/, '');
  if (!stem) return [];
  const same: string[] = [];
  const close: string[] = [];
  const root = ctx.sandbox.checkPath('.', 'read');
  for await (const f of walk({ root, signal: ctx.signal, limit: 10_000, check: () => true })) {
    const base = basename(f).toLowerCase();
    if (base === name) same.push(toRel(root, f));
    else if (stem.length >= 3 && base.replace(/\.[^.]*$/, '') === stem) close.push(toRel(root, f));
    if (same.length >= 5) break;
  }
  if (same.length || close.length) return [...same, ...close].slice(0, 5);
  // Nothing by that name: what the folder it named does hold, when it is a small one.
  const dir = ctx.sandbox.checkPath(dirname(path), 'read');
  const there = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name);
  const part = there.filter((n) => stem.length >= 3 && n.toLowerCase().includes(stem));
  return part.slice(0, 5).map((n) => toRel(root, join(dir, n)));
}

/** A pattern that names a hidden folder itself (".github/**", "**\/.config/*") is searched there. */
const namesHidden = (pattern: string | undefined) => !!pattern && /(^|[\\/])\.[^./\\]/.test(pattern);

const HIDDEN_ARG = z
  .boolean()
  .optional()
  .describe('Also search hidden folders (names starting with "."), which are skipped by default');

export const globTool = defineTool({
  name: 'glob',
  description:
    'Find files by glob pattern (e.g. "src/**/*.ts"). Returns paths sorted by most recently modified. ' +
    'Hidden folders are skipped unless the pattern names one or include_hidden is set.',
  risk: 'read',
  parallel: true,
  schema: z.object({
    pattern: z.string().describe('Glob pattern relative to `path`'),
    path: z.string().optional().describe('Directory to search; defaults to the working directory'),
    include_hidden: HIDDEN_ARG,
  }),
  primaryArg: (i) => i.path ?? '.',
  describe: (i) => i.pattern,
  async execute(input, ctx) {
    const root = ctx.sandbox.checkPath(input.path ?? '.', 'read');
    const hits: { rel: string; mtime: number }[] = [];
    const hidden = input.include_hidden ?? namesHidden(input.pattern);
    for await (const f of walk({ root, signal: ctx.signal, hidden, check: () => true })) {
      const rel = toRel(root, f);
      if (
        globMatch(input.pattern, rel) ||
        (!input.pattern.includes('/') && globMatch(input.pattern, rel.split('/').at(-1)!))
      ) {
        const st = await stat(f).catch(() => undefined);
        hits.push({ rel, mtime: st?.mtimeMs ?? 0 });
        if (hits.length >= 2000) break;
      }
    }
    hits.sort((a, b) => b.mtime - a.mtime);
    if (!hits.length) return { content: 'No files matched.' };
    const shown = hits.slice(0, 200).map((h) => h.rel);
    return { content: shown.join('\n') + (hits.length > 200 ? `\n… and ${hits.length - 200} more` : '') };
  },
});

/** Files larger than this are left out of a search through a folder, and named; one given by its path is searched. */
const MAX_GREP_BYTES = 2 * 1024 * 1024;
const MAX_GREP_FILE_BYTES = 100 * 1024 * 1024;

/**
 * The pattern as a RegExp. Two habits from other tools are understood: a leading `(?i)`, and text with an unpaired
 * bracket, which is no regular expression at all and can only have been meant as it stands.
 */
function searchPattern(pattern: string, ignoreCase: boolean): { re: RegExp; note: string } {
  const inline = /^\(\?i\)/.test(pattern);
  const source = inline ? pattern.slice(4) : pattern;
  const flags = ignoreCase || inline ? 'i' : '';
  try {
    return { re: new RegExp(source, flags), note: '' };
  } catch (e) {
    const literal = new RegExp(source.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'), flags);
    return {
      re: literal,
      note: `(Not a valid regular expression: ${(e as Error).message.replace(/^Invalid regular expression: /, '')}. Searched for it as plain text.)\n`,
    };
  }
}

export const grepTool = defineTool({
  name: 'grep',
  description:
    'Search file contents with a regular expression. Returns matching lines as path:line:text. Skips ' +
    'node_modules, build output and hidden folders (unless the glob names one or include_hidden is set).',
  risk: 'read',
  parallel: true,
  schema: z.object({
    pattern: z.string().describe('JavaScript regular expression'),
    path: z.string().optional().describe('File or directory to search; defaults to the working directory'),
    glob: z.string().optional().describe('Only search files whose path matches this glob'),
    ignore_case: z.boolean().optional(),
    max_results: z.number().int().min(1).max(500).optional(),
    context: z.number().int().min(0).max(5).optional().describe('Lines of context around each match'),
    include_hidden: HIDDEN_ARG,
  }),
  primaryArg: (i) => i.path ?? '.',
  describe: (i) => i.pattern,
  async execute(input, ctx) {
    const { re, note } = searchPattern(input.pattern, input.ignore_case ?? false);
    const anyCase = re.flags.includes('i') ? undefined : new RegExp(re.source, 'i');
    const target = ctx.sandbox.checkPath(input.path ?? '.', 'read');
    const st = await stat(target).catch((e: NodeJS.ErrnoException) => e);
    if (st instanceof Error) return missingPath('grep', input.path ?? '.', st, ctx);
    const folder = st.isDirectory();
    const root = folder ? target : join(target, '..');
    const files = folder
      ? walk({
          root,
          signal: ctx.signal,
          hidden: input.include_hidden ?? namesHidden(input.glob),
          check: (p) =>
            !input.glob ||
            globMatch(input.glob, toRel(root, p)) ||
            globMatch(input.glob, p.split(/[\\/]/).at(-1)!),
        })
      : (async function* () {
          yield target;
        })();
    const max = input.max_results ?? 100;
    const ctxLines = input.context ?? 0;
    // Stop at what the model will get to see: past it, the middle would be cut out of the list.
    const room = Math.max(1000, (ctx.outputLimit ?? 60_000) - 400);
    const out: string[] = [];
    const large: string[] = [];
    let size = 0;
    let matches = 0;
    let searched = 0;
    let otherCase = 0;
    let stopped = '';
    search: for await (const f of files) {
      let text: string;
      try {
        const s = await stat(f);
        if (s.size > (folder ? MAX_GREP_BYTES : MAX_GREP_FILE_BYTES)) {
          large.push(toRel(root, f));
          continue;
        }
        const buf = await readFile(f);
        if (buf.subarray(0, 4000).includes(0)) continue;
        text = buf.toString('utf8');
      } catch {
        continue;
      }
      searched++;
      const lines = text.split(/\r?\n/);
      const rel = toRel(root, f) || f;
      let shown = -1; // the last line of this file already listed: neighbouring matches share their context
      for (let i = 0; i < lines.length; i++) {
        if (!re.test(lines[i]!)) {
          if (!matches && anyCase?.test(lines[i]!)) otherCase++;
          continue;
        }
        if (matches >= max) {
          stopped = `… stopped at ${max} matches; there are more`;
          break search;
        }
        const from = Math.max(shown + 1, i - ctxLines);
        const block: string[] = [];
        if (ctxLines && out.length && (shown < 0 || from > shown + 1)) block.push('--');
        for (let k = from; k <= Math.min(lines.length - 1, i + ctxLines); k++) {
          const l = lines[k]!;
          const mark = k === i || re.test(l) ? ':' : '-';
          block.push(`${rel}${mark}${k + 1}${mark}${l.length > 400 ? l.slice(0, 400) + '…' : l}`);
        }
        const cost = block.reduce((n, l) => n + l.length + 1, 0);
        if (out.length && size + cost > room) {
          stopped = `… stopped after ${matches} matches, as many as fit in one result; narrow it with path, glob or a more exact pattern`;
          break search;
        }
        matches++;
        size += cost;
        out.push(...block);
        shown = Math.max(shown, i + ctxLines);
      }
    }
    if (large.length)
      stopped +=
        `${stopped ? '\n' : ''}(Not searched, over ${folder ? '2' : '100'} MB: ${large.slice(0, 5).join(', ')}${large.length > 5 ? ` and ${large.length - 5} more` : ''}` +
        `${folder ? '. Give one as `path` to search it' : ''}.)`;
    if (matches) return { content: note + out.join('\n') + (stopped ? `\n${stopped}` : '') };
    const none = !searched
      ? input.glob && !large.length
        ? `No matches: no file here matches the glob ${input.glob}.`
        : 'No matches: there was no text file to search.'
      : `No matches in ${searched} file${searched === 1 ? '' : 's'}.` +
        (otherCase ? ` ${otherCase} line${otherCase === 1 ? ' matches' : 's match'} with ignore_case.` : '');
    return { content: note + none + (stopped ? `\n${stopped}` : '') };
  },
});

export const lsTool = defineTool({
  name: 'ls',
  description: 'List the entries of a directory (directories first, marked with a trailing slash).',
  risk: 'read',
  parallel: true,
  schema: z.object({ path: z.string().optional().describe('Directory; defaults to the working directory') }),
  primaryArg: (i) => i.path ?? '.',
  describe: (i) => i.path ?? '.',
  async execute(input, ctx) {
    const dir = ctx.sandbox.checkPath(input.path ?? '.', 'read');
    const entries = await readdir(dir, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => e);
    if (entries instanceof Error) return missingPath('ls', input.path ?? '.', entries, ctx);
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    if (!entries.length) return { content: '(empty directory)' };
    const shown = entries.slice(0, 500).map((e) => (e.isDirectory() ? e.name + '/' : e.name));
    return {
      content: shown.join('\n') + (entries.length > 500 ? `\n… and ${entries.length - 500} more` : ''),
    };
  },
});
