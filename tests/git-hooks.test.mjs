// The prohibitions must really block: every case drives real git through the hooks.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, describe, test } from 'node:test';
import { decide } from '../plugin/hooks/guard.mjs';
import { agentMarkers, cleanup, commit, commitOk, git, hooksDir, newDir, newRemotePair, newRepo, rebaseFeature, remove, write } from './helpers.mjs';

after(cleanup);

function blocked(res, rule) {
  assert.notEqual(res.status, 0, `expected a block, got success:\n${res.out}`);
  assert.match(res.stderr, new RegExp(`ЗАПРЕТ \\[${rule}\\]`), res.out);
}

function passed(res) {
  assert.equal(res.status, 0, `expected success, got:\n${res.out}`);
}

const twoTests = `import { expect, test } from 'vitest';
test('adds', () => { expect(1 + 1).toBe(2); });
test('subtracts', () => { expect(2 - 1).toBe(1); });
`;

describe('tests rule', () => {
  test('removing a test is blocked', () => {
    const repo = newRepo();
    write(repo, 'src/math.test.ts', twoTests);
    commitOk(repo, 'test: math');
    write(repo, 'src/math.test.ts', twoTests.split('\n').slice(0, 2).join('\n') + '\n');
    blocked(commit(repo), 'tests');
  });

  test('deleting a test file is blocked', () => {
    const repo = newRepo();
    write(repo, 'src/math.test.ts', twoTests);
    commitOk(repo, 'test: math');
    remove(repo, 'src/math.test.ts');
    blocked(commit(repo), 'tests');
  });

  // A merge that ends in a conflict is concluded by a commit, and the hook compared it with
  // HEAD: the session was blamed for the tests the merged branch had removed.
  describe('concluding a merge', () => {
    const pkg = (version, deps) => `${JSON.stringify({ name: 'x', version, dependencies: deps }, null, 2)}\n`;
    const tests = (...names) => names.map((name) => `test('${name}', () => {});\n`).join('');
    const clash = { ours: tests('one', 'two, ours', 'three'), theirs: tests('one', 'two, theirs') };
    // each side adds a test of its own, the branch switches one off. The marker is put
    // together at run time, as the fixtures below are: literally, it would stop this file.
    const off = ['test', 'skip'].join('.');
    const grow = { ours: tests('one', 'o'), theirs: `${off}('one', () => {});\n${tests('t')}`, both: `${off}('one', () => {});\n${tests('o', 't')}` };
    // both change the first test, the branch removes the last one away from the conflict
    const gap = '// 1\n// 2\n// 3\n// 4\n// 5\n';
    const trim = { base: `${tests('one')}${gap}${tests('two', 'three')}`, ours: `${tests('one, ours')}${gap}${tests('two', 'three')}`, theirs: `${tests('one, theirs')}${gap}${tests('two')}`, both: `${tests('one, both')}${gap}${tests('two')}` };
    // `theirs` removes two test files, adds CI and a dependency; `main` bumps the version.
    // Both change the notes, tests, a workflow and a test file one of them removed, and
    // both add the same new test file: seven conflicts, resolved the plain way.
    function conflict() {
      const repo = newRepo();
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
      commitOk(repo, 'test: math', { HARNESS_ALLOW: 'deps,protected' });
      git(repo, ['checkout', '-q', '-b', 'theirs']);
      remove(repo, 'src/math.test.ts');
      remove(repo, 'src/gone.test.ts');
      write(repo, 'src/both.test.ts', `${twoTests.split('\n').slice(0, 2).join('\n')}\n// end\n`);
      write(repo, 'src/clash.test.ts', clash.theirs);
      write(repo, 'src/grow.test.ts', grow.theirs);
      write(repo, 'src/trim.test.ts', trim.theirs);
      write(repo, 'src/same.test.ts', tests('same', 'theirs'));
      write(repo, '.gitlab-ci.yml', 'stages: [test]\n');
      write(repo, '.github/workflows/ci.yml', 'on: [push, pull_request]\n');
      write(repo, 'package.json', pkg('1.0.0', { a: '1.0.0', lodash: '4.0.0' }));
      write(repo, 'notes.txt', 'theirs\n');
      commitOk(repo, 'chore: what the others did', { HARNESS_ALLOW: 'tests,protected,deps' });
      git(repo, ['checkout', '-q', 'main']);
      write(repo, 'notes.txt', 'ours\n');
      write(repo, 'package.json', pkg('1.1.0', { a: '1.0.0' }));
      write(repo, 'src/both.test.ts', `// start\n${twoTests}// end\n`);
      write(repo, 'src/clash.test.ts', clash.ours);
      write(repo, 'src/grow.test.ts', grow.ours);
      write(repo, 'src/trim.test.ts', trim.ours);
      write(repo, 'src/gone.test.ts', tests('one', 'two, renamed'));
      write(repo, 'src/same.test.ts', tests('same', 'ours'));
      write(repo, '.github/workflows/ci.yml', 'on: workflow_dispatch\n');
      commitOk(repo, 'docs: notes', { HARNESS_ALLOW: 'protected' });
      assert.notEqual(git(repo, ['merge', '-q', 'theirs']).status, 0);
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

    test('what the branch brought is not the commit\'s, nor is a conflict resolved to one of the sides', () => {
      const repo = conflict();
      passed(commit(repo, 'merge: theirs'));
      assert.equal(git(repo, ['rev-list', '--count', '--merges', 'HEAD']).stdout.trim(), '1');
      assert.ok(!fs.existsSync(path.join(repo, '.git', 'harness-merge-index')));
    });

    test('a conflicted test put together by hand keeps the tests of both sides', () => {
      const repo = conflict();
      write(repo, 'src/clash.test.ts', tests('one', 'two, both', 'three'));
      passed(commit(repo, 'merge: theirs'));
    });

    test('its own tests lost in a conflict are the commit\'s: by hand, or with the branch\'s version taken whole', () => {
      const byHand = conflict();
      write(byHand, 'src/clash.test.ts', tests('one', 'two, both'));
      blocked(commit(byHand, 'merge: theirs'), 'tests');
      const taken = conflict();
      write(taken, 'src/clash.test.ts', clash.theirs);
      blocked(commit(taken, 'merge: theirs'), 'tests');
    });

    test('a test each side added is kept: dropped by hand or with the branch\'s version, it is the commit\'s', () => {
      const byHand = conflict();
      write(byHand, 'src/grow.test.ts', `${grow.theirs}// resolved\n`);
      blocked(commit(byHand, 'merge: theirs'), 'tests');
      const taken = conflict();
      write(taken, 'src/grow.test.ts', grow.theirs);
      blocked(commit(taken, 'merge: theirs'), 'tests');
      // a test switched off while resolving is new, the one the branch switched off is not
      const weak = conflict();
      write(weak, 'src/grow.test.ts', grow.both.replace("test('o'", `${off}('o'`));
      blocked(commit(weak, 'merge: theirs'), 'tests');
    });

    test('a protected file merged by hand goes to the human, left as this side has it does not', () => {
      const repo = conflict();
      write(repo, '.github/workflows/ci.yml', 'on: [push, workflow_dispatch]\n');
      blocked(commit(repo, 'merge: theirs'), 'protected');
      write(repo, '.github/workflows/ci.yml', 'on: workflow_dispatch\n');
      passed(commit(repo, 'merge: theirs'));
    });

    test('its own weakening is: a test dropped while resolving', () => {
      const repo = conflict();
      write(repo, 'src/own.test.ts', twoTests.split('\n').slice(0, 2).join('\n') + '\n');
      blocked(commit(repo, 'merge: theirs'), 'tests');
    });

    test('its own side thrown away is: a test file the branch never had', () => {
      const repo = conflict();
      remove(repo, 'src/own.test.ts');
      blocked(commit(repo, 'merge: theirs'), 'tests');
    });

    test('a dependency and a protected file of its own are', () => {
      const repo = conflict();
      write(repo, 'package.json', pkg('1.1.0', { a: '1.0.0', lodash: '4.0.0', 'left-pad': '1.0.0' }));
      blocked(commit(repo, 'merge: theirs'), 'deps');
      write(repo, 'package.json', pkg('1.1.0', { a: '1.0.0', lodash: '4.0.0' }));
      write(repo, '.gitlab-ci.yml', 'stages: [test, deploy]\n');
      blocked(commit(repo, 'merge: theirs'), 'protected');
    });
  });

  // Fixtures that the rules catch are assembled at run time: written out literally,
  // they would stop a commit of this very file once the hooks are installed.
  const call = (...parts) => `${parts.join('.')}(`;
  for (const marker of [call('test', 'skip'), call('test', 'only'), call('it', 'fixme'), call(`x${'it'}`), call('describe', 'skip')]) {
    test(`new ${marker} is blocked`, () => {
      const repo = newRepo();
      write(repo, 'src/math.test.ts', twoTests);
      commitOk(repo, 'test: math');
      write(repo, 'src/math.test.ts', `${twoTests}${marker}'later', () => {});\n`);
      blocked(commit(repo), 'tests');
    });
  }

  test('python: removed test and new skip marker are blocked', () => {
    const repo = newRepo();
    write(repo, 'tests/test_math.py', 'def test_add():\n    assert 1 + 1 == 2\n\ndef test_sub():\n    assert 2 - 1 == 1\n');
    commitOk(repo, 'test: math');
    write(repo, 'tests/test_math.py', 'def test_add():\n    assert 1 + 1 == 2\n');
    blocked(commit(repo), 'tests');
    write(repo, 'tests/test_math.py', `import pytest\n\ndef test_add():\n    assert 1 + 1 == 2\n\n@pytest.mark.${'skip'}\ndef test_sub():\n    assert 2 - 1 == 1\n`);
    blocked(commit(repo), 'tests');
  });

  test('editing a test body keeps the count and passes', () => {
    const repo = newRepo();
    write(repo, 'src/math.test.ts', twoTests);
    commitOk(repo, 'test: math');
    write(repo, 'src/math.test.ts', twoTests.replace('toBe(2)', 'toEqual(2)'));
    passed(commit(repo));
  });

  test('moving a test between files in one commit passes', () => {
    const repo = newRepo();
    write(repo, 'src/math.test.ts', twoTests);
    commitOk(repo, 'test: math');
    const lines = twoTests.split('\n');
    write(repo, 'src/math.test.ts', `${lines[0]}\n${lines[1]}\n`);
    write(repo, 'src/sub.test.ts', `${lines[0]}\n${lines[2]}\n`);
    passed(commit(repo));
  });

  test('removing playwright test.use / test.step is not a removed test', () => {
    const repo = newRepo();
    const spec = "import { test } from '@playwright/test';\ntest.use({ locale: 'ru' });\ntest('opens', async ({ page }) => {\n  await test.step('go', async () => {});\n});\n";
    write(repo, 'e2e/open.spec.ts', spec);
    commitOk(repo, 'test: e2e');
    write(repo, 'e2e/open.spec.ts', spec.replace("test.use({ locale: 'ru' });\n", '').replace("  await test.step('go', async () => {});\n", ''));
    passed(commit(repo));
  });

  test('a human can lift the rule for one command or for a repository', () => {
    const repo = newRepo();
    write(repo, 'src/math.test.ts', twoTests);
    commitOk(repo, 'test: math');
    remove(repo, 'src/math.test.ts');
    blocked(commit(repo), 'tests');
    passed(commit(repo, 'test: drop obsolete', { HARNESS_ALLOW: 'tests' }));

    write(repo, 'src/other.test.ts', twoTests);
    commitOk(repo, 'test: other');
    remove(repo, 'src/other.test.ts');
    git(repo, ['config', '--add', 'harness.allow', 'tests']);
    passed(commit(repo, 'test: drop other', { CLAUDECODE: '1' }));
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
  test('CI workflow changes are blocked', () => {
    const repo = newRepo();
    write(repo, '.github/workflows/ci.yml', 'name: ci\n');
    blocked(commit(repo), 'protected');
  });

  test('.env is blocked, .env.example is not', () => {
    const repo = newRepo();
    write(repo, '.env.example', 'API_URL=\n');
    passed(commit(repo));
    write(repo, 'packages/app/.env.local', 'API_URL=http://localhost\n');
    blocked(commit(repo), 'protected');
  });

  test('extra globs come from git config', () => {
    const repo = newRepo();
    git(repo, ['config', '--add', 'harness.protected', 'infra/*']);
    write(repo, 'infra/stack.yaml', 'x: 1\n');
    blocked(commit(repo), 'protected');
  });

  test('ordinary source files pass', () => {
    const repo = newRepo();
    write(repo, 'src/deploy-button.tsx', 'export const DeployButton = () => null;\n');
    passed(commit(repo));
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
    write(repo, 'src/math.test.ts', twoTests);
    commitOk(repo, 'test: math');
    remove(repo, 'src/math.test.ts');
    write(repo, 'src/config.ts', `export const key = '${awsKey}';\n`);
    const res = commit(repo);
    blocked(res, 'tests');
    blocked(res, 'secrets');
    assert.match(res.stderr, /^ {2}HARNESS_ALLOW=tests,secrets <та же команда>$/m);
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
  const agent = { CLAUDECODE: '1' };

  test('an agent session pushes a working branch, not the default one', () => {
    const { repo } = newRemotePair('main');
    git(repo, ['checkout', '-q', '-b', 'feature/x']);
    write(repo, 'a.txt', 'a\n');
    commitOk(repo, 'feat: a');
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
    const plain = git(repo, ['push', '-q']);
    passed(plain);
    assert.doesNotMatch(plain.stderr, /harness/);
    write(repo, 'a.txt', 'b\n');
    git(repo, ['add', '-A']);
    passed(git(repo, ['commit', '-q', '--amend', '-m', 'feat: a2']));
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
    passed(git(repo, ['push', '-q', 'origin', 'feature/x'], agent));
    write(repo, 'a.txt', 'b\n');
    git(repo, ['add', '-A']);
    passed(git(repo, ['commit', '-q', '--amend', '-m', 'feat: a2']));
    blocked(git(repo, ['push', '-q', '--force-with-lease', 'origin', 'feature/x'], agent), 'force-push');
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
    passed(git(repo, ['push', '-q', 'origin', 'feature/x'], agent));
  });

  test('an agent session deletes nothing on the remote, a person does', () => {
    const { repo } = newRemotePair('main');
    git(repo, ['checkout', '-q', '-b', 'feature/x']);
    write(repo, 'a.txt', 'a\n');
    commitOk(repo, 'feat: a');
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
  const agent = { CLAUDECODE: '1' };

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
    git(repo, ['remote', 'add', 'origin', 'https://example.com/x.git']);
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
