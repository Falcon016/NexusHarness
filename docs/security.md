# Security model

NexusHarness lets a language model read files, run commands and drive a browser on your machine. This page states
what it defends against, how, and — just as important — what it does **not** defend against.

## Threats

| Threat                                                                    | Mitigation                                                                                                                                                                                       |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The model makes a mistake (deletes files, force-pushes)                   | Approval modes; hard blocklist; escalations always ask; read-before-edit; diffs shown before writes; an approval shows the exact command, not only the description the model gave it             |
| **Prompt injection** from web pages, fetched URLs, MCP output, repo files | Untrusted-content envelope + system prompt rule; browser/fetch/MCP results are always wrapped; risky tools still need approval                                                                   |
| Someone else messages your Telegram bot                                   | Only `telegram.allowedUsers`, only private chats; strangers get their id once and nothing else; the list is read from the user config only, never a project's                                    |
| A cloned repo ships config that auto-approves or runs code                | Project config is _restricted_ until `nexus trust`: only deny/ask rules, extra deny-paths, host blocks are honoured; project skills, extensions, prompts and `SYSTEM.md` are not loaded          |
| Secrets leak to the model provider or the session log                     | Output redaction (token shapes + secret-named env values); child processes get a scrubbed environment; `.env`, `*.pem`, SSH keys are deny-listed by default                                      |
| Agent reads/writes outside the project                                    | `guard`: realpath-resolved path confinement (symlinks/junctions can't escape), Windows device/ADS paths rejected                                                                                 |
| SSRF via `web_fetch` (cloud metadata, localhost services)                 | Private, loopback, link-local and metadata addresses are refused, also when written as IPv6 (mapped, NAT64, 6to4), re-checked on every redirect                                                  |
| Browser navigates somewhere it shouldn't                                  | Scheme allow-list (http/https), metadata addresses blocked, `allowedHosts`/`blockedHosts` enforced at the network layer on every document request                                                |
| Two agents corrupt each other's edits                                     | Per-file async locks, atomic writes, mtime checks that refuse stale edits                                                                                                                        |
| Runaway agent loops / chatter                                             | Iteration cap per turn; swarm message budget that only a human message resets                                                                                                                    |
| Saved conversations replay an old injection or leak a secret              | The `sessions` tool is read-only, only reads NexusHarness's own session files (ids are matched against the listing, never used as paths), redacts secrets and wraps what it returns as untrusted |
| A skill's extra files reach outside its folder                            | The skill tool reads only files inside that skill's folder: `..`, absolute paths and symlinks out are refused                                                                                    |

## What `guard` is — and isn't

`guard` confines the agent's **file tools** and removes secrets from the **environment** of shell commands. It does
not sandbox the shell: a `bash` command can `curl` your data somewhere or read `~/.ssh` if you approve it. In `ask`
and `edits` modes you see every such command first; in `auto` mode you do not. If you want auto-approval for
untrusted work, use `--sandbox container`.

## Commands that run without asking

In `ask` and `edits` mode, commands that only read (`ls`, `grep`, `git log`, `cat a | sort`) run without a question. The
command is split into words the way the shell does it, and every program must be on a short list, without the options
that make it write a file or start another program (`rg --pre`, `sort -o`, `find -exec`, `git branch <name>`).
Substitution, redirection to a file, groups and anything else the check doesn't fully understand is asked about.

## Secrets in files

Secrets in tool output reach the model as `[REDACTED]`. A `write` or `edit` that would put that text where the file has a
real secret is refused, so a key can't be lost that way.

Long command output is saved, already redacted, to `<temp>/nexusharness/output/` (folder `0700`, files `0600`, the newest
20 kept).

## Bypass mode

`bypass` asks for nothing. Escalations that `auto` still stops for (`sudo`, `git push`, `curl | sh`, `npm publish`),
`ask` rules and a sentry shield's own request for approval all run at once.

- **Recursive deletes run**, including `rm -rf *`, so the agent can clean up after itself. Deleting the filesystem
  root, the home folder or a drive root (`rm -rf /`, `rm -rf ~`, `rm -rf $HOME`) is never cleanup and stays blocked.
- **Disk formatting** (`mkfs`, `dd` or `>` onto a disk device, `wipefs`, `parted … mklabel`, `sgdisk --zap`,
  `format D:`, `Format-Volume`, `Clear-Disk`, `diskpart`, `diskutil eraseDisk`) is blocked in every other mode. In
  bypass it runs, without asking you, when either is true: one of your messages (or the `/goal`) asks for a disk to be
  formatted, wiped or partitioned; or, if none does, a separate check (the model, asked on the conversation with no
  tools and no reasoning) finds the task cannot be done without it. An unclear answer is a no, and the agent is told
  to do the task another way.
- **Still refused:** the fork bomb and root/home deletes above, and your `deny` rules.

The sandbox is unchanged: `guard` still confines the file tools, and `container` still holds commands in the
container. Bypass is part of the <kbd>Shift</kbd>+<kbd>Tab</kbd> cycle (ask → edits → auto → plan → bypass) and shows
in red; `/mode bypass`, `--approval bypass` and `approval.mode` set it too. With the sandbox `off` it runs anything
the model writes with your full privileges: pair it with `container` for work you do not watch.

## Computer use

`/computer on` lets the agent see the screen and use the mouse and keyboard of the real desktop, outside any
sandbox. Each action goes through the approval mode (asked in `ask` and `edits`, refused in `plan`, run in `auto`
and `bypass`). With the `container` sandbox the computer tools refuse. Screen content is untrusted input, like a
web page. The user can stop it by pushing the pointer into the top-left corner. Only the user config or the command
can turn it on, never a project's config. See [computer-use.md](computer-use.md).

## Conversation integrity

Compaction is always on, triggers at 80% of the context window, and holds the chat until a transactional summary is
committed; a failure pauses the chat instead of sending an oversized request (see [compaction.md](compaction.md)).
Tool results are capped to a slice of the window, tool calls left dangling by a crash are closed before the next request,
and session files are append-only, so no operation can silently truncate or corrupt a conversation.

## Web dashboard

`nexus serve` adds an HTTP surface. It listens on loopback by default, refuses a network address without a login token,
compares tokens in constant time, rate-limits failed logins, uses `HttpOnly` + `SameSite=Strict` cookies, requires an
`X-Nexus` header and a matching `Origin` on every state-changing call (CSRF), checks the `Host` header (DNS rebinding),
sends a strict CSP, only opens folders inside configured `--root`s, validates every id from the client so no file path
reaches the file system, and renders model output with DOM text nodes only. Details and deployment advice (TLS reverse
proxy or VPN) are in [web.md](web.md). A signed-in user can make the agent run commands as the server's user: treat the
token like an SSH key.

## Container sandbox

Each command runs `docker|podman run --rm` with: no host environment variables, `--cap-drop ALL`,
`no-new-privileges`, PID/memory/CPU limits, `--network none` unless enabled, only the project directory bind-mounted at
`/workspace`, and the invoking user's uid/gid on POSIX. A timeout or Ctrl-C also `kill`s the named container. Note that
the project directory is writable by the container — that is what makes edits visible to you.

## Local pages in the browser

The browser never opens `file://` URLs: a local page could link to any file on the disk, where the host checks don't
apply. A page in the project, like `browser_navigate("index.html")`, is instead served from `127.0.0.1` on a random
port under a random path prefix, only while the browser is open. Every request is checked against the sandbox's read
rules, so `denyPaths` such as `.env` still apply, and nothing outside the project folder is served. Only GET and HEAD
are answered, and files are never cached.

Page errors reported to the agent (uncaught errors, console errors, failed loads) and values from
`browser_evaluate` are page content, wrapped as untrusted data like snapshots. `browser_evaluate` and `browser_play`
are browser actions: they follow the approval mode as clicks do. Playtests run in a separate headless browser with
a fresh, temporary profile, so they never see your browser profile's logins.

Screenshots from `browser_screenshot` are also saved to `<temp>/nexusharness/screenshots/`. The folder is created
readable only by you (`0700`, files `0600`), because the temporary folder is shared on a multi-user machine. It keeps
the newest 50.

## Browser profile

Browser control uses a persistent profile under the app data directory so logins survive. Anything you sign into in
that window is available to the agent while it has control. Use `/browser takeover` before entering credentials, or run
with `browser.headless = true` and a clean profile for unattended work. The agent is instructed never to type secrets
it was not explicitly given, but that is a model behaviour, not a technical barrier.

## Extensions and MCP servers

Extensions are arbitrary code with your privileges. MCP servers are separate processes (stdio) or remote services; their
tools are treated as `exec`-risk (approval required) unless they declare `readOnlyHint`, and stdio servers receive only a
minimal environment plus the variables you list. Neither is loaded from an untrusted project directory.

## Credentials

Keys come from environment variables or `nexus auth set` (stored in `auth.json`, mode `0600` on POSIX; on Windows it
inherits the permissions of your profile directory). Nothing in this repository holds credentials; `npm run scan-secrets`
and CI scan the tree and git history for credential shapes.

## Reporting a vulnerability

See [SECURITY.md](../SECURITY.md).

## The mesh

With the mesh on ([mesh.md](mesh.md)), only model requests go to other machines; tools, files, approvals and the sandbox stay on the machine running `nexus`. Without a `mesh.nodes` list, only servers on this machine or private network addresses are used, never a cloud API. Machines marked `sensitive: false` only get tasks the agent marks as involving nothing private. `nexus node` is read-only (it answers one request with hardware numbers and cannot run anything), and both its requests and replies are signed with HMAC-SHA256 using a per-machine pairing key. A timestamp check refuses requests older than a minute, so a captured request cannot be replayed later.

## Sentry mode

Sentry ([sentry.md](sentry.md)) is off until `/sentry`. Its checks are read-only and run fixed programs with fixed arguments, never a shell or text the model wrote. The sentry agent can run read-only commands only; any other change it attempts is refused, except a shield. Shields are narrow and reversible: an automatic one is limited to blocking an outside address (with a timeout, in sentry's own nftables table) or quarantining a file the user can move. Every other shield, and lifting any shield, asks the user every time, in every approval mode, with no "don't ask again". Sentry never blocks this machine, model servers or mesh nodes, never moves system files, never stops essential services, never locks root or the user, and never deletes anything. Root actions use `sudo -n`, so a password prompt is never waited on. Device discovery is limited to private networks of /22 or smaller, and is a ping sweep only. Every action goes on an HMAC-chained ledger, which shows edits but cannot stop root from rewriting it.
