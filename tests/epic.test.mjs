// The epic draft (experimental/epic): plan checks, the tree runner with fake node sessions,
// acceptance, rework with refreshed children, and the commands the manager session calls.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { baseEnv, cleanup, commitOk, git, newDir, newRepo, write } from './helpers.mjs';
import { countLines, links, sections } from '../experimental/epic/epic.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'experimental', 'epic', 'epic.mjs');
const bin = newDir('bin');
fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec node "${path.join(ROOT, 'tests', 'fake-epic-agent.mjs')}" "$@"\n`, { mode: 0o755 });

after(cleanup);

const envWith = (extra) => ({ ...baseEnv, PATH: `${bin}${path.delimiter}${baseEnv.PATH}`, HARNESS_EPIC_TICK_MS: '20', ...extra });

function epic(args, extra = {}) {
  const res = spawnSync(process.execPath, [SCRIPT, ...args], { env: envWith(extra), encoding: 'utf8', timeout: 120000 });
  return { status: res.status, out: `${res.stdout}${res.stderr}` };
}

// A runner in the background, to be killed or raced with.
const startRun = (dir, extra = {}) => spawn(process.execPath, [SCRIPT, 'run', dir, '--permission-mode', 'auto'], { env: envWith(extra), stdio: 'ignore' });
const exited = (child) => (child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise((resolve) => child.once('exit', resolve)));

async function until(check, ms = 30000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 25))) {
    const value = check();
    if (value) return value;
  }
  throw new Error(`не дождался: ${check}`);
}

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const card = (id) =>
  `# ${id}\n\n## Срез\n\nСрез ${id}.\n\n## Сценарии\n\n1. Пользователь видит ${id}.\n\n## Готово, когда\n\n- есть тест\n\n## Не трогать\n\n- чужие срезы\n\n## ТЗ\n\n- [Участники](../../spec/source/participants.md#список)\n`;

// An epic folder over a fresh repository: spec, epic.md, a card per node and plan.json.
function newEpic(nodes, plan = {}) {
  const repo = newRepo({ hooks: false });
  write(repo, 'package.json', `${JSON.stringify({ name: 'app', private: true, scripts: { test: 'node check.js' } })}\n`);
  // The project's checks: fail when FAIL is committed, take SLOW_VERIFY ms when asked to.
  write(
    repo,
    'check.js',
    "const wait = Number(process.env.SLOW_VERIFY || 0);\nif (wait) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);\nprocess.exit(require('fs').existsSync('FAIL') ? 1 : 0);\n",
  );
  commitOk(repo, 'chore: app');
  const dir = newDir('epic');
  write(dir, 'spec/index.md', '# ТЗ\n\n- [Участники](source/participants.md) — список и добавление\n- [Участники: наше](added/participants.md) — что додумали\n');
  write(dir, 'spec/source/participants.md', '# Участники\n');
  write(dir, 'spec/added/participants.md', '# Участники: дополнения\n');
  write(dir, 'epic.md', '# Эпик\n\n## Цель\n\nУчастники конференции.\n\n## Флаг\n\nИмя: `participants`.\n');
  for (const node of nodes) write(dir, `nodes/${node.id}/card.md`, card(node.id));
  const list = nodes.map((node) => ({ title: `срез ${node.id}`, parents: [], estimate: 100, ...node }));
  write(dir, 'plan.json', JSON.stringify({ name: 'participants', repo, base: 'main', branch_prefix: 'epic/p', nodes: list, ...plan }));
  return { dir, repo, log: path.join(dir, 'fake.log') };
}

const state = (dir) => (fs.existsSync(path.join(dir, 'state.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).nodes : {});
const statuses = (dir) => Object.fromEntries(Object.entries(state(dir)).map(([id, entry]) => [id, entry.status]));
const runs = (log) => fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
const inBranch = (repo, branch, file) => git(repo, ['cat-file', '-e', `${branch}:${file}`]).status === 0;

function run(epicDir, env = {}) {
  const res = epic(['run', epicDir, '--permission-mode', 'auto'], env);
  assert.equal(res.status, 0, res.out);
  return res;
}

test('check passes a complete plan and names every gap of a broken one', () => {
  const good = newEpic([{ id: 'list' }, { id: 'add', parents: ['list'] }]);
  const ok = epic(['check', good.dir]);
  assert.equal(ok.status, 0, ok.out);
  assert.match(ok.out, /план в порядке — узлов 2, уровней 2/);

  const bad = newEpic([{ id: 'a', parents: ['b'] }, { id: 'b', parents: ['a'] }, { id: 'c', parents: ['ghost'], estimate: 9000 }, { id: 'Bad id' }, { id: 'd', estimate: 0 }], {
    base: 'nope',
    parallel: 0,
  });
  write(bad.dir, 'nodes/a/card.md', '# a\n\n## Срез\n\nтекст\n\n## ТЗ\n\n- [нет](../../spec/source/missing.md)\n');
  write(bad.dir, 'nodes/b/card.md', card('b').replace(/\[Участники\]\([^)]+\)/, 'без ссылки'));
  write(bad.dir, 'spec/added/orphan.md', '# сирота\n');
  write(bad.dir, 'spec/index.md', '- [битая](source/none.md)\n- [Участники](source/participants.md)\n- [наше](added/participants.md)\n');
  write(bad.dir, 'epic.md', '# Эпик\n\n## Цель\n\nЦель.\n');
  const res = epic(['check', bad.dir]);
  assert.equal(res.status, 1);
  for (const gap of [
    'нет nope',
    'parallel — целое больше нуля',
    'цикл в зависимостях',
    'узел c: нет родителя ghost',
    'оценка 9000 выше потолка 4000',
    'узел «Bad id»: id',
    'узел d: нет оценки',
    'корней у дерева 2 (Bad id, d)',
    'nodes/a/card.md: нет раздела «Сценарии»',
    'nodes/a/card.md: битая ссылка ../../spec/source/missing.md',
    'nodes/b/card.md: в разделе «ТЗ» нет ссылок',
    'epic.md: нет раздела «Флаг»',
    'spec/index.md: битая ссылка source/none.md',
    'spec/added/orphan.md: нет в оглавлении',
  ]) {
    assert.ok(res.out.includes(gap), `нет «${gap}» в:\n${res.out}`);
  }

  const split = newEpic([{ id: 'big', estimate: 9000, indivisible: 'атомарная миграция' }, { id: 'twice' }, { id: 'twice' }]);
  assert.match(epic(['check', split.dir]).out, /узел twice: id повторяется/);
  assert.doesNotMatch(epic(['check', split.dir]).out, /big: оценка/);

  const empty = newEpic([], { name: '' });
  assert.match(epic(['check', empty.dir]).out, /нет поля name[\s\S]*нет узлов/);
  write(empty.dir, 'plan.json', '{ broken');
  assert.match(epic(['check', empty.dir]).out, /plan\.json: /);
  fs.rmSync(path.join(empty.dir, 'spec', 'index.md'));
  write(empty.dir, 'plan.json', JSON.stringify({ name: 'x', repo: empty.repo, base: 'main', branch_prefix: 'e', nodes: [{ id: 'one', estimate: 1 }] }));
  assert.match(epic(['check', empty.dir]).out, /spec\/index\.md: файла нет/);
});

test('nonstop runs the whole tree two at a time, a child on its parents\' code', () => {
  const tree = [{ id: 'base' }, { id: 'list', parents: ['base'] }, { id: 'add', parents: ['base'] }, { id: 'invite', parents: ['base'] }, { id: 'launch', parents: ['list', 'add'] }];
  const { dir, repo, log } = newEpic(
    tree.map((node) => ({ ...node, estimate: 5 })),
    { max_lines: 8 },
  );
  assert.match(epic(['mode', dir, 'nonstop']).out, /без остановок[\s\S]*скрипт сейчас не идёт/);
  const res = run(dir, { FAKE_EPIC_LOG: log, FAKE_EPIC_SLEEP: '300' });

  assert.deepEqual(statuses(dir), { base: 'ready', list: 'ready', add: 'ready', invite: 'ready', launch: 'ready' });
  for (const file of ['src/base.js', 'src/list.js', 'src/add.js']) assert.ok(inBranch(repo, 'epic/p/launch', file), file);
  assert.ok(!inBranch(repo, 'epic/p/launch', 'src/invite.js'));
  assert.ok(!inBranch(repo, 'epic/p/list', 'src/add.js'), 'siblings do not see each other');

  let busy = 0;
  let most = 0;
  for (const event of runs(log).sort((a, b) => a.at - b.at)) {
    busy += event.event === 'start' ? 1 : -1;
    most = Math.max(most, busy);
  }
  assert.equal(most, 2);
  const first = runs(log).find((event) => event.id === 'base').args;
  for (const part of ['--agent', 'harness:orchestrator', '--permission-mode', 'auto', '--session-id', '--add-dir', dir]) assert.ok(first.includes(part), part);
  assert.match(first[first.indexOf('-p') + 1], /node\.md[\s\S]*Карточка: .*nodes\/base\/card\.md/);

  assert.deepEqual(state(dir).launch.lines, { code: 10, tests: 0, other: 0 });
  assert.match(res.out, /launch\s+к приёмке\s+срез launch · код 10, тесты 0 · от list, add · выше потолка: 10 строк кода при оценке 5/);
  assert.match(res.out, /Можно принимать: base\n/);
  assert.match(res.out, /Расход узлов: ≈ \$1\.25 · скрипт не идёт/);
});

test('stop mode waits for acceptance and accepts top-down, then MR and merge', () => {
  const { dir } = newEpic([{ id: 'list' }, { id: 'add', parents: ['list'] }]);
  run(dir);
  assert.deepEqual(statuses(dir), { list: 'ready' });

  assert.match(epic(['accept', dir, 'add']).out, /узел add ждёт: принять можно только узел «к приёмке»/);
  const accepted = epic(['accept', dir, 'list']);
  assert.equal(accepted.status, 0, accepted.out);
  assert.match(accepted.out, /узел list принят[\s\S]*run ".*" --permission-mode <как у тебя> --detach/);
  assert.match(epic(['status', dir]).out, /скрипт не идёт\nepic: скрипт сейчас не идёт/);
  run(dir);
  assert.doesNotMatch(epic(['status', dir]).out, /скрипт сейчас не идёт/, 'nothing left to run');
  assert.equal(statuses(dir).add, 'ready');

  assert.match(epic(['mr', dir, 'add']).out, /нужна ссылка на MR/);
  assert.match(epic(['mr', dir, 'add', 'https://git.example/mr/2']).out, /узел add к приёмке, а нужен «принят»/);
  assert.match(epic(['merged', dir, 'list']).out, /нужен «в MR»/);
  assert.equal(epic(['accept', dir, 'add']).status, 0);
  assert.match(epic(['mr', dir, 'list', 'https://git.example/mr/1']).out, /узел list в MR/);
  assert.match(epic(['merged', dir, 'list']).out, /узел list влит/);
  assert.equal(state(dir).list.mr, 'https://git.example/mr/1');
  assert.match(epic(['status', dir]).out, /list\s+влит\s+срез list · код 10, тесты 0 · https:\/\/git\.example\/mr\/1/);
  assert.match(epic(['accept', dir, 'ghost']).out, /в плане нет узла ghost/);
});

test('a rejected node reworks in its own session and its child takes the fix', () => {
  const { dir, repo, log } = newEpic([{ id: 'list' }, { id: 'add', parents: ['list'] }]);
  epic(['mode', dir, 'nonstop']);
  run(dir, { FAKE_EPIC_LOG: log });
  const session = state(dir).list.session;

  assert.match(epic(['reject', dir, 'list']).out, /нужны замечания/);
  assert.match(epic(['reject', dir, 'list', 'добавь', 'сортировку']).out, /замечания отданы узлу list/);
  assert.match(fs.readFileSync(path.join(dir, 'nodes/list/remarks.md'), 'utf8'), /· владелец\n\nдобавь сортировку/);
  assert.equal(statuses(dir).list, 'rework');
  assert.match(epic(['reject', dir, 'list', 'ещё']).out, /отклонить можно узел к приёмке/);

  run(dir, { FAKE_EPIC_LOG: log });
  const rework = runs(log).filter((event) => event.id === 'list' && event.event === 'start')[1].args;
  assert.equal(rework[rework.indexOf('--resume') + 1], session);
  assert.match(rework[rework.indexOf('-p') + 1], /Доработка узла по замечаниям[\s\S]*Замечания: .*remarks\.md/);
  assert.deepEqual(statuses(dir), { list: 'ready', add: 'ready' });
  assert.equal(git(repo, ['merge-base', '--is-ancestor', 'epic/p/list', 'epic/p/add']).status, 0, 'the child has the fix');
  assert.match(state(dir).add.note, /обновлён от родителя/);
  assert.equal(runs(log).filter((event) => event.id === 'add' && event.event === 'start').length, 1, 'a clean refresh needs no session');
});

test('a conflict with a reworked parent goes back to the child, and a second one stops it', () => {
  const { dir, repo, log } = newEpic([{ id: 'list' }, { id: 'add', parents: ['list'] }, { id: 'edit', parents: ['list'] }]);
  epic(['mode', dir, 'nonstop']);
  const plan = JSON.stringify({ list: ['ok', 'shared', 'shared'], add: ['shared', 'merge'], edit: ['shared', 'ok'] });
  run(dir, { FAKE_EPIC: plan, FAKE_EPIC_LOG: log });
  epic(['reject', dir, 'list', 'общий файл']);
  run(dir, { FAKE_EPIC: plan, FAKE_EPIC_LOG: log });

  const remarks = fs.readFileSync(path.join(dir, 'nodes/add/remarks.md'), 'utf8');
  assert.match(remarks, /· скрипт\n\nРодитель изменился[\s\S]*Влей epic\/p\/list в свою ветку/);
  assert.equal(statuses(dir).add, 'ready', JSON.stringify(state(dir).add));
  assert.equal(git(repo, ['merge-base', '--is-ancestor', 'epic/p/list', 'epic/p/add']).status, 0);
  assert.equal(statuses(dir).edit, 'stuck', 'edit did not take the parent');
  assert.match(state(dir).edit.note, /так и не влил обновлённого родителя/);
});

test('a stuck node holds its subtree while the rest goes on', () => {
  const nodes = [{ id: 'base' }, { id: 'list', parents: ['base'] }, { id: 'more', parents: ['list'] }, { id: 'add', parents: ['base'] }];
  const { dir } = newEpic(nodes);
  epic(['mode', dir, 'nonstop']);
  const plan = JSON.stringify({ list: ['stuck', 'ok'] });
  run(dir, { FAKE_EPIC: plan });
  assert.deepEqual(statuses(dir), { base: 'ready', list: 'stuck', add: 'ready' });
  assert.equal(state(dir).list.note, 'застрял — нет доступа к стенду');

  epic(['reject', dir, 'list', 'доступ', 'выдан']);
  run(dir, { FAKE_EPIC: plan });
  assert.deepEqual(statuses(dir), { base: 'ready', list: 'ready', add: 'ready', more: 'ready' });
});

test('a limit waits and resumes; a crash, no report, uncommitted work and failed checks stop the node', () => {
  const nodes = ['lim', 'late', 'crash', 'norep', 'noverdict', 'dirty', 'fail'].map((id) => ({ id, parents: ['root'] }));
  const { dir, log } = newEpic([{ id: 'root' }, ...nodes], { parallel: 7 });
  epic(['mode', dir, 'nonstop']);
  const plan = { lim: ['limit', 'ok'], late: ['late', 'noreport'], crash: ['crash'], norep: ['noreport'], noverdict: ['noverdict'], dirty: ['dirty'], fail: ['fail'] };
  run(dir, { FAKE_EPIC: JSON.stringify(plan), FAKE_EPIC_LOG: log });

  const notes = Object.fromEntries(Object.entries(state(dir)).map(([id, entry]) => [id, `${entry.status}: ${entry.note}`]));
  assert.equal(notes.lim, 'ready: ');
  assert.equal(notes.late, 'ready: ', 'the report written before the limit counts');
  assert.match(notes.crash, /^stuck: сессия упала: Error: something broke/);
  assert.equal(notes.norep, 'stuck: нет отчёта report.md');
  assert.equal(notes.dirty, 'stuck: в worktree незакоммиченные правки');
  assert.match(notes.fail, /^stuck: verify не прошёл: verify: НЕ ПРОЙДЕН/);
  assert.equal(notes.noverdict, 'stuck: в отчёте нет строки «ИТОГ:»');
  const lim = runs(log).filter((event) => event.id === 'lim' && event.event === 'start').map((event) => event.args);
  assert.ok(lim.at(-1).includes('--resume'));
  assert.match(lim.at(-1)[lim.at(-1).indexOf('-p') + 1], /прервалась на лимите/);
});

test('the script trusts facts, not the session: an old report, a blocker verdict, a node off its branch', () => {
  const { dir } = newEpic([{ id: 'list' }, { id: 'blocked', parents: ['list'] }, { id: 'away', parents: ['list'] }]);
  epic(['mode', dir, 'nonstop']);
  const plan = JSON.stringify({ list: ['ok', 'noreport'], blocked: ['blocker'], away: ['away'] });
  run(dir, { FAKE_EPIC: plan });
  epic(['reject', dir, 'list', 'ещё', 'раз']);
  run(dir, { FAKE_EPIC: plan });
  const notes = Object.fromEntries(Object.entries(state(dir)).map(([id, entry]) => [id, `${entry.status}: ${entry.note}`]));
  assert.deepEqual(notes, {
    list: 'stuck: отчёт не обновлён в этом запуске',
    blocked: 'stuck: блокер: нет доступа',
    away: 'stuck: worktree ушёл с ветки узла epic/p/away',
  });
});

test('a runner killed mid-session leaves the node to the next runner', async () => {
  const { dir, log } = newEpic([{ id: 'list' }]);
  const runner = startRun(dir, { FAKE_EPIC_LOG: log, FAKE_EPIC_SLEEP: '1500' });
  const done = exited(runner);
  await until(() => state(dir).list?.status === 'running');
  runner.kill('SIGKILL');
  await done;
  await until(() => fs.existsSync(log) && runs(log).some((event) => event.id === 'list' && event.event === 'end'));
  run(dir, { FAKE_EPIC_LOG: log });
  assert.equal(statuses(dir).list, 'ready');
  assert.equal(runs(log).filter((event) => event.event === 'start').length, 1, 'no second session');
});

test('a node being refreshed refuses commands, and a runner killed meanwhile has it checked again', async () => {
  const { dir, repo } = newEpic([{ id: 'list' }, { id: 'add', parents: ['list'] }]);
  epic(['mode', dir, 'nonstop']);
  run(dir);
  epic(['reject', dir, 'list', 'поправь']);
  const runner = startRun(dir, { SLOW_VERIFY: '2500' });
  const done = exited(runner);
  await until(() => state(dir).add?.refreshing);
  assert.match(epic(['reject', dir, 'add', 'не', 'то']).out, /узел add обновляется от родителя: подожди, пока run его проверит$/m);
  assert.match(epic(['status', dir]).out, /add\s+к приёмке\s+срез add · код 10, тесты 0 · обновляется от родителя/);
  runner.kill('SIGKILL');
  await done;
  assert.match(epic(['accept', dir, 'add']).out, /обновляется от родителя: подожди, пока run его проверит\nepic: скрипт сейчас не идёт/);

  run(dir);
  assert.equal(statuses(dir).add, 'ready');
  assert.equal(state(dir).add.refreshing, false);
  assert.match(state(dir).add.note, /обновлён от родителя/);
  assert.equal(git(repo, ['merge-base', '--is-ancestor', 'epic/p/list', 'epic/p/add']).status, 0);
});

test('stop ends a running session and leaves the node stuck', async () => {
  const { dir } = newEpic([{ id: 'list' }]);
  const runner = startRun(dir, { FAKE_EPIC_SLEEP: '20000' });
  const done = exited(runner);
  const pid = await until(() => state(dir).list?.pid);
  assert.match(epic(['stop', dir, 'list']).out, /узел list остановлен: сессия остановлена/);
  await until(() => !isAlive(pid), 3000);
  await done;
  assert.equal(`${statuses(dir).list}: ${state(dir).list.note}`, 'stuck: остановлен владельцем');
  assert.match(epic(['stop', dir, 'list']).out, /остановить можно узел в работе или ждущий лимита/);
});

test('stop wins over a session whose checks are still running', async () => {
  const { dir, log } = newEpic([{ id: 'list' }, { id: 'add', parents: ['list'] }]);
  epic(['mode', dir, 'nonstop']);
  const runner = startRun(dir, { FAKE_EPIC_LOG: log, SLOW_VERIFY: '3000' });
  const done = exited(runner);
  await until(() => fs.existsSync(log) && runs(log).some((event) => event.id === 'list' && event.event === 'end'));
  assert.equal(statuses(dir).list, 'running', 'the runner is checking it');
  assert.match(epic(['stop', dir, 'list']).out, /узел list остановлен: сессия уже закончилась, её результат не засчитан/);
  await done;
  assert.deepEqual(statuses(dir), { list: 'stuck' }, 'the child never started');
  assert.equal(state(dir).list.note, 'остановлен владельцем');
});

test('a pid someone else took is neither a runner nor a session to stop', () => {
  const { dir } = newEpic([{ id: 'list' }]);
  fs.writeFileSync(path.join(dir, 'run.pid'), String(process.pid));
  assert.match(epic(['status', dir]).out, /скрипт не идёт/);
  const left = (status) => write(dir, 'state.json', JSON.stringify({ mode: 'stop', nodes: { list: { status, pid: process.pid, session: 'before-reboot', started_at: new Date().toISOString() } } }));
  left('running');
  assert.match(epic(['stop', dir, 'list']).out, /сессия уже закончилась/);
  left('running');
  run(dir);
  assert.equal(`${statuses(dir).list}: ${state(dir).list.note}`, 'stuck: сессия упала: нет ответа');
  left('queued');
  assert.match(epic(['stop', dir, 'list']).out, /узел list остановлен: больше не ждёт лимита/);
  assert.equal(statuses(dir).list, 'stuck');
});

test('run --detach goes on without the session that started it', async () => {
  const { dir } = newEpic([{ id: 'list' }]);
  assert.match(epic(['run', dir, '--permission-mode', 'auto', '--detach'], { FAKE_EPIC_SLEEP: '1000' }).out, /скрипт запущен в фоне \(pid \d+\), журнал: .*run\.log/);
  assert.match(epic(['status', dir]).out, /скрипт идёт/);
  await until(() => /Можно принимать: list/.test(fs.existsSync(path.join(dir, 'run.log')) && fs.readFileSync(path.join(dir, 'run.log'), 'utf8')));
  assert.equal(statuses(dir).list, 'ready');
});

test('parents that edit the same place stop their common child', () => {
  const { dir } = newEpic([{ id: 'r' }, { id: 'x', parents: ['r'] }, { id: 'y', parents: ['r'] }, { id: 'z', parents: ['x', 'y'] }]);
  epic(['mode', dir, 'nonstop']);
  run(dir, { FAKE_EPIC: JSON.stringify({ x: ['shared'], y: ['shared'] }) });
  assert.equal(statuses(dir).z, 'stuck');
  assert.match(state(dir).z.note, /родители x, y правят одно и то же место/);
});

test('ask, decisions, affected and size serve the manager', () => {
  const { dir, log } = newEpic([{ id: 'list' }, { id: 'add', parents: ['list'] }]);
  assert.match(epic(['ask', dir, 'list', 'почему']).out, /у узла list ещё нет сессии/);
  assert.match(epic(['size', dir, 'list']).out, /у узла list ещё нет worktree/);
  assert.match(epic(['decisions', dir]).out, /узлы ничего не решали сами/);
  run(dir, { FAKE_EPIC_LOG: log });

  const answer = epic(['ask', dir, 'list', 'почему', '50?'], { FAKE_EPIC_LOG: log });
  assert.match(answer.out, /ответ узла: почему 50\?/);
  const asked = runs(log).find((event) => event.event === 'ask').args;
  assert.equal(asked[asked.indexOf('--resume') + 1], state(dir).list.session);
  for (const part of ['--fork-session', 'plan', '--add-dir', dir]) assert.ok(asked.includes(part), part);

  const decided = epic(['decisions', dir]).out;
  assert.match(decided, /## list · Решил сам\n\n- list: страница по 50 строк/);
  assert.doesNotMatch(decided, /Отступления от ТЗ/);

  assert.match(epic(['affected', dir, 'source/participants.md']).out, /^list · к приёмке · срез list\nadd · ждёт · срез add/);
  assert.match(epic(['affected', dir, 'spec/added/participants.md']).out, /не ссылается ни одна карточка/);
  assert.match(epic(['affected', dir, 'nope.md']).out, /нет такого файла ТЗ/);
  assert.match(epic(['affected', dir]).out, /нужен файл ТЗ/);

  const wt = path.join(dir, 'worktrees', 'list');
  write(wt, 'src/extra.js', 'a\nb\nc\n');
  write(wt, 'tests/extra.test.js', 'x\n');
  write(wt, 'empty.js', '');
  assert.match(epic(['size', dir, 'list']).out, /^код 13 \(потолок 4000, оценка 100\) · тесты 1 · прочее 0\n$/);
  write(wt, 'src/big.js', 'x\n'.repeat(4000));
  assert.match(epic(['size', dir, 'list']).out, /Выше потолка: сначала убери чужое/);
});

test('one runner at a time, a crashed lock is taken over, and the commands check their input', async () => {
  const { dir } = newEpic([{ id: 'list' }]);
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'epic.mjs'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'run.pid'), String(other.pid));
  assert.match(epic(['run', dir, '--permission-mode', 'auto']).out, /скрипт уже идёт \(pid \d+\)/);
  assert.match(epic(['status', dir]).out, /скрипт идёт/);
  other.kill();
  await exited(other);
  fs.rmSync(path.join(dir, 'run.pid'));

  const lock = path.join(dir, '.state-lock');
  fs.mkdirSync(lock);
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lock, old, old);
  assert.equal(epic(['mode', dir, 'stop']).status, 0);
  assert.ok(!fs.existsSync(lock));

  assert.match(epic(['mode', dir, 'fast']).out, /режим — stop или nonstop/);
  assert.match(epic(['run', dir]).out, /нужен --permission-mode/);
  assert.match(epic(['run', dir, '--permission-mode']).out, /нужен --permission-mode/);
  assert.match(epic(['run', dir, '--permission-mode', '--detach']).out, /нужен --permission-mode/);
  write(dir, 'epic.md', '# пусто\n');
  assert.match(epic(['run', dir, '--permission-mode', 'auto']).out, /план не готов, сначала check:\n- epic\.md: нет раздела «Цель»/);
  assert.equal(epic(['nothing', dir]).status, 2);
  assert.match(epic(['status', newDir('empty')]).out, /нет plan\.json/);
});

test('lines count code apart from tests, docs, lock files and binaries; sections and links read markdown', () => {
  const numstat = ['10\t2\tsrc/a.ts', '5\t0\tsrc/a.test.ts', '7\t1\ttests/b.js', '100\t0\tyarn.lock', '3\t3\tdocs/x.md', '-\t-\timg/logo.png', '4\t0\tsrc/__mocks__/api.js', '9\t0\tlocales/en.json'].join('\n');
  assert.deepEqual(countLines(numstat), { code: 12, tests: 17, other: 115 });
  assert.deepEqual([...sections('intro\n## Один\n\nтекст\n## Два\n')], [['Один', 'текст'], ['Два', '']]);
  assert.deepEqual(links('[a](x.md#y) [b](https://e.com) [c](#top) [d](../z.md)'), ['x.md', '../z.md']);
});
