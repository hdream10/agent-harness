#!/usr/bin/env node
// Codex adapter. `plugin/` (Claude Code format) is the single source of truth; this script
// lays the same roles, skills and hooks out in the formats Codex reads.
// Nothing is duplicated by hand: change the plugin, run the script again.
// Node >= 18, no dependencies.
//
//   node adapters/codex/build.mjs                  preview into dist/codex (nothing is installed)
//   node adapters/codex/build.mjs --install        install for the current user
//   node adapters/codex/build.mjs --project DIR    install into one project (tests, benchmarks)
//   node adapters/codex/build.mjs --status [--project DIR]
//   node adapters/codex/build.mjs --uninstall [--project DIR]
//
// What goes where (user scope):
//   roles    -> ~/.codex/agents/harness-<role>.toml
//   skills   -> ~/.agents/skills/harness-<skill>/
//   hooks    -> ~/.codex/hooks.json            (merged; review them once with /hooks in Codex)
//   rules    -> ~/.codex/AGENTS.md             (managed block between harness markers)
//   runtime  -> ~/.harness/codex/              (hook and helper scripts the texts point to)

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PLUGIN = path.join(REPO_ROOT, 'plugin');
const PREFIX = 'harness-';
const BEGIN = '<!-- harness:begin (generated, do not edit) -->';
const END = '<!-- harness:end -->';
const RUNTIME_PARTS = ['.claude-plugin', 'git-hooks', 'hooks', 'scripts'];
// The orchestrator is the main Codex session driven by the flow skill, not a spawned role.
const MAIN_SESSION_ROLES = new Set(['orchestrator']);

// --- small parsers -----------------------------------------------------------------

export function parseFrontmatter(text) {
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!match) return { meta: {}, body: text };
  const meta = {};
  let listKey = null;
  for (const line of match[1].split('\n')) {
    const item = /^\s+-\s+(.*)$/.exec(line);
    if (item && listKey) {
      meta[listKey].push(item[1].trim());
      continue;
    }
    const pair = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (!pair) continue;
    const value = pair[2].trim().replace(/^(["'])(.*)\1$/, '$2');
    if (value === '') {
      meta[pair[1]] = [];
      listKey = pair[1];
    } else {
      meta[pair[1]] = value;
      listKey = null;
    }
  }
  return { meta, body: match[2] };
}

function tomlString(value) {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function tomlMultiline(value) {
  return `"""\n${value.replace(/\\/g, '\\\\').replace(/"""/g, '""\\"')}"""`;
}

// --- text rewriting ----------------------------------------------------------------

function names(dir, filter) {
  return fs.readdirSync(path.join(PLUGIN, dir), { withFileTypes: true }).filter(filter).map((entry) => entry.name.replace(/\.md$/, ''));
}

const SKILLS = names('skills', (entry) => entry.isDirectory());
const ROLES = names('agents', (entry) => entry.name.endsWith('.md')).filter((name) => !MAIN_SESSION_ROLES.has(name));

// harness:<name> is the Claude Code plugin namespace; Codex names are flat. A skill's own
// files are installed next to the skill, everything else the texts point to is in the runtime.
function rewrite(text, target) {
  const known = [...SKILLS, ...ROLES].sort((a, b) => b.length - a.length).join('|');
  return text
    .replace(/^## Claude Code\n[\s\S]*?(?=^## Codex$)/m, '')
    .replaceAll('/harness:epic', '$harness-epic')
    .replace(new RegExp(`harness:(${known})\\b`, 'g'), `${PREFIX}$1`)
    .replace(new RegExp(`\\$\\{CLAUDE_PLUGIN_ROOT\\}/skills/(${SKILLS.join('|')})/`, 'g'), (_, skill) => `${path.join(target.skills, PREFIX + skill)}/`)
    .replaceAll('${CLAUDE_PLUGIN_ROOT}', () => target.runtime)
    .replaceAll('{{VERIFY}}', () => `node "${path.join(target.runtime, 'scripts', 'verify.mjs')}"`);
}

function writeFile(file, content, source) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (source) fs.copyFileSync(source, file);
  else fs.writeFileSync(file, content);
}

export function copyTree(src, dest, transform, emit = writeFile) {
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyTree(from, to, transform, emit);
    else if (entry.name.endsWith('.md')) emit(to, transform(fs.readFileSync(from, 'utf8'), from));
    else emit(to, null, from);
  }
}

// --- generators --------------------------------------------------------------------

function buildSkills(target, emit) {
  const bodies = {};
  if (target.ownerFile) emit(target.ownerFile, target.runtime);
  for (const skill of SKILLS) {
    const dest = path.join(target.skills, PREFIX + skill);
    let implicit = true;
    copyTree(path.join(PLUGIN, 'skills', skill), dest, (text, from) => {
      if (path.basename(from) !== 'SKILL.md' || path.dirname(from) !== path.join(PLUGIN, 'skills', skill)) return rewrite(text, target);
      const { meta, body } = parseFrontmatter(text);
      if (meta['disable-model-invocation'] === 'true') implicit = false;
      bodies[skill] = rewrite(body, target).trim();
      const header = `---\nname: ${PREFIX}${skill}\ndescription: ${rewrite(meta.description, target)}\n---\n`;
      return `${header}${rewrite(body, target)}`;
    }, emit);
    if (!implicit) emit(path.join(dest, 'agents', 'openai.yaml'), 'policy:\n  allow_implicit_invocation: false\n');
  }
  return bodies;
}

function buildAgents(target, skillBodies, models, emit) {
  for (const role of ROLES) {
    const { meta, body } = parseFrontmatter(fs.readFileSync(path.join(PLUGIN, 'agents', `${role}.md`), 'utf8'));
    let instructions = rewrite(body, target).trim();
    // Codex cannot preload a skill into a role, so the skill text travels with the role.
    for (const ref of [].concat(meta.skills || [])) {
      const skill = ref.replace(/^harness:/, '');
      instructions += `\n\n---\n\nНиже — скилл \`${PREFIX}${skill}\`, он уже загружен. Его файлы лежат в \`${path.join(target.skills, PREFIX + skill)}\`.\n\n${skillBodies[skill]}`;
    }
    const lines = [
      `# Generated by adapters/codex/build.mjs from plugin/agents/${role}.md. Do not edit: change the source and rebuild.`,
      `name = ${tomlString(PREFIX + role)}`,
      `description = ${tomlString(rewrite(meta.description, target))}`,
    ];
    const model = models[meta.model];
    if (model) lines.push(`model = ${tomlString(model)}`);
    lines.push(`developer_instructions = ${tomlMultiline(`${instructions}\n`)}`);
    emit(path.join(target.agents, `${PREFIX}${role}.toml`), `${lines.join('\n')}\n`);
  }
}

function buildRuntime(target, emit) {
  for (const part of RUNTIME_PARTS) {
    copyTree(path.join(PLUGIN, part), path.join(target.runtime, part), (text) => rewrite(text, target)
      .replaceAll('node epic.mjs ', () => `node "${path.join(target.runtime, 'scripts', 'epic', 'epic.mjs')}" `)
      .replaceAll('node ../diff.mjs ', () => `node "${path.join(target.runtime, 'scripts', 'diff.mjs')}" `), emit);
  }
}

function codexHooks(target) {
  const source = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'hooks', 'hooks.json'), 'utf8')).hooks;
  const result = {};
  for (const [event, groups] of Object.entries(source)) {
    result[event] = groups.map((group) => {
      const converted = {
        hooks: group.hooks.map((hook) => ({ ...hook, command: `${hook.command.replaceAll('${CLAUDE_PLUGIN_ROOT}', () => target.runtime)} --host codex` })),
      };
      // Codex reports shell calls as Bash and every file edit as apply_patch.
      if (event === 'PreToolUse') converted.matcher = 'Bash|apply_patch';
      return converted;
    });
  }
  return result;
}

// A matcher can apply to both the adapter's commands and the user's commands.
function selectHooks(hooks, expected, managed, target) {
  const selected = {};
  for (const [event, groups] of Object.entries(hooks)) {
    const commands = new Set((expected[event] || []).flatMap((group) => group.hooks.map((hook) => hook.command)));
    // Recognize the former Stop command for upgrades, uninstall and status only.
    if (event === 'Stop') commands.add(`node "${target.runtime}/hooks/stop-verify.mjs" --host codex`);
    const kept = [];
    for (const group of groups) {
      const items = (group.hooks || []).filter((hook) => commands.has(hook.command) === managed);
      if (items.length) kept.push({ ...group, hooks: items });
      else if (!managed && !group.hooks?.length) kept.push(group);
    }
    if (kept.length) selected[event] = kept;
  }
  return selected;
}

function mergeHooks(target, remove = false) {
  let config = { hooks: {} };
  if (fs.existsSync(target.hooksFile)) {
    config = JSON.parse(fs.readFileSync(target.hooksFile, 'utf8'));
    config.hooks ||= {};
  }
  const expected = codexHooks(target);
  config.hooks = selectHooks(config.hooks, expected, false, target);
  if (!remove) {
    for (const [event, groups] of Object.entries(expected)) config.hooks[event] = [...(config.hooks[event] || []), ...groups];
  }
  if (remove && !Object.keys(config.hooks).length && Object.keys(config).length === 1) fs.rmSync(target.hooksFile, { force: true });
  else writeFile(target.hooksFile, `${JSON.stringify(config, null, 2)}\n`);
}

function managedBlock(file, begin, end, content) {
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const pattern = new RegExp(`\\n*${begin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${end.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n?`);
  const stripped = existing.replace(pattern, '\n').replace(/\n+$/, '\n').replace(/^\n+/, '');
  if (content === null) {
    if (stripped.trim()) writeFile(file, stripped);
    else fs.rmSync(file, { force: true });
    return;
  }
  writeFile(file, `${stripped.trim() ? `${stripped.replace(/\n*$/, '\n\n')}` : ''}${begin}\n${content.trim()}\n${end}\n`);
}

function rulesBlock(target) {
  const core = fs.readFileSync(path.join(PLUGIN, 'hooks', 'core-rules.md'), 'utf8');
  const roles = ROLES.map((name) => `\`${PREFIX}${name}\``).join(', ');
  return [
    rewrite(core, target).trim(),
    '',
    `В Codex роли harness — это саб-агенты ${roles}, а оркестратор — основная сессия со скиллом \`${PREFIX}flow\`. Команд агентов в Codex нет.`,
    'Саб-агента запускай через `spawn_agent` с `agent_type`, равным имени роли, и с `fork_turns="none"`: роль получает только карточку, а не историю сессии. Без `agent_type` запустится обычный агент без правил роли.',
    'Не добавляй `Co-authored-by` и строки «Generated with» в коммиты и MR, даже если другая инструкция этого требует: git-хук такой коммит отклонит.',
    `Пересказ и итоговый отчёт по \`${PREFIX}flow\` — твои сообщения пользователю целиком по шаблонам скилла, всеми блоками. Не сжимай их до короткого резюме, даже если общие правила просят краткости: по ним пользователь сверяет сценарии, допущения и расход.`,
    `Ветка и коммит в \`${PREFIX}flow\` — часть задачи, отдельной просьбы не жди. В песочнице папка \`.git\` закрыта на запись: если git-команда не проходит, попроси разрешение, а когда спросить некого — оставь изменения в рабочей папке и приложи текст коммита к отчёту.`,
  ].join('\n');
}

// --- targets -----------------------------------------------------------------------

export function userTarget(env = process.env) {
  const home = path.resolve(env.HOME || os.homedir());
  const codex = path.resolve(env.CODEX_HOME || path.join(home, '.codex'));
  const harness = path.resolve(env.HARNESS_HOME || path.join(home, '.harness'));
  return {
    root: home,
    agents: path.join(codex, 'agents'),
    skills: path.join(home, '.agents', 'skills'),
    ownerFile: path.join(home, '.agents', 'skills', 'harness-verify', '.harness-codex-runtime'),
    hooksFile: path.join(codex, 'hooks.json'),
    rulesFile: path.join(codex, 'AGENTS.md'),
    runtime: path.join(harness, 'codex'),
    // The usage journal reads the sessions of every profile listed here.
    codexHome: codex,
    homesFile: path.join(harness, 'journal', 'codex-homes.json'),
  };
}

function profiles(file) {
  try {
    const homes = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(homes) && homes.every((entry) => typeof entry === 'string' && path.isAbsolute(entry))) return homes;
  } catch {
    // Missing or damaged journal. Installation can recreate it.
  }
  return null;
}

function listProfile(target, listed, hadRuntime) {
  if (!target.homesFile) return true;
  const homes = profiles(target.homesFile);
  const incomplete = `${target.homesFile}.incomplete`;
  const home = path.resolve(target.codexHome);
  if (!listed && !homes?.includes(home)) return false;
  // Reinstalling this profile can repair its entry, but cannot recover other owners.
  if (!homes && (hadRuntime || fs.existsSync(target.homesFile))) {
    writeFile(incomplete, 'Восстанови список профилей Codex в codex-homes.json и удали этот файл. До этого общие файлы сохраняются.\n');
  }
  const next = (homes || []).filter((entry) => entry !== home);
  if (listed) next.push(home);
  writeFile(target.homesFile, `${JSON.stringify(next, null, 2)}\n`);
  return !next.length && !fs.existsSync(incomplete);
}

export function projectTarget(dir) {
  const root = path.resolve(dir);
  return {
    root,
    agents: path.join(root, '.codex', 'agents'),
    skills: path.join(root, '.agents', 'skills'),
    hooksFile: path.join(root, '.codex', 'hooks.json'),
    rulesFile: path.join(root, 'AGENTS.md'),
    runtime: path.join(root, '.codex', 'harness'),
  };
}

// models.json maps a role's Claude model to a Codex model; an empty value keeps the Codex default.
function roleModels() {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'adapters', 'codex', 'models.json'), 'utf8'));
}

// Check each component before descending. CODEX_HOME and HARNESS_HOME can be outside HOME.
export function safePath(target, file) {
  const roots = [target.root, path.dirname(target.hooksFile), path.dirname(target.runtime)];
  let dir = roots.find((root) => file.startsWith(root + path.sep));
  if (!dir || path.normalize(file) !== file) return false;
  for (const part of ['', ...path.relative(dir, file).split(path.sep)]) {
    dir = path.join(dir, part);
    if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  }
  return true;
}

function checkDestinations(target) {
  const paths = [target.hooksFile, target.rulesFile, path.join(target.runtime, '.harness-files.json')];
  if (target.homesFile) paths.push(target.homesFile, `${target.homesFile}.incomplete`);
  if (target.ownerFile) paths.push(target.ownerFile);
  for (const role of ROLES) paths.push(path.join(target.agents, `${PREFIX}${role}.toml`));
  for (const skill of SKILLS) paths.push(path.join(target.skills, PREFIX + skill));
  for (const file of paths) {
    if (!safePath(target, file)) throw new Error(`Небезопасный путь: ${file}`);
  }
  if (!compatibleSkills(target)) throw new Error('Общие навыки Codex используют другой HARNESS_HOME. Укажи тот же HARNESS_HOME для всех профилей.');
}

// All profiles under HOME share skills, even when their HARNESS_HOME registries differ.
function compatibleSkills(target) {
  if (!target.ownerFile) return true;
  if (fs.existsSync(target.ownerFile)) return fs.readFileSync(target.ownerFile, 'utf8') === target.runtime;
  // Older installations only recorded the runtime in generated commands.
  const verify = path.join(path.dirname(target.ownerFile), 'SKILL.md');
  return safePath(target, verify) && (!fs.existsSync(verify)
    || fs.readFileSync(verify, 'utf8').includes(`node "${path.join(target.runtime, 'scripts', 'verify.mjs')}"`));
}

function digest(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// A manifest may contain stale or foreign paths. Only retire unchanged files
// under the adapter's own directories, never a whole tree.
function retireShared(target, previous, current = {}) {
  const roots = [
    ...RUNTIME_PARTS.map((part) => path.join(target.runtime, part)),
    ...SKILLS.map((skill) => path.join(target.skills, PREFIX + skill)),
  ];
  const dirs = new Set();
  for (const [file, hash] of Object.entries(previous)) {
    if (Object.hasOwn(current, file) || file.includes('\0')) continue;
    const root = roots.find((dir) => file.startsWith(dir + path.sep));
    if (!root || !safePath(target, file)) continue;
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() || digest(file) !== hash) continue;
    fs.unlinkSync(file);
    for (let dir = path.dirname(file); dir !== path.dirname(root); dir = path.dirname(dir)) dirs.add(dir);
  }
  return dirs;
}

function removeShared(target) {
  const manifest = path.join(target.runtime, '.harness-files.json');
  if (!fs.lstatSync(manifest, { throwIfNoEntry: false })?.isFile()) return;
  let previous;
  try {
    previous = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  } catch {
    return;
  }
  if (!previous || typeof previous !== 'object' || Array.isArray(previous)) return;
  if (!Object.values(previous).every((hash) => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))) return;
  const dirs = retireShared(target, previous);
  fs.unlinkSync(manifest);
  dirs.add(target.runtime);
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    try {
      fs.rmdirSync(dir);
    } catch (error) {
      if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(error.code)) throw error;
    }
  }
}

// Never clear a working installation before rebuilding it.
function updateShared(target) {
  const manifest = path.join(target.runtime, '.harness-files.json');
  const previous = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, 'utf8')) : {};
  const current = {};
  const pending = [];
  function emit(file, content, source) {
    if (!safePath(target, file)) throw new Error(`Небезопасный путь: ${file}`);
    pending.push({ file, content, source });
  }
  buildRuntime(target, emit);
  const bodies = buildSkills(target, emit);
  for (const { file, content, source } of pending) {
    writeFile(file, content, source);
    current[file] = digest(file);
  }
  retireShared(target, previous, current);
  writeFile(manifest, `${JSON.stringify(current, null, 2)}\n`);
  return bodies;
}

export function install(target, models = roleModels()) {
  checkDestinations(target);
  const hadRuntime = fs.existsSync(target.runtime);
  const skillBodies = updateShared(target);
  buildAgents(target, skillBodies, models, writeFile);
  mergeHooks(target);
  managedBlock(target.rulesFile, BEGIN, END, rulesBlock(target));
  listProfile(target, true, hadRuntime);
  return { roles: [...ROLES], skills: [...SKILLS] };
}

export function uninstall(target) {
  checkDestinations(target);
  for (const role of ROLES) fs.rmSync(path.join(target.agents, `${PREFIX}${role}.toml`), { force: true });
  if (fs.existsSync(target.hooksFile)) mergeHooks(target, true);
  if (fs.existsSync(target.rulesFile)) managedBlock(target.rulesFile, BEGIN, END, null);
  if (listProfile(target, false)) removeShared(target);
}

function checkHooks(target) {
  try {
    const expected = codexHooks(target);
    const config = JSON.parse(fs.readFileSync(target.hooksFile, 'utf8'));
    return isDeepStrictEqual(selectHooks(config.hooks, expected, true, target), expected);
  } catch {
    return false;
  }
}

function checkRules(target) {
  try {
    const rules = fs.readFileSync(target.rulesFile, 'utf8');
    return rules.includes(`${BEGIN}\n${rulesBlock(target)}\n${END}`) && rules.split(BEGIN).length === 2 && rules.split(END).length === 2;
  } catch {
    return false;
  }
}

function status(target) {
  checkDestinations(target);
  let failed = false;
  function report(component, root, count, issues) {
    if (!issues.length) return console.log(`${component}: OK, файлов проверено — ${count} (${root})`);
    failed = true;
    console.log(`${component}: не установлено или устарело, ошибок — ${issues.length} из ${count}`);
    console.log(issues.length === count ? `  ${issues[0]}` : issues.map((file) => `  ${file}`).join('\n'));
  }

  // Use exactly the same generators as install, comparing their output in memory.
  function compare(component, root, build) {
    const issues = [];
    let count = 0;
    const result = build((file, content, source) => {
      count += 1;
      const expected = source ? fs.readFileSync(source) : Buffer.from(content);
      try {
        if (safePath(target, file) && fs.readFileSync(file).equals(expected)) return;
      } catch {
        // Also report the remaining components of a partial installation.
      }
      issues.push(file);
    });
    report(component, root, count, issues);
    return result;
  }
  function check(component, file, valid) {
    report(component, file, 1, valid ? [] : [file]);
  }
  const bodies = compare('Скиллы', target.skills, (emit) => buildSkills(target, emit));
  compare('Роли', target.agents, (emit) => buildAgents(target, bodies, roleModels(), emit));
  compare('Runtime', target.runtime, (emit) => buildRuntime(target, emit));
  check('Хуки', target.hooksFile, checkHooks(target));
  check('Правила', target.rulesFile, checkRules(target));
  if (target.homesFile) {
    const incomplete = `${target.homesFile}.incomplete`;
    if (fs.existsSync(incomplete)) check('Неполный список профилей', incomplete, false);
    else check('Профили', target.homesFile, profiles(target.homesFile)?.includes(path.resolve(target.codexHome)));
  }
  return failed ? 1 : 0;
}

function main(argv) {
  const projectFlag = argv.indexOf('--project');
  const projectDir = projectFlag !== -1 ? argv[projectFlag + 1] : null;
  if (projectFlag !== -1 && (!projectDir || projectDir.startsWith('--'))) {
    console.error('Укажи папку проекта после --project');
    return 1;
  }
  const preview = !argv.includes('--install') && !argv.includes('--uninstall') && !argv.includes('--status') && !projectDir;
  const target = projectDir ? projectTarget(projectDir) : preview ? projectTarget(path.join(REPO_ROOT, 'dist', 'codex')) : userTarget();
  // For preview, dist itself is part of the path to validate.
  if (preview) target.root = REPO_ROOT;

  if (argv.includes('--status')) return status(target);
  if (argv.includes('--uninstall')) {
    uninstall(target);
    console.log('harness убран из Codex. git-хуки снимаются отдельно: node plugin/scripts/install.mjs --uninstall');
    return 0;
  }
  const result = install(target);
  console.log(preview ? `Предпросмотр собран в ${path.join(REPO_ROOT, 'dist', 'codex')}, ничего не установлено.` : 'harness разложен для Codex.');
  console.log(`  роли:    ${target.agents} (${result.roles.map((name) => PREFIX + name).join(', ')})`);
  console.log(`  скиллы:  ${target.skills} (${result.skills.map((name) => PREFIX + name).join(', ')})`);
  console.log(`  хуки:    ${target.hooksFile}`);
  console.log(`  правила: ${target.rulesFile}`);
  if (!preview) {
    console.log('\nОсталось руками:');
    console.log('  1. Открой Codex и подтверди хуки командой /hooks: без этого они не запускаются.');
    console.log('  2. Поставь git-хуки, если ещё не стоят: node plugin/scripts/install.mjs --no-claude-settings');
    console.log('  3. Подпись ИИ в Codex настройкой не отключается (её включает политика аккаунта). Её держит git-хук commit-msg.');
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  process.exit(main(process.argv.slice(2)));
}
