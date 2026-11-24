#!/usr/bin/env node
// Codex adapter. `plugin/` (Claude Code format) is the single source of truth; this script
// lays the same roles, skills and hooks out in the formats Codex reads.
// Nothing is duplicated by hand: change the plugin, run the script again.
// Node >= 18, no dependencies.
//
//   node adapters/codex/build.mjs                  preview into dist/codex (nothing is installed)
//   node adapters/codex/build.mjs --install        install for the current user
//   node adapters/codex/build.mjs --project DIR    install into one project (tests, benchmarks)
//   node adapters/codex/build.mjs --uninstall [--project DIR]
//
// What goes where (user scope):
//   roles    -> ~/.codex/agents/harness-<role>.toml
//   skills   -> ~/.agents/skills/harness-<skill>/
//   hooks    -> ~/.codex/hooks.json            (merged; review them once with /hooks in Codex)
//   rules    -> ~/.codex/AGENTS.md             (managed block between harness markers)
//   runtime  -> ~/.harness/codex/              (hook and helper scripts the texts point to)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
const ROLES = names('agents', (entry) => entry.name.endsWith('.md'));

// harness:<name> is the Claude Code plugin namespace; Codex names are flat. A skill's own
// files are installed next to the skill, everything else the texts point to is in the runtime.
function rewrite(text, target) {
  const known = [...SKILLS, ...ROLES].sort((a, b) => b.length - a.length).join('|');
  return text
    .replace(new RegExp(`harness:(${known})\\b`, 'g'), `${PREFIX}$1`)
    .replace(new RegExp(`\\$\\{CLAUDE_PLUGIN_ROOT\\}/skills/(${SKILLS.join('|')})/`, 'g'), (_, skill) => `${path.join(target.skills, PREFIX + skill)}/`)
    .replaceAll('${CLAUDE_PLUGIN_ROOT}', target.runtime);
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

export function copyTree(src, dest, transform) {
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyTree(from, to, transform);
    else if (entry.name.endsWith('.md')) writeFile(to, transform(fs.readFileSync(from, 'utf8'), from));
    else {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
    }
  }
}

// --- generators --------------------------------------------------------------------

function buildSkills(target) {
  const bodies = {};
  for (const skill of SKILLS) {
    const dest = path.join(target.skills, PREFIX + skill);
    fs.rmSync(dest, { recursive: true, force: true });
    let implicit = true;
    copyTree(path.join(PLUGIN, 'skills', skill), dest, (text, from) => {
      if (path.basename(from) !== 'SKILL.md' || path.dirname(from) !== path.join(PLUGIN, 'skills', skill)) return rewrite(text, target);
      const { meta, body } = parseFrontmatter(text);
      if (meta['disable-model-invocation'] === 'true') implicit = false;
      bodies[skill] = rewrite(body, target).trim();
      const header = `---\nname: ${PREFIX}${skill}\ndescription: ${rewrite(meta.description, target)}\n---\n`;
      return `${header}${rewrite(body, target)}`;
    });
    if (!implicit) writeFile(path.join(dest, 'agents', 'openai.yaml'), 'policy:\n  allow_implicit_invocation: false\n');
  }
  return bodies;
}

function buildAgents(target, skillBodies, models) {
  fs.mkdirSync(target.agents, { recursive: true });
  for (const file of fs.readdirSync(target.agents)) {
    if (file.startsWith(PREFIX) && file.endsWith('.toml')) fs.rmSync(path.join(target.agents, file));
  }
  for (const role of ROLES.filter((name) => !MAIN_SESSION_ROLES.has(name))) {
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
    writeFile(path.join(target.agents, `${PREFIX}${role}.toml`), `${lines.join('\n')}\n`);
  }
}

function buildRuntime(target) {
  fs.rmSync(target.runtime, { recursive: true, force: true });
  for (const part of RUNTIME_PARTS) fs.cpSync(path.join(PLUGIN, part), path.join(target.runtime, part), { recursive: true });
}

function codexHooks(target) {
  const source = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'hooks', 'hooks.json'), 'utf8')).hooks;
  const result = {};
  for (const [event, groups] of Object.entries(source)) {
    result[event] = groups.map((group) => {
      const converted = {
        hooks: group.hooks.map((hook) => ({ ...hook, command: `${hook.command.replaceAll('${CLAUDE_PLUGIN_ROOT}', target.runtime)} --host codex` })),
      };
      // Codex reports shell calls as Bash and every file edit as apply_patch.
      if (event === 'PreToolUse') converted.matcher = 'Bash|apply_patch';
      return converted;
    });
  }
  return result;
}

const isOurs = (group, runtime) => (group.hooks || []).some((hook) => typeof hook.command === 'string' && hook.command.includes(runtime));

function mergeHooks(target, remove = false) {
  let config = { hooks: {} };
  if (fs.existsSync(target.hooksFile)) {
    config = JSON.parse(fs.readFileSync(target.hooksFile, 'utf8'));
    config.hooks ||= {};
  }
  for (const event of Object.keys(config.hooks)) {
    config.hooks[event] = config.hooks[event].filter((group) => !isOurs(group, target.runtime));
    if (!config.hooks[event].length) delete config.hooks[event];
  }
  if (!remove) {
    for (const [event, groups] of Object.entries(codexHooks(target))) config.hooks[event] = [...(config.hooks[event] || []), ...groups];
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
  const core = fs.readFileSync(path.join(PLUGIN, 'hooks', 'core-rules.md'), 'utf8').replaceAll('{{VERIFY}}', `node "${path.join(target.runtime, 'scripts', 'verify.mjs')}"`);
  const roles = ROLES.filter((name) => !MAIN_SESSION_ROLES.has(name)).map((name) => `\`${PREFIX}${name}\``).join(', ');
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
  const home = env.HOME || os.homedir();
  const codex = env.CODEX_HOME || path.join(home, '.codex');
  return {
    agents: path.join(codex, 'agents'),
    skills: path.join(home, '.agents', 'skills'),
    hooksFile: path.join(codex, 'hooks.json'),
    rulesFile: path.join(codex, 'AGENTS.md'),
    runtime: path.join(env.HARNESS_HOME || path.join(home, '.harness'), 'codex'),
    // The usage journal reads the sessions of every profile listed here.
    codexHome: codex,
    homesFile: path.join(env.HARNESS_HOME || path.join(home, '.harness'), 'journal', 'codex-homes.json'),
  };
}

function listProfile(target, listed) {
  if (!target.homesFile) return;
  let homes = [];
  try {
    homes = JSON.parse(fs.readFileSync(target.homesFile, 'utf8'));
  } catch {
    // no list yet
  }
  const home = path.resolve(target.codexHome);
  const next = (Array.isArray(homes) ? homes : []).filter((entry) => entry !== home);
  if (listed) next.push(home);
  writeFile(target.homesFile, `${JSON.stringify(next, null, 2)}\n`);
}

export function projectTarget(dir) {
  const root = path.resolve(dir);
  return {
    agents: path.join(root, '.codex', 'agents'),
    skills: path.join(root, '.agents', 'skills'),
    hooksFile: path.join(root, '.codex', 'hooks.json'),
    rulesFile: path.join(root, 'AGENTS.md'),
    runtime: path.join(root, '.codex', 'harness'),
  };
}

// models.json maps a role's Claude model to a Codex model; an empty value keeps the Codex default.
export function install(target, models = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'adapters', 'codex', 'models.json'), 'utf8'))) {
  buildRuntime(target);
  const skillBodies = buildSkills(target);
  buildAgents(target, skillBodies, models);
  mergeHooks(target);
  managedBlock(target.rulesFile, BEGIN, END, rulesBlock(target));
  listProfile(target, true);
  return { roles: ROLES.filter((name) => !MAIN_SESSION_ROLES.has(name)), skills: SKILLS };
}

export function uninstall(target) {
  for (const skill of SKILLS) fs.rmSync(path.join(target.skills, PREFIX + skill), { recursive: true, force: true });
  if (fs.existsSync(target.agents)) {
    for (const file of fs.readdirSync(target.agents)) {
      if (file.startsWith(PREFIX) && file.endsWith('.toml')) fs.rmSync(path.join(target.agents, file));
    }
  }
  if (fs.existsSync(target.hooksFile)) mergeHooks(target, true);
  if (fs.existsSync(target.rulesFile)) managedBlock(target.rulesFile, BEGIN, END, null);
  fs.rmSync(target.runtime, { recursive: true, force: true });
  listProfile(target, false);
}

function main(argv) {
  const projectFlag = argv.indexOf('--project');
  const projectDir = projectFlag !== -1 ? argv[projectFlag + 1] : null;
  const preview = !argv.includes('--install') && !argv.includes('--uninstall') && !projectDir;
  const target = projectDir ? projectTarget(projectDir) : preview ? projectTarget(path.join(REPO_ROOT, 'dist', 'codex')) : userTarget();

  if (argv.includes('--uninstall')) {
    uninstall(target);
    console.log('harness убран из Codex. git-хуки снимаются отдельно: node plugin/scripts/install.mjs --uninstall');
    return 0;
  }
  if (preview) fs.rmSync(path.join(REPO_ROOT, 'dist', 'codex'), { recursive: true, force: true });
  const result = install(target);
  console.log(preview ? `Предпросмотр собран в ${path.join(REPO_ROOT, 'dist', 'codex')}, ничего не установлено.` : 'harness разложен для Codex.');
  console.log(`  роли:    ${target.agents} (${result.roles.map((name) => PREFIX + name).join(', ')})`);
  console.log(`  скиллы:  ${target.skills} (${result.skills.map((name) => PREFIX + name).join(', ')})`);
  console.log(`  хуки:    ${target.hooksFile}`);
  console.log(`  правила: ${target.rulesFile}`);
  if (!preview) {
    console.log('\nОсталось руками:');
    console.log('  1. Открой Codex и подтверди хуки командой /hooks: без этого они не запускаются.');
    console.log('  2. Поставь git-хуки, если ещё не стоят: node plugin/scripts/install.mjs');
    console.log('  3. Подпись ИИ в Codex настройкой не отключается (её включает политика аккаунта). Её держит git-хук commit-msg.');
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  process.exit(main(process.argv.slice(2)));
}
