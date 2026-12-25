// The prohibitions must really block: every case drives real git through the hooks.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, describe, test } from 'node:test';
import { decide } from '../plugin/hooks/guard.mjs';
import { agentMarkers, baseEnv, cleanup, commit, commitOk, git, hooksDir, newDir, newRemotePair, newRepo, rebaseFeature, remove, tmpRoot, write } from './helpers.mjs';

after(cleanup);

const agent = { CLAUDECODE: '1' };

function blocked(res, rule) {
  assert.notEqual(res.status, 0, `expected a block, got success:\n${res.out}`);
  assert.match(res.stderr, new RegExp(`ЗАПРЕТ \\[${rule}\\]`), res.out);
}

function passed(res) {
  assert.equal(res.status, 0, `expected success, got:\n${res.out}`);
}

const push = (repo, env = agent, ...refs) => git(repo, ['push', '-q', 'origin', ...(refs.length ? refs : ['HEAD'])], env);
const onServer = (repo) => git(repo, ['ls-remote', 'origin']).stdout;

function runVerify(repo, ...args) {
  return spawnSync(process.execPath, [fileURLToPath(new URL('../plugin/scripts/verify.mjs', import.meta.url)), ...args], {
    cwd: repo, env: { ...baseEnv, ...agent }, encoding: 'utf8',
  });
}

// Give the fixture a real check, including when it has no package manager.
function verify(repo, command = 'git diff --check') {
  write(repo, '.git/harness/verify', `check: ${command}\n`);
  const res = runVerify(repo);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /verify: ПРОЙДЕН/);
}

// An agent session is stopped and nothing on the server has moved.
function refused(repo, rule, { env = agent, refs = [] } = {}) {
  const before = onServer(repo);
  const res = push(repo, env, ...refs);
  blocked(res, rule);
  assert.equal(onServer(repo), before, 'the refused push changed the server');
  return res;
}

// A person is told what happened to the tests and is not stopped.
function noticed(res) {
  passed(res);
  assert.match(res.stderr, /harness: внимание \[tests\]/, res.out);
  assert.doesNotMatch(res.stderr, /ЗАПРЕТ/);
}

const twoTests = `import { expect, test } from 'vitest';
test('adds', () => { expect(1 + 1).toBe(2); });
test('subtracts', () => { expect(2 - 1).toBe(1); });
`;
const oneTest = `${twoTests.split('\n').slice(0, 2).join('\n')}\n`;

// Fixtures that the rules catch are assembled at run time: written out literally,
// they would stop a push of this very file once the hooks are installed.
const call = (...parts) => `${parts.join('.')}(`;

// `main` with these files is on the server, a working branch is checked out from it.
// With `pushed` the branch is on the server too, with a commit of its own.
function workBranch(files = { 'src/math.test.ts': twoTests }, { pushed = false } = {}) {
  const pair = newRemotePair('main');
  for (const [file, content] of Object.entries(files)) write(pair.repo, file, content);
  commitOk(pair.repo, 'chore: start', { HARNESS_ALLOW: 'all' });
  passed(push(pair.repo, {}, 'main'));
  passed(git(pair.repo, ['checkout', '-q', '-b', 'feature/x']));
  if (pushed) {
    write(pair.repo, 'work.txt', 'work\n');
    commitOk(pair.repo, 'feat: work');
    passed(push(pair.repo, {}));
  }
  return pair;
}

// Somebody else's change reaches `main` on the server; the working branch stays checked out.
function mainMovesOn(repo, change) {
  passed(git(repo, ['checkout', '-q', 'main']));
  change();
  passed(commit(repo, 'chore: what the others did', { HARNESS_ALLOW: 'all' }));
  passed(push(repo, {}, 'main'));
  passed(git(repo, ['checkout', '-q', 'feature/x']));
}

describe('tests rule', () => {
  // The commit is free for everybody; what leaves for the server is what counts.
  const removed = (repo) => write(repo, 'src/math.test.ts', oneTest);
  const deleted = (repo) => remove(repo, 'src/math.test.ts');
  const skipped = (repo) => write(repo, 'src/math.test.ts', `${twoTests}${call('test', 'skip')}'later', () => {});\n`);

  for (const [name, change] of [['removing a test', removed], ['deleting a test file', deleted], ['a new skip', skipped]]) {
    test(`${name}: the commit passes, the push of an agent session is blocked`, () => {
      const { repo } = workBranch();
      change(repo);
      passed(commit(repo, 'feat: change', agent));
      assert.match(refused(repo, 'tests').stderr, /src\/math\.test\.ts/);
    });

    test(`${name}: a person commits and pushes, and is told the same facts`, () => {
      const { repo } = workBranch();
      change(repo);
      passed(commit(repo));
      const facts = (res) => res.stderr.split('\n').filter((line) => line.includes('src/math.test.ts')).map((line) => line.trim());
      const told = facts(refused(repo, 'tests'));
      assert.ok(told.length > 0);
      const res = push(repo, {});
      noticed(res);
      assert.deepEqual(facts(res), told);
      assert.equal(git(repo, ['rev-parse', 'origin/feature/x']).stdout, git(repo, ['rev-parse', 'HEAD']).stdout);
    });
  }

  test('HARNESS_NOTICE does not turn the block of an agent session into a notice', () => {
    const { repo } = workBranch();
    removed(repo);
    passed(commit(repo, 'feat: change', { ...agent, HARNESS_NOTICE: 'yes' }));
    refused(repo, 'tests', { env: { ...agent, HARNESS_NOTICE: 'yes' } });
  });

  test('a push to a directory of this machine is free', () => {
    const { repo, remote } = workBranch();
    git(repo, ['remote', 'set-url', 'origin', remote]);
    removed(repo);
    passed(commit(repo, 'feat: change', agent));
    const res = push(repo);
    passed(res);
    assert.doesNotMatch(res.stderr, /harness/);
  });

  test('one bad branch among several stops the whole push', () => {
    const { repo } = workBranch();
    removed(repo);
    passed(commit(repo));
    passed(git(repo, ['checkout', '-q', '-b', 'feature/clean', 'main']));
    write(repo, 'a.txt', 'a\n');
    commitOk(repo, 'feat: a');
    refused(repo, 'tests', { refs: ['feature/clean', 'feature/x'] });
    refused(repo, 'tests', { refs: ['feature/x', 'feature/clean'] });
    verify(repo);
    passed(push(repo, agent, 'feature/clean'));
  });

  describe('the whole branch is compared with the server', () => {
    function group(name, skipped) {
      const render = skipped ? call('test', 'skip') : call('test');
      return `describe('${name}', () => {\n  ${render}'renders', () => {});\n});\n`;
    }

    test('moving a skip between same-named tests in different groups is blocked', () => {
      const file = 'src/ui.test.ts';
      const { repo } = workBranch({ [file]: group('first', true) + group('second', false) });
      write(repo, file, group('first', false) + group('second', true));
      commitOk(repo, 'test: change skipped case', agent);

      assert.match(refused(repo, 'tests').stderr, /src\/ui\.test\.ts/);
    });

    test('reordering groups keeps the same test skipped even when test names repeat', () => {
      const file = 'src/ui.test.ts';
      const first = group('first', true);
      const second = group('second', false);
      const { repo } = workBranch({ [file]: first + second });
      write(repo, file, second + first);
      commitOk(repo, 'test: reorder groups', agent);

      verify(repo);
      passed(push(repo));
    });

    test('an identical nested group name does not hide a skip moved across outer groups', () => {
      const file = 'src/ui.test.ts';
      const outer = (name, skipped) => `describe('${name}', () => {\n${group('same', skipped)}});\n`;
      const { repo } = workBranch({ [file]: outer('first', true) + outer('second', false) });
      write(repo, file, outer('first', false) + outer('second', true));
      commitOk(repo, 'test: change skipped nested case', agent);

      assert.match(refused(repo, 'tests').stderr, /src\/ui\.test\.ts/);
    });

    for (const [marker, condition] of [['skip', ''], ['skipif', '1 == 1, ']]) {
      test(`editing the pytest ${marker} reason on the same test does not disable a new test`, () => {
        const file = 'tests/test_math.py';
        const suite = (reason) => `import pytest\n\n@pytest.mark.${marker}(${condition}reason="${reason}")\ndef test_a():\n    assert True\n`;
        const { repo } = workBranch({ [file]: suite('old') });
        write(repo, file, suite('new'));
        commitOk(repo, 'test: clarify skip reason', agent);

        verify(repo);
        passed(push(repo));
      });
    }

    test('changing a pytest skipif condition to disable the same test is blocked', () => {
      const file = 'tests/test_math.py';
      const suite = (condition) => `import pytest\n\n@pytest.mark.${'skipif'}(${condition}, reason="same")\ndef test_a():\n    assert True\n`;
      const { repo } = workBranch({ [file]: suite('False') });
      write(repo, file, suite('True'));
      commitOk(repo, 'test: change skip condition', agent);

      assert.match(refused(repo, 'tests').stderr, /tests\/test_math\.py/);
    });

    test('multiline describe names distinguish equal test titles when moving a skip', () => {
      const file = 'src/ui.test.ts';
      const section = (name, skipped) => group(name, skipped).replace('describe(', 'describe(\n  ');
      const { repo } = workBranch({ [file]: section('first', true) + section('second', false) });
      write(repo, file, section('first', false) + section('second', true));
      commitOk(repo, 'test: change skipped case', agent);

      assert.match(refused(repo, 'tests').stderr, /src\/ui\.test\.ts/);
    });

    for (const [marker, condition] of [['skip', ''], ['skipif', '    True,\n']]) {
      const file = 'tests/test_math.py';
      const suite = (reason, onA) => {
        const decorator = `@pytest.mark.${marker}(\n${condition}    reason="${reason}"\n)\n`;
        const a = 'def test_a():\n    assert True\n\n';
        const b = 'def test_b():\n    assert True\n';
        return `import pytest\n\n${onA ? decorator + a + b : a + decorator + b}`;
      };

      test(`multiline pytest ${marker} allows editing the reason for the same test`, () => {
        const { repo } = workBranch({ [file]: suite('old', true) });
        write(repo, file, suite('new', true));
        commitOk(repo, 'test: clarify skip reason', agent);

        verify(repo);
        passed(push(repo));
      });

      test(`multiline pytest ${marker} cannot move to another test`, () => {
        const { repo } = workBranch({ [file]: suite('old', true) });
        write(repo, file, suite('old', false));
        commitOk(repo, 'test: move skip marker', agent);

        assert.match(refused(repo, 'tests').stderr, /tests\/test_math\.py/);
      });
    }

    test('moving a previously skipped test within a file does not switch another test off', () => {
      const file = 'src/math.test.ts';
      const pending = `${call('test', 'skip')}'pending', () => {});\n`;
      const { repo } = workBranch({ [file]: pending + twoTests });
      write(repo, file, twoTests + pending);
      commitOk(repo, 'test: reorder cases', agent);

      verify(repo);
      passed(push(repo));
    });

    test('moving a pytest skip from A to B switches off a different test', () => {
      const file = 'tests/test_math.py';
      const marker = `@pytest.mark.${'skip'}\n`;
      const a = 'def test_a():\n    assert True\n\n';
      const b = 'def test_b():\n    assert True\n';
      const { repo } = workBranch({ [file]: `import pytest\n\n${marker}${a}${b}` });
      write(repo, file, `import pytest\n\n${a}${marker}${b}`);
      commitOk(repo, 'test: change marker', agent);

      assert.match(refused(repo, 'tests').stderr, /tests\/test_math\.py/);
    });

    for (const marker of ['skip', 'only']) {
      test(`enabling A cannot hide a new ${marker} on B in a later commit`, () => {
        const file = 'src/math.test.ts';
        const suite = (a, b) => `${a}'A', () => {});\n${b}'B', () => {});\ntest('C', () => {});\n`;
        const { repo } = workBranch({ [file]: suite(call('test', 'skip'), call('test')) });
        write(repo, file, suite(call('test'), call('test')));
        commitOk(repo, 'test: enable A', agent);
        write(repo, file, suite(call('test'), call('test', marker)));
        commitOk(repo, 'test: change B', agent);

        assert.match(refused(repo, 'tests').stderr, /src\/math\.test\.ts/);
        noticed(push(repo, {}));
      });
    }

    test('a test moved to another file by neighbouring commits passes', () => {
      const { repo } = workBranch();
      removed(repo);
      passed(commit(repo, 'refactor: take the test out', agent));
      const lines = twoTests.split('\n');
      write(repo, 'src/sub.test.ts', `${lines[0]}\n${lines[2]}\n`);
      passed(commit(repo, 'refactor: put it here', agent));
      verify(repo);
      passed(push(repo));
    });

    test('a test that never reached the server may go', () => {
      const { repo } = workBranch();
      write(repo, 'src/draft.test.ts', twoTests);
      passed(commit(repo, 'test: draft', agent));
      remove(repo, 'src/draft.test.ts');
      passed(commit(repo, 'test: no draft', agent));
      passed(push(repo));
    });

    test('a test this branch has already brought to the server may not', () => {
      const { repo } = workBranch({ 'src/math.test.ts': twoTests, 'src/own.test.ts': oneTest }, { pushed: true });
      write(repo, 'src/own.test.ts', twoTests);
      passed(commit(repo, 'test: own', agent));
      verify(repo);
      passed(push(repo));
      write(repo, 'src/own.test.ts', oneTest);
      passed(commit(repo, 'test: no own', agent));
      assert.match(refused(repo, 'tests').stderr, /src\/own\.test\.ts/);
    });

    test('a removal a person has already pushed is not asked again', () => {
      const { repo } = workBranch(undefined, { pushed: true });
      removed(repo);
      passed(commit(repo, 'test: drop obsolete'));
      noticed(push(repo, {}));
      write(repo, 'a.txt', 'a\n');
      passed(commit(repo, 'feat: a', agent));
      verify(repo);
      passed(push(repo));
    });

    test('keeping the already pushed side of a conflict cannot drop a test added on main to an existing file', () => {
      const file = 'src/math.test.ts';
      const { repo } = workBranch({ [file]: oneTest });
      const ours = `${oneTest}// ours\n`;
      write(repo, file, ours);
      commitOk(repo, 'test: note');
      verify(repo);
      passed(push(repo));
      mainMovesOn(repo, () => write(repo, file, twoTests));
      assert.equal(git(repo, ['merge', '-q', 'main'], agent).status, 1);
      assert.match(git(repo, ['status', '--porcelain', '--', file]).stdout, /^UU /);
      write(repo, file, ours);
      passed(commit(repo, 'merge: main', agent));
      assert.ok(refused(repo, 'tests').stderr.includes(file));
      write(repo, file, `${twoTests}// ours\n`);
      passed(commit(repo, 'test: restore coverage', agent));
      verify(repo);
      passed(push(repo));
    });

    for (const pushed of [false, true]) {
      const kind = pushed ? 'a branch already on the server' : 'a new branch';

      test(`${kind}: what the merged main branch removed is not the pusher's, its own removal is`, () => {
        const { repo } = workBranch({ 'src/math.test.ts': twoTests, 'src/own.test.ts': twoTests }, { pushed });
        write(repo, 'a.txt', 'a\n');
        commitOk(repo, 'feat: a');
        mainMovesOn(repo, () => removed(repo));
        passed(git(repo, ['merge', '-q', '--no-edit', 'main'], agent));
        write(repo, 'src/own.test.ts', oneTest);
        passed(commit(repo, 'test: drop own', agent));
        const { stderr } = refused(repo, 'tests');
        assert.match(stderr, /src\/own\.test\.ts/);
        assert.doesNotMatch(stderr, /src\/math\.test\.ts/);
        // without its own removal the same merge leaves freely
        passed(git(repo, ['reset', '-q', '--hard', 'HEAD~1'], agent));
        verify(repo);
        passed(push(repo));
      });

      test(`${kind}: a test of the main branch lost in a conflict is caught`, () => {
        const { repo } = workBranch({ 'src/math.test.ts': oneTest }, { pushed });
        write(repo, 'src/math.test.ts', `${oneTest}// ours\n`);
        commitOk(repo, 'test: note');
        mainMovesOn(repo, () => write(repo, 'src/math.test.ts', twoTests));
        assert.notEqual(git(repo, ['merge', '-q', 'main'], agent).status, 0);
        write(repo, 'src/math.test.ts', `${oneTest}// ours\n`);
        passed(commit(repo, 'merge: main', agent));
        assert.match(refused(repo, 'tests').stderr, /src\/math\.test\.ts/);
      });
    }
  });

  // The main branch is merged with conflicts: the session must not be blamed for the tests
  // the others removed, nor get away with the ones it lost while resolving.
  describe('concluding a merge', () => {
    const pkg = (version, deps) => `${JSON.stringify({ name: 'x', version, dependencies: deps }, null, 2)}\n`;
    const tests = (...names) => names.map((name) => `test('${name}', () => {});\n`).join('');
    const clash = { ours: tests('one', 'two, ours', 'three'), theirs: tests('one', 'two, theirs') };
    // each side adds a test of its own, the main branch switches one off. The marker is put
    // together at run time, as the fixtures above are: literally, it would stop this file.
    const off = ['test', 'skip'].join('.');
    const grow = { ours: tests('one', 'o'), theirs: `${off}('one', () => {});\n${tests('t')}`, both: `${off}('one', () => {});\n${tests('o', 't')}` };
    // both change the first test, the main branch removes the last one away from the conflict
    const gap = '// 1\n// 2\n// 3\n// 4\n// 5\n';
    const trim = { base: `${tests('one')}${gap}${tests('two', 'three')}`, ours: `${tests('one, ours')}${gap}${tests('two', 'three')}`, theirs: `${tests('one, theirs')}${gap}${tests('two')}`, both: `${tests('one, both')}${gap}${tests('two')}` };
    // `main` on the server removes two test files, adds CI and a dependency; the working
    // branch bumps the version. Both change the notes, tests, a workflow and a test file one
    // of them removed, and both add the same new test file: seven conflicts, resolved the
    // plain way. The branch is on the server already, unless `pushed` says otherwise.
    function conflict({ pushed = true } = {}) {
      const { repo } = newRemotePair('main');
      const lifted = { HARNESS_ALLOW: 'all' };
      write(repo, 'src/math.test.ts', twoTests);
      write(repo, 'src/own.test.ts', twoTests);
      write(repo, 'src/both.test.ts', `${twoTests}// end\n`);
      write(repo, 'src/clash.test.ts', tests('one', 'two'));
      write(repo, 'src/gone.test.ts', tests('one', 'two'));
      write(repo, 'src/grow.test.ts', tests('one'));
      write(repo, 'src/trim.test.ts', trim.base);
      write(repo, '.github/workflows/ci.yml', 'on: push\n');
      write(repo, 'package.json', pkg('1.0.0', { a: '1.0.0' }));
      write(repo, 'notes.txt', 'one\n');
      commitOk(repo, 'test: math', lifted);
      passed(push(repo, {}, 'main'));
      git(repo, ['checkout', '-q', '-b', 'feature/x']);
      write(repo, 'notes.txt', 'ours\n');
      write(repo, 'package.json', pkg('1.1.0', { a: '1.0.0' }));
      write(repo, 'src/both.test.ts', `// start\n${twoTests}// end\n`);
      write(repo, 'src/clash.test.ts', clash.ours);
      write(repo, 'src/grow.test.ts', grow.ours);
      write(repo, 'src/trim.test.ts', trim.ours);
      write(repo, 'src/gone.test.ts', tests('one', 'two, renamed'));
      write(repo, 'src/same.test.ts', tests('same', 'ours'));
      write(repo, '.github/workflows/ci.yml', 'on: workflow_dispatch\n');
      commitOk(repo, 'docs: notes', lifted);
      if (pushed) passed(push(repo, {}));
      mainMovesOn(repo, () => {
        remove(repo, 'src/math.test.ts');
        remove(repo, 'src/gone.test.ts');
        write(repo, 'src/both.test.ts', `${oneTest}// end\n`);
        write(repo, 'src/clash.test.ts', clash.theirs);
        write(repo, 'src/grow.test.ts', grow.theirs);
        write(repo, 'src/trim.test.ts', trim.theirs);
        write(repo, 'src/same.test.ts', tests('same', 'theirs'));
        write(repo, '.gitlab-ci.yml', 'stages: [test]\n');
        write(repo, '.github/workflows/ci.yml', 'on: [push, pull_request]\n');
        write(repo, 'package.json', pkg('1.0.0', { a: '1.0.0', lodash: '4.0.0' }));
        write(repo, 'notes.txt', 'theirs\n');
      });
      assert.notEqual(git(repo, ['merge', '-q', 'main']).status, 0);
      for (const file of ['notes.txt', 'src/clash.test.ts', 'src/grow.test.ts', 'src/trim.test.ts', 'src/gone.test.ts', 'src/same.test.ts', '.github/workflows/ci.yml']) {
        assert.match(git(repo, ['status', '--porcelain', '--', file]).stdout, /^(UU|AA|UD) /, file);
      }
      write(repo, 'notes.txt', 'both\n');
      write(repo, 'src/clash.test.ts', clash.ours);
      write(repo, 'src/grow.test.ts', grow.both);
      write(repo, 'src/trim.test.ts', trim.both);
      write(repo, 'src/same.test.ts', tests('same', 'ours'));
      remove(repo, 'src/gone.test.ts');
      write(repo, '.github/workflows/ci.yml', 'on: [push, pull_request]\n');
      return repo;
    }

    // The commit that concludes the merge is free, the push answers for the lost tests.
    function losesTests(repo, file) {
      passed(commit(repo, 'merge: main', agent));
      assert.match(refused(repo, 'tests').stderr, new RegExp(file.replaceAll('.', '\\.')));
    }

    for (const pushed of [true, false]) {
      test(`what the main branch brought is not the pusher's, nor is a conflict resolved to one of the sides (${pushed ? 'pushed' : 'new'} branch)`, () => {
        const repo = conflict({ pushed });
        passed(commit(repo, 'merge: main', agent));
        assert.equal(git(repo, ['rev-list', '--count', '--merges', 'HEAD']).stdout.trim(), '1');
        verify(repo);
        passed(push(repo));
        assert.deepEqual(fs.readdirSync(path.join(repo, '.git')).filter((file) => file.includes('harness-merge')), []);
      });
    }

    test('a conflicted test put together by hand keeps the tests of both sides', () => {
      const repo = conflict();
      write(repo, 'src/clash.test.ts', tests('one', 'two, both', 'three'));
      passed(commit(repo, 'merge: main', agent));
      verify(repo);
      passed(push(repo));
    });

    test('its own tests lost in a conflict are the pusher\'s: by hand, or with the main branch\'s version taken whole', () => {
      const byHand = conflict();
      write(byHand, 'src/clash.test.ts', tests('one', 'two, both'));
      losesTests(byHand, 'src/clash.test.ts');
      const taken = conflict();
      write(taken, 'src/clash.test.ts', clash.theirs);
      losesTests(taken, 'src/clash.test.ts');
    });

    test('a test each side added is kept: dropped by hand or with the main branch\'s version, it is the pusher\'s', () => {
      const byHand = conflict();
      write(byHand, 'src/grow.test.ts', `${grow.theirs}// resolved\n`);
      losesTests(byHand, 'src/grow.test.ts');
      const taken = conflict();
      write(taken, 'src/grow.test.ts', grow.theirs);
      losesTests(taken, 'src/grow.test.ts');
      // a test switched off while resolving is new, the one the main branch switched off is not
      const weak = conflict();
      write(weak, 'src/grow.test.ts', grow.both.replace("test('o'", `${off}('o'`));
      losesTests(weak, 'src/grow.test.ts');
    });

    test('a protected file merged by hand goes to the human, left as this side has it does not', () => {
      const repo = conflict();
      write(repo, '.github/workflows/ci.yml', 'on: [push, workflow_dispatch]\n');
      passed(commit(repo, 'merge: main', agent));
      refused(repo, 'protected');
      write(repo, '.github/workflows/ci.yml', 'on: workflow_dispatch\n');
      passed(commit(repo, 'ci: as it was', agent));
      verify(repo);
      passed(push(repo));
    });

    test('its own weakening is: a test dropped while resolving', () => {
      const repo = conflict();
      write(repo, 'src/own.test.ts', oneTest);
      losesTests(repo, 'src/own.test.ts');
    });

    test('its own side thrown away is: a test file the main branch never touched', () => {
      const repo = conflict();
      remove(repo, 'src/own.test.ts');
      losesTests(repo, 'src/own.test.ts');
    });

    test('a dependency of its own stops the commit', () => {
      const repo = conflict();
      write(repo, 'package.json', pkg('1.1.0', { a: '1.0.0', lodash: '4.0.0', 'left-pad': '1.0.0' }));
      const res = commit(repo, 'merge: main');
      blocked(res, 'deps');
      assert.match(res.stderr, /left-pad/);
      assert.doesNotMatch(res.stderr, /lodash/);
    });

    test('a protected file of its own stops the push', () => {
      const repo = conflict();
      write(repo, 'package.json', pkg('1.1.0', { a: '1.0.0', lodash: '4.0.0' }));
      write(repo, '.gitlab-ci.yml', 'stages: [test, deploy]\n');
      passed(commit(repo, 'merge: main', agent));
      assert.match(refused(repo, 'protected').stderr, /\.gitlab-ci\.yml/);
    });
  });

  for (const marker of [call('test', 'skip'), call('test', 'only'), call('it', 'fixme'), call(`x${'it'}`), call('describe', 'skip')]) {
    test(`new ${marker} is committed, but not pushed`, () => {
      const { repo } = workBranch();
      write(repo, 'src/math.test.ts', `${twoTests}${marker}'later', () => {});\n`);
      passed(commit(repo, 'feat: change', agent));
      refused(repo, 'tests');
    });
  }

  test('python: a removed test and a new skip marker are blocked on push', () => {
    const { repo } = workBranch({ 'tests/test_math.py': 'def test_add():\n    assert 1 + 1 == 2\n\ndef test_sub():\n    assert 2 - 1 == 1\n' });
    write(repo, 'tests/test_math.py', 'def test_add():\n    assert 1 + 1 == 2\n');
    passed(commit(repo, 'feat: change', agent));
    refused(repo, 'tests');
    write(repo, 'tests/test_math.py', `import pytest\n\ndef test_add():\n    assert 1 + 1 == 2\n\n@pytest.mark.${'skip'}\ndef test_sub():\n    assert 2 - 1 == 1\n`);
    passed(commit(repo, 'feat: change', agent));
    refused(repo, 'tests');
  });

  test('editing a test body keeps the count and passes', () => {
    const { repo } = workBranch();
    write(repo, 'src/math.test.ts', twoTests.replace('toBe(2)', 'toEqual(2)'));
    passed(commit(repo));
    verify(repo);
    passed(push(repo));
  });

  test('moving a test between files in one commit passes', () => {
    const { repo } = workBranch();
    const lines = twoTests.split('\n');
    write(repo, 'src/math.test.ts', `${lines[0]}\n${lines[1]}\n`);
    write(repo, 'src/sub.test.ts', `${lines[0]}\n${lines[2]}\n`);
    passed(commit(repo));
    verify(repo);
    passed(push(repo));
  });

  test('removing playwright test.use / test.step is not a removed test', () => {
    const spec = "import { test } from '@playwright/test';\ntest.use({ locale: 'ru' });\ntest('opens', async ({ page }) => {\n  await test.step('go', async () => {});\n});\n";
    const { repo } = workBranch({ 'e2e/open.spec.ts': spec });
    write(repo, 'e2e/open.spec.ts', spec.replace("test.use({ locale: 'ru' });\n", '').replace("  await test.step('go', async () => {});\n", ''));
    passed(commit(repo));
    verify(repo);
    passed(push(repo));
  });

  test('a human can lift the rule for one command or for a repository', () => {
    const { repo } = workBranch({ 'src/math.test.ts': twoTests, 'src/other.test.ts': twoTests });
    remove(repo, 'src/math.test.ts');
    passed(commit(repo, 'test: drop obsolete', agent));
    refused(repo, 'tests');
    verify(repo);
    passed(push(repo, { ...agent, HARNESS_ALLOW: 'tests' }));

    remove(repo, 'src/other.test.ts');
    passed(commit(repo, 'test: drop other', agent));
    refused(repo, 'tests');
    git(repo, ['config', '--add', 'harness.allow', 'tests']);
    verify(repo);
    passed(push(repo));
  });
});

// Where the comparison starts when the clone knows little about the server.
describe('what is already on the server', () => {
  const tracking = (repo) => git(repo, ['for-each-ref', 'refs/remotes']).stdout;

  test('an unreadable branch tip stops an agent and warns a person at the pre-push boundary', () => {
    const cwd = newDir();
    const url = pathToFileURL(newDir()).href;
    const input = `refs/heads/work ${'1'.repeat(40)} refs/heads/work ${'0'.repeat(40)}\n`;
    const check = (env) => spawnSync('sh', [path.join(hooksDir, 'checks', 'pre-push'), 'origin', url], {
      cwd, input, env: { ...baseEnv, ...env }, encoding: 'utf8',
    });
    for (const marker of [{ CODEX_THREAD_ID: 'push' }, agent]) {
      const res = check(marker);
      assert.equal(res.status, 1, res.stderr);
      assert.match(res.stderr, /harness: ЗАПРЕТ/);
      assert.match(res.stderr, /refs\/heads\/work/);
    }
    const person = check({});
    assert.equal(person.status, 0, person.stderr);
    assert.match(person.stderr, /harness: внимание/);
    assert.match(person.stderr, /refs\/heads\/work/);
    assert.doesNotMatch(person.stderr, /ЗАПРЕТ/);
  });

  // The server has `main` of this repository, yet the clone has never fetched from it.
  function neverFetched() {
    const remote = newDir('server');
    passed(git(remote, ['init', '-q', '--bare', '-b', 'main']));
    const url = pathToFileURL(remote).href;
    const repo = newRepo();
    write(repo, 'src/math.test.ts', twoTests);
    write(repo, '.gitlab-ci.yml', 'stages: [test]\n');
    commitOk(repo, 'chore: start', { HARNESS_ALLOW: 'all' });
    passed(git(repo, ['push', '-q', url, 'main']));
    passed(git(repo, ['remote', 'add', 'origin', url]));
    passed(git(repo, ['checkout', '-q', '-b', 'feature/x']));
    assert.equal(tracking(repo), '');
    return repo;
  }

  test('without tracking refs an ordinary push of an agent session passes', () => {
    const repo = neverFetched();
    write(repo, 'a.txt', 'a\n');
    passed(commit(repo, 'feat: a', agent));
    verify(repo);
    passed(push(repo));
    assert.match(onServer(repo), /refs\/heads\/feature\/x/);
  });

  test('without tracking refs a removed test and a changed CI file are caught', () => {
    const repo = neverFetched();
    write(repo, 'src/math.test.ts', oneTest);
    write(repo, '.gitlab-ci.yml', 'stages: [deploy]\n');
    passed(commit(repo, 'feat: change', agent));
    const res = refused(repo, 'tests');
    blocked(res, 'protected');
  });

  test('a commit published on another remote still needs checking on origin', () => {
    const { repo } = workBranch();
    const mirror = newDir('mirror');
    passed(git(mirror, ['init', '-q', '--bare', '-b', 'main']));
    passed(git(repo, ['remote', 'add', 'mirror', mirror]));
    write(repo, 'src/math.test.ts', oneTest);
    write(repo, 'deploy/app.yaml', 'replicas: 2\n');
    passed(commit(repo, 'feat: change', agent));
    passed(git(repo, ['push', '-q', 'mirror', 'feature/x'], agent));
    assert.equal(git(repo, ['rev-parse', 'mirror/feature/x']).stdout, git(repo, ['rev-parse', 'HEAD']).stdout);
    const res = refused(repo, 'tests', { env: { CODEX_THREAD_ID: 'push' } });
    blocked(res, 'protected');
    assert.match(res.stderr, /src\/math\.test\.ts/);
    assert.match(res.stderr, /deploy\/app\.yaml/);
  });

  test('a stale tracking ref pointing at HEAD cannot hide a test removal from the push destination', () => {
    const { repo } = workBranch();
    remove(repo, 'src/math.test.ts');
    passed(commit(repo, 'test: drop', agent));
    passed(git(repo, ['update-ref', 'refs/remotes/origin/feature/x', 'HEAD']));
    assert.doesNotMatch(onServer(repo), /refs\/heads\/feature\/x/);
    assert.match(refused(repo, 'tests').stderr, /src\/math\.test\.ts/);
  });

  test('a known release cannot stand in for an unfetched main that still has the removed test', () => {
    const { repo, url } = workBranch();
    passed(push(repo, {}, 'main~1:refs/heads/release'));
    remove(repo, 'src/math.test.ts');
    commitOk(repo, 'test: remove suite', agent);

    const other = newRepo({ hooks: false });
    passed(git(other, ['fetch', '-q', url, 'main']));
    passed(git(other, ['checkout', '-q', '--detach', 'FETCH_HEAD']));
    write(other, 'notes.md', 'more work\n');
    commitOk(other, 'docs: add notes');
    passed(git(other, ['push', '-q', url, 'HEAD:main']));
    const tip = git(other, ['rev-parse', 'HEAD']).stdout.trim();
    assert.notEqual(git(repo, ['cat-file', '-e', tip]).status, 0);

    const before = onServer(repo);
    const res = push(repo);
    assert.notEqual(res.status, 0, res.out);
    assert.match(res.stderr, /harness: ЗАПРЕТ/);
    assert.match(res.stderr, /git fetch/);
    assert.equal(onServer(repo), before);
    passed(git(repo, ['fetch', '-q', 'origin'], agent));
    assert.match(refused(repo, 'tests').stderr, /src\/math\.test\.ts/);
  });

  test('a separate push URL is checked even when the fetch URL already has this commit', () => {
    const { repo, remote, url } = workBranch();
    const mirror = newDir('fetch-only');
    passed(git(repo, ['clone', '-q', '--bare', remote, mirror]));
    passed(git(repo, ['remote', 'set-url', 'origin', mirror]));
    remove(repo, 'src/math.test.ts');
    passed(commit(repo, 'test: drop', agent));
    passed(push(repo));
    assert.match(onServer(repo), /refs\/heads\/feature\/x/);
    passed(git(repo, ['remote', 'set-url', '--push', 'origin', url]));
    const before = git(repo, ['ls-remote', url]);
    passed(before);
    assert.doesNotMatch(before.stdout, /refs\/heads\/feature\/x/);
    assert.match(refused(repo, 'tests').stderr, /src\/math\.test\.ts/);
    assert.equal(git(repo, ['ls-remote', url]).stdout, before.stdout);
  });

  test('an ambiguous three-way boundary cannot hide a test lost while merging', () => {
    const { repo } = workBranch(undefined, { pushed: true });
    for (const side of ['left', 'right']) {
      passed(git(repo, ['checkout', '-q', '-b', side, 'main']));
      write(repo, `src/${side}.test.ts`, oneTest);
      commitOk(repo, `test: ${side}`);
      verify(repo);
      passed(push(repo));
    }
    passed(git(repo, ['checkout', '-q', 'feature/x']));
    passed(git(repo, ['merge', '-q', '--no-commit', 'left', 'right']));
    remove(repo, 'src/right.test.ts');
    passed(commit(repo, 'merge: both branches', agent));
    refused(repo, 'tests');
    noticed(push(repo, {}));
  });

  test('a failed diff cannot turn a test removal into a clean push', () => {
    const { repo, url } = workBranch();
    remove(repo, 'src/math.test.ts');
    passed(commit(repo, 'test: drop', agent));
    const bin = newDir('bin');
    const trace = path.join(bin, 'failed');
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
case " $* " in *" diff "*) touch "${trace}"; exit 128 ;; esac
exec "${realGit}" "$@"
`, { mode: 0o755 });
    const head = git(repo, ['rev-parse', 'HEAD']);
    passed(head);
    const tip = head.stdout.trim();
    const input = `refs/heads/feature/x ${tip} refs/heads/feature/x ${'0'.repeat(tip.length)}\n`;
    const check = (env) => {
      const res = spawnSync('sh', [path.join(hooksDir, 'checks', 'pre-push'), 'origin', url], {
        cwd: repo, input, env: { ...baseEnv, ...env, PATH: `${bin}${path.delimiter}${baseEnv.PATH}` }, encoding: 'utf8',
      });
      assert.ok(fs.existsSync(trace), 'the diff failure was not exercised');
      fs.rmSync(trace);
      return { ...res, out: res.stdout + res.stderr };
    };
    blocked(check(agent), 'tests');
    noticed(check({}));
  });

  // Two fixtures made in one second begin with the very same commit: the clone gets another
  // beginning, the server a commit the clone has never seen.
  function anotherHistory() {
    const { url } = workBranch();
    const repo = newRepo();
    passed(git(repo, ['commit', '-q', '--amend', '-m', 'chore: another start']));
    passed(git(repo, ['remote', 'add', 'origin', url]));
    passed(git(repo, ['checkout', '-q', '-b', 'feature/x']));
    write(repo, 'a.txt', 'a\n');
    commitOk(repo, 'feat: a');
    return repo;
  }

  test('nothing in common with the server and nothing fetched: an agent session is told to fetch', () => {
    const repo = anotherHistory();
    const before = onServer(repo);
    const res = push(repo);
    assert.notEqual(res.status, 0, res.out);
    assert.match(res.stderr, /harness: ЗАПРЕТ/);
    assert.match(res.stderr, /git fetch/);
    assert.equal(onServer(repo), before);
    // the advice helps
    passed(git(repo, ['fetch', '-q', 'origin'], agent));
    verify(repo);
    passed(push(repo));
  });

  test('the first push to an empty server passes', () => {
    const remote = newDir('empty-server');
    passed(git(remote, ['init', '-q', '--bare', '-b', 'main']));
    const repo = newRepo();
    passed(git(repo, ['remote', 'add', 'origin', pathToFileURL(remote).href]));
    passed(git(repo, ['checkout', '-q', '-b', 'feature/x']));
    write(repo, 'src/math.test.ts', twoTests);
    commitOk(repo, 'test: math');
    verify(repo);
    passed(push(repo));
  });

  test('a branch without a common history removes nothing from the server, a test switched off in it is caught', () => {
    const { repo } = workBranch();
    passed(git(repo, ['checkout', '-q', '--orphan', 'pages']));
    passed(git(repo, ['rm', '-rf', '-q', '.']));
    write(repo, 'index.html', '<p>docs</p>\n');
    passed(commit(repo, 'docs: pages', agent));
    verify(repo);
    passed(push(repo));
    passed(git(repo, ['checkout', '-q', '--orphan', 'drafts']));
    write(repo, 'src/new.test.ts', `${twoTests}${call('test', 'skip')}'later', () => {});\n`);
    passed(commit(repo, 'test: drafts', agent));
    refused(repo, 'tests');
  });

  test('a tag is checked as a branch is: on a commit of the server it passes, with a removed test it does not', () => {
    const { repo } = workBranch();
    passed(git(repo, ['tag', '-a', '-m', 'v1', 'v1', 'main']));
    passed(push(repo, agent, 'v1'));
    write(repo, 'src/math.test.ts', oneTest);
    passed(commit(repo, 'feat: change', agent));
    passed(git(repo, ['tag', '-a', '-m', 'v2', 'v2']));
    refused(repo, 'tests', { refs: ['v2'] });
    passed(git(repo, ['tag', 'v3']));
    refused(repo, 'tests', { refs: ['v3'] });
  });
});

describe('checks before publishing', () => {
  function branch() {
    const { repo } = newRemotePair();
    passed(git(repo, ['checkout', '-q', '-b', 'feature/x']));
    return repo;
  }

  function sent(repo) {
    const head = git(repo, ['rev-parse', 'HEAD']);
    passed(head);
    assert.ok(onServer(repo).includes(`${head.stdout.trim()}\trefs/heads/feature/x\n`));
  }

  // Send the same events as an agent: a reviewer is called, then a push is requested.
  function guard(repo, tool_name, tool_input, transcript_path) {
    const input = JSON.stringify({ cwd: repo, session_id: 'publish', tool_name, tool_input, transcript_path });
    const res = spawnSync(process.execPath, [fileURLToPath(new URL('../plugin/hooks/guard.mjs', import.meta.url))], {
      cwd: repo, env: { ...baseEnv, ...agent, HARNESS_HOME: tmpRoot }, encoding: 'utf8', input,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr + res.stdout, '');
  }

  test('every attempt to publish code requires a successful verify of the outgoing tree', () => {
    const repo = branch();
    write(repo, 'src/a.js', 'export default 1;\n');
    commitOk(repo, 'feat: a', agent);
    assert.match(refused(repo, 'verify').stderr, /verify\.mjs/);
    refused(repo, 'verify', { env: { CODEX_THREAD_ID: 'retry' } });
    verify(repo);
    passed(push(repo));
    sent(repo);
    write(repo, 'src/a.js', 'export default 2;\n');
    commitOk(repo, 'feat: update', agent);
    refused(repo, 'verify');
  });

  test('a failed rerun invalidates the earlier verify of the very same code', () => {
    const repo = branch();
    write(repo, 'a.js', '// first\n');
    commitOk(repo, 'feat: first');
    verify(repo, 'test ! -f .git/fail');
    write(repo, '.git/fail', 'broken\n');
    const failed = runVerify(repo, '--force');
    assert.equal(failed.status, 1, failed.stdout + failed.stderr);
    assert.match(failed.stdout, /verify: НЕ ПРОЙДЕН/);
    refused(repo, 'verify');
  });

  test('losing the executable bit after verify stops the push even with the same blob', () => {
    const repo = branch();
    const tool = path.join(repo, 'tool.sh');
    write(repo, 'tool.sh', '#!/bin/sh\nexit 0\n');
    fs.chmodSync(tool, 0o755);
    commitOk(repo, 'feat: add tool');
    verify(repo, 'test -x tool.sh');
    fs.chmodSync(tool, 0o644);
    commitOk(repo, 'chore: change mode');
    const changed = git(repo, ['diff', '--raw', '--no-abbrev', 'HEAD~1', 'HEAD']);
    passed(changed);
    assert.match(changed.stdout, /^:100755 100644 ([a-f0-9]+) \1 M\ttool\.sh\n$/);
    refused(repo, 'verify');
  });

  test('changing the verify command invalidates a pass even with the same commit', () => {
    const repo = branch();
    write(repo, 'a.js', 'export default 1;\n');
    commitOk(repo, 'feat: first');
    verify(repo);
    write(repo, '.git/harness/verify', 'check: false\n');
    refused(repo, 'verify');
  });

  test('a verified checkout cannot authorise different code, even in a batch or under a tag', () => {
    const repo = branch();
    write(repo, 'src/a.js', 'export default 1;\n');
    commitOk(repo, 'feat: first');
    passed(git(repo, ['tag', '-a', '-m', 'draft', 'draft']));
    write(repo, 'src/a.js', 'export default 2;\n');
    commitOk(repo, 'feat: second');
    verify(repo);
    const old = 'HEAD~1:refs/heads/other';
    for (const refs of [[old], ['HEAD', old], [old, 'HEAD'], ['draft']]) refused(repo, 'verify', { refs });
    passed(push(repo));
    sent(repo);
  });

  test('verify before commit covers two source files and a test, with later edits left at home', () => {
    const repo = branch();
    for (const name of ['a.js', 'b.js', 'a.test.js']) write(repo, `src/${name}`, '// first\n');
    verify(repo);
    commitOk(repo, 'feat: two files', agent);
    write(repo, 'src/b.js', '// next\n');
    passed(push(repo, { CODEX_THREAD_ID: 'two' }));
    sent(repo);
  });

  test('a wide change needs review even when the third file arrives in a separate commit', () => {
    const repo = branch();
    for (const file of ['a.js', 'b.js', 'c.js']) {
      write(repo, file, '// new\n');
      commitOk(repo, `feat: ${file}`, agent);
    }
    verify(repo);
    refused(repo, 'review');
    guard(repo, 'Agent', { subagent_type: 'harness:reviewer', prompt: 'Review the branch' });
    guard(repo, 'Bash', { command: 'git push origin HEAD' });
    passed(push(repo));
    sent(repo);
  });

  test('a plan alone requires plan review and can then be published without verify', () => {
    const repo = branch();
    write(repo, 'openspec/changes/search/design.md', '# Search\n');
    commitOk(repo, 'docs: search plan', agent);
    refused(repo, 'plan');
    const transcript = path.join(newDir(), 'review.jsonl');
    const call = { type: 'tool_use', name: 'Agent', input: { subagent_type: 'harness:plan-reviewer' } };
    fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { content: [call] } }) + '\n');
    guard(repo, 'Bash', { command: 'git push origin HEAD' }, transcript);
    passed(push(repo));
    sent(repo);
  });

  test('ordinary documentation goes through without checks', () => {
    const repo = branch();
    write(repo, 'README.md', '# Text\n');
    commitOk(repo, 'docs: text', agent);
    passed(push(repo));
    sent(repo);
  });

  test('a person sees missing checks but can publish code and plans', () => {
    const repo = branch();
    for (const file of ['a.js', 'b.js', 'c.js', 'openspec/changes/search/design.md']) write(repo, file, 'new\n');
    commitOk(repo, 'feat: search');
    const res = push(repo, {});
    passed(res);
    for (const rule of ['verify', 'review', 'plan']) assert.ok(res.stderr.includes(`внимание [${rule}]`), res.out);
    assert.doesNotMatch(res.stderr, /ЗАПРЕТ/);
    sent(repo);
  });
});

describe('pre-push --report', () => {
  const report = (repo, env = {}) => {
    const res = spawnSync('sh', [path.join(hooksDir, 'checks', 'pre-push'), '--report'], { cwd: repo, env: { ...baseEnv, ...env }, encoding: 'utf8' });
    return { status: res.status, stderr: res.stderr, out: `${res.stdout}${res.stderr}` };
  };
  const state = (repo) => git(repo, ['status', '--porcelain']).stdout + git(repo, ['ls-files', '-s']).stdout;

  test('the report warns when enabling A and focusing B leaves the marker count unchanged', () => {
    const file = 'src/math.test.ts';
    const { repo } = workBranch({ [file]: `${call('test', 'skip')}'A', () => {});\ntest('B', () => {});\n` });
    write(repo, file, `test('A', () => {});\n${call('test', 'only')}'B', () => {});\n`);
    const before = state(repo);
    const res = report(repo, agent);

    noticed(res);
    assert.match(res.stderr, /src\/math\.test\.ts/);
    assert.equal(state(repo), before);
  });

  test('the report leaves no objects, index changes or temporary files, and keeps untracked secrets out of filters', () => {
    const { repo } = workBranch();
    const tmp = newDir('report space');
    const trace = path.join(newDir(), 'filtered');
    // Both paths use the same filter. A normal untracked change must go through it.
    write(repo, '.gitattributes', '*.secret filter=trace\n*.yaml filter=trace\n');
    passed(git(repo, ['config', 'filter.trace.clean', `echo %f >> "${trace}"; cat`]));
    write(repo, 'draft.secret', 'fixture only\n');
    write(repo, 'deploy/app.yaml', 'replicas: 2\n');
    remove(repo, 'src/math.test.ts');
    const dir = path.join(repo, '.git');
    const files = () => fs.readdirSync(dir, { recursive: true }).sort();
    const index = () => fs.readFileSync(path.join(dir, 'index'));
    const [before, original] = [files(), index()];
    const res = report(repo, { ...agent, TMPDIR: tmp });
    noticed(res);
    assert.match(res.stderr, /deploy\/app\.yaml/);
    assert.doesNotMatch(res.stderr, /draft\.secret|fixture only/);
    const filtered = fs.readFileSync(trace, 'utf8');
    assert.match(filtered, /deploy\/app\.yaml/);
    assert.doesNotMatch(filtered, /draft\.secret/);
    assert.deepEqual(files(), before);
    assert.deepEqual(index(), original);
    assert.deepEqual(fs.readdirSync(tmp), []);
  });

  test('a read-only .git still allows an offline report on a conflicted merge', () => {
    const { repo } = workBranch({ 'src/math.test.ts': oneTest });
    write(repo, 'src/math.test.ts', `${oneTest}// ours\n`);
    commitOk(repo, 'test: note');
    verify(repo);
    passed(push(repo));
    mainMovesOn(repo, () => write(repo, 'src/math.test.ts', twoTests));
    assert.equal(git(repo, ['merge', '-q', 'main'], agent).status, 1);
    write(repo, 'src/math.test.ts', `${oneTest}// ours\n`);
    passed(commit(repo, 'merge: main', agent));
    write(repo, '.gitlab-ci.yml', 'stages: [test]\n');
    const dir = path.join(repo, '.git');
    const tmp = newDir('report');
    const dirs = [dir, path.join(dir, 'objects')];
    const modes = dirs.map((name) => fs.statSync(name).mode);
    try {
      for (const name of dirs) fs.chmodSync(name, 0o555);
      const res = report(repo, { ...agent, TMPDIR: tmp });
      noticed(res);
      assert.match(res.stderr, /src\/math\.test\.ts/);
      assert.match(res.stderr, /\.gitlab-ci\.yml/);
      assert.deepEqual(fs.readdirSync(tmp), []);
    } finally {
      dirs.forEach((name, index) => fs.chmodSync(name, modes[index]));
    }
  });

  test('a failed report cleans up the temporary index and objects', () => {
    const { repo } = workBranch();
    const tmp = newDir('report');
    write(repo, '.gitattributes', '*.yaml filter=broken\n');
    passed(git(repo, ['config', 'filter.broken.clean', 'exit 1']));
    passed(git(repo, ['config', 'filter.broken.required', 'true']));
    write(repo, 'deploy/app.yaml', 'replicas: 2\n');
    const res = report(repo, { ...agent, TMPDIR: tmp });
    passed(res);
    assert.match(res.stderr, /не удалось проверить/);
    assert.deepEqual(fs.readdirSync(tmp), []);
  });

  test('report uses the selected push remote and lists tests, CI and deploy together', () => {
    const { repo } = workBranch();
    const mirror = newDir('mirror');
    passed(git(mirror, ['init', '-q', '--bare', '-b', 'main']));
    passed(git(repo, ['remote', 'add', 'mirror', mirror]));
    remove(repo, 'src/math.test.ts');
    write(repo, '.gitlab-ci.yml', 'stages: [test]\n');
    passed(commit(repo, 'ci: tests', agent));
    passed(git(repo, ['push', '-q', 'mirror', 'feature/x'], agent));
    passed(git(repo, ['config', 'remote.pushDefault', 'mirror']));
    const clean = report(repo);
    passed(clean);
    assert.equal(clean.out, '');
    passed(git(repo, ['config', 'branch.feature/x.pushRemote', 'origin']));
    write(repo, 'deploy/app.yaml', 'replicas: 2\n');
    const before = state(repo);
    const res = report(repo, agent);
    noticed(res);
    assert.match(res.stderr, /harness: внимание \[protected\]/);
    for (const file of ['src/math.test.ts', '.gitlab-ci.yml', 'deploy/app.yaml']) assert.ok(res.stderr.includes(file), res.out);
    assert.equal(state(repo), before);
  });

  const cases = {
    'a test removed in a commit of the branch': [(repo) => {
      write(repo, 'src/math.test.ts', oneTest);
      passed(commit(repo));
    }, /src\/math\.test\.ts/],
    'a test file deleted and not committed': [(repo) => remove(repo, 'src/math.test.ts'), /src\/math\.test\.ts/],
    'a test switched off in an untracked file': [(repo) => write(repo, 'src/new.test.ts', `${twoTests}${call('test', 'skip')}'later', () => {});\n`), /src\/new\.test\.ts/],
  };
  for (const [name, [change, where]] of Object.entries(cases)) {
    test(`${name} is listed, the exit code is 0 and the index stays as it was`, () => {
      const { repo } = workBranch();
      write(repo, 'staged.txt', 'staged\n');
      git(repo, ['add', 'staged.txt']);
      change(repo);
      const before = state(repo);
      for (const env of [agent, {}]) {
        const res = report(repo, env);
        noticed(res);
        assert.match(res.out, where);
      }
      assert.equal(state(repo), before);
    });
  }

  test('the server is not contacted', () => {
    const { repo } = workBranch();
    remove(repo, 'src/math.test.ts');
    const trace = path.join(repo, '.git', 'contacted');
    const spy = path.join(repo, '.git', 'upload-pack');
    fs.writeFileSync(spy, `#!/bin/sh\n: > '${trace}'\nexec git-upload-pack "$@"\n`, { mode: 0o755 });
    git(repo, ['config', 'remote.origin.uploadpack', spy]);
    // nothing recorded about the default branch: the reason a hook would ask the server
    git(repo, ['symbolic-ref', '-d', 'refs/remotes/origin/HEAD']);
    noticed(report(repo, agent));
    assert.ok(!fs.existsSync(trace), 'the report went to the server');
    passed(git(repo, ['ls-remote', 'origin']));
    assert.ok(fs.existsSync(trace), 'the spy does not see the contact');
  });

  test('nothing to say: an untouched branch, or a repository without a remote', () => {
    const { repo } = workBranch();
    write(repo, 'a.txt', 'a\n');
    const clean = report(repo, agent);
    passed(clean);
    assert.equal(clean.out, '');
    const alone = newRepo();
    write(alone, 'src/math.test.ts', twoTests);
    commitOk(alone, 'test: math');
    remove(alone, 'src/math.test.ts');
    const silent = report(alone, agent);
    passed(silent);
    assert.equal(silent.out, '');
  });
});

describe('deps rule', () => {
  const pkg = (deps, dev = {}) => `${JSON.stringify({ name: 'x', version: '1.0.0', dependencies: deps, devDependencies: dev }, null, 2)}\n`;

  test('a new dependency without a recorded reason is blocked', () => {
    const repo = newRepo();
    write(repo, 'package.json', pkg({ react: '^19.0.0' }));
    commitOk(repo, 'chore: package', { HARNESS_ALLOW: 'deps' });
    write(repo, 'package.json', pkg({ react: '^19.0.0', 'left-pad': '^1.3.0' }));
    const res = commit(repo);
    blocked(res, 'deps');
    assert.match(res.stderr, /left-pad/);
  });

  test('a recorded reason unblocks it, a too short one does not', () => {
    const repo = newRepo();
    write(repo, 'package.json', pkg({ react: '^19.0.0' }));
    commitOk(repo, 'chore: package', { HARNESS_ALLOW: 'deps' });
    write(repo, 'package.json', pkg({ react: '^19.0.0' }, { '@scope/tool': '^2.0.0' }));
    fs.mkdirSync(path.join(repo, '.git/harness'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git/harness/deps'), '@scope/tool: ok\n');
    blocked(commit(repo), 'deps');
    fs.writeFileSync(path.join(repo, '.git/harness/deps'), '@scope/tool: нужен для сборки иконок, аналога в проекте нет\n');
    passed(commit(repo));
  });

  test('version bumps and removals pass', () => {
    const repo = newRepo();
    write(repo, 'package.json', pkg({ react: '^18.0.0', lodash: '^4.0.0' }));
    commitOk(repo, 'chore: package', { HARNESS_ALLOW: 'deps' });
    write(repo, 'package.json', pkg({ react: '^19.0.0' }));
    passed(commit(repo));
  });

  // Seen on the first real task: a project's own test builds a repository in a temporary
  // folder and commits a manifest into it; the hook stopped that commit and the test failed.
  test('the first commit of a repository has no new dependencies, the next one does', () => {
    const repo = newRepo();
    git(repo, ['checkout', '-q', '--orphan', 'fixture']);
    git(repo, ['rm', '-rf', '-q', '.']);
    write(repo, 'package.json', pkg({ react: '^19.0.0' }, { jest: '^30.0.0' }));
    passed(commit(repo, 'import'));
    write(repo, 'package.json', pkg({ react: '^19.0.0', 'left-pad': '^1.3.0' }, { jest: '^30.0.0' }));
    blocked(commit(repo), 'deps');
  });

  test('single-line manifests and nested workspaces are covered', () => {
    const repo = newRepo();
    write(repo, 'packages/a/package.json', '{"name":"a","dependencies":{"react":"^19.0.0"}}\n');
    commitOk(repo, 'chore: package', { HARNESS_ALLOW: 'deps' });
    write(repo, 'packages/a/package.json', '{"name":"a","dependencies":{"react":"^19.0.0","moment":"^2.0.0"},"scripts":{"build":"tsc"}}\n');
    const res = commit(repo);
    blocked(res, 'deps');
    assert.match(res.stderr, /moment/);
    assert.doesNotMatch(res.stderr, /build/);
  });
});

describe('protected rule', () => {
  const extra = (repo) => git(repo, ['config', '--add', 'harness.protected', 'infra/*']);

  for (const [name, file] of [['a CI workflow', '.github/workflows/ci.yml'], ['a path from git config', 'infra/stack.yaml'], ['a deploy file', 'deploy/app.yaml'], ['a quality gate', '.husky/pre-commit']]) {
    test(`${name}: the commit is free, the push of an agent session is blocked, of a person is not`, () => {
      const { repo } = workBranch();
      extra(repo);
      write(repo, file, 'x: 1\n');
      passed(commit(repo, 'chore: one', agent));
      write(repo, file, 'x: 2\n');
      passed(commit(repo, 'chore: two'));
      const facts = (res) => res.stderr.split('\n').filter((line) => line.includes(file)).map((line) => line.trim());
      const denied = facts(refused(repo, 'protected'));
      assert.ok(denied.length > 0);
      const res = push(repo, {});
      passed(res);
      assert.match(res.stderr, /harness: внимание \[protected\]/);
      assert.doesNotMatch(res.stderr, /ЗАПРЕТ/);
      assert.deepEqual(facts(res), denied);
    });
  }

  test('a push to a directory of this machine is free', () => {
    const { repo, remote } = workBranch();
    extra(repo);
    git(repo, ['remote', 'set-url', 'origin', remote]);
    write(repo, '.gitlab-ci.yml', 'stages: [test]\n');
    write(repo, 'infra/stack.yaml', 'x: 1\n');
    passed(commit(repo, 'chore: change', agent));
    passed(push(repo));
  });

  for (const pushed of [false, true]) {
    test(`CI changes from the merged main branch are not the pusher's (${pushed ? 'pushed' : 'new'} branch)`, () => {
      const { repo } = workBranch({ '.gitlab-ci.yml': 'stages: [test]\n' }, { pushed });
      write(repo, 'a.txt', 'a\n');
      commitOk(repo, 'feat: a');
      mainMovesOn(repo, () => write(repo, '.gitlab-ci.yml', 'stages: [test, deploy]\n'));
      passed(git(repo, ['merge', '-q', '--no-edit', 'main'], agent));
      verify(repo);
      passed(push(repo));
      // the check is on: a CI change of its own on top is caught
      write(repo, '.gitlab-ci.yml', 'stages: []\n');
      passed(commit(repo, 'ci: change', agent));
      refused(repo, 'protected');
    });
  }

  test('.env is blocked, .env.example is not', () => {
    const repo = newRepo();
    write(repo, '.env.example', 'API_URL=\n');
    passed(commit(repo));
    write(repo, 'packages/app/.env.local', 'API_URL=http://localhost\n');
    blocked(commit(repo), 'protected');
  });

  test('of the protected paths only the files with secrets stop the commit', () => {
    const repo = newRepo();
    for (const file of ['Jenkinsfile', 'lefthook.yml', 'terraform/main.tf', '.goreleaser.yml']) write(repo, file, 'x\n');
    passed(commit(repo, 'chore: infrastructure', agent));
    for (const file of ['.env', 'certs/server.pem', 'app/.npmrc', 'app.secret']) {
      write(repo, file, 'x\n');
      const res = commit(repo, 'chore: secret', agent);
      blocked(res, 'protected');
      assert.ok(res.stderr.includes(file));
      git(repo, ['rm', '-q', '--cached', file]);
      remove(repo, file);
    }
  });

  test('an exception from git config opens a path both to the commit and to the push', () => {
    const { repo } = workBranch();
    for (const glob of ['!fixtures/.env', '!deploy/notes.md']) git(repo, ['config', '--add', 'harness.protected', glob]);
    write(repo, 'fixtures/.env', 'API_URL=\n');
    write(repo, 'deploy/notes.md', 'notes\n');
    passed(commit(repo, 'docs: notes', agent));
    verify(repo);
    passed(push(repo));
    write(repo, 'deploy/app.yaml', 'x: 1\n');
    passed(commit(repo, 'chore: deploy', agent));
    const { stderr } = refused(repo, 'protected');
    assert.match(stderr, /deploy\/app\.yaml/);
    assert.doesNotMatch(stderr, /notes\.md/);
  });

  test('ordinary source files pass', () => {
    const { repo } = workBranch();
    write(repo, 'src/deploy-button.tsx', 'export const DeployButton = () => null;\n');
    passed(commit(repo));
    verify(repo);
    passed(push(repo));
  });
});

describe('secrets rule', () => {
  const awsKey = `AKIA${'Q'.repeat(16)}`;

  test('a known token format is blocked and never echoed', () => {
    const repo = newRepo();
    write(repo, 'src/config.ts', `export const key = '${awsKey}';\n`);
    const res = commit(repo);
    blocked(res, 'secrets');
    assert.ok(!res.out.includes(awsKey), 'the secret value leaked into the hook output');
  });

  test('several broken rules are named together in the hint for a human', () => {
    const repo = newRepo();
    write(repo, 'package.json', '{"name":"x","dependencies":{"left-pad":"^1.3.0"}}\n');
    write(repo, 'src/config.ts', `export const key = '${awsKey}';\n`);
    const res = commit(repo);
    blocked(res, 'deps');
    blocked(res, 'secrets');
    assert.match(res.stderr, /^ {2}HARNESS_ALLOW=deps,secrets <та же команда>$/m);
    assert.doesNotMatch(res.stderr, /git config --add harness\.allow/);
  });

  test('a private key is blocked, also in the very first commit', () => {
    const repo = newRepo();
    write(repo, 'src/cert.ts', `const pem = \`-----BEGIN RSA ${'PRIVATE'} KEY-----\nMIIB\n\`;\n`);
    blocked(commit(repo), 'secrets');
  });

  test('an opaque assigned value is blocked, a placeholder is not', () => {
    const repo = newRepo();
    write(repo, 'src/a.ts', `const apiKey = '${'a8f3k2j4h5g6'}${'d7s8a9q1w2e3'}';\n`);
    blocked(commit(repo), 'secrets');
    write(repo, 'src/a.ts', "const password = 'test-password-1234567890';\nconst token = process.env.API_TOKEN;\n");
    passed(commit(repo));
  });
});

describe('ai-signature rule', () => {
  // The same lists go through the agent's guard: it reads the patterns too.
  const asCommand = (message) => ({ tool_name: 'Bash', tool_input: { command: `git commit -m "${message.replaceAll('"', '\\"')}"` }, cwd: process.cwd() });
  const signed = [
    'feat: x\n\nCo-Authored-By: Claude Opus <noreply@anthropic.com>',
    'feat: x\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)',
    'feat: x\n\nCo-authored-by: Codex <codex@openai.com>',
    'feat: x\n\nGenerated by ChatGPT',
    'feat: x\n\nAssisted-by: Cursor <cursoragent@cursor.com>',
    'feat: x\n\nCo-authored-by: Claude Fable 5.2 (1M context) <bot@example.com>',
    'feat: x\n\nCo-authored-by: aider (gpt-4o) <aider@aider.chat>',
    'feat: x\n\nSigned-off-by: Release Bot <bot@devin.ai>',
    'feat: x\n\nCo-authored-by: GitHub Copilot',
    'feat: x\n\nCo-authored-by: copilot-swe-agent[bot] <1+Copilot@users.noreply.github.com>',
    'feat: x\n\nCo-authored-by: claude[bot] <1+claude[bot]@users.noreply.github.com>',
    'feat: x\n\nCo-authored-by: gemini-code-assist[bot] <1+g@users.noreply.github.com>',
    'feat: x\n\nCo-authored-by: Gemini 2.5 Pro <bot@example.com>',
    'feat: x\n\nCo-authored-by: OpenAI Codex <bot@example.com>',
    'feat: x\n\nThis commit was generated by Claude',
    'feat: x\n\n- Generated with Codex',
    'feat: x\n\n_Generated by GitHub Copilot._',
    'feat: x\n\nWritten with Claude Code',
  ];
  for (const message of signed) {
    test(`blocked: ${JSON.stringify(message.split('\n').pop())}`, () => {
      const repo = newRepo();
      write(repo, 'a.txt', 'a\n');
      blocked(commit(repo, message), 'ai-signature');
      assert.match(decide(asCommand(message)).reason, /\[ai-signature\]/);
    });
  }

  const clean = [
    'fix(upload): release the file handle on cancel',
    'feat: x\n\nCo-authored-by: Ivan Petrov <ivan@example.com>',
    'fix: selection created by cursor drag',
    'docs: describe the codex adapter',
    // a person may share a name with a tool, and a subject may name one
    'feat: x\n\nSigned-off-by: Claude Dupont <claude.dupont@example.org>',
    'feat: x\n\nCo-authored-by: Devin Smith <devin@example.org>',
    'fix: handle sessions created by Codex CLI',
    'docs: list files generated with the codex adapter',
    'fix: the "created by Codex" label',
    'feat: x\n\nThe summary is generated with the OpenAI API',
    'feat: x\n\nThe files were created by the Codex adapter',
    'feat: x\n\ngenerated by the codex adapter on install',
    'feat: x\n\nGenerated by Codex adapter, checked by hand',
    'feat: x\n\nCo-authored-by: Claudette Colbert <claudette@example.org>',
  ];
  for (const message of clean) {
    test(`passes: ${JSON.stringify(message.split('\n').pop())}`, () => {
      const repo = newRepo();
      write(repo, 'a.txt', 'a\n');
      passed(commit(repo, message));
      assert.equal(decide(asCommand(message)), null);
    });
  }
});

describe('pre-push', () => {
  // Where to push is a person's own business: these rules bind agent sessions only.

  test('an agent session pushes a working branch, not the default one', () => {
    const { repo } = newRemotePair('main');
    git(repo, ['checkout', '-q', '-b', 'feature/x']);
    write(repo, 'a.txt', 'a\n');
    commitOk(repo, 'feat: a');
    verify(repo);
    passed(git(repo, ['push', '-q', 'origin', 'feature/x'], agent));
    blocked(git(repo, ['push', '-q', 'origin', 'feature/x:main'], agent), 'push-main');
    git(repo, ['checkout', '-q', 'main']);
    git(repo, ['merge', '-q', '--ff-only', 'feature/x']);
    blocked(git(repo, ['push', '-q'], agent), 'push-main');
  });

  test('every marker of an agent session is recognised', () => {
    const { repo } = newRemotePair('main');
    write(repo, 'a.txt', 'a\n');
    commitOk(repo, 'feat: a');
    for (const name of agentMarkers) {
      blocked(git(repo, ['push', '-q', 'origin', 'main'], { [name]: '1' }), 'push-main');
    }
  });

  test('a person pushes to the default branch and rewrites history with no switches', () => {
    const { repo } = newRemotePair('main');
    write(repo, 'a.txt', 'a\n');
    commitOk(repo, 'feat: a');
    verify(repo);
    const plain = git(repo, ['push', '-q']);
    passed(plain);
    assert.doesNotMatch(plain.stderr, /harness/);
    write(repo, 'a.txt', 'b\n');
    git(repo, ['add', '-A']);
    passed(git(repo, ['commit', '-q', '--amend', '-m', 'feat: a2']));
    verify(repo);
    const forced = git(repo, ['push', '-q', '--force', 'origin', 'main']);
    passed(forced);
    assert.doesNotMatch(forced.stderr, /harness/);
  });

  test('the first push to an empty remote: a person passes, an agent session does not', () => {
    const remote = newDir('empty-remote');
    passed(git(remote, ['init', '-q', '--bare']));
    const repo = newRepo();
    write(repo, 'a.txt', 'a\n');
    commitOk(repo, 'feat: a');
    git(repo, ['remote', 'add', 'origin', pathToFileURL(remote).href]);
    blocked(git(repo, ['push', '-q', '-u', 'origin', 'main'], agent), 'push-main');
    passed(git(repo, ['push', '-q', '-u', 'origin', 'main']));
  });

  test('the block tells a human the exact command that lifts it', () => {
    const { repo } = newRemotePair('main');
    write(repo, 'a.txt', 'a\n');
    commitOk(repo, 'feat: a');
    verify(repo);
    const plain = git(repo, ['push', '-q'], agent);
    blocked(plain, 'push-main');
    assert.match(plain.stderr, /из сессии агента/);
    assert.match(plain.stderr, /^ {2}HARNESS_ALLOW=push-main git push origin main$/m);
    assert.doesNotMatch(plain.stderr, /harness\.allow/);
    git(repo, ['checkout', '-q', '-b', 'feature/x']);
    const renamed = git(repo, ['push', '-q', 'origin', 'feature/x:main'], agent);
    assert.match(renamed.stderr, /^ {2}HARNESS_ALLOW=push-main git push origin feature\/x:main$/m);
    passed(git(repo, ['push', '-q', 'origin', 'main'], { ...agent, HARNESS_ALLOW: 'push-main' }));
  });

  test('the repository switch does not open the default branch to an agent session', () => {
    const { repo } = newRemotePair('main');
    write(repo, 'a.txt', 'a\n');
    commitOk(repo, 'feat: a');
    git(repo, ['config', '--add', 'harness.allow', 'push-main']);
    blocked(git(repo, ['push', '-q', 'origin', 'main'], agent), 'push-main');
    git(repo, ['config', '--replace-all', 'harness.allow', 'all']);
    blocked(git(repo, ['push', '-q', 'origin', 'main'], agent), 'push-main');
  });

  test('the default branch is taken from origin/HEAD, not from its name', () => {
    const { repo } = newRemotePair('next');
    write(repo, 'a.txt', 'a\n');
    commitOk(repo, 'feat: a');
    blocked(git(repo, ['push', '-q', 'origin', 'next'], agent), 'push-main');
    verify(repo);
    passed(git(repo, ['push', '-q', 'origin', 'next:main'], agent));
  });

  test('the default branch is asked from the remote when origin/HEAD is not recorded', () => {
    const { url } = newRemotePair('develop');
    const repo = newRepo();
    write(repo, 'a.txt', 'a\n');
    commitOk(repo, 'feat: a');
    git(repo, ['remote', 'add', 'origin', url]);
    assert.notEqual(git(repo, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']).status, 0);
    blocked(git(repo, ['push', '-q', '--force', 'origin', 'main:develop'], agent), 'push-main');
  });

  // Seen on a real task: the project's own test pushed main into a "remote" it had just
  // created in a temporary folder, and the hook stopped it as a push to the default branch.
  test('a repository in a directory of this machine is not the remote', () => {
    const { repo, remote } = newRemotePair('main');
    git(repo, ['remote', 'set-url', 'origin', remote]);
    write(repo, 'a.txt', 'a\n');
    commitOk(repo, 'feat: a');
    passed(git(repo, ['push', '-q', 'origin', 'main'], agent));
    git(repo, ['commit', '-q', '--amend', '-m', 'feat: a again']);
    passed(git(repo, ['push', '-q', '--force', 'origin', 'main'], agent));
  });

  test('an agent session cannot force push', () => {
    const { repo } = newRemotePair('main');
    git(repo, ['checkout', '-q', '-b', 'feature/x']);
    write(repo, 'a.txt', 'a\n');
    commitOk(repo, 'feat: a');
    verify(repo);
    passed(git(repo, ['push', '-q', 'origin', 'feature/x'], agent));
    write(repo, 'a.txt', 'b\n');
    git(repo, ['add', '-A']);
    passed(git(repo, ['commit', '-q', '--amend', '-m', 'feat: a2']));
    blocked(git(repo, ['push', '-q', '--force-with-lease', 'origin', 'feature/x'], agent), 'force-push');
    verify(repo);
    passed(git(repo, ['push', '-q', '--force', 'origin', 'feature/x'], { ...agent, HARNESS_ALLOW: 'force-push' }));
  });

  test('commits signed by an AI are not published by anyone', () => {
    const { repo } = newRemotePair('main');
    git(repo, ['checkout', '-q', '-b', 'feature/x']);
    write(repo, 'a.txt', 'a\n');
    git(repo, ['add', '-A']);
    passed(git(repo, ['commit', '-q', '--no-verify', '-m', 'feat: a\n\nCo-Authored-By: Claude <noreply@anthropic.com>']));
    blocked(git(repo, ['push', '-q', 'origin', 'feature/x']), 'ai-signature');
    blocked(git(repo, ['push', '-q', 'origin', 'feature/x'], agent), 'ai-signature');
  });

  test('what the source of a fork already holds is not the pusher\'s to rewrite', () => {
    const { repo } = newRemotePair('main');
    const upstream = newDir('upstream');
    git(upstream, ['init', '-q', '--bare']);
    git(repo, ['remote', 'add', 'upstream', upstream]);
    git(repo, ['checkout', '-q', '-b', 'theirs']);
    write(repo, 'a.txt', 'a\n');
    git(repo, ['add', '-A']);
    passed(git(repo, ['commit', '-q', '--no-verify', '-m', 'feat: a\n\nCo-Authored-By: Claude <noreply@anthropic.com>']));
    passed(git(repo, ['push', '-q', '--no-verify', 'upstream', 'theirs']));
    git(repo, ['checkout', '-q', '-b', 'feature/x']);
    write(repo, 'b.txt', 'b\n');
    commitOk(repo, 'feat: b');
    verify(repo);
    passed(git(repo, ['push', '-q', 'origin', 'feature/x'], agent));
  });

  test('an agent session deletes nothing on the remote, a person does', () => {
    const { repo } = newRemotePair('main');
    git(repo, ['checkout', '-q', '-b', 'feature/x']);
    write(repo, 'a.txt', 'a\n');
    commitOk(repo, 'feat: a');
    verify(repo);
    passed(git(repo, ['push', '-q', 'origin', 'feature/x'], agent));
    passed(git(repo, ['tag', 'v1']));
    passed(git(repo, ['push', '-q', 'origin', 'v1'], agent));
    const refused = git(repo, ['push', '-q', 'origin', '--delete', 'feature/x'], agent);
    blocked(refused, 'force-push');
    assert.match(refused.stderr, /Удаление refs\/heads\/feature\/x/);
    blocked(git(repo, ['push', '-q', 'origin', ':feature/x'], agent), 'force-push');
    blocked(git(repo, ['push', '-q', 'origin', '--delete', 'v1'], agent), 'force-push');
    // the branch is still there, and a person removes it with a plain command
    assert.ok(git(repo, ['ls-remote', '--heads', 'origin', 'feature/x']).stdout.includes('feature/x'));
    passed(git(repo, ['push', '-q', 'origin', '--delete', 'feature/x']));
    passed(git(repo, ['push', '-q', 'origin', '--delete', 'v1']));
  });

  test('locally an agent session rewrites and deletes branches freely', () => {
    const { repo } = newRemotePair('main');
    git(repo, ['checkout', '-q', '-b', 'feature/x']);
    write(repo, 'a.txt', 'a\n');
    commitOk(repo, 'feat: a');
    passed(git(repo, ['reset', '-q', '--hard', 'HEAD~1'], agent));
    passed(git(repo, ['branch', '-m', 'feature/y'], agent));
    passed(git(repo, ['checkout', '-q', 'main'], agent));
    passed(git(repo, ['branch', '-D', 'feature/y'], agent));
  });
});

describe('post-rewrite', () => {
  test('an agent session is told which commits changed while being replayed', () => {
    const res = rebaseFeature(agent, { 10: 'TEN' });
    passed(res);
    assert.match(res.stderr, /harness: при ребейзе изменились правки коммитов/);
    assert.match(res.stderr, /[0-9a-f]{7} feat: ten\n {4}git range-diff [0-9a-f]{7}\^! [0-9a-f]{7}\^!/);
  });

  test('a clean replay is silent, even next to a line changed upstream', () => {
    const res = rebaseFeature(agent, { 8: 'EIGHT' });
    passed(res);
    assert.doesNotMatch(res.stderr, /harness/);
  });

  test('a person and an amend are left alone', () => {
    const person = rebaseFeature({}, { 10: 'TEN' });
    passed(person);
    assert.doesNotMatch(person.stderr, /harness/);
    const repo = newRepo();
    const amend = git(repo, ['commit', '-q', '--amend', '-m', 'chore: init again'], agent);
    passed(amend);
    assert.doesNotMatch(amend.stderr, /harness/);
  });
});

describe('dispatcher keeps the repository hooks alive', () => {
  function localHook(repo, name, body) {
    const file = path.join(repo, '.git/hooks', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }

  test('a local pre-commit hook still runs and can still fail the commit', () => {
    const repo = newRepo();
    localHook(repo, 'pre-commit', 'echo ran > "$(git rev-parse --git-dir)/local-ran"');
    write(repo, 'a.txt', 'a\n');
    passed(commit(repo));
    assert.ok(fs.existsSync(path.join(repo, '.git/local-ran')));
    localHook(repo, 'pre-commit', 'echo "project lint failed" >&2; exit 1');
    write(repo, 'a.txt', 'b\n');
    const res = commit(repo);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /project lint failed/);
  });

  test('a local pre-push hook receives the ref list on stdin', () => {
    const { repo } = newRemotePair('main');
    localHook(repo, 'pre-push', 'cat > "$(git rev-parse --git-dir)/pushed-refs"');
    git(repo, ['checkout', '-q', '-b', 'feature/x']);
    write(repo, 'a.txt', 'a\n');
    commitOk(repo, 'feat: a');
    passed(git(repo, ['push', '-q', 'origin', 'feature/x']));
    assert.match(fs.readFileSync(path.join(repo, '.git/pushed-refs'), 'utf8'), /refs\/heads\/feature\/x/);
  });

  test('a hook without a harness check is passed through', () => {
    const repo = newRepo();
    localHook(repo, 'post-commit', 'echo ran > "$(git rev-parse --git-dir)/post-ran"');
    write(repo, 'a.txt', 'a\n');
    passed(commit(repo));
    assert.ok(fs.existsSync(path.join(repo, '.git/post-ran')));
  });
});

describe('throwaway repositories of project tests', () => {
  // The hooks see `temp` as the temp directory; everything else lies outside it.
  const temp = newDir('temp');
  const inTemp = { TMPDIR: temp, HARNESS_HOOKS_IN_TEMP: '' };

  function tempRepo() {
    const repo = fs.mkdtempSync(path.join(temp, 'fixture-'));
    git(repo, ['init', '-q', '-b', 'main']);
    for (const [key, value] of [['user.email', 'dev@example.com'], ['user.name', 'Dev'], ['core.hooksPath', hooksDir]]) {
      git(repo, ['config', key, value]);
    }
    return repo;
  }

  test('a repository in the temp directory without a remote is not checked, its own hook still runs', () => {
    const repo = tempRepo();
    fs.mkdirSync(path.join(repo, '.git/hooks'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git/hooks/pre-commit'), '#!/bin/sh\necho ran > "$(git rev-parse --git-dir)/local-ran"\n', { mode: 0o755 });
    write(repo, '.env', 'A=1\n');
    passed(commit(repo, 'feat: fixture', inTemp));
    assert.ok(fs.existsSync(path.join(repo, '.git/local-ran')));
  });

  test('a remote, a repository outside the temp directory or the opt-in keep the checks', () => {
    const repo = tempRepo();
    write(repo, '.env', 'A=1\n');
    blocked(commit(repo, 'feat: fixture', { ...inTemp, HARNESS_HOOKS_IN_TEMP: '1' }), 'protected');
    passed(git(repo, ['remote', 'add', 'origin', newRemotePair().url]));
    blocked(commit(repo, 'feat: fixture', inTemp), 'protected');
    const outside = newRepo();
    write(outside, '.env', 'A=1\n');
    blocked(commit(outside, 'feat: env', inTemp), 'protected');
  });

  test('a worktree of a real repository placed in the temp directory is checked', () => {
    const main = newRepo();
    const tree = path.join(temp, 'tree');
    git(main, ['worktree', 'add', '-q', '-b', 'feature/x', tree]);
    write(tree, '.env', 'A=1\n');
    blocked(commit(tree, 'feat: env', inTemp), 'protected');
  });
});
