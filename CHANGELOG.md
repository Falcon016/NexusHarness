# Changelog

## 0.1.0 — unreleased

First release of the ground-up rewrite (replaces the earlier turtlebot harness).

- **Muse Glimmer no longer gets stuck on tool calls that arrive as raw text.** A complete call is read and run under
  the usual checks and approvals; a broken one is asked for again. The raw text no longer goes back to the model, which
  copied it and got stuck again on every "continue". See [docs/tool-feedback.md](docs/tool-feedback.md).
- **Tools tell the model what to do next.** See [docs/tool-feedback.md](docs/tool-feedback.md).
  - `edit`: a failed match says why (tabs or spaces, copied line numbers, changed text) and shows the real lines.
    Matching itself is as strict as before.
  - `write` and `edit` report a syntax error the change left behind, with its line (JavaScript, TypeScript, JSON,
    scripts in HTML, Python).
  - `read` pages long files by whole lines and gives the next offset. Before, the middle was cut out unmarked.
  - `bash` keeps the start and the end of long output, with retained, redacted output in a file. It explicitly reports
    when the bounded capture loses output, and returns when a server is started in the background instead of waiting
    for the timeout.
  - `grep` says how many files it searched, names files it skipped for size, and accepts `(?i)`.
  - A parameter a tool doesn't have is an error that lists the right ones, not silently dropped.
- **Fewer turns that stop early.** An empty reply, or one that announces a step and ends, is sent back with a short
  note (at most twice each per message). A connection lost in the middle of the work is tried again, and a server that
  is still loading its model is waited for.
- **Compaction keeps your messages and the list of changed files word for word**, next to the summary.
- **Two skills**, `build-feature` and `write-tests`, and two playbooks in `game-dev`: three.js and game feel.
- **Fixed:** edits and rewrites dropped a script's executable bit and changed line endings; a one-line edit in a long
  file was counted as a full rewrite; a model could overwrite a secret with `[REDACTED]`; long words containing `sk-`
  were redacted; a failed edit was filed as a lesson about the project instead of the model.
- **Security:** some commands that write files or start programs (`rg --pre`, `sort -o`, `git branch new`) counted as
  read-only and ran without asking; `web_fetch` accepted some private addresses written as IPv6, and had no timeout.
- **Models see detail in screenshots.**
  - `browser_screenshot` can zoom into a `region` (re-drawn at up to 4×), draw a labelled coordinate `grid`, or
    `compare` with the previous screenshot side by side.
  - `browser_resize` sets the page's size and `pixel_ratio`, to match your window and HiDPI screen.
  - Screenshots and frame grids are JPEGs at quality 90 instead of 70.
  - Every image sent to the model comes with a line saying which tool it came from and what it shows. Before, all
    of a turn's images shared one generic line.
  - An image path in your message (`@shot.png`, a quoted path, or a Windows path dragged into the terminal) is
    attached to it.
  - The `game-dev` skill has the model zoom, use the grid and check alignment and lighting by numbers.
  - docs/game-testing.md covers llama.cpp's `--image-min-tokens`.
- **The agent can see and play games.** A page drawn on a canvas (a game, a chart, a video) has an empty
  accessibility snapshot, so the agent used to act blind on it. Now:
  - every browser action on such a page comes with a screenshot;
  - every action reports the page's errors since the last one: uncaught errors with their line, `console.error`
    and files that failed to load, each repeated error listed once with a count;
  - `browser_click` clicks at screenshot pixels, and `browser_press_key` holds keys (`hold_ms`); a tap often moved
    a game by one frame;
  - `browser_play` runs timed steps in real time (keys held together, waits, clicks and drags, checks and waits
    on JavaScript expressions) while Chrome records the screen. It returns one grid of labelled frames, so motion
    and timing bugs are visible at about the cost of one screenshot;
  - `browser_evaluate` reads the game's state.
- **Playtests.** `*.playtest.json` files open a page, wait until it is ready, play steps and check expressions.
  They fail on any page error. Each run uses a fresh headless browser. Run them with the `playtest` tool, with
  `nexus playtest` (exit code 0 or 1), or as a `/goal` gate. A failed test comes back with frames of its run.
- **`video_frames`** shows a video clip as one grid of frames spread over it (ffmpeg).
- **Older screenshots leave the conversation in batches.** Once there are more than eight, the older ones are
  replaced with a note and the three newest are kept. Six go at a time, so the server re-reads the conversation
  once every six screenshots, not each time.
- **A `game-dev` skill** for building games that work: a testable game state, the loop of change, playtest, play
  and fix, and what to look for in the frames.
- **A page in the project keeps its query string** (`browser_navigate("index.html?level=2")`).
- **A tool call written as text no longer looks like the end of the turn.** A model that calls a tool it was not
  given (`browser_evaluate`, from another harness) gets the call back from the server as plain text, with no
  structured call, so the agent saw a finished reply and stopped until the user typed "continue". The agent now
  recognises a call written as text (`<tool_call>`, `<function=…>`, `<invoke name="…">`; examples in code fences
  or inline code are ignored), tells the model the tool does not exist and which similar ones do, and asks again. It
  does this at most twice per request, so a stubborn model cannot loop. The note is a `[Tool call check]`
  message, hidden from the transcript, `/resume`, the sessions tool and `/export` like the other harness notes.
- **`/export` leaves out the harness's notes to the model.** Task list, loop, reasoning, settings and tool call
  notes were written into the Markdown as if you had typed them; goal messages and compaction summaries are now
  labelled as such.
- **`/goal` checks the work before it calls a goal met.** When the goal's own check says it is met, the running
  model is asked once more in a session of its own (no conversation, no tools, no reasoning) whether the change
  since the goal was set does the whole task. If not, a fresh session picks the goal up with a handoff: the goal,
  what was done, the files changed and what is left. At most `goal.handoffs` (2) fresh sessions, and a session
  that changes nothing pauses the goal. `scripts/bench-verify.ts` measures how often it would send finished work
  round again on your model. Off with `goal.finalCheck: false`.
- **Computer use (`/computer on`).** The agent can see the screen and use the mouse and keyboard of the real
  desktop: `computer_screenshot` (shrunk to 1280 px on the longer side) and `computer` (click, double/right/middle
  click, move, drag, scroll, type, key chords, wait). Coordinates are in the screenshot's pixels and scaled to the
  screen, and a fresh screenshot follows each action. Every action follows the approval mode active at that moment;
  a session grant covers one kind of action. Push the pointer into the top-left corner to stop it. Linux X11
  (xdotool), Windows and WSL (PowerShell with a C# helper), macOS (cliclick) and Wayland (grim, ydotool); refused
  in the container sandbox. Off by default; a built-in `computer-use` skill teaches the model to work this way.
  See [docs/computer-use.md](docs/computer-use.md).
- **Editing `AGENTS.md` no longer makes the server re-read the conversation.** The system prompt was rebuilt for
  every request, reading the instruction files and the date again, so an edit (or midnight UTC) changed the start
  of the prompt and the server's cache was lost. Both are now held for the conversation and read again for a new
  one, after a compaction, or with the new `/reload` command.
- **Changing the approval mode or sandbox no longer makes the server re-read the conversation.** The system prompt
  keeps stating what it said at the start of the conversation; the agent is told of a change in a short
  `[Settings changed]` note before its next request (cycling through modes and back tells it nothing).
- **Instruction files are no longer cut off.** `AGENTS.md` and the others used to be cut at 20,000 characters
  without a word; they are now included whole.
- **Bypass mode (`/mode bypass`, `--approval bypass`, Shift+Tab).** Never asks: escalations (`sudo`, `git push`,
  `curl | sh`), `ask` rules and sentry shields run without approval, and recursive deletes run (`rm -rf *` included)
  so the agent can clean up. Disk formatting, blocked in every other mode, runs only when you asked for it or a check
  finds the task needs it, without asking you. Deleting root or home, fork bombs and your `deny` rules are still
  refused; the sandbox is unchanged. Shown in red.
- **Goals (`/goal <condition>`).** The agent keeps working, turn after turn, until a check says the condition
  holds. After each turn the same model is asked, as a side request on the cached conversation with no reasoning,
  whether the goal is met; if not, its reason goes back as the next message. Optional quality gates
  (`/goal gate add npm test`) must exit 0 first, and a failing one sends its output back without a model call.
  There is no turn limit (set `goal.maxTurns` for one). After 5 turns without a tool call the model is nudged to
  act, and the goal carries on. It pauses on Esc, on an error and when the session is reopened; `/goal resume`
  carries on. Saved with the session; shown in the footer, the
  dashboard and Telegram. See [docs/goal.md](docs/goal.md).
- **No more random re-reads.**
  - **The reasoning budget's backstop no longer mistakes a working server for one that ignores budgets.** It
    counted reasoning in characters (4 a token), so reasoning full of indented code, where one token can be a long
    run of spaces, looked far longer than the server's count. The harness then stopped a reply the server was about
    to close, concluded it ignores budgets, and went back to wrap-up notes (each a re-read of the turn) for the rest
    of the session. Now it stops counting once the server's budget line appears, and the backstop is at 2.5 times
    the budget plus 256.
  - **A slow template check no longer switches the faster path off for a minute.** When the server was still
    loading the model, the check gave up after 5 seconds and was not asked again for a minute: meanwhile requests
    went out as to an unknown server (no server budget, so wrap-up notes; no progress). Now it carries on in the
    background and is used as soon as it is done; only the first request waits, at most 5 seconds.
- **Final bug pass.**
  - A server that ignores reasoning budgets is remembered per model: after a switch to another model or server
    (`/model`, mesh failover), the new one is asked to keep budgets again instead of being skipped.
  - Dependencies: `cross-spawn` (used to start MCP servers; command injection on Windows, critical) and
    `@hono/node-server` (moderate) updated to patched versions through the MCP SDK. `npm audit` is clean.
  - `string-width`, which the TUI tests import, is now a listed dev dependency instead of relying on Ink's.
- **Faster "Reading the conversation" on local servers.**
  - **llama.cpp keeps the reasoning budget itself.** Each step's budget goes with the request
    (`reasoning_budget_tokens`): at it, the server closes the reasoning with a line that moves the model on, and
    the reply carries on in the same request. Before, the harness stopped the reply and sent a new request with a
    note; Qwen 3.5's template rewrites the whole turn at a note, so the server re-read the turn at every wrap-up,
    and the stopped reply was thrown away. A server that ignores the field (an older llama.cpp) is stopped at 2.5
    times the budget once, and from then on the harness stops reasoning at the budget itself, as before.
  - **No reasoning goes back to local servers.** The model's reasoning is not sent back to llama.cpp or any other
    local server; the server reads part of the history again instead, which was faster in practice. Only
    DeepSeek's API gets reasoning back, because it requires it during tool use.
  - **Context is counted the way it is sent.** Reasoning counts only while it is in the prompt (since the last user
    message, and only for models that get it back), so long tasks no longer compact early. The size the server
    reported for the last request is carried forward without the reasoning the next request leaves out.
  - **Progress while it reads.** The activity line and the web dashboard show how far llama.cpp is through the
    prompt and how much it took from its cache, such as "6k of 12k new tokens (50%) · 28k cached". It's asked of
    servers that answer as llama.cpp only; other servers keep the token count shown before.
  - **`scripts/bench-prompt-reuse.sh`** compares versions on the same task with your own model: requests, tokens
    the server had to read, time to the first token, and whether the answers stay right. With `--emulate` and one
    of the templates in `test/fixtures/templates`, it runs without a model.
- **A browser on every machine, for checking work.** With no Chrome, Edge or Chromium (WSL, servers, a fresh Linux
  install), the first page the agent opens downloads a headless browser of NexusHarness's own: Playwright's Chrome
  Headless Shell, about 100 MB, once, into the data folder. It's used headless with a laptop-sized window.
  - **`nexus browser install`** (or `/browser install`, or `nexus doctor --fix`) downloads it ahead of time, checks
    that it starts, and gives the exact `apt-get` line if system libraries are missing.
  - **`/browser on` / `/browser off`** add or remove the browser tools without a restart, and the setting is
    saved. Setup no longer turns the browser off just because none is installed.
  - **When browser control is off,** the model is told so, and told to ask the user rather than install and drive
    a browser of its own through bash.
  - **Without a display,** the browser always runs headless (Linux with no `DISPLAY` or `WAYLAND_DISPLAY`: WSL
    without WSLg, SSH, servers).
  - **Setting:** `browser.autoInstall` (default on).
- **Finishes tasks instead of polishing them forever.**
  - **Scope rules in the system prompt.** Do what was asked, nothing more. Decide what "done" means before
    starting, check it once, then stop with a short summary. Extra ideas go in the final reply, not into the
    work. Checks are checks, not polishing loops: one look at a page after building it, and one after a real fix.
  - **A progress check every 20 rounds** of tool calls in one request. A note quotes the request and asks: if it's
    done, stop and summarize; if not, name what's missing and do only that. It never stops the work.
  - **Task lists hold the request's steps,** not extra ideas. The end-of-turn check says to drop extras rather
    than do them.
  - **Rewrite warning:** rewriting a whole file to change a few lines gets a note pointing at `edit`.
    Regenerating a 1,000-line file takes as long as writing it the first time; an edit generates only the change.
- **Reasoning budgets on by default** (`reasoning.mode: "adaptive"`): 4,096 tokens for key steps (planning, after
  an error or a loop) and 512 for routine steps, with `/effort` scaling key steps. Before, every step reasoned
  as long as the model liked. At 20 tokens a second, 1,000 tokens is most of a minute, on every step.
  `/reasoning always` restores the old behaviour.
- **Models use the task list again.**
  - **No more loop warnings on the list:** loop detection counted re-sending an unchanged task list as a repeated
    call. By the fourth update it attached a loop warning to the list, which taught models to stop using it.
    `todo_write` is now left out of loop detection entirely.
  - **The prompt asks for a list:** the system prompt never asked for one; only the tool's description did. It now
    asks for a list on tasks with three or more steps, kept current as the work goes.
- **Features no longer step on each other.** Found in a pass over how the features interact:
  - **Fresh start on a new message:** loop state is reset when you send a new message or start a new conversation.
    Before, a loop from an earlier turn, or an earlier conversation after `/new`, could refuse the first call you
    asked for, or carry its sampling penalty over.
  - **Interrupted turns:** learning state is reset when a turn is interrupted or fails, so half a turn's failures
    aren't asked about at the end of the next one.
  - **No skill offers for looping turns:** a turn that went round a loop isn't offered as a skill.
- **Loops of tool calls are stopped, not just pointed out.** A model took 36 screenshots of the same page and kept
  going: each result named a new saved file, so no two looked the same, and the loop was never noticed.
  - **Results compared on what matters:** saved-file paths, clock times and durations are ignored, and pictures are
    compared by their contents.
  - **Changing results:** the very same call 8 times in a row is a loop even if its result keeps changing, such as
    an animated page or polling one call at a time.
  - **Sampling:** from the second reminder, the next request discourages repetition.
  - **Not run again:** after three reminders, a call that is part of the loop, made straight after another, is
    answered with the loop note instead of being run (marked as an error), until the model moves on. A call made
    after other work, like a screenshot after an edit, always runs. The turn and the task carry on either way.
- **Pages in the project open in the browser.**
  - `browser_navigate` takes a path (`index.html`, `site/`) or a `file://` URL in the project.
  - The page is served from a private `127.0.0.1` address, so module scripts, fetch and WebGL work.
  - Every file is checked against the sandbox, so `denyPaths` still apply, and nothing outside the project is served.
  - Models used to fall back to running `chromium --headless --screenshot` themselves, which failed on WebGL pages.
- **The browser starts on machines without Google Chrome.** Edge is tried next, then a system Chromium
  (`/usr/bin/chromium` and similar), then Playwright's own Chromium. Before, the browser tools just failed.
- **The model is told not to kill programs by name.** `pkill -f chromium` closes the user's own browser windows too.
- **Screenshots are saved to one fixed folder.** Each `browser_screenshot` is also written to
  `<temp>/nexusharness/screenshots/` (`/tmp/nexusharness/screenshots` on Linux), private to the user, keeping the
  newest 50. The result gives the path and the system prompt names the folder, so the model never searches for one.
- **Searches skip hidden folders.**
  - `glob` and `grep` don't walk into hidden folders (`.config`, `.cache`, `.mozilla` …) unless the pattern names one
    or `include_hidden` is set.
  - The model is told to keep `find`/`grep -r` searches in the project and out of hidden folders.
- **Keeps up with fast models on slower machines.**
  - All the UI's animations now run off one clock, instead of three that kept missing each other.
  - The gap between updates grows when drawing a frame is slow, so drawing takes about a quarter of the time at most.
  - Only changed lines are rewritten.
  - Measured on a long code block at 90 tokens/s in a 220×60 window: half the CPU, and 70% fewer bytes for the terminal to process.
- **Screenshots a vision model can handle.**
  - `browser_screenshot` captures CSS pixels at most 1280 wide, not the screen's device pixels. On a HiDPI screen that was 3200×1826.
  - A full page is cut at 4000px; it was a 3170×27732 image for a long page.
  - The tool says the image size and what was cut.
  - Chrome keeps drawing when its window is covered or minimized, and a screenshot that times out or finds no frame to capture is retried once, with the tab brought to the front.
- **Learning from tool calls (`/lessons`, `learning`; [docs/learning.md](docs/learning.md)).** On by default (`/lessons off`).
  - A tool call that failed and was then fixed becomes a one-line lesson, kept per project or per model family.
  - Lessons come back with the same failure, or up front within a token budget fixed for each conversation, so the
    server's cache stays valid.
  - The harness counts whether each lesson helps and drops the ones that don't.
  - Long tasks that ended well can be saved as skills, after you approve the draft.
  - `/lessons` lists everything learned and deletes it; the dashboard has a Learning selector.
- **The model you pick is remembered.** `/model` (and the dashboard and Telegram) saves the choice, so new sessions
  and the restart after an update start with it instead of the model setup first saved. A `smallModel` that was the
  same model follows it. If `--model`, `NEXUS_MODEL` or a project config would still override it, you're told.
- **Reasoning where it pays (`/reasoning`, `reasoning.mode`; [docs/reasoning.md](docs/reasoning.md)).**
  - **Adaptive mode:** key steps (planning, after an error or loop, after a steer or a compaction) get a large
    budget and routine steps a small one; a step past its budget is wrapped up with the model's own reasoning
    handed back to act on, at most once.
  - **Effort:** `/effort` now does something for models without effort levels (Qwen): it scales the key-step
    budget.
  - **Switching reasoning off:** done the way each model's template reads it (`enable_thinking`, `thinking`,
    `reasoning_effort`), found from llama.cpp's `/props`, with a check through `/apply-template` that switching
    keeps the cached conversation.
  - **Summaries:** compaction summaries are written without reasoning outside `always`.
  - **Sampling:** per-model `sampling` settings, and a warning when a reasoning model is sampled near-greedily.
  - **Unchanged by default:** `always` with no budget unless `/effort` is set.
- **Sentry mode (`/sentry`, off until you turn it on; [docs/sentry.md](docs/sentry.md)).** A defensive mode inspired
  by Shirudo's shields.
  - **Watch:** a baseline of this machine (accounts, admins, SSH keys and settings, setuid programs, listening ports,
    scheduled jobs, startup items, services, firewall, kernel modules, LAN devices) is compared on every sweep, and
    failed SSH logins are counted.
  - **Investigate:** a read-only sentry agent looks into medium and worse findings once the main agent is free.
  - **Shield:** six narrow, reversible protections. Blocking an attacking outside address (with a timeout, in
    sentry's own nftables table) and quarantining a file you can move go ahead on their own; everything else asks
    you every time, in every mode.
  - **Record:** every action goes on an HMAC-chained ledger.
  - **Alert:** alerts reach the terminal, the dashboard's Sentry card, and Telegram when the bot is set up.
  - Tools can now settle their own approval (`approval`): shields that must always ask offer no "don't ask
    again".
- **The mesh: several machines serving models, used as one** (`mesh`, off by default; [docs/mesh.md](docs/mesh.md)).
  - `task` runs self-contained work as helper agents in parallel on the best free machine, with fresh contexts; only their reports come back.
  - Work is matched to the size of model it needs (fast, standard, strong; set by the agent or guessed from the wording).
  - A stuck task moves up a size with a summary of what was tried, and a stuck main agent gets a stronger model until the work moves again.
  - If a machine stops answering, the conversation carries on on another one.
  - `nexus node` reports GPU, RAM and CPU load (read-only, signed with a per-machine key).
  - `nexus mesh add|list|remove` and `/nodes` manage and show the machines, and the dashboard has a Machines card.
  - Local only: cloud APIs are never added on their own.
- **Loop detection (`loopDetection`, on by default).** A model stuck in a loop is moved on without stopping the
  work or ending the turn. A reply, its reasoning or a file being written that starts repeating the same passage
  is stopped within a second or two: what came before the repeats is kept, the model is told what happened, and
  the request is sent again with a presence penalty (stronger each time in a row) and, after looping reasoning,
  with reasoning off for that one request. Repeating the same tool calls with the same results (back to back, or
  as a cycle of a few calls) gets a reminder in the tool result, naming the current task and saying not to skip
  it, and again, more firmly, every time round. Polling that sees the result change is not a loop. Rounds spent
  looping do not count toward `maxToolIterations`, so a loop never stops the work.
- **No tool-call limit by default.** `maxToolIterations` now defaults to `0` (no limit), so long tasks run to the
  end without stopping to ask you to continue. Set a number (or use `/limits`) to bring a limit back.

- **A model that can't see images no longer breaks the session.** When the agent read a screenshot on a
  llama.cpp model started without its vision projector (`--mmproj`), the server refused the request
  ("image input is not supported"), and since the image stayed in the conversation every later request failed
  the same way. Now the refusal is recognised (llama.cpp, LM Studio, vLLM, OpenAI-style), said once, and images
  are left out of what is sent from then on, with a note telling the model to check visual results another way.
  The request is not retried three times first, and llama.cpp's `/props` is read at startup so a text-only model
  is known before any image is sent. Sessions already stuck this way recover on the next message.
- **New skill `prompt-guard`:** signs of prompt injection, rules for acting on web pages (no secrets unless asked
  for that exact site, confirm anything that buys, posts, sends or deletes), and what to do when a page tries it.
- **You can see what the agent is doing while it works.** The line under the live area now says it in words, with
  a turning star and a shimmer: reading the conversation (with its size), thinking, writing the reply, writing
  `os.css`, running a command, compacting. It shows how long that step has taken, the tokens so far, the whole
  turn when it is long, and a warning when the model has gone quiet for 30 seconds. A file being written shows
  its name, its size so far and its latest lines as they stream in (before, a long write looked like the agent
  was stuck thinking).
- **Compaction is visible.** While it runs: how far along the summary is, whether the model is still reasoning,
  which part of how many. When it ends: one line with before and after, how many messages were summarised and
  how long it took. The context meter updates as each request goes out, after every tool result and right after
  a compaction, not only when a reply finishes.
- **Long task lists get finished.** When the agent stops with items still open after changing things, it is asked
  to update the list and carry on with the next item (once per run), instead of only to update the list.
- What the agent reports along the way ("using effort high", "asking the model to update its task list") is kept
  in the transcript; it used to sit in the status line until the turn ended.
- **No more repeated text or runs of blank lines on Windows consoles.** Lines were drawn as wide as the window,
  and the classic Windows console moves to the next line as soon as the last column is written, so each such line
  took two rows; every redraw then left a row of the previous frame behind. Nothing is drawn in the last column
  now. Command output and model text are also cleaned before they are drawn (escape codes removed, tabs to
  spaces, carriage returns resolved), since a tab or a cursor move from a progress bar threw Ink's line count off
  on any terminal.
- **Eleven new skills**: an IT admin toolkit (`it-admin`: read-only health snapshot scripts for Linux/macOS and
  Windows, and playbooks for slow systems, full disks, networks, services and logs, accounts, patching, a security
  check-up, backups, Docker and Proxmox), `debugging`, `pr-review`, `simplify`, `webapp-testing`,
  `frontend-design`, `documents` (PDF, Word, Excel, PowerPoint), `mcp-builder`, `init` (AGENTS.md),
  `resume-work` and `skill-creator`. Skills can now ship extra files that the agent reads only when a step needs
  them.
- **The agent can read earlier conversations**: the new `sessions` tool lists, searches and reads the saved
  sessions for this folder (or all of them), including the current one, so detail a compaction summary dropped is
  recoverable. `nexus -c` now shows the resumed conversation on screen, `/resume` lists conversations with their
  last request and takes an id, and listing them no longer reads every file in full.
- **No more repeated text, and no more slowdowns while a reply streams.** The live area under the transcript is
  capped below the window height (a taller frame left a copy of itself in scrollback on every redraw, many times a
  second: the repeated text, and a heavy load on the terminal). A long code block no longer makes streaming
  quadratic, the screen redraws at most 20 times a second, a resize or `/resume` reprints only the last 250
  entries, and Node warnings show as notices instead of tearing the screen. `/resume` and `/tree` after a long
  transcript no longer skip the start of the conversation they bring back.
- **Approvals show the exact command**, not only the description the model wrote for it (terminal, dashboard and
  Telegram), and fit small windows.
- The speed meter stays in the footer on narrow terminals: it now outlasts the effort, sandbox and browser labels
  when the line runs out of room (since the effort label was added it was dropped below about 80 columns).
- **`/login` and `/logout`**, after pi's: pick a provider, then give it an API key (masked) or an address
  (pre-filled, so swapping llama.cpp servers is one edit); add a server of your own; each is checked by listing its
  models before it is saved, then you pick one, and a model in use reconnects at once. `/logout` removes a saved key
  and, for a server you added, the server. `nexus setup` run again now lets you change a saved server that still
  answers instead of keeping it, and can re-point a server added earlier.
- **Reasoning effort**: `/effort` picks low, medium, high or xhigh (or the model's default) for every agent, and
  saves it; the footer shows it, the dashboard has a selector, and the Telegram bot has `/effort`. It is sent as
  `reasoning_effort` plus the chat template's `reasoning_effort` (llama.cpp, Ollama, vLLM, LM Studio; only the
  former to OpenAI) and as `output_config.effort` to Anthropic. A model that refuses `xhigh` is asked again at
  `high`, and one that takes no effort setting is asked without it, with a note instead of an error.
- **Renamed to NexusHarness** (it was Nacreframe), with the `nexus` command; `nacre` still works. Settings, API keys
  and sessions move to the new folders on first start; `NACRE_*` environment variables, `.nacreframe/` project
  folders and `NACREFRAME.md` are still read; the installer moves `~/.nacreframe` to `~/.nexusharness`, and an install
  updated with `/update` gets the `nexus` command added beside `nacre`. New black-and-blue look from the new logo
  across the terminal UI, dashboard, installer, setup wizard and terminal schemes; `◉` is the mark in text, and the
  welcome panel's mascot is Nex, a small agent robot.

- Agent loop with streaming, parallel read-only tools, steering, abort, session trees.
- **Compaction that cannot corrupt a conversation**: always on, at most 80% of the real context window, the chat is
  held while it runs, transactional and chunked, falls back to shorter tails, pauses instead of overflowing; dangling
  tool calls are repaired; tool results are capped.
- Providers: Anthropic and any OpenAI-compatible endpoint (llama.cpp, Ollama, LM Studio, Unsloth Studio, vLLM...).
  Context windows are detected from the server. No default model.
- **Telegram bot**: `nexus telegram` relays your messages to an agent and its replies, progress, approvals (buttons)
  and questions back. Only allowed users in private chats; the token lives in auth.json. `nexus setup` connects a
  bot, checks the token and finds your account by asking you to message it.
- **Built-in skills**: `python-env`, `security-review` and `pre-commit-review` ship with the harness (user and
  project skills of the same name replace them); `/skills` lists what is installed. The swarm's reviewer and
  security advisor are pointed at theirs.
- **`/context`**: shows the context window, where it came from, how much is used and where compaction starts.
  `/context 128k` sets it for the model in use and saves it (it then wins over what the server reports, which is
  still asked at every start); `/context auto` goes back to the server's figure. Also in the Telegram bot.
- **Tokens per second** in the terminal footer and the dashboard: live while a reply streams, then the reply's
  measured speed. The footer now fits narrow windows by dropping its least useful parts instead of running together.
- **No repeated text in the terminal**: a reply taller than the window used to leave copies of itself in the
  scrollback on every redraw. Each finished line of a reply is now printed as it arrives, and the live area (the
  unfinished part, the task list, running tools) always fits in the window.
- **Compaction no longer restarts finished work**: the summary is marked as background rather than a new request,
  separates what is done from what remains, is written knowing what happened after the part it compresses, and
  carries the current task list.
- **Task lists stay current**: the agent is reminded once if it finishes working while its list still shows open
  items, and the list survives compaction.
- **Replies can use the whole context**: by default each model call may write as much as fits in the context window
  after the prompt (`maxTokens: 0`), instead of a fixed 8192 tokens; long answers and long reasoning no longer get
  cut off early. Hosted APIs that cap output lower say so when they refuse, and the agent takes their figure and
  retries. Set `maxTokens` to a number to cap it.
- Approval modes `ask` / `edits` / `auto` / `plan` with rules; sandbox levels `off` / `guard` / `container`.
- Live browser control via Playwright with host policy and user take-over.
- Collaborative swarms in a shared channel with split-pane view; persistent, compacted, resumable like any session.
- Ink TUI with the Nexus theme; print / JSON / RPC modes.
- Self-hosted web dashboard (`nexus serve`): token auth, strict CSP, SSE streaming, approvals, context meter, swarm,
  live browser view; Docker and systemd deployment files.
- Extensions, skills, prompt templates, MCP client, `AGENTS.md`.
- `nexus models`, `nexus doctor`, `npm run live-check`.
- **One-command install** for Linux, macOS and WSL: `curl -fsSL .../install.sh | sh` checks Node/git/npm, builds into
  `~/.nexusharness`, links `nexus`, asks before touching your shell profile, updates by re-running, and `--uninstall`.
  It installs what is missing: a private, checksum-verified Node.js when none is usable, and git through your package
  manager if you agree. `nexus` is a launcher that picks that Node.js and repairs a damaged install on its own;
  `install.sh --repair` does the same by hand.
- **Fixes from a bug pass**: live reasoning is word-wrapped and grows line by line instead of sliding sideways in a
  single cut-off line (it looked like it was buffering); the dashboard streams it too, and the server sends only
  its tail. A teammate whose turns keep failing (model server down) pauses the team after three failures in a row
  instead of being re-woken forever when there is no message limit; failed turns and turns stopped at the
  tool-call limit are reported to the lead as such. Custom agents cannot be named `you`, `system` or `all`.
- **Swarm limits**: `/swarm custom` asks how many messages the agents may send each other before checking in with
  you, and how many tool calls one agent may make per turn, and saves both to your config (0 / "No limit" allowed).
  `/swarm limit [n|off]` changes them any time, also for a running team. The footer shows `messages 12/60` beside
  the context meter, amber near the limit and red when the team is waiting; the dashboard shows the same.
- **`/update`** and `nexus update [--check]`: check the installed branch for a newer version, show what changed, ask,
  update through the installer, and offer to restart straight into it, continuing the conversation. `--version` now
  reads `package.json`, so it always shows the installed version.
- **Thinking**: each agent's reasoning is kept. Hidden, it is one quiet line ("✻ planner thought for 8s"); ctrl+t or
  `/thinking` shows it in full, set off by a rule in the agent's colour, both in the transcript and live in the swarm
  panes. The dashboard shows it as a line that opens. Reasoning that local models write inline as `<think>...</think>`
  is separated from the answer. `showThinking: true` shows it by default.
- **Teams**: `/swarm quad` (architect, builder, reviewer, security advisor) joins `duo` and `trio`; `/swarm custom`
  builds a team of any size from a list of roles or roles you write, and can save it as `/swarm config`. Agents no
  longer add teammates unless `swarm.allowSpawn` is on, so `trio` stays three. Reviewers and the security advisor
  cannot edit files.
- **`/flush`** deletes old saved conversations and swarms: older than N days or everything, for this folder or every
  folder. It shows what it would delete and asks first; the current conversation and running swarm are always kept.
- **Swarm reporting lines**: only the lead talks to you; teammates report to the lead. Teammates lose `ask_user`,
  their messages to you are rerouted to the lead, a turn that ends without a message is delivered as a report (so
  small models no longer stall the team), plain-text `@mentions` from the lead are delivered, and every wake-up
  restates the agent's role.
- **Terminal UI**: a framed welcome panel with the mascot (a pearl in its shell) at launch; the screen is cleared and
  reprinted after a resize, which fixes ghost copies of the swarm panes when going fullscreen; swarm panes stay short
  enough to fit the window and give way to a one-line roster in small windows or while a dialog is open.
- **New look**: a black and deep-purple palette shared by the dashboard, terminal UI, installer, setup wizard and the
  bundled terminal schemes; a new logo (a pearl between two brackets, `[●]` in the terminal) replaces the diamond.
  The dashboard drops glows, gradient washes and floating cards for hairlines and surface steps, groups mode, sandbox
  and model into one control, shows keycaps on approvals, and opens on a list of your allowed folders. Newsreader is
  no longer bundled.
- **`nexus doctor --fix`** repairs broken or invalid settings, a missing API key, key-file permissions, missing folders, a
  missing or off-`PATH` launcher, a too-old Node.js and (after asking) a missing browser; plain `nexus doctor` offers it.
  The Node.js check now compares the minor version (22.18), not just the major.
- **`nexus setup`**: guided wizard (arrow-key menus; provider, API key checked before saving, local-server detection,
  model, approval mode, sandbox, browser) that saves nothing until confirmed and keeps unrelated settings. `--yes`
  mode with flags for scripts and CI. `nexus doctor` and `setup` share their system checks.
