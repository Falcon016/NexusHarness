/**
 * Key chords the model writes ("ctrl+shift+t", "Return", "cmd+space", "alt+F4") read into one form, then written
 * out the way each platform's input tool wants them.
 */

export type Mod = 'ctrl' | 'alt' | 'shift' | 'super';
export interface Chord {
  mods: Mod[];
  /** A named key (enter, tab, f5, pagedown…) or a single character. */
  key: string;
}

const MOD_NAMES: Record<string, Mod> = {
  ctrl: 'ctrl',
  control: 'ctrl',
  ctl: 'ctrl',
  strg: 'ctrl',
  alt: 'alt',
  option: 'alt',
  opt: 'alt',
  altgr: 'alt',
  shift: 'shift',
  super: 'super',
  win: 'super',
  windows: 'super',
  meta: 'super',
  cmd: 'super',
  command: 'super',
  os: 'super',
};

const KEY_NAMES: Record<string, string> = {
  enter: 'enter',
  return: 'enter',
  ret: 'enter',
  kp_enter: 'enter',
  tab: 'tab',
  esc: 'escape',
  escape: 'escape',
  backspace: 'backspace',
  back: 'backspace',
  bksp: 'backspace',
  delete: 'delete',
  del: 'delete',
  forwarddelete: 'delete',
  space: 'space',
  spacebar: 'space',
  ' ': 'space',
  up: 'up',
  arrowup: 'up',
  down: 'down',
  arrowdown: 'down',
  left: 'left',
  arrowleft: 'left',
  right: 'right',
  arrowright: 'right',
  home: 'home',
  end: 'end',
  pageup: 'pageup',
  page_up: 'pageup',
  pgup: 'pageup',
  prior: 'pageup',
  pagedown: 'pagedown',
  page_down: 'pagedown',
  pgdn: 'pagedown',
  next: 'pagedown',
  insert: 'insert',
  ins: 'insert',
  printscreen: 'printscreen',
  print: 'printscreen',
  prtsc: 'printscreen',
  capslock: 'capslock',
  caps_lock: 'capslock',
  menu: 'menu',
  apps: 'menu',
  contextmenu: 'menu',
};

/** Read a chord. Throws on anything it can't place, so the model hears what was wrong rather than a wrong key. */
export function parseChord(text: string): Chord {
  const raw = text.trim();
  if (!raw) throw new Error('Empty key');
  // "+" on its own, or as the last key ("ctrl++"), is the plus key.
  const parts =
    raw === '+'
      ? ['+']
      : raw.endsWith('++')
        ? [...raw.slice(0, -2).split(/\s*\+\s*/), '+']
        : raw.split(/\s*\+\s*/);
  const mods: Mod[] = [];
  for (const p of parts.slice(0, -1)) {
    const mod = MOD_NAMES[p.toLowerCase()];
    if (!mod) throw new Error(`"${p}" in "${text}" is not a modifier: press keys one after another instead`);
    if (!mods.includes(mod)) mods.push(mod);
  }
  const last = parts[parts.length - 1]!;
  const lower = last.toLowerCase();
  let key: string;
  if (MOD_NAMES[lower])
    key = MOD_NAMES[lower]; // a lone modifier, or "ctrl+shift"
  else if (KEY_NAMES[lower]) key = KEY_NAMES[lower];
  else if (/^f([1-9]|1\d|2[0-4])$/.test(lower)) key = lower;
  else if ([...last].length === 1) key = last;
  else throw new Error(`Unknown key "${last}" in "${text}"`);
  return { mods: mods.filter((m) => m !== key), key };
}

// ---- xdotool (X11) ----------------------------------------------------------------------------------

const X_NAMES: Record<string, string> = {
  enter: 'Return',
  tab: 'Tab',
  escape: 'Escape',
  backspace: 'BackSpace',
  delete: 'Delete',
  space: 'space',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  home: 'Home',
  end: 'End',
  pageup: 'Page_Up',
  pagedown: 'Page_Down',
  insert: 'Insert',
  printscreen: 'Print',
  capslock: 'Caps_Lock',
  menu: 'Menu',
  ctrl: 'Control_L',
  alt: 'Alt_L',
  shift: 'Shift_L',
  super: 'Super_L',
};
const X_CHARS: Record<string, string> = {
  '-': 'minus',
  '=': 'equal',
  '[': 'bracketleft',
  ']': 'bracketright',
  '\\': 'backslash',
  ';': 'semicolon',
  "'": 'apostrophe',
  ',': 'comma',
  '.': 'period',
  '/': 'slash',
  '`': 'grave',
  '!': 'exclam',
  '@': 'at',
  '#': 'numbersign',
  $: 'dollar',
  '%': 'percent',
  '^': 'asciicircum',
  '&': 'ampersand',
  '*': 'asterisk',
  '(': 'parenleft',
  ')': 'parenright',
  _: 'underscore',
  '+': 'plus',
  '{': 'braceleft',
  '}': 'braceright',
  '|': 'bar',
  ':': 'colon',
  '"': 'quotedbl',
  '<': 'less',
  '>': 'greater',
  '?': 'question',
  '~': 'asciitilde',
};

export function xdotoolKey(c: Chord): string {
  const key = X_NAMES[c.key] ?? (/^f\d+$/.test(c.key) ? c.key.toUpperCase() : (X_CHARS[c.key] ?? c.key));
  return [...c.mods, key].join('+');
}

// ---- cliclick (macOS) -------------------------------------------------------------------------------

const MAC_KEYS: Record<string, string> = {
  enter: 'return',
  tab: 'tab',
  escape: 'esc',
  backspace: 'delete',
  delete: 'fwd-delete',
  space: 'space',
  up: 'arrow-up',
  down: 'arrow-down',
  left: 'arrow-left',
  right: 'arrow-right',
  home: 'home',
  end: 'end',
  pageup: 'page-up',
  pagedown: 'page-down',
};
const MAC_MODS: Record<Mod, string> = { ctrl: 'ctrl', alt: 'alt', shift: 'shift', super: 'cmd' };

/** cliclick commands for a chord: hold the modifiers, press the key (or type the character), let go. */
export function cliclickKey(c: Chord): string[] {
  const mods = c.mods.map((m) => MAC_MODS[m]);
  const named = MAC_KEYS[c.key] ?? (/^f([1-9]|1[0-6])$/.test(c.key) ? c.key : undefined);
  const press = named ? `kp:${named}` : c.key in MAC_MODS ? `kp:${MAC_MODS[c.key as Mod]}` : `t:${c.key}`;
  if (!named && c.key.length !== 1 && !(c.key in MAC_MODS))
    throw new Error(`The key "${c.key}" can't be pressed with cliclick on macOS`);
  return mods.length ? [`kd:${mods.join(',')}`, press, `ku:${mods.join(',')}`] : [press];
}

// ---- Windows virtual-key codes ------------------------------------------------------------------------

const VK: Record<string, number> = {
  enter: 0x0d,
  tab: 0x09,
  escape: 0x1b,
  backspace: 0x08,
  delete: 0x2e,
  space: 0x20,
  left: 0x25,
  up: 0x26,
  right: 0x27,
  down: 0x28,
  home: 0x24,
  end: 0x23,
  pageup: 0x21,
  pagedown: 0x22,
  insert: 0x2d,
  printscreen: 0x2c,
  capslock: 0x14,
  menu: 0x5d,
  ctrl: 0x11,
  alt: 0x12,
  shift: 0x10,
  super: 0x5b,
};

/**
 * The chord for the Windows helper: virtual-key codes for modifiers and named keys; a character is sent as
 * "char:<c>" and looked up on the user's keyboard layout there (VkKeyScan).
 */
export function windowsKey(c: Chord): string[] {
  const keys = c.mods.map((m) => String(VK[m]));
  const named = VK[c.key] ?? (/^f(\d+)$/.test(c.key) ? 0x6f + Number(c.key.slice(1)) : undefined);
  keys.push(named !== undefined ? String(named) : `char:${c.key}`);
  return keys;
}

// ---- ydotool (Wayland): Linux input event codes --------------------------------------------------------

const EV: Record<string, number> = {
  escape: 1,
  '1': 2,
  '2': 3,
  '3': 4,
  '4': 5,
  '5': 6,
  '6': 7,
  '7': 8,
  '8': 9,
  '9': 10,
  '0': 11,
  '-': 12,
  '=': 13,
  backspace: 14,
  tab: 15,
  q: 16,
  w: 17,
  e: 18,
  r: 19,
  t: 20,
  y: 21,
  u: 22,
  i: 23,
  o: 24,
  p: 25,
  '[': 26,
  ']': 27,
  enter: 28,
  ctrl: 29,
  a: 30,
  s: 31,
  d: 32,
  f: 33,
  g: 34,
  h: 35,
  j: 36,
  k: 37,
  l: 38,
  ';': 39,
  "'": 40,
  '`': 41,
  shift: 42,
  '\\': 43,
  z: 44,
  x: 45,
  c: 46,
  v: 47,
  b: 48,
  n: 49,
  m: 50,
  ',': 51,
  '.': 52,
  '/': 53,
  alt: 56,
  space: 57,
  capslock: 58,
  f1: 59,
  f2: 60,
  f3: 61,
  f4: 62,
  f5: 63,
  f6: 64,
  f7: 65,
  f8: 66,
  f9: 67,
  f10: 68,
  f11: 87,
  f12: 88,
  home: 102,
  up: 103,
  pageup: 104,
  left: 105,
  right: 106,
  end: 107,
  down: 108,
  pagedown: 109,
  insert: 110,
  delete: 111,
  super: 125,
  menu: 127,
  printscreen: 99,
};

export function ydotoolKey(c: Chord): string[] {
  const code = (k: string) => {
    const v = EV[k.length === 1 ? k.toLowerCase() : k];
    if (v === undefined) throw new Error(`The key "${k}" can't be pressed with ydotool`);
    return v;
  };
  // A shifted character ("A", "?") needs shift held too.
  const shifted = c.key.length === 1 && /[A-Z~!@#$%^&*()_+{}|:"<>?]/.test(c.key);
  const base: Record<string, string> = {
    '~': '`',
    '!': '1',
    '@': '2',
    '#': '3',
    $: '4',
    '%': '5',
    '^': '6',
    '&': '7',
    '*': '8',
    '(': '9',
    ')': '0',
    _: '-',
    '+': '=',
    '{': '[',
    '}': ']',
    '|': '\\',
    ':': ';',
    '"': "'",
    '<': ',',
    '>': '.',
    '?': '/',
  };
  const mods = shifted && !c.mods.includes('shift') ? [...c.mods, 'shift'] : c.mods;
  const keyCode = code(base[c.key] ?? c.key);
  const down = mods.map((m) => `${code(m)}:1`);
  const up = [...mods].reverse().map((m) => `${code(m)}:0`);
  return [...down, `${keyCode}:1`, `${keyCode}:0`, ...up];
}
