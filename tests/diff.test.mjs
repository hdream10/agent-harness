// diff.mjs: the diff of a merge request seen locally, with tests, e2e, fixtures and docs apart.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { baseEnv, cleanup, commitOk, git, newDir, newRemotePair, newRepo, remove, write } from './helpers.mjs';
import { kindOf, run } from '../plugin/scripts/diff.mjs';

after(cleanup);

const SCRIPT = path.resolve('plugin/scripts/diff.mjs');
// The summary in the terminal; the page has its own helper below.
const diff = (cwd, ...args) => {
  const res = spawnSync(process.execPath, [SCRIPT, '--text', ...args], { cwd, env: baseEnv, encoding: 'utf8' });
  return { code: res.status, out: res.stdout, err: res.stderr };
};
const ok = (cwd, ...args) => {
  const res = diff(cwd, ...args);
  assert.equal(res.code, 0, res.err);
  return res.out;
};
const refused = (cwd, ...args) => {
  const res = diff(cwd, ...args);
  assert.equal(res.code, 1, res.out);
  return res.err;
};
const json = (value) => `${JSON.stringify(value)}\n`;

// main → parent → child (the branch under review) → grandchild, plus an unrelated orphan branch
// and `zeta`, a twin of main.
function epicRepo() {
  const repo = newRepo({ hooks: false });
  write(repo, 'src/app/core/a.js', 'a\n');
  write(repo, 'old.js', 'one\ntwo\nthree\nfour\n');
  write(repo, 'packages/web/package.json', json({ dependencies: { left: '1', keep: '1', bump: '1' } }));
  write(repo, 'packages/web/src/ui/view/x.js', 'x\n');
  write(repo, 'packages/same/package.json', json({ name: 'same', dependencies: { keep: '1' } }));
  commitOk(repo, 'chore: base');
  git(repo, ['branch', 'zeta']);
  git(repo, ['checkout', '-q', '-b', 'parent']);
  write(repo, 'src/app/core/b.js', 'b\n');
  commitOk(repo, 'feat: parent');
  git(repo, ['checkout', '-q', '-b', 'child']);
  write(repo, 'src/app/core/a.js', 'a\nmore\n');
  remove(repo, 'old.js');
  write(repo, 'src/renamed.js', 'one\ntwo\nthree\nfour\n');
  const files = {
    'tests/a.test.js': 't\n',
    'cypress/e2e/flow.cy.js': 'e\n',
    'cypress/fixtures/user.json': '{}\n',
    'docs/guide.md': 'g\n',
    'locales/en/x.json': '{}\n',
    'dist/bundle.min.js': 'm\n',
    'src/__tests-utils__/h.js': 'h\n',
    'y/one.js': '1\n',
    'z/one.js': '1\n',
    'packages/web/src/ui/view/x.js': 'x\ny\n',
    'packages/web/package.json': json({ dependencies: { keep: '1', bump: '2', added: '1' }, devDependencies: { dev: '1' } }),
    'packages/same/package.json': json({ name: 'renamed', dependencies: { keep: '1' } }),
    'packages/nul/package.json': 'null\n',
    'packages/broken/package.json': '{\n',
  };
  for (const [file, text] of Object.entries(files)) write(repo, file, text);
  fs.writeFileSync(path.join(repo, 'img.bin'), Buffer.from([0, 1, 2, 0]));
  commitOk(repo, 'feat: child');
  git(repo, ['branch', 'grandchild']);
  git(repo, ['checkout', '-q', '--orphan', 'other']);
  git(repo, ['rm', '-rq', '--cached', '.']);
  commitOk(repo, 'chore: orphan');
  git(repo, ['checkout', '-q', '-f', 'child']);
  return repo;
}

describe('diff', () => {
  const repo = epicRepo();

  test('kinds: the first match wins, the rest is code', () => {
    const cases = {
      'cypress/fixtures/user.json': 'fixtures',
      'src/__mocks__/api.ts': 'fixtures',
      'src/__snapshots__/a.snap': 'fixtures',
      'web-client-cypress/steps/a.ts': 'e2e',
      'e2e/login.spec.ts': 'e2e',
      'src/app.e2e.ts': 'e2e',
      'src/Layout.stories.tsx': 'stories',
      '.storybook/main.ts': 'stories',
      'src/a.test.ts': 'tests',
      'pkg/handler_test.go': 'tests',
      'tests/test_api.py': 'tests',
      'src/__tests-utils__/h.ts': 'tests',
      'test-utils/render.tsx': 'tests',
      'docs/design/a.png': 'docs',
      'README.md': 'docs',
      'src/locales/ru.json': 'i18n',
      'yarn.lock': 'generated',
      'dist/index.js': 'generated',
      'src/api.generated.ts': 'generated',
      'src/Button.module.scss': 'styles',
      'src/Button.styles.ts': 'styles',
      'src/ui/styles.ts': 'styles',
      'src/Box.styled.tsx': 'styles',
      'src/theme/styles/colors.ts': 'styles',
      'dist/app.min.css': 'generated',
      'src/stylesheet.ts': 'code',
      'src/testing.ts': 'code',
      'src/contest/a.ts': 'code',
    };
    for (const [file, kind] of Object.entries(cases)) assert.equal(kindOf(file), kind, file);
  });

  test('without a target: the nearest branch the current one grew from, by modules and files, with dependencies', () => {
    const out = ok(repo);
    assert.match(out, /^ДИФФ child → parent · база \w{7} · коммитов 1\n/);
    assert.match(out, /Цель выбрана сама/);
    assert.match(out, /Показано: код \d+, тесты 2, e2e 1, фикстуры 1, документация 1, переводы 1, сгенерированное 1\n/);
    assert.match(out, /ПО МОДУЛЯМ\n {2}\+1 −1 +1 {2}packages\/same\n {2}\+1 −1 +1 {2}packages\/web\n/);
    assert.match(out, / {2}\+1 −0 +1 {2}packages\/web\/src\/ui\n {2}\+1 −0 +1 {2}src\/__tests-utils__\n {2}\+1 −0 +1 {2}src\/app\n/);
    assert.match(out, / {2}\+1 −0 +1 {2}y\n {2}\+1 −0 +1 {2}z\n {2}\+0 −0 +1 {2}\.\n/);
    assert.match(out, / {2}R {2}\+0 −0 +old\.js → src\/renamed\.js\n/);
    assert.match(out, / {2}A {2}\+0 −0 +img\.bin\n/);
    assert.match(out, /ЗАВИСИМОСТИ\n {2}packages\/web\/package\.json: \+ added 1 · ~ bump 1 → 2 · − left · \+ dev 1 \(devDependencies\)\n/);
    assert.doesNotMatch(out, /packages\/(same|nul|broken)\/package\.json:/);
  });

  test('--arch leaves the code alone; --only and --exclude pick the rest', () => {
    const arch = ok(repo, '--arch');
    assert.match(arch, /Показано: код \d+ · скрыто: тесты 2, e2e 1, фикстуры 1, документация 1, переводы 1, сгенерированное 1\n/);
    assert.doesNotMatch(arch, /tests\/a\.test\.js|cypress/);
    const e2e = ok(repo, '--only', 'e2e,fixtures', '--hide', 'fixtures');
    assert.match(e2e, /Показано: e2e 1 · скрыто:/);
    assert.match(e2e, /cypress\/e2e\/flow\.cy\.js/);
    const none = ok(repo, '--only', 'e2e', '--exclude', 'flow', '--patch');
    assert.match(none, /Показано: ничего · скрыто:/);
    assert.doesNotMatch(none, /ПО МОДУЛЯМ|diff --git/);
    assert.doesNotMatch(ok(repo, '--exclude', '^old'), /renamed/);
  });

  test('a target by name, and the patch of what is shown', () => {
    const out = ok(repo, 'main', '--hide', 'docs', '--patch');
    assert.match(out, /^ДИФФ child → main · база \w{7} · коммитов 2\n/);
    assert.doesNotMatch(out, /Цель выбрана сама/);
    assert.match(out, /diff --git a\/src\/app\/core\/b\.js/);
    assert.match(out, /rename from old\.js/);
    assert.doesNotMatch(out, /diff --git a\/docs/);
  });

  test('--worktree counts what is not committed yet', () => {
    write(repo, 'packages/web/package.json', json({ dependencies: { keep: '3' } }));
    remove(repo, 'packages/same/package.json');
    try {
      const out = ok(repo, 'parent', '--worktree');
      assert.match(out, /коммитов 1 · не в коммите файлов: 2\n/);
      assert.match(out, / {2}M {2}\+1 −1 {2}packages\/web\/package\.json {2}\(не в коммите\)\n/);
      const committed = ok(repo, 'parent', '--committed');
      assert.match(committed, /коммитов 1 · только закоммиченное\n/);
      assert.doesNotMatch(committed, /не в коммите/);
      assert.match(out, /packages\/web\/package\.json: − bump · ~ keep 1 → 3 · − left\n/);
      assert.match(out, /packages\/same\/package\.json: − keep\n/);
    } finally {
      git(repo, ['checkout', '-q', '--', '.']);
    }
  });

  test('what it refuses', () => {
    const cases = [
      [['--hide'], /нет такого вида: пусто/],
      [['--only', 'code,nope'], /нет такого вида: nope\. Виды: fixtures, e2e, stories/],
      [['--exclude'], /нужно выражение/],
      [['--exclude', '('], /--exclude: /],
      [['--stat'], /непонятный аргумент: --stat/],
      [['--watch'], /--watch собирает страницу, с --text он не работает/],
      [['main', 'parent'], /непонятный аргумент: parent/],
      [['nope'], /нет такой ветки или коммита: nope/],
      [['other'], /у other и текущей ветки нет общей истории/],
    ];
    for (const [args, said] of cases) assert.match(refused(repo, ...args), said, args.join(' '));
    assert.match(refused(newDir('plain')), /здесь нет git-репозитория/);
    const empty = newDir('empty');
    git(empty, ['init', '-q']);
    assert.match(refused(empty), /в репозитории ещё нет коммитов/);
    assert.throws(() => run(null), TypeError);
  });
});

describe('diff: where there is no branch to grow from', () => {
  test('a detached HEAD names its commit', () => {
    const repo = newRepo({ hooks: false });
    git(repo, ['checkout', '-q', '-b', 'feat']);
    write(repo, 'src/x.js', 'x\n');
    commitOk(repo, 'feat: x');
    git(repo, ['checkout', '-q', '--detach']);
    // feat is HEAD itself, not a branch it grew from.
    assert.match(ok(repo), /^ДИФФ \w{7} → main · /);
    assert.match(ok(repo, 'main'), /^ДИФФ \w{7} → main · .*\n(.*\n)*ФАЙЛЫ\n {2}A {2}\+1 −0 {2}src\/x\.js\n$/);
  });

  test('a branch merged already falls back to the default branch, then to main', () => {
    const { repo } = newRemotePair();
    assert.match(ok(repo), /^ДИФФ main → origin\/main · .*\n.*\nИзменений нет\.\n$/);
    assert.match(ok(newRepo({ hooks: false })), /^ДИФФ main → main · /);
    const trunk = newDir('trunk');
    git(trunk, ['init', '-q', '-b', 'trunk']);
    write(trunk, 'a', 'a\n');
    git(trunk, ['add', '-A']);
    git(trunk, ['-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', 'commit', '-q', '-m', 'chore: a']);
    assert.match(refused(trunk), /не нашлась ветка, от которой выросла текущая/);
  });
});

describe('diff: a worktree of an epic node', () => {
  // <epic>/worktrees/<id>: the plan says where a node starts, git alone does not.
  function nodeRepo(epic, id, withPlan = true) {
    const repo = path.join(epic, 'worktrees', id);
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-q', '-b', 'main']);
    write(repo, 'a', 'a\n');
    git(repo, ['add', '-A']);
    const commit = (message) => git(repo, ['-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', 'commit', '-q', '-m', message]);
    commit('chore: a');
    git(repo, ['checkout', '-q', '-b', 'p/root']);
    write(repo, 'b', 'b\n');
    git(repo, ['add', '-A']);
    commit('feat: root');
    git(repo, ['checkout', '-q', '-b', `p/${id}`]);
    write(repo, 'c', 'c\n');
    git(repo, ['add', '-A']);
    commit('feat: node');
    if (withPlan) fs.writeFileSync(path.join(epic, 'plan.json'), json({ name: 'rooms', base: 'main', branch_prefix: 'p', nodes: [{ id: 'root' }, { id: 'child', parents: ['root'] }] }));
    return repo;
  }

  test('a child starts from its parent, the root from the base of the epic', () => {
    const epic = newDir('epic');
    assert.match(ok(nodeRepo(epic, 'child')), /→ p\/root · .*\nЦель выбрана сама, по плану эпика rooms: ветка родителя\./);
    const root = nodeRepo(epic, 'root');
    assert.match(ok(root), /→ main · .*\nЦель выбрана сама, по плану эпика rooms: база эпика\./);
    assert.match(ok(root, 'p/root'), /→ p\/root · /);
  });

  test('a folder the plan does not know, or no plan at all: the nearest branch', () => {
    const epic = newDir('epic');
    nodeRepo(epic, 'child');
    assert.match(ok(nodeRepo(epic, 'stray')), /→ p\/root · .*\nЦель выбрана сама, ближайшая ветка/);
    assert.match(ok(nodeRepo(newDir('bare-epic'), 'child', false)), /→ p\/root · .*\nЦель выбрана сама, ближайшая ветка/);
  });
});

describe('diff: the page', () => {
  // A fake `open` writes down what it was given: no browser opens in the tests.
  const bin = newDir('bin');
  const opened = path.join(bin, 'opened');
  fs.writeFileSync(path.join(bin, 'open'), `#!/bin/sh\necho "$1" > "${opened}"\n`, { mode: 0o755 });
  const page = (cwd, ...args) => {
    fs.rmSync(opened, { force: true });
    const res = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, env: { ...baseEnv, PATH: `${bin}:${baseEnv.PATH}`, TMPDIR: newDir('tmp') }, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    const file = /Страница: (.+)\n/.exec(res.stdout)[1];
    assert.equal(fs.readFileSync(opened, 'utf8').trim(), file);
    const html = fs.readFileSync(file, 'utf8');
    return { out: res.stdout, html, data: JSON.parse(/<script id="data" type="application\/json">(.*)<\/script>/.exec(html)[1]) };
  };

  function linkedRepo() {
    const repo = newRepo({ hooks: false });
    write(repo, 'packages/core/package.json', json({ name: '@acme/core' }));
    write(repo, 'packages/ui/package.json', json({ name: 'ui-kit' }));
    write(repo, 'packages/app/package.json', json({ name: '@acme/app', dependencies: { left: '1' } }));
    write(repo, 'packages/bare/package.json', json({ private: true }));
    write(repo, 'packages/app/src/gone.ts', 'export {};\n');
    write(repo, 'packages/app/src/fmt.ts', 'export const a = 1;\n');
    write(repo, 'packages/app/src/mixed.ts', 'a();\nb();\n');
    write(repo, 'packages/app/src/moved.ts', 'export const moved = 1;\nexport const kept = 2;\n');
    commitOk(repo, 'chore: packages');
    git(repo, ['checkout', '-q', '-b', 'feat/page']);
    const files = {
      'packages/core/src/api.ts': 'export const api = 1;\n',
      'packages/core/src/index.ts': "export * from './api';\n",
      'packages/app/src/store/model.ts': 'export class Model {}\n',
      'packages/app/src/view/View.tsx': [
        "import { Model } from '../store/model';",
        "import { api } from '@acme/core';",
        "import { deep } from '@acme/core/deep';",
        "import kit from 'ui-kit/button';",
        "import self from '@acme/app';",
        "import lodash from 'lodash';",
        "import missing from './missing';",
        "const lazy = import('../store/model');",
        "const text = '</script><b>';",
        '',
      ].join('\n'),
      'packages/app/src/view/View.stories.tsx': "import { View } from './View';\n",
      'packages/app/src/self.ts': "import './self';\n",
      'packages/app/src/index.ts': "export * from './view/View';\n",
      'packages/app/package.json': json({ name: '@acme/app', dependencies: { added: '2' } }),
      'packages/app/data.json': json({ big: 'x'.repeat(500000) }),
      'packages/app/src/fmt.ts': 'export  const a =  1;\n',
      'packages/app/src/mixed.ts': '  a();\nc();\n',
      'README.md': '# changed\n',
    };
    for (const [file, text] of Object.entries(files)) write(repo, file, text);
    remove(repo, 'packages/app/src/gone.ts');
    remove(repo, 'packages/app/src/moved.ts');
    write(repo, 'packages/app/src/moved2.ts', 'export const moved = 1;\nexport const kept = 2;\n');
    fs.writeFileSync(path.join(repo, 'packages/app/logo.bin'), Buffer.from([0, 1, 2, 0]));
    write(repo, 'packages/app/tab\tname.txt', 'tab\n');
    commitOk(repo, 'feat: page');
    return repo;
  }

  test('every file with its diff, its links inside the change and the packages it uses', () => {
    const repo = linkedRepo();
    const { out, html, data } = page(repo, 'main', '--arch', '--exclude', 'README');
    assert.match(out, /^ДИФФ feat\/page → main · .*\nСтраница: .*harness-diff\/feat_page\.html\n$/);
    assert.doesNotMatch(html.split('<script id="data"')[1].split('</script>')[0], /<\/script>|<b>/);
    assert.deepEqual(data.shownKinds, ['code']);
    assert.equal(data.why, '');
    assert.deepEqual(data.deps, ['packages/app/package.json: + added 2 · − left']);
    const by = Object.fromEntries(data.files.map((f) => [f.file, f]));
    assert.ok(!by['README.md']);
    const view = by['packages/app/src/view/View.tsx'];
    assert.deepEqual(view.uses, ['packages/app/src/store/model.ts']);
    assert.deepEqual(view.packages.sort(), ['packages/core', 'packages/ui']);
    assert.equal(view.module, 'packages/app/src/view');
    assert.equal(view.package, 'packages/app');
    assert.match(view.patch, /^\+import \{ Model \}/m);
    assert.deepEqual(by['packages/app/src/view/View.stories.tsx'].uses, ['packages/app/src/view/View.tsx']);
    assert.deepEqual(by['packages/app/src/view/View.stories.tsx'].kind, 'stories');
    assert.deepEqual(by['packages/core/src/index.ts'].uses, ['packages/core/src/api.ts']);
    assert.deepEqual(by['packages/app/src/self.ts'].uses, []);
    assert.deepEqual(by['packages/app/src/gone.ts'], { ...by['packages/app/src/gone.ts'], status: 'D', uses: [], packages: [] });
    assert.match(by['packages/app/data.json'].patch, /дифф обрезан: файл слишком большой\n$/);
    assert.ok(by['packages/app/data.json'].patch.length < 410000);
    assert.match(view.id, /^[0-9a-f]{16}$/);
    // Without whitespace: kept where it differs, with no hunk where only the spaces moved.
    assert.equal(view.wpatch, undefined);
    assert.doesNotMatch(by['packages/app/src/fmt.ts'].wpatch, /^@@/m);
    assert.match(by['packages/app/src/mixed.ts'].wpatch, /^-b\(\);\n\+c\(\);$/m);
    assert.doesNotMatch(by['packages/app/src/mixed.ts'].wpatch, /^[-+]\s*a\(\)/m);
    // The commits of the branch, each with its own files and diffs, under the same --exclude.
    assert.equal(data.history.length, 1);
    const [one] = data.history;
    assert.equal(one.subject, 'feat: page');
    assert.match(one.sha, /^[0-9a-f]{7}$/);
    const at = Object.fromEntries(one.files.map((f) => [f.file, f]));
    assert.ok(!at['README.md']);
    assert.match(at['packages/app/src/moved2.ts'].patch, /^rename to packages\/app\/src\/moved2\.ts$/m);
    assert.match(at['packages/app/src/gone.ts'].patch, /^--- a\/packages\/app\/src\/gone\.ts$/m);
    assert.match(at['packages/app/logo.bin'].patch, /^Binary files /m);
    assert.match(at['packages/app/src/view/View.tsx'].patch, /^\+import \{ Model \}/m);
    assert.equal(at['packages/app/tab\tname.txt'].patch, '');
    assert.equal(at['packages/app/src/view/View.tsx'].module, 'packages/app/src/view');
    assert.notEqual(at['packages/app/src/view/View.tsx'].id, view.id);
  });

  test('uncommitted files are read from the disk, and the page says how the target was chosen', () => {
    const repo = linkedRepo();
    write(repo, 'packages/app/src/index.ts', "export * from './store/model';\n");
    remove(repo, 'packages/bare/package.json'); // still in the index, gone from the disk
    write(repo, 'packages/app/src/fresh.ts', "import { Model } from './store/model';\n");
    fs.writeFileSync(path.join(repo, 'packages/app/fresh.bin'), Buffer.from([0, 1, 2, 0]));
    const { data } = page(repo);
    assert.match(data.why, /^Цель выбрана сама, ближайшая ветка/);
    assert.equal(data.worktree, true);
    assert.equal(data.shownKinds.length, 9);
    assert.deepEqual(data.files.find((f) => f.file === 'packages/app/src/index.ts').uses, ['packages/app/src/store/model.ts']);
    // New files git does not track yet are changes too, marked as not committed.
    const fresh = data.files.find((f) => f.file === 'packages/app/src/fresh.ts');
    assert.deepEqual([fresh.status, fresh.added, fresh.untracked, fresh.uncommitted], ['A', 1, true, true]);
    assert.match(fresh.patch, /^\+\+\+ b\/packages\/app\/src\/fresh\.ts$/m);
    assert.deepEqual(fresh.uses, ['packages/app/src/store/model.ts']);
    assert.equal(data.files.find((f) => f.file === 'packages/app/fresh.bin').added, 0);
    assert.equal(data.files.find((f) => f.file === 'packages/app/src/index.ts').uncommitted, true);
    assert.equal(data.files.find((f) => f.file === 'packages/app/src/view/View.tsx').uncommitted, undefined);
    assert.equal(data.uncommitted, 4);
  });
});

describe('diff: --watch', () => {
  const bin = newDir('watch-bin');
  fs.writeFileSync(path.join(bin, 'open'), '#!/bin/sh\n', { mode: 0o755 });
  const env = { ...baseEnv, PATH: `${bin}:${baseEnv.PATH}`, TMPDIR: newDir('watch-tmp') };

  // Waits until the output of the child says what is expected, for up to 20 seconds.
  function watching(cwd, ...args) {
    const child = spawn(process.execPath, [SCRIPT, '--watch', ...args], { cwd, env });
    // A failed check must not leave it running: the test run would wait for it forever.
    after(() => child.kill('SIGKILL'));
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    const until = async (check) => {
      for (let at = 0; at < 200 && !check(out, err); at += 1) await new Promise((done) => setTimeout(done, 100));
      assert.ok(check(out, err), `${out}\n${err}`);
    };
    const exit = new Promise((done) => child.on('exit', (code) => done(code)));
    return { child, until, exit, out: () => out };
  }

  test('the page rebuilds after a commit and tells its version; a refusal on the way keeps it running', async () => {
    const repo = newRepo({ hooks: false });
    git(repo, ['checkout', '-q', '-b', 'feat/watch']);
    write(repo, 'src/a.js', 'a\n');
    commitOk(repo, 'feat: a');
    const run = watching(repo, 'main', '--committed');
    await run.until((out) => /Слежу за веткой: страница обновится сама после коммита\. Ctrl\+C/.test(out));
    const file = /Страница: (.+)\n/.exec(run.out())[1];
    const data = () => JSON.parse(/<script id="data" type="application\/json">(.*)<\/script>/.exec(fs.readFileSync(file, 'utf8'))[1]);
    assert.equal(data().version, 1);
    const version = async () => (await fetch(`http://127.0.0.1:${data().watch}/`)).text();
    assert.equal(await version(), '1');
    write(repo, 'src/b.js', 'b\n');
    commitOk(repo, 'feat: b');
    await run.until((out) => /страница обновлена/.test(out));
    assert.equal(await version(), '2');
    assert.ok(data().files.some((f) => f.file === 'src/b.js'));
    git(repo, ['branch', '-D', 'main']);
    await run.until((out, err) => /diff: нет такой ветки или коммита: main/.test(err));
    // A quiet second: nothing changed, nothing is rebuilt.
    await new Promise((done) => setTimeout(done, 1500));
    assert.equal((run.out().match(/страница обновлена/g) || []).length, 1);
    run.child.kill('SIGTERM');
    assert.equal(await run.exit, 0);
  });

  test('with --worktree an edit counts; a refusal at the start ends it', async () => {
    const repo = newRepo({ hooks: false });
    git(repo, ['checkout', '-q', '-b', 'feat/edit']);
    write(repo, 'src/a.js', 'a\n');
    commitOk(repo, 'feat: a');
    const run = watching(repo, 'main');
    await run.until((out) => /после коммита или правки/.test(out));
    write(repo, 'src/a.js', 'a\nedit\n');
    await run.until((out) => (out.match(/страница обновлена/g) || []).length === 1);
    write(repo, 'src/new.js', 'new\n');
    await run.until((out) => (out.match(/страница обновлена/g) || []).length === 2);
    run.child.kill('SIGINT');
    assert.equal(await run.exit, 0);
    const wrong = watching(repo, 'nope');
    assert.equal(await wrong.exit, 1);
    await wrong.until((out, err) => /нет такой ветки или коммита: nope/.test(err));
  });
});
