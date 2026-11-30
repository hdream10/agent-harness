// The epic draft: dependencies. The sandbox of Codex has no network, so the script installs for it, and
// again when the manifest or a lock file changes; what it has put in place it keeps up for the checks.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import { newDir } from './helpers.mjs';
import { install as npm } from './epic-answers.mjs';
import { CI, INSTALL, LIMITED, NEEDS_DEPS, REWORK, SAME, newEpic } from './epic-fixture.mjs';

describe('epic: dependencies', { concurrency: 4 }, () => {
  const LONG = { HARNESS_EPIC_MINUTE_MS: '600000' };
  const what = (e, id) => e.log().filter((event) => event.id === id && ['install', 'start', 'verify'].includes(event.event)).map(({ event }) => event);
  const epic = async (agent, nodes = [{ id: 'list' }], plan) => {
    const e = newEpic(nodes, { install: INSTALL, ...plan });
    await e.ok('mode', 'nonstop');
    await e.ok('agent', agent);
    return e;
  };
  // A parent and its child, both done, and the parent back with other work.
  const family = async (agent, rework, { child = ['ok'], accepted, ...plan } = {}) => {
    const e = await epic(agent, [{ id: 'list' }, { id: 'add', parents: ['list'] }], plan);
    e.play({ list: ['ok', rework, 'ok'], add: child });
    await e.run();
    assert.equal(e.note('add'), 'ready: ');
    if (accepted) for (const id of ['list', 'add']) await e.ok('accept', id);
    await e.ok('reject', 'list', 'поправь');
    return e;
  };
  // A failed install as the session is told of it: the error of the package manager, not the step of the script.
  const WHY = /^.*Зависимости не встали: (.+); полный вывод: (\S+)/m;
  const why = (text) => {
    const [, what, log] = WHY.exec(text) || assert.fail(`не сказано, почему зависимости не встали:\n${text}`);
    assert.match(what, /^(нет компилятора|npm error code 1$)/);
    return log;
  };

  test('are installed before a new codex session, and what the install made is not committed', LIMITED, async () => {
    const e = await epic('codex');
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
    assert.deepEqual(what(e, 'list'), ['install', 'start', 'verify']);
    assert.equal(fs.realpathSync(e.log().find((event) => event.event === 'install').cwd), fs.realpathSync(e.wt('list')));
    assert.ok(e.inBranch('list', 'src/list.js'));
    for (const made of ['package-lock.json', 'node_modules/dep/index.js']) assert.ok(!e.inBranch('list', made), made);
    assert.deepEqual(e.entry('list').lines, { code: 10, tests: 0, other: 0 });
  });

  test('are not installed again while no manifest and no lock file has changed, whatever the session', LIMITED, async () => {
    const e = await epic('codex');
    e.play({ list: ['put:yarn.lock.md=x put:tsconfig.json=x part net', 'part limit', 'ok'] });
    const runner = e.startRun();
    await e.until(() => e.status('list') === 'queued');
    await e.ok('agent', 'codex', '--home', newDir('codex-own'));
    await runner.done;
    assert.equal(e.note('list'), 'ready: ');
    assert.deepEqual(e.sessions('list').map(({ resumed }) => resumed), [false, true, false]);
    assert.deepEqual(what(e, 'list'), ['install', 'start', 'start', 'start', 'verify']);
  });

  test('are installed again when the manifest or a lock file changes: for a continued session and for the checks', LIMITED, async () => {
    const files = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb'];
    const ids = files.map((_, n) => `n${n}`);
    const e = await epic('codex', [{ id: 'root' }, ...ids.map((id) => ({ id, parents: ['root'] }))], { parallel: 7 });
    e.play(Object.fromEntries(files.map((name, n) => [ids[n], [`${name === 'package.json' ? 'manifest' : `put:${name}=changed`} part net`, 'manifest ok']])));
    await e.run();
    files.forEach((name, n) => {
      assert.equal(e.note(ids[n]), 'ready: ', name);
      assert.ok(e.sessions(ids[n])[1].resumed, name);
      assert.deepEqual(what(e, ids[n]), ['install', 'start', 'install', 'start', 'install', 'verify'], name);
    });
  });

  test('claude installs its own, changed or not', LIMITED, async () => {
    const e = await epic('claude');
    e.play({ list: ['manifest part net', 'manifest ok'] });
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
    assert.deepEqual(what(e, 'list'), ['start', 'start', 'verify']);
  });

  test('that codex was given are kept up for the checks of claude', LIMITED, async () => {
    const e = await epic('codex');
    e.play({ list: ['part limit', 'manifest part commit:own report'] });
    const runner = e.startRun(LONG);
    await e.until(() => e.status('list') === 'queued');
    await e.ok('agent', 'claude');
    await runner.done;
    assert.equal(e.note('list'), 'ready: ');
    assert.deepEqual(e.sessions('list').map((event) => event.agent), ['codex', 'claude']);
    assert.deepEqual(what(e, 'list'), ['install', 'start', 'start', 'install', 'verify']);
  });

  for (const agent of ['claude', 'codex']) {
    const first = agent === 'claude' ? [] : ['install'];

    test(`${agent}: a manifest that came from the parent is installed before the checks, an update without one installs nothing`, LIMITED, async () => {
      const e = await family(agent, 'manifest work commit report');
      await e.run();
      assert.match(e.note('add'), /^ready: обновлён от родителя/);
      assert.ok(e.inBranch('add', 'package.json'));
      assert.deepEqual(what(e, 'add'), [...first, 'start', 'verify', 'install', 'verify']);
      const at = e.log().findLast((event) => event.event === 'install');
      assert.equal(fs.realpathSync(at.cwd), fs.realpathSync(e.wt('add')));
      assert.ok(!e.inBranch('add', 'package-lock.json'));
      const before = what(e, 'add');
      await e.ok('reject', 'list', 'ещё');
      await e.run();
      assert.match(e.note('add'), /^ready: обновлён от родителя/);
      assert.deepEqual(what(e, 'add'), [...before, 'verify']);
    });

    test(`${agent}: a manifest that came with a conflict is installed before the checks of the node`, LIMITED, async () => {
      const e = await family(agent, 'manifest shared work commit report', { child: ['shared work commit report', 'resolve work commit:own report'] });
      await e.run();
      assert.match(e.note('add'), /^ready: /);
      assert.ok(e.sessions('add')[1].merging);
      assert.ok(e.inBranch('add', 'package.json'));
      // Codex gets them before its session: it cannot install.
      assert.deepEqual(what(e, 'add'), [...first, 'start', 'verify', ...first, 'start', ...(first.length ? [] : ['install']), 'verify']);
    });
  }

  test('no network, by any word for it: the node waits and tries again', LIMITED, async () => {
    const texts = { ECONN: npm.offline, ...npm.network };
    const ids = Object.keys(texts).map((_, n) => `n${n}`);
    const e = await epic('codex', [{ id: 'root' }, ...ids.map((id) => ({ id, parents: ['root'] }))], { parallel: 6 });
    Object.values(texts).forEach((text, n) => e.failInstall(`n${n}`, text));
    const runner = e.startRun(LONG);
    await e.until(() => ids.every((id) => e.status(id) === 'interrupted'));
    Object.keys(texts).forEach((name, n) => assert.match(e.note(`n${n}`), /^interrupted: нет связи: \S.*$/, name));
    assert.match(await e.ok('status'), /повтор в \d\d:\d\d/);
    assert.equal(ids.filter((id) => e.sessions(id).length).length, 0, 'no session without its dependencies');
    await runner.kill();
  });

  test('no network is never a reason to stop', LIMITED, async () => {
    const e = await epic('codex');
    e.failInstall('list', npm.offline);
    const runner = e.startRun();
    await e.until(() => e.order('install').length >= 5);
    assert.notEqual(e.status('list'), 'stuck', e.note('list'));
    e.fixInstall('list');
    await runner.done;
    assert.equal(e.note('list'), 'ready: ');
    assert.match(e.sessions('list')[0].prompt, /^Карточка: .*card\.md/m);
  });

  test('that do not install do not stop the node: the session starts and is told why, the next launch tries again', LIMITED, async () => {
    const e = await epic('codex', [{ id: 'list' }], { install: INSTALL.replace('say install\n', 'say install\necho x >> leftover.txt\n') });
    e.play({ list: ['part net', 'part net', 'part wait:go net', 'ok'] });
    e.failInstall('list', npm.broken);
    const runner = e.startRun();
    await e.until(() => e.order('waits').length);
    const [first, ...next] = e.sessions('list');
    why(first.prompt.includes('handoff.md') ? `${first.prompt}\n${first.handoff}` : first.prompt);
    for (const session of next) {
      assert.match(session.prompt, SAME);
      why(session.prompt);
      assert.match(fs.readFileSync(why(session.handoff), 'utf8'), /нет компилятора[\s\S]*npm error code 1/);
    }
    e.fixInstall('list');
    e.release('go');
    await runner.done;
    assert.equal(e.note('list'), 'ready: ');
    assert.equal(e.sessions('list').length, 4);
    assert.doesNotMatch(`${e.sessions('list')[3].prompt}\n${e.sessions('list')[3].handoff}`, /не встали/, 'they have installed');
    assert.deepEqual(what(e, 'list').slice(0, 8), ['install', 'start', 'install', 'start', 'install', 'start', 'install', 'start']);
    assert.ok(!e.inBranch('list', 'leftover.txt'));
  });

  test('that codex asked for and cannot get: the checks say so, and a rework takes the request back', LIMITED, async () => {
    const e = await epic('codex', [{ id: 'list' }], { install: CI, checks: NEEDS_DEPS });
    e.play({ list: ['manifest:newdep work commit report', 'rm:package.json work commit report'] });
    await e.run();
    assert.match(e.note('list'), /^stuck: verify не прошёл: .*; зависимости не встали: (нет компилятора|npm error code 1)/);
    assert.ok(!e.entry('list').stuck_by, 'not the agent: the node');
    assert.deepEqual(what(e, 'list'), ['install', 'start', 'install', 'verify']);

    await e.ok('reject', 'list', 'убери зависимость');
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
    assert.equal(e.sessions('list').length, 2);
    assert.match(e.sessions('list')[1].prompt, REWORK);
    why(e.sessions('list')[1].prompt);
    assert.ok(!e.inBranch('list', 'package.json'));
  });

  test('that did not install are not relied on: back at the manifest they were installed for, they are installed again', LIMITED, async () => {
    const e = await epic('codex', [{ id: 'list' }], { install: CI, checks: NEEDS_DEPS, files: { 'package.json': '{"dependencies":{"old":"*"}}\n' } });
    e.play({ list: ['manifest:newdep part net', 'manifest:old work commit report'] });
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
    assert.match(e.sessions('list')[1].prompt, SAME);
    why(e.sessions('list')[1].prompt);
    assert.deepEqual(what(e, 'list'), ['install', 'start', 'install', 'start', 'install', 'verify']);
  });

  test('are installed again after checks that failed, though no manifest has changed', LIMITED, async () => {
    const e = await epic('codex', [{ id: 'list' }], { install: CI, checks: NEEDS_DEPS, files: { 'package.json': '{}\n' } });
    e.play({ list: ['rm:node_modules/.for ok', 'ok'] });
    await e.run();
    assert.match(e.note('list'), /^stuck: verify не прошёл/);
    assert.doesNotMatch(e.note('list'), /не встали/);
    await e.ok('reject', 'list', 'почини');
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
    assert.deepEqual(what(e, 'list'), ['install', 'start', 'verify', 'install', 'start', 'verify']);
  });

  test('that the network keeps from the checks of a finished node: its result waits, no session starts', LIMITED, async () => {
    const e = await epic('codex');
    e.play({ list: ['manifest wait:go ok'] });
    const first = e.startRun();
    await e.until(() => e.order('waits').length);
    e.failInstall('list', npm.offline);
    e.release('go');
    const waiting = () => /^running: нет связи: \S/.test(e.note('list')) && e.entry('list').retry_at;
    await e.until(() => e.order('install').length >= 4 && waiting());
    await first.kill();
    const second = e.startRun();
    const tries = e.order('install').length;
    await e.until(() => e.order('install').length > tries + 1 && waiting());
    assert.equal(e.order('verify').length, 0, 'no checks without dependencies');
    e.fixInstall('list');
    await second.done;
    assert.equal(e.note('list'), 'ready: ');
    assert.equal(e.sessions('list').length, 1);
    assert.deepEqual(what(e, 'list').slice(-2), ['install', 'verify']);
  });

  test('that the network keeps from an update: the update waits, no session starts, an accepted node stays accepted', LIMITED, async () => {
    const e = await family('claude', 'manifest work commit report', { accepted: true });
    const { cost } = e.entry('add');
    e.failInstall('add', npm.offline);
    const runner = e.startRun();
    await e.until(() => e.order('install').length >= 4 && e.entry('add').retry_at);
    assert.match(e.note('add'), /^accepted: нет связи: \S/);
    assert.ok(e.entry('add').refreshing);
    e.fixInstall('add');
    await runner.done;
    assert.match(e.note('add'), /^accepted: обновлён от родителя/);
    assert.ok(!e.entry('add').refreshing);
    assert.ok(e.isAncestor('epic/p/list', 'epic/p/add'));
    assert.equal(e.sessions('add').length, 1);
    assert.equal(e.entry('add').cost, cost);
    assert.equal(e.remarks('add'), '', 'nothing for the node to fix');
  });

  test('that a manifest of the parent does not let install: the node reworks, told why', LIMITED, async () => {
    const e = await family('codex', 'manifest work commit report', { child: ['ok', 'wait:go work commit report'], install: CI, checks: NEEDS_DEPS });
    e.failInstall('add', npm.broken);
    const runner = e.startRun();
    await e.until(() => e.order('waits').length);
    const session = e.sessions('add')[1];
    assert.match(session.prompt, REWORK);
    why(session.prompt);
    assert.match(session.remarks, /· скрипт[\s\S]*verify не прошёл: .*зависимости не встали: (нет компилятора|npm error code 1)/);
    e.fixInstall('add');
    e.release('go');
    await runner.done;
    assert.match(e.note('add'), /^ready: /);
    assert.ok(e.inBranch('add', 'package.json'));
    assert.equal(e.sessions('add').length, 2);
    assert.deepEqual(what(e, 'add').slice(-3), ['start', 'install', 'verify']);
  });
});
