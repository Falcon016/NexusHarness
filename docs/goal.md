# Goals (`/goal`)

A goal is a condition the agent keeps working toward, turn after turn, until a check says it holds. Without one,
the agent stops whenever it thinks it is done; with one, it is checked, told what is still missing, and sent back
to work.

```
/goal every test in test/ passes and npm run build succeeds
```

Setting a goal starts work on it at once (or, if a turn is running, steers the goal into it). The footer shows
`◎ goal turn 3` while it runs: the turns it has started on its own. There is no turn limit: a long task on a local
model can take as many turns as it needs.

## How it works

1. The agent works a normal turn.
2. When the turn ends, the **quality gates** run, if you set any (below). A gate that fails ends the round: its
   output goes back to the agent, and the check is skipped.
3. The **check**: the same model is asked, as a side request, whether the goal is met. It answers in JSON:
   `met`, `not_met` or `impossible`, with a one-sentence reason. The check sees the conversation and nothing else,
   so it only counts evidence it can see there: command output, file contents. "I fixed it" without the test run
   that shows it is not met. An answer it cannot read counts as not met.
4. **Not met**: the reason goes back to the agent as the next message (`[Goal] Not met yet: …`) and a new turn
   starts. **Met**: the goal is done; it says why. **Impossible**: the goal stops, with the reason (something this
   environment does not have, not "it is hard").

The check is not saved to the conversation, uses no tools and no reasoning, and asks on the same conversation, so
a local server reuses its cache. On templates like Qwen 3.5's, any new user message makes the server read the
turn before it again; the check does that once, and the turn it starts reads on from there. A goal turn costs no
more reading than typing "continue" yourself would.

## It pauses rather than runs away

A paused goal stays set; `/goal resume` carries on.

| Pauses when                                                               | Why                                                                 |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| It used its turn budget, if you set one (`goal.maxTurns`, off by default) | `/goal resume` grants as many again                                 |
| You press Esc (in a turn or during a check)                               | You are taking over                                                 |
| A turn stops on an error, or the check fails                              | The server is down or the model cannot answer: no blind retries     |
| You reopen the session                                                    | A goal never starts on its own when you come back to a conversation |

After 5 turns in a row without a tool call, the goal does not stop: the next message nudges the model to make the
next tool call instead of describing the work, and so does every message after that until it uses a tool again.

A message you send while a goal runs is handled as usual (steered into the running turn, or starting one if the
check is running); the check then looks at the conversation including your message. Approvals are unchanged: a
goal in `ask` mode still asks you before each risky call.

## Quality gates

Gates are shell commands that must exit 0 before the goal can count as met. They run in the sandbox after every
turn, in order, and stop at the first that fails.

```
/goal the login page works and the tests pass
/goal gate add npm test
/goal gate add npm run build
```

A gate turns "the model thinks it is done" into "the tests pass". A failing gate costs no model call: its output
(the last 1,500 characters) goes straight back to the agent. Each gate may run for `goal.gateTimeoutSec` (300 s).

## Commands

| Command                     | What it does                                                   |
| --------------------------- | -------------------------------------------------------------- |
| `/goal <condition>`         | Set the goal (replacing any other) and start working on it     |
| `/goal` or `/goal status`   | The condition, its state, turns used, gates and the last check |
| `/goal pause`               | Stop pursuing it for now                                       |
| `/goal resume`              | Carry on, with a fresh turn budget                             |
| `/goal clear`               | Remove it (also `stop`, `off`, `cancel`, `reset`, `none`)      |
| `/goal gate add <command>`  | Add a quality gate                                             |
| `/goal gate list` / `clear` | Show or remove the gates                                       |

The same commands work in the web dashboard and in Telegram (`/goal …`). One goal per session; it is saved with
the session. Not available while a swarm runs.

## Writing a good condition

Say what is true when the work is done, in terms the check can see:

- Good: "`npm test` passes with no failures and `npm run lint` prints no errors"
- Good: "the server answers `curl localhost:8080/health` with `ok`"
- Vague: "the code is better", "everything works"

Pair a condition with a gate when there is a command that proves it.

## Settings

| Key                   | Default | Meaning                                                           |
| --------------------- | ------- | ----------------------------------------------------------------- |
| `goal.maxTurns`       | `0`     | Turns a goal may start on its own before it pauses; `0`: no limit |
| `goal.gateTimeoutSec` | `300`   | How long one quality gate may run                                 |
