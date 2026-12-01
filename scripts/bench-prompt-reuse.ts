// How much of the conversation a llama.cpp server has to read again on each step, measured on a real task.
//
//   npx tsx scripts/bench-prompt-reuse.ts --model llamacpp/qwen3.8-27b        your own server and settings
//   npx tsx scripts/bench-prompt-reuse.ts --emulate test/fixtures/templates/Qwen3.5-4B.jinja
//                                                                              no model: an emulated llama.cpp
//   --harness <checkout>   run another version of NexusHarness (scripts/bench-prompt-reuse.sh compares three)
//   --label <name> --json <file>   name the run and save its numbers;  --compare a.json b.json ...  print a table
//   --pp <tokens/s>        prompt-reading speed used to turn emulated tokens into seconds (default 400)
//   --hybrid               emulate a hybrid model (Qwen 3.5 and later), which rewinds only to llama.cpp checkpoints
//   --steps <n>            tool steps in the emulated model's first turn (default 12)
//   --slot <id>            dedicated idle llama.cpp slot for a cold live comparison on a multi-slot server
//   --calm                 the emulated model stays within its reasoning budget and looks at no image
//
// The task (three messages, in a throw-away folder): read a config file, two sources and an image, write a
// summary and end with a codename from the first file; then add that codename to the summary without reading the
// file again; then answer from memory. Your config (providers, reasoning settings) is used as it is; sessions,
// lessons and other state are kept apart from your real ones.
//
// Every request to the server is timed at the HTTP level, so any version of the harness can be measured the same
// way: time to the first generated token (progress reports excluded), prompt tokens, how many the server took
// from its cache, and how many it had to read ("fresh").
import { deflateSync } from 'node:zlib';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type * as PathsModule from '../src/paths.js';
import type * as RuntimeModule from '../src/runtime.js';

const { values: args, positionals } = parseArgs({
  options: {
    model: { type: 'string' },
    emulate: { type: 'string' },
    harness: { type: 'string' },
    label: { type: 'string' },
    json: { type: 'string' },
    compare: { type: 'boolean' },
    pp: { type: 'string', default: '400' },
    hybrid: { type: 'boolean' },
    steps: { type: 'string', default: '12' },
    calm: { type: 'boolean' },
    window: { type: 'string' },
    slot: { type: 'string' },
  },
  allowPositionals: true,
});

interface Req {
  turn: number;
  kind: string;
  promptTokens?: number;
  cached?: number;
  fresh?: number;
  ttftMs?: number;
  aborted: boolean;
}
interface Run {
  label: string;
  model: string;
  emulated: boolean;
  requests: Req[];
  turns: { seconds: number; ok: boolean; check: string }[];
}

if (args.compare) {
  compare(positionals.map((f) => JSON.parse(readFileSync(f, 'utf8')) as Run));
  process.exit(0);
}
if (!args.model && !args.emulate) {
  console.error(
    'Give --model <provider>/<model> (your server) or --emulate <template.jinja>. See the top of this file.',
  );
  process.exit(2);
}

const CODENAME = 'AMBER-HERON-62';
const here = resolve(import.meta.dirname, '..');
const harness = resolve(args.harness ?? here);
// The version under test: its own source, run as it is.
const { Runtime } = (await import(
  pathToFileURL(join(harness, 'src', 'runtime.ts')).href
)) as typeof RuntimeModule;
const { appPaths } = (await import(
  pathToFileURL(join(harness, 'src', 'paths.ts')).href
)) as typeof PathsModule;

const dir = mkdtempSync(join(tmpdir(), 'nexus-bench-'));
const work = join(dir, 'work');
for (const d of ['notes', 'src', 'assets']) mkdirSync(join(work, d), { recursive: true });
writeFileSync(
  join(work, 'notes', 'config.txt'),
  `# Release settings\nrelease codename: ${CODENAME}\n${Array.from({ length: 60 }, (_, i) => `setting_${i} = ${(i * 7919) % 1000}`).join('\n')}\n`,
);
writeFileSync(
  join(work, 'src', 'app.js'),
  `import { add } from './util.js';\n\nexport function main(argv) {\n  return add(argv.length, 1);\n}\n\nexport function banner() {\n  return 'app';\n}\n${Array.from({ length: 40 }, (_, i) => `// note ${i}: keep main small`).join('\n')}\n`,
);
writeFileSync(
  join(work, 'src', 'util.js'),
  `export const add = (a, b) => a + b;\nexport const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));\n${Array.from({ length: 40 }, (_, i) => `// helper ${i}`).join('\n')}\n`,
);
writeFileSync(join(work, 'assets', 'screen.png'), png(64, 48));
// More of a project, for the emulated model's longer turn (a real model reads what it decides to).
for (const name of ['router', 'store', 'view', 'format', 'parse', 'net'])
  writeFileSync(
    join(work, 'src', `${name}.js`),
    `export function ${name}(input) {\n  return input;\n}\n${Array.from({ length: 120 }, (_, i) => `// ${name} ${i}: ${'detail '.repeat(4 + (i % 5))}`).join('\n')}\n`,
  );

// Your settings, in a home of its own (sessions, lessons and state start empty for every version).
const home = join(dir, 'home');
mkdirSync(join(home, 'config'), { recursive: true });
const userCfg = join(appPaths(process.env).config, 'config.json');
if (existsSync(userCfg)) copyFileSync(userCfg, join(home, 'config', 'config.json'));
const env = { ...process.env, NEXUS_HOME: home };

let spec = args.model ?? '';
let emulated: typeof fetch | undefined;
let slot: number | undefined;
// The emulator can report prefill even for old clients which never requested progress.
let emulatorUsage: (() => { promptTokens: number; cached: number; fresh: number }) | undefined;
const overrides: Record<string, unknown> = { approval: { mode: 'auto' }, browser: { enabled: false } };
if (args.emulate) {
  const { LlamaEmulator } = await import(
    pathToFileURL(join(here, 'test', 'support', 'llama-emulator.ts')).href
  );
  const emu = new LlamaEmulator({
    template: readFileSync(resolve(args.emulate), 'utf8'),
    replies: scriptedModel(),
    hybrid: !!args.hybrid,
  });
  // In-process, so a request the harness stops (a reasoning budget) is stopped at once, as on a real server.
  emulated = emu.fetch;
  emulatorUsage = () => {
    const served = emu.served.at(-1)!;
    const promptTokens = Math.ceil(served.prompt.length / 4);
    const cached = Math.ceil(served.cachedChars / 4);
    return { promptTokens, cached, fresh: promptTokens - cached };
  };
  spec = 'emu/emulated';
  overrides.providers = { emu: { type: 'openai', baseUrl: 'http://emulated.local/v1' } };
  // Room for the long emulated turn without compaction, which would change what is compared.
  overrides.contextWindows = { [spec]: 262144 };
}
if (args.window) overrides.contextWindows = { [spec]: Number(args.window) };
overrides.model = spec;

// ---- every request to the server, timed ----------------------------------------------------------------------
const requests: Req[] = [];
let turn = 0;
const realFetch = globalThis.fetch;
const instrument = (base: typeof fetch) =>
  (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.endsWith('/chat/completions') || !init?.body) return base(input, init);
    const body = JSON.parse(String(init.body)) as { messages: Record<string, unknown>[] };
    if (!requests.length && !args.emulate) slot = await resetSlot(url, init.headers);
    if (slot !== undefined) init = { ...init, body: JSON.stringify({ ...body, id_slot: slot }) };
    const r: Req = { turn, kind: kindOf(body.messages), aborted: false };
    requests.push(r);
    const t0 = performance.now();
    const res = await base(input, init);
    if (emulatorUsage && res.ok) Object.assign(r, emulatorUsage());
    if (!res.body) return res;
    let buf = '';
    const dec = new TextDecoder();
    const watch = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buf += dec.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith('data:') || line === 'data: [DONE]') continue;
          try {
            const c = JSON.parse(line.slice(5)) as {
              choices?: {
                delta?: {
                  content?: string | null;
                  reasoning_content?: string;
                  reasoning?: string;
                  tool_calls?: unknown[];
                };
              }[];
              prompt_progress?: { total?: number; cache?: number };
              usage?: { prompt_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
              timings?: { prompt_n?: number; cache_n?: number };
            };
            const progress = c.prompt_progress;
            if (typeof progress?.total === 'number' && typeof progress.cache === 'number') {
              r.promptTokens = progress.total;
              r.cached = progress.cache;
              r.fresh = progress.total - progress.cache;
            }
            const d = c.choices?.[0]?.delta;
            // The first generated token: progress reports carry an empty delta and do not count.
            if (
              r.ttftMs === undefined &&
              d &&
              (d.content || d.reasoning_content || d.reasoning || d.tool_calls?.length)
            )
              r.ttftMs = Math.round(performance.now() - t0);
            if (c.usage?.prompt_tokens !== undefined) r.promptTokens = c.usage.prompt_tokens;
            const cached = c.timings?.cache_n ?? c.usage?.prompt_tokens_details?.cached_tokens;
            if (cached !== undefined) r.cached = cached;
            if (c.timings?.prompt_n !== undefined) r.fresh = c.timings.prompt_n;
          } catch {
            /* not JSON */
          }
        }
        controller.enqueue(chunk);
      },
      flush() {
        if (r.fresh === undefined && r.promptTokens !== undefined && r.cached !== undefined)
          r.fresh = r.promptTokens - r.cached;
      },
    });
    init.signal?.addEventListener('abort', () => (r.aborted = true));
    return new Response(res.body.pipeThrough(watch), { status: res.status, headers: res.headers });
  }) as typeof fetch;
// Your server: every fetch is watched. The emulator: its own fetch, handed to the harness.
if (!emulated) globalThis.fetch = instrument(realFetch);

/** What came just before this request: why the server got it. */
function kindOf(messages: Record<string, unknown>[]): string {
  const last = messages.at(-1)!;
  const text = typeof last.content === 'string' ? last.content : JSON.stringify(last.content ?? '');
  const note = /\[(Reasoning budget|Loop check|Task list check)\]/.test(text);
  if (last.role === 'tool')
    return note
      ? 'note, in a tool result'
      : text.includes('image_url')
        ? 'image, in its result'
        : 'tool result';
  if (text.includes('(image output from tool)')) return 'image, as a user message';
  if (note) return 'note, as a user message';
  return messages.filter((m) => m.role === 'user').length > 1 ? 'new user message' : 'first message';
}

// ---- the task --------------------------------------------------------------------------------------------------
const rt = await Runtime.create({
  cwd: work,
  env,
  overrides,
  ...(emulated ? { fetchImpl: instrument(emulated) } : {}),
});
const lastText = () => {
  const msgs = rt.agent.session.messages();
  for (let i = msgs.length - 1; i >= 0; i--)
    if (msgs[i]!.role === 'assistant')
      return msgs[i]!.content.map((b) => (b.type === 'text' ? b.text : ''))
        .join('')
        .trim();
  return '';
};
const reads = (path: string) =>
  rt.agent.session
    .messages()
    .flatMap((m) => m.content)
    .filter((b) => b.type === 'tool_use' && JSON.stringify(b.input).includes(path)).length;

const turns: Run['turns'] = [];
async function step(prompt: string, check: () => { ok: boolean; check: string }) {
  turn++;
  const t = performance.now();
  await rt.agent.run(prompt);
  turns.push({ seconds: Math.round((performance.now() - t) / 100) / 10, ...check() });
  const last = turns.at(-1)!;
  console.log(`turn ${turn}: ${last.ok ? 'ok' : 'FAILED'} in ${last.seconds}s — ${last.check}`);
}

await step(
  'Work in this folder, one step at a time: read notes/config.txt; read src/app.js and src/util.js; look at ' +
    'assets/screen.png with the read tool and say in a few words what it shows; then write SUMMARY.md listing the ' +
    'functions each source file exports. End your reply with one line: "Codename: <the release codename from ' +
    'notes/config.txt>".',
  () => ({
    ok: lastText().includes(CODENAME),
    check: `final answer ${lastText().includes(CODENAME) ? 'has' : 'LACKS'} the codename`,
  }),
);
const readsBefore = reads('config.txt');
await step(
  'Add a last line "Codename: <codename>" to SUMMARY.md, with the codename you read earlier. Do not read ' +
    'notes/config.txt again.',
  () => {
    const file = existsSync(join(work, 'SUMMARY.md')) ? readFileSync(join(work, 'SUMMARY.md'), 'utf8') : '';
    const again = reads('config.txt') > readsBefore;
    return {
      ok: file.includes(CODENAME) && !again,
      check: `SUMMARY.md ${file.includes(CODENAME) ? 'has' : 'LACKS'} the codename; config.txt ${again ? 'WAS read again' : 'not read again'}`,
    };
  },
);
await step(
  'Without reading any file: what is the release codename, and which file exports `add`? One line.',
  () => {
    const t = lastText();
    const ok = t.includes(CODENAME) && /util\.js/.test(t);
    return { ok, check: `"${t.slice(0, 80).replace(/\s+/g, ' ')}"` };
  },
);

await rt.dispose();
globalThis.fetch = realFetch;
rmSync(dir, { recursive: true, force: true });

const run: Run = {
  label: args.label ?? (args.harness ? harness : 'this checkout'),
  model: spec,
  emulated: !!args.emulate,
  requests,
  turns,
};
if (args.json) writeFileSync(args.json, JSON.stringify(run, null, 2));
compare([run]);

// ---- reporting -------------------------------------------------------------------------------------------------
function sumMeasured(rows: Req[], key: 'fresh' | 'ttftMs'): number | undefined {
  let total = 0;
  for (const row of rows) {
    const value = row[key];
    if (value === undefined) return undefined;
    total += value;
  }
  return total;
}

function compare(runs: Run[]) {
  const pp = Number(args.pp);
  const n = (x: number | undefined) => (x === undefined ? 'unknown' : x.toLocaleString('en-US'));
  for (const r of runs) {
    console.log(
      `\n${r.label} — ${r.model}${r.emulated ? ` (emulated; seconds at ${pp} prompt tokens/s)` : ''}`,
    );
    console.log('  turn  request after                prompt   cached    fresh   first token');
    for (const q of r.requests)
      console.log(
        `  ${String(q.turn).padStart(4)}  ${q.kind.padEnd(26)} ${n(q.promptTokens).padStart(8)} ${n(q.cached).padStart(8)} ${n(q.fresh).padStart(8)}   ${
          r.emulated
            ? q.fresh === undefined
              ? 'unknown'
              : `${(q.fresh / pp).toFixed(1)}s*`
            : q.ttftMs === undefined
              ? '-'
              : `${(q.ttftMs / 1000).toFixed(1)}s`
        }${q.aborted ? '  (stopped at the reasoning budget)' : ''}`,
      );
  }
  console.log('\nSummary');
  console.log('  version            requests  fresh tokens  first-token wait  turns   quality');
  for (const r of runs) {
    const fresh = sumMeasured(r.requests, 'fresh');
    const measured = r.emulated ? fresh : sumMeasured(r.requests, 'ttftMs');
    const wait =
      measured === undefined
        ? 'unknown'
        : `${(measured / (r.emulated ? pp : 1000)).toFixed(1)}s${r.emulated ? '*' : ''}`;
    console.log(
      `  ${r.label.padEnd(18)} ${String(r.requests.length).padStart(8)}  ${n(fresh).padStart(12)}  ${wait.padStart(16)}  ${r.turns
        .map((t) => `${t.seconds}s`)
        .join(' ')
        .padStart(6)}  ${
        r.turns.every((t) => t.ok)
          ? 'all checks pass'
          : r.turns
              .map((t, i) => (t.ok ? '' : `turn ${i + 1}: ${t.check}`))
              .filter(Boolean)
              .join('; ')
      }`,
    );
  }
  const kinds = [...new Set(runs.flatMap((r) => r.requests.map((q) => q.kind)))];
  console.log('\nFresh tokens by what came before the request');
  console.log(`  ${'request after'.padEnd(26)} ${runs.map((r) => r.label.padStart(14)).join('')}`);
  for (const k of kinds)
    console.log(
      `  ${k.padEnd(26)} ${runs
        .map((r) =>
          n(
            sumMeasured(
              r.requests.filter((q) => q.kind === k),
              'fresh',
            ),
          ).padStart(14),
        )
        .join('')}`,
    );
}

/** A dedicated, idle slot can start cold. Leave other sessions' caches alone. */
async function resetSlot(chatUrl: string, headers?: HeadersInit): Promise<number | undefined> {
  const origin = chatUrl.replace(/\/v1\/chat\/completions$|\/chat\/completions$/, '');
  try {
    const init = { headers: new Headers(headers), signal: AbortSignal.timeout(5000) };
    const res = await realFetch(`${origin}/slots`, init);
    if (!res.ok) throw new Error(`listing slots returned HTTP ${res.status}`);
    const slots = (await res.json()) as { id: number; is_processing: boolean }[];
    const selected =
      args.slot === undefined
        ? slots.length === 1
          ? slots[0]
          : undefined
        : slots.find((s) => s.id === Number(args.slot));
    if (!selected || selected.is_processing !== false)
      throw new Error('select a dedicated idle slot with --slot for a cold comparison');
    const erased = await realFetch(`${origin}/slots/${selected.id}?action=erase`, {
      ...init,
      method: 'POST',
    });
    if (!erased.ok) throw new Error(`erasing slot returned HTTP ${erased.status}`);
    console.log(`(starting cold on slot ${selected.id})`);
    return selected.id;
  } catch (err) {
    if (args.slot !== undefined) throw err;
    console.log(`(cold start unverified: ${err instanceof Error ? err.message : String(err)})`);
    return undefined;
  }
}

/** The model's side of the task, for the emulated server: what a model would do, with reasoning of its own. */
function scriptedModel() {
  const words = [
    'check',
    'file',
    'next',
    'value',
    'plan',
    'read',
    'then',
    'line',
    'export',
    'result',
    'so',
    'list',
  ];
  const think = (tag: string, n: number) => {
    let seed = [...tag].reduce((a, c) => a * 31 + c.charCodeAt(0), 7) >>> 0;
    let out = `${tag}:`;
    while (out.length < n) {
      seed = (seed * 1103515245 + 12345) >>> 0;
      out += ` ${words[seed % words.length]}${seed % 97}`;
    }
    return `${out.slice(0, n - 1).trimEnd()}.`;
  };
  const read = (path: string) => [{ name: 'read', arguments: { path } }];
  const summary =
    '# Summary\n\n- src/app.js: main, banner\n- src/util.js: add, clamp\n\nThe screenshot is a plain blue rectangle.\n';
  // Turn 1: a long turn of reads. Every fourth step reasons past the routine budget (512 tokens by default) and
  // is wrapped up; two steps look at the screenshot.
  type Reply = {
    reasoning: string;
    calls?: { name: string; arguments: Record<string, unknown> }[];
    content?: string;
  };
  const turn1: Reply[] = [{ reasoning: think('plan the task', 2600), calls: read('notes/config.txt') }];
  const sources = ['app', 'util', 'router', 'store', 'view', 'format', 'parse', 'net'];
  for (let i = 0; i < Number(args.steps); i++) {
    const image = !args.calm && (i % 10 === 4 || i % 10 === 9);
    const long = !args.calm && i % 4 === 3;
    const path = image ? 'assets/screen.png' : `src/${sources[i % sources.length]}.js`;
    turn1.push({
      reasoning: think(`step ${i}`, long ? 6000 : 1200 + (i % 3) * 300),
      calls: read(path),
    });
  }
  turn1.push(
    {
      reasoning: think('write summary', 1500),
      calls: [{ name: 'write', arguments: { path: 'SUMMARY.md', content: summary } }],
    },
    {
      reasoning: think('finish', 800),
      content: `Wrote SUMMARY.md. The image is a plain blue rectangle.\nCodename: ${CODENAME}`,
    },
  );
  return [
    ...turn1,
    // Turn 2
    {
      reasoning: think('append the codename', 1800),
      calls: [
        { name: 'write', arguments: { path: 'SUMMARY.md', content: `${summary}\nCodename: ${CODENAME}\n` } },
      ],
    },
    { reasoning: think('done two', 600), content: `Added "Codename: ${CODENAME}" to SUMMARY.md.` },
    // Turn 3
    { reasoning: think('recall', 700), content: `${CODENAME}; src/util.js exports add.` },
  ];
}

/** A small valid PNG: a blue rectangle. */
function png(w: number, h: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, Buffer.from([40, 90, 200]))]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
