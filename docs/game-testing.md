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

## Seeing detail: zoom, grid, before and after

A vision model looks at a whole-window screenshot in patches of about 30 pixels. That is enough for "the menu is
open" but not for "the sail is 3 pixels off the mast" or "the shadows fall towards the sun". `browser_screenshot`
has three options for that:

| Option                 | Does                                                                                                                                                                                               |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `region: [x, y, w, h]` | Zooms in on part of the window, in the pixels of a full screenshot. The page is drawn again at up to 4×, so text and edges are sharp; a canvas is enlarged from its own pixels (see `pixel_ratio`) |
| `grid: true`           | Draws a labelled coordinate grid over the picture (also on a zoom, labelled in full-screenshot pixels), so the model can say where things are and see whether edges line up                        |
| `compare: true`        | Puts the previous screenshot of the page beside this one, before on the left. Only screenshots the model asked for count as "before", not the ones that come with actions                          |

**`browser_resize`** sets the page's size, so the model sees the layout you see. Alignment can change with the
window's size and shape. Its `pixel_ratio` (1–3) draws the page as on a HiDPI screen: a game that renders at
`devicePixelRatio` (three.js with `setPixelRatio(devicePixelRatio)`) then has real detail for a zoom to show.
Reload the page after setting it.

Screenshots are JPEGs at quality 90: at the old 70, thin edges blurred and smooth lighting turned into bands.

Every image reaches the model with a line saying what it is, such as "Image 2 of 2 from browser_play: the
screenshot "after-jump"". A turn's images all arrive together after its tool results, and without those lines a
model couldn't tell a recording from a zoom.

**Your own screenshots.** A path to an image in your message is attached to it, so the model sees the picture you
mean:

- `@shots/bug.png`;
- a quoted path;
- a Windows path pasted or dragged into the terminal, spaces and all: `C:\Users\you\Pictures\Screenshots\Screenshot 2026-12-15 193301.png`.

PNG, JPEG, WebP and GIF files up to 15 MB are attached, at most four per message. A path the sandbox doesn't allow
stays plain text. The terminal notes what was attached.

### The model server matters most

llama.cpp decides how many tokens a picture gets, and a picture's detail can't exceed that. For Qwen vision
models, llama.cpp warns at start-up that they need at least 1024 image tokens to work correctly, and suggests
`--image-min-tokens 1024`. For detail work (small text, alignment), raising it helps a lot:

```
llama-server -m model.gguf --mmproj mmproj-F16.gguf --image-min-tokens 1024 --image-max-tokens 4096 ...
```

- More image tokens means more context used and slower processing per picture.
- If llama-server stops with an assertion about `n_ubatch`, raise `--ubatch-size` (and `--batch-size`) to at least
  the image's token count.
- An unquantized projector (F16/BF16/F32) keeps the vision encoder accurate; the token budget is what sets the
  resolution it sees.

Even with all of this, small local models judge directions and small offsets less reliably than they read the
picture. The `game-dev` skill has the model back each visual claim with numbers from the game's state:

- for alignment, positions and bounding boxes;
- for lighting, where the light is and where it points, compared with the sun.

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

Each run starts a **headless browser of its own with a fresh profile**, so nothing saved earlier (a high score in
`localStorage`, a login) changes the result, and no window opens. A failed test comes back with the grid of frames
from its run.

There are three ways to run them:

- the agent's `playtest` tool: the report, plus the frames of up to two failed tests;
- `nexus playtest [files or folders…]` from a shell. Exit code 0 means all passed, 1 means one failed, 2 means none
  were found. Frames from failed tests are saved to the screenshots folder, with their paths printed;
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

It loads when the agent works on a game. Two playbooks in it are read only when they fit:

- `playbooks/threejs.md`, for 3D games: directions, one sun for light, shadows and sky, aligning parts by measuring,
  endless worlds without seams, speed, and what the usual symptoms mean;
- `playbooks/game-feel.md`: starting numbers for movement and jumps, feedback for every action, difficulty.
