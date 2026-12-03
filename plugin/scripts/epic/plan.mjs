// The plan of an epic: the tree of nodes, the cards, the spec, and what is missing in them.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const CARD_SECTIONS = ['Срез', 'Сценарии', 'Готово, когда', 'Не трогать', 'ТЗ'];
const EPIC_SECTIONS = ['Цель', 'Флаг'];
const TASK_TITLE = 80;
const TASK_LENGTH = { epic: [500, 1000], node: [300, 700] };

export class EpicError extends Error {}
export const refuse = (message) => {
  throw new EpicError(message);
};

export function git(cwd, args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const raw = res.stdout || '';
  return { ok: res.status === 0, raw, out: raw.trim(), err: (res.stderr || '').trim() };
}

export const firstLine = (text) => String(text).trim().split('\n')[0].slice(0, 200);

export function readIf(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

export function loadPlan(dir) {
  return { parallel: 2, max_lines: 4000, first_nodes: 3, first_max_lines: 1500, ...JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8')) };
}

// The ceiling of a node in lines of code. The first nodes set the architecture and the way the rest
// will go: they stay small, so the owner checks that way before the other nodes follow it.
export function ceilingOf(plan, node) {
  let first = [];
  try {
    first = order(plan).slice(0, plan.first_nodes).map((one) => one.node.id);
  } catch {
    // a cycle: reported by the check, every node gets the common ceiling meanwhile
  }
  return first.includes(node.id) ? Math.min(plan.first_max_lines, plan.max_lines) : plan.max_lines;
}
export const ceilingNote = (plan) => `потолок ${plan.max_lines}, у первых ${plan.first_nodes} — ${Math.min(plan.first_max_lines, plan.max_lines)}`;

export function findNode(plan, id) {
  return plan.nodes.find((node) => node.id === id) || refuse(`в плане нет узла ${id}`);
}

// Nodes parents first, each with its level: the longest way down from a root.
export function order(plan) {
  const byId = new Map(plan.nodes.map((node) => [node.id, node]));
  const level = new Map();
  const visiting = new Set();
  const visit = (node) => {
    if (level.has(node.id)) return level.get(node.id);
    if (visiting.has(node.id)) refuse(`узел ${node.id}: цикл в зависимостях`);
    visiting.add(node.id);
    const above = (node.parents || []).filter((id) => byId.has(id)).map((id) => visit(byId.get(id)));
    visiting.delete(node.id);
    level.set(node.id, above.length ? Math.max(...above) + 1 : 0);
    return level.get(node.id);
  };
  plan.nodes.forEach(visit);
  return plan.nodes.map((node) => ({ node, level: level.get(node.id) })).sort((a, b) => a.level - b.level);
}

// `## Heading` sections of a markdown file, by name.
export function sections(text) {
  const found = new Map();
  let current = null;
  for (const line of text.split('\n')) {
    const head = /^##\s+(.+?)\s*$/.exec(line);
    if (head) found.set((current = head[1]), []);
    else if (current) found.get(current).push(line);
  }
  return new Map([...found].map(([name, lines]) => [name, lines.join('\n').trim()]));
}

// Local link targets of a markdown text, without anchors.
export function links(text) {
  return [...text.matchAll(/\]\(([^)\s]+)\)/g)]
    .map((match) => match[1].split('#')[0])
    .filter((target) => target && !/^[a-z][a-z0-9+.-]*:/i.test(target));
}

function checkDoc(file, label, required) {
  if (!fs.existsSync(file)) return [`${label}: файла нет`];
  const found = sections(fs.readFileSync(file, 'utf8'));
  return required.filter((name) => !found.get(name)).map((name) => `${label}: нет раздела «${name}» или он пустой`);
}

function checkCard(dir, node) {
  const file = path.join(dir, 'nodes', node.id, 'card.md');
  const label = `nodes/${node.id}/card.md`;
  const problems = checkDoc(file, label, CARD_SECTIONS);
  if (!fs.existsSync(file)) return problems;
  const text = fs.readFileSync(file, 'utf8');
  if (sections(text).get('ТЗ') && !links(sections(text).get('ТЗ')).length) problems.push(`${label}: в разделе «ТЗ» нет ссылок на spec/`);
  for (const target of links(text)) if (!fs.existsSync(path.resolve(path.dirname(file), target))) problems.push(`${label}: битая ссылка ${target}`);
  return problems;
}

// The spec is read by navigation: every file of it is reachable from the index.
function checkSpec(dir) {
  const index = path.join(dir, 'spec', 'index.md');
  if (!fs.existsSync(index)) return ['spec/index.md: файла нет'];
  const problems = [];
  const listed = new Set();
  for (const target of links(fs.readFileSync(index, 'utf8'))) {
    const file = path.resolve(path.dirname(index), target);
    if (fs.existsSync(file)) listed.add(file);
    else problems.push(`spec/index.md: битая ссылка ${target}`);
  }
  for (const part of ['source', 'added']) {
    const folder = path.join(dir, 'spec', part);
    if (!fs.existsSync(folder)) continue;
    for (const name of fs.readdirSync(folder, { recursive: true })) {
      if (String(name).endsWith('.md') && !listed.has(path.join(folder, name))) problems.push(`spec/${part}/${name}: нет в оглавлении spec/index.md`);
    }
  }
  return problems;
}

// The card for people, in the form a task manager takes it.
export const taskText = (file) => readIf(file).replace(/<!--[\s\S]*?-->/g, '').trim();

function checkTask(file, label, [least, most]) {
  if (!fs.existsSync(file)) return [`${label}: файла нет`];
  const text = taskText(file);
  const type = /^Тип:(.*)$/m.exec(text);
  const head = /^#[ \t]+(.+)$/m.exec(type ? text.slice(0, type.index) : text);
  const problems = [];
  const title = head ? head[1].trim() : '';
  if (!title) problems.push(`${label}: нет названия`);
  else if (title.length > TASK_TITLE) problems.push(`${label}: название ${title.length} символов, а можно ${TASK_TITLE}`);
  if (!/^(фича|исправление|рефакторинг)$/.test(type ? type[1].trim() : '')) problems.push(`${label}: тип — фича, исправление или рефакторинг`);
  // Without the type line the description is whatever follows the title.
  const before = type || head;
  const description = text.slice(before ? before.index + before[0].length : 0).trim();
  if (description.length < least || description.length > most) problems.push(`${label}: описание ${description.length} символов, а нужно ${least}–${most}`);
  if (description.includes('`')) problems.push(`${label}: без обратных кавычек`);
  return problems;
}

export const taskFile = (dir, id) => (id ? path.join(dir, 'nodes', id, 'task.md') : path.join(dir, 'task.md'));

function checkTasks(dir) {
  let nodes;
  try {
    ({ nodes } = loadPlan(dir));
  } catch {
    // the plan itself is already reported
  }
  if (!Array.isArray(nodes)) nodes = [];
  return [
    ...checkTask(taskFile(dir), 'task.md', TASK_LENGTH.epic),
    ...nodes.flatMap((node) => checkTask(taskFile(dir, node.id), `nodes/${node.id}/task.md`, TASK_LENGTH.node)),
  ];
}

// Every gap of the plan. A card for people is no reason to hold the work.
export const check = (dir) => [...checkPlan(dir), ...checkTasks(dir)];

// Everything that keeps the plan from running, as a list of problems.
export function checkPlan(dir) {
  let plan;
  try {
    plan = loadPlan(dir);
  } catch (error) {
    return [`plan.json: ${error.message}`];
  }
  const problems = [];
  for (const field of ['name', 'repo', 'base', 'branch_prefix']) if (!plan[field]) problems.push(`plan.json: нет поля ${field}`);
  for (const field of ['parallel', 'max_lines', 'first_max_lines']) if (!(Number.isInteger(plan[field]) && plan[field] > 0)) problems.push(`plan.json: ${field} — целое больше нуля`);
  if (!(Number.isInteger(plan.first_nodes) && plan.first_nodes >= 0)) problems.push('plan.json: first_nodes — целое, ноль или больше');
  if (plan.repo && plan.base && !git(plan.repo, ['rev-parse', '--verify', '-q', `${plan.base}^{commit}`]).ok) problems.push(`plan.json: в ${plan.repo} нет ${plan.base}`);
  if (!Array.isArray(plan.nodes) || !plan.nodes.length) return [...problems, 'plan.json: нет узлов'];
  const ids = new Set();
  for (const node of plan.nodes) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(node.id || '')) problems.push(`узел «${node.id}»: id — латиница в нижнем регистре, цифры и дефис`);
    else if (ids.has(node.id)) problems.push(`узел ${node.id}: id повторяется`);
    ids.add(node.id);
  }
  for (const node of plan.nodes) {
    for (const parent of node.parents || []) if (!ids.has(parent)) problems.push(`узел ${node.id}: нет родителя ${parent}`);
    if (!(node.estimate > 0)) problems.push(`узел ${node.id}: нет оценки estimate`);
    else if (node.estimate > ceilingOf(plan, node) && !node.indivisible) {
      const first = ceilingOf(plan, node) < plan.max_lines ? ` (у первых ${plan.first_nodes} узлов: на них владелец проверяет архитектуру)` : '';
      problems.push(`узел ${node.id}: оценка ${node.estimate} выше потолка ${ceilingOf(plan, node)}${first} — режь на срезы мельче или укажи indivisible с причиной`);
    }
    problems.push(...checkCard(dir, node));
  }
  try {
    order(plan);
  } catch (error) {
    problems.push(error.message);
  }
  const roots = plan.nodes.filter((node) => !(node.parents || []).length).map((node) => node.id);
  if (roots.length > 1) problems.push(`корней у дерева ${roots.length} (${roots.join(', ')}): корень один, он заводит флаг, остальные узлы — его потомки`);
  return [...problems, ...checkDoc(path.join(dir, 'epic.md'), 'epic.md', EPIC_SECTIONS), ...checkSpec(dir)];
}
