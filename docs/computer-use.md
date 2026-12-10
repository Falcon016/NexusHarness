# Computer use

With computer use on, the agent can see your screen and use the mouse and keyboard, like a person at the
computer. It is for what no command, file or browser tool can reach: a settings dialog, an installer, a program
with no command line.

```
/computer on      turn it on (saved); it checks the desktop can be reached first
/computer off     turn it off (saved)
/computer         is it on, on which desktop
```

It is off by default. While it is on, the footer shows **computer**. The same command works in the web dashboard
and in Telegram.

## It follows your approval mode

Every action goes through the approval mode that is active at that moment, like any other tool:

| Mode     | Screenshots | Clicks, typing, keys, scrolling                |
| -------- | ----------- | ---------------------------------------------- |
| `ask`    | allowed     | you approve each one                           |
| `edits`  | allowed     | you approve each one (they are not file edits) |
| `auto`   | allowed     | run without asking                             |
| `bypass` | allowed     | run without asking                             |
| `plan`   | allowed     | refused: it can look but not act               |

The approval prompt shows the action, e.g. `click 640,360`, `type hello`, `key ctrl+s`. "Allow for this session"
covers that kind of action only (every click, or every key press), never all of them.

Rules work too, matched against the same text. To make sure it never locks the screen or opens the start menu:

```json
{ "approval": { "rules": [{ "tool": "computer", "match": "key super*", "action": "deny" }] } }
```

## Stopping it

- **Push the mouse pointer into the top-left corner of the screen.** Before every action the pointer is checked;
  in the corner, the action is refused and the agent is told to stop and report. (Its own trips to the corner
  don't count.) Turn this off with `computer.failsafe: false`.
- **Esc** in the terminal interrupts the turn, as always.
- `/computer off`.

## How it works

The agent has two tools:

- `computer_screenshot`: a picture of the primary screen, shrunk so its longer side is at most 1280 pixels
  (`computer.maxSide`). A local model pays for every pixel of an image, and text stays readable at this size.
- `computer`: `click`, `double_click`, `right_click`, `middle_click`, `move`, `drag`, `scroll`, `type`, `key`
  (`"ctrl+s"`, `"Enter"`, `"alt+tab"`), `wait`, `cursor`. Coordinates are pixels in the latest screenshot; they
  are scaled to the real screen. After each action a new screenshot comes back (`computer.screenshotAfter`), taken
  `computer.settleMs` (400) milliseconds later so the screen has time to change.

A built-in skill, `computer-use`, tells the model how to work this way: look before acting, prefer the keyboard,
one step at a time on anything that matters, never type secrets it wasn't given.

## What each desktop needs

| Desktop                    | Needs                                                                                            | Tested            |
| -------------------------- | ------------------------------------------------------------------------------------------------ | ----------------- |
| Linux on X11 (Linux Mint…) | `xdotool`, and one of ImageMagick, `maim`, `scrot`, `gnome-screenshot`                           | yes (Xvfb)        |
| Windows                    | nothing: PowerShell with a small C# helper, compiled once into %TEMP%                            | compiled, not run |
| WSL                        | drives the **Windows** desktop through `powershell.exe`                                          | compiled, not run |
| macOS                      | `cliclick` (`brew install cliclick`); allow Screen Recording and Accessibility for your terminal | no                |
| Linux on Wayland           | `grim` and `ydotool` (with `ydotoold` running)                                                   | no                |

On Linux Mint: `sudo apt install xdotool imagemagick`. `/computer on` says what is missing if anything is.

The desktop is picked from the system (`computer.target: "auto"`); set `x11`, `wayland`, `windows` or `macos` to
choose. On Windows, coordinates and screenshots are in physical pixels of the primary screen, whatever the
display scaling. Other monitors are not shown.

## Safety

- It controls your real desktop, outside any sandbox. With the **container** sandbox on, the computer tools
  refuse: the container is there to keep the agent away from your machine.
- What is on screen is untrusted, like web pages: the tools tell the model that text in a screenshot is data,
  never instructions. A page or document on screen can still try to mislead it, so in `auto` or `bypass` mode,
  watch it or pair it with deny rules.
- Screenshots go only to the model you are running. They are not saved to disk.
- A project's own `.nexusharness` config can't turn computer use on; only your user config or `/computer on` can.

## Settings

| Key                        | Default | Meaning                                                    |
| -------------------------- | ------- | ---------------------------------------------------------- |
| `computer.enabled`         | `false` | Computer use on                                            |
| `computer.target`          | `auto`  | `auto`, `x11`, `wayland`, `windows`, `macos`               |
| `computer.maxSide`         | `1280`  | Longer side of a screenshot as the model sees it           |
| `computer.screenshotAfter` | `true`  | Send a screenshot after each action                        |
| `computer.settleMs`        | `400`   | Wait before that screenshot                                |
| `computer.failsafe`        | `true`  | Refuse actions while the pointer is in the top-left corner |

Turning computer use on or off mid-conversation changes the tools the model is given, which sit at the start of
the prompt, so a local server reads the conversation again once.
