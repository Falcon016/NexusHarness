<p align="center">
  <img src="assets/banner.jpg" alt="NexusHarness: the agent orchestration platform" width="860">
</p>

<p align="center">
  A terminal-native AI agent harness with layered sandboxing, approval modes, live browser control,
  agent swarms that talk to each other, and a self-hosted web dashboard.
</p>

<p align="center">
  <img alt="License" src="https://img.shields.io/badge/license-MIT-2f7bff">
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A522.18-5cc8ff">
  <img alt="Platforms" src="https://img.shields.io/badge/Linux%20%C2%B7%20macOS%20%C2%B7%20Windows-8fb8ff">
</p>

---

NexusHarness is a coding-agent harness in the spirit of [pi](https://pi.dev) (small core, extensible, session trees,
steering) with the day-to-day features of Claude Code (approvals, plan mode, diffs, MCP, skills, sub-agents). It runs
against Anthropic, OpenAI-compatible endpoints, and local models (llama.cpp, Ollama, LM Studio, Unsloth Studio, vLLM...).
It has **no default model**: you pick one, and the harness reads that model's real context window from the server.

## Highlights

- **Compaction that cannot corrupt a conversation.** Always on, triggers at 80% of the _real_ context window, and
  holds the chat (nothing is sent to the model) until the summary is done. It is transactional: the session is only
  touched if a valid summary was produced, the full history stays in the append-only session file, and if compaction
  fails or cannot free enough room the chat pauses with everything intact rather than sending an oversized request.
  Messages you type meanwhile are queued, not lost. [Details](docs/compaction.md).
- **Telegram.** `nexus telegram` runs a private bot so you can hand the agent tasks from your phone, with approvals as
  buttons. `nexus setup` connects it and finds your account for you. [Details](docs/telegram.md).
- **Built to help local models get it right.** A failed edit says why it didn't match and shows the real text. A file
  that no longer parses after an edit is reported at once, with the line. Long files come in pages, and long command
  output keeps its first error. An empty reply, a step announced but not done, or a dropped connection no longer
  ends the work. [Details](docs/tool-feedback.md).
- **Built-in skills**, loaded only when a task needs them (`/skills` lists them): an IT admin toolkit (health
  snapshot scripts and playbooks for slow machines, full disks, networks, services, accounts, patching, security,
  backups, Docker and Proxmox), building large features in slices, writing tests, debugging, PR and pre-commit reviews, security review, simplifying recent changes,
  web app testing, frontend design, office documents and PDFs, MCP servers, Python environments, writing
  `AGENTS.md`, picking up earlier work, guarding against prompt injection while browsing, and writing new
  skills.
- **It remembers earlier conversations.** Every session is saved, and the agent can list, search and read them with
  its `sessions` tool: "what did we do yesterday" or a detail a compaction summary dropped is a lookup, not a guess.
  `nexus -c` and `/resume` bring one back on screen.
- **Web dashboard you can self-host.** `nexus serve` gives you the whole harness in a browser: sessions, streaming
  chat, approvals, a context meter with the compaction line, swarm roster, live browser view. Token login, loopback by
  default, strict CSP, no external requests. [Details](docs/web.md).
- **Five approval modes.** `ask`, `edits`, `auto`, `plan` and `bypass` — switch live with <kbd>Shift</kbd>+<kbd>Tab</kbd>.
  Per-tool allow/ask/deny rules on top. A hard blocklist (`rm -rf /`, `rm -rf ~`, fork bombs) applies in every mode,
  and escalations (`sudo`, `git push`, `curl | sh`, `npm publish`...) require a human in every mode but `bypass`,
  which never asks: it may clean up with `rm -rf`, and formats a disk only if you asked for that or the task needs it.
- **Layered sandbox.** `off`, `guard` (file tools confined to the workspace, symlink-safe, deny-globs for `.env` / keys,
  secrets scrubbed from the environment of every command) and `container` (every command runs in a throw-away Docker
  container: no host env, no network by default, capabilities dropped, resource-limited).
- **Live browser control.** The agent drives a real Chrome, Edge or Chromium window through Playwright, using whichever
  is installed, or a headless browser of its own, downloaded once when there is none (WSL, servers). You watch every
  step and can take over with `/browser takeover`. Pages are read as accessibility
  snapshots with element refs; everything from the page is wrapped as untrusted data; host allow/block lists are
  enforced on _every_ navigation, including link clicks. Pages the agent builds in the project open from a private
  local address (`browser_navigate("index.html")`), with their scripts and WebGL working. Pages drawn on a canvas
  come with a screenshot on every action, every action reports the page's errors, and `browser_play` plays a game in
  real time (held keys, clicks at a point) and returns the recording as one grid of frames.
- **Game development it can check on its own.** Playtests (`*.playtest.json`) open the game, play timed steps and
  check its state; `nexus playtest` runs them as a `/goal` gate, and a failed one comes back with frames of what
  went wrong. `video_frames` looks at video clips. For detail, screenshots zoom into a region, draw a coordinate
  grid, or compare before and after; `browser_resize` matches your window and screen density; and an image path
  in your message (`@shot.png`, or one dragged into the terminal) is attached so the model sees what you see.
  The `game-dev` skill has the method.
  [Details](docs/game-testing.md).
- **Collaborative swarms that behave like normal sessions.** `/swarm trio` starts several agents in one shared channel.
  They message each other, hand off work and share notes; you watch live and can interject (`@builder use the new API`).
  Each member has its own persistent conversation with the same compaction and resume as the main agent, and a whole
  swarm resumes with `/swarm resume`. [Details](docs/swarm.md).
- **Reasoning where it pays (on by default).** Planning, errors and being stuck get a large reasoning budget;
  routine steps a small one. A step that runs past its budget is wrapped up: the model gets its own conclusions
  back and acts on them. The harness reads each model's chat template to switch reasoning off the right way (Qwen,
  DeepSeek, GLM, gpt-oss…) and checks the switch keeps the server's cache. Sampling can be set per model.
  [Details](docs/reasoning.md).
- **Learning from tool calls (`/lessons on`).** When a tool call fails and the model fixes it, the model writes a
  one-line lesson. The lesson comes back the next time that failure happens, or up front in later sessions within a
  small token budget. Long tasks that went well can be saved as skills. The harness keeps only the lessons that
  actually help. No training; on by default (`/lessons off` turns it off). [Details](docs/learning.md).
- **Computer use (`/computer on`).** The agent sees the screen and works the mouse and keyboard of your real
  desktop (Linux X11, Windows, WSL, macOS), for what no command or browser tool can reach. Every action follows
  the approval mode; push the pointer into the top-left corner to stop it. Off by default.
  [Details](docs/computer-use.md).
- **Goals (`/goal`).** Give the agent a condition (`/goal the tests pass and the build succeeds`) and it keeps
  working, turn after turn, until a check says it holds; each time it is not, the reason goes back to the agent.
  Shell commands can be set as gates that must pass first. When the goal looks met, the model checks the diff once
  more in a session of its own (no conversation, no reasoning); work it finds missing goes to a fresh session, at
  most twice. No turn limit; a model that stops using tools is nudged to act; it pauses on Esc or an error.
  [Details](docs/goal.md).
- **Sentry mode (`/sentry`).** A defensive mode: it watches this machine and your LAN for the changes an intruder
  makes (new accounts, SSH keys, setuid programs, listening ports, startup items, password guessing), has a sentry
  agent look into them, and puts up narrow, reversible shields. It blocks an attacking outside address or
  quarantines a dropped file on its own; everything else asks you. Every action goes on a signed ledger, and alerts
  reach the terminal, the dashboard and Telegram. Off until you turn it on. [Details](docs/sentry.md).
- **Several machines as one (the mesh).** Point the harness at the model servers on your other machines and it uses
  them together: parallel `task`s on the best free machine, small fast models for easy work and big ones for hard
  work, a stronger model when something gets stuck, and another machine when one goes down. `nexus node` reports each
  machine's GPU, RAM and CPU (read-only, signed). Local only; off until you turn it on. [Details](docs/mesh.md).
- **Session trees.** Sessions are append-only JSONL trees. `/tree` rewinds to any earlier message and branches without
  losing the original.
- **Extensible.** TypeScript extensions (tools, slash commands, before/after-tool hooks), skills (`SKILL.md`), prompt
  templates, an MCP client, `AGENTS.md` project instructions.
- **Scriptable.** `nexus -p "..."` for pipelines, `--mode json` for event streams, `--mode rpc` for embedding.
- **Safe by default.** Secrets are redacted from tool output before the model or the session log sees them; project
  config from a cloned repo can only _tighten_ policy until you run `nexus trust`.

## Install

On Linux, macOS or WSL, one command installs NexusHarness and walks you through setup:

```bash
curl -fsSL https://raw.githubusercontent.com/Falcon016/NexusHarness/main/install.sh | sh
```

It sets up what NexusHarness needs: if Node.js 22.18+ is missing it downloads a private, checksum-verified copy (no
`sudo`), and if git is missing it offers to install it with your package manager. Everything lives under
`~/.nexusharness`, `nexus` goes into `~/.local/bin`, and it asks before it edits your shell profile. Run it again to
update; add `-s -- --uninstall` after `sh` to remove it. Options, troubleshooting and a Windows recipe:
[docs/install.md](docs/install.md).

<details>
<summary>Install by hand (any OS, including native Windows)</summary>

```bash
git clone https://github.com/Falcon016/NexusHarness.git nexusharness
cd nexusharness
npm ci
npm run build
npm link          # puts `nexus` on your PATH
nexus setup       # guided setup
```

</details>

## Set up

```bash
nexus setup       # provider, API key, model and safety, in about a minute
nexus doctor      # checks your environment any time
nexus doctor --fix  # ...and repairs what it can: settings, keys, permissions, PATH, the install itself
```

The wizard uses arrow-key menus, checks your API key with the provider before saving it, finds local model servers
(Ollama, LM Studio, llama.cpp) that are already running, and writes nothing until you confirm. For scripts and CI:
`nexus setup --yes --provider anthropic --key-stdin --model <model>` ([all options](docs/install.md#the-setup-wizard)).

## First run

```bash
cd your-project
nexus                                       # no -m: the UI opens a model picker if you skipped it in setup
nexus models                                # what your providers offer right now, with context windows
nexus -m llamacpp/<model>                   # a local llama.cpp server (see below for non-default ports)
nexus auth set anthropic && nexus -m anthropic/<model>
```

Inside the UI: type a request, <kbd>Enter</kbd> to send, `\`+<kbd>Enter</kbd> or <kbd>Ctrl</kbd>+<kbd>J</kbd> for a
newline, <kbd>Esc</kbd> to interrupt, `/` for commands. Typing while the agent works _steers_ it mid-run.

### Local servers

Built-in provider names: `anthropic`, `openai`, `ollama` (`:11434`), `lmstudio` (`:1234`), `llamacpp` (`:8080`).
`/login` in the UI points one at another address (pre-filled with the current one), adds a server of your own, or
takes an API key, and checks it before saving. Or set it in your config, e.g. a llama.cpp server on port 11434:

```json
{ "providers": { "llamacpp": { "baseUrl": "http://127.0.0.1:11434/v1" } } }
```

Context windows are detected from the server (llama.cpp router/`/props`, LM Studio, Ollama `/api/ps`). If a server does
not report one, 32,768 tokens is assumed and you are told; set `"contextWindows": { "<provider>/<model>": 100000 }`.

| Command                                                         | What it does                                                                                          |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `/model [provider/model]`                                       | Pick a model (lists what your providers offer); saved for next time                                   |
| `/login [provider]` · `/logout [provider]`                      | Swap a server address or add one; save or remove an API key                                           |
| `/mode [ask\|edits\|auto\|plan\|bypass]`                        | Approval mode                                                                                         |
| `/sandbox [off\|guard\|container]`                              | Sandbox level                                                                                         |
| `/swarm duo\|trio\|quad\|custom`                                | Start a team (2, 3 or 4 agents, or one you put together)                                              |
| `/nodes`                                                        | The machines on the mesh: up or down, GPUs, models, how busy                                          |
| `/swarm limit [n\|off]`                                         | How long a team may work before checking in (saved to your config)                                    |
| `/swarm config\|resume\|stop\|panes`                            | Your saved team; resume or stop a team; toggle split panes                                            |
| `/computer [status\|on\|off]`                                   | Let the agent see the screen and use the mouse and keyboard ([computer-use.md](docs/computer-use.md)) |
| `/browser [status\|on\|off\|takeover\|release\|close\|install]` | Live browser control; `on`/`off` add or remove the browser tools                                      |
| `/tree` · `/resume [id]` · `/clear`                             | Branch from an earlier message · resume · start fresh                                                 |
| `/flush [all\|<days>] [everywhere]`                             | Delete old saved conversations and swarms (asks first)                                                |
| `/thinking [on\|off]` (ctrl+t)                                  | Show or hide each agent's reasoning                                                                   |
| `/update`                                                       | Update NexusHarness (also `nexus update` in a shell)                                                  |
| `/goal [<condition>\|pause\|resume\|clear\|gate add <cmd>]`     | Keep working until a condition holds ([goal.md](docs/goal.md))                                        |
| `/compact [focus]`                                              | Summarise older context now (it also happens by itself)                                               |
| `/reload`                                                       | Read `AGENTS.md` and other instruction files again                                                    |
| `/skills` · `/tools` · `/mcp`                                   | Inspect what is loaded                                                                                |
| `/export [file]`                                                | Save the conversation as Markdown                                                                     |
| `/trust`                                                        | Trust this project's `.nexusharness` config                                                           |

### Web dashboard

```bash
nexus serve                                  # http://127.0.0.1:7437 — prints a sign-in link with your token
nexus serve --host 0.0.0.0 --allow-host nexus.lan --root ~/projects   # on a homelab, behind TLS
```

Docker and systemd files for homelab use are in [deploy/](deploy/). See [docs/web.md](docs/web.md).

### Try a model before choosing it

```bash
npm run live-check -- llamacpp/<model> 8192     # replies? uses tools? survives forced compaction and still remembers?
```

## Approval modes

| Mode     | Reads | File edits | Commands / network / browser actions | Notes                                                                                   |
| -------- | :---: | :--------: | :----------------------------------: | --------------------------------------------------------------------------------------- |
| `ask`    |   ✓   |    asks    |                 asks                 | Read-only shell commands (`git status`) run                                             |
| `edits`  |   ✓   |     ✓      |                 asks                 |                                                                                         |
| `auto`   |   ✓   |     ✓      |                  ✓                   | Blocklist + escalations still apply                                                     |
| `plan`   |   ✓   |  refused   |               refused                | The agent can only investigate and plan                                                 |
| `bypass` |   ✓   |     ✓      |                  ✓                   | Never asks; blocklist + `deny` rules still apply ([more](docs/security.md#bypass-mode)) |

Rules refine any mode (`deny` beats `ask` beats `allow`):

```json
{
  "approval": {
    "rules": [
      { "tool": "bash", "match": "npm test*", "action": "allow" },
      { "tool": "write", "match": "**/*.lock", "action": "deny" }
    ]
  }
}
```

Choosing **"Yes, and don't ask again"** in a prompt grants that action for the session only.

## Sandbox levels

| Level       | File tools                                  | `bash`                                                | Use it when                      |
| ----------- | ------------------------------------------- | ----------------------------------------------------- | -------------------------------- |
| `off`       | unrestricted                                | host shell, full environment                          | you fully trust the task         |
| `guard`     | confined to the workspace, deny-globs apply | host shell, secrets scrubbed from env                 | everyday use (default)           |
| `container` | confined to the workspace                   | Docker: no host env, no network, caps dropped, limits | untrusted repos, unattended runs |

> **`guard` is policy, not a security boundary for shell commands.** A command the agent runs can still reach
> anything _you_ can. Use `container` when that matters. See [docs/security.md](docs/security.md).

## Swarms

```text
> /swarm trio
 ● Swarm "trio" is up: architect, builder, reviewer.
> add rate limiting to the API and cover it with tests

architect → builder   Add a token bucket in src/limiter.ts; keep it dependency-free.
builder   → architect Done, 6 tests passing. @reviewer please check edge cases around clock skew.
reviewer  → builder   Two issues: refill uses Date.now() (not monotonic) and there's no test for burst=0.
```

Unaddressed messages go to the lead (first agent); `@name` addresses anyone. Agents share one workspace, with per-file
locks and read-before-edit checks so two agents cannot silently overwrite each other. Define your own teams under
`swarm.agents` (see [examples/config.json](examples/config.json)).

## Configuration

Layered: built-in defaults → user config → project `.nexusharness/config.json` → environment → flags. Paths follow each
OS's conventions (`nexus doctor` prints them). Annotated example: [examples/config.json](examples/config.json).
Reference: [docs/configuration.md](docs/configuration.md).

API keys come from the environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, ...), `/login` or `nexus auth set`. They are never
read from project config and never written to the repository.

## Extending

```ts
// ~/.config/nexusharness/extensions/protect-lockfiles.ts   (Node ≥ 22.18 runs TypeScript directly)
import type { ExtensionApi } from 'nexusharness/extensions';

export default function (api: ExtensionApi) {
  api.onBeforeTool(async ({ name, input }) => {
    if (name === 'write' && String(input.path).endsWith('package-lock.json'))
      return { block: 'Managed by npm.' };
  });
}
```

Skills live in `<config>/skills/<name>/SKILL.md`; prompt templates in `<config>/prompts/*.md` become slash commands; MCP
servers go under `mcpServers`. Examples are in [examples/](examples/). Extensions run with your full privileges — only
install code you trust.

## Terminal theme

<img src="assets/logo.png" alt="The NexusHarness logo: an N whose diagonal links glowing nodes, inside a ring of nodes" width="140" align="right">

The terminal UI and the dashboard share one palette, taken from the logo: black, electric blue, a cyan accent,
cool white text, and a few status colours (amber for "asks first", teal for edits, pink for auto, sky blue for plan, red for bypass).
Blue marks what you can act on, what is selected, and what is running. In the terminal the logo is `◉`, a glowing node
in its ring, and the welcome panel has Nex, a small agent robot in pixel art. The terminal's own background is left
alone; matching black-and-blue schemes for Windows Terminal, Ghostty and Alacritty are in
[assets/terminal-themes](assets/terminal-themes). The dashboard bundles IBM Plex Sans and JetBrains
Mono (both SIL OFL). `NO_COLOR=1` switches the terminal UI to monochrome.

## Development

```bash
npm run dev          # run the terminal UI from source
npm run check        # typecheck + lint + tests + secret scan
npm run mock         # fake OpenAI-compatible model on :11499 for trying the UI offline
npm run live-check   # exercise a real model (see above)
```

Architecture notes: [docs/architecture.md](docs/architecture.md). Contributions: [CONTRIBUTING.md](CONTRIBUTING.md).
Security policy: [SECURITY.md](SECURITY.md). Project state and next steps: [docs/HANDOFF.md](docs/HANDOFF.md).

## License

[MIT](LICENSE)
