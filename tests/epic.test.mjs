// The epic draft (experimental/epic): plan checks, the tree runner with fake node sessions,
// acceptance, rework with refreshed children, and the commands the manager session calls. What breaks
// and goes on is in the epic-*.test.mjs files next to it.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { newDir, write } from './helpers.mjs';
import { LIMITED, newEpic, pause, until } from './epic-fixture.mjs';
import { countLines, links, sections } from '../experimental/epic/epic.mjs';

describe('epic', { concurrency: 4 }, () => {
  test('check passes a complete plan and names every gap of a broken one', LIMITED, async () => {
    const good = newEpic([{ id: 'list' }, { id: 'add', parents: ['list'] }]);
    assert.match(await good.ok('check'), /план в порядке — узлов 2, уровней 2/);

    const bad = newEpic([{ id: 'a', parents: ['b'] }, { id: 'b', parents: ['a'] }, { id: 'c', parents: ['ghost'], estimate: 9000 }, { id: 'Bad id' }, { id: 'd', estimate: 0 }], {
      base: 'nope',
      parallel: 0,
    });
    write(bad.dir, 'nodes/a/card.md', '# a\n\n## Срез\n\nтекст\n\n## ТЗ\n\n- [нет](../../spec/source/missing.md)\n');
    const whole = fs.readFileSync(path.join(bad.dir, 'nodes/b/card.md'), 'utf8');
    write(bad.dir, 'nodes/b/card.md', whole.replace(/\[Участники\]\([^)]+\)/, 'без ссылки'));
    write(bad.dir, 'spec/added/orphan.md', '# сирота\n');
    write(bad.dir, 'spec/index.md', '- [битая](source/none.md)\n- [Участники](source/participants.md)\n- [наше](added/participants.md)\n');
    write(bad.dir, 'epic.md', '# Эпик\n\n## Цель\n\nЦель.\n');
    const out = await bad.refused('check');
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
      assert.ok(out.includes(gap), `нет «${gap}» в:\n${out}`);
    }

    const split = newEpic([{ id: 'big', estimate: 9000, indivisible: 'атомарная миграция' }, { id: 'twice' }, { id: 'twice' }]);
    const doubled = await split.refused('check');
    assert.match(doubled, /узел twice: id повторяется/);
    assert.doesNotMatch(doubled, /big: оценка/);

    const empty = newEpic([], { name: '' });
    assert.match(await empty.refused('check'), /нет поля name[\s\S]*нет узлов/);
    write(empty.dir, 'plan.json', '{ broken');
    assert.match((await empty.epic(['check', empty.dir])).out, /plan\.json: /);
    fs.rmSync(path.join(empty.dir, 'spec', 'index.md'));
    write(empty.dir, 'plan.json', JSON.stringify({ name: 'x', repo: empty.repo, base: 'main', branch_prefix: 'e', nodes: [{ id: 'one', estimate: 1 }] }));
    assert.match(await empty.refused('check'), /spec\/index\.md: файла нет/);
  });

  test("nonstop runs the whole tree two at a time, a child on its parents' code", LIMITED, async () => {
    const tree = [{ id: 'base' }, { id: 'list', parents: ['base'] }, { id: 'add', parents: ['base'] }, { id: 'invite', parents: ['base'] }, { id: 'launch', parents: ['list', 'add'] }];
    const e = newEpic(
      tree.map((node) => ({ ...node, estimate: 5 })),
      { max_lines: 8 },
    );
    e.play({ list: ['wait:pair ok'], add: ['wait:pair ok'], invite: ['wait:pair ok'] });
    assert.match(await e.ok('mode', 'nonstop'), /без остановок[\s\S]*скрипт сейчас не идёт[\s\S]*--permission-mode <как у тебя> --detach/);
    const runner = e.startRun();
    const waiting = () => e.log().filter(({ event }) => event === 'waits').length;
    await e.until(() => waiting() === 2);
    await pause(500);
    assert.equal(waiting(), 2, 'the third one has no place');
    e.release('pair');
    const res = await runner.done;
    assert.equal(res.status, 0, res.out);

    assert.deepEqual(e.statuses(), { base: 'ready', list: 'ready', add: 'ready', invite: 'ready', launch: 'ready' });
    for (const file of ['src/base.js', 'src/list.js', 'src/add.js']) assert.ok(e.inBranch('launch', file), file);
    assert.ok(!e.inBranch('launch', 'src/invite.js'));
    assert.ok(!e.inBranch('list', 'src/add.js'), 'siblings do not see each other');

    const [{ args, prompt }] = e.sessions('base');
    for (const part of ['-p', '--agent', 'harness:orchestrator', '--output-format', 'json', '--permission-mode', 'auto', '--session-id', '--add-dir', e.dir]) assert.ok(args.includes(part), part);
    assert.match(prompt, /node\.md[\s\S]*^Карточка: .*nodes\/base\/card\.md/m);
    for (const part of ['Папка эпика', 'Узел', 'Папка узла', 'Запуск']) assert.match(prompt, new RegExp(`^${part}: .+`, 'm'));
    assert.doesNotMatch(prompt, /^Замечания:/m);

    assert.deepEqual(e.entry('launch').lines, { code: 10, tests: 0, other: 0 });
    assert.match(res.out, /launch\s+к приёмке\s+срез launch · код 10, тесты 0 · от list, add · выше потолка: 10 строк кода при оценке 5/);
    assert.match(res.out, /Можно принимать: base\n/);
    assert.match(res.out, /≈ \$1\.25/);
    assert.match(res.out, /скрипт не идёт/);
  });

  test('stop mode waits for acceptance and accepts top-down, then MR and merge', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }, { id: 'add', parents: ['list'] }]);
    await e.run();
    assert.equal(e.status('list'), 'ready');
    assert.equal(e.status('add'), 'waiting');

    assert.match(await e.refused('accept', 'add'), /узел add ждёт: принять можно только узел «к приёмке»/);
    assert.match(await e.ok('accept', 'list'), /узел list принят[\s\S]*run ".*" --permission-mode <как у тебя> --detach/);
    assert.match(await e.ok('status'), /скрипт не идёт[\s\S]*epic: скрипт сейчас не идёт/);
    await e.run();
    assert.doesNotMatch(await e.ok('status'), /скрипт сейчас не идёт/, 'nothing left to run');
    assert.equal(e.status('add'), 'ready');

    assert.match(await e.refused('mr', 'add'), /нужна ссылка на MR/);
    assert.match(await e.refused('mr', 'add', 'https://git.example/mr/2'), /узел add к приёмке, а нужен «принят»/);
    assert.match(await e.refused('merged', 'list'), /нужен «в MR»/);
    await e.ok('accept', 'add');
    assert.match(await e.ok('mr', 'list', 'https://git.example/mr/1'), /узел list в MR/);
    assert.match(await e.ok('merged', 'list'), /узел list влит/);
    assert.equal(e.entry('list').mr, 'https://git.example/mr/1');
    assert.match(await e.ok('status'), /list\s+влит\s+срез list · код 10, тесты 0 · https:\/\/git\.example\/mr\/1/);
    assert.match(await e.refused('accept', 'ghost'), /в плане нет узла ghost/);
  });

  test('a rejected node reworks in its own session and its child takes the fix', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }, { id: 'add', parents: ['list'] }]);
    await e.ok('mode', 'nonstop');
    await e.run();

    assert.match(await e.refused('reject', 'list'), /нужны замечания/);
    assert.match(await e.ok('reject', 'list', 'добавь', 'сортировку'), /замечания отданы узлу list/);
    assert.match(e.remarks('list'), /· владелец\n\nдобавь сортировку/);
    assert.equal(e.status('list'), 'rework');
    assert.match(await e.refused('reject', 'list', 'ещё'), /отклонить можно/);

    await e.run();
    const [first, rework] = e.sessions('list');
    assert.equal(rework.args[rework.args.indexOf('--resume') + 1], first.session);
    assert.match(rework.prompt, /^Доработка узла по замечаниям[\s\S]*^Замечания: .*remarks\.md/m);
    assert.equal(e.entry('list').session.id, first.session);
    assert.deepEqual(e.statuses(), { list: 'ready', add: 'ready' });
    assert.ok(e.isAncestor('epic/p/list', 'epic/p/add'), 'the child has the fix');
    assert.match(e.entry('add').note, /обновлён от родителя/);
    assert.equal(e.sessions('add').length, 1, 'a clean refresh needs no session');
  });

  test('a stuck node holds its subtree while the rest goes on', LIMITED, async () => {
    const e = newEpic([{ id: 'base' }, { id: 'list', parents: ['base'] }, { id: 'more', parents: ['list'] }, { id: 'add', parents: ['base'] }]);
    await e.ok('mode', 'nonstop');
    e.play({ list: ['verdict:ИТОГ:_застрял_—_нет_доступа_к_стенду ok', 'ok'] });
    await e.run();
    assert.equal(e.note('list'), 'stuck: застрял — нет доступа к стенду');
    assert.deepEqual([e.status('base'), e.status('add'), e.status('more')], ['ready', 'ready', 'waiting']);

    await e.ok('reject', 'list', 'доступ', 'выдан');
    await e.run();
    assert.deepEqual(e.statuses(), { base: 'ready', list: 'ready', add: 'ready', more: 'ready' });
  });

  test('the script trusts facts, not the session: no report or verdict, uncommitted work, failed checks, a node off its branch', LIMITED, async () => {
    const plan = {
      norep: 'work commit noreport',
      noverdict: 'verdict:Итог_где-то_ниже ok',
      dirty: 'work report',
      fail: 'fail ok',
      blocked: 'verdict:ИТОГ:_блокер:_нет_доступа ok',
      away: 'ok away',
    };
    const e = newEpic([{ id: 'root' }, ...Object.keys(plan).map((id) => ({ id, parents: ['root'] }))], { parallel: 6 });
    await e.ok('mode', 'nonstop');
    e.play(Object.fromEntries(Object.entries(plan).map(([id, action]) => [id, [action]])));
    await e.run();
    assert.equal(e.note('norep'), 'stuck: нет отчёта report.md');
    assert.equal(e.note('noverdict'), 'stuck: в отчёте нет строки «ИТОГ:»');
    assert.equal(e.note('dirty'), 'stuck: в worktree незакоммиченные правки');
    assert.match(e.note('fail'), /^stuck: verify не прошёл: verify: НЕ ПРОЙДЕН/);
    assert.equal(e.note('blocked'), 'stuck: блокер: нет доступа');
    assert.equal(e.note('away'), 'stuck: worktree ушёл с ветки узла epic/p/away');
    for (const id of Object.keys(plan)) assert.equal(e.sessions(id).length, 1, 'an answer is not a broken session');
  });

  test('a node being refreshed refuses commands, and a runner killed meanwhile has it checked again', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }, { id: 'add', parents: ['list'] }]);
    await e.ok('mode', 'nonstop');
    await e.run();
    await e.ok('reject', 'list', 'поправь');
    e.hold('verify-add');
    const runner = e.startRun();
    await e.until(() => e.entry('add').refreshing);
    assert.match(await e.refused('reject', 'add', 'не', 'то'), /узел add обновляется от родителя: подожди, пока run его проверит$/m);
    assert.match(await e.ok('status'), /add\s+к приёмке\s+срез add · код 10, тесты 0 · обновляется от родителя/);
    await runner.kill();
    assert.match(await e.refused('accept', 'add'), /обновляется от родителя: подожди, пока run его проверит\nepic: скрипт сейчас не идёт/);

    e.unhold('verify-add');
    await e.run();
    assert.equal(e.status('add'), 'ready');
    assert.ok(!e.entry('add').refreshing);
    assert.match(e.entry('add').note, /обновлён от родителя/);
    assert.ok(e.isAncestor('epic/p/list', 'epic/p/add'));
  });

  test('run --detach goes on without the session that started it', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['wait:go ok'] });
    assert.match(await e.ok('run', '--permission-mode', 'auto', '--detach'), /скрипт запущен в фоне \(pid \d+\), журнал: .*run\.log/);
    assert.match(await e.ok('status'), /скрипт идёт/);
    e.release('go');
    const journal = path.join(e.dir, 'run.log');
    await until(() => fs.existsSync(journal) && /Можно принимать: list/.test(fs.readFileSync(journal, 'utf8')));
    assert.equal(e.status('list'), 'ready');
  });

  test('parents that edit the same place stop their common child', LIMITED, async () => {
    const e = newEpic([{ id: 'r' }, { id: 'x', parents: ['r'] }, { id: 'y', parents: ['r'] }, { id: 'z', parents: ['x', 'y'] }]);
    await e.ok('mode', 'nonstop');
    e.play({ x: ['shared ok'], y: ['shared ok'] });
    await e.run();
    assert.equal(e.status('z'), 'stuck');
    assert.match(e.entry('z').note, /родители x, y правят одно и то же место/);
  });

  test('ask, decisions, affected and size serve the manager', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }, { id: 'add', parents: ['list'] }]);
    assert.match(await e.refused('ask', 'list', 'почему'), /узел list ещё не начинал/);
    assert.match(await e.refused('size', 'list'), /у узла list ещё нет worktree/);
    assert.match(await e.ok('decisions'), /узлы ничего не решали сами/);
    await e.run();

    assert.match(await e.ok('ask', 'list', 'почему', '50?'), /ответ узла: почему 50\?/);
    const asked = e.log().findLast((event) => event.event === 'ask').args;
    assert.equal(asked[asked.indexOf('--resume') + 1], e.entry('list').session.id);
    for (const part of ['--fork-session', 'plan', '--add-dir', e.dir]) assert.ok(asked.includes(part), part);

    const decided = await e.ok('decisions');
    assert.match(decided, /## list · Решил сам\n\n- list: страница по 50 строк/);
    assert.doesNotMatch(decided, /Отступления от ТЗ/);

    assert.match(await e.ok('affected', 'source/participants.md'), /^list · к приёмке · срез list\nadd · ждёт · срез add/);
    assert.match(await e.ok('affected', 'spec/added/participants.md'), /не ссылается ни одна карточка/);
    assert.match(await e.refused('affected', 'nope.md'), /нет такого файла ТЗ/);
    assert.match(await e.refused('affected'), /нужен файл ТЗ/);

    write(e.wt('list'), 'src/extra.js', 'a\nb\nc\n');
    write(e.wt('list'), 'tests/extra.test.js', 'x\n');
    write(e.wt('list'), 'empty.js', '');
    assert.match(await e.ok('size', 'list'), /^код 13 \(потолок 4000, оценка 100\) · тесты 1 · прочее 0\n$/);
    write(e.wt('list'), 'src/big.js', 'x\n'.repeat(4000));
    assert.match(await e.ok('size', 'list'), /Выше потолка: сначала убери чужое/);
  });

  test('a question to a node whose first launch never came to a session is refused too', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.hold('checkout');
    const runner = e.startRun();
    await e.until(() => e.log().some((event) => event.event === 'checkout'));
    await e.ok('pause');
    e.unhold('checkout');
    await runner.done;
    assert.ok(fs.existsSync(e.wt('list')), 'the worktree is there, the session is not');
    assert.match(await e.refused('ask', 'list', 'почему'), /узел list ещё не начинал/);
    assert.equal(e.log().filter((event) => event.event === 'ask').length, 0);
  });

  test('a broken git status is not a clean worktree', LIMITED, async () => {
    for (const agent of ['claude', 'codex']) {
      const e = newEpic([{ id: 'list' }]);
      await e.ok('agent', agent);
      e.play({ list: ['ok badindex'] });
      await e.run();
      assert.match(e.note('list'), /^stuck: git status: \S.*$/, agent);
      assert.equal(e.sessions('list').length, 1);
    }
  });

  test('remarks are signed by the clock of this machine', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    await e.run();
    for (const zone of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
      const clock = (at) => new Date(at).toLocaleString('sv-SE', { timeZone: zone }).slice(0, 16);
      const before = Date.now();
      const res = await e.epic(['reject', e.dir, 'list', 'поправь', zone], { TZ: zone });
      assert.equal(res.status, 0, res.out);
      const stamp = [...e.remarks('list').matchAll(/^## (\S+ \S+) · владелец$/gm)].at(-1)?.[1];
      assert.ok([clock(before), clock(Date.now())].includes(stamp), `${zone}: ${stamp}, а на часах ${clock(before)}`);
      await e.editState((state) => (state.nodes.list.status = 'ready'));
    }
  });

  test('one runner at a time, and the commands check their input', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'epic.mjs', e.dir], { stdio: 'ignore' });
    fs.writeFileSync(path.join(e.dir, 'run.pid'), String(other.pid));
    assert.match(await e.ok('run', '--permission-mode', 'auto'), /скрипт уже идёт \(pid \d+\)/);
    assert.match(await e.ok('status'), /скрипт идёт/);
    const gone = new Promise((resolve) => other.once('exit', resolve));
    other.kill('SIGKILL');
    await gone;
    fs.rmSync(path.join(e.dir, 'run.pid'));

    assert.match(await e.refused('mode', 'fast'), /режим — stop или nonstop/);
    write(e.dir, 'epic.md', '# пусто\n');
    assert.match(await e.refused('run', '--permission-mode', 'auto'), /план не готов, сначала check:\n- epic\.md: нет раздела «Цель»/);
    assert.equal((await e.epic(['nothing', e.dir])).status, 2);
    const nowhere = await e.epic(['status', newDir('empty')]);
    assert.equal(nowhere.status, 1);
    assert.match(nowhere.out, /нет plan\.json/);
  });
});

test('lines count code apart from tests, docs, lock files and binaries; sections and links read markdown', () => {
  const numstat = ['10\t2\tsrc/a.ts', '5\t0\tsrc/a.test.ts', '7\t1\ttests/b.js', '100\t0\tyarn.lock', '3\t3\tdocs/x.md', '-\t-\timg/logo.png', '4\t0\tsrc/__mocks__/api.js', '9\t0\tlocales/en.json'].join('\n');
  assert.deepEqual(countLines(numstat), { code: 12, tests: 17, other: 115 });
  assert.deepEqual([...sections('intro\n## Один\n\nтекст\n## Два\n')], [['Один', 'текст'], ['Два', '']]);
  assert.deepEqual(links('[a](x.md#y) [b](https://e.com) [c](#top) [d](../z.md)'), ['x.md', '../z.md']);
});
