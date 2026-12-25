#!/usr/bin/env node
// Explicit, user-scoped Codex permissions. The ordinary adapter never edits config.toml.
// node adapters/codex/profile.mjs --install [--activate] | --status [--activate] | --uninstall
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { safePath, userTarget } from './build.mjs';

const NAME = 'harness-developer';
const SETTINGS = { default_permissions: NAME, approval_policy: 'on-request', approvals_reviewer: 'auto_review' };
const MARK = `# ${NAME}:`;
const SAVED = `${MARK}saved `;
const ACTIVATE = `${MARK}activate\n${assignments(SETTINGS)}\n${MARK}activated\n`;
const DAMAGED = 'Блок Harness Developer изменён или повреждён. Проверь config.toml.';

class ProfileError extends Error {}

function check(ok, message) {
  if (!ok) throw new ProfileError(message);
}

function assignments(values) {
  return Object.entries(values).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join('\n');
}

// Only report flags and line numbers. A candidate must be a complete assignment by
// itself and introduce the key at the root of a complete TOML prefix. This rules out
// lookalikes inside multiline values, arrays and other tables.
function inspect(text, profile) {
  const result = spawnSync('python3', ['-I', '-B', '-c', `
import json, sys, tomllib
text, name, settings, profile = json.load(sys.stdin.buffer)
data = tomllib.loads(text)
permissions = data.get("permissions", {})
lines = text.replace("\\r\\n", "\\n").split("\\n")
positions = []
for key in settings.keys() & data.keys():
    for i, line in enumerate(lines):
        if key not in line:
            continue
        try:
            if isinstance(tomllib.loads(line).get(key), str) and key in tomllib.loads("\\n".join(lines[:i+1])):
                positions.append(i)
                break
        except tomllib.TOMLDecodeError:
            pass
print(json.dumps(dict(
    named=name in permissions, matches=permissions.get(name) == profile,
    selected=data.get("default_permissions") == name,
    active=all(data.get(k) == v for k,v in settings.items()),
    conflict="sandbox_mode" in data or "sandbox_workspace_write" in data,
    supported=len(positions) == len(settings.keys() & data.keys()), positions=positions)))
`], { input: JSON.stringify([text, NAME, SETTINGS, profile]), encoding: 'utf8' });
  check(result.status === 0, 'Проверь синтаксис config.toml и наличие Python 3.11+ с tomllib.');
  return JSON.parse(result.stdout);
}

// Comment out prior assignments in place. Include them in the checksum so that
// uninstall can restore just those lines without reverting unrelated edits.
function block(profile, active, created, saved) {
  const paths = Object.keys(profile.filesystem).map((dir) => `${JSON.stringify(dir)} = "write"`);
  const body = [`[permissions.${NAME}]`, assignments({ extends: profile.extends, description: profile.description }),
    `[permissions.${NAME}.filesystem]`, ...paths, `${MARK}end\n`].join('\n');
  const mode = `${active ? 'active' : 'idle'} ${created ? 'new' : 'keep'}`;
  const hash = createHash('sha256').update(JSON.stringify([mode, body, saved])).digest('hex');
  return `\n${MARK}begin ${mode} ${hash}\n${body}`;
}

function restore(text, profile, current, missing) {
  const marker = /\n# harness-developer:begin (active|idle) (new|keep) /.exec(text);
  if (!marker) {
    check(!text.includes(MARK), DAMAGED);
    check(!current.named, 'Профиль permissions.harness-developer уже существует вне блока harness.');
    return { plain: text, created: missing, active: false, config: current };
  }

  const active = marker[1] === 'active';
  const created = marker[2] === 'new';
  const saved = text.split('\n').filter((line) => line.startsWith(SAVED));
  const expected = block(profile, active, created, saved);
  check(current.matches && text.startsWith(expected, marker.index), DAMAGED);
  const before = text.slice(0, marker.index);
  check(!active || (current.active && ('\n' + before).includes('\n' + ACTIVATE)), DAMAGED);
  const prefix = active ? before.replace(ACTIVATE, '') : before;
  const suffix = text.slice(marker.index + expected.length);
  const separator = prefix && suffix && !prefix.endsWith('\n') ? '\n' : '';
  const restored = [];
  const plain = (prefix + separator + suffix).split('\n').map((line, index) => {
    if (!line.startsWith(SAVED)) return line;
    restored.push(index);
    return line.slice(SAVED.length);
  }).join('\n');
  check(!plain.includes(MARK), DAMAGED);
  const config = inspect(plain, profile);
  check(!config.named, DAMAGED);
  check(restored.every((index) => config.positions.includes(index)), 'Сохранённые настройки прав оказались вне корня config.toml.');
  return { plain, active, created, config };
}

function render(plain, profile, active, created, config) {
  check(!config.selected, 'В default_permissions уже выбран harness-developer. Убери ручной выбор перед установкой или активацией.');
  check(!active || config.supported, 'Для активации нужны однострочные строковые настройки прав в корне config.toml.');
  const lines = plain.split('\n');
  if (active) {
    for (const index of config.positions) lines[index] = SAVED + lines[index];
  }
  const saved = lines.filter((line) => line.startsWith(SAVED));
  return (active ? ACTIVATE : '') + lines.join('\n') + block(profile, active, created, saved);
}

function checkPaths(target, file, dirs) {
  const unsafe = 'Небезопасный путь или симлинк в каталоге назначения.';
  // safePath starts at the configured homes. Check their parents first, including
  // those outside HOME. macOS exposes /var and /tmp through /private.
  for (const home of [target.root, target.codexHome, path.dirname(target.runtime)]) {
    let dir = path.parse(home).root;
    for (const part of path.relative(dir, path.dirname(home)).split(path.sep)) {
      dir = path.join(dir, part);
      const systemAlias = ['/tmp', '/var'].includes(dir) && fs.realpathSync(dir) === '/private' + dir;
      check(systemAlias || !fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink(), unsafe);
    }
  }
  for (const dest of [file, ...dirs]) check(safePath(target, dest), unsafe);
}

// The exclusive staging file also serializes writers of this CLI. Recheck the
// original snapshot immediately before publishing, including for deletion.
function save(target, file, dirs, stat, text, next) {
  function checkSnapshot() {
    checkPaths(target, file, dirs);
    const now = fs.lstatSync(file, { throwIfNoEntry: false });
    check(stat?.dev === now?.dev && stat?.ino === now?.ino && stat?.ctimeMs === now?.ctimeMs &&
      (!stat || fs.readFileSync(file).equals(Buffer.from(text))), 'config.toml изменился во время операции. Повтори команду.');
  }
  checkSnapshot();
  fs.mkdirSync(target.codexHome, { recursive: true });
  const temp = `${file}.${NAME}.tmp`;
  let fd;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
  } catch {
    throw new ProfileError(`Не удалось создать ${path.basename(temp)}. Проверь права на запись. Если файл уже есть, дождись завершения другой команды. Если он остался после сбоя, проверь его и переименуй вручную перед повтором.`);
  }
  let published = false;
  try {
    for (const dir of dirs) fs.mkdirSync(dir, { recursive: true });
    if (next === text) return;
    if (next === null) {
      checkSnapshot();
      fs.unlinkSync(file);
      return;
    }
    fs.writeFileSync(fd, next);
    fs.fchmodSync(fd, stat?.mode ?? 0o600);
    checkSnapshot();
    fs.renameSync(temp, file);
    published = true;
  } finally {
    fs.closeSync(fd);
    if (!published) fs.unlinkSync(temp);
  }
}

function main([command, option, ...extra]) {
  const activate = option === '--activate';
  check(['--install', '--status', '--uninstall'].includes(command) && !extra.length &&
    (option === undefined || (activate && command !== '--uninstall')),
  'Использование: profile.mjs --install [--activate] | --status [--activate] | --uninstall');

  const target = userTarget();
  const file = path.join(target.codexHome, 'config.toml');
  const journal = path.dirname(target.homesFile);
  const epics = path.join(target.root, '.harness', 'epics');
  const dirs = [journal, epics];
  const profile = { extends: ':workspace', description: 'Harness Developer', filesystem: { [journal]: 'write', [epics]: 'write' } };
  checkPaths(target, file, dirs);
  for (const dir of dirs) {
    const existing = fs.lstatSync(dir, { throwIfNoEntry: false });
    check(!existing || existing.isDirectory(), 'Путь для данных harness занят файлом.');
  }
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  check(!stat || stat.isFile(), 'config.toml должен быть обычным файлом.');
  const text = stat ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file)) : '';
  const current = inspect(text, profile);
  const { plain, active, created, config } = restore(text, profile, current, !stat);

  if (command === '--uninstall') {
    if (current.matches) {
      check(!config.selected, 'После снятия профиля default_permissions будет ссылаться на удалённый Harness Developer. Проверь config.toml.');
      save(target, file, [], stat, text, created && !plain ? null : plain);
    }
    console.log('Профиль Harness Developer снят.');
    return;
  }

  check(!(activate || active) || !config.conflict, 'Активации мешают sandbox_mode или sandbox_workspace_write.');
  if (command === '--status') {
    check(current.matches && dirs.every((dir) => fs.existsSync(dir)), 'Профиль Harness Developer не установлен полностью.');
    check(!activate || current.active, 'Профиль Harness Developer не активен.');
    console.log(`Harness Developer: OK, ${current.active ? 'активен' : 'не активен'}.`);
    return;
  }

  const next = current.matches && (!activate || active) ? text : render(plain, profile, activate, created, config);
  if (next !== text) {
    const checked = inspect(next, profile);
    check(checked.matches && (!activate || checked.active), DAMAGED);
  }
  save(target, file, dirs, stat, text, next);
  console.log('Профиль Harness Developer установлен.');
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof ProfileError ? error.message : 'Не удалось прочитать или сохранить настройки Harness Developer.');
  process.exitCode = 1;
}
