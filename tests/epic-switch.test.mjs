// The epic draft: the owner moves between Claude Code and Codex in the middle of an epic. The files of
// the node and its worktree are all the next agent has, and that is enough.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { baseEnv, git, newDir, write } from './helpers.mjs';
import { FIRST, LIMITED, OTHER, REWORK, SAME, STILL_REWORK, isAlive, newEpic, pause, until } from './epic-fixture.mjs';

const waits = (e, count = 1) => e.until(() => e.log().filter((event) => event.event === 'waits').length >= count);
const CODEX_FIRST = /^Работай по скиллу \$harness-flow с отличиями из .*node\.md\./;
const FIRST_LINES = /Ты ведёшь узел эпика\. Прочитай .*node\.md и работай по нему\.[\s\S]*^Карточка: .*nodes\/list\/card\.md/m;
// Nothing the agents are given may open the sandbox.
const safe = (events) => {
  for (const { args } of events) assert.ok(!args.some((arg) => /danger|bypass|--yolo|--full-auto/.test(arg)), args.join(' '));
};

describe('epic: codex leads a node', { concurrency: 4 }, () => {
  test('a new session: its sandbox, its folder, its prompt, and the script commits', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    await e.ok('agent', 'codex');
    assert.deepEqual(e.readState().agent, { name: 'codex', home: null });
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
    const [first] = e.sessions('list');
    assert.equal(first.agent, 'codex');
    const { args } = first;
    const after = (flag) => args[args.indexOf(flag) + 1];
    assert.equal(args[0], 'exec');
    assert.ok(args.includes('--json'));
    assert.equal(fs.realpathSync(after('-C')), fs.realpathSync(e.wt('list')));
    assert.equal(after('-s'), 'workspace-write');
    assert.equal(args.filter((arg) => arg === '--add-dir').length, 1, 'one folder of the epic, not all of it');
    assert.equal(fs.realpathSync(after('--add-dir')), fs.realpathSync(e.folder('list')));
    assert.equal(fs.realpathSync(first.cwd), fs.realpathSync(e.wt('list')));
    assert.equal(first.home, null);
    assert.match(first.prompt, CODEX_FIRST);
    assert.match(first.prompt, FIRST_LINES);
    safe([first]);

    assert.deepEqual(e.subjects('list'), ['feat: list run 0'], 'the message of the report');
    assert.equal(git(e.wt('list'), ['status', '--porcelain']).stdout, '');
    assert.equal(e.entry('list').session.agent, 'codex');
    assert.equal(e.entry('list').session.id, first.session);
    const out = await e.ok('status');
    assert.match(out, /ведёт codex/);
    assert.match(out, /1[\s.,]?200 токенов Codex/);
    assert.deepEqual(e.entry('list').lines, { code: 10, tests: 0, other: 0 });
  });

  test('a continued session: the same thread, the same sandbox by config, the folder by cwd', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    await e.ok('agent', 'codex');
    e.play({ list: ['part net', 'ok'] });
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
    const [first, second] = e.sessions('list');
    assert.equal(second.session, first.session);
    assert.deepEqual(second.args.slice(0, 3), ['exec', 'resume', '--json']);
    assert.equal(second.args.at(-2), first.session);
    assert.equal(second.mode, 'workspace-write');
    assert.ok(second.writable, 'the folder of the node is open');
    assert.equal(fs.realpathSync(second.cwd), fs.realpathSync(e.wt('list')));
    assert.match(second.prompt, SAME);
    safe([first, second]);
    assert.ok(e.inBranch('list', 'src/list-0.js'));
  });

  test('a commit the project refuses stops the node with the reason', LIMITED, async () => {
    const e = newEpic([{ id: 'root' }, { id: 'list', parents: ['root'] }]);
    await e.ok('mode', 'nonstop');
    await e.ok('agent', 'codex');
    write(e.repo, '.git/hooks/commit-msg', '#!/bin/sh\ngrep -q "list run 0" "$1" || exit 0\necho "нет номера задачи" >&2\necho "второй строки не видно" >&2\nexit 1\n');
    fs.chmodSync(path.join(e.repo, '.git/hooks/commit-msg'), 0o755);
    await e.run();
    assert.equal(e.note('list'), 'stuck: коммит не прошёл: нет номера задачи');
    assert.ok(!e.inBranch('list', 'src/list.js'));
    assert.ok(fs.existsSync(path.join(e.wt('list'), 'src/list.js')), 'the work is in place');

    await e.ok('reject', 'list', 'назови задачу');
    await e.run();
    assert.equal(e.note('list'), 'ready: ', 'and the node can fix it');
  });

  test('work without a commit message is not committed', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    await e.ok('agent', 'codex');
    e.play({ list: ['work report'] });
    await e.run();
    assert.equal(e.note('list'), 'stuck: в worktree незакоммиченные правки');
  });

  test('a codex node that changed nothing needs no commit', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    await e.ok('agent', 'codex');
    e.play({ list: ['report'] });
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
  });

  test('checks that fail stop a codex node too', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    await e.ok('agent', 'codex');
    e.play({ list: ['work fail commit report'] });
    await e.run();
    assert.match(e.note('list'), /^stuck: verify не прошёл: verify: НЕ ПРОЙДЕН/);
  });

  test('--home is the profile of codex: it reaches CODEX_HOME, and another one means another session', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    const work = newDir('codex-work');
    const own = newDir('codex-own');
    await e.ok('agent', 'codex', '--home', work);
    assert.deepEqual(e.readState().agent, { name: 'codex', home: work });
    e.play({ list: ['part limit', 'part limit', 'ok'] });
    let runner = e.startRun();
    await e.until(() => e.status('list') === 'queued');
    await e.limitPasses('codex');
    await e.started('list', 2);
    await e.ended('list', 2);
    await e.until(() => e.status('list') === 'queued');
    await runner.kill();
    const [first, second] = e.sessions('list');
    assert.equal(first.home, work);
    assert.equal(second.home, work);
    assert.equal(second.session, first.session);

    await e.ok('agent', 'codex', '--home', own);
    runner = e.startRun();
    await runner.done;
    const third = e.sessions('list')[2];
    assert.equal(third.home, own, 'the limit of the other profile is not waited for');
    assert.ok(!third.resumed);
    assert.notEqual(third.session, first.session);
    assert.match(third.prompt, OTHER);
    assert.ok(!e.log().some((event) => event.event === 'unknown'), 'a session of the other profile is not even tried');
    assert.equal(e.entry('list').session.home, own);
    assert.equal(e.note('list'), 'ready: ');
  });

  test('a commit message that says there is none is none', LIMITED, async () => {
    const texts = { no: 'нет', long: '—', short: '-', template: '<сообщение>', dots: '<…>' };
    const e = newEpic([{ id: 'root' }, ...[...Object.keys(texts), 'clean', 'real'].map((id) => ({ id, parents: ['root'] }))], { parallel: 7 });
    await e.ok('mode', 'nonstop');
    await e.ok('agent', 'codex');
    e.play({
      ...Object.fromEntries(Object.entries(texts).map(([id, text]) => [id, [`work message:${text} report`]])),
      clean: ['message:нет report'],
      real: ['work message:нет_пустых_строк_в_списке report'],
    });
    await e.run();
    for (const id of Object.keys(texts)) {
      assert.equal(e.note(id), 'stuck: в worktree незакоммиченные правки', texts[id]);
      assert.deepEqual(e.subjects(id), ['feat: root run 0'], 'nothing is committed');
    }
    assert.equal(e.note('clean'), 'ready: ', 'nothing to commit, no message needed');
    assert.deepEqual(e.subjects('real'), ['нет пустых строк в списке', 'feat: root run 0']);
  });

  test('a limit of one profile does not hold the other', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    const [work, own] = [newDir('codex-work'), newDir('codex-own')];
    await e.ok('agent', 'codex', '--home', work);
    e.play({ list: ['part wait:go limit', 'ok'] });
    const runner = e.startRun({ HARNESS_EPIC_MINUTE_MS: '600000' });
    await waits(e);
    await e.ok('agent', 'codex', '--home', own);
    e.release('go');
    await e.until(() => e.sessions('list').length === 2);
    await runner.done;
    assert.equal(e.note('list'), 'ready: ');
    assert.deepEqual(e.sessions('list').map((event) => event.home), [work, own]);
    assert.ok(!(e.readState().limits.codex > Date.now()));
  });
});

describe('epic: the owner changes the agent', { concurrency: 4 }, () => {
  test('claude, codex and claude again on one node in the middle of its work', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part progress wait:never', 'part progress wait:never', 'ok'] });
    const turn = async (count, next) => {
      const runner = e.startRun();
      await waits(e, count);
      const { pid } = e.sessions('list').at(-1);
      await e.ok('stop');
      await until(() => !isAlive(pid), 5000);
      await runner.done;
      await e.ok('agent', next);
      await e.ok('resume');
    };
    await turn(1, 'codex');
    await turn(2, 'claude');
    await e.run();

    assert.equal(e.note('list'), 'ready: ');
    const [one, two, three] = e.sessions('list');
    assert.deepEqual([one.agent, two.agent, three.agent], ['claude', 'codex', 'claude']);
    assert.match(one.prompt, FIRST);
    assert.match(two.prompt, CODEX_FIRST);
    for (const next of [two, three]) {
      assert.ok(!next.resumed);
      assert.match(next.prompt, OTHER);
      for (const file of ['card\\.md', 'handoff\\.md', 'progress\\.md']) assert.match(next.prompt, new RegExp(`nodes/list/${file}`));
      assert.doesNotMatch(next.prompt, STILL_REWORK);
    }
    assert.doesNotMatch(three.prompt, /harness-flow/);
    assert.notEqual(three.session, one.session, 'the first session does not know what codex did');
    assert.match(two.progress, /шаг 0, claude/);
    assert.match(three.progress, /шаг 1, codex/);
    assert.match(two.handoff, /claude/);
    assert.match(three.handoff, /codex/);
    assert.match(three.handoff, /остановлен/, 'how it ended');
    assert.ok(two.dirty.some((file) => file.includes('src/')), 'codex sees what claude did not commit');
    for (const part of ['src/list-0.js', 'src/list-1.js', 'src/list.js']) assert.ok(e.inBranch('list', part), part);
    assert.match(e.fileIn('list', 'src/list-1.js'), /by = 'codex'/);
    assert.equal(e.remarks('list'), '');
  });

  test('on a limit the other agent goes on at once', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }, { id: 'add', parents: ['list'] }]);
    await e.ok('mode', 'nonstop');
    e.play({ list: ['part progress limit', 'ok'] });
    const runner = e.startRun({ HARNESS_EPIC_MINUTE_MS: '600000' });
    await e.until(() => e.status('list') === 'queued');
    await e.ok('agent', 'codex');
    await runner.done;
    assert.deepEqual(e.statuses(), { list: 'ready', add: 'ready' }, `${e.note('list')}; ${e.note('add')}`);
    const [one, two] = e.sessions('list');
    assert.deepEqual([one.agent, two.agent, e.sessions('add')[0].agent], ['claude', 'codex', 'codex']);
    assert.match(two.prompt, OTHER);
    assert.ok(e.inBranch('list', 'src/list-0.js'), 'the script commits the work of both');
    assert.ok(e.readState().limits.claude > Date.now(), 'the limit of claude is still known');
    assert.match(await e.ok('status'), /Лимит claude до \d\d:\d\d/);
    assert.match(e.sessions('add')[0].prompt, CODEX_FIRST);
  });

  test('a claude node does not wait for the limit of codex, and the other way round', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }, { id: 'add', parents: ['list'] }]);
    await e.ok('mode', 'nonstop');
    await e.ok('agent', 'codex');
    e.play({ list: ['part limit', 'part limit', 'ok'] });
    const runner = e.startRun({ HARNESS_EPIC_MINUTE_MS: '600000' });
    await e.until(() => e.status('list') === 'queued');
    assert.ok(e.readState().limits.codex > Date.now());
    assert.ok(!(e.readState().limits.claude > Date.now()));
    await e.ok('agent', 'claude');
    await e.started('list', 2);
    await e.ended('list', 2);
    await e.until(() => e.readState().limits.claude > Date.now());
    await pause(400);
    assert.equal(e.sessions('list').length, 2, 'both wait');
    await e.ok('agent', 'codex');
    await runner.done;
    assert.equal(e.note('list'), 'ready: ', 'choosing an agent forgets its limit');
    assert.deepEqual(e.sessions('list').map((event) => event.agent), ['codex', 'claude', 'codex']);
  });

  test('a rework given to the other agent is still a rework', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['ok', 'part limit', 'ok'] });
    await e.run();
    await e.ok('reject', 'list', 'добавь', 'сортировку');
    const runner = e.startRun();
    await e.until(() => e.status('list') === 'queued');
    await e.ok('agent', 'codex');
    await runner.done;
    assert.equal(e.note('list'), 'ready: ');
    const [, rework, other] = e.sessions('list');
    assert.match(rework.prompt, REWORK);
    assert.equal(other.agent, 'codex');
    assert.match(other.prompt, OTHER);
    assert.match(other.prompt, STILL_REWORK);
    assert.match(other.prompt, /^Замечания: .*remarks\.md/m);
    assert.match(other.remarks, /добавь сортировку/);
    assert.equal(other.report.split('\n')[0], 'ИТОГ: в работе');
  });

  test('a ready node rejected after the change goes to the new agent by its files', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    await e.run();
    await e.ok('agent', 'codex');
    await e.ok('reject', 'list', 'поправь');
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
    const second = e.sessions('list')[1];
    assert.equal(second.agent, 'codex');
    assert.ok(!second.resumed);
    assert.match(second.prompt, OTHER);
    assert.match(second.prompt, STILL_REWORK);
    assert.match(second.prompt, /^Замечания: /m);
    assert.deepEqual(e.subjects('list'), ['feat: list run 1', 'feat: list run 0']);
  });

  test('a session at work is finished by the agent that leads it, and the command names it', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }, { id: 'add', parents: ['list'] }]);
    await e.ok('mode', 'nonstop');
    e.play({ list: ['part wait:go ok'] });
    const runner = e.startRun();
    await waits(e);
    const out = await e.ok('agent', 'codex');
    assert.match(out, /\blist\b/);
    assert.doesNotMatch(out, /\badd\b/);
    assert.match(await e.ok('status'), /ведёт codex/);
    e.release('go');
    await runner.done;
    assert.deepEqual(e.statuses(), { list: 'ready', add: 'ready' }, 'its answer is read as an answer of claude');
    assert.deepEqual([e.sessions('list')[0].agent, e.sessions('add')[0].agent], ['claude', 'codex']);
    assert.equal(e.entry('list').session.agent, 'claude');
  });

  test('a limit of a session led by the other agent is that agent’s limit', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part wait:go limit', 'ok'] });
    const runner = e.startRun({ HARNESS_EPIC_MINUTE_MS: '600000' });
    await waits(e);
    await e.ok('agent', 'codex');
    e.release('go');
    await runner.done;
    assert.equal(e.note('list'), 'ready: ', 'codex has no limit');
    assert.deepEqual(e.sessions('list').map((event) => event.agent), ['claude', 'codex']);
    assert.ok(e.readState().limits.claude > Date.now());
    assert.ok(!e.readState().limits.codex);
  });

  test('a node claude left is stopped by a login only for claude', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part login', 'ok'] });
    await e.run();
    assert.match(e.note('list'), /^stuck: нужен владелец/);
    await e.ok('agent', 'codex');
    await e.ok('resume');
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
    assert.deepEqual(e.sessions('list').map((event) => event.agent), ['claude', 'codex']);
  });

  test('only the two agents are known', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    await e.refused('agent', 'gemini');
    await e.refused('agent');
    assert.notEqual(e.readState().agent?.name, 'gemini');
  });
});

describe('epic: a question to a node', { concurrency: 4 }, () => {
  const asks = (e) => e.log().filter((event) => event.event === 'ask');

  test('goes to a copy of its session while the agent is the same', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }, { id: 'add', parents: ['list'] }]);
    await e.ok('agent', 'codex');
    await e.run();
    assert.match(await e.ok('ask', 'list', 'почему', '50?'), /ответ узла: почему 50\?/);
    const [ask] = asks(e);
    assert.deepEqual(ask.args.slice(0, 3), ['exec', 'fork', '--json']);
    assert.ok(ask.args.includes('sandbox_mode="read-only"'));
    assert.equal(ask.resume, e.sessions('list')[0].session);
    assert.ok(ask.readOnly);
    assert.equal(fs.realpathSync(ask.cwd), fs.realpathSync(e.wt('list')));
    assert.equal(e.entry('list').session.id, e.sessions('list')[0].session, 'the node keeps its own session');
  });

  test('goes to a new read-only session after the agent has changed', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['progress ok'] });
    await e.run();
    const own = e.entry('list').session;
    const home = newDir('codex-home');
    await e.ok('agent', 'codex', '--home', home);
    assert.match(await e.ok('ask', 'list', 'почему', '50?'), /ответ узла: почему 50\?/);
    await e.ok('agent', 'claude');
    assert.match(await e.ok('ask', 'list', 'почему', '51?'), /ответ узла: почему 51\?/);
    const [codex, claude] = asks(e);
    assert.equal(codex.agent, 'codex');
    assert.equal(codex.home, home);
    assert.ok(!codex.resume);
    assert.ok(codex.readOnly);
    assert.equal(codex.args[codex.args.indexOf('-s') + 1], 'read-only');
    for (const file of ['card.md', 'report.md', 'progress.md']) assert.ok(codex.prompt.includes(path.join('nodes', 'list', file)), file);
    assert.equal(claude.agent, 'claude');
    assert.equal(claude.resume, own.id, 'its own agent is back');
    assert.ok(claude.fork);
    safe(asks(e));
    assert.ok(!e.log().some((event) => event.event === 'unknown'), 'a session of the other agent is not even tried');
    assert.deepEqual(e.entry('list').session, own);
    assert.equal(e.status('list'), 'ready');
  });

  test('goes to a new session of claude when codex led the node', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    await e.ok('agent', 'codex');
    await e.run();
    await e.ok('agent', 'claude');
    assert.match(await e.ok('ask', 'list', 'почему'), /ответ узла: почему/);
    const [ask] = asks(e);
    assert.equal(ask.agent, 'claude');
    assert.ok(!ask.resume && !ask.fork);
    assert.ok(!e.log().some((event) => event.event === 'unknown'), 'a session of the other agent is not even tried');
    assert.equal(ask.args[ask.args.indexOf('--permission-mode') + 1], 'plan');
    assert.ok(ask.prompt.includes(path.join('nodes', 'list', 'report.md')));
  });

  test('goes to a new session when the old one is lost', LIMITED, async () => {
    for (const agent of ['claude', 'codex']) {
      const e = newEpic([{ id: 'list' }]);
      await e.ok('agent', agent);
      await e.run();
      const [{ session }] = e.sessions('list');
      const file = agent === 'claude' ? path.join(baseEnv.HOME, '.claude', 'projects', 'fake', `${session}.jsonl`) : path.join(baseEnv.HOME, '.codex', 'sessions', `${session}.jsonl`);
      fs.rmSync(file);
      assert.match(await e.ok('ask', 'list', 'почему', '50?'), /ответ узла: почему 50\?/);
      assert.ok(e.log().some((event) => event.event === 'unknown' && event.fork), agent);
      const [ask] = asks(e);
      assert.ok(!ask.resume && ask.readOnly, agent);
    }
  });

  test('waits while the node is at work', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['wait:go ok'] });
    const runner = e.startRun();
    await waits(e);
    assert.match(await e.refused('ask', 'list', 'почему'), /узел list в работе/);
    e.release('go');
    await runner.done;
    assert.equal(asks(e).length, 0);
  });

  test('to a stopped node is answered by its session', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part wait:never', 'ok'] });
    const runner = e.startRun();
    await waits(e);
    await e.ok('stop');
    await runner.done;
    assert.match(await e.ok('ask', 'list', 'почему'), /ответ узла: почему/);
    assert.equal(asks(e)[0].resume, e.sessions('list')[0].session);
  });
});
