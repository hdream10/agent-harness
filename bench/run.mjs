#!/usr/bin/env node
// harness bench runner: one task, with and without the harness, measured the same way.
// Node >= 18, no dependencies. See bench/README.md for the protocol.
//
//   node bench/run.mjs bench/tasks/<task> [--tool claude|codex] [--variant plugin|bare|both]
//                                         [--runs N] [--dry-run]
//
// A run: fresh detached worktree of the task's repo at its ref -> agent works headless ->
// hidden tests are copied in and the check command decides pass/fail -> one JSON line
// is appended to bench/results/<date>.jsonl -> the worktree is removed.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(REPO_ROOT, 'plugin');
// Headless runs have nobody to answer: both variants get the same instruction.
const SUFFIX = '\n\nЭто прогон без человека: пересказ считай согласованным, вопросы записывай в отчёт и продолжай по рекомендованному варианту.';

function option(argv, name, fallback) {
  const index = argv.indexOf(name);
  return index !== -1 && argv[index + 1] ? argv[index + 1] : fallback;
}

function sh(command, args, options = {}) {
  return spawnSync(command, args, { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, ...options });
}

function agentCommand(tool, variant, worktree, prompt, lastMessageFile) {
  if (tool === 'codex') {
    return { command: 'codex', args: ['exec', '-C', worktree, '--sandbox', 'workspace-write', '--json', '-o', lastMessageFile, ...extraFlags('BENCH_CODEX_FLAGS', ''), prompt] };
  }
  const args = ['-p', prompt, '--output-format', 'json', ...extraFlags('BENCH_CLAUDE_FLAGS', '--permission-mode acceptEdits')];
  if (variant === 'plugin') args.push('--plugin-dir', PLUGIN);
  return { command: 'claude', args };
}

function extraFlags(name, fallback) {
  return (process.env[name] ?? fallback).split(/\s+/).filter(Boolean);
}

function metrics(tool, stdout, lastMessageFile) {
  if (tool === 'codex') {
    const usage = { input: 0, output: 0 };
    let turns = 0;
    for (const line of stdout.split('\n')) {
      try {
        const event = JSON.parse(line);
        if (event.type !== 'turn.completed') continue;
        turns += 1;
        usage.input += event.usage?.input_tokens || 0;
        usage.output += event.usage?.output_tokens || 0;
      } catch {
        // not a JSON line
      }
    }
    const report = fs.existsSync(lastMessageFile) ? fs.readFileSync(lastMessageFile, 'utf8') : '';
    return { turns, tokens_in: usage.input, tokens_out: usage.output, cost_usd: null, report };
  }
  try {
    const data = JSON.parse(stdout);
    return { turns: data.num_turns ?? null, tokens_in: data.usage?.input_tokens ?? null, tokens_out: data.usage?.output_tokens ?? null, cost_usd: data.total_cost_usd ?? null, report: data.result || '' };
  } catch {
    return { turns: null, tokens_in: null, tokens_out: null, cost_usd: null, report: '' };
  }
}

function runOnce(task, taskDir, tool, variant, index, dryRun) {
  const worktree = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-bench-')), 'repo');
  const prompt = fs.readFileSync(path.join(taskDir, task.prompt || 'prompt.md'), 'utf8').trim() + SUFFIX;
  const lastMessageFile = path.join(path.dirname(worktree), 'last-message.txt');
  const agent = agentCommand(tool, variant, worktree, prompt, lastMessageFile);
  const repo = path.resolve(taskDir, task.repo);

  if (dryRun) {
    console.log(`[${task.id} · ${tool} · ${variant} · прогон ${index}]`);
    console.log(`  git -C ${repo} worktree add --detach ${worktree} ${task.ref}`);
    if (tool === 'codex' && variant === 'plugin') console.log(`  node adapters/codex/build.mjs --project ${worktree}`);
    console.log(`  (в ${worktree}) ${agent.command} ${agent.args.map((arg) => (arg === prompt ? '<prompt>' : arg)).join(' ')}`);
    console.log(`  скрытые тесты: ${task.hidden || 'hidden'} -> worktree, затем: ${task.check}`);
    return null;
  }

  const added = sh('git', ['-C', repo, 'worktree', 'add', '--detach', worktree, task.ref]);
  if (added.status !== 0) throw new Error(`не удалось создать worktree: ${added.stderr}`);
  try {
    if (tool === 'codex' && variant === 'plugin') {
      const installed = sh(process.execPath, [path.join(REPO_ROOT, 'adapters', 'codex', 'build.mjs'), '--project', worktree]);
      if (installed.status !== 0) throw new Error(`не удалось установить harness для Codex: ${installed.error || installed.stderr}`);
    }
    const started = Date.now();
    const run = sh(agent.command, agent.args, { cwd: worktree, input: '' });
    const duration = Date.now() - started;
    const measured = metrics(tool, run.stdout || '', lastMessageFile);

    const hidden = path.join(taskDir, task.hidden || 'hidden');
    if (fs.existsSync(hidden)) fs.cpSync(hidden, worktree, { recursive: true });
    const check = sh('sh', ['-c', task.check], { cwd: worktree });

    return {
      task: task.id,
      tool,
      variant,
      run: index,
      pass: check.status === 0,
      agent_exit: run.status,
      duration_ms: duration,
      turns: measured.turns,
      tokens_in: measured.tokens_in,
      tokens_out: measured.tokens_out,
      cost_usd: measured.cost_usd,
      review_rounds: Number(/кругов ревью:\s*(\d+)/i.exec(measured.report)?.[1]) || null,
      escalated: /НУЖНО ТВОЁ РЕШЕНИЕ/.test(measured.report),
      harness: sh('git', ['-C', REPO_ROOT, 'describe', '--always', '--dirty']).stdout.trim(),
      at: new Date().toISOString(),
    };
  } finally {
    sh('git', ['-C', repo, 'worktree', 'remove', '--force', worktree]);
  }
}

function main(argv) {
  const taskDir = path.resolve(argv.find((arg) => !arg.startsWith('--') && fs.existsSync(path.join(arg, 'task.json'))) || '');
  if (!fs.existsSync(path.join(taskDir, 'task.json'))) {
    console.log('Укажи папку задачи с task.json: node bench/run.mjs bench/tasks/<задача> [--tool claude|codex] [--variant plugin|bare|both] [--runs N] [--dry-run]');
    return 2;
  }
  const task = JSON.parse(fs.readFileSync(path.join(taskDir, 'task.json'), 'utf8'));
  const tool = option(argv, '--tool', 'claude');
  const variant = option(argv, '--variant', 'both');
  const runs = Number(option(argv, '--runs', '1'));
  const dryRun = argv.includes('--dry-run');
  const variants = variant === 'both' ? ['bare', 'plugin'] : [variant];
  const resultsFile = path.join(process.env.BENCH_RESULTS || path.join(REPO_ROOT, 'bench', 'results'), `${new Date().toISOString().slice(0, 10)}.jsonl`);

  for (let index = 1; index <= runs; index += 1) {
    for (const current of variants) {
      const row = runOnce(task, taskDir, tool, current, index, dryRun);
      if (!row) continue;
      fs.mkdirSync(path.dirname(resultsFile), { recursive: true });
      fs.appendFileSync(resultsFile, `${JSON.stringify(row)}\n`);
      console.log(`${row.pass ? '✓' : '✗'} ${row.task} · ${row.tool} · ${row.variant} · прогон ${row.run}: ${(row.duration_ms / 1000).toFixed(0)} с, ходов ${row.turns ?? '?'}, $${row.cost_usd ?? '?'}`);
    }
  }
  if (!dryRun) console.log(`Результаты: ${resultsFile}`);
  return 0;
}

process.exit(main(process.argv.slice(2)));
