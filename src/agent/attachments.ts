/**
 * Images the user points to in a message: `@shot.png`, a quoted path, or a path dragged into the terminal
 * ("C:\Users\me\Pictures\Screenshot 2026-12-15 193301.png"). Each one is attached to the message, so the model
 * sees exactly the picture the user means, not just a file name. Paths are read through the sandbox like any
 * other read; one that is missing, denied, too large or not an image is left in the text as it was.
 */
import { readFileSync, statSync } from 'node:fs';
import { extname, isAbsolute, resolve } from 'node:path';
import type { ContentBlock } from '../llm/types.js';
import { ATTACHED_NOTE } from './notes.js';

export const ATTACH_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};
const EXT = '(?:png|jpe?g|webp|gif)';
const MAX_BYTES = 15 * 1024 * 1024;
const MAX_IMAGES = 4;

/** Candidate paths in a message, in order: quoted ones, @-mentions, drive paths (spaces allowed), bare ones. */
export function imagePaths(text: string): string[] {
  const found: { at: number; end: number; path: string }[] = [];
  const take = (re: RegExp) => {
    for (const m of text.matchAll(re)) {
      const at = m.index + m[0].indexOf(m[1]!);
      found.push({ at, end: at + m[1]!.length, path: m[1]!.trim() });
    }
  };
  take(new RegExp(`["'\`]([^"'\`\\n]+?\\.${EXT})["'\`]`, 'gi'));
  take(new RegExp(`(?:^|\\s)@(\\S+?\\.${EXT})(?=$|[\\s,;:!?)\\]])`, 'gi'));
  // A Windows path pasted bare may have spaces ("Screenshot 2026-12-15 193301.png"): from the drive letter to the
  // first image extension.
  take(new RegExp(`(?:^|[\\s(])([A-Za-z]:[\\\\/][^"'\`\\n]*?\\.${EXT})(?=$|[\\s,;:!?)\\]])`, 'gi'));
  take(
    new RegExp(`(?:^|\\s)((?:\\.{0,2}[\\\\/]|~[\\\\/])?[\\w.\\-\\\\/]+\\.${EXT})(?=$|[\\s,;:!?)\\]])`, 'gi'),
  );
  const seen = new Set<string>();
  // A match inside a longer one ("193301.png" in "C:\…\Screenshot 2026-12-15 193301.png") is part of it.
  const inside = (f: { at: number; end: number }) =>
    found.some((g) => g !== f && g.at <= f.at && g.end >= f.end && g.end - g.at > f.end - f.at);
  return found
    .filter((f) => !inside(f))
    .sort((a, b) => a.at - b.at)
    .map((f) => f.path)
    .filter((p) => !/^https?:/i.test(p) && !seen.has(p) && (seen.add(p), true));
}

/**
 * The message as content blocks: the text, then each image it points to, with a line saying which file it is.
 * `check` is the sandbox's read check; `home` expands a leading ~.
 */
export function withAttachedImages(
  text: string,
  o: { cwd: string; check: (path: string) => string; home?: string },
): { blocks: ContentBlock[]; attached: string[] } {
  const blocks: ContentBlock[] = [{ type: 'text', text }];
  const attached: string[] = [];
  for (const p of imagePaths(text)) {
    if (attached.length >= MAX_IMAGES) break;
    const mediaType = ATTACH_TYPES[extname(p).toLowerCase()];
    if (!mediaType) continue;
    const expanded = o.home && /^~[\\/]/.test(p) ? resolve(o.home, p.slice(2)) : p;
    const abs = isAbsolute(expanded) ? expanded : resolve(o.cwd, expanded);
    try {
      const allowed = o.check(abs);
      const st = statSync(allowed);
      if (!st.isFile() || st.size > MAX_BYTES || st.size === 0) continue;
      const data = readFileSync(allowed).toString('base64');
      blocks.push({ type: 'text', text: `${ATTACHED_NOTE}${p}:]` }, { type: 'image', mediaType, data });
      attached.push(p);
    } catch {
      /* missing, denied or unreadable: the path stays in the text, and the model can still ask to read it */
    }
  }
  return { blocks, attached };
}
