/**
 * A quick look at whether a file still parses after an edit. A dropped brace or quote costs a local model several
 * rounds when it only shows up later as a blank page or a wall of test errors; said in the edit's own result, with
 * the line, it is fixed in the next call. It is information, never a refusal: a change made in several edits may
 * well not parse in between.
 *
 * Only parsing: nothing in the file is run. JavaScript and TypeScript are parsed by Node itself in a worker (no
 * dependency, and a huge file does not freeze the display), Python by its own `ast.parse`.
 */
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, extname } from 'node:path';
import { Worker } from 'node:worker_threads';

export interface SyntaxProblem {
  line?: number;
  message: string;
  /** The line itself, and the marker under the column, when the parser gives them. */
  snippet?: string;
}

const MAX_CHARS = 1_500_000;
const TIMEOUT = 4000;

/** Goal: a classic script, a module, or either (a .js file does not say which it is). */
type Goal = 'script' | 'module' | 'either' | 'ts';
interface Unit {
  code: string;
  goal: Goal;
  /** Lines in the file before this piece (a <script> in a page). */
  offset: number;
}

// Runs in the worker. `vm.Script` compiles a script without running it; stripTypeScriptTypes parses a module (and
// TypeScript). A construct it merely does not support (enum, namespace) is not a syntax error.
const WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const vm = require('node:vm');
const strip = require('node:module').stripTypeScriptTypes;
const where = (e) => {
  const s = String((e && e.stack) || '').split('\\n');
  const m = /:(\\d+)$/.exec(s[0] || '');
  const mark = s.findIndex((l) => /^\\s*\\^+\\s*$/.test(l));
  return {
    ...(m ? { line: Number(m[1]) } : {}),
    message: String((e && e.message) || e).split('\\n')[0],
    ...(mark > 0 ? { snippet: s[mark - 1] + '\\n' + s[mark] } : {}),
  };
};
const asScript = (code) => { try { new vm.Script(code, { filename: 'file' }); } catch (e) { return where(e); } };
const asModule = (code) => {
  if (!strip) return undefined;
  try { strip(code); } catch (e) { if (e && e.code === 'ERR_INVALID_TYPESCRIPT_SYNTAX') return where(e); }
};
for (const u of workerData) {
  let bad;
  if (u.goal === 'script') bad = asScript(u.code);
  else if (u.goal === 'module' || u.goal === 'ts') bad = asModule(u.code);
  else { bad = asScript(u.code); if (bad) bad = asModule(u.code) }
  if (bad) { if (bad.line) bad.line += u.offset; parentPort.postMessage(bad); process.exit(0); }
}
parentPort.postMessage(null);
`;

function parseJs(units: Unit[]): Promise<SyntaxProblem | undefined> {
  return new Promise((resolve) => {
    let worker: Worker;
    try {
      worker = new Worker(WORKER, { eval: true, workerData: units, stdout: true, stderr: true });
    } catch {
      return resolve(undefined);
    }
    const done = (p?: SyntaxProblem) => {
      clearTimeout(timer);
      worker.removeAllListeners();
      worker.on('error', () => undefined);
      void worker.terminate();
      resolve(p);
    };
    const timer = setTimeout(() => done(), TIMEOUT);
    worker.once('message', (m: SyntaxProblem | null) => done(m ?? undefined));
    worker.once('error', () => done());
    worker.once('exit', () => done());
  });
}

const PY = `
import ast, sys
try:
    ast.parse(sys.stdin.buffer.read())
except SyntaxError as e:
    print(e.lineno or 0)
    print(type(e).__name__ + ": " + str(e.msg))
    print((e.text or "").rstrip("\\n"))
`;

function parsePython(code: string, commands = ['python3', 'python']): Promise<SyntaxProblem | undefined> {
  const [cmd, ...rest] = commands;
  if (!cmd) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    // -I: isolated, so a file in the project named ast.py is not imported in place of Python's own.
    const child = spawn(cmd, ['-I', '-c', PY], {
      cwd: tmpdir(),
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: TIMEOUT,
    });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
    child.stdin.on('error', () => undefined);
    child.on('error', () => resolve(parsePython(code, rest)));
    child.on('close', (status) => {
      if (status !== 0) return resolve(undefined);
      const [line, message, text] = out.split(/\r?\n/);
      if (!message) return resolve(undefined);
      resolve({
        ...(Number(line) ? { line: Number(line) } : {}),
        message,
        ...(text ? { snippet: text } : {}),
      });
    });
    child.stdin.end(code);
  });
}

const count = (s: string) => s.split('\n').length - 1;

/** The scripts written into a page, with where each starts. Shaders, templates and other data blocks are not code. */
export function inlineScripts(html: string): { units: Unit[]; json: { code: string; offset: number }[] } {
  const units: Unit[] = [];
  const json: { code: string; offset: number }[] = [];
  for (const m of html.matchAll(/<!--[\s\S]*?-->|<script\b([^>]*)>([\s\S]*?)<\/script\b[^>]*>/gi)) {
    if (m[1] === undefined) continue; // a comment
    const attrs = m[1];
    const code = m[2]!;
    if (/\bsrc\s*=/i.test(attrs) || !code.trim()) continue;
    const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1]?.toLowerCase() ?? '';
    const offset = count(html.slice(0, m.index + m[0].indexOf('>') + 1));
    if (type === 'module') units.push({ code, goal: 'module', offset });
    else if (type === '' || /^(text|application)\/(x-)?(java|ecma)script$/.test(type))
      units.push({ code, goal: 'script', offset });
    else if (type === 'importmap' || type === 'application/json' || type === 'application/ld+json')
      json.push({ code, offset });
  }
  return { units, json };
}

async function parseJson(code: string, offset = 0): Promise<SyntaxProblem | undefined> {
  try {
    JSON.parse(code);
    return undefined;
  } catch (e) {
    const message = (e as Error).message.split('\n')[0]!;
    const at = /position (\d+)/.exec(message);
    if (at) return { line: count(code.slice(0, Number(at[1]))) + 1 + offset, message };
    // Some of these messages have no position. JSON is JavaScript too, whose errors do.
    const js = await parseJs([{ code: `(${code}\n)`, goal: 'script', offset }]);
    return { ...(js?.line ? { line: js.line } : {}), message };
  }
}

/** JSON files that may hold comments and trailing commas. */
const JSONC =
  /^(tsconfig|jsconfig)([.-].*)?\.json$|^(devcontainer|settings|launch|tasks|extensions)\.json$|^\.\w+rc(\.json)?$/i;
/** JSX in a plain .js file, which neither parser reads: not something to report. */
const JSX = /(?:\breturn|=>|[=(,?:&|[])\s*\(?\s*<(?:[A-Za-z][\w.]*[\s/>]|>)/;

/** The first syntax error in a file's text, or undefined when it parses, or is not a kind that can be checked. */
export async function checkSyntax(path: string, text: string): Promise<SyntaxProblem | undefined> {
  if (!text.trim() || text.length > MAX_CHARS) return undefined;
  const code = text.replace(/^\uFEFF/, '');
  switch (extname(path).toLowerCase()) {
    case '.js':
      return JSX.test(code) ? undefined : parseJs([{ code, goal: 'either', offset: 0 }]);
    case '.mjs':
      return parseJs([{ code, goal: 'module', offset: 0 }]);
    case '.cjs':
      return parseJs([{ code, goal: 'script', offset: 0 }]);
    case '.ts':
    case '.mts':
    case '.cts':
      return parseJs([{ code, goal: 'ts', offset: 0 }]);
    case '.json':
      return JSONC.test(basename(path)) ? undefined : parseJson(code);
    case '.html':
    case '.htm': {
      const { units, json } = inlineScripts(code);
      for (const j of json) {
        const bad = await parseJson(j.code, j.offset);
        if (bad) return bad;
      }
      return units.length ? parseJs(units) : undefined;
    }
    case '.py':
      return parsePython(code);
    default:
      return undefined;
  }
}

/**
 * What to add to the result of an edit that left the file unparseable ('' when it parses). `before` is the text it
 * replaced: a file that already did not parse, for the same reason, is mentioned in a line.
 */
export async function syntaxNote(path: string, text: string, before?: string): Promise<string> {
  const p = await checkSyntax(path, text).catch(() => undefined);
  if (!p) return '';
  const at = p.line ? ` at line ${p.line}` : '';
  const was = before === undefined ? undefined : await checkSyntax(path, before).catch(() => undefined);
  if (was?.message === p.message) return `\n\nThe file still has a syntax error${at}: ${p.message}`;
  const snippet = p.snippet && p.snippet.length < 400 ? `\n${p.snippet}` : '';
  return (
    `\n\nThe change was saved, but the file now has a syntax error${at}: ${p.message}${snippet}\n` +
    'Unless your next edit completes it, fix this first.'
  );
}
