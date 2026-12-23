---
name: game-dev
description: Build, play and test browser games (2D or three.js) until they work: browser_play (held keys, recorded frames), game state via browser_evaluate, playtests rerun after every change, zoomed and gridded screenshots. Use for making, fixing or testing a game or canvas animation, or checking visual detail like alignment or lighting.
---

A game is done when you have watched it work, not when the code looks right. Every claim you make about it
should come from a playtest that passed or frames you looked at.

Two files in this skill go deeper; read the one that fits before writing code: `playbooks/threejs.md` for any 3D game
(directions, sun and shadows, alignment, endless worlds, speed), `playbooks/game-feel.md` for how a game should
control, respond and get harder.

## 1. Make it testable from the start

- Expose the state on `window.game`: a `ready` flag (set once the first frame has run, not when the script
  loads: input sent before the loop starts is lost), the player (position, velocity, health), score, level,
  game state (`'menu' | 'playing' | 'over'`), and counts of enemies or objects. Tests read this, not pixels.
- Keep `update(dt)` apart from `draw()`, with a fixed time step (or `dt` clamped to ~1/30 s): a headless browser
  can run slower than a screen, and physics must not change with the frame rate.
- Make randomness seedable (`?seed=1`) and let a level be picked from the address (`?level=2`), so a test can
  reach any situation at once and get the same result every run.
- Don't block the start on audio (browsers refuse to play it before a key or click) or on files from the web.

## 2. The loop, for every feature and every fix

1. Write or change the code.
2. Run `playtest`. Read every failure and every page error: a 404 is a missing file, an `Uncaught` line names
   the function and line.
3. Open the game with `browser_navigate` (a screenshot comes with it) and play the new part with `browser_play`.
4. Fix, and go back to 1. Before saying it works: all playtests pass and you have looked at a recorded play.

## 3. Playing it

- Hold keys, don't tap them: `{"hold":"ArrowRight","ms":600}`. A tap is often a single frame. Hold several
  together for moves like running jumps: `{"hold":["ArrowRight","Space"],"ms":400}`.
- Start with `{"until":"game.ready","ms":5000}` or wait for a state, never a guessed sleep.
- Click at screenshot pixels (`{"click":[480,300]}`); the coordinates of the latest screenshot are the ones to use.
- Keep plays short (2–5 s) and focused on one thing; use `frames: 12–16` for fast action.
- Check numbers with `expect` or `browser_evaluate` after looking: `game.player.x > 300`, `game.score === 1`.

## 4. Reading the frames

The grid reads left to right, top to bottom; under each frame are its number, time and the step running. Go
through them in order and say what changes between each pair before you judge. Look for:

- movement that doesn't match the input (wrong direction, too fast or slow, keeps going after the key is up);
- things passing through walls or floors, falling off the screen, or stuck;
- objects that flicker, vanish, or draw in the wrong order (the player behind the background);
- a score, health or timer that doesn't change when it should; text cut off or overlapping;
- a black or blank canvas (a drawing or WebGL error), a stretched picture, the game not filling its area;
- nothing moving at all (the loop stopped: check the page errors).

When a frame is unclear, take a `browser_screenshot` at that moment, or replay just that part with more frames.

## 5. Looking closely: alignment, lighting, detail

A whole-window screenshot is too coarse for "this is 3 pixels off" or "the light comes from the wrong side":
the model sees it in patches of about 30 pixels. When the user asks about detail:

1. **See it as they do.** Ask (or assume a common size) and match it: `browser_resize` to their window, with
   `pixel_ratio` 1.5–2 for a laptop or HiDPI screen, then reload. Layout and alignment can depend on both. If the
   user names a screenshot of theirs, it is attached to their message: compare yours with it.
2. **Take a grid screenshot** (`grid: true`) to find where things are, then **zoom** on the area:
   `region: [x, y, w, h]` from the grid. Small regions show more (up to 4×).
3. **Check by numbers, not only by eye.** Small vision models misjudge directions and small offsets, so back
   every visual claim with the game's state:
   - alignment: positions and bounding boxes (`getBoundingClientRect()` for DOM and UI; in three.js
     `new THREE.Box3().setFromObject(mesh)`), and compare the edges that should match;
   - lighting: where the light is and where it points versus the sun, e.g.
     `light.position.clone().sub(light.target.position).normalize()` against the sun mesh's direction from the
     scene's centre; shadows need `renderer.shadowMap.enabled`, `castShadow`/`receiveShadow` and a shadow camera
     that covers the scene.
4. **Before and after.** Screenshot, make the change, reload, then `compare: true`: both side by side. Say what
   changed, and whether it is what was asked.

Say what you measured, not only what it looks like: "the sail's left edge is at 412, the mast's at 418".

## 6. Playtests

Files named `*.playtest.json` (a test, or a list of them), anywhere in the project:

```json
[
  {
    "name": "the wall stops the player",
    "url": "index.html?seed=1",
    "ready": "window.game?.ready",
    "steps": [
      { "hold": "ArrowRight", "ms": 3000 },
      { "expect": "game.player.x <= 930", "message": "the player stays on screen" }
    ]
  }
]
```

- One behaviour per test; a few seconds each. Steps are the same as `browser_play`'s.
- Cover the edges: walls and the screen's edge, falling, dying and restarting, winning, the next level, pausing,
  two keys at once, and a plain "plays for a few seconds without errors" test.
- Any error on the page fails the test; set `"allowErrors": true` only with a reason.
- A bug found by playing gets a playtest before the fix, so it stays fixed.
- With `/goal`, make them a gate: `/goal gate add nexus playtest`. The goal can't count as met while one fails.

## 7. Video

For a recording the user gives you, `video_frames` shows frames spread over it; ask again with `from`/`to`
around the moment that matters.

## Report

What works, backed by the playtests that pass (name them) and the plays you watched; what is broken or missing,
with the steps that show it; and what you could not check from here: sound, how it feels to play, performance on
a real screen.
