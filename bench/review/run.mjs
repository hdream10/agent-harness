#!/usr/bin/env node
// Review bench: does the reviewer still catch the seeded defects after a change to the review rules?
// Node >= 18, no dependencies. See bench/README.md, section "Стенд ревью".
//
//   node bench/review/run.mjs [--base <git ref>] [--runs N] [--uncommitted [--diff <command>]] [--case <dir>] [--dry-run]
//
// A run: a throwaway repository is built from fixture/ (main = base, feature = the change),
// the reviewer reads its role and the review rules from a snapshot (the working tree, and the
// given ref with --base), reviews main...feature headless, and its findings are scored
// against expected.json. With --uncommitted the change is left in the working tree, its new
// files untracked: in the flow, review runs before the commit. One JSON line per run goes to bench/results/review-<date>.jsonl.
//
// --case takes a real change from outside this repository: <dir>/repo.git with branches `base` and
// `change`, plus task.md and expected.json. Work code stays on the machine, the runner is shared.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { counts, parseFindings, passed, score } from './score.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const RULES = {
  'reviewer.md': 'plugin/agents/reviewer.md',
  'review.md': 'plugin/skills/review/SKILL.md',
  'checklist.md': 'plugin/skills/review/checklist.md',
};
const TOOLS = 'Bash,Read,Grep,Glob';

function option(argv, name, fallback) {
  const index = argv.indexOf(name);
  return index !== -1 && argv[index + 1] ? argv[index + 1] : fallback;
}

function sh(command, args, options = {}) {
  return spawnSync(command, args, { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, ...options });
}

// The role and the rules as they were at `ref`, or as they are now when `ref` is null.
function snapshot(ref, dir) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, source] of Object.entries(RULES)) {
    let text;
    if (ref) {
      const shown = sh('git', ['-C', REPO_ROOT, 'show', `${ref}:${source}`]);
      if (shown.status !== 0) throw new Error(`нет ${source} в ${ref}: ${shown.stderr.trim()}`);
      text = shown.stdout;
    } else {
      text = fs.readFileSync(path.join(REPO_ROOT, source), 'utf8');
    }
    fs.writeFileSync(path.join(dir, name), text.replaceAll('${CLAUDE_PLUGIN_ROOT}/skills/review/checklist.md', path.join(dir, 'checklist.md')));
  }
  return /^model:\s*(\S+)/m.exec(fs.readFileSync(path.join(dir, 'reviewer.md'), 'utf8'))?.[1];
}

function buildRepo(dir, uncommitted, caseDir) {
  const git = (...args) => {
    const res = sh('git', ['-C', dir, '-c', 'user.name=bench', '-c', 'user.email=bench@localhost', ...args]);
    if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr}`);
  };
  if (caseDir) {
    git('clone', '-q', '--no-checkout', path.join(caseDir, 'repo.git'), '.');
    git('checkout', '-q', '-b', 'main', 'origin/base');
    git('checkout', '-q', '-b', 'feature', 'origin/change');
    git('remote', 'remove', 'origin');
    return;
  }
  fs.cpSync(path.join(HERE, 'fixture', 'base'), dir, { recursive: true });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'feature');
  fs.cpSync(path.join(HERE, 'fixture', 'feature'), dir, { recursive: true });
  if (uncommitted) return;
  git('add', '-A');
  git('commit', '-q', '-m', 'feat: refunds, recent history and session reconnect');
}

function prompt(rules, uncommitted, diff, caseDir) {
  return [
    `Ты ревьюер. Сначала прочитай описание своей роли: ${path.join(rules, 'reviewer.md')}.`,
    `Скилл harness:review в этом прогоне лежит файлом ${path.join(rules, 'review.md')}: читай его вместо загрузки скилла. Чек-лист — по пути, указанному в нём.`,
    `Репозиторий — текущая папка. ${uncommitted ? (diff ? `Дифф: ${diff}.` : 'Изменения — в рабочей копии ветки feature относительно main, ещё не закоммичены.') : 'Дифф: git diff main...feature.'} Правила проекта: ${caseDir ? 'AGENTS.md или CLAUDE.md в корне, если есть' : 'AGENTS.md в корне'}.`,
    '',
    fs.readFileSync(path.join(caseDir || HERE, 'task.md'), 'utf8').trim(),
    '',
    `Круг 1. Ничего не правь. ${caseDir ? 'Зависимости не установлены: тесты не запускай, проверяй чтением.' : 'Тестов в проекте нет, запускать нечего.'} Верни только находки в формате правил и строку итога.`,
  ].join('\n');
}

function claudeArgs(text, rules, model) {
  const args = ['-p', text, '--output-format', 'json', '--disable-slash-commands', '--tools', TOOLS, '--allowedTools', TOOLS, '--add-dir', rules];
  if (model && model !== 'inherit') args.push('--model', model);
  return [...args, ...(process.env.BENCH_CLAUDE_FLAGS || '').split(/\s+/).filter(Boolean)];
}

function runOnce(variant, ref, index, defects, { dryRun, uncommitted, diff, caseDir }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-review-bench-'));
  const rules = path.join(root, 'rules');
  const repo = path.join(root, 'repo');
  try {
    const model = snapshot(ref, rules);
    const args = claudeArgs(prompt(rules, uncommitted, diff, caseDir), rules, model);
    if (dryRun) {
      console.log(`[${variant} · прогон ${index}] правила: ${ref ? `коммит ${ref}` : 'рабочая копия'}`);
      console.log(`  репозиторий из ${caseDir || 'bench/review/fixture'}: main — base, feature — изменение${uncommitted ? ' (не закоммичено, новые файлы не отслеживаются)' : ''}`);
      console.log(`  (в репозитории) claude ${args.map((arg) => (arg === args[1] ? '<prompt>' : arg)).join(' ')}`);
      return null;
    }
    fs.mkdirSync(repo);
    buildRepo(repo, uncommitted, caseDir);
    const started = Date.now();
    const run = sh('claude', args, { cwd: repo, input: '' });
    let data = {};
    try {
      data = JSON.parse(run.stdout);
    } catch {
      // not JSON: the report stays empty and the run fails below
    }
    const report = data.result || '';
    const findings = parseFindings(report);
    const scored = score(findings, defects);
    const usage = data.usage || {};
    return {
      variant,
      case: caseDir ? path.basename(caseDir) : null,
      rules: ref || 'working tree',
      uncommitted,
      diff,
      run: index,
      pass: passed(scored),
      counts: counts(findings),
      scored,
      agent_exit: run.status,
      duration_ms: Date.now() - started,
      tokens: ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'].reduce((sum, key) => sum + (usage[key] || 0), 0),
      cost_usd: data.total_cost_usd ?? null,
      harness: sh('git', ['-C', REPO_ROOT, 'describe', '--always', '--dirty']).stdout.trim(),
      at: new Date().toISOString(),
      report,
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function table(rows, defects) {
  const head = ['дефект', 'ждём', ...rows.map((row) => `${row.variant}#${row.run}`)];
  const lines = defects.map((defect) => [defect.id, defect.level, ...rows.map((row) => {
    const item = row.scored.find((entry) => entry.id === defect.id);
    const mark = item.status === 'missed' ? ' ✗' : item.status === 'underrated' ? ' ↓' : '';
    return `${item.level || '—'}${mark}`;
  })]);
  lines.push(['блок/важн/мел', '', ...rows.map((row) => row.counts)]);
  const widths = head.map((_, column) => Math.max(...[head, ...lines].map((line) => String(line[column]).length)));
  return [head, ...lines].map((line) => line.map((cell, column) => String(cell).padEnd(widths[column])).join('  ')).join('\n');
}

function main(argv) {
  const base = option(argv, '--base', null);
  const runs = Number(option(argv, '--runs', '2'));
  const dryRun = argv.includes('--dry-run');
  const uncommitted = argv.includes('--uncommitted');
  const diff = option(argv, '--diff', null);
  const caseArg = option(argv, '--case', null);
  const caseDir = caseArg ? path.resolve(caseArg) : null;
  if (caseDir && uncommitted) throw new Error('--uncommitted с --case не поддерживается: изменение случая берётся из коммита');
  const { defects } = JSON.parse(fs.readFileSync(path.join(caseDir || HERE, 'expected.json'), 'utf8'));
  const variants = base ? [['base', base], ['current', null]] : [['current', null]];
  const resultsFile = path.join(process.env.BENCH_RESULTS || path.join(REPO_ROOT, 'bench', 'results'), `review-${new Date().toISOString().slice(0, 10)}.jsonl`);

  const rows = [];
  for (let index = 1; index <= runs; index += 1) {
    for (const [variant, ref] of variants) {
      const row = runOnce(variant, ref, index, defects, { dryRun, uncommitted, diff, caseDir });
      if (!row) continue;
      rows.push(row);
      fs.mkdirSync(path.dirname(resultsFile), { recursive: true });
      fs.appendFileSync(resultsFile, `${JSON.stringify(row)}\n`);
      console.log(`${row.pass ? '✓' : '✗'} ${variant} · прогон ${index}: находки ${row.counts}, ${(row.duration_ms / 1000).toFixed(0)} с, токенов с кэшем ${row.tokens}, $${row.cost_usd ?? '?'}`);
    }
  }
  if (dryRun) return 0;
  console.log(`\n${table(rows, defects)}\n\n✗ — не найден, ↓ — уровень ниже ожидаемого. Отчёты целиком: ${resultsFile}`);
  return rows.filter((row) => row.variant === 'current').every((row) => row.pass) ? 0 : 1;
}

process.exit(main(process.argv.slice(2)));
