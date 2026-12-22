#!/usr/bin/env node
// harness verify: one command for "lint, types, tests", assembled from the project's own
// commands so the project does not have to add anything. Node >= 18, no dependencies.
//
//   node verify.mjs            run every step, print a short result, exit 1 on any failure
//   node verify.mjs --list     show which commands would run and where they come from
//   node verify.mjs --cwd DIR  run for a package directory (partial check, no stamp)
//   node verify.mjs --install  put the dependencies in place exactly as the lockfile says
//   node verify.mjs --install --clean  delete what is installed first, then install
//
// Commands come from <git-common-dir>/harness/verify when that file exists
// (one per line, optional "label: " prefix, "#" comments), otherwise from the
// lint / typecheck / test scripts of package.json. A recorded "install: " line is the
// command for --install and is not a check.
// On success at the repository root the current state is stamped as verified;
// the Stop hook reads that stamp.
//
// Jest and vitest get half of the cores (--maxWorkers=50%) unless the command sets that itself. In
// a worktree of an epic (<epic>/worktrees/<id> next to plan.json) one verify runs at a time: the
// next one waits for <epic>/verify.lock.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { harnessDir, repoInfo, repoState, verifyCommand } from './lib.mjs';

// By priority: a named check, then the project's own lint:ts, the bare compiler last.
const TYPE_SCRIPTS = ['typecheck', 'type-check', 'types', 'check-types', 'check:types', 'lint:ts', 'tsc'];
// The run CI makes goes first: it may hold a coverage threshold the plain run skips.
const TEST_SCRIPTS = ['test:ci', 'test'];
const LOCKFILES = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
];
const INSTALL = { pnpm: 'pnpm install --frozen-lockfile', yarn: 'yarn install --frozen-lockfile', bun: 'bun install --frozen-lockfile', npm: 'npm ci' };
// What each package manager leaves behind when an install has finished.
const INSTALLED = ['node_modules/.yarn-integrity', 'node_modules/.yarn-state.yml', 'node_modules/.package-lock.json', 'node_modules/.modules.yaml'];
// Output of a check that never reached the code: the dependencies are missing or incomplete.
const BROKEN_SETUP = /Cannot find module|Cannot find package|ERR_MODULE_NOT_FOUND|does not provide an export named|command not found|: not found$|Couldn't find the node_modules state file/m;
// A path the project maps itself ('./x', '@/x', '~/x', '#x') is its own code, not a package.
const OWN_MODULE = /Cannot find module '(?:\.|@\/|~\/|#)/;
// A test runner called directly, the whole command: it takes every core unless told otherwise.
const RUNNER = /^(?:\w+=\S*\s+)*(?:cross-env\s+(?:\w+=\S*\s+)*)?(?:(?:npx|bunx|pnpm\s+exec|yarn(?:\s+exec)?)\s+)?(?:jest|vitest)\b[^;&|]*$/;
const WORKERS_SET = /--maxWorkers|--max-workers|--runInBand|--no-file-parallelism|(?:^|\s)-[wi](?:[\s=]|$)/;
const POLL = 1000;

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
  if (!steps.length) return null;
  return { steps: steps.filter((step) => step.label !== 'install'), source: file, install: steps.find((step) => step.label === 'install')?.command };
}

// The nearest lockfile from the directory up to the repository root.
function lockfile(current, top) {
  for (const [name, pm] of LOCKFILES) {
    if (fs.existsSync(path.join(current, name))) return { pm, file: path.join(current, name) };
  }
  return current === top || current === path.dirname(current) ? null : lockfile(path.dirname(current), top);
}

const packageManager = (dir, top) => lockfile(dir, top)?.pm || 'npm';

function readManifest(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
}

function installCommand(dir, top) {
  if (!fs.existsSync(path.join(dir, 'package.json'))) return null;
  const lock = lockfile(dir, top || dir);
  if (!lock) return 'npm install';
  const root = path.dirname(lock.file);
  const modern = fs.existsSync(path.join(root, '.yarnrc.yml')) || /^yarn@(?:[2-9]|\d\d)/.test(readManifest(root)?.packageManager || '');
  return lock.pm === 'yarn' && modern ? 'yarn install --immutable' : INSTALL[lock.pm];
}

// Installed dependencies of a project: node_modules of the root and of every package in it.
// A directory with tracked files is somebody's source, not an install, and is left alone.
function installedDirs(root) {
  const found = [];
  const walk = (dir, depth) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      if (entry.name === 'node_modules') found.push(full);
      else if (depth < 5 && !entry.name.startsWith('.')) walk(full, depth + 1);
    }
  };
  walk(root, 0);
  return found.filter((dir) => !spawnSync('git', ['ls-files', '--', dir], { cwd: root, encoding: 'utf8' }).stdout?.trim());
}

// Why failed checks may be about the setup and not about the code, strongest evidence first.
function setupTrouble(dir, top, outputs) {
  const lock = lockfile(dir, top || dir);
  const root = lock ? path.dirname(lock.file) : dir;
  const manifest = readManifest(root);
  const wants = manifest && ['dependencies', 'devDependencies'].some((field) => Object.keys(manifest[field] || {}).length);
  if (wants && !fs.existsSync(path.join(root, 'node_modules')) && !fs.existsSync(path.join(root, '.pnp.cjs'))) return 'зависимости не установлены: нет node_modules';
  const marker = INSTALLED.map((name) => path.join(root, name)).find((file) => fs.existsSync(file));
  if (lock && marker && fs.statSync(lock.file).mtimeMs > fs.statSync(marker).mtimeMs) return `${path.basename(lock.file)} новее установленных зависимостей`;
  const line = outputs.join('\n').split('\n').find((text) => BROKEN_SETUP.test(text) && !OWN_MODULE.test(text));
  return line ? `ошибка похожа на неполную установку зависимостей («${line.trim().slice(0, 160)}»)` : null;
}

// A script that other scripts call with arguments is the tool itself under a short name
// ("tsc": "node …/bin/tsc", used as "yarn tsc -b tsconfig.lint.json"), not a check.
function isToolAlias(scripts, name) {
  const called = new RegExp(`\\b(?:yarn|pnpm|bun)(?:\\s+run)?\\s+${name}\\s+-|\\bnpm\\s+run\\s+${name}\\s+--\\s`);
  return Object.entries(scripts).some(([other, body]) => other !== name && called.test(String(body)));
}

function detectedCommands(dir, top) {
  const manifestPath = path.join(dir, 'package.json');
  if (!fs.existsSync(manifestPath)) return null;
  const manifest = readManifest(dir);
  if (!manifest) return null;
  const scripts = manifest.scripts || {};
  const pm = packageManager(dir, top || dir);
  const steps = [];
  if (scripts.lint) steps.push({ label: 'lint', command: `${pm} run lint` });
  const types = TYPE_SCRIPTS.find((name) => scripts[name] && !isToolAlias(scripts, name));
  if (types) steps.push({ label: 'types', command: `${pm} run ${types}` });
  const tests = TEST_SCRIPTS.find((name) => scripts[name] && !/no test specified/.test(scripts[name]));
  if (tests) steps.push({ label: 'test', command: `${pm} run ${tests}` });
  return steps.length ? { steps, source: manifestPath } : null;
}

// Half of the cores for jest and vitest: called directly, or as the package script a step runs.
function limitWorkers(command, cwd) {
  if (WORKERS_SET.test(command)) return command;
  if (RUNNER.test(command)) return `${command} --maxWorkers=50%`;
  const script = /^(npm|pnpm|yarn|bun) run ([\w:.-]+)$/.exec(command);
  const body = script ? String(readManifest(cwd)?.scripts?.[script[2]] || '') : '';
  if (!RUNNER.test(body) || WORKERS_SET.test(body)) return command;
  return `${command}${script[1] === 'npm' ? ' --' : ''} --maxWorkers=50%`;
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// One verify at a time over the worktrees of an epic: the tests of a big project take the machine.
// The next one waits; a lock whose process is gone is taken over. Gives back the release.
function takeTurn(top) {
  const epic = path.dirname(path.dirname(top));
  if (path.basename(path.dirname(top)) !== 'worktrees' || !fs.existsSync(path.join(epic, 'plan.json'))) return () => {};
  const lock = path.join(epic, 'verify.lock');
  const mine = JSON.stringify({ pid: process.pid, worktree: path.basename(top), since: new Date().toISOString() });
  let waited = false;
  for (;;) {
    try {
      fs.writeFileSync(lock, mine, { flag: 'wx' });
      break;
    } catch (error) {
      // A folder closed for writing: no turn to keep, the check runs as it would alone.
      if (error.code !== 'EEXIST') return () => {};
    }
    let holder = {};
    try {
      holder = JSON.parse(fs.readFileSync(lock, 'utf8'));
    } catch {
      // half written or broken: nobody's
    }
    if (!alive(holder.pid)) {
      fs.rmSync(lock, { force: true });
      continue;
    }
    if (!waited) console.log(`verify: жду — в worktrees/${holder.worktree} этого эпика уже идёт verify (pid ${holder.pid}), два сразу не запускаю`);
    waited = true;
    sleep(POLL);
  }
  if (waited) console.log('verify: очередь дошла, запускаю');
  return () => {
    if (fs.existsSync(lock) && fs.readFileSync(lock, 'utf8') === mine) fs.rmSync(lock);
  };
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
  const found = recorded?.steps.length ? recorded : detectedCommands(cwd, info?.top);
  const plan = found && { ...found, steps: found.steps.map((step) => ({ ...step, command: limitWorkers(step.command, cwd) })) };
  const target = info ? path.join(info.commonDir, 'harness', 'verify') : '<репозиторий>/.git/harness/verify';
  const logDir = info ? harnessDir(info) : null;

  // One step: the command itself decides the result, nothing is piped or cut on the way.
  const run = (step) => {
    const started = Date.now();
    const res = spawnSync('sh', ['-c', `${step.command} 2>&1`], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
    });
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    /* node:coverage ignore next */ // an error comes only when sh is missing or the output passes 256 MB
    const output = `${res.stdout || ''}${res.error ? `\n${res.error.message}` : ''}`;
    const logFile = logDir ? path.join(logDir, `verify-${step.label}.log`) : null;
    if (logFile) fs.writeFileSync(logFile, output);
    if (res.status === 0) {
      console.log(`✓ ${step.label} — ${step.command} (${seconds} с)`);
    } else {
      console.log(`✗ ${step.label} — ${step.command} (код ${res.status ?? 'нет'}, ${seconds} с)`);
      console.log(tail(output, 40).replace(/^/gm, '    '));
      if (logFile) console.log(`    полный вывод: ${logFile}`);
    }
    return { ok: res.status === 0, output };
  };

  if (argv.includes('--install')) {
    const command = recorded?.install || installCommand(cwd, info?.top);
    if (!command) {
      console.log('verify: не знаю, как ставить зависимости этого проекта (нет package.json).');
      console.log(`Возьми команду из правил проекта и запиши её строкой «install: <команда>» в ${target}`);
      return 2;
    }
    if (argv.includes('--list')) {
      console.log(`  install: ${command}`);
      return 0;
    }
    const clean = argv.includes('--clean');
    if (clean) {
      const lock = lockfile(cwd, info?.top || cwd);
      const stale = installedDirs(lock ? path.dirname(lock.file) : cwd);
      console.log(`verify: удаляю установленные зависимости (каталогов node_modules: ${stale.length})`);
      for (const dir of stale) fs.rmSync(dir, { recursive: true, force: true });
    }
    const release = takeTurn(info?.top || cwd);
    const installed = run({ label: 'install', command }).ok;
    release();
    if (installed) {
      console.log('verify: зависимости установлены');
      return 0;
    }
    console.log('verify: зависимости НЕ установлены. Прочитай полный вывод, устрани причину и повтори: это подготовка рабочего места, её делаешь ты, а не пользователь.');
    if (!clean) console.log(`Ставилось поверх старого дерева? Менеджер пакетов мог оставить в нём устаревшие копии: повтори начисто — ${verifyCommand()} --install --clean`);
    console.log('Команда ставит строго по lock-файлу. Если ты сам менял версии в манифесте, обнови lock-файл обычной установкой менеджера пакетов.');
    return 1;
  }

  if (!plan) {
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

  // The mark is for the state that was checked: an edit made while a long run was going
  // would otherwise be marked without a check.
  const before = atRoot ? repoState(cwd) : null;
  const broken = [];
  const release = takeTurn(info?.top || cwd);
  for (const step of plan.steps) {
    const result = run(step);
    if (!result.ok) broken.push(result.output);
  }
  release();

  const total = plan.steps.length;
  if (broken.length) {
    console.log(`verify: НЕ ПРОЙДЕН (${total - broken.length} из ${total})`);
    const trouble = setupTrouble(cwd, info?.top, broken);
    if (trouble) {
      console.log(`verify: возможно, дело в окружении, а не в коде — ${trouble}.`);
      console.log(`Если ошибка не в файлах, которые ты менял, поставь зависимости сам: ${verifyCommand()} --install — и запусти проверку снова. Пользователя об этом не спрашивай.`);
      console.log('Установка прошла, а ошибка та же — в дереве остались устаревшие копии пакетов: повтори с --install --clean.');
    }
    return 1;
  }
  const state = atRoot ? repoState(cwd) : null;
  const moved = state && before && state.hash !== before.hash;
  const stampDir = state && !moved ? harnessDir(state) : null;
  if (moved) console.log('verify: за время проверки файлы изменились. Проверено прежнее состояние, отметка не поставлена: запусти проверку ещё раз, когда правки закончены.');
  else if (stampDir) fs.writeFileSync(path.join(stampDir, 'verified'), `${state.hash}\n`);
  else if (state) console.log('verify: отметку о проверке записать некуда (всё закрыто на запись). Если хук завершения спросит ещё раз, покажи этот результат.');
  console.log(`verify: ПРОЙДЕН (${total} из ${total})${atRoot ? '' : ' — частичная проверка пакета, финальный verify запускается из корня репозитория'}`);
  return 0;
}

process.exit(main(process.argv.slice(2)));
