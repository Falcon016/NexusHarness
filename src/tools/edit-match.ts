/**
 * Exact-string edits, and what to say when one does not match.
 *
 * Matching stays strict: an edit is applied only when `old_string` is in the file, character for character (line
 * endings aside). What a local model needs is not a looser match but a useful refusal. "Not found" alone sends it
 * back to read the whole file, or round the same failed edit again; naming the cause (tabs for spaces, the line
 * numbers copied from `read`, a line that has changed) and showing the real text lets it fix the next call.
 */

/** Kept as the first line of every "not found" error: lessons recognise a failure by it (learn/lessons.ts). */
const NOT_FOUND = 'old_string was not found. It must match exactly, including whitespace and indentation.';

/** How secrets look in what the model is shown (util/redact.ts). */
export const REDACTED = /\[REDACTED(?::\w+)?\]/;

/** Every place `needle` occurs in `text`, not overlapping. */
function occurrences(text: string, needle: string): number[] {
  const out: number[] = [];
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) out.push(at);
  return out;
}

const lineAt = (text: string, index: number) => text.slice(0, index).split('\n').length;

function matches(text: string, oldStr: string, newStr: string, all: boolean): number[] {
  if (oldStr === newStr) throw new Error('old_string and new_string are identical.');
  const at = occurrences(text, oldStr);
  if (!at.length) throw new Error(notFound(text, oldStr, newStr));
  if (at.length > 1 && !all) {
    const lines = at.slice(0, 8).map((i) => lineAt(text, i));
    throw new Error(
      'old_string matches more than once. Add surrounding context to make it unique, or set replace_all.\n' +
        `It matches ${at.length} times, at lines ${lines.join(', ')}${at.length > 8 ? '…' : ''}.`,
    );
  }
  return at;
}

/** Replace in text whose line endings are plain "\n". */
export function applyEdit(text: string, oldStr: string, newStr: string, all: boolean): string {
  return splice(
    text,
    matches(text, oldStr, newStr, all).map((i) => [i, i + oldStr.length, newStr]),
  );
}

function splice(text: string, parts: [number, number, string][]): string {
  let out = '';
  let from = 0;
  for (const [start, end, put] of parts) {
    out += text.slice(from, start) + put;
    from = end;
  }
  return out + text.slice(from);
}

/**
 * Replace in a file as it is on disk. The model reads and writes "\n"; the file may use "\r\n", or a mix, and may
 * start with a byte-order mark. Only the replaced lines change: everything else keeps the bytes it had.
 */
export function editFile(raw: string, oldStr: string, newStr: string, all: boolean): string {
  const from = oldStr.replaceAll('\r\n', '\n');
  const to = newStr.replaceAll('\r\n', '\n');
  if (!raw.includes('\r\n')) return applyEdit(raw, from, to, all);
  const text = raw.replaceAll('\r\n', '\n');
  // Where each "\r\n" was: position i in `text` is i + (how many came before it) in `raw`.
  const breaks: number[] = [];
  for (let at = raw.indexOf('\r\n'), n = 0; at !== -1; at = raw.indexOf('\r\n', at + 2), n++)
    breaks.push(at - n);
  let k = 0;
  const toRaw = (i: number) => {
    while (k < breaks.length && breaks[k]! < i) k++;
    return i + k;
  };
  return splice(
    raw,
    matches(text, from, to, all).map((i): [number, number, string] => {
      const start = toRaw(i);
      const end = toRaw(i + from.length);
      // New lines take the ending of the lines they replace, or of the line they are on.
      const next = raw.indexOf('\n', start);
      const crlf = next === -1 ? raw.includes('\r\n') : raw[next - 1] === '\r';
      return [start, end, crlf ? to.replaceAll('\n', '\r\n') : to];
    }),
  );
}

// ---- why it did not match ------------------------------------------------------------------------------------

const squash = (l: string) => l.replace(/\s+/g, ' ').trim();
const clip = (l: string, n = 160) => (l.length > n ? `${l.slice(0, n)}…` : l);
const show = (l: string) => clip(l).replaceAll('\t', '→');

function numbered(lines: string[], from: number, count: number): string {
  const end = Math.min(lines.length, from + count);
  const width = String(end).length;
  return lines
    .slice(from, end)
    .map((l, i) => `${String(from + i + 1).padStart(width)}\t${clip(l, 400)}`)
    .join('\n');
}

/** The error for an old_string that is not in the file: the reason when it can be told, and the nearest text. */
export function notFound(text: string, oldStr: string, newStr: string): string {
  const say = (why: string) => `${NOT_FOUND}\n${why}`;

  if (REDACTED.test(oldStr) && !REDACTED.test(text))
    return say(
      'It holds [REDACTED]: the file has a secret there, which is hidden from you. Leave that part out of ' +
        'old_string and match only the text around it.',
    );

  // `read` numbers its lines; a copied block often brings the numbers along.
  const lines = oldStr.split('\n');
  const filled = lines.filter((l) => l.trim());
  if (filled.length && filled.every((l) => /^\s*\d+\t/.test(l))) {
    const bare = lines.map((l) => l.replace(/^\s*\d+\t/, '')).join('\n');
    if (text.includes(bare))
      return say(
        'It includes the line numbers that `read` puts before each line. Send the same text without them.',
      );
  }

  // Escapes written out: \n, \t or \" as two characters each.
  if (/\\[nt"']/.test(oldStr)) {
    const plain = oldStr.replace(/\\(n|t|"|')/g, (_, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : c));
    if (text.includes(plain))
      return say(
        'It has escape sequences written out (a backslash and a letter or quote) where the file has the real ' +
          'character. Send real line breaks, tabs and quotes.',
      );
  }

  if (newStr.trim().length >= 12 && text.includes(newStr))
    return say(
      `new_string is already in the file, at line ${lineAt(text, text.indexOf(newStr))}: this edit looks done. ` +
        'Read that part before changing it again.',
    );

  const have = text.split('\n');
  const want = lines.map(squash);
  while (want.length > 1 && !want[0]) want.shift();
  while (want.length > 1 && !want.at(-1)) want.pop();
  const haveSquashed = have.map(squash);

  // The same words, different whitespace.
  for (let i = 0; i + want.length <= haveSquashed.length; i++) {
    if (!want.every((w, k) => haveSquashed[i + k] === w)) continue;
    const real = have.slice(i, i + want.length).join('\n');
    const tabs = real.includes('\t') && !oldStr.includes('\t');
    const spaces = !real.includes('\t') && oldStr.includes('\t');
    return say(
      `Only the whitespace differs${tabs ? ': the file is indented with tabs, old_string with spaces' : spaces ? ': the file is indented with spaces, old_string with tabs' : ''}. ` +
        `The file has, at line ${i + 1}:\n${numbered(have, i, Math.min(want.length, 20))}\n` +
        'Copy it exactly (without the line numbers).',
    );
  }

  const near = nearest(haveSquashed, want);
  if (near === undefined)
    return say(
      'Nothing in the file looks like it. Check that this is the right file, and read the part you want to change.',
    );
  const span = Math.min(want.length, 20);
  const firstWant = lines.findIndex((l) => l.trim());
  const diff = want.findIndex((w, k) => haveSquashed[near + k] !== w);
  return say(
    `The closest text in the file is at line ${near + 1}:\n${numbered(have, near, span)}\n` +
      (diff >= 0 && want.length > 1
        ? `First difference, at line ${near + diff + 1}: old_string has \`${show(lines[firstWant + diff] ?? '')}\`.\n`
        : '') +
      'If that is what you meant, copy it exactly (without the line numbers); the file may have changed since you read it.',
  );
}

/** Pairs of letters in common, 0 to 1: close enough to spot the same line with a word or two changed. */
function similar(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 3 || b.length < 3 || a.length > b.length * 3 || b.length > a.length * 3) return 0;
  const pairs = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const p = a.slice(i, i + 2);
    pairs.set(p, (pairs.get(p) ?? 0) + 1);
  }
  let common = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const p = b.slice(i, i + 2);
    const n = pairs.get(p) ?? 0;
    if (n) {
      common++;
      pairs.set(p, n - 1);
    }
  }
  return (2 * common) / (a.length + b.length - 2);
}

/** Where in the file the wanted lines most likely are, or undefined when nothing comes close. */
function nearest(have: string[], want: string[]): number | undefined {
  // Line up the most telling wanted lines (the longest few) with the file, then judge whole blocks only there.
  const anchors = want
    .map((w, k) => ({ w: w.slice(0, 300), k }))
    .filter((x) => x.w.length >= 4)
    .sort((a, b) => b.w.length - a.w.length)
    .slice(0, 3);
  const starts = new Map<number, number>();
  for (const { w, k } of anchors) {
    have.slice(0, 50_000).forEach((h, i) => {
      const s = similar(w, h.slice(0, 300));
      if (s >= 0.6 && i - k >= 0) starts.set(i - k, Math.max(starts.get(i - k) ?? 0, s));
    });
  }
  let best: { at: number; score: number } | undefined;
  for (const [at] of [...starts].sort((a, b) => b[1] - a[1]).slice(0, 20)) {
    const n = Math.min(want.length, 60);
    let score = 0;
    let weight = 0;
    for (let k = 0; k < n; k++) {
      const len = Math.max(1, want[k]!.length);
      weight += len;
      score += len * similar(want[k]!.slice(0, 300), (have[at + k] ?? '').slice(0, 300));
    }
    score /= weight;
    if (!best || score > best.score) best = { at, score };
  }
  return best && best.score >= 0.5 ? best.at : undefined;
}
