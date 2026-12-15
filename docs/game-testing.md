# Seeing pages, playing games, and playtests

The browser tools read most pages as text (an accessibility snapshot with element refs). A game, or anything else
drawn on a canvas, has no text to read: its snapshot is empty. This page covers what the agent gets for those
pages, how it plays them in real time, and the playtests it writes to check a game after every change.

## Screenshots that come by themselves

After every browser action (open, click, type, key, scroll, wait), the agent gets the page as text and, when the
page is **drawn rather than written**, a screenshot as well. That means either of these:

- a canvas, video or embedded frame covers a quarter of the window or more; or
- the snapshot has next to nothing in it (a game drawn with plain `<div>`s, a page still empty).

Ordinary pages stay text only, so they don't cost image tokens. `browser_screenshot` still takes one on request.
Screenshots are at most 1280 pixels wide, in the page's CSS pixels.

**Page errors come with every action.** Each result lists what happened on the page since the last action:
uncaught errors (with the function, file and line), `console.error` messages, and files that failed to load (a 404
for a missing sprite). The same error repeated every frame is listed once, with a count. Paths are given as the
project names them.

**Clicking at a point.** `browser_click` takes `x`/`y` in the pixels of the latest screenshot, for clicks inside a
canvas, as well as an element `ref`.

**Held keys.** `browser_press_key` takes `hold_ms`. A game moves while a key is down, so a tap often moves it by a
single frame.

## Playing in real time: `browser_play`

Runs a list of timed steps while Chrome records the screen, then returns:

- a log of the steps with their times;
- the checks that failed;
- the page's errors during the play;
- **one image**: a grid of frames spread over the play (9 by default, up to 16), read left to right and top to
  bottom. Each frame is labelled underneath with its number, its time and the step that was running.

When a canvas fills most of the page, the frames show just the canvas, larger. A grid costs about as much as one
screenshot, and it shows motion: which way things moved, how far, what flickered, what fell through the floor.

| Step                                                        | Does                                                               |
| ----------------------------------------------------------- | ------------------------------------------------------------------ |
| `{"press": "Space", "times": 2}`                            | Taps a key                                                         |
| `{"hold": "ArrowRight", "ms": 800}`                         | Holds a key; `"hold": ["ArrowRight", "Space"]` holds several       |
| `{"wait": 500}`                                             | Waits, in milliseconds                                             |
| `{"click": [480, 300]}`                                     | Clicks at screenshot pixels; `button`, `double`                    |
| `{"move": [x, y]}`, `{"drag": [[x, y], [x, y]], "ms": 300}` | Moves or drags the mouse                                           |
| `{"type": "hello"}`                                         | Types text                                                         |
| `{"until": "game.ready", "ms": 5000}`                       | Waits until a JavaScript expression is true                        |
| `{"expect": "game.score === 1", "message": "…"}`            | Checks an expression; a failure is reported (and stops a playtest) |
| `{"screenshot": "after-jump"}`                              | Takes a full screenshot there                                      |

A play is at most 60 seconds of holds and waits. Each step does exactly one thing.

`browser_evaluate` runs JavaScript in the page and returns the value as JSON: a game's state, or a test hook it
exposes. The value is page data, marked as untrusted like everything else from the page.

## Playtests

A playtest is a check of the game written once, in a file named `*.playtest.json` anywhere in the project, and run
again after every change. A file holds one test, a list of them, or `{"tests": [...]}`:

```json
[
  {
    "name": "the wall stops the player",
    "url": "game/index.html?seed=1",
    "size": [1280, 720],
    "ready": "window.game?.ready",
    "steps": [
      { "hold": "ArrowRight", "ms": 3000 },
      { "expect": "game.player.x <= 930", "message": "the player stays on screen" }
    ]
  }
]
```

| Field         | Meaning                                                                                    |
| ------------- | ------------------------------------------------------------------------------------------ |
| `url`         | A page in the project (from the project folder; a query string is kept), or an http(s) URL |
| `size`        | The page's size in CSS pixels (default 1280×720)                                           |
| `ready`       | An expression that is true once the game can be played (waited for, up to `readyMs`, 10 s) |
| `steps`       | As `browser_play`'s; the test stops at the first failed `expect` or `until`                |
| `allowErrors` | Errors on the page fail the test unless this is `true`                                     |

**Every test gets a clean browser context** in a headless browser of its own: no storage, cookies or cache from
another test, an earlier run or your own browsing (a high score in `localStorage`, a login), and no window opens. A
failed test comes back with the grid of frames from its run.

### How they stay fast

A session runs the playtests dozens of times, so:

- **The browsers stay running between runs.** Starting Chrome takes seconds (more on an older laptop); a clean
  context takes milliseconds. They close after five idle minutes, and when NexusHarness exits.
- **Tests run side by side**, each in its own browser, when the machine has the cores: one at a time up to 3
  cores, two up to 7, three from 8. Set `browser.playtestWorkers` (or `--workers`) to choose. Holds and waits are
  real time and usually most of a run, so this is where most of the time goes. A game that moves in pixels per
  second gives the same results either way; one that moves a fixed amount per frame doesn't.
- **A passing test costs only its steps.** There's no screenshot when the page opens, and no final capture or
  frame grid unless the test fails. The recording is lighter (every second frame, at the grid's size).
- **A page that never gets ready fails fast.** When one test's `ready` check times out, the other tests on the same
  page with the same check fail at once with the same reason, instead of each waiting out its own timeout.
- **While fixing, rerun only what failed.** The `playtest` tool's `failed: true` runs just the tests that failed
  last time; `only: "jump"` runs the tests whose name contains the text. Run them all before calling the work
  done.

The report's first line says how long the run took and how much of that was the tests' own holds and waits. The
rest is loading pages and the harness: `Playtests: all 12 passed (14.2s; the tests' own holds and waits: 11.0s;
up to 2 at a time)`.

There are three ways to run them:

- the agent's `playtest` tool: the report, plus the frames of up to two failed tests;
- `nexus playtest [files or folders…] [--only name] [--workers n]` from a shell. Exit code 0 means all passed, 1
  means one failed, 2 means none were found. Frames from failed tests are saved to the screenshots folder, with
  their paths printed;
- as a **`/goal` gate**: `/goal gate add nexus playtest`. A goal can't count as met while a playtest fails.

## Video clips

`video_frames` shows a video file (mp4, webm, mov, mkv, gif…) as one grid of frames spread over it, or over
`from`–`to` seconds, with each frame's time listed. It needs ffmpeg: `sudo apt install ffmpeg`, `brew install
ffmpeg`, or `winget install Gyan.FFmpeg`. To watch something playing in a page, use `browser_play` with a `wait`.

## Older screenshots

Every screenshot and grid stays in the conversation at first. Once there are more than eight, the older ones are
replaced with a line saying a screenshot was there, keeping the three newest. This happens in batches of six rather
than one at a time. Removing an image changes the conversation before it, which makes a local server read the rest
again, so batching means that happens once every six screenshots, not with each one.

## The `game-dev` skill

A short skill teaches the method:

- make the game testable (a `window.game` state hook, a fixed time step, seedable randomness);
- the loop of change, playtest, play and fix;
- holding keys rather than tapping them;
- reading the frames for the bugs that matter;
- turning every bug found into a playtest.

It loads when the agent works on a game.
