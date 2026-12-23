/**
 * Two ways a local model stops in the middle of its work without meaning to: a reply with nothing in it (it reasoned
 * and then ended), and a reply that announces the next step ("Now let me write the file:") and ends there. Both
 * look like a finished turn, so the work would wait for the user to type "continue". A short note sends the model
 * on instead, a limited number of times per message from the user.
 */
export const EMPTY_NOTE = '[Empty reply]';
export const STEP_NOTE = '[Unfinished step]';

export const MAX_EMPTY_NOTES = 2;
export const MAX_STEP_NOTES = 2;

export const emptyReplyNote = (): string =>
  `${EMPTY_NOTE} Your last reply had no text and no tool call: nothing was done and the user saw nothing. ` +
  'If there is work left, make the next tool call now. If it is finished, tell the user the result in a short answer.';

export const stepNote = (step: string): string =>
  `${STEP_NOTE} You ended your turn right after announcing a step: "${step}". Announcing it does not do it. ` +
  'Make the tool call now. If it was already done, or cannot be done, say so in one line instead.';

const INTENT =
  /^(?:(?:ok(?:ay)?|good|great|perfect|now|next|first|then|so|alright|right|and)\b[,.!:]?\s+)*(?:let me|let's|i'll|i will|i am going to|i'm going to|i need to)\s+(?:now\s+|then\s+|first\s+|also\s+|start by\s+|begin by\s+|go ahead and\s+|quickly\s+)*([a-z]+)/i;
/** Steps that take a tool. "I'll wait", "let me know", "I'll keep that in mind" are not among them. */
const ACTIONS = new Set(
  (
    'add adding apply build building change check checking clean compare create creating debug delete edit editing ' +
    'examine examining explore exploring find finding fix fixing get grep implement implementing improve inspect ' +
    'inspecting install integrate investigate list listing look looking make making modify move open opening ' +
    'organize patch proceed read reading refactor remove rename replace rerun restart review reviewing rewrite run ' +
    'running scan search searching see set start starting take test testing try update updating use verify ' +
    'verifying view write writing'
  ).split(' '),
);

/**
 * The step a reply ends by announcing, or undefined. Only the last sentence counts, and only when it is a plain
 * statement of what the model does next: a question, an offer or anything addressed to the user is a real ending.
 */
export function announcedStep(text: string): string | undefined {
  const last = text.trim().split('\n').at(-1)!.trim();
  if (!last || /^(```|[|>#])/.test(last)) return undefined;
  const plain = last.replace(/[*_`]/g, '').replace(/^(?:[-•]|\d+[.)])\s+/, '');
  const sentence = plain.split(/(?<=[.!?:…])\s+(?=[A-Z])/).at(-1)!;
  if (sentence.length > 240 || sentence.includes('?')) return undefined;
  if (/\b(you|your|yours|if|once|when|unless|until|after)\b/i.test(sentence)) return undefined;
  const verb = INTENT.exec(sentence.replace(/[’]/g, "'"))?.[1]?.toLowerCase();
  return verb && ACTIONS.has(verb) ? sentence : undefined;
}
