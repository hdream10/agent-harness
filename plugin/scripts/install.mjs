#!/usr/bin/env node
// harness installer. Puts the git hooks in a stable place outside the plugin cache,
// points git at them and switches off AI attribution in Claude Code.
// Node >= 18, no dependencies.
//
//   node install.mjs                install or refresh
//   node install.mjs --status       show what is active (add a path to check one repository)
//   node install.mjs --uninstall    remove the git wiring (settings.json is left alone)
//   flags: --force                  take over a global core.hooksPath that points elsewhere
//          --no-claude-settings     do not touch ~/.claude/settings.json

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Hooks that carry a harness check.
export const CHECKS = ['pre-commit', 'commit-msg', 'pre-push', 'post-rewrite'];
// The pre-push check runs its own installed copy, independent of the checkout and the plugin cache.
const PUSH_SCRIPTS = ['scripts/push.mjs', 'scripts/lib.mjs', 'scripts/kinds.mjs', 'scripts/verify-plan.mjs'];

// Every client-side hook a repository may define: with a global core.hooksPath git stops
// looking into .git/hooks, so the dispatcher has to stand in for all of them.
const HOOK_NAMES = [
  'applypatch-msg', 'pre-applypatch', 'post-applypatch', 'pre-commit', 'pre-merge-commit',
  'prepare-commit-msg', 'commit-msg', 'post-commit', 'pre-rebase', 'post-checkout',
  'post-merge', 'pre-push', 'post-rewrite', 'pre-auto-gc', 'sendemail-validate',
];

export function harnessHome(env = process.env) {
  return env.HARNESS_HOME || path.join(env.HOME || os.homedir(), '.harness');
}

export function pluginVersion() {
  return JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version;
}

// What the installed hooks are compared by: the plugin's number alone does not move when a
// check or a pattern changes, so a hash of the hook files goes with it.
export function hooksVersion() {
  const src = path.join(PLUGIN_ROOT, 'git-hooks');
  const hash = crypto.createHash('sha256');
  const walk = (dir) => {
    // files the system drops into a folder (.DS_Store) are not hooks
    for (const name of fs.readdirSync(dir).filter((entry) => !entry.startsWith('.')).sort()) {
      const full = path.join(dir, name);
      if (fs.statSync(full).isDirectory()) walk(full);
      else hash.update(`${path.relative(src, full)}\0`).update(fs.readFileSync(full));
    }
  };
  walk(src);
  for (const file of PUSH_SCRIPTS) hash.update(`${file}\0`).update(fs.readFileSync(path.join(PLUGIN_ROOT, file)));
  return `${pluginVersion()}+${hash.digest('hex').slice(0, 8)}`;
}

export function copyGitHooks(dest) {
  const src = path.join(PLUGIN_ROOT, 'git-hooks');
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(path.join(src, 'checks'), path.join(dest, 'checks'), { recursive: true });
  fs.cpSync(path.join(src, 'patterns'), path.join(dest, 'patterns'), { recursive: true });
  fs.mkdirSync(path.join(dest, 'scripts'));
  for (const file of PUSH_SCRIPTS) fs.copyFileSync(path.join(PLUGIN_ROOT, file), path.join(dest, file));
  for (const name of HOOK_NAMES) {
    fs.copyFileSync(path.join(src, 'dispatch'), path.join(dest, name));
    fs.chmodSync(path.join(dest, name), 0o755);
  }
  fs.writeFileSync(path.join(dest, 'VERSION'), `${hooksVersion()}\n`);
  return dest;
}

function git(args, { env = process.env, cwd } = {}) {
  const res = spawnSync('git', args, { env, cwd, encoding: 'utf8' });
  return { ok: res.status === 0, out: (res.stdout || '').trim() };
}

// Hooks defined in the git config (hook.<name>.command) run next to the repository's
// own hooks. They exist since git 2.54; older versions ignore the keys silently.
export function supportsConfigHooks(env = process.env) {
  const match = /(\d+)\.(\d+)/.exec(git(['--version'], { env }).out);
  if (!match) return false;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return major > 2 || (major === 2 && minor >= 54);
}

function samePath(a, b, home) {
  if (!a || !b) return false;
  const expand = (p) => path.resolve(p.startsWith('~/') ? path.join(home, p.slice(2)) : p);
  return expand(a) === expand(b);
}

function shellQuote(value) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function hookCommand(dir, name) {
  return `sh ${shellQuote(path.join(dir, 'checks', name))}`;
}

export function installGitHooks({ env = process.env, force = false } = {}) {
  const home = env.HOME || os.homedir();
  const dir = copyGitHooks(path.join(harnessHome(env), 'git-hooks'));
  const hooksPath = git(['config', '--global', '--get', 'core.hooksPath'], { env }).out;
  const ours = samePath(hooksPath, dir, home);

  if (supportsConfigHooks(env)) {
    for (const name of CHECKS) {
      git(['config', '--global', `hook.harness-${name}.command`, hookCommand(dir, name)], { env });
      git(['config', '--global', '--replace-all', `hook.harness-${name}.event`, name], { env });
    }
    if (ours) git(['config', '--global', '--unset', 'core.hooksPath'], { env });
    return { mode: 'config', dir };
  }

  if (hooksPath && !ours && !force) {
    return { mode: 'none', dir, blockedBy: hooksPath };
  }
  git(['config', '--global', 'core.hooksPath', dir], { env });
  return { mode: 'hookspath', dir, replaced: hooksPath && !ours ? hooksPath : '' };
}

export function uninstallGitHooks({ env = process.env } = {}) {
  const home = env.HOME || os.homedir();
  const dir = path.join(harnessHome(env), 'git-hooks');
  for (const name of CHECKS) {
    git(['config', '--global', '--remove-section', `hook.harness-${name}`], { env });
  }
  if (samePath(git(['config', '--global', '--get', 'core.hooksPath'], { env }).out, dir, home)) {
    git(['config', '--global', '--unset', 'core.hooksPath'], { env });
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

function hookSettings(scope, configHooks, env, cwd) {
  const names = CHECKS.join('|');
  const pattern = configHooks
    ? `^(core[.]hookspath|hook[.]harness-(${names})[.](command|event)|hook[.](harness-)?(${names})[.]enabled)$`
    : '^core[.]hookspath$';
  const result = git(['config', ...scope, '--null', '--get-regexp', pattern], { env, cwd });
  const settings = new Map();
  if (result.ok) {
    // Git terminates records with NUL. Only the first newline separates key and
    // value, and the last record for each key wins, just like --get.
    for (const record of result.out.split('\0').slice(0, -1)) {
      const [key, ...lines] = record.split('\n');
      settings.set(key, lines.join('\n').trim());
    }
  }
  return settings;
}

// What protects the repository at `cwd` right now.
export function gitHooksStatus({ env = process.env, cwd = process.cwd(), inRepo } = {}) {
  const home = env.HOME || os.homedir();
  const dir = path.join(harnessHome(env), 'git-hooks');
  const versionFile = path.join(dir, 'VERSION');
  const installed = fs.existsSync(versionFile);
  const version = installed ? fs.readFileSync(versionFile, 'utf8').trim() : '';
  const status = { installed, version, stale: installed && version !== hooksVersion(), dir, mode: 'none', active: false, pushActive: false, reason: '' };
  if (!installed) {
    status.reason = 'git-хуки harness не установлены';
    return status;
  }
  const scope = inRepo === true || git(['rev-parse', '--git-dir'], { env, cwd }).ok ? [] : ['--global'];
  const configHooks = supportsConfigHooks(env);
  const settings = hookSettings(scope, configHooks, env, cwd);
  const disabled = (name) => {
    const key = `hook.${name}.enabled`;
    return settings.has(key) && git(['config', ...scope, '--bool', '--get', key], { env, cwd }).out === 'false';
  };
  const effective = settings.get('core.hookspath');
  const configured = (name) => settings.get(`hook.harness-${name}.command`) === hookCommand(dir, name) && settings.get(`hook.harness-${name}.event`) === name;
  if (configHooks && configured('pre-push')) {
    status.mode = 'config';
  } else if (samePath(effective, dir, home)) {
    status.mode = 'hookspath';
  } else {
    status.reason = effective
      ? `в этом репозитории core.hooksPath указывает на ${effective} и перекрывает harness`
      : 'git не настроен на хуки harness';
    return status;
  }
  // VERSION alone cannot tell if a file was removed or replaced after installation.
  const matches = (file, source = file) => fs.readFileSync(path.join(dir, file)).equals(fs.readFileSync(path.join(PLUGIN_ROOT, PUSH_SCRIPTS.includes(source) ? '' : 'git-hooks', source)));
  // Check pre-push first. A missing commit hook must be reported without disabling
  // the independent check that protects a push.
  for (const name of ['pre-push', ...CHECKS.filter((item) => item !== 'pre-push')]) {
    try {
      // Git 2.56.1 can still run a hookdir script for a disabled event.
      // Don't rely on that exception to the documented event-wide switch.
      if (configHooks && (disabled(name) || (status.mode === 'config' && disabled(`harness-${name}`)))) {
        status.reason = `в настройках git для ${name} задано enabled=false`;
        return status;
      }
      if (status.mode === 'hookspath') {
        fs.accessSync(path.join(dir, name), fs.constants.X_OK);
        if (!matches(name, 'dispatch')) {
          status.reason = `диспетчер ${name} отличается от плагина`;
          return status;
        }
      } else if (name !== 'pre-push' && !configured(name)) {
        status.reason = `git не настроен на хук ${name}`;
        return status;
      }
      const files = [`checks/${name}`];
      if (name === 'pre-push') {
        fs.accessSync(path.join(dir, 'checks/pre-push'), fs.constants.X_OK);
        files.push('checks/lib.sh', 'patterns/protected-paths.txt', 'patterns/ai-signature.txt', ...PUSH_SCRIPTS);
      }
      if (!files.every((file) => matches(file))) {
        status.reason = `файлы ${name} отличаются от плагина`;
        return status;
      }
      if (name === 'pre-push') status.pushActive = true;
    } catch {
      status.reason = `файлы ${name} недоступны или хук не исполняется`;
      return status;
    }
  }
  status.active = true;
  return status;
}

export function claudeSettingsPath(env = process.env) {
  return path.join(env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude'), 'settings.json');
}

// Remove the Co-Authored-By trailer and the "Generated with" line Claude Code adds by default.
export function setClaudeAttribution(file) {
  let settings = {};
  if (fs.existsSync(file)) {
    try {
      settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return { changed: false, error: `не удалось разобрать ${file}` };
    }
  }
  const current = settings.attribution;
  if (current === false || (current && current.commit === '' && current.pr === '')) return { changed: false };
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.harness-backup`);
  settings.attribution = { ...(current && typeof current === 'object' ? current : {}), commit: '', pr: '' };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
  return { changed: true };
}

export function describeGitHooks(status) {
  const state = status.active
    ? `активны (${status.mode === 'config' ? 'hook.* в конфиге git' : 'глобальный core.hooksPath'})`
    : `${status.pushActive ? 'активны частично' : 'НЕ активны'}: ${status.reason}`;
  return `${state}. pre-push ${status.pushActive ? 'активен' : 'неактивен'}`;
}

function printStatus(cwd) {
  const status = gitHooksStatus({ cwd });
  console.log(`git-хуки: ${status.installed ? `установлены, версия ${status.version}` : 'не установлены'}${status.stale ? ' (устарели, запусти установку ещё раз)' : ''}`);
  console.log(`в ${cwd}: ${describeGitHooks(status)}`);
  if (!supportsConfigHooks()) {
    console.log('git старше 2.54: хуки стоят через core.hooksPath. В репозиториях со своим core.hooksPath (Husky) они не сработают,');
    console.log('а pre-commit и Lefthook откажутся ставить свои хуки. Обнови git до 2.54+ и запусти установку ещё раз — конфликт уйдёт.');
  }
}

function main(argv) {
  const flags = new Set(argv.filter((arg) => arg.startsWith('--')));
  const positional = argv.filter((arg) => !arg.startsWith('--'));
  if (flags.has('--status')) {
    printStatus(path.resolve(positional[0] || process.cwd()));
    return 0;
  }
  if (flags.has('--uninstall')) {
    uninstallGitHooks();
    console.log('git-хуки harness сняты. Настройку attribution в settings.json Claude Code не трогал.');
    return 0;
  }

  const result = installGitHooks({ force: flags.has('--force') });
  if (result.mode === 'none') {
    console.log(`Глобальный core.hooksPath уже занят: ${result.blockedBy}`);
    console.log('Хуки скопированы, но git на них не переключён. Варианты: обновить git до 2.54+ (тогда core.hooksPath не нужен)');
    console.log('или повторить с --force (прежний каталог хуков перестанет работать).');
    return 1;
  }
  console.log(`git-хуки: ${result.dir}`);
  console.log(result.mode === 'config' ? 'Подключены через hook.* в глобальном конфиге git: работают рядом с хуками проекта.' : 'Подключены через глобальный core.hooksPath; хуки из .git/hooks проекта вызываются следом.');
  if (result.replaced) console.log(`Прежнее значение core.hooksPath заменено: ${result.replaced}`);

  if (!flags.has('--no-claude-settings')) {
    const file = claudeSettingsPath();
    const attribution = setClaudeAttribution(file);
    if (attribution.error) console.log(`Claude Code: ${attribution.error}; впиши вручную "attribution": {"commit": "", "pr": ""}`);
    else console.log(attribution.changed ? `Claude Code: подпись ИИ отключена в ${file} (копия: ${file}.harness-backup)` : 'Claude Code: подпись ИИ уже отключена');
  }
  console.log('');
  printStatus(process.cwd());
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  process.exit(main(process.argv.slice(2)));
}
