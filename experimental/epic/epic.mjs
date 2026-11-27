#!/usr/bin/env node
// harness epic (draft, not wired into the plugin): a big task as a tree of nodes. Each node is a
// separate agent session in its own git worktree and branch; a child starts from its parents'
// branches. The planner session writes plan.json, the cards and the spec; only this script
// writes state.json. Node >= 20, no dependencies.
//
//   node epic.mjs check     <dir>                         is the plan complete
//   node epic.mjs status    <dir>                         the tree with statuses
//   node epic.mjs run       <dir> --permission-mode <m> [--detach]   start what may start, until
//                                                         nothing can; --detach outlives the caller
//   node epic.mjs mode      <dir> stop|nonstop            a child waits for acceptance, or for checks
//   node epic.mjs accept    <dir> <id>
//   node epic.mjs reject    <dir> <id> <remarks>          the node reworks them in its own session
//   node epic.mjs ask       <dir> <id> <question>         a read-only copy of the node session answers
//   node epic.mjs stop      <dir> <id>                    stop a running or limit-waiting node
//   node epic.mjs mr        <dir> <id> <url>
//   node epic.mjs merged    <dir> <id>
//   node epic.mjs size      <dir> <id>                    lines of the node, code apart from tests
//   node epic.mjs decisions <dir>                         what the nodes decided themselves
//   node epic.mjs affected  <dir> <spec file>             nodes whose cards link to that file

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SELF = fileURLToPath(import.meta.url);
const VERIFY = path.resolve(HERE, '../../plugin/scripts/verify.mjs');
const NODE_RULES = path.join(HERE, 'node.md');
const TICK = Number(process.env.HARNESS_EPIC_TICK_MS || 5000);
const LIMIT_WAIT = 15 * 60 * 1000;

const STATUS = {
  waiting: 'ждёт',
  queued: 'ждёт лимита',
  running: 'в работе',
  ready: 'к приёмке',
  rework: 'на доработке',
  stuck: 'застрял',
  accepted: 'принят',
  mr: 'в MR',
  merged: 'влит',
};
const SETTLED = ['ready', 'accepted', 'mr', 'merged'];
const ACCEPTED = ['accepted', 'mr', 'merged'];
const CARD_SECTIONS = ['Срез', 'Сценарии', 'Готово, когда', 'Не трогать', 'ТЗ'];
const EPIC_SECTIONS = ['Цель', 'Флаг'];

class EpicError extends Error {}
const refuse = (message) => {
  throw new EpicError(message);
};

function git(cwd, args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return { ok: res.status === 0, out: (res.stdout || '').trim(), err: (res.stderr || '').trim() };
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const firstLine = (text) => String(text).trim().split('\n')[0].slice(0, 200);

// --- plan ------------------------------------------------------------------------------------

export function loadPlan(dir) {
  return { parallel: 2, max_lines: 4000, ...JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8')) };
}

function findNode(plan, id) {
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

// Everything that keeps the plan from running, as a list of problems.
export function check(dir) {
  let plan;
  try {
    plan = loadPlan(dir);
  } catch (error) {
    return [`plan.json: ${error.message}`];
  }
  const problems = [];
  for (const field of ['name', 'repo', 'base', 'branch_prefix']) if (!plan[field]) problems.push(`plan.json: нет поля ${field}`);
  for (const field of ['parallel', 'max_lines']) if (!(Number.isInteger(plan[field]) && plan[field] > 0)) problems.push(`plan.json: ${field} — целое больше нуля`);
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
    else if (node.estimate > plan.max_lines && !node.indivisible) {
      problems.push(`узел ${node.id}: оценка ${node.estimate} выше потолка ${plan.max_lines} — режь на срезы мельче или укажи indivisible с причиной`);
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

// --- state -----------------------------------------------------------------------------------

export function readState(dir) {
  const file = path.join(dir, 'state.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { mode: 'stop', nodes: {} };
}

const entryOf = (state, id) => state.nodes[id] || { status: 'waiting' };

// The one way state.json changes: under a lock, so commands and the runner never overwrite each
// other. Nothing slow runs under it.
function withState(dir, change) {
  const lock = path.join(dir, '.state-lock');
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const since = fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
      if (Date.now() - since > 30000) fs.rmSync(lock, { recursive: true, force: true }); // left by a crash
      else sleep(20);
    }
  }
  try {
    const state = readState(dir);
    const result = change(state, (id) => (state.nodes[id] ||= { status: 'waiting' }));
    const file = path.join(dir, 'state.json');
    fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
    fs.renameSync(`${file}.tmp`, file);
    return result;
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// A pid outlives its process: after a reboot it may belong to anyone. Ours has the mark in its
// command line — the session id for a node, the script's name for the runner.
const confirmed = new Set();
function ours(pid, mark) {
  if (!alive(pid)) return false;
  if (confirmed.has(`${pid} ${mark}`)) return true;
  const ps = spawnSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
  const yes = ps.error ? true : ps.status === 0 && ps.stdout.includes(mark);
  if (yes) confirmed.add(`${pid} ${mark}`);
  return yes;
}

const readIf = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
const runnerPid = (dir) => Number(readIf(path.join(dir, 'run.pid'))) || 0;
const runnerAlive = (dir) => ours(runnerPid(dir), 'epic.mjs');
const sessionAlive = (entry) => Boolean(entry.session) && ours(entry.pid, entry.session);

const runHint = (dir) => (runnerAlive(dir) ? '' : `epic: скрипт сейчас не идёт. Запусти его: node "${SELF}" run "${dir}" --permission-mode <как у тебя> --detach`);
function hintRun(dir) {
  const hint = runHint(dir);
  if (hint) console.log(hint);
}

// The session was started detached: its pid leads its own process group, tools included.
function endSession(pid, session) {
  if (!(pid > 0) || !ours(pid, session)) return false;
  try {
    process.kill(-pid, 'SIGTERM');
    return true;
  } catch {
    return false;
  }
}

// --- branches --------------------------------------------------------------------------------

const branchOf = (plan, id) => `${plan.branch_prefix}/${id}`;
const worktreeOf = (dir, id) => path.join(dir, 'worktrees', id);
const headOf = (plan, ref) => git(plan.repo, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]).out || null;

// Where the node's own changes start: the epic base for a root, the parent's branch for one
// parent, a merge of the parents (a branch of its own) for several.
function baseRef(plan, node) {
  const parents = node.parents || [];
  if (!parents.length) return plan.base;
  return parents.length === 1 ? branchOf(plan, parents[0]) : `${branchOf(plan, node.id)}--base`;
}

// Brings the base of a node with several parents up to their current heads.
function buildBase(plan, node) {
  const parents = node.parents || [];
  if (parents.length < 2) return { ref: baseRef(plan, node) };
  let commit = headOf(plan, branchOf(plan, parents[0]));
  for (const parent of parents.slice(1)) {
    const other = headOf(plan, branchOf(plan, parent));
    const tree = git(plan.repo, ['merge-tree', '--write-tree', commit, other]);
    if (!tree.ok) return { error: `родители ${parents.join(', ')} правят одно и то же место: их ветки не сливаются без конфликта` };
    commit = git(plan.repo, ['commit-tree', tree.out.split('\n')[0], '-p', commit, '-p', other, '-m', `epic: base of ${node.id}`]).out;
  }
  git(plan.repo, ['update-ref', `refs/heads/${baseRef(plan, node)}`, commit]);
  return { ref: baseRef(plan, node) };
}

// A node is stale when a settled parent moved on (rework, a fix) and the node lacks its new head.
function isStale(plan, state, node) {
  if (!['ready', 'accepted'].includes(entryOf(state, node.id).status)) return false;
  return (node.parents || []).some(
    (parent) => SETTLED.includes(entryOf(state, parent).status) && !git(plan.repo, ['merge-base', '--is-ancestor', branchOf(plan, parent), branchOf(plan, node.id)]).ok,
  );
}

// Changed lines split into code, tests and the rest (docs, lock files, generated files, images):
// only code counts against the ceiling.
const TESTS = /(^|\/)(__tests__|__mocks__|tests?|specs?|e2e|cypress|fixtures?)\/|\.(test|spec|e2e|cy)\.[^/]+$/;
const OTHER =
  /(^|\/)(docs?|dist|build|generated|__generated__|locales?|i18n)\/|\.(md|mdx|txt|rst|adoc|snap|lock|map|svg|png|jpe?g|gif|ico|webp)$|(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$|\.min\.js$|\.generated\./;

export function countLines(numstat) {
  const lines = { code: 0, tests: 0, other: 0 };
  for (const row of numstat.split('\n').filter(Boolean)) {
    const [added, removed, file] = row.split('\t');
    if (added === '-') continue; // a binary file
    lines[TESTS.test(file) ? 'tests' : OTHER.test(file) ? 'other' : 'code'] += Number(added) + Number(removed);
  }
  return lines;
}

// The node's lines against its base, committed or not: the node checks itself before review.
function sizeOf(dir, plan, node) {
  const wt = worktreeOf(dir, node.id);
  const start = git(wt, ['merge-base', baseRef(plan, node), 'HEAD']).out;
  const rows = [git(wt, ['diff', '--numstat', start]).out];
  for (const file of git(wt, ['ls-files', '--others', '--exclude-standard']).out.split('\n').filter(Boolean)) {
    const text = fs.readFileSync(path.join(wt, file), 'utf8');
    if (text && !text.includes('\0')) rows.push(`${text.split('\n').length - (text.endsWith('\n') ? 1 : 0)}\t0\t${file}`);
  }
  return countLines(rows.join('\n'));
}

// --- running nodes ---------------------------------------------------------------------------

function remark(dir, id, text, author) {
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  fs.appendFileSync(path.join(dir, 'nodes', id, 'remarks.md'), `\n## ${stamp} · ${author}\n\n${text}\n`);
}

function prompt(dir, node, entry) {
  const folder = path.join(dir, 'nodes', node.id);
  const where = `\nПапка эпика: ${dir}\nУзел: ${node.id}\nПапка узла: ${folder}`;
  const remarks = fs.existsSync(path.join(folder, 'remarks.md')) ? `\nЗамечания: ${path.join(folder, 'remarks.md')}, новые внизу.` : '';
  if (!entry.session) return `Ты ведёшь узел эпика. Прочитай ${NODE_RULES} и работай по нему.${where}\nКарточка: ${path.join(folder, 'card.md')}${remarks}`;
  if (entry.status === 'rework') return `Доработка узла по замечаниям, правила те же: ${NODE_RULES}. Исправь и обнови отчёт.${where}${remarks}`;
  return `Сессия прервалась на лимите. Продолжай с того места, где остановилась.${where}`;
}

// Starts the node's session in its worktree; the worktree and branch appear on the first start.
function launch(dir, plan, node, entry, permissionMode) {
  const wt = worktreeOf(dir, node.id);
  if (!fs.existsSync(wt)) {
    const base = buildBase(plan, node);
    if (base.error) return { status: 'stuck', note: base.error };
    const branch = branchOf(plan, node.id);
    const made = git(plan.repo, headOf(plan, branch) ? ['worktree', 'add', wt, branch] : ['worktree', 'add', '-b', branch, wt, base.ref]);
    if (!made.ok) return { status: 'stuck', note: `worktree не создан: ${firstLine(made.err)}` };
  }
  const session = entry.session || crypto.randomUUID();
  // The node writes its report into the epic folder, outside its working directory.
  const args = ['-p', prompt(dir, node, entry), '--agent', 'harness:orchestrator', '--output-format', 'json', '--permission-mode', permissionMode, '--add-dir', dir];
  args.push(...(entry.session ? ['--resume', session] : ['--session-id', session]));
  const folder = path.join(dir, 'nodes', node.id);
  const out = fs.openSync(path.join(folder, 'run.json'), 'w');
  const err = fs.openSync(path.join(folder, 'run.log'), 'a');
  // A session resumed after a limit may have written its report before the limit hit.
  const started = entry.status === 'queued' && entry.started_at ? entry.started_at : new Date().toISOString();
  const child = spawn('claude', args, { cwd: wt, detached: true, stdio: ['ignore', out, err] });
  child.on('error', () => {});
  child.unref();
  fs.closeSync(out);
  fs.closeSync(err);
  if (!child.pid) return { status: 'stuck', note: 'не запустился claude' };
  return { status: 'running', pid: child.pid, session, note: '', started_at: started };
}

// The checks the script makes itself: a session saying it is done is not proof.
function settle(dir, plan, node) {
  const wt = worktreeOf(dir, node.id);
  const branch = branchOf(plan, node.id);
  if (git(wt, ['symbolic-ref', '-q', 'HEAD']).out !== `refs/heads/${branch}`) return { status: 'stuck', note: `worktree ушёл с ветки узла ${branch}` };
  if (git(wt, ['status', '--porcelain']).out) return { status: 'stuck', note: 'в worktree незакоммиченные правки' };
  const verify = spawnSync(process.execPath, [VERIFY], { cwd: wt, encoding: 'utf8' });
  if (verify.status !== 0) {
    const lines = verify.stdout.split('\n').map((line) => line.trim());
    const tail = [...lines.filter((line) => /НЕ ПРОЙДЕН/.test(line)), ...lines.filter((line) => /полный вывод/.test(line))];
    return { status: 'stuck', note: `verify не прошёл${tail.length ? `: ${tail.join('; ')}` : ''}` };
  }
  const lines = sizeOf(dir, plan, node);
  return { status: 'ready', lines, note: lines.code > plan.max_lines ? `выше потолка: ${lines.code} строк кода при оценке ${node.estimate}` : '' };
}

// What a finished session left: its answer, its report, its commits.
function finish(dir, plan, node, entry) {
  const folder = path.join(dir, 'nodes', node.id);
  const raw = readIf(path.join(folder, 'run.json'));
  let answer = null;
  try {
    answer = JSON.parse(raw);
  } catch {
    // not an answer: the session broke
  }
  const done = { pid: null, session: answer?.session_id || entry.session, cost: (entry.cost || 0) + (answer?.total_cost_usd || 0) };
  const text = String(answer?.result ?? raw);
  if (!answer || answer.is_error) {
    if (/usage limit|rate limit|limit reached|hit your limit/i.test(text)) {
      const reset = Number(/\|(\d{10})\b/.exec(text)?.[1]);
      return { ...done, status: 'queued', retry_at: reset ? reset * 1000 + 60000 : Date.now() + LIMIT_WAIT, note: 'ждёт сброса лимита' };
    }
    return { ...done, status: 'stuck', note: `сессия упала: ${firstLine(text) || 'нет ответа'}` };
  }
  const report = path.join(folder, 'report.md');
  if (!fs.existsSync(report)) return { ...done, status: 'stuck', note: 'нет отчёта report.md' };
  if (fs.statSync(report).mtimeMs < Date.parse(entry.started_at)) return { ...done, status: 'stuck', note: 'отчёт не обновлён в этом запуске' };
  const verdict = /^ИТОГ:\s*(.*)$/m.exec(fs.readFileSync(report, 'utf8'))?.[1]?.trim();
  if (!verdict) return { ...done, status: 'stuck', note: 'в отчёте нет строки «ИТОГ:»' };
  if (!/^готово/i.test(verdict)) return { ...done, status: 'stuck', note: verdict };
  return { ...done, ...settle(dir, plan, node) };
}

// A stale node takes its parents' new heads. A conflict or failed checks go back to the node;
// a node that already got a conflict and still lacks the parent stops instead of looping.
function refresh(dir, plan, node, entry) {
  const base = buildBase(plan, node);
  if (base.error) return { status: 'stuck', note: base.error };
  const wt = worktreeOf(dir, node.id);
  if (entry.refreshing) git(wt, ['merge', '--abort']); // a runner died mid-merge
  if (!git(wt, ['merge', '--no-edit', base.ref]).ok) {
    git(wt, ['merge', '--abort']);
    if (entry.conflicts) return { status: 'stuck', note: `узел так и не влил обновлённого родителя (${base.ref})` };
    remark(dir, node.id, `Родитель изменился, и его ветка не вливается без конфликта. Влей ${base.ref} в свою ветку (git merge), разреши конфликт, сохранив поведение обеих сторон, и прогони проверки.`, 'скрипт');
    return { status: 'rework', note: 'конфликт с обновлённым родителем', conflicts: 1 };
  }
  const checked = settle(dir, plan, node);
  if (checked.status !== 'ready') {
    remark(dir, node.id, `После того как в ветку влилась новая версия родителя (${base.ref}): ${checked.note}. Почини.`, 'скрипт');
    return { status: 'rework', note: `после обновления от родителя: ${checked.note}` };
  }
  return { lines: checked.lines, conflicts: 0, note: `обновлён от родителя${checked.note ? `; ${checked.note}` : ''}` };
}

function startable(state, node) {
  const entry = entryOf(state, node.id);
  if (entry.status === 'rework') return true;
  if (entry.status === 'queued') return Date.now() >= entry.retry_at;
  if (entry.status !== 'waiting') return false;
  const enough = state.mode === 'nonstop' ? SETTLED : ACCEPTED;
  return (node.parents || []).every((parent) => enough.includes(entryOf(state, parent).status));
}

// One pass: collect finished sessions, refresh stale nodes, start what may start.
// Says whether there is anything left to wait for.
function step(dir, plan, permissionMode) {
  const nodes = order(plan).map(({ node }) => node);
  for (const node of nodes) {
    const entry = entryOf(readState(dir), node.id);
    if (entry.status !== 'running' || sessionAlive(entry)) continue;
    const result = finish(dir, plan, node, entry);
    withState(dir, (state, edit) => {
      // Stopped by the owner while its checks ran: the owner's word stands.
      if (edit(node.id).status !== 'running' || edit(node.id).pid !== entry.pid) return;
      Object.assign(edit(node.id), result);
      // The node took its updated parent: a later conflict is a new one.
      if (result.status === 'ready' && !isStale(plan, state, node)) edit(node.id).conflicts = 0;
    });
  }
  for (const node of nodes) {
    const state = readState(dir);
    const entry = entryOf(state, node.id);
    if (!entry.refreshing && !isStale(plan, state, node)) continue;
    // Marked before the merge: until the merged branch passes the checks, commands leave the
    // node alone, and a runner that dies meanwhile has the next one check it again.
    const marked = withState(dir, (_, edit) => ['ready', 'accepted'].includes(edit(node.id).status) && (edit(node.id).refreshing = true));
    if (!marked) continue;
    const result = refresh(dir, plan, node, entry);
    withState(dir, (_, edit) => Object.assign(edit(node.id), result, { refreshing: false }));
  }
  for (const node of nodes) {
    const state = readState(dir);
    if (nodes.filter((other) => entryOf(state, other.id).status === 'running').length >= plan.parallel) break;
    if (!startable(state, node)) continue;
    const before = entryOf(state, node.id).status;
    const result = launch(dir, plan, node, entryOf(state, node.id), permissionMode);
    const kept = withState(dir, (_, edit) => edit(node.id).status === before && Object.assign(edit(node.id), result));
    if (!kept) endSession(result.pid, result.session); // stopped while it was starting
  }
  const state = readState(dir);
  return nodes.some((node) => ['running', 'queued'].includes(entryOf(state, node.id).status) || startable(state, node));
}

// --- commands --------------------------------------------------------------------------------

async function run(dir, args) {
  const rest = args.filter((arg) => arg !== '--detach');
  const permissionMode = rest.includes('--permission-mode') ? rest[rest.indexOf('--permission-mode') + 1] : '';
  if (!permissionMode || permissionMode.startsWith('-')) refuse('нужен --permission-mode: тот же режим, что у твоей сессии');
  const problems = check(dir);
  if (problems.length) refuse(`план не готов, сначала check:\n${problems.map((line) => `- ${line}`).join('\n')}`);
  const other = runnerPid(dir);
  if (other && other !== process.pid && runnerAlive(dir)) return console.log(`epic: скрипт уже идёт (pid ${other})`);
  if (args.includes('--detach')) {
    // Apart from the session that started it: closing that session does not stop the epic.
    const log = fs.openSync(path.join(dir, 'run.log'), 'a');
    const child = spawn(process.execPath, [SELF, 'run', dir, '--permission-mode', permissionMode], { detached: true, stdio: ['ignore', log, log] });
    child.unref();
    fs.closeSync(log);
    fs.writeFileSync(path.join(dir, 'run.pid'), String(child.pid)); // status sees it at once
    return console.log(`epic: скрипт запущен в фоне (pid ${child.pid}), журнал: ${path.join(dir, 'run.log')}`);
  }
  fs.writeFileSync(path.join(dir, 'run.pid'), String(process.pid));
  const plan = loadPlan(dir);
  try {
    while (step(dir, plan, permissionMode)) await new Promise((resolve) => setTimeout(resolve, TICK));
  } finally {
    fs.rmSync(path.join(dir, 'run.pid'), { force: true });
  }
  status(dir);
}

function status(dir) {
  const plan = loadPlan(dir);
  const state = readState(dir);
  console.log(`ЭПИК ${plan.name} · ${state.mode === 'nonstop' ? 'без остановок' : 'с остановками'} · параллельно ${plan.parallel} · потолок ${plan.max_lines}`);
  for (const { node, level } of order(plan)) {
    const entry = entryOf(state, node.id);
    const extras = [node.title];
    if (entry.lines) extras.push(`код ${entry.lines.code}, тесты ${entry.lines.tests}`);
    if ((node.parents || []).length > 1) extras.push(`от ${node.parents.join(', ')}`);
    if (entry.refreshing) extras.push('обновляется от родителя');
    else if (isStale(plan, state, node)) extras.push('устарел: обновит run');
    extras.push(entry.mr, entry.note);
    console.log(`${`${'  '.repeat(level)}${node.id}`.padEnd(20)} ${STATUS[entry.status].padEnd(12)} ${extras.filter(Boolean).join(' · ')}`.trimEnd());
  }
  const acceptable = plan.nodes.filter(
    (node) => entryOf(state, node.id).status === 'ready' && !entryOf(state, node.id).refreshing && (node.parents || []).every((parent) => ACCEPTED.includes(entryOf(state, parent).status)),
  );
  const cost = Object.values(state.nodes).reduce((sum, entry) => sum + (entry.cost || 0), 0);
  console.log(`Можно принимать: ${acceptable.map((node) => node.id).join(', ') || 'нет'}`);
  console.log(`Расход узлов: ≈ $${cost.toFixed(2)} · скрипт ${runnerAlive(dir) ? 'идёт' : 'не идёт'}`);
  const pending = plan.nodes.some(
    (node) => ['running', 'queued', 'rework'].includes(entryOf(state, node.id).status) || entryOf(state, node.id).refreshing || isStale(plan, state, node) || startable(state, node),
  );
  if (pending) hintRun(dir);
}

function setMode(dir, [mode]) {
  if (!['stop', 'nonstop'].includes(mode)) refuse('режим — stop или nonstop');
  withState(dir, (state) => {
    state.mode = mode;
  });
  console.log(`epic: режим ${mode === 'stop' ? 'с остановками: потомок ждёт приёмки родителя' : 'без остановок: потомок ждёт только проверок родителя'}`);
  hintRun(dir);
}

function notRefreshing(dir, entry, id) {
  if (entry.refreshing) refuse(`узел ${id} обновляется от родителя: подожди, пока run его проверит${runHint(dir) ? `\n${runHint(dir)}` : ''}`);
  return entry;
}

// Stops a node's session and its tools: a hung or wrong-headed node, or the start of a subtree
// the owner wants to rethink. The node stays stuck until reject gives it a way on.
function stop(dir, [id]) {
  findNode(loadPlan(dir), id);
  const was = withState(dir, (_, edit) => {
    const entry = edit(id);
    if (!['running', 'queued'].includes(entry.status)) refuse(`узел ${id} ${STATUS[entry.status]}: остановить можно узел в работе или ждущий лимита`);
    const before = { ...entry };
    Object.assign(entry, { status: 'stuck', note: 'остановлен владельцем', pid: null });
    return before;
  });
  const ended = was.status === 'running' && endSession(was.pid, was.session);
  const how = was.status === 'queued' ? 'больше не ждёт лимита' : ended ? 'сессия остановлена' : 'сессия уже закончилась, её результат не засчитан';
  console.log(`epic: узел ${id} остановлен: ${how}. Продолжить — reject с указанием, что делать`);
}

function accept(dir, [id]) {
  const plan = loadPlan(dir);
  const node = findNode(plan, id);
  withState(dir, (state, edit) => {
    const entry = notRefreshing(dir, edit(id), id);
    if (entry.status !== 'ready') refuse(`узел ${id} ${STATUS[entry.status]}: принять можно только узел «к приёмке»`);
    const open = (node.parents || []).filter((parent) => !ACCEPTED.includes(entryOf(state, parent).status));
    if (open.length) refuse(`сначала прими родителей: ${open.join(', ')}`);
    if (isStale(plan, state, node)) refuse(`узел ${id} устарел: родитель изменился, run обновит узел`);
    Object.assign(entry, { status: 'accepted', note: '' });
  });
  console.log(`epic: узел ${id} принят`);
  hintRun(dir);
}

function reject(dir, [id, ...words]) {
  findNode(loadPlan(dir), id);
  const text = words.join(' ').trim() || refuse('нужны замечания: что не так и что сделать');
  withState(dir, (state, edit) => {
    const entry = notRefreshing(dir, edit(id), id);
    if (!['ready', 'accepted', 'stuck'].includes(entry.status)) refuse(`узел ${id} ${STATUS[entry.status]}: отклонить можно узел к приёмке, принятый или застрявший`);
    remark(dir, id, text, 'владелец');
    Object.assign(entry, { status: 'rework', note: 'замечания владельца' });
  });
  console.log(`epic: замечания отданы узлу ${id}`);
  hintRun(dir);
}

function ask(dir, [id, ...words]) {
  findNode(loadPlan(dir), id);
  const entry = entryOf(readState(dir), id);
  if (!entry.session) refuse(`у узла ${id} ещё нет сессии`);
  if (entry.status === 'running') refuse(`узел ${id} в работе: спроси, когда закончит`);
  const question = `Вопрос владельца эпика по твоему узлу. Только ответь, ничего не меняй.\n\n${words.join(' ')}`;
  const res = spawnSync('claude', ['-p', question, '--resume', entry.session, '--fork-session', '--permission-mode', 'plan', '--output-format', 'json', '--add-dir', dir], {
    cwd: worktreeOf(dir, id),
    encoding: 'utf8',
  });
  let answer;
  try {
    answer = JSON.parse(res.stdout).result;
  } catch {
    answer = `${res.stdout || ''}${res.stderr || ''}`.trim() || 'сессия не ответила';
  }
  console.log(answer);
}

function moveOn(from, to) {
  return (dir, [id, url]) => {
    findNode(loadPlan(dir), id);
    if (to === 'mr' && !url) refuse('нужна ссылка на MR');
    withState(dir, (state, edit) => {
      const entry = notRefreshing(dir, edit(id), id);
      if (entry.status !== from) refuse(`узел ${id} ${STATUS[entry.status]}, а нужен «${STATUS[from]}»`);
      Object.assign(entry, { status: to }, url ? { mr: url } : {});
    });
    console.log(`epic: узел ${id} ${STATUS[to]}`);
  };
}

function size(dir, [id]) {
  const plan = loadPlan(dir);
  const node = findNode(plan, id);
  if (!fs.existsSync(worktreeOf(dir, id))) refuse(`у узла ${id} ещё нет worktree`);
  const lines = sizeOf(dir, plan, node);
  console.log(`код ${lines.code} (потолок ${plan.max_lines}, оценка ${node.estimate}) · тесты ${lines.tests} · прочее ${lines.other}`);
  if (lines.code > plan.max_lines) console.log('Выше потолка: сначала убери чужое и попутное, осталось больше — объясни в отчёте.');
}

function decisions(dir) {
  const plan = loadPlan(dir);
  let any = false;
  for (const { node } of order(plan)) {
    const file = path.join(dir, 'nodes', node.id, 'report.md');
    if (!fs.existsSync(file)) continue;
    const found = sections(fs.readFileSync(file, 'utf8'));
    for (const name of ['Решил сам', 'Отступления от ТЗ']) {
      const text = found.get(name);
      if (!text || /^нет\.?$/i.test(text)) continue;
      console.log(`## ${node.id} · ${name}\n\n${text}\n`);
      any = true;
    }
  }
  if (!any) console.log('epic: узлы ничего не решали сами и от ТЗ не отступали');
}

function affected(dir, [file]) {
  if (!file) refuse('нужен файл ТЗ: путь от папки эпика или от spec/');
  const target = [path.resolve(file), path.resolve(dir, file), path.resolve(dir, 'spec', file)].find((candidate) => fs.existsSync(candidate));
  if (!target) refuse(`нет такого файла ТЗ: ${file}`);
  const plan = loadPlan(dir);
  const hit = plan.nodes.filter((node) => {
    const card = path.join(dir, 'nodes', node.id, 'card.md');
    return fs.existsSync(card) && links(fs.readFileSync(card, 'utf8')).some((link) => path.resolve(path.dirname(card), link) === target);
  });
  console.log(hit.length ? hit.map((node) => `${node.id} · ${STATUS[entryOf(readState(dir), node.id).status]} · ${node.title || ''}`).join('\n') : 'epic: на этот файл не ссылается ни одна карточка');
}

function checkCommand(dir) {
  const problems = check(dir);
  if (problems.length) refuse(`план не готов:\n${problems.map((line) => `- ${line}`).join('\n')}`);
  const plan = loadPlan(dir);
  console.log(`epic: план в порядке — узлов ${plan.nodes.length}, уровней ${Math.max(...order(plan).map(({ level }) => level)) + 1}`);
}

const COMMANDS = {
  check: checkCommand,
  status,
  run,
  mode: setMode,
  accept,
  reject,
  ask,
  stop,
  mr: moveOn('accepted', 'mr'),
  merged: moveOn('mr', 'merged'),
  size,
  decisions,
  affected,
};

export async function main(argv) {
  const [command, dir, ...rest] = argv;
  if (!COMMANDS[command] || !dir) {
    console.error(`Команды: ${Object.keys(COMMANDS).join(', ')}. Вызов: node epic.mjs <команда> <папка эпика> …`);
    return 2;
  }
  const epic = path.resolve(dir);
  if (!fs.existsSync(path.join(epic, 'plan.json'))) {
    console.error(`epic: в ${epic} нет plan.json`);
    return 1;
  }
  try {
    await COMMANDS[command](epic, rest);
    return 0;
  } catch (error) {
    if (!(error instanceof EpicError)) throw error;
    console.error(`epic: ${error.message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
