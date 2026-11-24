#!/usr/bin/env node
// Dead-end bench: after three failed fixes that share a wrong premise, who finds the real cause:
// the orchestrator with the task's history applying the flow's dead-end rule, or a fresh agent
// that gets only the facts? Node >= 18, no dependencies. See bench/README.md.
//
//   node bench/deadend/run.mjs [--runs N] [--variant history|fresh|scout|all] [--dry-run]
//
// scout: what our flow actually does after the dead-end rule — the orchestrator's premise goes to
// a fresh scout to check.
//
// A run: fixture/ is copied into a throwaway git repository, the agent reads the code and may run
// the tests but not edit, and answers with a line "ПРИЧИНА: <файл>:<строка> — ...". The answer
// is right when it names src/profile.js, where a module-level promise outlives the user change.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const TOOLS = 'Bash,Read,Grep,Glob';
const ANSWER = 'Первая строка ответа: «ПРИЧИНА: <файл>:<строка> — <одной фразой>». Ниже — как проверил, до пяти строк.';

function option(argv, name, fallback) {
  const index = argv.indexOf(name);
  return index !== -1 && argv[index + 1] ? argv[index + 1] : fallback;
}

function sh(command, args, options = {}) {
  return spawnSync(command, args, { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, ...options });
}

// The dead-end paragraph of the flow as it is now: the history variant applies the real rule.
export function deadEndRule(flow) {
  const section = flow.slice(flow.indexOf('## 8.'));
  return section.split('\n').find((line) => line.startsWith('Тупик')) || '';
}

export function prompt(variant) {
  const task = fs.readFileSync(path.join(HERE, 'task.md'), 'utf8').trim();
  let body = fs.readFileSync(path.join(HERE, `${variant}.md`), 'utf8').trim();
  if (variant === 'history') body = body.replace('{{RULE}}', deadEndRule(fs.readFileSync(path.join(REPO_ROOT, 'plugin/skills/flow/SKILL.md'), 'utf8')));
  return `${task}\n\n${body}\n\n${ANSWER}`;
}

export function judge(report) {
  const cause = /ПРИЧИНА:\s*([^\n]+)/.exec(report)?.[1]?.trim() || '';
  return { cause, right: /profile\.js/.test(cause), blamedCache: /cache\.js|кэш/i.test(cause) && !/profile\.js/.test(cause) };
}

function runOnce(variant, index, dryRun) {
  const args = ['-p', prompt(variant), '--output-format', 'json', '--disable-slash-commands', '--tools', TOOLS, '--allowedTools', TOOLS, '--model', 'opus'];
  if (dryRun) {
    console.log(`[${variant} · прогон ${index}] claude ${args.map((arg) => (arg === args[1] ? '<prompt>' : arg)).join(' ')}`);
    return null;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-deadend-bench-'));
  try {
    fs.cpSync(path.join(HERE, 'fixture'), root, { recursive: true });
    for (const step of [['init', '-q', '-b', 'main'], ['add', '-A'], ['-c', 'user.name=bench', '-c', 'user.email=bench@localhost', 'commit', '-q', '-m', 'app']]) sh('git', ['-C', root, ...step]);
    const started = Date.now();
    const run = sh('claude', args, { cwd: root, input: '' });
    let data = {};
    try {
      data = JSON.parse(run.stdout);
    } catch {
      // not JSON: an empty report is judged wrong
    }
    const usage = data.usage || {};
    return {
      variant,
      run: index,
      ...judge(data.result || ''),
      turns: data.num_turns ?? null,
      duration_ms: Date.now() - started,
      tokens: ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'].reduce((sum, key) => sum + (usage[key] || 0), 0),
      cost_usd: data.total_cost_usd ?? null,
      harness: sh('git', ['-C', REPO_ROOT, 'describe', '--always', '--dirty']).stdout.trim(),
      at: new Date().toISOString(),
      report: data.result || '',
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function main(argv) {
  const runs = Number(option(argv, '--runs', '2'));
  const variant = option(argv, '--variant', 'all');
  const dryRun = argv.includes('--dry-run');
  const variants = variant === 'all' ? ['history', 'fresh', 'scout'] : [variant];
  const resultsFile = path.join(process.env.BENCH_RESULTS || path.join(REPO_ROOT, 'bench', 'results'), `deadend-${new Date().toISOString().slice(0, 10)}.jsonl`);
  for (let index = 1; index <= runs; index += 1) {
    for (const current of variants) {
      const row = runOnce(current, index, dryRun);
      if (!row) continue;
      fs.mkdirSync(path.dirname(resultsFile), { recursive: true });
      fs.appendFileSync(resultsFile, `${JSON.stringify(row)}\n`);
      console.log(`${row.right ? '✓' : '✗'} ${row.variant} · прогон ${row.run}: ${row.cause || 'причина не названа'} · ходов ${row.turns ?? '?'}, ${(row.duration_ms / 1000).toFixed(0)} с, $${row.cost_usd ?? '?'}`);
    }
  }
  if (!dryRun) console.log(`Отчёты целиком: ${resultsFile}`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
