// The epic draft: the runner itself dies or meets another one. Whatever the moment, no second session
// comes to a worktree and no work is lost.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { git, newDir, write } from './helpers.mjs';
import { INSTALL, LIMITED, PATH, STILL_REWORK, descendants, isAlive, newEpic, pause, processes, until } from './epic-fixture.mjs';

const waits = (e) => e.until(() => e.log().some((event) => event.event === 'waits'));
const verifying = (e) => e.until(() => e.log().some((event) => event.event === 'verify'));
// The runner has taken its place and had time for a few passes.
const atWork = async (e, runner) => {
  const file = path.join(e.dir, 'run.pid');
  await e.until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim() === String(runner.pid));
  await pause(1000);
};
// A process of somebody else with this in its command line.
const bystander = (text) => spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', text], { detached: true, stdio: 'ignore' });

describe('epic: the runner is killed', { concurrency: 4 }, () => {
  test('while a session works: the next runner waits for that session', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part wait:go ok'] });
    const first = e.startRun();
    await waits(e);
    await first.kill();
    const second = e.startRun();
    await pause(600);
    assert.equal(e.status('list'), 'running');
    e.release('go');
    const res = await second.done;
    assert.equal(res.status, 0, res.out);
    assert.equal(e.note('list'), 'ready: ');
    assert.equal(e.sessions('list').length, 1);
    assert.ok(e.inBranch('list', 'src/list-0.js'));
  });

  test('and the session ends meanwhile: the next runner takes its result', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['wait:go ok'] });
    const first = e.startRun();
    await waits(e);
    await first.kill();
    e.release('go');
    await e.ended('list');
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
    assert.equal(e.sessions('list').length, 1);
  });

  test('and the session breaks meanwhile: the next runner goes on with it', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part wait:go net', 'ok'] });
    const first = e.startRun();
    await waits(e);
    await first.kill();
    e.release('go');
    await e.ended('list');
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
    const [one, two] = e.sessions('list');
    assert.equal(two.session, one.session);
    assert.ok(two.dirty.some((file) => file.includes('src/')));
  });

  test('a codex node left alone is collected and committed by the next runner', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    await e.ok('agent', 'codex');
    e.play({ list: ['part wait:go ok'] });
    const first = e.startRun();
    await waits(e);
    await first.kill();
    e.release('go');
    await e.ended('list');
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
    assert.deepEqual(e.subjects('list'), ['feat: list run 0']);
    assert.ok(e.inBranch('list', 'src/list-0.js'));
  });

  test('between booking a node and its session: the node starts once', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.hold('checkout');
    const first = e.startRun();
    await e.until(() => e.log().some((event) => event.event === 'checkout'));
    assert.equal(e.status('list'), 'running', 'booked before the long part');
    assert.ok(!e.entry('list').pid);
    await first.kill();
    e.unhold('checkout');
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
    assert.equal(e.sessions('list').length, 1);
    assert.match(e.sessions('list')[0].prompt, /^Карточка: .*card\.md/m);
  });

  test('while dependencies are being installed for codex: the node starts once', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }], { install: INSTALL });
    await e.ok('agent', 'codex');
    e.hold('install');
    const first = e.startRun();
    await e.until(() => e.log().some((event) => event.event === 'install'));
    await first.kill();
    e.unhold('install');
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
    assert.equal(e.sessions('list').length, 1);
  });

  test('while a rework is being started: it is still a rework, and the old answer does not count', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }], { install: INSTALL });
    await e.run();
    await e.ok('agent', 'codex');
    await e.ok('reject', 'list', 'поправь');
    e.hold('install');
    const first = e.startRun();
    await e.until(() => e.log().some((event) => event.event === 'install'));
    assert.ok(!fs.existsSync(path.join(e.folder('list'), 'run.json')), 'nothing of the last launch is left to read');
    await first.kill();
    e.unhold('install');
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
    const [, rework, more] = e.sessions('list');
    assert.equal(more, undefined);
    assert.equal(rework.agent, 'codex');
    assert.match(rework.prompt, STILL_REWORK);
    assert.equal(rework.report.split('\n')[0], 'ИТОГ: в работе');
    assert.deepEqual(e.subjects('list'), ['feat: list run 1', 'feat: list run 0']);
  });

  test('with the machine in the middle of a checkout: the worktree is made whole', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }], { files: { '.gitattributes': 'slow.txt filter=slow\n', 'slow.txt': 'x\n', 'zz.js': 'x\n' } });
    write(e.fake, 'smudge.sh', '[ -f "$FAKE_EPIC/hold-smudge" ] && echo "{\\"event\\":\\"smudge\\"}" >> "$FAKE_EPIC/log.jsonl"\nn=0\nwhile [ -f "$FAKE_EPIC/hold-smudge" ] && [ $n -lt 300 ]; do sleep 0.1; n=$((n + 1)); done\ncat\n');
    git(e.repo, ['config', 'filter.slow.smudge', `sh "${path.join(e.fake, 'smudge.sh')}"`]);
    git(e.repo, ['config', 'filter.slow.clean', 'cat']);
    e.hold('smudge');
    const first = e.startRun();
    await e.until(() => e.log().some((event) => event.event === 'smudge'));
    const all = descendants(first.pid);
    await first.kill();
    for (const pid of all) if (isAlive(pid)) process.kill(pid, 'SIGKILL');
    e.unhold('smudge');
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
    assert.deepEqual(e.sessions('list')[0].dirty, [], 'the session gets a whole worktree');
    for (const file of ['check.js', 'slow.txt', 'zz.js', 'src/list.js']) assert.ok(e.inBranch('list', file), file);
  });

  test('between starting a session and writing its pid: the session is found by its mark', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part wait:go ok'] });
    const first = e.startRun();
    await waits(e);
    await first.kill();
    await e.editState((state) => (state.nodes.list.pid = null));
    const second = e.startRun();
    await pause(600);
    assert.equal(e.status('list'), 'running');
    assert.equal(e.sessions('list').length, 1);
    e.release('go');
    await second.done;
    assert.equal(e.note('list'), 'ready: ');
    assert.equal(e.sessions('list').length, 1);
  });

  test('while it checks a finished node: the next runner checks it again', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.hold('verify-list');
    const first = e.startRun();
    await verifying(e);
    await first.kill();
    e.unhold('verify-list');
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
    assert.equal(e.sessions('list').length, 1);
  });

  test('together with its session: the work in the worktree goes on', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part progress wait:never', 'ok'] });
    const first = e.startRun();
    await waits(e);
    await first.kill();
    await e.crash('list');
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
    const [one, two] = e.sessions('list');
    assert.equal(two.session, one.session);
    assert.ok(e.inBranch('list', 'src/list-0.js'));
  });
});

// What the script runs for a node outlives a killed script. The next runner comes after it, not next to it.
describe('epic: what a killed runner was running goes on', { concurrency: 4 }, () => {
  test('the checks of a finished node: the next runner waits for them', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.hold('verify-list');
    const first = e.startRun();
    await verifying(e);
    const own = e.helpers('list');
    assert.ok(own.length, 'they are named after the launch');
    await first.kill();
    const second = e.startRun();
    await atWork(e, second);
    assert.deepEqual(own.filter(({ pid }) => !isAlive(pid)), [], 'waited for, not killed');
    assert.deepEqual(e.order('verify', 'verified'), ['verify']);
    assert.equal(e.status('list'), 'running');
    e.unhold('verify-list');
    const res = await second.done;
    assert.equal(res.status, 0, res.out);
    assert.equal(e.note('list'), 'ready: ');
    assert.deepEqual(e.order('verify', 'verified'), ['verify', 'verified', 'verify', 'verified'], 'the first ones were let to finish');
    assert.equal(e.sessions('list').length, 1);
  });

  test('an install: the next runner waits for it', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }], { install: INSTALL });
    await e.ok('agent', 'codex');
    e.hold('install');
    const first = e.startRun();
    await e.until(() => e.order('install').length);
    const own = e.helpers('list');
    assert.ok(own.length, 'it is named after the launch');
    await first.kill();
    const second = e.startRun();
    await atWork(e, second);
    assert.deepEqual(own.filter(({ pid }) => !isAlive(pid)), [], 'waited for, not killed');
    assert.deepEqual(e.order('install', 'start'), ['install']);
    e.unhold('install');
    const res = await second.done;
    assert.equal(res.status, 0, res.out);
    assert.equal(e.note('list'), 'ready: ');
    assert.deepEqual(e.order('install', 'installed').slice(0, 2), ['install', 'installed'], 'the first one was let to finish');
    assert.equal(e.sessions('list').length, 1);
  });

  test('a merge of the parent: the next runner waits for it', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }, { id: 'add', parents: ['list'] }]);
    await e.ok('mode', 'nonstop');
    await e.run();
    await e.ok('reject', 'list', 'поправь');
    e.hold('merge');
    const first = e.startRun();
    const { git: pid } = await e.until(() => e.log().find((event) => event.event === 'merge'));
    const own = e.helpers('add');
    assert.ok(own.length, 'it is named after the launch');
    await first.kill();
    const second = e.startRun();
    await atWork(e, second);
    assert.deepEqual(own.filter(({ pid }) => !isAlive(pid)), [], 'waited for, not killed');
    assert.equal(e.order('merge').length, 1);
    assert.ok(isAlive(pid));
    assert.equal(git(e.wt('add'), ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).status, 0, 'nobody cancelled it');
    e.unhold('merge');
    const res = await second.done;
    assert.equal(res.status, 0, res.out);
    assert.match(e.note('add'), /^ready: обновлён от родителя/);
    assert.ok(e.isAncestor('epic/p/list', 'epic/p/add'));
    assert.equal(git(e.repo, ['rev-list', '--merges', '--count', 'epic/p/add']).stdout.trim(), '1');
    assert.equal(e.sessions('add').length, 1);
    assert.equal(e.remarks('add'), '');
  });

  test('a commit of the work of codex: the next runner waits for it', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    await e.ok('agent', 'codex');
    const hook = path.join(e.repo, '.git/hooks/pre-commit');
    write(e.repo, '.git/hooks/pre-commit', '#!/bin/sh\necho "{\\"event\\":\\"commit\\"}" >> "$FAKE_EPIC/log.jsonl"\nn=0\nwhile [ -f "$FAKE_EPIC/hold-commit" ] && [ $n -lt 300 ]; do sleep 0.1; n=$((n + 1)); done\n');
    fs.chmodSync(hook, 0o755);
    e.hold('commit');
    const first = e.startRun();
    await e.until(() => e.order('commit').length);
    const own = e.helpers('list');
    assert.ok(own.length, 'it is named after the launch');
    await first.kill();
    const second = e.startRun();
    await atWork(e, second);
    assert.deepEqual(own.filter(({ pid }) => !isAlive(pid)), [], 'waited for, not killed');
    assert.equal(e.order('commit').length, 1);
    e.unhold('commit');
    const res = await second.done;
    assert.equal(res.status, 0, res.out);
    assert.equal(e.note('list'), 'ready: ');
    assert.deepEqual(e.subjects('list'), ['feat: list run 0']);
    assert.equal(git(e.wt('list'), ['status', '--porcelain']).stdout, '');
    assert.equal(e.sessions('list').length, 1);
  });

  // A detached runner, as the owner starts it, in the middle of the checks of a node, and what runs them.
  async function checking(e, id, runnerDies) {
    e.hold(`verify-${id}`);
    await e.ok('run', '--permission-mode', 'auto', '--detach');
    await e.until(() => e.log().findLast((event) => ['verify', 'verified'].includes(event.event) && event.id === id)?.event === 'verify');
    const runner = Number(fs.readFileSync(path.join(e.dir, 'run.pid'), 'utf8'));
    const own = e.helpers(id).map(({ pid }) => pid);
    assert.ok(own.length, 'they are named after the launch');
    if (runnerDies) {
      process.kill(runner, 'SIGKILL');
      await until(() => !isAlive(runner));
    }
    return { own, all: [...own, ...own.flatMap(descendants)] };
  }
  const ended = async ({ own, all }) => {
    await until(() => !own.some(isAlive), 5000);
    await until(() => !all.some(isAlive), 5000).catch(() => assert.fail('the check itself goes on'));
  };

  for (const [what, ...args] of [['a node', 'list'], ['the epic']]) {
    test(`stop of ${what} without a runner ends it`, LIMITED, async () => {
      const e = newEpic([{ id: 'list' }]);
      const checks = await checking(e, 'list', true);
      assert.match(await e.ok('stop', ...args), /результат соберёт run/);
      await ended(checks);
      e.unhold('verify-list');
      await e.ok('resume');
      await e.run();
      assert.equal(e.note('list'), 'ready: ', 'and the answer of the session is not lost');
      assert.equal(e.sessions('list').length, 1);
    });
  }

  test('stop of a node without a runner ends the checks of its update too', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }, { id: 'add', parents: ['list'] }]);
    await e.ok('mode', 'nonstop');
    await e.run();
    await e.ok('reject', 'list', 'поправь');
    const checks = await checking(e, 'add', true);
    assert.ok(e.entry('add').refreshing);
    await e.ok('stop', 'add');
    await ended(checks);
    e.unhold('verify-add');
    await e.ok('resume');
    await e.run();
    assert.match(e.note('add'), /^ready: обновлён от родителя/);
    assert.ok(e.isAncestor('epic/p/list', 'epic/p/add'));
  });

  test('stop next to a living runner leaves it to that runner', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    const { all } = await checking(e, 'list', false);
    assert.match(await e.quick('stop', 'list'), /результат соберёт run/);
    await pause(300);
    assert.deepEqual(all.filter((pid) => !isAlive(pid)), []);
    e.unhold('verify-list');
    await e.until(() => e.status('list') !== 'running');
    assert.equal(e.note('list'), 'ready: ');
    assert.deepEqual(e.order('verify', 'verified'), ['verify', 'verified']);
  });

  test('a killed install leaves nothing of its own in the commit', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }], { install: INSTALL });
    await e.ok('agent', 'codex');
    e.hold('install');
    const first = e.startRun();
    await e.until(() => e.order('install').length && fs.existsSync(path.join(e.wt('list'), 'node_modules/dep/index.js')));
    const all = descendants(first.pid);
    await first.kill();
    for (const pid of all) if (isAlive(pid)) process.kill(pid, 'SIGKILL');
    e.unhold('install');
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
    assert.deepEqual(e.order('install', 'installed', 'start'), ['install', 'install', 'installed', 'start']);
    assert.ok(e.inBranch('list', 'src/list.js'));
    for (const made of ['package-lock.json', 'node_modules/dep/index.js']) assert.ok(!e.inBranch('list', made), made);
  });
});

describe('epic: who is alive', { concurrency: 4 }, () => {
  test('a process that only mentions the launch is not its session: the node is collected', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['wait:go ok'] });
    const runner = e.startRun();
    await waits(e);
    const [{ mark }] = e.sessions('list');
    const other = bystander(`cat > /tmp/${mark}.txt <<${mark}`);
    e.release('go');
    await e.until(() => e.status('list') === 'ready');
    await runner.done;
    assert.ok(isAlive(other.pid));
    other.kill('SIGKILL');
  });

  test('a process that only mentions the launch is not its session: stop leaves it alone', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part wait:never'] });
    const runner = e.startRun();
    await waits(e);
    const [{ mark, pid }] = e.sessions('list');
    const other = bystander(`cat > /tmp/${mark}.txt <<${mark}`);
    await e.quick('stop', 'list');
    await until(() => !isAlive(pid), 5000);
    await runner.done;
    assert.equal(e.note('list'), 'interrupted: остановлен владельцем');
    assert.ok(isAlive(other.pid));
    other.kill('SIGKILL');
  });

  test('a failure of the script after the session has started leaves the node to its session', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['wait:go ok'] });
    e.throwSpawn();
    const runner = e.startRun(e.aroundSpawn());
    await waits(e);
    await e.until(() => !fs.existsSync(path.join(e.fake, 'throw-spawn')));
    await pause(800);
    assert.equal(e.note('list'), 'running: ');
    e.release('go');
    const res = await runner.done;
    assert.equal(res.status, 0, res.out);
    assert.equal(e.note('list'), 'ready: ');
    assert.equal(e.sessions('list').length, 1);
  });

  test('a result is written only to the launch it came from', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.hold('verify-list');
    const runner = e.startRun();
    await verifying(e);
    const run = crypto.randomUUID();
    const session = bystander(`Запуск: ${run}`); // another session has come to the node meanwhile
    await e.editState((state) => Object.assign(state.nodes.list, { run, pid: session.pid }));
    e.unhold('verify-list');
    await e.until(() => e.order('verified').length);
    await pause(800);
    assert.deepEqual([e.status('list'), e.entry('list').run], ['running', run]);
    session.kill('SIGKILL');
    await runner.done;
    assert.equal(e.note('list'), 'ready: ');
  });

  test('the codex wrapper dies, the agent works on: no second session', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    await e.ok('agent', 'codex');
    e.play({ list: ['part wait:go ok'] });
    const runner = e.startRun();
    await waits(e);
    const [session] = e.sessions('list');
    const wrapper = processes().find(({ pid, command }) => pid !== session.pid && command.includes(session.mark) && command.includes('/codex exec '));
    assert.ok(wrapper, 'the wrapper is another process');
    process.kill(wrapper.pid, 'SIGKILL');
    await until(() => !isAlive(wrapper.pid));
    await pause(600);
    assert.equal(e.status('list'), 'running');
    e.release('go');
    await runner.done;
    assert.equal(e.note('list'), 'ready: ');
    assert.equal(e.sessions('list').length, 1);
  });

  test('without ps a session is followed by its pid', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part wait:go ok'] });
    const noPs = newDir('no-ps');
    fs.writeFileSync(path.join(noPs, 'ps'), '#!/bin/sh\necho "ps: Operation not permitted" >&2\nexit 1\n', { mode: 0o755 });
    const env = { PATH: `${noPs}${path.delimiter}${PATH}` };
    const first = e.startRun(env);
    await waits(e);
    await first.kill();
    const second = e.startRun(env);
    await pause(600);
    assert.equal(e.status('list'), 'running');
    e.release('go');
    const res = await second.done;
    assert.equal(res.status, 0, res.out);
    assert.equal(e.note('list'), 'ready: ');
    assert.equal(e.sessions('list').length, 1);
  });

  test('a pid someone else took is neither a runner nor a session', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    fs.writeFileSync(path.join(e.dir, 'run.pid'), String(process.pid));
    assert.match(await e.ok('status'), /скрипт не идёт/);
    const run = '00000000-1111-4222-8333-444444444444';
    const session = { agent: 'claude', id: '00000000-1111-4222-8333-555555555555', home: null };
    await e.editState((state) => Object.assign(state, { mode: 'stop', hold: null, agent: { name: 'claude', home: null }, limits: {}, nodes: { list: { status: 'running', pid: process.pid, run, session, agent: 'claude', home: null } } }));
    assert.match(await e.ok('stop', 'list'), /результат соберёт run/);
    await e.ok('resume', 'list');
    await e.run();
    assert.equal(e.note('list'), 'ready: ', 'whatever the dead session was, the work goes on');
    assert.ok(e.log().some((event) => event.event === 'unknown' && event.resume === session.id));
  });
});

describe('epic: one runner', { concurrency: 4 }, () => {
  test('of two runners started at once one works', LIMITED, async () => {
    for (let round = 0; round < 3; round += 1) {
      const e = newEpic([{ id: 'list' }]);
      e.play({ list: ['wait:go ok'] });
      const both = [e.startRun(), e.startRun()];
      const other = await Promise.race(both.map((runner) => runner.done));
      assert.equal(other.status, 0, other.out);
      assert.match(other.out, /скрипт уже идёт/);
      await e.started('list');
      e.release('go');
      await Promise.all(both.map((runner) => runner.done));
      assert.equal(e.note('list'), 'ready: ');
      assert.equal(e.sessions('list').length, 1);
    }
  });

  test('of two detached runners started at once one works', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['wait:go ok'] });
    const args = ['run', e.dir, '--permission-mode', 'auto', '--detach'];
    const both = await Promise.all([e.epic(args), e.epic(args)]);
    assert.deepEqual(both.map(({ out }) => /скрипт запущен в фоне/.test(out)).sort(), [false, true], both.map(({ out }) => out).join('\n'));
    assert.deepEqual(both.map(({ out }) => /скрипт уже идёт/.test(out)).sort(), [false, true]);
    await e.started('list');
    e.release('go');
    await e.until(() => e.status('list') === 'ready' && !fs.existsSync(path.join(e.dir, 'run.pid')));
    assert.equal(e.sessions('list').length, 1);
  });

  test('a runner that leaves removes only its own run.pid', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['wait:go ok'] });
    const runner = e.startRun();
    await waits(e);
    const file = path.join(e.dir, 'run.pid');
    const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', 'epic.mjs', e.dir], { stdio: 'ignore' });
    fs.writeFileSync(file, String(other.pid));
    e.release('go');
    await runner.done;
    assert.equal(fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim(), String(other.pid));
    other.kill('SIGKILL');
  });

  test('a runner that has nothing left to do leaves no run.pid', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    await e.run();
    assert.ok(!fs.existsSync(path.join(e.dir, 'run.pid')));
  });

  test('a runner about to leave stays when a command has given it work', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part limit', 'ok'] });
    const runner = e.startRun();
    await e.until(() => e.status('list') === 'queued');
    const lock = await e.holdLock();
    lock.write((state) => (state.hold = 'pause')); // a pause: the runner sees nothing left to do and wants to leave
    await pause(1500);
    lock.write((state) => Object.assign(state, { hold: null, limits: {} })); // and a resume that came to the lock first
    lock.release();
    const res = await runner.done;
    assert.equal(res.status, 0, res.out);
    assert.equal(e.note('list'), 'ready: ');
    assert.equal(e.sessions('list').length, 2);
  });
});

describe('epic: the permission mode', { concurrency: 4 }, () => {
  const modeOf = (session) => session.args[session.args.indexOf('--permission-mode') + 1];

  test('every run needs one, for codex too: what is written in the state does not count', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    const without = async () => {
      for (const args of [[], ['--detach'], ['--permission-mode'], ['--permission-mode', '--detach']]) assert.match(await e.refused('run', ...args), /нужен --permission-mode/);
    };
    await e.ok('agent', 'codex');
    await without();
    await e.ok('agent', 'claude');
    await e.ok('run', '--permission-mode', 'acceptEdits');
    assert.ok(!('permission_mode' in e.readState()));
    assert.match(await e.ok('reject', 'list', 'поправь'), /--permission-mode <как у тебя> --detach/);
    assert.match(await e.ok('status'), /--permission-mode <как у тебя> --detach/);
    await e.editState((state) => (state.permission_mode = 'bypassPermissions')); // a session of a node can write here
    await without();
    await e.ok('run', '--permission-mode', 'auto');
    assert.deepEqual(e.sessions('list').map(modeOf), ['acceptEdits', 'auto']);
  });

  test('only the modes of claude are known', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    for (const args of [['yolo'], ['yolo', '--detach'], ['accept-edits'], ['AUTO']]) assert.match(await e.refused('run', '--permission-mode', ...args), /permission-mode/, args[0]);
    assert.equal(e.sessions().length, 0);
    await e.ok('pause');
    for (const mode of ['default', 'acceptEdits', 'auto', 'dontAsk', 'plan', 'bypassPermissions']) await e.ok('run', '--permission-mode', mode);
  });
});

describe('epic: the lock of the state', { concurrency: 4 }, () => {
  const plant = (e, pid, age = 0) => {
    write(e.lock, 'pid', String(pid));
    const since = new Date(Date.now() - age);
    fs.utimesSync(e.lock, since, since);
  };
  const locks = (e) => fs.readdirSync(e.dir).filter((name) => name.startsWith('.state-lock'));

  test('of a dead process is taken over at once', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    plant(e, spawnSync(process.execPath, ['-e', '']).pid);
    await e.quick('mode', 'nonstop');
    assert.equal(e.readState().mode, 'nonstop');
    assert.deepEqual(locks(e), []);
  });

  test('of a living process that has kept it too long is taken over', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    plant(e, process.pid, 60000);
    await e.quick('mode', 'nonstop');
    assert.equal(e.readState().mode, 'nonstop');
    assert.deepEqual(locks(e), []);
  });

  test('of a living process is waited for', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    plant(e, process.pid);
    const command = e.start(['mode', e.dir, 'nonstop']);
    let over = false;
    command.done.then(() => (over = true));
    await pause(2000);
    assert.ok(!over);
    assert.ok(!fs.existsSync(path.join(e.dir, 'state.json')));
    assert.equal(fs.readFileSync(path.join(e.lock, 'pid'), 'utf8'), String(process.pid), 'and not taken away meanwhile');
    fs.rmSync(e.lock, { recursive: true });
    assert.equal((await command.done).status, 0);
    assert.equal(e.readState().mode, 'nonstop');
    assert.deepEqual(locks(e), []);
  });
});
