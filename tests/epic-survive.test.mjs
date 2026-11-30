// The epic draft: what a broken session leaves goes on from the same place. The network, limits,
// killed and lost sessions, sessions that keep falling, a login that expired, rework reports.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { FIRST, LIMITED, OTHER, REWORK, SAME, STILL_REWORK, forget, newEpic, pause, until } from './epic-fixture.mjs';

const LONG = { HARNESS_EPIC_MINUTE_MS: '600000' }; // nothing that waits its minutes goes on

describe('epic: a session breaks', { concurrency: 4 }, () => {
  test('no network: the same session goes on when it is back, with its work in place', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part net', 'part net', 'ok'] });
    await e.run({ HARNESS_EPIC_MINUTE_MS: '60' });
    assert.equal(e.note('list'), 'ready: ');
    const [first, second, third] = e.sessions('list');
    assert.match(first.prompt, FIRST);
    for (const next of [second, third]) {
      assert.ok(next.resumed);
      assert.equal(next.session, first.session);
      assert.match(next.prompt, SAME);
      assert.match(next.prompt, /^Что на диске: .*nodes\/list\/handoff\.md/m);
      assert.ok(next.dirty.some((file) => file.includes('src/')), 'the uncommitted work is there');
    }
    for (const part of ['src/list-0.js', 'src/list-1.js', 'src/list.js']) assert.ok(e.inBranch('list', part), part);
    const ends = e.log().filter((event) => event.event === 'end').map((event) => event.at);
    assert.ok(second.at - ends[0] >= 60 - 5, `пауза 1: ${second.at - ends[0]} мс`);
    assert.ok(third.at - ends[1] >= 5 * 60 - 5, `пауза 2: ${third.at - ends[1]} мс`);
  });

  test('no network is never a reason to stop, and the wait grows', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['net', 'net', 'net', 'net', 'net', 'ok'] });
    const runner = e.startRun(LONG);
    for (const [n, minutes] of [1, 5, 15, 15, 15].entries()) {
      await e.started('list', n + 1);
      const broken = await e.until(() => e.status('list') === 'interrupted' && e.note('list'));
      assert.match(broken, /^interrupted: нет связи: .*Connection refused/);
      const shown = /list\s+прервался .*нет связи.*повтор в (\d\d):(\d\d)/.exec(await e.ok('status'));
      assert.ok(shown, await e.ok('status'));
      const now = new Date();
      const left = (Number(shown[1]) * 60 + Number(shown[2]) - now.getHours() * 60 - now.getMinutes() + 1440) % 1440;
      // A minute of LONG is ten; two to spare for a busy machine and for the cut seconds.
      assert.ok(left >= minutes * 10 - 2 && left <= minutes * 10, `пауза ${n + 1}: ${left} мин вместо ${minutes * 10}`);
      await e.ok('resume');
    }
    await runner.done;
    assert.equal(e.note('list'), 'ready: ');
    assert.equal(e.sessions('list').length, 6);
  });

  test('an interrupted node says when it tries again', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['net', 'ok'] });
    const runner = e.startRun(LONG);
    await e.until(() => e.status('list') === 'interrupted');
    assert.match(await e.ok('status'), /повтор в \d\d:\d\d/);
    await pause(400);
    assert.equal(e.sessions('list').length, 1, 'not before its time');
    await runner.kill();
  });

  test('a limit stops everyone and lets everyone go', LIMITED, async () => {
    const e = newEpic([{ id: 'root' }, ...['a', 'b', 'c'].map((id) => ({ id, parents: ['root'] }))]);
    await e.ok('mode', 'nonstop');
    e.play({ a: ['part limit', 'ok'], b: ['wait:b ok'] });
    const runner = e.startRun(LONG);
    await e.until(() => e.status('a') === 'queued');
    assert.equal(e.note('a'), 'queued: ждёт сброса лимита');
    const until1 = e.readState().limits.claude - Date.now();
    assert.ok(until1 > 100 * 60000 && until1 < 125 * 60000, `${until1 / 60000} мин до сброса: агент назвал два часа`);
    assert.match(await e.ok('status'), /Лимит claude до \d\d:\d\d/);

    e.release('b');
    await e.until(() => e.status('b') === 'ready');
    await pause(500);
    assert.equal(e.sessions('a').length, 1, 'a waits for the reset');
    assert.equal(e.sessions('c').length, 0, 'c has a free place and everything else, but not the limit');

    await e.limitPasses();
    await runner.done;
    assert.deepEqual(e.statuses(), { root: 'ready', a: 'ready', b: 'ready', c: 'ready' });
    const [before, next] = e.sessions('a');
    assert.equal(next.session, before.session);
    assert.ok(next.resumed);
    assert.match(next.prompt, SAME);
    assert.ok(e.inBranch('a', 'src/a-0.js'), 'the work before the limit');
  });

  test('a report written before the limit counts', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['work commit report limit', 'answer'] });
    const runner = e.startRun();
    await e.until(() => e.status('list') === 'queued');
    await e.limitPasses();
    await runner.done;
    assert.equal(e.note('list'), 'ready: ');
    assert.match(e.sessions('list')[1].report, /^ИТОГ: готово\n/, 'a continuation does not touch the report');
  });

  test('a session killed in the middle goes on in itself, its work and notes untouched', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part progress wait:never', 'ok'] });
    const runner = e.startRun(LONG);
    await e.until(() => e.log().some((event) => event.event === 'waits'));
    await e.crash('list');
    const broken = await e.until(() => e.status('list') === 'interrupted' && e.note('list'));
    assert.match(broken, /^interrupted: сессия оборвалась: нет ответа/);
    await e.ok('resume');
    await runner.done;

    assert.equal(e.note('list'), 'ready: ');
    const [first, second] = e.sessions('list');
    assert.equal(second.session, first.session);
    assert.ok(second.resumed);
    assert.match(second.prompt, SAME);
    assert.notEqual(second.mark, first.mark, 'every launch has its own mark');
    assert.match(second.progress, /шаг 0/);
    assert.ok(second.handoff.includes('src/list-0.js') || /src\//.test(second.handoff), `handoff.md не называет незакоммиченное:\n${second.handoff}`);
    assert.equal(first.handoff, null, 'nothing to hand over to the first session');
    assert.ok(e.inBranch('list', 'src/list-0.js'));
  });

  test('a lost session: a new one goes on by the files, at once', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['work commit part progress limit', 'ok'] });
    const runner = e.startRun(LONG);
    await e.until(() => e.status('list') === 'queued');
    const [first] = e.sessions('list');
    forget(first);
    await e.limitPasses();
    await runner.done;

    assert.equal(e.note('list'), 'ready: ');
    assert.ok(e.log().some((event) => event.event === 'unknown' && event.resume === first.session), 'first it tried the old one');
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
    assert.equal(e.entry('list').session.id, second.session);
    assert.equal(e.entry('list').session.agent, 'claude');
  });

  test('a session that ran out of room is replaced by a new one, at once', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part limit', 'full', 'ok'] });
    const runner = e.startRun(LONG);
    await e.until(() => e.status('list') === 'queued');
    await e.limitPasses();
    await runner.done;
    assert.equal(e.note('list'), 'ready: ');
    const [first, second, third] = e.sessions('list');
    assert.equal(second.session, first.session);
    assert.notEqual(third.session, first.session);
    assert.match(third.prompt, OTHER);
  });

  test('a lost codex session is replaced the same way', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part progress limit', 'part full', 'ok'] });
    await e.ok('agent', 'codex');
    const runner = e.startRun(LONG);
    await e.until(() => e.status('list') === 'queued');
    const [first] = e.sessions('list');
    forget(first);
    await e.limitPasses('codex');
    await e.ended('list', 2);
    await e.until(() => e.status('list') === 'interrupted');
    const second = e.sessions('list')[1];
    assert.ok(e.log().some((event) => event.event === 'unknown' && event.agent === 'codex' && event.resume === first.session));
    assert.ok(!second.resumed);
    assert.match(second.prompt, OTHER);
    assert.match(e.note('list'), /^interrupted: сессия оборвалась: .*context window/, 'a full new session is no reason to open one more at once');
    await pause(400);
    assert.equal(e.sessions('list').length, 2, 'it waits its minutes');
    await runner.kill();
  });

  test('three falls in a row stop the node until the owner resumes it', LIMITED, async () => {
    const e = newEpic([{ id: 'root' }, { id: 'list', parents: ['root'] }, { id: 'add', parents: ['root'] }]);
    await e.ok('mode', 'nonstop');
    e.play({ list: ['crash', 'cut', 'crash', 'crash', 'ok'] });
    await e.run();
    assert.equal(e.sessions('list').length, 3);
    assert.match(e.note('list'), /^stuck: сессия падает: .*something broke/);
    assert.equal(e.entry('list').stuck_by, 'agent');
    assert.equal(e.status('add'), 'ready', 'the rest goes on');

    await e.ok('resume', 'list');
    assert.equal(e.status('list'), 'interrupted');
    await e.run();
    assert.equal(e.note('list'), 'ready: ', 'the count starts anew');
    assert.ok(!e.entry('list').stuck_by);
    assert.equal(e.remarks('list'), '', 'no remarks needed');
  });

  test('a session that moves on between falls is not stopped', LIMITED, async () => {
    const e = newEpic([{ id: 'root' }, { id: 'code', parents: ['root'] }, { id: 'notes', parents: ['root'] }]);
    await e.ok('mode', 'nonstop');
    e.play({ code: ['crash', 'crash', 'part crash', 'crash', 'ok'], notes: ['empty', 'empty', 'progress empty', 'empty', 'ok'] });
    await e.run();
    assert.deepEqual(e.statuses(), { root: 'ready', code: 'ready', notes: 'ready' }, `${e.note('code')}; ${e.note('notes')}`);
  });

  test('an expired login waits for the owner, then goes on in the same session', LIMITED, async () => {
    const e = newEpic([{ id: 'root' }, { id: 'list', parents: ['root'] }, { id: 'add', parents: ['root'] }, { id: 'own', parents: ['root'] }]);
    await e.ok('mode', 'nonstop');
    e.play({ list: ['part login', 'ok'], add: ['login', 'ok'], own: ['verdict:ИТОГ:_застрял_—_нет_стенда work commit report', 'ok'] });
    await e.run();
    assert.equal(e.note('list'), 'stuck: нужен владелец: Login expired · Please run /login');
    assert.equal(e.entry('list').stuck_by, 'agent');
    assert.ok(!e.entry('own').stuck_by);
    assert.equal(e.sessions('list').length, 1, 'no retries');

    await e.ok('resume', 'list');
    assert.equal(e.status('list'), 'interrupted');
    assert.equal(e.status('add'), 'stuck', 'only the one named');
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
    const [first, second] = e.sessions('list');
    assert.equal(second.session, first.session);
    assert.match(second.prompt, SAME);
    assert.ok(e.inBranch('list', 'src/list-0.js'));
    assert.equal(e.remarks('list'), '');

    await e.ok('resume');
    await e.run();
    assert.equal(e.note('add'), 'ready: ', 'resume of the epic lifts what the agent caused');
    assert.equal(e.note('own'), 'stuck: застрял — нет стенда', 'and not what the node decided');
    await e.ok('resume', 'own');
    await e.run();
    assert.equal(e.note('own'), 'ready: ', 'resume of the node lifts any');
  });

  test('rejecting an interrupted and a waiting node turns them to the remarks', LIMITED, async () => {
    const e = newEpic([{ id: 'root' }, { id: 'lim', parents: ['root'] }, { id: 'net', parents: ['root'] }]);
    await e.ok('mode', 'nonstop');
    e.play({ lim: ['part limit', 'ok'], net: ['part net', 'ok'] });
    const runner = e.startRun(LONG);
    await e.until(() => e.status('lim') === 'queued' && e.status('net') === 'interrupted');
    await runner.kill();
    await e.ok('reject', 'lim', 'иначе');
    await e.ok('reject', 'net', 'не так');
    assert.deepEqual([e.status('lim'), e.status('net')], ['rework', 'rework']);
    await e.limitPasses();
    await e.run(LONG);
    assert.deepEqual([e.note('lim'), e.note('net')], ['ready: ', 'ready: ']);
    const last = e.sessions('net')[1];
    assert.match(last.prompt, REWORK);
    assert.match(last.remarks, /не так/);
    assert.ok(last.dirty.length, 'the work of the interrupted session is there');
  });
});

describe('epic: the report of a rework', { concurrency: 4 }, () => {
  test('a node that says it is done without a word in the report is asked again, then stopped', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['ok', 'answer'] });
    await e.run();
    assert.equal(e.sessions('list')[0].report.split('\n')[0], 'ИТОГ: в работе', 'the first session finds the report begun');
    assert.equal(e.note('list'), 'ready: ');

    await e.ok('reject', 'list', 'ещё', 'раз');
    await e.run();
    assert.match(e.note('list'), /^stuck: сессия падает: .*закончила ход, а отчёт „в работе“/);
    assert.equal(e.sessions('list').length, 4, 'the rework and two more');
    assert.equal(e.report('list').split('\n')[0], 'ИТОГ: в работе', 'the old verdict is gone');
    assert.match(e.report('list'), /Решил сам/, 'the rest of the old report is not');
  });

  test('no report at all is the node’s own dead end', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['work commit noreport'] });
    await e.run();
    assert.equal(e.note('list'), 'stuck: нет отчёта report.md');
    assert.equal(e.sessions('list').length, 1);
  });

  test('an old commit message is not used for new work', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    await e.ok('agent', 'codex');
    e.play({ list: ['ok', 'work done'] });
    await e.run();
    assert.deepEqual(e.subjects('list'), ['feat: list run 0']);
    await e.ok('reject', 'list', 'поправь');
    await e.run();
    const rework = e.sessions('list')[1];
    assert.equal(rework.report.split('\n')[0], 'ИТОГ: в работе');
    assert.doesNotMatch(rework.report, /^КОММИТ:/m);
    assert.equal(e.note('list'), 'stuck: в worktree незакоммиченные правки');
    assert.deepEqual(e.subjects('list'), ['feat: list run 0']);
  });

  test('a rework that breaks off is still a rework', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['ok', 'part net', 'part limit', 'ok'] });
    await e.run();
    await e.ok('reject', 'list', 'добавь', 'сортировку');
    const runner = e.startRun();
    await e.until(() => e.status('list') === 'queued');
    forget(e.sessions('list')[0]);
    await e.limitPasses();
    await runner.done;
    assert.equal(e.note('list'), 'ready: ');
    const [, rework, same, other] = e.sessions('list');
    assert.match(rework.prompt, REWORK);
    assert.match(same.prompt, SAME);
    assert.match(same.prompt, STILL_REWORK);
    assert.match(other.prompt, OTHER);
    assert.match(other.prompt, STILL_REWORK);
    for (const session of [rework, same, other]) assert.match(session.prompt, /^Замечания: .*remarks\.md/m);
  });
});

describe('epic: a verdict nobody knows', { concurrency: 4 }, () => {
  const says = (text) => `в отчёте непонятный ИТОГ «${text}»: нужно «готово» или «застрял — причина»`;
  const wrote = (text) => `verdict:ИТОГ:_${text.replaceAll(' ', '_')} part commit report`;

  test('is asked about at once, in the same session, and the session is told what was wrong', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: [wrote('к приёмке'), 'ok'] });
    await e.run(LONG);
    assert.equal(e.note('list'), 'ready: ');
    const [first, second] = e.sessions('list');
    assert.equal(e.sessions('list').length, 2);
    assert.equal(second.session, first.session);
    assert.match(second.prompt, SAME);
    assert.ok(second.prompt.includes(`Прошлый запуск: ${says('к приёмке')}.`), second.prompt);
    assert.match(second.report, /^ИТОГ: к приёмке\n/, 'the report is left as it was');
  });

  test('is every word but the known ones', LIMITED, async () => {
    const texts = { accept: 'к приёмке', not: 'не готово', done: 'выполнено', empty: '<в работе | готово | застрял — причина одной строкой>' };
    const e = newEpic([{ id: 'root' }, ...Object.keys(texts).map((id) => ({ id, parents: ['root'] }))], { parallel: 4 });
    await e.ok('mode', 'nonstop');
    e.play(Object.fromEntries(Object.entries(texts).map(([id, text]) => [id, [`wait:go ${wrote(text)}`, 'ok']])));
    const runner = e.startRun(LONG);
    await e.until(() => e.order('waits').length === 4);
    await e.ok('pause'); // nothing goes on before it is looked at
    e.release('go');
    await runner.done;
    for (const [id, text] of Object.entries(texts)) {
      assert.equal(e.note(id), `interrupted: ${says(text)}`);
      assert.ok(!e.entry(id).stuck_by);
      assert.ok(!(e.entry(id).retry_at > Date.now()), 'nothing to wait for');
    }
    await e.ok('resume');
    await e.run(LONG);
    for (const id of Object.keys(texts)) assert.equal(e.note(id), 'ready: ');
  });

  test('three times stops the node, however much it did between, and is the node’s own', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    const odd = `progress ${wrote('к приёмке')}`;
    e.play({ list: [odd, odd, odd, odd, odd, 'ok'] });
    const runner = e.startRun(LONG);
    await e.until(() => e.status('list') === 'stuck');
    await runner.done;
    assert.equal(e.sessions('list').length, 3);
    assert.match(e.note('list'), /^stuck: .*«к приёмке»/);
    assert.ok(!e.entry('list').stuck_by, 'not the agent: the node');
    await e.ok('resume');
    assert.equal(e.status('list'), 'stuck', 'resume of the epic lifts only what the agent caused');
    await e.ok('resume', 'list');
    await e.run(LONG);
    assert.equal(e.note('list'), 'ready: ', 'the count starts anew');
    assert.equal(e.sessions('list').length, 6);
  });

  test('“in work” at the end of three turns stops the node too, however much it did between', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part progress answer'] });
    const runner = e.startRun();
    await e.until(() => e.status('list') === 'stuck');
    await runner.done;
    assert.equal(e.sessions('list').length, 3);
    assert.match(e.note('list'), /^stuck: сессия падает: .*закончила ход, а отчёт „в работе“/);
  });
});

describe('epic: a continued session is told how the last one ended', { concurrency: 4 }, () => {
  for (const agent of ['claude', 'codex']) {
    test(`${agent}: no network, then a stop by the owner`, LIMITED, async () => {
      const e = newEpic([{ id: 'list' }]);
      await e.ok('agent', agent);
      e.play({ list: ['part net', 'part wait:never', 'ok'] });
      const runner = e.startRun();
      await e.until(() => e.order('waits').length);
      await e.ok('stop');
      await runner.done;
      await e.ok('resume');
      await e.run();
      assert.equal(e.note('list'), 'ready: ');
      const [first, second, third] = e.sessions('list');
      assert.doesNotMatch(first.prompt, /Прошлый запуск/);
      assert.match(second.prompt, agent === 'claude' ? /Прошлый запуск: нет связи: .*\(ECONNREFUSED\)\./ : /Прошлый запуск: нет связи: .*waiting for network.*\./);
      assert.match(third.prompt, /Прошлый запуск: остановлен владельцем\./);
      for (const next of [second, third]) assert.match(next.prompt, SAME);
    });
  }
});

// The agents name what the session has spent since it began, a run killed without an answer included.
describe('epic: what the nodes spend', { concurrency: 4 }, () => {
  const rework = async (e) => {
    await e.ok('reject', 'list', 'ещё');
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
  };
  const broken = async (e) => {
    await e.ok('reject', 'list', 'ещё');
    const runner = e.startRun();
    await e.until(() => e.order('waits').length);
    await e.crash('list');
    await runner.done;
    assert.equal(e.note('list'), 'ready: ');
  };

  for (const [agent, field, unit, shown] of [
    ['claude', 'cost', 0.25, /≈ \$0\.75 /],
    ['codex', 'tokens', 1200, /· 3[\s.,]?600 токенов Codex/],
  ]) {
    test(`${agent}: a continued session is counted once`, LIMITED, async () => {
      const e = newEpic([{ id: 'list' }]);
      await e.ok('agent', agent);
      await e.run();
      assert.equal(e.entry('list')[field], unit);
      await rework(e);
      assert.equal(e.entry('list')[field], 2 * unit);
      await rework(e);
      assert.equal(e.entry('list')[field], 3 * unit);
      assert.equal(e.entry('list').session.total, 3 * unit);
      assert.match(await e.ok('status'), shown);
    });

    test(`${agent}: a run without an answer is counted with the next one, and only once`, LIMITED, async () => {
      const e = newEpic([{ id: 'list' }]);
      await e.ok('agent', agent);
      e.play({ list: ['ok', 'part wait:never', 'ok'] });
      await e.run();
      await broken(e);
      assert.equal(e.sessions('list').length, 3);
      assert.equal(e.entry('list')[field], 3 * unit);
    });

    test(`${agent}: a run that ended in an error is not counted again`, LIMITED, async () => {
      const e = newEpic([{ id: 'list' }]);
      await e.ok('agent', agent);
      e.play({ list: ['ok', 'part net', 'ok'] });
      await e.run();
      await rework(e);
      assert.equal(e.sessions('list').length, 3);
      assert.equal(e.entry('list')[field], 3 * unit);
    });

    test(`${agent}: a new session has a total of its own`, LIMITED, async () => {
      const e = newEpic([{ id: 'list' }]);
      await e.ok('agent', agent);
      await e.run();
      forget(e.sessions('list')[0]);
      await rework(e);
      assert.equal(e.entry('list')[field], 2 * unit);
      assert.equal(e.entry('list').session.total, unit);
    });

    test(`${agent}: a total that has become smaller is counted whole`, LIMITED, async () => {
      const e = newEpic([{ id: 'list' }]);
      await e.ok('agent', agent);
      e.play({ list: ['ok', 'ok', 'meter ok'] });
      await e.run();
      await rework(e);
      await rework(e);
      assert.equal(e.entry('list')[field], 3 * unit);
      assert.equal(e.entry('list').session.total, unit);
    });
  }
});

describe('epic: one node breaks the script itself', { concurrency: 2 }, () => {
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
