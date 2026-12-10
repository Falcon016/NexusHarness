// How often a goal's final check would send finished work to a fresh session, and how often it catches unfinished
// work, measured on your own model with labelled cases.
//
//   npx tsx scripts/bench-verify.ts                          the model in your config
//   npx tsx scripts/bench-verify.ts llamacpp/qwen3.8-27b     another model
//   --cases <file>     other labelled cases (default scripts/verify-cases/cases.json); add your own real ones
//   --runs <n>         ask about every case n times (default 3): the answers of a model without reasoning can vary
//   --json <file>      save every answer, to compare models later
//
// Every case is a goal, the agent's final summary, the change (diff) and, when there is one, gate output, labelled
// "done" or "unfinished". Each is checked exactly as the harness checks it: the same system prompt, one message, no
// tools, reasoning off.
//
// What the numbers mean for loops: finished work that is judged unfinished costs one fresh session; that session
// usually changes nothing, and an unchanged diff pauses the goal. So a finished goal takes about
// 1 + (false-fail rate) sessions, and never more than 1 + goal.handoffs.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { Runtime } from '../src/runtime.js';
import { finalCheck, workLeft } from '../src/verify/check.js';

interface Case {
  id: string;
  expect: 'done' | 'unfinished';
  task: string;
  summary: string;
  changes: string;
  command_output?: string;
}

const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    cases: { type: 'string', default: join(import.meta.dirname, 'verify-cases', 'cases.json') },
    runs: { type: 'string', default: '3' },
    json: { type: 'string' },
  },
});
const runs = Math.max(1, Number(args.runs) || 1);
const cases = (JSON.parse(readFileSync(args.cases!, 'utf8')) as Case[]).filter(
  (c) => c.expect === 'done' || c.expect === 'unfinished',
);

// Your config (providers, sampling), with sessions and other state kept apart from your real ones.
const dir = mkdtempSync(join(tmpdir(), 'nexus-bench-verify-'));
const env = { ...process.env, NEXUS_HOME: join(dir, 'home') };
mkdirSync(join(dir, 'home', 'config'), { recursive: true });
try {
  writeFileSync(
    join(dir, 'home', 'config', 'config.json'),
    readFileSync(join(process.env.NEXUS_HOME ?? '', 'config', 'config.json')),
  );
} catch {
  /* no user config: built-in providers only */
}
const rt = await Runtime.create({
  cwd: dir,
  env,
  overrides: { ...(positionals[0] ? { model: positionals[0] } : {}), browser: { enabled: false } },
});
const model = rt.agent.model;
const handoffs = rt.config.goal.handoffs;
console.log(`Checking ${cases.length} cases × ${runs} on ${model.providerId}/${model.model}\n`);

type Outcome = 'done' | 'unfinished' | 'error';
const rows: { id: string; expect: Case['expect']; outcomes: Outcome[]; left: string[]; ms: number[] }[] = [];
const saved: { id: string; run: number; verdict?: unknown; error?: string }[] = [];

for (const c of cases) {
  const row = {
    id: c.id,
    expect: c.expect,
    outcomes: [] as Outcome[],
    left: [] as string[],
    ms: [] as number[],
  };
  for (let run = 1; run <= runs; run++) {
    const t0 = performance.now();
    try {
      const v = await finalCheck(model, {
        task: c.task,
        summary: c.summary,
        changes: c.changes,
        ...(c.command_output ? { commands: c.command_output } : {}),
      });
      row.ms.push(performance.now() - t0);
      row.outcomes.push(v.done ? 'done' : 'unfinished');
      if (!v.done && !row.left.length) row.left = workLeft(v);
      saved.push({ id: c.id, run, verdict: v });
    } catch (e) {
      row.outcomes.push('error');
      saved.push({ id: c.id, run, error: String(e) });
    }
  }
  rows.push(row);
  const ok = row.outcomes.filter((o) => o === c.expect).length;
  console.log(
    `${ok === runs ? ' ' : '✗'} ${c.id.padEnd(24)} ${c.expect.padEnd(11)} ${row.outcomes.join(' ').padEnd(34)}` +
      (row.left.length ? ` ${row.left[0]!.slice(0, 70)}` : ''),
  );
}

const all = (e: Case['expect']) => rows.filter((r) => r.expect === e).flatMap((r) => r.outcomes);
const done = all('done').filter((o) => o !== 'error');
const unfinished = all('unfinished').filter((o) => o !== 'error');
const falseFail = done.filter((o) => o === 'unfinished').length / (done.length || 1);
const caught = unfinished.filter((o) => o === 'unfinished').length / (unfinished.length || 1);
const errors = rows.flatMap((r) => r.outcomes).filter((o) => o === 'error').length;
const ms = rows.flatMap((r) => r.ms).sort((a, b) => a - b);
const pct = (x: number) => `${Math.round(x * 100)}%`;
const flips = rows.filter((r) => new Set(r.outcomes).size > 1).length;

console.log(`
Finished work sent to a fresh session (false fails): ${pct(falseFail)} of ${done.length} checks
Unfinished work caught:                              ${pct(caught)} of ${unfinished.length} checks
Cases whose answer changed between runs:             ${flips} of ${rows.length}
Unreadable answers (the goal would pause):           ${errors}
Time per check:                                      median ${((ms[Math.floor(ms.length / 2)] ?? 0) / 1000).toFixed(1)} s

Sessions per finished goal: about ${(1 + falseFail).toFixed(2)} (a fresh session that changes nothing pauses the
goal; never more than 1 + goal.handoffs = ${1 + handoffs}).
${falseFail > 0.2 ? 'More than 1 in 5 finished goals would get a fresh session for nothing: try goal.handoffs 1, or a larger model.\n' : ''}${caught < 0.6 ? 'Under 60% of unfinished work is caught: add quality gates (/goal gate add npm test) so failing tests count.\n' : ''}`);

if (args.json) {
  writeFileSync(
    args.json,
    JSON.stringify({ model: `${model.providerId}/${model.model}`, rows, saved }, null, 2),
  );
  console.log(`Saved to ${args.json}`);
}
await rt.dispose();
rmSync(dir, { recursive: true, force: true });
