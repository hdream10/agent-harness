// The prohibitions must really block: every case drives real git through the hooks.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { agentMarkers, cleanup, commit, commitOk, git, newRemotePair, newRepo, remove, write } from './helpers.mjs';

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
  const signed = [
    'feat: x\n\nCo-Authored-By: Claude Opus <noreply@anthropic.com>',
    'feat: x\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)',
    'feat: x\n\nCo-authored-by: Codex <codex@openai.com>',
    'feat: x\n\nGenerated by ChatGPT',
    'feat: x\n\nAssisted-by: Cursor <cursoragent@cursor.com>',
  ];
  for (const message of signed) {
    test(`blocked: ${JSON.stringify(message.split('\n').pop())}`, () => {
      const repo = newRepo();
      write(repo, 'a.txt', 'a\n');
      blocked(commit(repo, message), 'ai-signature');
    });
  }

  const clean = [
    'fix(call): release the camera on hangup',
    'feat: x\n\nCo-authored-by: Ivan Petrov <ivan@example.com>',
    'fix: selection created by cursor drag',
    'docs: describe the codex adapter',
  ];
  for (const message of clean) {
    test(`passes: ${JSON.stringify(message.split('\n').pop())}`, () => {
      const repo = newRepo();
      write(repo, 'a.txt', 'a\n');
      passed(commit(repo, message));
    });
  }
});

describe('pre-push', () => {
  test('a working branch can be pushed, the default branch cannot', () => {
    const { repo } = newRemotePair('main');
    git(repo, ['checkout', '-q', '-b', 'feature/x']);
    write(repo, 'a.txt', 'a\n');
    commitOk(repo, 'feat: a');
    passed(git(repo, ['push', '-q', 'origin', 'feature/x']));
    blocked(git(repo, ['push', '-q', 'origin', 'feature/x:main']), 'push-main');
    git(repo, ['checkout', '-q', 'main']);
    git(repo, ['merge', '-q', '--ff-only', 'feature/x']);
    blocked(git(repo, ['push', '-q']), 'push-main');
  });

  test('the block tells a human the exact command that lifts it', () => {
    const { repo } = newRemotePair('main');
    write(repo, 'a.txt', 'a\n');
    commitOk(repo, 'feat: a');
    const plain = git(repo, ['push', '-q']);
    blocked(plain, 'push-main');
    assert.match(plain.stderr, /^ {2}HARNESS_ALLOW=push-main git push origin main$/m);
    assert.match(plain.stderr, /^ {2}git config --add harness\.allow push-main\b/m);
    git(repo, ['checkout', '-q', '-b', 'feature/x']);
    const renamed = git(repo, ['push', '-q', 'origin', 'feature/x:main']);
    assert.match(renamed.stderr, /^ {2}HARNESS_ALLOW=push-main git push origin feature\/x:main$/m);
    passed(git(repo, ['push', '-q', 'origin', 'main'], { HARNESS_ALLOW: 'push-main' }));
  });

  test('the repository switch for the default branch works for a person, not for an agent session', () => {
    const { repo } = newRemotePair('main');
    write(repo, 'a.txt', 'a\n');
    commitOk(repo, 'feat: a');
    git(repo, ['config', '--add', 'harness.allow', 'push-main']);
    for (const name of agentMarkers) {
      const res = git(repo, ['push', '-q', 'origin', 'main'], { [name]: '1' });
      blocked(res, 'push-main');
      assert.match(res.stderr, /harness\.allow здесь не действует/, name);
      assert.match(res.stderr, /^ {2}HARNESS_ALLOW=push-main git push origin main$/m);
      assert.doesNotMatch(res.stderr, /git config --add harness\.allow/);
    }
    passed(git(repo, ['push', '-q', 'origin', 'main'], { CLAUDECODE: '1', HARNESS_ALLOW: 'push-main' }));
    write(repo, 'b.txt', 'b\n');
    commitOk(repo, 'feat: b');
    const person = git(repo, ['push', '-q', 'origin', 'main']);
    passed(person);
    assert.match(person.stderr, /правило снято человеком/);
  });

  test('the default branch is taken from origin/HEAD, not from its name', () => {
    const { repo } = newRemotePair('next');
    write(repo, 'a.txt', 'a\n');
    commitOk(repo, 'feat: a');
    blocked(git(repo, ['push', '-q', 'origin', 'next']), 'push-main');
    passed(git(repo, ['push', '-q', 'origin', 'next:main']));
  });

  test('the default branch is asked from the remote when origin/HEAD is not recorded', () => {
    const { remote } = newRemotePair('develop');
    const repo = newRepo();
    write(repo, 'a.txt', 'a\n');
    commitOk(repo, 'feat: a');
    git(repo, ['remote', 'add', 'origin', remote]);
    assert.notEqual(git(repo, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']).status, 0);
    blocked(git(repo, ['push', '-q', '--force', 'origin', 'main:develop']), 'push-main');
  });

  test('force push is blocked', () => {
    const { repo } = newRemotePair('main');
    git(repo, ['checkout', '-q', '-b', 'feature/x']);
    write(repo, 'a.txt', 'a\n');
    commitOk(repo, 'feat: a');
    passed(git(repo, ['push', '-q', 'origin', 'feature/x']));
    write(repo, 'a.txt', 'b\n');
    git(repo, ['add', '-A']);
    passed(git(repo, ['commit', '-q', '--amend', '-m', 'feat: a2']));
    blocked(git(repo, ['push', '-q', '--force-with-lease', 'origin', 'feature/x']), 'force-push');
    passed(git(repo, ['push', '-q', '--force', 'origin', 'feature/x'], { HARNESS_ALLOW: 'force-push' }));
  });

  test('commits signed by an AI are not published', () => {
    const { repo } = newRemotePair('main');
    git(repo, ['checkout', '-q', '-b', 'feature/x']);
    write(repo, 'a.txt', 'a\n');
    git(repo, ['add', '-A']);
    passed(git(repo, ['commit', '-q', '--no-verify', '-m', 'feat: a\n\nCo-Authored-By: Claude <noreply@anthropic.com>']));
    blocked(git(repo, ['push', '-q', 'origin', 'feature/x']), 'ai-signature');
  });

  test('deleting a working branch on the remote passes', () => {
    const { repo } = newRemotePair('main');
    git(repo, ['checkout', '-q', '-b', 'feature/x']);
    write(repo, 'a.txt', 'a\n');
    commitOk(repo, 'feat: a');
    passed(git(repo, ['push', '-q', 'origin', 'feature/x']));
    passed(git(repo, ['push', '-q', 'origin', '--delete', 'feature/x']));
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
