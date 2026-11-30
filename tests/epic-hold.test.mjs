// The epic draft: the owner slows the epic down, stops it and lets it go on from the same place.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { FIRST, INSTALL, LIMITED, REWORK, SAME, isAlive, newEpic, processes, until } from './epic-fixture.mjs';

const waits = (e, name) => e.until(() => e.log().some((event) => event.event === 'waits' && (!name || event.name === name)));
const tree = [{ id: 'root' }, { id: 'list', parents: ['root'] }, { id: 'more', parents: ['list'] }, { id: 'add', parents: ['root'] }];
// The tree without stops, its root done.
async function grown(plan = {}) {
  const e = newEpic(tree);
  await e.ok('mode', 'nonstop');
  await e.ok('pause', 'list');
  await e.ok('pause', 'add');
  await e.run();
  assert.deepEqual(e.statuses().root, 'ready');
  await e.ok('resume', 'list');
  await e.ok('resume', 'add');
  e.play(plan);
  return e;
}
const line = (out, id) => out.split('\n').find((text) => new RegExp(`^\\s*${id}\\s`).test(text)) || '';

describe('epic: pause', { concurrency: 4 }, () => {
  test('of the epic: what is begun is finished, nothing new starts, also after a restart', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }, { id: 'add', parents: ['list'] }]);
    await e.ok('mode', 'nonstop');
    e.play({ list: ['wait:go ok'] });
    const runner = e.startRun();
    await waits(e);
    await e.ok('pause');
    assert.equal(e.readState().hold, 'pause');
    assert.match((await e.ok('status')).split('\n')[0], /на паузе/);
    e.release('go');
    assert.equal((await runner.done).status, 0);
    assert.equal(e.note('list'), 'ready: ');
    assert.equal(e.sessions('add').length, 0);
    await e.run();
    assert.equal(e.sessions('add').length, 0, 'the hold outlives the runner');

    await e.ok('resume');
    assert.doesNotMatch((await e.ok('status')).split('\n')[0], /на паузе/);
    await e.run();
    assert.equal(e.note('add'), 'ready: ');
  });

  test('of a node, before it starts and at work: its descendants wait too, the rest goes on', LIMITED, async () => {
    const e = newEpic(tree);
    await e.ok('mode', 'nonstop');
    await e.ok('pause', 'list');
    assert.equal(e.entry('list').hold, 'pause');
    await e.run();
    assert.equal(e.status('add'), 'ready');
    assert.equal(e.status('list'), 'waiting', 'a hold is not a status');
    assert.equal(e.sessions('list').length + e.sessions('more').length, 0);
    const out = await e.ok('status');
    assert.match(line(out, 'list'), /на паузе/);
    assert.doesNotMatch(out.split('\n')[0], /на паузе/);

    await e.ok('resume', 'list');
    assert.equal(e.status('list'), 'waiting');
    e.play({ list: ['wait:go ok'] });
    const runner = e.startRun();
    await waits(e);
    await e.ok('pause', 'list');
    e.release('go');
    await runner.done;
    assert.equal(e.note('list'), 'ready: ', 'what is at work finishes');
    assert.equal(e.sessions('more').length, 0);
    assert.match(e.sessions('list')[0].prompt, FIRST);
    await e.goOn('list');
    assert.equal(e.note('more'), 'ready: ');
  });

  test('while a node is being started: it does not start and keeps its place', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.hold('checkout');
    const runner = e.startRun();
    await e.until(() => e.log().some((event) => event.event === 'checkout'));
    await e.quick('pause');
    e.unhold('checkout');
    await runner.done;
    assert.equal(e.sessions('list').length, 0);
    assert.equal(e.status('list'), 'waiting');
    assert.match(await e.refused('ask', 'list', 'почему'), /узел list ещё не начинал/, 'the worktree is there, the session is not');
    await e.goOn();
    assert.equal(e.note('list'), 'ready: ');
    assert.equal(e.sessions('list').length, 1);
    assert.match(e.sessions('list')[0].prompt, FIRST);
  });

  test('lets an update of a descendant finish', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }, { id: 'add', parents: ['list'] }]);
    await e.ok('mode', 'nonstop');
    await e.run();
    await e.ok('reject', 'list', 'поправь');
    e.hold('verify-add');
    const runner = e.startRun();
    await e.until(() => e.entry('add').refreshing);
    await e.quick('pause');
    e.unhold('verify-add');
    await runner.done;
    assert.equal(e.status('add'), 'ready');
    assert.ok(!e.entry('add').refreshing);
    assert.ok(e.isAncestor('epic/p/list', 'epic/p/add'));
  });
});

describe('epic: stop', { concurrency: 4 }, () => {
  test('of a node at work: the session ends, the work stays, resume goes on from there without remarks', LIMITED, async () => {
    const e = await grown({ list: ['part progress tool wait:never', 'ok'], add: ['wait:add ok'] });
    const runner = e.startRun();
    await waits(e, 'never');
    await waits(e, 'add');
    const [{ pid }] = e.sessions('list');
    const { tool } = e.log().find((event) => event.event === 'tool');
    await e.quick('stop', 'list');
    await until(() => !isAlive(pid) && !isAlive(tool), 5000);
    e.release('add');
    await runner.done;
    assert.equal(e.note('list'), 'interrupted: остановлен владельцем');
    assert.equal(e.entry('list').hold, 'stop');
    assert.equal(e.status('add'), 'ready', 'the sibling goes on');
    assert.match(line(await e.ok('status'), 'list'), /остановлен/);
    await e.run();
    assert.equal(e.sessions('list').length, 1, 'the hold outlives the runner');
    assert.equal(e.sessions('more').length, 0);

    await e.goOn('list');
    assert.equal(e.note('list'), 'ready: ');
    const [first, second] = e.sessions('list');
    assert.equal(second.session, first.session);
    assert.match(second.prompt, SAME);
    assert.match(second.prompt, /Прошлый запуск: остановлен владельцем\./);
    assert.match(second.progress, /шаг 0/);
    assert.ok(second.dirty.some((file) => file.includes('src/')));
    assert.equal(e.remarks('list'), '');
    assert.ok(e.inBranch('list', 'src/list-0.js'));
  });

  test('of the epic: every session ends, a node alone cannot be resumed, resume goes on with all', LIMITED, async () => {
    const e = await grown({ list: ['part wait:never', 'ok'], add: ['part wait:never', 'ok'] });
    const runner = e.startRun();
    await e.until(() => e.log().filter((event) => event.event === 'waits').length === 2);
    const pids = [...e.sessions('list'), ...e.sessions('add')].map((event) => event.pid);
    await e.ok('stop');
    assert.equal(e.readState().hold, 'stop');
    assert.match((await e.ok('status')).split('\n')[0], /остановлен/);
    await until(() => pids.every((pid) => !isAlive(pid)), 5000);
    await runner.done;
    assert.deepEqual([e.note('list'), e.note('add')], ['interrupted: остановлен владельцем', 'interrupted: остановлен владельцем']);
    await e.run();
    assert.equal(e.sessions('list').length + e.sessions('add').length, 2);

    assert.match(await e.refused('resume', 'list'), /resume/);
    await e.ok('resume');
    await e.run();
    assert.deepEqual(e.statuses(), { root: 'ready', list: 'ready', more: 'ready', add: 'ready' });
    for (const id of ['list', 'add']) assert.match(e.sessions(id)[1].prompt, SAME);
  });

  test('resume of the epic lifts the holds of its nodes too', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }, { id: 'add', parents: ['list'] }]);
    await e.ok('mode', 'nonstop');
    await e.ok('stop', 'list');
    await e.ok('pause', 'add');
    await e.ok('pause');
    await e.goOn();
    assert.deepEqual(e.statuses(), { list: 'ready', add: 'ready' });
    for (const command of ['pause', 'stop', 'resume']) assert.match(await e.refused(command, 'ghost'), /в плане нет узла ghost/);
  });

  test('without a runner: the session ends, the next runner goes on only after resume', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part wait:never', 'ok'] });
    const runner = e.startRun();
    await waits(e);
    await runner.kill();
    const [{ pid }] = e.sessions('list');
    await e.ok('stop', 'list');
    assert.ok(!isAlive(pid), 'stop waits for the session to end');
    await e.run();
    assert.equal(e.note('list'), 'interrupted: остановлен владельцем');
    await e.ok('resume', 'list');
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
    assert.equal(e.sessions('list').length, 2);
  });

  test('while a node is being started, and while dependencies are being installed: no session, no running node', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }], { install: INSTALL });
    await e.ok('agent', 'codex');
    for (const [moment, ...args] of [['checkout', 'list'], ['install']]) {
      e.hold(moment);
      const runner = e.startRun();
      await e.until(() => e.order(moment).length);
      await e.quick('stop', ...args);
      e.unhold(moment);
      assert.equal((await runner.done).status, 0);
      assert.equal(e.sessions('list').length, 0);
      assert.notEqual(e.status('list'), 'running');
      await e.ok('resume', ...args);
    }
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
    assert.equal(e.sessions('list').length, 1);
  });

  // The hold is looked at once more after the start: it may have come right between.
  test('between the last look at the hold and the session: the session is ended', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part wait:never', 'ok'] });
    e.hold('spawn');
    const runner = e.startRun(e.aroundSpawn());
    await e.until(() => e.order('spawn').length);
    await e.quick('stop', 'list');
    e.unhold('spawn');
    await e.until(() => e.status('list') !== 'running');
    assert.equal((await runner.done).status, 0);
    const { run } = e.entry('list');
    assert.ok(run);
    assert.deepEqual(processes().filter(({ command }) => command.includes(`: ${run}`)), []);
    assert.equal(e.note('list'), 'interrupted: остановлен владельцем');
    e.play({ list: ['ok'] });
    await e.goOn('list');
    if (e.entry('list').session.lost) await e.goOn('list'); // ended before the agent had kept it
    assert.equal(e.note('list'), 'ready: ');
  });

  test('while a finished node is checked: its result counts, its child waits', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }, { id: 'add', parents: ['list'] }]);
    await e.ok('mode', 'nonstop');
    e.hold('verify-list');
    const runner = e.startRun();
    await e.until(() => e.log().some((event) => event.event === 'verify'));
    assert.match(await e.quick('stop', 'list'), /результат соберёт run/);
    e.unhold('verify-list');
    await runner.done;
    assert.equal(e.note('list'), 'ready: ');
    assert.equal(e.sessions('add').length, 0);
    assert.deepEqual(e.order('verify', 'verified'), ['verify', 'verified'], 'the checks are left to the living runner');
    await e.goOn('list');
    assert.equal(e.note('add'), 'ready: ');
  });

  test('after the session had answered: the answer counts more than the stop', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['wait:go ok'] });
    const runner = e.startRun();
    await waits(e);
    await runner.kill();
    e.release('go');
    await e.ended('list');
    const [{ pid }] = e.sessions('list');
    await until(() => !isAlive(pid));
    assert.match(await e.ok('stop', 'list'), /результат соберёт run/);
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
  });

  test('of a node that never started, and of one that broke off: held, then started as usual', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part net', 'ok'] });
    assert.match(await e.ok('stop', 'list'), /удержан/);
    await e.run();
    assert.equal(e.sessions('list').length, 0);
    await e.ok('resume', 'list');
    assert.equal(e.status('list'), 'waiting');
    await e.run();
    assert.equal(e.status('list'), 'interrupted');
    assert.match(await e.ok('stop', 'list'), /удержан/);
    await e.goOn('list');
    assert.equal(e.note('list'), 'ready: ');
    assert.match(e.sessions('list')[1].prompt, SAME);
  });

  test('a session that ignores SIGTERM is killed, with the tools it started', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['stubborn tool wait:never'] });
    const runner = e.startRun();
    await waits(e);
    const [{ pid }] = e.sessions('list');
    const { tool } = e.log().find((event) => event.event === 'tool');
    const started = Date.now();
    const stopping = e.ok('stop', 'list');
    await e.until(() => e.log().some((event) => event.event === 'sigterm'));
    await e.quick('mode', 'nonstop');
    await e.quick('status');
    await stopping;
    assert.ok(Date.now() - started < 20000);
    await until(() => !isAlive(pid) && !isAlive(tool), 3000);
    await runner.done;
    assert.equal(e.note('list'), 'interrupted: остановлен владельцем');
  });

  test('a codex session is stopped with the agent behind its wrapper', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    await e.ok('agent', 'codex');
    e.play({ list: ['part progress tool wait:never', 'ok'] });
    const runner = e.startRun();
    await waits(e);
    const [first] = e.sessions('list');
    const { tool } = e.log().find((event) => event.event === 'tool');
    await e.quick('stop', 'list');
    await until(() => !isAlive(first.pid) && !isAlive(tool), 5000);
    await runner.done;
    assert.equal(e.note('list'), 'interrupted: остановлен владельцем');
    await e.ok('resume', 'list');
    await e.run();
    const second = e.sessions('list')[1];
    assert.equal(second.session, first.session);
    assert.ok(second.resumed);
    assert.match(second.prompt, SAME);
    assert.deepEqual(e.subjects('list'), ['feat: list run 1']);
  });

  test('a session that ended without an answer and is then stopped is stopped by the owner', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part wait:go net', 'ok'] });
    const runner = e.startRun();
    await waits(e);
    await runner.kill();
    e.release('go');
    await e.ended('list');
    const [{ pid }] = e.sessions('list');
    await until(() => !isAlive(pid));
    await e.ok('stop', 'list');
    await e.run();
    assert.equal(e.note('list'), 'interrupted: остановлен владельцем');
    assert.equal(e.sessions('list').length, 1);
  });

  test('remarks after a stop: the node goes on with them in mind', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part wait:never', 'ok'] });
    const runner = e.startRun();
    await waits(e);
    await e.ok('stop', 'list');
    await runner.done;
    await e.ok('reject', 'list', 'иначе');
    await e.run();
    assert.equal(e.sessions('list').length, 1, 'still held');
    await e.goOn('list');
    assert.equal(e.note('list'), 'ready: ');
    assert.match(e.sessions('list')[1].prompt, REWORK);
    assert.match(e.sessions('list')[1].remarks, /иначе/);
  });
});
