# How a game should feel

A game can pass every test and still be dull or annoying to control. Start from these numbers, then adjust them by
playing. Keep them together in one `TUNING` object, so a change is one line and a test can read it.

## Control

- The response starts on the frame after the key goes down. Reach full speed in 0.05-0.15 s and stop in about the same;
  a vehicle takes longer (0.5-2 s), but must begin to turn at once.
- Read held keys as state (`keys.has('ArrowLeft')`) inside `update`, never by moving in the `keydown` handler: that
  follows the keyboard's repeat rate. Clear all keys on `blur`, or one sticks when the window loses focus.
- `preventDefault()` for the arrows and Space, or the page scrolls. Support WASD as well as the arrows.
- Diagonal movement: normalise the direction, or it is 41% faster.

Platformers:

- Take the jump from what it should do: for height `h` (2-4 tiles) reached in `t` (0.35-0.45 s),
  `gravity = 2 * h / t²` and `jumpSpeed = 2 * h / t`. Fall with 1.5-2 times that gravity.
- Let go early for a low jump: cut the upward speed by half on release.
- Forgive: jumping still works for 0.1 s after leaving a ledge, and a press up to 0.1 s before landing counts.
- Hit boxes: the player's a little smaller than the picture, pick-ups a little larger.

Flying and driving:

- Turn rate builds up and dies down (`rate += (wanted - rate) * (1 - Math.exp(-6 * dt))`); let go, and it levels out by itself.
- Give speed a cause (diving gains it, climbing costs it) and a sound or a wider field of view to show it.

## Answer every action

For each thing the player does or suffers, change at least two of: movement, picture, sound, number. A hit: a flash of
0.05-0.1 s, a short knock-back, particles, a sound, a small camera shake (at most 0.2 s, fading out, off with
`prefers-reduced-motion`). Small and quick beats large and long.

Sounds can be made with WebAudio (an oscillator and a falling gain): no files needed. Create or resume the
`AudioContext` in the first key or click handler. Give the game a mute key.

## Shape of the game

- `menu → playing → paused → over → playing`: restart takes one key, under a second, and resets everything (score,
  enemies, timers, speed). A restart that keeps something from the last round is the most common bug here: test it.
- Show the controls on the first screen, and pause when the window loses focus.
- Teach by order: the first danger comes alone, where it can do no harm; then combined with others.
- Raise one thing at a time (speed, or number, or kind of enemy), and let it ease off after a peak. Set the numbers in a
  table by level or time, not in formulas spread over the code.
- Chance must stay fair: always leave a way through, nothing appears closer than a second of travel, and use a seed.

## Check

Playtests for the numbers: top speed, jump height, time to stop, the time from a key press to the first movement, a full
restart. Then play it twice with `browser_play` and look at the frames around each hit and jump: could a player tell what
happened, and why? What it feels like in the hand you cannot check: say so, and list the two or three `TUNING` values worth
trying.
