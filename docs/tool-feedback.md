# How the harness helps a model get it right

A small local model rarely fails because it can't do a step. It fails because a tool's answer didn't tell it what went
wrong, and it guesses, repeats the call, or reads everything again. So every tool answer aims to contain what the next
call needs. All of this is on by default and has no settings.

## Files

| What happens                                        | What the model gets                                                                                                                                               |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `edit` doesn't match                                | The reason when it can be told (tabs or spaces, line numbers copied from `read`, written-out `\n`, already done), and the closest text in the file with its lines |
| `edit` matches several times                        | The line numbers of the matches                                                                                                                                   |
| The file no longer parses after a `write` or `edit` | The syntax error and its line. The change is kept: an edit in several steps may not parse in between                                                              |
| `read` of a long file                               | As many whole lines as fit, which lines they are, and the next `offset`                                                                                           |
| A path that isn't there                             | Files with the same or a similar name                                                                                                                             |
| A `write` or `edit` would replace a secret          | A refusal (see [security.md](security.md))                                                                                                                        |

An edit is only ever applied to text that matches exactly. A near match is shown, never used.

The syntax check covers JavaScript, TypeScript, JSON, the scripts in an HTML page and, where Python is installed, Python.
It parses the file and runs nothing in it. JSX, TSX and JSON with comments aren't checked.

A changed file keeps its permissions, its line endings and its byte-order mark.

## Commands and searches

- Long output keeps its start, where the first error usually is, and its end. The retained, redacted output is in a
  file named in the result, for `grep` and `read`. Ordinary multi-megabyte logs are saved in full, but a bounded
  capture keeps only the start and end of exceptionally large logs and explicitly reports the loss. Redirect output
  to a file when a complete log of unbounded size is needed. Colour codes and the steps of progress bars are left out.
- A server started with `&` no longer holds the call until the timeout. The call returns shortly after the shell is done
  and says that something is still running. It is stopped when NexusHarness exits, if its output still goes to the
  harness; one that writes to a file keeps running.
- `grep` without a match says how many files it searched, whether the glob matched any, and whether `ignore_case` would
  have found something.

## Calls

A call with a wrong or missing parameter lists the tool's parameters. A parameter the tool doesn't have is refused as
well: `read` with `start_line` used to answer with the top of the file. File edits go ahead and mention it, since sending
them again means writing the text again.

## Turns that stop too early

- **An empty reply** (the model reasoned and then ended) gets a note asking for the next call or the result.
- **A reply that announces a step and ends** ("Now let me write the file:") gets a note asking for the call. Only a plain
  statement in the last sentence counts. Questions, offers and anything said to you are left alone, and so is plan mode.
- **A connection lost in the middle of the work** is tried again three times, after 1, 4 and 10 seconds. The half reply is
  thrown away. A server that can't be reached at all when you send a message is reported at once.
- **A server that is still loading its model** (llama.cpp's "Loading model") is waited for, up to 15 minutes. Esc stops it.

Each kind of note is sent at most twice per message of yours, and is hidden in transcripts and exports.
