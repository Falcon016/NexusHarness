/**
 * What a compaction carries over word for word, next to the summary: the user's own messages and the files the
 * model wrote. A summary written by a small model loses exactly these ("make the ball red" becomes "adjusted the
 * colours"; a path is misspelled), and each compaction summarises the summary before it. These are read from the
 * session file, where nothing is ever deleted, so they do not wear away.
 */
import type { Message } from '../llm/types.js';
import { truncateMiddle } from '../util/text.js';
import { kickoffText } from './goal.js';
import { isHarnessNote, SUMMARY_NOTE } from './notes.js';

/** Generated goal messages after kickoff are not fresh user instructions. */
const isGoalReminder = (text: string): boolean =>
  text.startsWith('[Goal] Not met yet') ||
  text.startsWith('[Goal] Resumed by the user.') ||
  text.startsWith('[Goal] You are picking up a task that an earlier session started.');

/** The user's words in a message; '' for tool results and the harness's own notes. */
function userWords(m: Message): string {
  if (m.role !== 'user') return '';
  return m.content
    .map((b) => (b.type === 'text' ? b.text : ''))
    .filter((text) => {
      const t = text.trimStart();
      return (
        t &&
        (t.startsWith(kickoffText) ||
          (!isHarnessNote(t) && !t.startsWith(SUMMARY_NOTE) && !isGoalReminder(t)))
      );
    })
    .join('\n');
}

const MAX_FILES = 40;

/** @param maxChars room for all of it; the first message and the latest ones are kept when they do not all fit. */
export function carriedOver(messages: Message[], maxChars: number): string {
  const parts: string[] = [];

  const said = messages.map(userWords).filter(Boolean);
  if (said.length) {
    const one = Math.max(300, Math.floor(maxChars / 3));
    const first = `- ${truncateMiddle(said[0]!, one)}`;
    const latest: string[] = [];
    let room = maxChars - first.length;
    let left = 0;
    for (let i = said.length - 1; i > 0; i--) {
      const line = `- ${truncateMiddle(said[i]!, one)}`;
      if (line.length > room) {
        left = i;
        break;
      }
      latest.unshift(line);
      room -= line.length + 1;
    }
    parts.push(
      `The user's messages up to here, word for word (the summary says what is already done):\n` +
        [first, ...(left ? [`- … (${left} more, in the summary)`] : []), ...latest].join('\n'),
    );
  }

  const calls = new Map<string, string>();
  const files = new Map<string, string>();
  for (const m of messages)
    for (const b of m.content) {
      if (b.type === 'tool_use' && (b.name === 'write' || b.name === 'edit')) {
        const path = (b.input as { path?: unknown } | undefined)?.path;
        if (typeof path === 'string') calls.set(b.id, path);
      } else if (b.type === 'tool_result' && !b.isError && calls.has(b.toolUseId)) {
        const path = calls.get(b.toolUseId)!;
        const created = files.get(path) === 'created' || b.content.startsWith('Created ');
        // Latest last.
        files.delete(path);
        files.set(path, created ? 'created' : 'changed');
      }
    }
  if (files.size) {
    const list = [...files].slice(-MAX_FILES).map(([p, how]) => `${p} (${how})`);
    const more = files.size - list.length;
    parts.push(
      `Files written so far (read one again before changing it): ${list.join(', ')}${more ? `, and ${more} earlier ones` : ''}`,
    );
  }
  return parts.join('\n\n');
}
