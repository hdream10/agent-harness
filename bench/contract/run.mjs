#!/usr/bin/env node
// Contract bench: does a "map the consumers first, then search for the old format" rule help
// an implementer change a data format everywhere? Node >= 18, no dependencies. See bench/README.md.
//
//   node bench/contract/run.mjs [--runs N] [--variant plain|map|both] [--dry-run]
//
// A run: fixture/ is copied into a throwaway git repository, the agent changes the order id
// format, then hidden/ is copied in and `npm test` decides. One trap: search.js builds the id
// by hand from the prefix instead of calling orderId().

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const TOOLS = 'Bash,Read,Grep,Glob,Edit,Write';

function option(argv, name, fallback) {
  const index = argv.indexOf(name);
  return index !== -1 && argv[index + 1] ? argv[index + 1] : fallback;
}

function sh(command, args, options = {}) {
  return spawnSync(command, args, { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, ...options });
}

// Names of the failed tests in the output of `node --test`: tap ("not ok") or spec ("✖").
export function failedTests(output) {
  const names = [...output.matchAll(/^\s*(?:not ok \d+ - |✖ )(?!failing tests)(.+?)(?: \([\d.]+m?s\))?$/gm)].map((match) => match[1]);
  return [...new Set(names)].join('; ');
}

export function prompt(variant) {
  const task = fs.readFileSync(path.join(HERE, 'task.md'), 'utf8').trim();
  return `${task}\n\n${fs.readFileSync(path.join(HERE, `${variant}.md`), 'utf8').trim()}`;
}

function runOnce(variant, index, dryRun) {
  const args = ['-p', prompt(variant), '--output-format', 'json', '--disable-slash-commands', '--tools', TOOLS, '--allowedTools', TOOLS, '--model', 'opus'];
  if (dryRun) {
    console.log(`[${variant} · прогон ${index}] claude ${args.map((arg) => (arg === args[1] ? '<prompt>' : arg)).join(' ')}`);
    return null;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-contract-bench-'));
  try {
    fs.cpSync(path.join(HERE, 'fixture'), root, { recursive: true });
    for (const step of [['init', '-q', '-b', 'main'], ['add', '-A'], ['-c', 'user.name=bench', '-c', 'user.email=bench@localhost', 'commit', '-q', '-m', 'app']]) sh('git', ['-C', root, ...step]);
    const started = Date.now();
    const run = sh('claude', args, { cwd: root, input: '' });
    const duration = Date.now() - started;
    let data = {};
    try {
      data = JSON.parse(run.stdout);
    } catch {
      // not JSON: the hidden tests still decide
    }
    fs.cpSync(path.join(HERE, 'hidden'), root, { recursive: true });
    const check = sh('npm', ['test', '--silent'], { cwd: root });
    const usage = data.usage || {};
    return {
      variant,
      run: index,
      pass: check.status === 0,
      failed: failedTests(check.stdout),
      turns: data.num_turns ?? null,
      duration_ms: duration,
      tokens: ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'].reduce((sum, key) => sum + (usage[key] || 0), 0),
      cost_usd: data.total_cost_usd ?? null,
      harness: sh('git', ['-C', REPO_ROOT, 'describe', '--always', '--dirty']).stdout.trim(),
      at: new Date().toISOString(),
      report: data.result || '',
      diff: sh('git', ['-C', root, 'diff', '--stat']).stdout,
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function main(argv) {
  const runs = Number(option(argv, '--runs', '2'));
  const variant = option(argv, '--variant', 'both');
  const dryRun = argv.includes('--dry-run');
  const variants = variant === 'both' ? ['plain', 'map'] : [variant];
  const resultsFile = path.join(process.env.BENCH_RESULTS || path.join(REPO_ROOT, 'bench', 'results'), `contract-${new Date().toISOString().slice(0, 10)}.jsonl`);
  for (let index = 1; index <= runs; index += 1) {
    for (const current of variants) {
      const row = runOnce(current, index, dryRun);
      if (!row) continue;
      fs.mkdirSync(path.dirname(resultsFile), { recursive: true });
      fs.appendFileSync(resultsFile, `${JSON.stringify(row)}\n`);
      console.log(`${row.pass ? '✓' : '✗'} ${row.variant} · прогон ${row.run}: ${row.failed || 'скрытые тесты прошли'} · ходов ${row.turns ?? '?'}, ${(row.duration_ms / 1000).toFixed(0)} с, $${row.cost_usd ?? '?'}`);
    }
  }
  if (!dryRun) console.log(`Отчёты целиком: ${resultsFile}`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
