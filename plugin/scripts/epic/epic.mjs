#!/usr/bin/env node
// harness epic: a big task as a tree of nodes. Each node is a
// separate agent session in its own git worktree and branch; a child starts from its parents'
// branches. The planner session writes plan.json, the cards and the spec; only this script
// writes state.json. Any session may be lost: the next one, of any agent, goes on from the files.
// Node >= 20, no dependencies.
//
//   node epic.mjs check     <dir>                         is the plan complete
//   node epic.mjs status    <dir>                         the tree with statuses
//   node epic.mjs run       <dir> --permission-mode <m> [--detach]   start what may start, until
//                                                         nothing can; --detach outlives the caller
//   node epic.mjs mode      <dir> stop|nonstop            a child waits for acceptance, or for checks
//   node epic.mjs pause     <dir> [id]                    end what is begun, start nothing new
//   node epic.mjs stop      <dir> [id]                    the same, and end the sessions right away
//   node epic.mjs resume    <dir> [id]                    lift the hold, go on with what was interrupted;
//                                                         a stuck node goes on only by its id
//   node epic.mjs agent     <dir> claude|codex [--home <folder>]   who runs the next launches
//   node epic.mjs accept    <dir> <id>
//   node epic.mjs reject    <dir> <id> <remarks>          the node reworks them
//   node epic.mjs ask       <dir> <id> <question>         a read-only copy of the node session answers
//   node epic.mjs mr        <dir> <id> <url>
//   node epic.mjs merged    <dir> <id>
//   node epic.mjs size      <dir> <id>                    lines of the node, code apart from tests
//   node epic.mjs split     <dir> <id>                    the node becomes the nodes of nodes/<id>/split.json;
//                                                         its branch stays as their draft
//   node epic.mjs tasks     <dir> [id]                    the cards for people
//   node epic.mjs decisions <dir>                         what the nodes decided themselves
//   node epic.mjs affected  <dir> <spec file>             nodes whose cards link to that file

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { askCommand, outcome } from './agents.mjs';
import { branchOf, countLines, isStale, sizeOf, worktreeOf } from './branches.mjs';
import { answered, collect, giveWork, pending, sameSession, step } from './nodes.mjs';
import { EpicError, ceilingNote, ceilingOf, check, checkPlan, findNode, links, loadPlan, order, refuse, sections, taskFile, taskText } from './plan.mjs';
import { ACCEPTED, STATUS, endHelpers, endSessions, entryOf, held, leaveRunner, processes, readState, runnerAlive, runnerPid, sameAgent, sessionAlive, takeRunner, withState } from './state.mjs';

export { check, countLines, links, loadPlan, order, readState, sections };

const SELF = fileURLToPath(import.meta.url);
const TICK = Number(process.env.HARNESS_EPIC_TICK_MS || 5000);
const HOLD = { pause: 'на паузе', stop: 'остановлен' };
const MODES = ['default', 'acceptEdits', 'auto', 'dontAsk', 'plan', 'bypassPermissions'];

const runHint = (dir) => (runnerAlive(dir) ? '' : `epic: скрипт сейчас не идёт. Запусти его: node "${SELF}" run "${dir}" --permission-mode <как у тебя> --detach`);
function hintRun(dir) {
  const hint = runHint(dir);
  if (hint) console.log(hint);
}

function modeOf(args) {
  const mode = args.includes('--permission-mode') ? args[args.indexOf('--permission-mode') + 1] : '';
  if (!mode || mode.startsWith('-')) refuse('нужен --permission-mode: тот же режим, что у твоей сессии');
  if (!MODES.includes(mode)) refuse(`у --permission-mode нет режима «${mode}», есть ${MODES.join(', ')}`);
  // A node session has nobody to ask: in plan mode it would end without writing anything.
  if (mode === 'plan') refuse('--permission-mode plan не годится: узел в нём ничего не напишет. Нужен режим, в котором сессия правит файлы сама');
  return mode;
}

async function run(dir, args) {
  const permissionMode = modeOf(args);
  const problems = checkPlan(dir);
  if (problems.length) refuse(`план не готов, сначала check:\n${problems.map((line) => `- ${line}`).join('\n')}`);
  if (args.includes('--detach')) {
    const other = takeRunner(dir, () => {
      // Apart from the session that started it: closing that session does not stop the epic.
      const log = fs.openSync(path.join(dir, 'run.log'), 'a');
      const child = spawn(process.execPath, [SELF, 'run', dir, '--permission-mode', permissionMode], { detached: true, stdio: ['ignore', log, log] });
      child.unref();
      fs.closeSync(log);
      return child.pid;
    });
    return console.log(other ? `epic: скрипт уже идёт (pid ${other})` : `epic: скрипт запущен в фоне (pid ${runnerPid(dir)}), журнал: ${path.join(dir, 'run.log')}`);
  }
  const other = takeRunner(dir, () => process.pid);
  if (other) return console.log(`epic: скрипт уже идёт (pid ${other})`);
  // The plan is read anew on every tick: split changes it while the runner goes on.
  let plan = loadPlan(dir);
  // Deciding to leave and leaving are one step: a command that gives the runner something to do is
  // either seen here or finds no runner.
  const left = () =>
    !pending((plan = loadPlan(dir)), readState(dir)) &&
    withState(dir, (state) => {
      if (pending((plan = loadPlan(dir)), state)) return false;
      leaveRunner(dir);
      return true;
    });
  try {
    for (step(dir, plan, permissionMode); !left(); step(dir, plan, permissionMode)) await new Promise((resolve) => setTimeout(resolve, TICK));
  } catch (error) {
    withState(dir, () => leaveRunner(dir));
    throw error;
  }
  status(dir);
}

function status(dir) {
  const plan = loadPlan(dir);
  const state = readState(dir);
  const { name, home } = state.agent;
  const facts = [state.mode === 'nonstop' ? 'без остановок' : 'с остановками', `параллельно ${plan.parallel}`, ceilingNote(plan), `ведёт ${name}${home ? ` (${home})` : ''}`, HOLD[state.hold]];
  console.log(`ЭПИК ${plan.name} · ${facts.filter(Boolean).join(' · ')}`);
  for (const { node, level } of order(plan)) {
    const entry = entryOf(state, node.id);
    const extras = [node.title];
    if (entry.lines) extras.push(`код ${entry.lines.code}, тесты ${entry.lines.tests}`);
    if ((node.parents || []).length > 1) extras.push(`от ${node.parents.join(', ')}`);
    if (entry.status === 'running' && entry.agent && entry.agent !== name) extras.push(`ведёт ${entry.agent}`);
    if (entry.refreshing) extras.push('обновляется от родителя');
    else if (isStale(plan, state, node)) extras.push('устарел: обновит run');
    extras.push(HOLD[entry.hold], entry.mr, entry.note);
    console.log(`${`${'  '.repeat(level)}${node.id}`.padEnd(20)} ${STATUS[entry.status].padEnd(12)} ${extras.filter(Boolean).join(' · ')}`.trimEnd());
  }
  const acceptable = plan.nodes.filter(
    (node) => entryOf(state, node.id).status === 'ready' && !entryOf(state, node.id).refreshing && (node.parents || []).every((parent) => ACCEPTED.includes(entryOf(state, parent).status)),
  );
  const total = (field) => Object.values(state.nodes).reduce((sum, entry) => sum + (entry[field] || 0), 0);
  const tokens = total('tokens') ? ` · ${total('tokens')} токенов Codex` : '';
  console.log(`Можно принимать: ${acceptable.map((node) => node.id).join(', ') || 'нет'}`);
  console.log(`Расход узлов: ≈ $${total('cost').toFixed(2)}${tokens} · скрипт ${runnerAlive(dir) ? 'идёт' : 'не идёт'}`);
  if (pending(plan, state)) hintRun(dir);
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

// --- holding the work ------------------------------------------------------------------------

function hold(state, edit, id, value) {
  if (id) edit(id).hold = value;
  else state.hold = value;
}

function pause(dir, [id]) {
  if (id) findNode(loadPlan(dir), id);
  withState(dir, (state, edit) => hold(state, edit, id, 'pause'));
  console.log(`epic: ${id ? `узел ${id}` : 'эпик'} на паузе: начатое доделается, новое не запустится. Продолжить — resume${id ? ` ${id}` : ''}`);
}

// Holds, and ends the sessions: hung, wrong-headed, or just in the way. Nothing is lost: the work
// stays in the worktree, and resume goes on from there.
function stop(dir, [id]) {
  const plan = loadPlan(dir);
  if (id) findNode(plan, id);
  const { going, runs } = withState(dir, (state, edit) => {
    hold(state, edit, id, 'stop');
    const under = plan.nodes.filter((node) => held(plan, state, node.id) === 'stop');
    const found = under.filter((node) => entryOf(state, node.id).status === 'running');
    for (const node of found) edit(node.id).stopped = edit(node.id).run;
    return { going: found.map((node) => ({ node, entry: { ...edit(node.id) } })), runs: under.map((node) => entryOf(state, node.id).run) };
  });
  const table = processes();
  const live = going.map(({ entry }) => entry).filter((entry) => sessionAlive(entry, table));
  const survived = endSessions(live);
  // A live runner waits for its own checks and installs; what a dead one left nobody waits for.
  if (!runnerAlive(dir)) endHelpers(runs);
  if (!id) console.log('epic: эпик остановлен и удержан. Продолжить — resume');
  else if (!going.some(({ node }) => node.id === id)) console.log(`epic: узел ${id} удержан. Продолжить — resume ${id}`);
  for (const { node, entry } of going) {
    const say = (text) => console.log(`epic: узел ${node.id} ${text}`);
    if (survived.includes(entry)) say('остаётся в работе: сессия не умерла, проверь её процессы сам');
    // Reserved, not started: the runner sees the hold before it starts anything.
    else if (!live.includes(entry)) say(entry.pid ? 'удержан: сессия уже закончилась, результат соберёт run' : 'удержан');
    else if (answered(dir, node.id, entry)) say('удержан: сессия уже закончилась, результат соберёт run');
    else {
      collect(dir, plan, node, processes());
      say('остановлен: сессия остановлена');
    }
  }
  // A session that ended by itself is taken in by a runner only.
  const state = readState(dir);
  if (plan.nodes.some((node) => entryOf(state, node.id).status === 'running')) hintRun(dir);
}

function resume(dir, [id]) {
  const plan = loadPlan(dir);
  if (id) findNode(plan, id);
  const above = withState(dir, (state, edit) => {
    if (id && state.hold) refuse(`эпик ${HOLD[state.hold]}: сначала resume эпика`);
    if (!id) state.hold = null;
    for (const key of id ? [id] : Object.keys(state.nodes)) {
      const entry = edit(key);
      entry.hold = null;
      const stuck = id && entry.status === 'stuck';
      if (!stuck && entry.status !== 'interrupted') continue;
      Object.assign(entry, { status: stuck && !entry.run ? 'waiting' : 'queued', note: '' });
    }
    return id && held(plan, state, id);
  });
  console.log(`epic: ${id ? `узел ${id}` : 'эпик'} продолжается${above ? ', но удержан узел выше по дереву' : ''}`);
  hintRun(dir);
}

function setAgent(dir, [name, ...rest]) {
  if (!['claude', 'codex'].includes(name)) refuse('агент — claude или codex');
  const given = rest.includes('--home') ? rest[rest.indexOf('--home') + 1] : null;
  if (rest.includes('--home') && !given) refuse('нужна папка: --home <папка>');
  if (given && name === 'claude') refuse('--home — папка профиля Codex, у claude её нет');
  const home = given ? path.resolve(given) : null;
  const others = withState(dir, (state) => {
    state.agent = { name, home };
    return Object.entries(state.nodes).filter(([, entry]) => entry.status === 'running' && !sameAgent(state, entry));
  });
  console.log(`epic: следующие запуски ведёт ${name}${home ? ` (${home})` : ''}`);
  for (const [id, entry] of others) console.log(`epic: узел ${id} дорабатывает на ${entry.agent}${entry.home ? ` (${entry.home})` : ''}. Сменить сразу — stop, потом resume`);
  if (pending(loadPlan(dir), readState(dir))) hintRun(dir);
}

// --- acceptance and questions ----------------------------------------------------------------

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

const REJECTABLE = ['ready', 'accepted', 'stuck', 'interrupted', 'queued'];

function reject(dir, [id, ...words]) {
  const plan = loadPlan(dir);
  findNode(plan, id);
  const text = words.join(' ').trim() || refuse('нужны замечания: что не так и что сделать');
  const waits = withState(dir, (state, edit) => {
    const entry = notRefreshing(dir, edit(id), id);
    if (!REJECTABLE.includes(entry.status)) refuse(`узел ${id} ${STATUS[entry.status]}: отклонить можно узел к приёмке, принятый, застрявший, прерванный или в очереди`);
    giveWork(dir, id, entry, { text, author: 'владелец', note: 'замечания владельца' });
    return held(plan, state, id);
  });
  console.log(`epic: замечания отданы узлу ${id}${waits ? ', работа ждёт resume' : ''}`);
  hintRun(dir);
}

// The node session remembers its code, so a copy of it answers best. Without one of the current
// agent a new session answers from the files.
function ask(dir, [id, ...words]) {
  findNode(loadPlan(dir), id);
  const state = readState(dir);
  const entry = entryOf(state, id);
  const wt = worktreeOf(dir, id);
  if (!entry.run) refuse(`узел ${id} ещё не начинал`);
  if (entry.status === 'running') refuse(`узел ${id} в работе: спроси, когда закончит`);
  const { name, home } = state.agent;
  const put = (session) => {
    const files = ['card.md', 'report.md', 'progress.md'].map((file) => path.join(dir, 'nodes', id, file));
    const intro = session
      ? 'Вопрос владельца эпика по твоему узлу. Только ответь, ничего не меняй.'
      : `Вопрос владельца эпика по узлу ${id}. Только ответь, ничего не меняй. Код узла — в рабочей папке; задача, отчёт и ход работы — в файлах:\n${files.join('\n')}`;
    const { file, args, env } = askCommand(name, { question: `${intro}\n\n${words.join(' ')}`, session, dir, wt, home });
    const res = spawnSync(file, args, { cwd: wt, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env } });
    return outcome(name, res.stdout || '', res.stderr || String(res.error?.message || ''), { resumed: Boolean(session) });
  };
  let said = put(sameSession(state, entry) ? entry.session.id : null);
  if (said.kind === 'gone') said = put(null);
  console.log(said.text.trim() || 'сессия не ответила');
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
  const lines = sizeOf(dir, plan, node, entryOf(readState(dir), id).installed);
  console.log(`код ${lines.code} (потолок ${ceilingOf(plan, node)}, оценка ${node.estimate}) · тесты ${lines.tests} · прочее ${lines.other}`);
  if (lines.code > ceilingOf(plan, node)) console.log('Выше потолка: сначала убери чужое и попутное, осталось больше — объясни в отчёте.');
}

// A node too big to review becomes several. The new nodes, their cards and nodes/<id>/split.json
// come first, by the planner's section «Разбиение узла»; this only puts them into the plan in the
// node's place. The node's branch and worktree stay: the new nodes take what fits them from there.
function split(dir, [id]) {
  const plan = loadPlan(dir);
  const node = findNode(plan, id);
  const file = path.join(dir, 'nodes', id, 'split.json');
  if (!fs.existsSync(file)) refuse(`нет nodes/${id}/split.json: сначала новые узлы по разделу «Разбиение узла» в planner.md`);
  let parts;
  try {
    parts = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    refuse(`nodes/${id}/split.json: ${error.message}`);
  }
  if (!Array.isArray(parts) || parts.length < 2 || !parts.every((part) => part && typeof part.id === 'string')) refuse(`nodes/${id}/split.json: нужен список хотя бы из двух узлов с id`);
  const taken = parts.filter((part) => plan.nodes.some((one) => one.id === part.id)).map((part) => part.id);
  if (taken.length) refuse(`такие узлы в плане уже есть: ${taken.join(', ')}`);
  const into = parts.map((part) => part.id);
  // The children hang on what nothing new depends on; a new node with no parents takes the old ones.
  const leaves = into.filter((one) => !parts.some((part) => (part.parents || []).includes(one)));
  const planFile = path.join(dir, 'plan.json');
  const original = fs.readFileSync(planFile, 'utf8');
  const put = (text) => {
    fs.writeFileSync(`${planFile}.tmp`, text);
    fs.renameSync(`${planFile}.tmp`, planFile);
  };
  withState(dir, (state) => {
    const entry = entryOf(state, id);
    if (['running', ...ACCEPTED].includes(entry.status)) refuse(`узел ${id} ${STATUS[entry.status]}: разбить можно узел не в работе и не принятый${entry.status === 'running' ? `. Сначала stop ${id}` : ''}`);
    if (entry.refreshing) refuse(`узел ${id} обновляется от родителя: подожди, пока run его проверит`);
    const started = plan.nodes.filter((one) => (one.parents || []).includes(id) && entryOf(state, one.id).run).map((one) => one.id);
    if (started.length) refuse(`потомки узла уже начали работу на его коде: ${started.join(', ')}. Их тоже придётся переделать — реши с владельцем`);
    const raw = JSON.parse(original);
    raw.nodes = raw.nodes.flatMap((one) => {
      if (one.id === id) return parts.map((part) => ({ ...part, parents: (part.parents || []).length ? part.parents : [...(node.parents || [])] }));
      if (!(one.parents || []).includes(id)) return [one];
      return [{ ...one, parents: [...new Set(one.parents.flatMap((parent) => (parent === id ? leaves : [parent])))] }];
    });
    raw.split = [...(raw.split || []), { id, into, branch: branchOf(plan, id) }];
    put(`${JSON.stringify(raw, null, 2)}\n`);
    const problems = checkPlan(dir);
    if (problems.length) {
      put(original);
      refuse(`план после разбиения не годится, ничего не поменял:\n${problems.map((line) => `- ${line}`).join('\n')}`);
    }
    delete state.nodes[id];
  });
  console.log(`epic: узел ${id} разбит на ${into.join(', ')}. Черновик — ветка ${branchOf(plan, id)} в ${path.relative(dir, worktreeOf(dir, id))}: новые узлы берут оттуда то, что относится к ним`);
  hintRun(dir);
}

// The cards for people: the owner copies them into a task manager.
function tasks(dir, [id]) {
  const plan = loadPlan(dir);
  const files = id ? [taskFile(dir, findNode(plan, id).id)] : [taskFile(dir), ...order(plan).map(({ node }) => taskFile(dir, node.id))];
  const missing = files.filter((file) => !fs.existsSync(file));
  for (const file of missing) console.error(`epic: ${path.relative(dir, file)}: файла нет`);
  const found = files.filter((file) => !missing.includes(file));
  if (found.length) console.log(found.map(taskText).join('\n\n---\n\n'));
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
  pause,
  stop,
  resume,
  agent: setAgent,
  mr: moveOn('accepted', 'mr'),
  merged: moveOn('mr', 'merged'),
  size,
  split,
  tasks,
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
