// The epic draft: what a broken session leaves waits for the owner and goes on from the same place. No
// network, limits, logins, killed, lost and full sessions, reports nobody can read.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { FIRST, LIMITED, OTHER, REWORK, SAME, STILL_REWORK, forget, newEpic, pause } from './epic-fixture.mjs';

const line = (out, id) => out.split('\n').find((text) => new RegExp(`^\\s*${id}\\s`).test(text)) || '';

describe('epic: a session breaks', { concurrency: 4 }, () => {
  test('the node waits for the owner, and the same session goes on with its work in place', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part net', 'part wait:never', 'ok'] });
    await e.run();
    assert.match(e.note('list'), /^interrupted: сессия прервалась: .*Connection refused/);
    assert.match(line(await e.ok('status'), 'list'), /прервался .*сессия прервалась: /);
    await e.run();
    assert.equal(e.sessions('list').length, 1, 'a runner with nothing to do ends');

    await e.ok('resume');
    assert.equal(e.status('list'), 'queued');
    assert.match(line(await e.ok('status'), 'list'), /в очереди/);
    const runner = e.startRun();
    await e.until(() => e.order('waits').length);
    await e.crash('list');
    await runner.done;
    assert.equal(e.note('list'), 'interrupted: сессия прервалась: нет ответа');
    await e.goOn();
    assert.equal(e.note('list'), 'ready: ');

    const [first, second, third] = e.sessions('list');
    assert.match(first.prompt, FIRST);
    assert.doesNotMatch(first.prompt, /Прошлый запуск/);
    assert.equal(first.handoff, null, 'nothing to hand over to the first session');
    for (const next of [second, third]) {
      assert.ok(next.resumed);
      assert.equal(next.session, first.session);
      assert.match(next.prompt, SAME);
      assert.match(next.prompt, /^Что на диске: .*nodes\/list\/handoff\.md/m);
      assert.match(next.handoff, /src\//, 'what is not committed');
      assert.ok(next.dirty.some((file) => file.includes('src/')), 'the uncommitted work is there');
    }
    assert.match(second.prompt, /Прошлый запуск: сессия прервалась: .*\(ECONNREFUSED\)\./);
    assert.match(third.prompt, /Прошлый запуск: сессия прервалась: нет ответа\./);
    assert.equal(new Set([first, second, third].map(({ mark }) => mark)).size, 3, 'every launch has its own mark');
    for (const part of ['src/list-0.js', 'src/list-1.js', 'src/list.js']) assert.ok(e.inBranch('list', part), part);
    assert.equal(e.remarks('list'), '', 'no remarks needed');
  });

  test('resume lifts all that broke off or the one named, and a stuck node only by its name', LIMITED, async () => {
    const e = newEpic([{ id: 'root' }, ...['list', 'add', 'own', 'busy'].map((id) => ({ id, parents: ['root'] }))], { parallel: 4 });
    await e.ok('mode', 'nonstop');
    e.play({ list: ['part login', 'ok'], add: ['crash', 'ok'], own: ['verdict:ИТОГ:_застрял_—_нет_стенда work commit report', 'ok'], busy: ['wait:go ok'] });
    const runner = e.startRun();
    await e.until(() => e.status('list') === 'interrupted' && e.status('add') === 'interrupted' && e.status('own') === 'stuck');
    assert.equal(e.note('list'), 'interrupted: сессия прервалась: Login expired · Please run /login');
    assert.match(e.note('add'), /^interrupted: сессия прервалась: .*something broke/);
    await pause(300);
    assert.equal(e.sessions('list').length + e.sessions('add').length, 2, 'a living runner leaves them alone too');

    await e.ok('resume', 'list');
    await e.until(() => e.status('list') === 'ready');
    e.release('go');
    assert.equal((await runner.done).status, 0);
    assert.deepEqual(e.statuses(), { root: 'ready', list: 'ready', add: 'interrupted', own: 'stuck', busy: 'ready' });
    assert.equal(e.sessions('add').length, 1);

    await e.goOn();
    assert.equal(e.note('add'), 'ready: ');
    assert.equal(e.note('own'), 'stuck: застрял — нет стенда', 'what the node decided');
    await e.goOn('own');
    assert.equal(e.note('own'), 'ready: ');
  });

  test('a limit pauses the epic: what is begun is finished, nothing new starts; a report written before it counts', LIMITED, async () => {
    const e = newEpic([{ id: 'root' }, ...['a', 'b', 'c'].map((id) => ({ id, parents: ['root'] }))]);
    await e.ok('mode', 'nonstop');
    e.play({ a: ['part work commit report limit', 'answer'], b: ['wait:b ok'] });
    const runner = e.startRun();
    await e.until(() => e.status('a') === 'interrupted' && e.order('waits').length);
    assert.match(e.note('a'), /^interrupted: сессия прервалась: .*5-hour limit · resets 3:30pm/);
    assert.equal(e.readState().hold, 'pause');
    assert.match((await e.ok('status')).split('\n')[0], /на паузе/);
    e.release('b');
    await runner.done;
    assert.deepEqual([e.status('b'), e.sessions('c').length], ['ready', 0], 'c has a free place and everything else');

    await e.goOn();
    assert.deepEqual(e.statuses(), { root: 'ready', a: 'ready', b: 'ready', c: 'ready' });
    const [before, next] = e.sessions('a');
    assert.equal(next.session, before.session);
    assert.match(next.prompt, SAME);
    assert.match(next.report, /^ИТОГ: готово\n/, 'a continuation does not touch the report');
    assert.ok(e.inBranch('a', 'src/a-0.js'));
  });

  test('a lost session: after resume a new one goes on by the files', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['work commit part progress net', 'ok'] });
    await e.run();
    const [first] = e.sessions('list');
    forget(first);
    await e.goOn();
    assert.match(e.note('list'), /^interrupted: /);
    assert.ok(e.entry('list').session.lost);
    assert.ok(e.log().some((event) => event.event === 'unknown' && event.resume === first.session), 'first it tried the old one');
    assert.equal(e.sessions('list').length, 1);

    await e.goOn();
    assert.equal(e.note('list'), 'ready: ');
    const second = e.sessions('list')[1];
    assert.notEqual(second.session, first.session);
    assert.ok(!second.resumed);
    assert.match(second.prompt, OTHER);
    for (const [name, file] of [['Карточка', 'card.md'], ['Что на диске', 'handoff.md'], ['Ход работы', 'progress.md']]) {
      assert.match(second.prompt, new RegExp(`^${name}: .*nodes/list/${file.replace('.', '\\.')}`, 'm'));
    }
    assert.match(second.progress, /шаг 0/);
    assert.match(second.handoff, /claude/, 'who led it');
    assert.match(second.handoff, /feat: list run 0/, 'the commits of the branch');
    assert.match(second.handoff, /src\/list-0\.js/, 'what is not committed');
    assert.match(second.handoff, /progress\.md/, 'that there are notes');
    assert.deepEqual([e.entry('list').session.agent, e.entry('list').session.id], ['claude', second.session]);
  });

  test('a session that ran out of room: after resume a new one', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part net', 'full', 'ok'] });
    await e.ok('agent', 'codex');
    await e.run();
    await e.goOn();
    assert.equal(e.status('list'), 'interrupted');
    assert.ok(e.entry('list').session.lost);
    await e.goOn();
    assert.equal(e.note('list'), 'ready: ');
    const [first, second, third] = e.sessions('list');
    assert.equal(second.session, first.session);
    assert.notEqual(third.session, first.session);
    assert.match(third.prompt, OTHER);
  });

  test('a rework that breaks off is still a rework, for the same session and for the other agent', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['ok', 'part net', 'part net', 'ok'] });
    await e.run();
    assert.equal(e.sessions('list')[0].report.split('\n')[0], 'ИТОГ: в работе', 'the first session finds the report begun');
    await e.ok('reject', 'list', 'добавь', 'сортировку');
    await e.run();
    await e.goOn();
    await e.ok('agent', 'codex');
    await e.goOn();
    assert.equal(e.note('list'), 'ready: ');
    const [, rework, same, other] = e.sessions('list');
    assert.match(rework.prompt, REWORK);
    assert.equal(rework.report.split('\n')[0], 'ИТОГ: в работе', 'the old verdict is gone');
    assert.match(rework.report, /Решил сам/, 'the rest of the old report is not');
    assert.match(same.prompt, SAME);
    assert.equal(other.agent, 'codex');
    assert.match(other.prompt, OTHER);
    assert.match(other.remarks, /добавь сортировку/);
    for (const session of [same, other]) assert.match(session.prompt, STILL_REWORK);
    for (const session of [rework, same, other]) assert.match(session.prompt, /^Замечания: .*remarks\.md/m);
  });
});

describe('epic: the report', { concurrency: 4 }, () => {
  test('a verdict nobody knows, or none at the end of the turn, is asked about in the same session after resume', LIMITED, async () => {
    const texts = { accept: 'к приёмке', not: 'не готово', done: 'выполнено', empty: '<в работе | готово | застрял — причина одной строкой>' };
    const ids = Object.keys(texts);
    const e = newEpic([{ id: 'root' }, ...[...ids, 'busy'].map((id) => ({ id, parents: ['root'] }))], { parallel: 5 });
    await e.ok('mode', 'nonstop');
    e.play({ ...Object.fromEntries(ids.map((id) => [id, [`verdict:ИТОГ:_${texts[id].replaceAll(' ', '_')} part commit report`, 'ok']])), busy: ['part progress answer', 'ok'] });
    await e.run();
    for (const id of ids) assert.equal(e.note(id), `interrupted: в отчёте непонятный ИТОГ «${texts[id]}»: нужно «готово» или «застрял — причина»`);
    assert.match(e.note('busy'), /^interrupted: .*закончила ход, а отчёт „в работе“/);
    const reasons = Object.fromEntries([...ids, 'busy'].map((id) => [id, e.entry(id).note]));

    await e.goOn();
    for (const id of [...ids, 'busy']) {
      assert.equal(e.note(id), 'ready: ');
      const [first, second] = e.sessions(id);
      assert.equal(second.session, first.session);
      assert.match(second.prompt, SAME);
      assert.ok(second.prompt.includes(`Прошлый запуск: ${reasons[id]}.`), second.prompt);
    }
    assert.match(e.sessions('accept')[1].report, /^ИТОГ: к приёмке\n/, 'the report is left as it was');
  });

  test('an old commit message is not used for new work', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    await e.ok('agent', 'codex');
    e.play({ list: ['ok', 'work done'] });
    await e.run();
    await e.ok('reject', 'list', 'поправь');
    await e.run();
    const rework = e.sessions('list')[1];
    assert.equal(rework.report.split('\n')[0], 'ИТОГ: в работе');
    assert.doesNotMatch(rework.report, /^КОММИТ:/m);
    assert.equal(e.note('list'), 'stuck: в worktree незакоммиченные правки');
    assert.deepEqual(e.subjects('list'), ['feat: list run 0']);
  });

  test('a start and a collection that throw stop their node, the rest goes on', LIMITED, async () => {
    const e = newEpic([{ id: 'root' }, ...['start', 'collect', 'good', 'more'].map((id) => ({ id, parents: ['root'] }))]);
    await e.ok('mode', 'nonstop');
    e.play({ collect: ['work commit dirreport'] });
    mkdirSync(`${e.folder('start')}/report.md`); // neither a file to begin nor a missing one
    await e.run();
    assert.deepEqual(e.statuses(), { root: 'ready', start: 'stuck', collect: 'stuck', good: 'ready', more: 'ready' });
    for (const id of ['start', 'collect']) assert.ok(e.entry(id).note, 'and says why');
    assert.equal(e.sessions('start').length, 0);
  });
});

// The agents name what the session has spent since it began, a run killed without an answer included.
describe('epic: what the nodes spend', { concurrency: 4 }, () => {
  for (const [agent, field, unit, shown] of [
    ['claude', 'cost', 0.25, /≈ \$1\.50 /],
    ['codex', 'tokens', 1200, /· 7[\s.,]?200 токенов Codex/],
  ]) {
    test(`${agent}: a continued session is counted once, a new one from its own beginning`, LIMITED, async () => {
      const e = newEpic([{ id: 'list' }]);
      const spent = () => [e.entry('list')[field] / unit, e.entry('list').session.total / unit];
      const rework = async () => {
        await e.ok('reject', 'list', 'ещё');
        await e.run();
      };
      await e.ok('agent', agent);
      e.play({ list: ['ok', 'part net', 'part wait:never', 'ok', 'meter ok', 'ok'] });
      await e.run();
      assert.deepEqual(spent(), [1, 1]);

      await rework();
      await e.ok('resume');
      const runner = e.startRun();
      await e.until(() => e.order('waits').length);
      await e.crash('list');
      await runner.done;
      await e.goOn();
      assert.equal(e.note('list'), 'ready: ');
      assert.deepEqual(spent(), [4, 4], 'runs without an answer are counted with the next one, and only once');

      await rework();
      assert.deepEqual(spent(), [5, 1], 'a total that has become smaller is counted whole');

      forget(e.sessions('list')[0]);
      await rework();
      await e.goOn();
      assert.deepEqual(spent(), [6, 1], 'a new session has a total of its own');
      assert.match(await e.ok('status'), shown);
    });
  }
});
