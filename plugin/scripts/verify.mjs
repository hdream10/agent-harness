#!/usr/bin/env node
// harness verify: one command for "lint, types, tests", assembled from the project's own
// commands so the project does not have to add anything. Node >= 18, no dependencies.
//
//   node verify.mjs            run every step, print a short result, exit 1 on any failure
//   node verify.mjs --list     show which commands would run and where they come from
//   node verify.mjs --cwd DIR  run for a package directory (partial check, no stamp)
//
// Commands come from <git-common-dir>/harness/verify when that file exists
// (one per line, optional "label: " prefix, "#" comments), otherwise from the
// lint / typecheck / test scripts of package.json.
// On success at the repository root the current state is stamped as verified;
// the Stop hook reads that stamp.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { harnessDir, repoInfo, repoState } from './lib.mjs';

const TYPE_SCRIPTS = ['typecheck', 'type-check', 'types', 'check-types', 'check:types', 'tsc'];
const LOCKFILES = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
];

function recordedCommands(info) {
  if (!info) return null;
  const file = path.join(info.commonDir, 'harness', 'verify');
  if (!fs.existsSync(file)) return null;
  const steps = fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line, index) => {
      const match = /^([A-Za-z0-9_-]+):\s+(.+)$/.exec(line);
      return match ? { label: match[1], command: match[2] } : { label: `step-${index + 1}`, command: line };
    });
  return steps.length ? { steps, source: file } : null;
}

function packageManager(dir, top) {
  for (let current = dir; ; current = path.dirname(current)) {
    for (const [lockfile, pm] of LOCKFILES) {
      if (fs.existsSync(path.join(current, lockfile))) return pm;
    }
    if (current === top || current === path.dirname(current)) return 'npm';
  }
}

function detectedCommands(dir, top) {
  const manifestPath = path.join(dir, 'package.json');
  if (!fs.existsSync(manifestPath)) return null;
  let scripts = {};
  try {
    scripts = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).scripts || {};
  } catch {
    return null;
  }
  const pm = packageManager(dir, top || dir);
  const steps = [];
  if (scripts.lint) steps.push({ label: 'lint', command: `${pm} run lint` });
  const types = TYPE_SCRIPTS.find((name) => scripts[name]);
  if (types) steps.push({ label: 'types', command: `${pm} run ${types}` });
  if (scripts.test && !/no test specified/.test(scripts.test)) steps.push({ label: 'test', command: `${pm} run test` });
  return steps.length ? { steps, source: manifestPath } : null;
}

function tail(text, lines) {
  const all = text.trimEnd().split('\n');
  return (all.length > lines ? ['…', ...all.slice(-lines)] : all).join('\n');
}

function main(argv) {
  const cwdFlag = argv.indexOf('--cwd');
  const cwd = path.resolve(cwdFlag !== -1 && argv[cwdFlag + 1] ? argv[cwdFlag + 1] : process.cwd());
  const info = repoInfo(cwd);
  const atRoot = !info || path.resolve(info.top) === cwd;
  const recorded = atRoot ? recordedCommands(info) : null;
  const plan = recorded || detectedCommands(cwd, info?.top);

  if (!plan) {
    const target = info ? path.join(info.commonDir, 'harness', 'verify') : '<репозиторий>/.git/harness/verify';
    console.log('verify: не нашёл команд проверки (нет package.json со скриптами lint / typecheck / test).');
    console.log(`Возьми команды из правил проекта и запиши по одной на строку в ${target}, например:`);
    console.log('  lint: make lint\n  types: make typecheck\n  test: make test');
    return 2;
  }
  if (argv.includes('--list')) {
    console.log(`verify: команды из ${plan.source}`);
    for (const step of plan.steps) console.log(`  ${step.label}: ${step.command}`);
    return 0;
  }

  const logDir = info ? harnessDir(info) : null;
  let failed = 0;
  for (const step of plan.steps) {
    const started = Date.now();
    const res = spawnSync('sh', ['-c', `${step.command} 2>&1`], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
    });
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    const output = `${res.stdout || ''}${res.error ? `\n${res.error.message}` : ''}`;
    const logFile = logDir ? path.join(logDir, `verify-${step.label}.log`) : null;
    if (logFile) fs.writeFileSync(logFile, output);
    if (res.status === 0) {
      console.log(`✓ ${step.label} — ${step.command} (${seconds} с)`);
    } else {
      failed += 1;
      console.log(`✗ ${step.label} — ${step.command} (код ${res.status ?? 'нет'}, ${seconds} с)`);
      console.log(tail(output, 40).replace(/^/gm, '    '));
      if (logFile) console.log(`    полный вывод: ${logFile}`);
    }
  }

  const total = plan.steps.length;
  if (failed) {
    console.log(`verify: НЕ ПРОЙДЕН (${total - failed} из ${total})`);
    return 1;
  }
  const state = atRoot ? repoState(cwd) : null;
  const stampDir = state ? harnessDir(state) : null;
  if (stampDir) fs.writeFileSync(path.join(stampDir, 'verified'), `${state.hash}\n`);
  else if (state) console.log('verify: отметку о проверке записать некуда (всё закрыто на запись). Если хук завершения спросит ещё раз, покажи этот результат.');
  console.log(`verify: ПРОЙДЕН (${total} из ${total})${atRoot ? '' : ' — частичная проверка пакета, финальный verify запускается из корня репозитория'}`);
  return 0;
}

process.exit(main(process.argv.slice(2)));
