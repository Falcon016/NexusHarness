/**
 * Which shell commands only look, and so run without asking in `ask` mode.
 *
 * The command is split the way the shell will split it (quotes and escapes included), and every program in it must
 * be on the list, with none of the options that make that program write a file or start another. Anything this does
 * not understand (substitution, redirection to a file, groups, braces) is not read-only: the user is asked, which
 * is always safe.
 */
import { detectShell, type ShellInfo } from '../sandbox/shell.js';

interface Word {
  text: string;
  /** Holds a variable expansion, or starts with an unquoted wildcard: it can turn into options when it runs. */
  expands: boolean;
}

/** `cmd 2>/dev/null` and `cmd 2>&1` write nothing. */
const QUIET = /(?:(?:[12]|&)?>\s*\/dev\/null|2>&1)(?=[\s;|&]|$)/y;

/** The commands in a line, as words; undefined when it holds anything beyond plain commands and pipes. */
function split(command: string, shell: ShellInfo['name']): Word[][] | undefined {
  const ps = shell === 'powershell' || shell === 'pwsh';
  if (/[\n\r`\0]/.test(command)) return undefined;
  // PowerShell takes typographic quotes for quotes, wherever they are.
  if (ps && /[\u2018-\u201F]/.test(command)) return undefined;
  const commands: Word[][] = [[]];
  let word: Word | undefined;
  const start = () => (word ??= { text: '', expands: false });
  const end = () => {
    if (word) commands.at(-1)!.push(word);
    word = undefined;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    const next = command[i + 1] ?? '';
    if (c === "'") {
      const close = command.indexOf("'", i + 1);
      if (close === -1) return undefined;
      start().text += command.slice(i + 1, close);
      i = close;
    } else if (c === '"') {
      start();
      for (i++; command[i] !== '"'; i++) {
        const d = command[i];
        if (d === undefined) return undefined;
        if (d === '$') {
          const after = command[i + 1] ?? '';
          if (/[({[]/.test(after)) return undefined;
          // Double quotes preserve word boundaries, not the value: an expansion can still supply an option.
          // A trailing dollar in a quoted regular expression is literal; escaped dollars skip this branch.
          if (after && after !== '"') word!.expands = true;
        }
        if (d === '\\' && !ps && /["\\$]/.test(command[i + 1] ?? '')) i++;
        word!.text += command[i]!;
      }
    } else if (c === '\\' && !ps) {
      if (!next) return undefined;
      start().text += next;
      i++;
    } else if (/\s/.test(c)) end();
    else if (c === ';' || c === '|' || c === '&') {
      if (c === '&' && next !== '&') {
        // Only as part of "&>/dev/null": a single & puts the command in the background.
        QUIET.lastIndex = i;
        const quiet = !ps && !word && QUIET.exec(command);
        if (!quiet) return undefined;
        i += quiet[0].length - 1;
        continue;
      }
      end();
      if (c !== ';' && next === c) i++;
      else if (c === '|' && next === '&') return undefined;
      commands.push([]);
    } else if (c === '>' || (/[12]/.test(c) && next === '>' && !word)) {
      QUIET.lastIndex = i;
      const quiet = !ps && !word && QUIET.exec(command);
      if (!quiet) return undefined;
      i += quiet[0].length - 1;
    } else if (/[<(){}]/.test(c)) return undefined;
    else if (c === '$') {
      if (/['"({[]/.test(next)) return undefined;
      start().text += c;
      word!.expands = true;
    } else {
      if (/[*?[]/.test(c) && !word) start().expands = true;
      start().text += c;
    }
  }
  end();
  // On Windows the container sandbox still runs sh, where a backslash can hide an option from the checks below.
  if (ps && commands.flat().some((w) => /^[-\\]/.test(w.text) && w.text.includes('\\'))) return undefined;
  // A trailing ";" ends the last command; an empty one anywhere else is a mistake.
  if (commands.length > 1 && !commands.at(-1)!.length && /;\s*$/.test(command)) commands.pop();
  return commands;
}

/** Programs that only print, whatever their options. */
const PLAIN = new Set(
  (
    'ls dir pwd cat head tail wc grep echo which where whoami uname stat du df cut basename dirname type ' +
    'cd true'
  ).split(' '),
);

/** An option by its long name, also shortened the way GNU programs and git allow ("--outp"). */
const long = (arg: string, ...names: string[]) => {
  const flag = arg.split('=')[0]!;
  return /^--\w/.test(flag) && names.some((n) => n.startsWith(flag));
};
/** A letter among bundled short options ("-no" has "o"). */
const short = (arg: string, letters: string) => new RegExp(`^-[A-Za-z]*[${letters}]`).test(arg);

/** Programs that print, unless told to do something else: whether these arguments keep it to printing. */
const CHECKED: Record<string, (args: string[]) => boolean> = {
  rg: (a) => !a.some((x) => long(x, '--pre', '--hostname-bin')),
  sort: (a) => !a.some((x) => short(x, 'o') || long(x, '--output', '--compress-program')),
  tree: (a) => !a.some((x) => short(x, 'oR') || long(x, '--output')),
  file: (a) => !a.some((x) => short(x, 'C') || long(x, '--compile')),
  // A second name is the file it writes.
  uniq: (a) => a.filter((x, i) => !x.startsWith('-') && !/^-[fsw]$/.test(a[i - 1] ?? '')).length <= 1,
  date: (a) =>
    a.every((x, i) => x.startsWith('+') || /^-[dr]$|^--date$/.test(a[i - 1] ?? '') || x.startsWith('-')) &&
    !a.some((x) => short(x, 's') || long(x, '--set')),
  find: (a) => !a.some((x) => /^-(exec|ok|delete|fprint|fls)/.test(x)),
  git,
};

const GIT = new Set('status diff log show branch remote rev-parse ls-files blame describe'.split(' '));

function git(all: string[]): boolean {
  const args = all[0] === '--no-pager' ? all.slice(1) : all;
  const [sub, ...rest] = args;
  if (!sub || !GIT.has(sub)) return false;
  if (rest.some((a) => long(a, '--output', '--ext-diff') || (sub !== 'ls-files' && /^-o/.test(a))))
    return false;
  if (sub === 'remote')
    return (
      rest.length === 0 || (rest.length === 1 && /^(-v|--verbose)$/.test(rest[0]!)) || rest[0] === 'get-url'
    );
  if (sub === 'branch') {
    // A name on its own makes a branch; with one of these it is a filter on the list.
    const filters = /^--(list|contains|no-contains|merged|no-merged|points-at)(=|$)/;
    const shows =
      /^(-a|-r|-v|-vv|-av|-avv|-rv|--all|--remotes|--verbose|--show-current|--(sort|format|color|column)=.*|--no-color)$/;
    const listing = rest.some((a) => filters.test(a));
    return rest.every((a) => filters.test(a) || shows.test(a) || (listing && !a.startsWith('-')));
  }
  return true;
}

export function isReadOnlyCommand(command: string, shell: ShellInfo['name'] = detectShell().name): boolean {
  const commands = split(command, shell);
  if (!commands) return false;
  return commands.every(([bin, ...args]) => {
    if (!bin || bin.expands) return false;
    if (PLAIN.has(bin.text)) return true;
    const check = Object.hasOwn(CHECKED, bin.text) ? CHECKED[bin.text] : undefined;
    return !!check && !args.some((a) => a.expands) && check(args.map((a) => a.text));
  });
}
