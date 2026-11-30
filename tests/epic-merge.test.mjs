// The epic draft: a parent changed, and its child gets a merge to finish. Nobody takes the begun merge
// away, and the script believes the files and git, not the report.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { git } from './helpers.mjs';
import { LIMITED, OTHER, REWORK, STILL_REWORK, isAlive, newEpic, until } from './epic-fixture.mjs';

const waits = (e, count = 1) => e.until(() => e.log().filter((event) => event.event === 'waits').length >= count);
const SHARED = 'shared work commit report';

// A parent and its child that both edit shared.js, the parent just sent back to rework.
async function conflict(child, { agent, parent = SHARED, first = SHARED, nodes = [], ...plan } = {}) {
  const e = newEpic([{ id: 'list' }, { id: 'add', parents: ['list'] }, ...nodes], plan);
  await e.ok('mode', 'nonstop');
  if (agent) await e.ok('agent', agent);
  e.play({ list: ['ok', parent, parent], add: [first, ...[child].flat()], edit: [first, 'ok'] });
  await e.run();
  assert.equal(e.note('add'), 'ready: ');
  await e.ok('reject', 'list', 'общий', 'файл');
  return e;
}
const parentsOf = (e, id) => git(e.repo, ['log', '-1', '--format=%P', `epic/p/${id}`]).stdout.trim().split(' ').length;

describe('epic: a conflict with a reworked parent', { concurrency: 4 }, () => {
  test('claude finds the merge begun, resolves and commits it', LIMITED, async () => {
    const e = await conflict('wait:go resolve work commit report');
    const runner = e.startRun();
    await waits(e);
    const list = git(e.repo, ['rev-parse', 'epic/p/list']).stdout.trim();
    assert.deepEqual(e.entry('add').merging, { sha: list, files: ['shared.js'] });
    const session = e.sessions('add')[1];
    assert.ok(session.merging, 'MERGE_HEAD is there');
    assert.deepEqual(session.markers, ['shared.js']);
    assert.match(session.prompt, REWORK);
    assert.match(session.remarks, /· скрипт\n[\s\S]*shared\.js/);
    assert.equal(session.report.split('\n')[0], 'ИТОГ: в работе');
    e.release('go');
    await runner.done;

    assert.match(e.note('add'), /^ready: /);
    assert.ok(e.isAncestor('epic/p/list', 'epic/p/add'));
    assert.match(e.fileIn('add', 'shared.js'), /add-0[\s\S]*list-1|list-1[\s\S]*add-0/, 'both sides');
    assert.ok(!e.entry('add').merging);
    assert.equal(parentsOf(e, 'add'), 2);
  });

  test('codex resolves the files, the script finishes the merge', LIMITED, async () => {
    const e = await conflict('resolve work commit report', { agent: 'codex' });
    await e.run();
    const session = e.sessions('add')[1];
    assert.equal(session.agent, 'codex');
    assert.ok(session.merging);
    assert.match(e.note('add'), /^ready: /);
    assert.ok(e.isAncestor('epic/p/list', 'epic/p/add'));
    assert.equal(parentsOf(e, 'add'), 2, 'a merge, not a plain commit');
    assert.doesNotMatch(e.fileIn('add', 'shared.js'), /^[<=>]{7}/m);
    assert.ok(e.inBranch('add', 'src/add.js'));
    assert.equal(git(e.wt('add'), ['status', '--porcelain']).stdout, '');
    assert.ok(!e.entry('add').merging);
  });

  test('claude that only edits the files gets the same help', LIMITED, async () => {
    const e = await conflict('resolve report');
    await e.run();
    assert.match(e.note('add'), /^ready: /);
    assert.equal(parentsOf(e, 'add'), 2);
    assert.ok(e.isAncestor('epic/p/list', 'epic/p/add'));
  });

  test('committed markers are not a resolved conflict', LIMITED, async () => {
    const e = await conflict('work commit report');
    await e.run();
    assert.equal(e.note('add'), 'stuck: конфликт не разрешён: shared.js');
  });

  test('markers left in the files are not a resolved conflict', LIMITED, async () => {
    const e = await conflict('work report', { agent: 'codex' });
    await e.run();
    assert.equal(e.note('add'), 'stuck: конфликт не разрешён: shared.js');
    assert.ok(fs.existsSync(path.join(e.wt('add'), '.git')));
    assert.equal(git(e.wt('add'), ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).status, 0, 'the merge is still there to finish');
  });

  test('a node that left its conflict can be sent back to it', LIMITED, async () => {
    const e = await conflict(['work commit report', 'resolve commit report']);
    await e.run();
    assert.match(e.note('add'), /^stuck: конфликт не разрешён/);
    await e.ok('reject', 'add', 'убери', 'маркеры');
    await e.run();
    assert.match(e.note('add'), /^ready: /);
  });

  test('a merge the node cancelled is not taken for done', LIMITED, async () => {
    const e = await conflict('abort work commit report');
    await e.run();
    assert.match(e.note('add'), /^stuck: узел не влил обновлённого родителя/);
  });

  test('a file name git would quote is named as it is', LIMITED, async () => {
    const step = 'put:общий_файл.js=a commit report';
    const e = await conflict('work commit report', { parent: step, first: step });
    await e.run();
    assert.equal(e.note('add'), 'stuck: конфликт не разрешён: общий файл.js');
    assert.deepEqual(e.sessions('add')[1].markers, ['общий файл.js']);
  });

  test('conflicts without markers are named apart', LIMITED, async () => {
    const parent = 'put:both.js=parent rm:gone.js binary:logo.bin commit report';
    const first = 'put:both.js=child put:gone.js=child binary:logo.bin commit report';
    const e = await conflict('resolve wait:go commit report', { parent, first, files: { 'gone.js': 'base\n' } });
    const runner = e.startRun();
    await waits(e);
    const remark = e.remarks('add');
    for (const file of ['both.js', 'gone.js', 'logo.bin']) assert.equal(remark.split(file).length, 2, `${file} назван один раз:\n${remark}`);
    const [near, far] = ['both.js', 'gone.js'].map((file) => remark.indexOf(file)).sort((one, two) => one - two);
    assert.match(remark.slice(near, far), /маркер|бинарн|удал/i, 'and why they are apart');
    e.release('go');
    await runner.done;
    assert.match(e.note('add'), /^ready: /, 'what git took for resolved is committed');
  });

  test('a session that breaks off leaves the merge and what it resolved', LIMITED, async () => {
    const e = await conflict(['resolve crash', 'report']);
    await e.run();
    assert.match(e.note('add'), /^ready: /);
    const [, broken, next] = e.sessions('add');
    assert.ok(next.merging);
    assert.deepEqual([broken.markers, next.markers], [['shared.js'], []]);
    assert.ok(e.isAncestor('epic/p/list', 'epic/p/add'));
    assert.equal(parentsOf(e, 'add'), 2);
  });

  test('a runner and a session that die leave the merge to the other agent', LIMITED, async () => {
    const e = await conflict(['resolve wait:never', 'report']);
    const runner = e.startRun();
    await waits(e);
    await runner.kill();
    await e.crash('add');
    await e.ok('agent', 'codex');
    await e.run();
    const next = e.sessions('add')[2];
    assert.equal(next.agent, 'codex');
    assert.match(next.prompt, OTHER);
    assert.match(next.prompt, STILL_REWORK);
    assert.match(next.prompt, /^Замечания: .*remarks\.md/m);
    assert.ok(next.merging);
    assert.match(next.handoff, /нача(т|л)\S* слияни|слияни\S* нача(т|л)/i);
    assert.match(next.handoff, /shared\.js/);
    assert.match(next.handoff, /remarks\.md|замечани/i);
    assert.match(e.note('add'), /^ready: /);
    assert.equal(parentsOf(e, 'add'), 2);
  });

  test('stopped in the middle of a merge, the node goes on with it', LIMITED, async () => {
    const e = await conflict(['resolve wait:never', 'report']);
    const runner = e.startRun();
    await waits(e);
    const { pid } = e.sessions('add')[1];
    await e.ok('stop', 'add');
    await until(() => !isAlive(pid), 5000);
    await runner.done;
    assert.equal(git(e.wt('add'), ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).status, 0);
    await e.ok('resume', 'add');
    await e.run();
    assert.match(e.note('add'), /^ready: /);
    assert.equal(parentsOf(e, 'add'), 2);
  });

  test('a parent that changes again is a conflict again, as many times as it takes', LIMITED, async () => {
    const e = await conflict(['wait:go resolve commit report', 'resolve commit report']);
    const runner = e.startRun();
    await waits(e);
    await e.ok('reject', 'list', 'ещё', 'раз');
    await e.until(() => e.sessions('list').length === 3);
    await e.until(() => e.status('list') === 'ready');
    e.release('go');
    await runner.done;
    assert.match(e.note('add'), /^ready: /);
    assert.equal(e.sessions('add').length, 3);
    assert.ok(e.sessions('add')[2].merging);
    assert.ok(e.isAncestor('epic/p/list', 'epic/p/add'));
    assert.match(e.fileIn('add', 'shared.js'), /list-2/);
  });

  test('a failed check after a clean update is a rework with its own report', LIMITED, async () => {
    const e = await conflict('wait:go rm:B commit report', { parent: 'put:A=a commit report', first: 'put:B=b commit report' });
    const runner = e.startRun();
    await waits(e);
    const session = e.sessions('add')[1];
    assert.match(session.prompt, REWORK);
    assert.match(session.remarks, /· скрипт\n[\s\S]*verify не прошёл/);
    assert.equal(session.report.split('\n')[0], 'ИТОГ: в работе');
    assert.ok(!session.merging, 'the merge itself went through');
    e.release('go');
    await runner.done;
    assert.match(e.note('add'), /^ready: /);
  });

  test('an update that throws stops its node, the rest goes on', LIMITED, async () => {
    const e = await conflict('ok', { nodes: [{ id: 'calm', parents: ['list'] }] });
    fs.mkdirSync(path.join(e.folder('add'), 'remarks.md')); // the remark about the conflict has nowhere to go
    await e.run();
    assert.equal(e.status('add'), 'stuck');
    assert.ok(e.entry('add').note);
    assert.equal(e.status('calm'), 'ready');
    assert.ok(e.isAncestor('epic/p/list', 'epic/p/calm'));
  });
});

describe('epic: index.lock left by a dead process', { concurrency: 4 }, () => {
  const lockOf = (e, id) => path.join(git(e.wt(id), ['rev-parse', '--absolute-git-dir']).stdout.trim(), 'index.lock');

  test('of a killed session does not stop the next one', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part lock wait:never', 'ok'] });
    const runner = e.startRun();
    await waits(e);
    await e.crash('list');
    await runner.done;
    assert.equal(e.note('list'), 'ready: ');
    assert.ok(e.inBranch('list', 'src/list-0.js'));
  });

  test('that appeared between two sessions does not stop the next one', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part limit', 'ok'] });
    const runner = e.startRun();
    await e.until(() => e.status('list') === 'queued');
    fs.writeFileSync(lockOf(e, 'list'), '');
    await e.limitPasses();
    await runner.done;
    assert.equal(e.note('list'), 'ready: ');
    assert.equal(e.sessions('list').length, 2, 'it could commit');
    assert.ok(e.inBranch('list', 'src/list-0.js'));
  });

  test('of a killed claude does not stop the commit the script makes for codex', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['part lock wait:never', 'ok'] });
    const runner = e.startRun();
    await waits(e);
    await runner.kill();
    await e.crash('list');
    await e.ok('agent', 'codex');
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
    assert.deepEqual(e.subjects('list'), ['feat: list run 1']);
  });

  test('of a session that answered does not stop the collection', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    e.play({ list: ['work commit report lock answer'] });
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
    assert.ok(!fs.existsSync(lockOf(e, 'list')));
  });

  test('does not turn an update into a conflict', LIMITED, async () => {
    const e = await conflict('ok', { parent: 'ok', first: 'ok' });
    fs.writeFileSync(lockOf(e, 'add'), '');
    await e.run();
    assert.doesNotMatch(e.remarks('add'), /скрипт/, 'no conflict, no remark');
    assert.equal(e.sessions('add').length, 1);
    if (e.status('add') === 'stuck') assert.match(e.entry('add').note, /index\.lock/);
    else assert.ok(e.isAncestor('epic/p/list', 'epic/p/add'), e.note('add'));
  });

  for (const left of ['a half-made merge', 'a half-made merge and its lock']) {
    test(`${left} of a killed runner is cancelled and made again`, LIMITED, async () => {
      const e = await conflict('ok', { parent: 'ok', first: 'ok' });
      e.hold('merge');
      const runner = e.startRun();
      const { git: pid } = await e.until(() => e.log().find((event) => event.event === 'merge'));
      assert.ok(e.entry('add').refreshing);
      await runner.kill();
      process.kill(pid, 'SIGKILL');
      await until(() => !isAlive(pid));
      e.unhold('merge');
      assert.equal(git(e.wt('add'), ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).status, 0);
      if (left.includes('lock')) fs.writeFileSync(lockOf(e, 'add'), '');
      await e.run();
      assert.match(e.note('add'), /^ready: обновлён от родителя/);
      assert.ok(e.isAncestor('epic/p/list', 'epic/p/add'));
      assert.equal(e.sessions('add').length, 1, 'a clean update needs no session');
      assert.equal(e.remarks('add'), '');
    });
  }
});
