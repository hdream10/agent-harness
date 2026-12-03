// The epic: dependencies. The sandbox of Codex has no network, so the script installs for it, and
// again when the manifest or a lock file changes; what it has put in place it keeps up for the checks.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import { newDir } from './helpers.mjs';
import { install as npm } from './epic-answers.mjs';
import { CI, INSTALL, LIMITED, NEEDS_DEPS, REWORK, SAME, newEpic } from './epic-fixture.mjs';

describe('epic: dependencies', { concurrency: 4 }, () => {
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
    assert.match(what, /^(нет компилятора|npm error code 1$|.*ECONNREFUSED)/);
    return log;
  };

  test('are installed before a new codex session, are not committed and not installed again while no manifest and no lock file has changed', LIMITED, async () => {
    const e = await epic('codex');
    e.play({ list: ['put:yarn.lock.md=x put:tsconfig.json=x part net', 'part net', 'ok'] });
    await e.run();
    await e.goOn();
    await e.ok('agent', 'codex', '--home', newDir('codex-own'));
    await e.goOn();
    assert.equal(e.note('list'), 'ready: ');
    assert.deepEqual(e.sessions('list').map(({ resumed }) => resumed), [false, true, false]);
    assert.deepEqual(what(e, 'list'), ['install', 'start', 'start', 'start', 'verify']);
    assert.equal(fs.realpathSync(e.log().find((event) => event.event === 'install').cwd), fs.realpathSync(e.wt('list')));
    assert.ok(e.inBranch('list', 'src/list.js'));
    for (const made of ['package-lock.json', 'node_modules/dep/index.js']) assert.ok(!e.inBranch('list', made), made);
  });

  test('are installed again when the manifest or a lock file changes', LIMITED, async () => {
    const files = ['package.json', 'package-lock.json', 'yarn.lock', 'bun.lockb'];
    const ids = files.map((_, n) => `n${n}`);
    const e = await epic('codex', [{ id: 'root' }, ...ids.map((id) => ({ id, parents: ['root'] }))], { parallel: 4 });
    e.play(Object.fromEntries(files.map((name, n) => [ids[n], [`${name === 'package.json' ? 'manifest' : `put:${name}=changed`} part net`, 'ok']])));
    await e.run();
    await e.goOn();
    files.forEach((name, n) => {
      assert.equal(e.note(ids[n]), 'ready: ', name);
      assert.ok(e.sessions(ids[n])[1].resumed, name);
      assert.deepEqual(what(e, ids[n]), ['install', 'start', 'install', 'start', 'verify'], name);
    });
  });

  test('claude installs its own, changed or not', LIMITED, async () => {
    const e = await epic('claude');
    e.play({ list: ['manifest ok'] });
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
    assert.deepEqual(what(e, 'list'), ['start', 'verify']);
  });

  test('that codex was given are kept up for the checks of claude', LIMITED, async () => {
    const e = await epic('codex');
    e.play({ list: ['part net', 'manifest part commit:own report'] });
    await e.run();
    await e.ok('agent', 'claude');
    await e.goOn();
    assert.equal(e.note('list'), 'ready: ');
    assert.deepEqual(e.sessions('list').map((event) => event.agent), ['codex', 'claude']);
    assert.deepEqual(e.sessions('list').map((event) => event.background), ['on', 'off'], 'claude runs its roles in the foreground');
    assert.deepEqual(what(e, 'list'), ['install', 'start', 'start', 'install', 'verify']);
  });

  test('a manifest that came from the parent is installed before the checks, an update without one installs nothing', LIMITED, async () => {
    const e = await family('claude', 'manifest work commit report');
    await e.run();
    assert.match(e.note('add'), /^ready: обновлён от родителя/);
    assert.ok(e.inBranch('add', 'package.json'));
    const before = ['start', 'verify', 'install', 'verify'];
    assert.deepEqual(what(e, 'add'), before);
    const at = e.log().findLast((event) => event.event === 'install');
    assert.equal(fs.realpathSync(at.cwd), fs.realpathSync(e.wt('add')));
    assert.ok(!e.inBranch('add', 'package-lock.json'));
    await e.ok('reject', 'list', 'ещё');
    await e.run();
    assert.match(e.note('add'), /^ready: обновлён от родителя/);
    assert.deepEqual(what(e, 'add'), [...before, 'verify']);
  });

  for (const agent of ['claude', 'codex']) {
    test(`${agent}: a manifest that came with a conflict is installed before the checks of the node`, LIMITED, async () => {
      const first = agent === 'claude' ? [] : ['install'];
      const e = await family(agent, 'manifest shared work commit report', { child: ['shared work commit report', 'resolve work commit:own report'] });
      await e.run();
      assert.match(e.note('add'), /^ready: /);
      assert.ok(e.sessions('add')[1].merging);
      assert.ok(e.inBranch('add', 'package.json'));
      // Codex gets them before its session: it cannot install.
      assert.deepEqual(what(e, 'add'), [...first, 'start', 'verify', ...first, 'start', ...(first.length ? [] : ['install']), 'verify']);
    });
  }

  test('that do not install do not stop the node: the session starts and is told why, the next launch tries again', LIMITED, async () => {
    const e = await epic('codex', [{ id: 'list' }], { install: INSTALL.replace('say install\n', 'say install\necho x >> leftover.txt\n') });
    e.play({ list: ['part net', 'part net', 'ok'] });
    e.failInstall('list', npm.offline);
    await e.run();
    e.failInstall('list', npm.broken);
    await e.goOn();
    const [first, ...next] = e.sessions('list');
    assert.equal(next.length, 1);
    why(first.prompt.includes('handoff.md') ? `${first.prompt}\n${first.handoff}` : first.prompt);
    for (const session of next) {
      assert.match(session.prompt, SAME);
      why(session.prompt);
      assert.match(fs.readFileSync(why(session.handoff), 'utf8'), /нет компилятора[\s\S]*npm error code 1/);
    }
    e.fixInstall('list');
    await e.goOn();
    assert.equal(e.note('list'), 'ready: ');
    const last = e.sessions('list')[2];
    assert.doesNotMatch(`${last.prompt}\n${last.handoff}`, /не встали/, 'they have installed');
    assert.deepEqual(what(e, 'list').slice(0, 6), ['install', 'start', 'install', 'start', 'install', 'start']);
    assert.ok(!e.inBranch('list', 'leftover.txt'));
  });

  test('that codex asked for and cannot get: the checks say so, and a rework takes the request back', LIMITED, async () => {
    const e = await epic('codex', [{ id: 'list' }], { install: CI, checks: NEEDS_DEPS });
    e.play({ list: ['manifest:newdep work commit report', 'rm:package.json work commit report'] });
    await e.run();
    assert.match(e.note('list'), /^stuck: verify не прошёл: .*; зависимости не встали: (нет компилятора|npm error code 1)/);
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
    await e.goOn();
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

  test('that do not install do not keep an update from the checks: they pass, and an accepted node stays accepted', LIMITED, async () => {
    const e = await family('claude', 'manifest work commit report', { accepted: true });
    e.failInstall('add', npm.offline);
    await e.run();
    assert.match(e.note('add'), /^accepted: обновлён от родителя/);
    assert.ok(e.isAncestor('epic/p/list', 'epic/p/add'));
    assert.deepEqual(what(e, 'add'), ['start', 'verify', 'install', 'verify']);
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
