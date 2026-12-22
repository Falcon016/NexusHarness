import { createReadStream } from 'node:fs';
import { chmod, mkdir, open, readFile, rename, stat, writeFile, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { z } from 'zod';
import { unifiedDiff } from '../util/diff.js';
import { fileLocks } from '../util/mutex.js';
import { newId } from '../util/id.js';
import { redact } from '../util/redact.js';
import { editFile, REDACTED } from './edit-match.js';
import { missingPath } from './search-tools.js';
import { syntaxNote } from './syntax.js';
import { defineTool, type ToolContext, type ToolResult } from './types.js';

const MAX_READ_CHARS = 256 * 1024;
/** Files up to this size are read whole; from a larger one, only the lines asked for. */
const WHOLE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LINES = 2000;
const MAX_LINE_CHARS = 2000;
const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

function isBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/** Atomic write: temp file in the same directory, then rename. An existing file keeps its permissions. */
async function atomicWrite(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${newId()}.tmp`);
  const mode = await stat(path).then(
    (st) => st.mode & 0o777,
    () => undefined,
  );
  try {
    await writeFile(tmp, content, 'utf8');
    // A script stays executable. Not every filesystem has permissions to set.
    if (mode !== undefined) await chmod(tmp, mode).catch(() => undefined);
    await rename(tmp, path);
  } catch (e) {
    await unlink(tmp).catch(() => undefined);
    throw e;
  }
}

async function mtimeOf(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return undefined;
  }
}

/** Refuse edits to files this agent has not read, or that changed on disk since it did. */
function assertFresh(path: string, current: number, ctx: ToolContext): void {
  const seen = ctx.readState.get(path);
  if (seen === undefined) throw new Error(`You must read ${path} before modifying it.`);
  if (Math.abs(seen - current) > 1) {
    throw new Error(
      `${path} changed on disk since you last read it (another agent or process?). Read it again first.`,
    );
  }
}

export const readTool = defineTool({
  name: 'read',
  description:
    'Read a file from the workspace. Returns numbered lines. Use offset/limit for large files. Can also read PNG/JPEG/GIF/WebP images.',
  risk: 'read',
  parallel: true,
  schema: z.object({
    path: z.string().describe('File path, absolute or relative to the working directory'),
    offset: z.number().int().min(1).optional().describe('1-based line to start from'),
    limit: z.number().int().min(1).max(MAX_LINES).optional().describe('Max lines to return'),
  }),
  primaryArg: (i) => i.path,
  describe: (i) => i.path,
  async execute(input, ctx) {
    const path = ctx.sandbox.checkPath(input.path, 'read');
    const st = await stat(path).catch((e: NodeJS.ErrnoException) => e);
    if (st instanceof Error) return missingPath('read', input.path, st, ctx);
    if (st.isDirectory()) return { content: `${input.path} is a directory; use the ls tool.`, isError: true };
    const type = IMAGE_TYPES[extname(path).toLowerCase()];
    if (type) {
      if (st.size > 5 * 1024 * 1024) return { content: 'Image is larger than 5MB.', isError: true };
      const data = (await readFile(path)).toString('base64');
      ctx.readState.set(path, st.mtimeMs);
      return { content: `Image ${input.path} (${st.size} bytes)`, images: [{ mediaType: type, data }] };
    }
    const start = (input.offset ?? 1) - 1;
    const limit = input.limit ?? MAX_LINES;
    const big = st.size > WHOLE_FILE_BYTES;
    if (await startsBinary(path))
      return { content: `${input.path} looks like a binary file (${st.size} bytes).`, isError: true };
    // From a large file, one line more than asked for, to know whether there are more.
    const { lines, first } = big
      ? { lines: await linesFrom(path, start, limit + 1, ctx.signal), first: start }
      : { lines: (await readFile(path, 'utf8')).replace(/^\uFEFF/, '').split(/\r?\n/), first: 0 };
    ctx.readState.set(path, st.mtimeMs);
    return { content: page(lines, first, start, limit, big, ctx.outputLimit) };
  },
});

/** The numbered lines that fit, and exactly which they are when that is not the whole file. */
function page(
  lines: string[],
  first: number,
  start: number,
  limit: number,
  big: boolean,
  outputLimit?: number,
): string {
  const have = lines.slice(start - first, start - first + limit);
  // The empty string after the last line break is not a line of its own.
  const count = first + lines.length - (lines.at(-1) === '' ? 1 : 0);
  if (!big && count === 0) return '(empty file)';
  if (start >= count && start > 0)
    return big
      ? `The file has no line ${start + 1}: it ends before that.`
      : `The file has only ${count} line${count === 1 ? '' : 's'}: offset ${start + 1} is past the end.`;
  // Room for the note below the lines, and for what redaction adds.
  const room = Math.min(MAX_READ_CHARS, Math.max(1000, (outputLimit ?? MAX_READ_CHARS) - 300));
  const width = String(start + have.length).length;
  const out: string[] = [];
  let size = 0;
  for (const [i, l] of have.entries()) {
    const line = `${String(start + i + 1).padStart(width)}\t${l.length > MAX_LINE_CHARS ? l.slice(0, MAX_LINE_CHARS) + '…' : l}`;
    if (out.length && size + line.length + 1 > room) break;
    out.push(line);
    size += line.length + 1;
  }
  const end = start + out.length;
  if (end >= count) return out.join('\n');
  const full = out.length < have.length; // it was the size that ended it, not the limit asked for
  return (
    `${out.join('\n')}\n… [lines ${start + 1}-${end}${big ? '' : ` of ${count}`}` +
    `${full ? ', as many as fit in one result' : ''}; use offset=${end + 1} for more` +
    `${full ? ', or grep to find the part you need' : ''}]`
  );
}

async function startsBinary(path: string): Promise<boolean> {
  const f = await open(path, 'r');
  try {
    const buf = Buffer.alloc(8000);
    const { bytesRead } = await f.read(buf, 0, buf.length, 0);
    return isBinary(buf.subarray(0, bytesRead));
  } finally {
    await f.close();
  }
}

/** `count` lines of a file from line `start` (0-based), without loading the file. Long lines come shortened. */
async function linesFrom(path: string, start: number, count: number, signal: AbortSignal): Promise<string[]> {
  const out: string[] = [];
  let line = 0;
  let current = '';
  const add = (s: string) => {
    if (line >= start && current.length <= MAX_LINE_CHARS) current += s;
  };
  for await (const chunk of createReadStream(path, { encoding: 'utf8', signal }) as AsyncIterable<string>) {
    let from = 0;
    for (let nl = chunk.indexOf('\n'); nl !== -1; nl = chunk.indexOf('\n', from)) {
      add(chunk.slice(from, nl));
      if (line >= start) out.push(current.replace(/\r$/, ''));
      if (out.length >= count) return out;
      current = '';
      line++;
      from = nl + 1;
    }
    add(chunk.slice(from));
  }
  if (line >= start) out.push(current);
  return out;
}

export const writeTool = defineTool({
  name: 'write',
  description:
    'Create a new file or completely overwrite an existing one. For existing files you must read them first. Prefer `edit` for targeted changes.',
  risk: 'edit',
  schema: z.object({
    path: z.string().describe('File path, absolute or relative to the working directory'),
    content: z.string().describe('Full file contents'),
  }),
  primaryArg: (i) => i.path,
  describe: (i) => `${i.path} (${i.content.split('\n').length} lines)`,
  async preview(input, ctx) {
    const path = ctx.sandbox.checkPath(input.path, 'write');
    const old = await readFile(path, 'utf8').catch(() => undefined);
    return unifiedDiff(
      lf(old ?? ''),
      lf(input.content),
      3,
      old === undefined ? `new file ${input.path}` : `--- ${input.path}`,
    ).text;
  },
  async execute(input, ctx) {
    const path = ctx.sandbox.checkPath(input.path, 'write');
    return fileLocks.run(path, async () => {
      const current = await mtimeOf(path);
      const old = current === undefined ? undefined : await readFile(path, 'utf8');
      if (current !== undefined) assertFresh(path, current, ctx);
      const next = old === undefined ? input.content : likeBefore(old, input.content);
      if (old !== undefined) assertKeepsSecrets(old, next);
      await atomicWrite(path, next);
      ctx.readState.set(path, (await mtimeOf(path)) ?? Date.now());
      const d = unifiedDiff(
        lf(old ?? ''),
        lf(next),
        3,
        `${old === undefined ? 'Created' : 'Updated'} ${input.path}`,
      );
      return {
        content:
          `${old === undefined ? 'Created' : 'Overwrote'} ${input.path} (+${d.added} -${d.removed})` +
          rewriteNote(old, input.content, d.added) +
          (await syntaxNote(path, next, old)),
        display: d.text,
      };
    });
  },
});

const lf = (s: string) => s.replaceAll('\r\n', '\n');

/** New contents for a file, with the line endings and byte-order mark it had: the model is shown neither. */
function likeBefore(old: string, next: string): string {
  let out = next;
  const crlf = old.split('\r\n').length - 1;
  if (crlf && crlf > (old.split('\n').length - 1) / 2) out = lf(out).replaceAll('\n', '\r\n');
  return old.startsWith('\uFEFF') && !out.startsWith('\uFEFF') ? `\uFEFF${out}` : out;
}

/**
 * Secrets reach the model as [REDACTED], so a file it writes back can hold that marker where the key was. Refuse,
 * rather than lose the key.
 */
function assertKeepsSecrets(old: string, next: string): void {
  const count = (s: string) => s.split(REDACTED).length - 1;
  const had = count(old);
  if (count(next) <= had || count(redact(old)) <= had) return;
  throw new Error(
    'This would overwrite a secret in the file with the text [REDACTED]. The real value is hidden from you: ' +
      'leave that line as it is, and change only the lines around it with edit.',
  );
}

/**
 * A whole file rewritten to change a small part of it: say so. Generating the file again takes as long as writing
 * it the first time (minutes, for a large file on a local model), where an edit generates only the change.
 */
export function rewriteNote(old: string | undefined, now: string, added: number): string {
  if (old === undefined) return '';
  const lines = now.split('\n').length;
  if (lines < 60 || added > lines * 0.3) return '';
  return (
    ` Note: ${lines - added} of these ${lines} lines were already there. Rewriting the whole file to change ` +
    `${added} line${added === 1 ? '' : 's'} costs as long as writing it from scratch; for a change like this, use ` +
    'edit (several edits if needed), which only generates the lines that change.'
  );
}

export const editTool = defineTool({
  name: 'edit',
  description:
    'Replace an exact string in a file. `old_string` must match exactly once (include enough surrounding context to be unique) unless replace_all is true. Read the file first.',
  risk: 'edit',
  schema: z.object({
    path: z.string(),
    old_string: z.string().min(1).describe('Exact text to replace, including whitespace'),
    new_string: z.string().describe('Replacement text'),
    replace_all: z.boolean().optional().describe('Replace every occurrence'),
  }),
  primaryArg: (i) => i.path,
  describe: (i) => i.path,
  async preview(input, ctx) {
    const path = ctx.sandbox.checkPath(input.path, 'write');
    const old = await readFile(path, 'utf8');
    const next = editFile(old, input.old_string, input.new_string, input.replace_all ?? false);
    return unifiedDiff(lf(old), lf(next), 3, `--- ${input.path}`).text;
  },
  async execute(input, ctx) {
    const path = ctx.sandbox.checkPath(input.path, 'write');
    return fileLocks.run(path, async (): Promise<ToolResult> => {
      const current = await mtimeOf(path);
      if (current === undefined)
        return missingPath('edit', input.path, `${input.path} does not exist. Use write to create it.`, ctx);
      assertFresh(path, current, ctx);
      const raw = await readFile(path, 'utf8');
      const next = editFile(raw, input.old_string, input.new_string, input.replace_all ?? false);
      assertKeepsSecrets(raw, next);
      await atomicWrite(path, next);
      ctx.readState.set(path, (await mtimeOf(path)) ?? Date.now());
      const d = unifiedDiff(lf(raw), lf(next), 3, `Edited ${input.path}`);
      return {
        content: `Edited ${input.path} (+${d.added} -${d.removed})${await syntaxNote(path, next, raw)}`,
        display: d.text,
      };
    });
  },
});
