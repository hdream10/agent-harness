// The epic draft: task.md of the epic and of its nodes, the cards people copy into the task manager.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { write } from './helpers.mjs';
import { check } from '../experimental/epic/epic.mjs';
import { LIMITED, newEpic, task } from './epic-fixture.mjs';

const NODE = 'nodes/list/task.md';
const gaps = (e) => check(e.dir).filter((problem) => problem.includes('task.md'));
const withCard = (file, text) => {
  const e = newEpic([{ id: 'list' }]);
  if (text === null) fs.rmSync(path.join(e.dir, file));
  else write(e.dir, file, text);
  return gaps(e);
};

describe('epic: the cards for people', { concurrency: 4 }, () => {
  test('a complete plan has them all', async () => {
    assert.deepEqual(gaps(newEpic([{ id: 'list' }, { id: 'add', parents: ['list'] }])), []);
  });

  test('the description of a node is 300 to 700 characters', async () => {
    assert.deepEqual(withCard(NODE, task(299)), [`${NODE}: описание 299 символов, а нужно 300–700`]);
    assert.deepEqual(withCard(NODE, task(300)), []);
    assert.deepEqual(withCard(NODE, task(700)), []);
    assert.deepEqual(withCard(NODE, task(701)), [`${NODE}: описание 701 символов, а нужно 300–700`]);
  });

  test('the description of the epic is 500 to 1000 characters', async () => {
    assert.deepEqual(withCard('task.md', task(499)), ['task.md: описание 499 символов, а нужно 500–1000']);
    assert.deepEqual(withCard('task.md', task(500)), []);
    assert.deepEqual(withCard('task.md', task(1000)), []);
    assert.deepEqual(withCard('task.md', task(1001)), ['task.md: описание 1001 символов, а нужно 500–1000']);
  });

  test('comments and blank edges are not the description', async () => {
    const comment = '\n<!-- Для людей в Task Manager.\nДве строки. -->\n';
    const spaces = `\n${' '.repeat(40)}\n\n`;
    assert.deepEqual(withCard(NODE, `${task(700)}${spaces}${comment}${spaces}`), []);
    assert.deepEqual(withCard(NODE, `${task(299)}${spaces}${comment}${spaces}`), [`${NODE}: описание 299 символов, а нужно 300–700`]);
  });

  test('several lines are one description', async () => {
    const lines = `Сейчас: ${'а'.repeat(200)}\n\nЧто будет:\n- ${'б'.repeat(60)}\n\nНе входит: ${'в'.repeat(20)}.`;
    const body = (length) => `${lines}${'г'.repeat(length - lines.length)}`;
    assert.deepEqual(withCard(NODE, `# Имя\n\nТип: фича\n\n${body(320)}\n`), []);
    assert.deepEqual(withCard(NODE, `# Имя\n\nТип: фича\n\n${body(701)}\n`), [`${NODE}: описание 701 символов, а нужно 300–700`]);
  });

  test('the title is there and no longer than 80 characters', async () => {
    const titled = (length) => task(400, { title: 'н'.repeat(length) });
    assert.deepEqual(withCard(NODE, titled(80)), []);
    assert.deepEqual(withCard(NODE, titled(81)), [`${NODE}: название 81 символов, а можно 80`]);
    assert.deepEqual(withCard('task.md', task(600, { title: 'н'.repeat(95) })), ['task.md: название 95 символов, а можно 80']);
    assert.deepEqual(withCard(NODE, task(400).replace(/^# .*\n/, '')), [`${NODE}: нет названия`]);
    assert.deepEqual(withCard(NODE, task(400).replace(/^# .*\n/, '# \n')), [`${NODE}: нет названия`]);
  });

  test('the type is one of three', async () => {
    for (const type of ['фича', 'исправление', 'рефакторинг']) assert.deepEqual(withCard(NODE, task(400, { type: `Тип: ${type}` })), [], type);
    for (const type of ['Тип: задача', 'Тип:', 'Тип: <фича | исправление | рефакторинг>']) {
      assert.ok(withCard(NODE, task(400, { type })).includes(`${NODE}: тип — фича, исправление или рефакторинг`), type);
    }
    assert.ok(withCard('task.md', `# Имя\n\n${'а'.repeat(600)}\n`).includes('task.md: тип — фича, исправление или рефакторинг'), 'no line at all');
  });

  test('no backquotes: the task manager does not read them', async () => {
    assert.deepEqual(withCard(NODE, task(400, { text: 'Флаг `participants` включён. ' })), [`${NODE}: без обратных кавычек`]);
    assert.deepEqual(withCard('task.md', task(600, { text: 'Флаг `participants` включён. ' })), ['task.md: без обратных кавычек']);
  });

  test('a missing card is named', async () => {
    assert.deepEqual(withCard(NODE, null), [`${NODE}: файла нет`]);
    assert.deepEqual(withCard('task.md', null), ['task.md: файла нет']);
  });

  test('every gap of a card is named at once', async () => {
    assert.deepEqual(withCard(NODE, `# ${'н'.repeat(81)}\n\nТип: задача\n\nФлаг \`x\`.\n`).sort(), [
      `${NODE}: без обратных кавычек`,
      `${NODE}: название 81 символов, а можно 80`,
      `${NODE}: описание 9 символов, а нужно 300–700`,
      `${NODE}: тип — фича, исправление или рефакторинг`,
    ].sort());
  });

  test('the template itself is not a card', async () => {
    const template = fs.readFileSync(new URL('../experimental/epic/templates/task.md', import.meta.url), 'utf8');
    assert.ok(withCard(NODE, template).length, 'an unfilled template passes');
  });

  test('check names the gaps, run does not stand on them', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }, { id: 'add', parents: ['list'] }]);
    fs.rmSync(path.join(e.dir, 'task.md'));
    write(e.dir, NODE, '# Список\n\nТип: фича\n\nкоротко\n');
    const out = await e.refused('check');
    assert.match(out, /task\.md: файла нет/);
    assert.match(out, /nodes\/list\/task\.md: описание 7 символов, а нужно 300–700/);
    await e.run();
    assert.equal(e.note('list'), 'ready: ');
  });

  test('run still stands on every other gap', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    fs.rmSync(path.join(e.dir, 'task.md'));
    write(e.dir, 'epic.md', '# пусто\n');
    const res = await e.startRun().done;
    assert.equal(res.status, 1);
    assert.match(res.out, /epic\.md: нет раздела «Цель»/);
    assert.equal(e.sessions('list').length, 0);
  });

  test('tasks gives the cards: the epic, then the nodes parents first', LIMITED, async () => {
    const e = newEpic([{ id: 'add', parents: ['list'] }, { id: 'list' }]);
    const out = await e.ok('tasks');
    const cards = out.trim().split(/\n+---\n+/);
    assert.deepEqual(cards.map((text) => text.split('\n')[0]), ['# Участники конференции', '# Срез list', '# Срез add']);
    assert.equal(cards[1].trim(), fs.readFileSync(path.join(e.dir, NODE), 'utf8').trim(), 'as it is, ready to copy');

    const one = await e.ok('tasks', 'add');
    assert.equal(one.trim(), fs.readFileSync(path.join(e.dir, 'nodes/add/task.md'), 'utf8').trim());
    assert.match(await e.refused('tasks', 'ghost'), /в плане нет узла ghost/);
  });

  test('tasks gives the cards without the comments they were written by', LIMITED, async () => {
    const e = newEpic([{ id: 'list' }]);
    const card = (length, title) => task(length, { title });
    const comment = '<!-- Для людей в Task Manager.\nДве строки, --, > и `кавычки`. -->';
    write(e.dir, 'task.md', `${comment}\n${card(600, 'Эпик')}\n${comment}\n`);
    write(e.dir, NODE, card(400, 'Срез list').replace('Тип: фича\n', `Тип: фича\n${comment}\n`) + comment);
    const out = await e.ok('tasks');
    assert.doesNotMatch(out, /<!--|-->|Task Manager|Две строки/);
    const [epic, list] = out.trim().split(/\n+---\n+/).map((text) => text.replace(/\n{2,}/g, '\n\n').trim());
    assert.equal(epic, card(600, 'Эпик').trim());
    assert.equal(list, card(400, 'Срез list').trim());
    assert.doesNotMatch(await e.ok('tasks', 'list'), /<!--|-->|Task Manager/);
  });
});
