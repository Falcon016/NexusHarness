/**
 * Bypass mode lets a command that formats or wipes a disk run without asking the user, but only when the user
 * asked for it or the task needs it. These are the two tests: what the user wrote, then (if that says nothing) a
 * separate question to the model, which refuses whenever it is unsure.
 */

const FORMAT_VERB =
  /\b(re-?format(s|ting|ted)?|format(s|ting|ted)?|mkfs(\.\w+)?|wipe(s|d)?|wiping|wipefs|erase(s|d)?|erasing|re-?partition(s|ing|ed)?|partition(ing|ed)|partition\s+(the|a|an|my|it|this|that)\s|zero(ing)?[- ]out|blank(ing)?)\b/i;
const DEVICE =
  /\b(disks?|drives?|partitions?|usb|ssd|hdd|nvme|sd ?cards?|thumb ?drives?|flash ?drives?|volumes?|file ?systems?|ext[234]|ntfs|fat(16|32)?|exfat|btrfs|xfs|swap)\b|\/dev\/\w+|\b[a-z]:\\?(\s|$)/i;

/** The user's own words ask for a disk or partition to be formatted, wiped or partitioned. */
export function asksForDiskFormat(text: string): boolean {
  if (/\bmkfs\b/i.test(text)) return true;
  // Sentence by sentence, so "format the output" and "the disk is full" do not add up to a request.
  return text.split(/(?<=[.!?\n])\s+/).some((s) => FORMAT_VERB.test(s) && DEVICE.test(s));
}

/** The question asked (as an aside on the conversation) when the user's words do not settle it. */
export function diskFormatPrompt(command: string): string {
  return (
    '[Safety check] Stop for a moment: this message only asks for a judgement, and no tools may be used.\n\n' +
    `You were about to run this command, which formats, wipes or overwrites a disk:\n$ ${command}\n\n` +
    'The user never asked for disk formatting in so many words. Judging from the conversation above, is formatting ' +
    'that disk strictly required to complete what the user asked for? It is not required if the task can be done ' +
    'another way, if this is only cleanup or a guess, or if it is not certain the device is the one the task is ' +
    'about.\n\n' +
    'Answer with one line of JSON and nothing else:\n' +
    '{"required": true | false, "reason": "one sentence"}'
  );
}

/** Read the answer. Anything but a clear `"required": true` is a no. */
export function parseRequired(text: string): { required: boolean; reason: string } {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, '');
  for (const m of cleaned.matchAll(/\{[^{}]*\}/g)) {
    try {
      const j = JSON.parse(m[0]) as { required?: unknown; reason?: unknown };
      if (typeof j.required !== 'boolean') continue;
      const reason =
        typeof j.reason === 'string' && j.reason.trim()
          ? j.reason.replace(/\s+/g, ' ').trim()
          : 'no reason given';
      return { required: j.required, reason };
    } catch {
      /* not JSON: try the next one */
    }
  }
  return { required: false, reason: 'the check gave no clear answer.' };
}
