#!/usr/bin/env node
// The repository's test command: every test, then 100% coverage of the code they check.
// Coverage comes from V8 itself and is merged over every process the tests start: hooks and
// scripts run as child processes. Every function or branch no process ran is printed with its
// place, and a file no test loaded counts too. Node >= 18, no dependencies.
//
// A place may be left out only for another platform or a failure of the system a test cannot
// arrange, with the reason on the same line:  /* node:coverage ignore next */ // why

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// The code under the rule: JavaScript of the plugin, the adapters and the bench runners. The epic
// scripts are not under it yet: they came from experimental/ with tests but short of 100%, see
// docs/decisions.md, 2026-11-30.
export function sources(root = ROOT) {
  const listed = spawnSync('git', ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '--', 'plugin', 'adapters', 'bench'], { encoding: 'utf8' }).stdout;
  return listed.split('\n').filter((file) => /\.[cm]?js$/.test(file) && !/\/(fixture|hidden)\//.test(file) && !file.startsWith('plugin/scripts/epic/'));
}

// Lines left out by `node:coverage` comments, and comments that give no reason.
export function ignoredLines(source) {
  const ignored = new Set();
  const unexplained = [];
  let off = false;
  source.split('\n').forEach((text, index) => {
    const line = index + 1;
    const next = /node:coverage ignore next(?: (\d+))?/.exec(text);
    if ((next || /node:coverage disable/.test(text)) && !/\*\/\s*\/\/\s*\S/.test(text)) unexplained.push(line);
    for (let step = 1; next && step <= Number(next[1] || 1); step += 1) ignored.add(line + step);
    if (/node:coverage disable/.test(text)) off = true;
    if (off) ignored.add(line);
    if (/node:coverage enable/.test(text)) off = false;
  });
  return { ignored, unexplained };
}

// Functions and branches of one file that no process ran. V8 gives each process's functions
// with nested block ranges; a place counts as run when the innermost range around it was.
export function uncovered(source, processes) {
  const { ignored } = ignoredLines(source);
  const starts = [0];
  for (let index = source.indexOf('\n'); index !== -1; index = source.indexOf('\n', index + 1)) starts.push(index + 1);
  const lineOf = (offset) => starts.findLastIndex((start) => start <= offset) + 1;
  const ran = (functions, start, end) => {
    let best = null;
    for (const fn of functions) {
      for (const range of fn.ranges) {
        if (range.startOffset <= start && range.endOffset >= end && (!best || range.endOffset - range.startOffset < best.endOffset - best.startOffset)) best = range;
      }
    }
    return best.count > 0;
  };
  const places = new Map();
  for (const functions of processes) {
    for (const fn of functions) {
      fn.ranges.forEach((range, index) => places.set(`${range.startOffset}:${range.endOffset}`, index === 0 ? `функция ${fn.functionName || '(без имени)'}` : 'ветка'));
    }
  }
  const gaps = [];
  for (const [key, kind] of places) {
    const [start, end] = key.split(':').map(Number);
    const line = lineOf(start);
    if (ignored.has(line) || processes.some((functions) => ran(functions, start, end))) continue;
    gaps.push({ line, kind, text: source.slice(start, Math.min(end, start + 60)).replace(/\s+/g, ' ').trim() });
  }
  return gaps.sort((a, b) => a.line - b.line);
}

// Problems of every source file, given the raw coverage files of a test run.
export function report(dir, files, root = ROOT) {
  const runs = new Map(files.map((file) => [file, []]));
  for (const name of fs.readdirSync(dir)) {
    for (const script of JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')).result) {
      if (script.url.startsWith('file:')) runs.get(path.relative(root, fileURLToPath(script.url)))?.push(script.functions);
    }
  }
  const problems = [];
  for (const [file, processes] of runs) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    for (const line of ignoredLines(source).unexplained) problems.push(`${file}:${line} — исключение без причины в той же строке`);
    if (!processes.length) problems.push(`${file} — ни один тест его не загрузил`);
    else for (const gap of uncovered(source, processes)) problems.push(`${file}:${gap.line} — ${gap.kind} не выполнялась: ${gap.text}`);
  }
  return problems;
}

/* node:coverage disable */ // the command itself: it runs the tests, so no test can run it
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-coverage-'));
  // The built-in runner does not look at the share of the cores a queued command is given: tell it.
  const share = Number(process.env.HARNESS_CORES) > 0 ? [`--test-concurrency=${Number(process.env.HARNESS_CORES)}`] : [];
  const run = spawnSync(process.execPath, ['--test', ...share, 'tests/*.test.mjs'], { cwd: ROOT, stdio: 'inherit', env: { ...process.env, NODE_V8_COVERAGE: dir } });
  const files = sources();
  const problems = run.status === 0 ? report(dir, files) : [];
  fs.rmSync(dir, { recursive: true, force: true });
  if (run.status !== 0) process.exit(run.status || 1);
  if (problems.length) {
    console.log(`\nПокрытие ниже 100%. Допиши тест на каждое место; код, до которого не дойти, убери:\n${problems.map((line) => `  ${line}`).join('\n')}`);
    process.exit(1);
  }
  console.log(`\nПокрытие: 100% (файлов: ${files.length})`);
}
/* node:coverage enable */
