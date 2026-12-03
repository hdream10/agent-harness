// The epic: smaller first nodes, where the architecture is set, and a node split by the owner's word.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { write } from './helpers.mjs';
import { LIMITED, newEpic, task } from './epic-fixture.mjs';

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const plan = (e) => JSON.parse(fs.readFileSync(path.join(e.dir, 'plan.json'), 'utf8'));
const setState = (e, nodes) => write(e.dir, 'state.json', json({ nodes }));

// New nodes as the planner leaves them before a split: a card, a task and split.json.
function propose(e, id, parts, { cards = parts.map((part) => part.id) } = {}) {
  const card = fs.readFileSync(path.join(e.dir, 'nodes', id, 'card.md'), 'utf8');
  for (const one of cards) {
    write(e.dir, `nodes/${one}/card.md`, card);
    write(e.dir, `nodes/${one}/task.md`, task(400, { title: `Срез ${one}` }));
  }
  write(e.dir, `nodes/${id}/split.json`, json(parts));
}

describe('epic: first nodes and splits', { concurrency: 4 }, () => {
  test('the first three nodes have a ceiling of their own', LIMITED, async () => {
    const tree = [{ id: 'root' }, { id: 'a', parents: ['root'] }, { id: 'b', parents: ['root'] }, { id: 'c', parents: ['a'] }];
    const e = newEpic(tree.map((node) => ({ ...node, estimate: 2000 })));
    const out = await e.refused('check');
    for (const id of ['root', 'a', 'b']) assert.match(out, new RegExp(`узел ${id}: оценка 2000 выше потолка 1500 \\(у первых 3 узлов: на них владелец проверяет архитектуру\\)`));
    assert.doesNotMatch(out, /узел c:/);

    const loose = newEpic(tree.map((node) => ({ ...node, estimate: 2000 })), { first_nodes: 0 });
    assert.match(await loose.ok('check'), /план в порядке/);
    assert.match(await loose.ok('status'), /потолок 4000, у первых 0 — 1500/);

    const wrong = newEpic([{ id: 'one' }], { first_nodes: -1, first_max_lines: 0 });
    assert.match(await wrong.refused('check'), /first_max_lines — целое больше нуля[\s\S]*first_nodes — целое, ноль или больше/);
  });

  test('a node becomes the nodes of its split.json, in its place in the tree', LIMITED, async () => {
    const e = newEpic([{ id: 'root' }, { id: 'big', parents: ['root'] }, { id: 'next', parents: ['big', 'root'] }, { id: 'side', parents: ['root'] }]);
    setState(e, { root: { status: 'accepted' }, big: { status: 'ready', run: 'r1' } });
    propose(e, 'big', [
      { id: 'big-api', title: 'api', estimate: 100 },
      { id: 'big-ui', title: 'ui', estimate: 100, parents: ['big-api'] },
      { id: 'big-docs', title: 'docs', estimate: 100, parents: ['big-api'] },
    ]);
    const out = await e.ok('split', 'big');
    assert.match(out, /узел big разбит на big-api, big-ui, big-docs\. Черновик — ветка epic\/p\/big в worktrees\/big/);
    const after = plan(e);
    const by = Object.fromEntries(after.nodes.map((node) => [node.id, node]));
    assert.deepEqual(after.nodes.map((node) => node.id), ['root', 'big-api', 'big-ui', 'big-docs', 'next', 'side']);
    assert.deepEqual(by['big-api'].parents, ['root']);
    assert.deepEqual(by.next.parents, ['big-ui', 'big-docs', 'root']);
    assert.deepEqual(by.side.parents, ['root']);
    assert.deepEqual(after.split, [{ id: 'big', into: ['big-api', 'big-ui', 'big-docs'], branch: 'epic/p/big' }]);
    assert.deepEqual(e.statuses(), { root: 'accepted' });
    assert.match(await e.ok('check'), /план в порядке/);
  });

  test('what keeps a node from being split', LIMITED, async () => {
    const e = newEpic([{ id: 'root' }, { id: 'big', parents: ['root'] }, { id: 'kid', parents: ['big'] }]);
    assert.match(await e.refused('split', 'big'), /нет nodes\/big\/split\.json: сначала новые узлы по разделу «Разбиение узла»/);
    assert.match(await e.refused('split', 'ghost'), /в плане нет узла ghost/);
    write(e.dir, 'nodes/big/split.json', '{ broken');
    assert.match(await e.refused('split', 'big'), /nodes\/big\/split\.json: /);
    write(e.dir, 'nodes/big/split.json', json([{ id: 'only' }]));
    assert.match(await e.refused('split', 'big'), /нужен список хотя бы из двух узлов с id/);
    write(e.dir, 'nodes/big/split.json', json({ id: 'x' }));
    assert.match(await e.refused('split', 'big'), /нужен список хотя бы из двух узлов с id/);
    write(e.dir, 'nodes/big/split.json', json([{ id: 'kid' }, { id: 'new' }]));
    assert.match(await e.refused('split', 'big'), /такие узлы в плане уже есть: kid/);

    propose(e, 'big', [{ id: 'one', estimate: 100 }, { id: 'two', estimate: 100, parents: ['one'] }]);
    for (const [status, said] of [
      ['running', /узел big в работе: разбить можно узел не в работе и не принятый\. Сначала stop big/],
      ['accepted', /узел big принят: разбить можно/],
    ]) {
      setState(e, { big: { status } });
      assert.match(await e.refused('split', 'big'), said);
    }
    setState(e, { big: { status: 'ready', refreshing: true } });
    assert.match(await e.refused('split', 'big'), /узел big обновляется от родителя/);
    setState(e, { big: { status: 'ready' }, kid: { status: 'running', run: 'r2' } });
    assert.match(await e.refused('split', 'big'), /потомки узла уже начали работу на его коде: kid/);

    // A plan that would not pass the check stays as it was.
    setState(e, { big: { status: 'ready' } });
    const before = fs.readFileSync(path.join(e.dir, 'plan.json'), 'utf8');
    propose(e, 'big', [{ id: 'one', estimate: 100 }, { id: 'two', estimate: 100, parents: ['one'] }], { cards: ['one'] });
    fs.rmSync(path.join(e.dir, 'nodes', 'two'), { recursive: true, force: true });
    assert.match(await e.refused('split', 'big'), /план после разбиения не годится, ничего не поменял:\n- nodes\/two\/card\.md: файла нет/);
    assert.equal(fs.readFileSync(path.join(e.dir, 'plan.json'), 'utf8'), before);
    assert.equal(e.statuses().big, 'ready');
  });
});
