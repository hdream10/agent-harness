#!/usr/bin/env node
// harness verify: one command for "lint, types, tests", assembled from the project's own
// commands so the project does not have to add anything. Node >= 18, no dependencies.
//
//   node verify.mjs            run every step, print a short result, exit 1 on any failure
//   node verify.mjs --force    run the steps even when this state of the code has already passed
//   node verify.mjs --list     show which commands would run and where they come from
//   node verify.mjs --cwd DIR  run for a package directory (partial check, no stamp)
//   node verify.mjs --install  put the dependencies in place exactly as the lockfile says
//   node verify.mjs --install --clean  delete what is installed first, then install
//   node verify.mjs --priority on      the heavy runs of this task go first in the queue (off: of no task)
//
// Commands come from <git-common-dir>/harness/verify when that file exists
// (one per line, optional "label: " prefix, "#" comments), otherwise from the
// lint / typecheck / test scripts of package.json. A recorded "install: " line is the
// command for --install and is not a check.
// On success at the repository root the current state of the code is stamped as verified;
// the Stop hook reads that stamp. The stamp does not count the documents, so an edit of a
// document alone keeps it. A state that has the stamp is not run again: verify says so and
// exits 0, unless --force is given or the commands of the check have changed. A run that fails
// takes the stamp of its state away. While a run from the root goes on (waiting for its turn
// included) the state folder holds `verify.running.<pid>`: the Stop hook does not ask for a
// verify that is already running.
//
// Every step takes its turn in the queue of the machine (queue.mjs): it runs at a low priority on
// its share of the cores, and waits while the machine has no room. When the room does not come
// (memory stayed short), verify stops with code 75: nothing failed, the run is to be repeated later.
// With --wait it waits as long as it takes.
//
// A passing run at the root reports changes only a person may push (tests, CI and deploy).
// git-hooks/checks/pre-push --report warns without changing the result.

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { harnessDir, markFailed, PLUGIN_ROOT, repoInfo, repoState, stamped, stateDirs, verifyCommand } from './lib.mjs';
import { BUSY, cpuSeconds, fullHere, lowPriority, noteShare, setPriority, shareEnv, shareOf, take, taskDir } from './queue.mjs';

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

function tail(text, lines) {
  const all = text.trimEnd().split('\n');
  return (all.length > lines ? ['…', ...all.slice(-lines)] : all).join('\n');
}

// Changes as the push would see them. The report goes to stderr; it may
// also say that there is nothing to compare with, and then there is no list to pass on.
function warnOfPush(cwd) {
  const res = spawnSync('sh', [path.join(PLUGIN_ROOT, 'git-hooks', 'checks', 'pre-push'), '--report'], { cwd, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] });
  if (res.status !== 0) {
    console.log('verify: не удалось сравнить изменения с сервером. Укажи это в отчёте.');
    return;
  }
  process.stdout.write(res.stderr);
  if (res.stderr.includes('harness: внимание [')) console.log('verify: перенеси этот список в отчёт — на сервер такое отправляет человек');
}

function main(argv) {
  const cwdFlag = argv.indexOf('--cwd');
  const cwd = path.resolve(cwdFlag !== -1 && argv[cwdFlag + 1] ? argv[cwdFlag + 1] : process.cwd());
  const priority = argv.indexOf('--priority');
  if (priority !== -1) {
    const code = setPriority(argv[priority + 1], process.env, cwd);
    console.log('verify: проверки не запускались — это команда приоритета.');
    return code;
  }
  const info = repoInfo(cwd);
  const atRoot = !info || path.resolve(info.top) === cwd;
  const recorded = atRoot ? recordedCommands(info) : null;
  const found = recorded?.steps.length ? recorded : detectedCommands(cwd, info?.top);
  const plan = found;
  const target = info ? path.join(info.commonDir, 'harness', 'verify') : '<репозиторий>/.git/harness/verify';
  const logDir = info ? harnessDir(info) : null;

  // One step, in its turn in the queue of the machine and on its share of the cores. The command
  // itself decides the result, nothing is piped or cut on the way. The shell then says how much
  // processor the step took (`times`, on a descriptor of its own, closed for the step itself:
  // what the step leaves running must not hold verify): the next run holds that many in the queue.
  const most = fullHere(process.env, cwd);
  // The stamp of a state counts while the commands of the check are the ones it was put for.
  const steps = crypto.createHash('sha256').update(JSON.stringify((plan?.steps || []).map((step) => [step.label, step.command]))).digest('hex').slice(0, 16);
  const passed = (known) => {
    if (!atRoot || argv.includes('--force')) return false;
    const state = known || repoState(cwd);
    return Boolean(state) && stamped(state, steps);
  };
  const said = () => {
    warnOfPush(cwd);
    console.log('verify: ПРОЙДЕН ранее на этом же состоянии кода — повторно не запускаю (правки только в документах проверок не задевают; прогнать заново — --force)');
    return 0;
  };
  // `ready` is what must wait for the turn: nothing is touched while the run only stands in the line.
  const run = (step, check = false, ready = () => {}) => {
    // What the step used on one full share says nothing about another: the share is in the key.
    const key = `${cwd}:${step.label}@${most}`;
    const turn = take({ label: `verify ${step.label}`, task: taskDir(cwd), want: most, hold: shareOf(key, most), patient: argv.includes('--wait'), say: console.log });
    if (!turn) return { ok: false, busy: true, output: '' };
    // Another verify may have passed this very state while this one stood in the line.
    if (check && turn.waited && passed()) {
      turn.release();
      return { ok: true, passed: true, output: '' };
    }
    ready();
    const started = Date.now();
    const { file, args } = lowPriority(`(\n${step.command}\n) 2>&1 3>&-\ncode=$?\ntimes >&3\nexit $code`, turn.mark);
    const res = spawnSync(file, args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      env: { ...shareEnv(turn.cores), NO_COLOR: '1', FORCE_COLOR: '0' },
    });
    turn.release();
    const wall = (Date.now() - started) / 1000;
    const seconds = wall.toFixed(1);
    /* node:coverage ignore next 2 */ // an error comes only when sh is missing or the output passes 256 MB
    const output = `${res.stdout || ''}${res.error ? `\n${res.error.message}` : ''}`;
    const cpu = res.error ? null : cpuSeconds(res.output[3]);
    if (res.status === 0) noteShare(key, { cpu, wall, most, cores: turn.cores, held: turn.held });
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
    // What is installed is deleted when the turn has come: a run that only waits leaves it in place.
    const wipe = () => {
      const lock = lockfile(cwd, info?.top || cwd);
      const stale = installedDirs(lock ? path.dirname(lock.file) : cwd);
      console.log(`verify: удаляю установленные зависимости (каталогов node_modules: ${stale.length})`);
      for (const dir of stale) fs.rmSync(dir, { recursive: true, force: true });
    };
    const result = run({ label: 'install', command }, false, clean ? wipe : undefined);
    if (result.busy) return BUSY;
    const installed = result.ok;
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

  // A state of the code that has already passed these very commands is not run a second time.
  const seen = atRoot ? repoState(cwd) : null;
  if (passed(seen)) return said();

  // The mark is for the state that was checked: an edit made while a long run was going
  // would otherwise be marked without a check.
  const broken = [];
  let busy = false;
  let ran = 0;
  const running = seen && logDir ? path.join(logDir, `verify.running.${process.pid}`) : null;
  let before = null;
  try {
    if (running) fs.writeFileSync(running, String(process.pid));
    before = atRoot ? repoState(cwd) : null;
    for (const step of plan.steps) {
      // A step of this very run has failed: what another session says about the state changes nothing.
      const result = run(step, !broken.length);
      busy = result.busy;
      if (result.passed) return said();
      if (busy) break;
      ran += 1;
      if (!result.ok) broken.push(result.output);
    }
  } finally {
    if (running) fs.rmSync(running, { force: true });
  }

  const total = plan.steps.length;
  if (broken.length) {
    // The state did not pass: a stamp it got earlier (a run that was lucky) is not true any more.
    // Where the stamp cannot be removed (a sandbox keeps .git closed) a later mark says the same.
    for (const dir of before ? stateDirs(before) : []) {
      try {
        const stamp = path.join(dir, 'verified');
        if (fs.readFileSync(stamp, 'utf8').trim().split(' ')[0] === before.code) fs.rmSync(stamp);
      } catch {
        // no stamp here, or the folder is closed for writing
      }
    }
    if (before) markFailed(before);
    console.log(`verify: НЕ ПРОЙДЕН (${ran - broken.length} из ${total})${busy ? ' — остальные шаги не запускались: машине не хватило места' : ''}`);
    const trouble = setupTrouble(cwd, info?.top, broken);
    if (trouble) {
      console.log(`verify: возможно, дело в окружении, а не в коде — ${trouble}.`);
      console.log(`Если ошибка не в файлах, которые ты менял, поставь зависимости сам: ${verifyCommand()} --install — и запусти проверку снова. Пользователя об этом не спрашивай.`);
      console.log('Установка прошла, а ошибка та же — в дереве остались устаревшие копии пакетов: повтори с --install --clean.');
    }
    return 1;
  }
  if (busy) {
    console.log('verify: НЕ ДОШЁЛ ДО КОНЦА — машине не хватило места для прогона. Проверки не падали: займись другим и запусти verify позже.');
    return BUSY;
  }
  const state = atRoot ? repoState(cwd) : null;
  const moved = state && before && state.code !== before.code;
  const stampDir = state && !moved ? harnessDir(state) : null;
  if (moved) console.log('verify: за время проверки файлы изменились. Проверено прежнее состояние, отметка не поставлена: запусти проверку ещё раз, когда правки закончены.');
  else if (stampDir) fs.writeFileSync(path.join(stampDir, 'verified'), `${state.code} ${steps}\n`);
  else if (state) console.log('verify: отметку о проверке записать некуда (всё закрыто на запись). Если хук завершения спросит ещё раз, покажи этот результат.');
  if (state) warnOfPush(cwd);
  console.log(`verify: ПРОЙДЕН (${total} из ${total})${atRoot ? '' : ' — частичная проверка пакета, финальный verify запускается из корня репозитория'}`);
  return 0;
}

process.exit(main(process.argv.slice(2)));
