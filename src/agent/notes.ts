/**
 * Messages the harness writes into the conversation as user messages: notes to the model, not the user's own
 * words. Everything that shows a conversation to a person (the transcript when a session is reopened, /resume and
 * the sessions tool, /export) asks here, so a new kind of note is hidden everywhere by adding it once.
 */
import { LOOP_NOTE } from './loops.js';
import { EMPTY_NOTE, STEP_NOTE } from './recover.js';
import { TOOL_CALL_NOTE } from './textcalls.js';
import { THINK_NOTE } from './thinking.js';

/** Sent when the task list still has open items after the work looks done. */
export const TODO_CHECK = '[Task list check]';
/** Sent before the next request after the user changes the approval mode or sandbox. */
export const SETTINGS_NOTE = '[Settings changed]';
/** The line before an image the user's message pointed to (attachments.ts): the user's words are the text before. */
export const ATTACHED_NOTE = '[The user attached ';
/** Starts the message that stands in for the conversation before a compaction. */
export const SUMMARY_NOTE = '[Summary of the earlier conversation';

const NOTES = [
  TODO_CHECK,
  SETTINGS_NOTE,
  TOOL_CALL_NOTE,
  LOOP_NOTE,
  THINK_NOTE,
  ATTACHED_NOTE,
  EMPTY_NOTE,
  STEP_NOTE,
];

/** A note from the harness to the model, never shown as something the user said. */
export const isHarnessNote = (text: string): boolean => NOTES.some((n) => text.startsWith(n));
