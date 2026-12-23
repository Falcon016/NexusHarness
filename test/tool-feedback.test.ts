import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GuardSandbox } from '../src/sandbox/guard.js';
import { bashTool } from '../src/tools/bash.js';
import { applyEdit, editFile } from '../src/tools/edit-match.js';
import { editTool } from '../src/tools/fs-tools.js';
import { cleanOutput, HeadTail, shorten } from '../src/tools/output.js';
import { checkSyntax } from '../src/tools/syntax.js';
import type { ToolContext } from '../src/tools/types.js';
import { unifiedDiff } from '../src/util/diff.js';
import { redact } from '../src/util/redact.js';
import {
  callTool,
  makeAgent,
  say,
  ScriptedProvider,
  standardTools,
  testConfig,
  tmpWorkspace,
} from './helpers.js';

let ws: ReturnType<typeof tmpWorkspace>;
let ctx: ToolContext;
const registry = standardTools();
beforeEach(() => {
  ws = tmpWorkspace();
  ctx = {
    cwd: ws.dir,
    signal: new AbortController().signal,
    sandbox: new GuardSandbox({ cwd: ws.dir }),
    config: testConfig({}),
    agentId: 'main',
    readState: new Map(),
    progress: () => undefined,
    outputLimit: 9000,
  };
});
afterEach(() => ws.cleanup());

const put = (name: string, text: string) => writeFileSync(join(ws.dir, name), text);
const get = (name: string) => readFileSync(join(ws.dir, name), 'utf8');
const run = async (name: string, input: unknown) => (await registry.run(name, input, ctx)).content;
const win = process.platform === 'win32';
const lines = (n: number, f = (i: number) => `line ${i}`) =>
  Array.from({ length: n }, (_, i) => f(i + 1)).join('\n');

describe('read', () => {
  it('pages a long file by whole lines and says how to go on, so every line can be reached', async () => {
    put(
      'long.txt',
      lines(3000, (i) => `line ${i} ${'x'.repeat(i % 60)}`),
    );
    const seen: number[] = [];
    let offset = 1;
    for (let k = 0; k < 40; k++) {
      const out = await run('read', { path: 'long.txt', offset });
      expect(out.length).toBeLessThanOrEqual(9000);
      for (const m of out.matchAll(/^\s*(\d+)\tline (\d+) (x*)$/gm)) {
        expect(m[1]).toBe(m[2]);
        expect(m[3]!.length).toBe(Number(m[1]) % 60); // no line is cut
        seen.push(Number(m[1]));
      }
      const next = /use offset=(\d+)/.exec(out);
      if (!next) break;
      offset = Number(next[1]);
    }
    expect(seen).toEqual(Array.from({ length: 3000 }, (_, i) => i + 1));
  });

  it('says when an offset is past the end instead of calling the file empty', async () => {
    put('three.txt', 'a\nb\nc\n');
    expect(await run('read', { path: 'three.txt', offset: 50 })).toBe(
      'The file has only 3 lines: offset 50 is past the end.',
    );
    put('empty.txt', '');
    expect(await run('read', { path: 'empty.txt' })).toBe('(empty file)');
    expect(await run('read', { path: 'three.txt', offset: 2, limit: 1 })).toBe(
      '2\tb\n… [lines 2-2 of 3; use offset=3 for more]',
    );
  });

  it('reads a range of a file too large to load, characters intact', async () => {
    put(
      'huge.log',
      lines(200_000, (i) => `löög ${i} ✓`),
    );
    expect(await run('read', { path: 'huge.log', offset: 150_000, limit: 2 })).toBe(
      '150000\tlöög 150000 ✓\n150001\tlöög 150001 ✓\n… [lines 150000-150001; use offset=150002 for more]',
    );
    expect(await run('read', { path: 'huge.log', offset: 999_999 })).toContain('no line 999999');
  });

  it('names similar files when the path is wrong', async () => {
    mkdirSync(join(ws.dir, 'src'));
    put('src/player.ts', 'x');
    const out = await run('read', { path: 'player.ts' });
    expect(out.split('\n')[0]).toMatch(/^read failed: ENOENT/);
    expect(out).toContain('src/player.ts');
    expect(await run('read', { path: 'src/player.js' })).toContain('src/player.ts');
    expect(await run('ls', { path: 'nowhere' })).toMatch(/^ls failed: ENOENT/);
    expect(await run('edit', { path: 'lib/player.ts', old_string: 'x', new_string: 'y' })).toContain(
      'src/player.ts',
    );
  });

  it('shares the room between parallel reads, so none of them loses its middle', async () => {
    for (let i = 0; i < 6; i++) put(`f${i}.txt`, lines(2000));
    const calls = [0, 1, 2, 3, 4, 5].flatMap((i) => [
      { type: 'tool_call_start' as const, id: `c${i}`, name: 'read' },
      { type: 'tool_call_delta' as const, id: `c${i}`, json: `{"path":"f${i}.txt"}` },
    ]);
    const p = new ScriptedProvider([[...calls, { type: 'done', stopReason: 'tool_use' }], say('ok')]);
    const { agent } = makeAgent(ws.dir, p, { window: 32_000 });
    await agent.run('read them');
    const results = p.requests[1]!.messages.at(-1)!.content;
    expect(results).toHaveLength(6);
    for (const r of results) {
      expect(r.type === 'tool_result' && r.content).toMatch(/use offset=\d+/);
      expect(r.type === 'tool_result' && r.content).not.toContain('characters truncated');
    }
  });
});

describe('edit', () => {
  const file =
    'function f() {\n\tif (a) {\n\t\treturn 1;\n\t}\n}\nconst x = "a";\nconst y = 2;\nconst y2 = 2;\n';
  const why = (oldStr: string, newStr = 'something else entirely') => {
    try {
      applyEdit(file, oldStr, newStr, false);
    } catch (e) {
      return (e as Error).message;
    }
    throw new Error('it matched');
  };

  it('says why old_string does not match, and shows the real text', () => {
    expect(why('    if (a) {\n        return 1;')).toMatch(
      /indented with tabs, old_string with spaces.*at line 2/s,
    );
    expect(why('2\t\tif (a) {\n3\t\t\treturn 1;')).toContain('includes the line numbers');
    expect(why('const x = \\"a\\";')).toContain('escape sequences');
    expect(why('const x = "a";\nconst y = 3;')).toMatch(
      /closest text in the file is at line 6[\s\S]*First difference, at line 7/,
    );
    expect(why('import something from "elsewhere";')).toContain('Nothing in the file looks like it');
    expect(why('return 0;', 'const x = "a";')).toContain('already in the file, at line 6');
    expect(why('KEY=[REDACTED]')).toContain('hidden from you');
    // The first line stays the same: it is how the learning loop recognises the mistake.
    for (const m of [why('zzz'), why('const x = "b";')])
      expect(m.split('\n')[0]).toBe(
        'old_string was not found. It must match exactly, including whitespace and indentation.',
      );
  });

  it('never applies a near match, and names the lines of several exact ones', () => {
    expect(() => applyEdit(file, 'if (a) {\n  return 1;', 'x', false)).toThrow(/Only the whitespace differs/);
    expect(() => applyEdit(file, '= 2;', '= 3;', false)).toThrow(/2 times, at lines 7, 8/);
    expect(applyEdit(file, '= 2;', '= 3;', true)).toContain('const y = 3;\nconst y2 = 3;');
    expect(applyEdit('a', 'a', '$& $1', false)).toBe('$& $1');
  });

  it('stays quick on a large file', () => {
    const big = lines(30_000, (i) => `  const value${i} = compute(${i}, "some text here");`);
    const t = Date.now();
    expect(() =>
      applyEdit(big, '  const value123 = compute(124, "some text here");\n  foo();', 'x', false),
    ).toThrow(/closest/);
    expect(Date.now() - t).toBeLessThan(3000);
  });

  it('changes only the lines it replaces, whatever the line endings', async () => {
    expect(editFile('a\r\nb\nc\nd\n', 'c', 'C', false)).toBe('a\r\nb\nC\nd\n');
    expect(editFile('a\r\nb\r\nc\r\n', 'a\nb', '1\n2\n3', false)).toBe('1\r\n2\r\n3\r\nc\r\n');
    expect(editFile('\uFEFFa\r\nb\r\n', 'b\n', 'c\n', false)).toBe('\uFEFFa\r\nc\r\n');
    expect(editFile('x\r\ny\r\nx\r\n', 'x\n', 'z\n', true)).toBe('z\r\ny\r\nz\r\n');
    put('w.txt', 'one\r\ntwo\r\n');
    const preview = await editTool.preview!(
      { path: 'w.txt', old_string: 'one\ntwo', new_string: '1\n2' },
      ctx,
    );
    expect(preview).toContain('+1\n+2');
  });

  it('counts a one-line change in a long file as one line', () => {
    const a = lines(5000);
    const d = unifiedDiff(a, a.replace('line 4000\n', 'changed\n'));
    expect([d.added, d.removed]).toEqual([1, 1]);
    expect(d.text).toContain('+changed');
  });

  it.skipIf(win)('keeps a script executable', async () => {
    put('run.sh', '#!/bin/sh\necho hi\n');
    chmodSync(join(ws.dir, 'run.sh'), 0o755);
    await run('read', { path: 'run.sh' });
    await run('edit', { path: 'run.sh', old_string: 'hi', new_string: 'yo' });
    await run('write', { path: 'run.sh', content: '#!/bin/sh\necho again\n' });
    expect(statSync(join(ws.dir, 'run.sh')).mode & 0o777).toBe(0o755);
  });
});

describe('write', () => {
  it('keeps the line endings and byte-order mark the file had', async () => {
    put('w.txt', '\uFEFFone\r\ntwo\r\n');
    await run('read', { path: 'w.txt' });
    expect(await run('write', { path: 'w.txt', content: 'one\nTWO\n' })).toContain('(+1 -1)');
    expect(get('w.txt')).toBe('\uFEFFone\r\nTWO\r\n');
  });

  it('refuses to put [REDACTED] where a secret was, and still lets the rest be edited', async () => {
    const key = `sk-${'a1B2'.repeat(10)}`;
    put('conf.ini', `api=${key}\nport=1\n`);
    const p = new ScriptedProvider([
      callTool('a', 'read', { path: 'conf.ini' }),
      callTool('b', 'write', { path: 'conf.ini', content: 'api=[REDACTED]\nport=2\n' }),
      callTool('c', 'edit', { path: 'conf.ini', old_string: 'port=1', new_string: 'port=2' }),
      say('done'),
    ]);
    const { agent } = makeAgent(ws.dir, p);
    await agent.run('set the port to 2');
    expect(JSON.stringify(p.requests)).not.toContain(key);
    expect(JSON.stringify(p.requests[2]!.messages.at(-1))).toContain('would overwrite a secret');
    expect(get('conf.ini')).toBe(`api=${key}\nport=2\n`);
    // Text about redaction is only text.
    expect(await run('write', { path: 'doc.md', content: 'Shown as [REDACTED].' })).toContain('Created');
  });

  it('does not take ordinary words for keys', () => {
    const text =
      '.mask-gradient-overlay-background-container-large ./task-runner-configuration-builder-helpers-v2';
    expect(redact(text)).toBe(text);
    expect(redact(`key=sk-${'a1B2'.repeat(10)}`)).toBe('key=[REDACTED]');
  });
});

describe('syntax check after a change', () => {
  it('finds the error and its line in the kinds of file it knows', async () => {
    const at = async (name: string, text: string) => (await checkSyntax(name, text))?.line;
    expect(await at('a.js', 'const a = 1;\nfunction f() {\n  return [1, 2;\n}\n')).toBe(3);
    expect(await at('a.ts', 'let a: number = 1;\nlet b = (a;\n')).toBe(2);
    expect(await at('a.mjs', 'import x from "y";\nx(;\n')).toBe(2);
    expect(await at('a.json', '{\n "a": 1,\n "b": }\n')).toBe(3);
    const page =
      '<!doctype html>\n<script src="x.js"></script>\n<script>\nlet a = 1;\nlet b = {;\n</script>\n';
    expect(await at('a.html', page)).toBe(5);
    // Browsers accept anything after the name of a closing tag.
    expect(await at('b.html', '<script>\nlet a = 1;\n</script\n foo>\n<script>\nlet = ;;(\n</script >')).toBe(
      6,
    );
  });

  it('is silent about code that is fine or not its business', async () => {
    const ok: [string, string][] = [
      ['a.js', 'import x from "y";\nexport const z = await x();\n'],
      ['a.js', 'with (Math) { x = 010 }\n'],
      ['a.js', 'const El = () => <div className="x">hi</div>;\n'],
      ['a.js', '#!/usr/bin/env node\nconsole.log(1)\n'],
      [
        'a.ts',
        'enum A { B }\nclass C { constructor(private x: number) {} }\nnamespace N { export const a = 1 }\n',
      ],
      ['a.tsx', 'const a = <div>;\n'],
      ['tsconfig.json', '{ // comment\n "a": 1, }\n'],
      [
        'a.html',
        '<script type="x-shader/x-vertex">void main() {</script><!-- <script>let = ;</script> -->\n<script type="module">import * as T from "three"; T.x;</script>',
      ],
      ['a.css', 'a {'],
      ['a.js', ''],
    ];
    for (const [name, text] of ok) expect(await checkSyntax(name, text), `${name}: ${text}`).toBeUndefined();
  });

  it('tells the model in the result of the edit, and never blocks it', async () => {
    put('a.js', 'function f() {\n  return 1;\n}\n');
    await run('read', { path: 'a.js' });
    const broke = await registry.run(
      'edit',
      { path: 'a.js', old_string: 'return 1;\n}', new_string: 'return 1;' },
      ctx,
    );
    expect(broke.isError).toBeFalsy();
    expect(broke.content).toMatch(
      /^Edited a\.js \(\+0 -1\)\n\nThe change was saved, but the file now has a syntax error/,
    );
    expect(await run('edit', { path: 'a.js', old_string: 'f()', new_string: 'g()' })).toContain(
      'still has a syntax error',
    );
    expect(await run('edit', { path: 'a.js', old_string: 'return 1;', new_string: 'return 1;\n}' })).toBe(
      'Edited a.js (+1 -0)',
    );
  });
});

describe('grep', () => {
  it('understands (?i), and searches for text that is no regular expression', async () => {
    put('a.js', 'Hello();\nfoo(bar\n');
    expect(await run('grep', { pattern: '(?i)hello' })).toBe('a.js:1:Hello();');
    expect(await run('grep', { pattern: 'foo(' })).toMatch(
      /Searched for it as plain text\.\)\na\.js:2:foo\(bar/,
    );
  });

  it('says what it looked through when it finds nothing', async () => {
    put('a.js', 'Hello\n');
    put('b.js', 'x\n');
    expect(await run('grep', { pattern: 'hello' })).toBe(
      'No matches in 2 files. 1 line matches with ignore_case.',
    );
    expect(await run('grep', { pattern: 'x', glob: '*.py' })).toContain('no file here matches the glob *.py');
  });

  it('names files too large to search, and searches one given by its path', async () => {
    put('big.log', `${'some line of text\n'.repeat(130_000)}needle\n`);
    expect(await run('grep', { pattern: 'needle' })).toContain('big.log');
    expect(await run('grep', { pattern: 'needle' })).toContain('Not searched');
    expect(await run('grep', { pattern: 'needle', path: 'big.log' })).toBe('big.log:130001:needle');
  });

  it('lists shared context once, and stops at what fits', async () => {
    put('a.txt', 'a\nhit\nb\nhit\nc\nd\ne\nf\nhit\n');
    expect(await run('grep', { pattern: 'hit', context: 1 })).toBe(
      'a.txt-1-a\na.txt:2:hit\na.txt-3-b\na.txt:4:hit\na.txt-5-c\n--\na.txt-8-f\na.txt:9:hit\na.txt-10-',
    );
    put('many.txt', `${'match '.repeat(30)}\n`.repeat(400));
    const out = await run('grep', { pattern: 'match', max_results: 400 });
    expect(out.length).toBeLessThan(9000);
    expect(out).toMatch(/stopped after \d+ matches, as many as fit/);
  });
});

describe('bash', () => {
  it('returns when a server is started in the background', async () => {
    const t = Date.now();
    const r = await bashTool.execute({ command: 'sleep 20 & echo started' }, ctx);
    expect(Date.now() - t).toBeLessThan(8000);
    expect(r.isError).toBe(false);
    expect(r.content).toContain('started');
    expect(r.content).toContain('background process is still running');
  });

  it('keeps the start and the end of long output, and all of it in a file', async () => {
    const node = JSON.stringify(process.execPath);
    const r = await bashTool.execute(
      {
        command: `${node} -e "console.log('FIRST ERROR'); for (let i = 0; i < 20000; i++) console.log('noise', i, 'x'.repeat(100)); console.log('THE END')"`,
      },
      ctx,
    );
    expect(r.content.length).toBeLessThan(9000);
    expect(r.content).toMatch(/^FIRST ERROR/);
    expect(r.content).toMatch(/THE END$/);
    const path = /the full output is in (.*?) \(grep/.exec(r.content)![1]!;
    expect(existsSync(path)).toBe(true);
    // Over 2 MB, beyond the old capture limit; every middle line is retained.
    expect(readFileSync(path, 'utf8')).toBe(
      'FIRST ERROR\n' +
        Array.from({ length: 20000 }, (_, i) => `noise ${i} ${'x'.repeat(100)}\n`).join('') +
        'THE END\n',
    );
    expect(await run('grep', { pattern: 'noise 9999 ', path })).toContain('noise 9999');
    if (!win) expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('explicitly labels the saved file as incomplete if the bounded capture discards output', async () => {
    const node = JSON.stringify(process.execPath);
    const r = await bashTool.execute(
      {
        command: `${node} -e "console.log('FIRST ERROR'); for (let i = 0; i < 12000; i++) console.log('noise', i, 'x'.repeat(1000)); console.log('THE END')"`,
      },
      ctx,
    );
    expect(r.content.length).toBeLessThan(9000);
    expect(r.content).toMatch(/^FIRST ERROR/);
    expect(r.content).toMatch(/THE END$/);
    expect(r.content).toContain('capture limit exceeded');
    expect(r.content).not.toContain('the full output is in');
    const path = /only the retained output is in (.*?) \(grep/.exec(r.content)![1]!;
    const saved = readFileSync(path, 'utf8');
    expect(saved).toContain('characters dropped');
    expect(saved).toContain('FIRST ERROR');
    expect(saved).toContain('THE END');
    expect(saved).not.toContain('noise 1000 ');
  });

  it('decodes characters that arrive in two pieces', async () => {
    const node = JSON.stringify(process.execPath);
    const script =
      'const b = Buffer.from([0xe2, 0x9c, 0x93]); process.stdout.write(b.subarray(0, 1)); setTimeout(() => process.stdout.write(b.subarray(1)), 150)';
    expect((await bashTool.execute({ command: `${node} -e "${script}"` }, ctx)).content).toBe('✓');
  });

  it('leaves out colours and the steps of a progress bar', () => {
    expect(cleanOutput('\x1b[31mred\x1b[0m\r\n10%\r50%\r100%\ndone\x1b]0;title\x07')).toBe('red\n100%\ndone');
    const b = new HeadTail(5, 10);
    b.add('0123456789');
    b.add('abcdefghijklmnop');
    expect(b.truncated).toBe(true);
    expect(b.text()).toBe('01234\n[… 11 characters dropped …]\nghijklmnop');
    expect(b.end(3)).toBe('nop');
    const s = shorten(lines(1000), 2000);
    expect(s.length).toBeLessThanOrEqual(2000);
    expect(s).toMatch(/^line 1\n[\s\S]*lines left out here[\s\S]*line 1000$/);
  });
});

describe('a call with the wrong parameters', () => {
  it('is refused with the parameters the tool takes', () => {
    const r = registry.parse('read', { path: 'a', start_line: 50 });
    expect(r).toEqual({
      ok: false,
      error:
        'Invalid input for read: there is no parameter "start_line"\n' +
        'Parameters: path (string), offset (integer, optional), limit (integer, optional)',
    });
    expect(registry.parse('grep', {})).toMatchObject({
      ok: false,
      error: expect.stringMatching(/^Invalid input for grep: pattern: .*\nParameters: pattern \(string\)/),
    });
  });

  it('is let through for words about the call, and for edits, which say what they ignored', async () => {
    expect(registry.parse('read', { path: 'a', description: 'look' })).toMatchObject({ ok: true });
    const p = new ScriptedProvider([
      callTool('a', 'write', { path: 'n.txt', content: 'x', mode: '644' }),
      say('ok'),
    ]);
    const { agent } = makeAgent(ws.dir, p);
    await agent.run('write it');
    expect(get('n.txt')).toBe('x');
    expect(JSON.stringify(p.requests[1]!.messages.at(-1))).toContain('there is no parameter \\"mode\\"');
  });
});
