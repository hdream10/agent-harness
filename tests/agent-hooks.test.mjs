// Agent-side layer: the PreToolUse guard, the push checks, verify and the installer.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { baseEnv, cleanup, commitOk, git, home, hooksDir, tmpRoot, newDir, newRemotePair, newRepo, rebaseFeature, remove, useGuardHooks, write } from './helpers.mjs';
import { decide, splitCommands } from '../plugin/hooks/guard.mjs';
import { claudeSettingsPath, gitHooksStatus, installGitHooks, setClaudeAttribution, supportsConfigHooks, uninstallGitHooks } from '../plugin/scripts/install.mjs';
import { protectedMatcher, repoState, sessionEdits, stateDirs } from '../plugin/scripts/lib.mjs';

after(cleanup);

const plugin = path.resolve(import.meta.dirname, '../plugin');
const bash = (cwd, command) => ({ tool_name: 'Bash', tool_input: { command }, cwd });
const verdict = (cwd, command, host) => decide(bash(cwd, command), host);
const hosts = ['claude', 'codex'];
const patchOf = (...files) => `*** Begin Patch\n${files.map((file) => `*** Update File: ${file}\n@@\n-a\n+b\n`).join('')}*** End Patch`;

function denies(res, rule, about) {
  assert.equal(res?.decision, 'deny', about);
  assert.ok(res.reason.startsWith(`harness: ЗАПРЕТ [${rule}] `), `${about}: ${res.reason}`);
}

function runScript(script, args, { cwd, input, env = {} } = {}) {
  const res = spawnSync('node', [path.join(plugin, script), ...args], {
    cwd,
    input: input === undefined ? undefined : JSON.stringify(input),
    env: { ...baseEnv, ...env },
    encoding: 'utf8',
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

describe('Git work in agent hooks', () => {
  // Count real Git commands rather than timing the hooks on a small fixture.
  function fixture() {
    const cwd = newRepo({ hooks: false });
    const env = { HARNESS_HOME: newDir(), GIT_TRACE2_EVENT: path.join(newDir(), 'git.jsonl') };
    write(cwd, 'pending.js', 'pending\n');
    function hook(name, input, host = 'claude') {
      const res = runScript(`hooks/${name}.mjs`, ['--host', host], { cwd, env, input: { cwd, ...input } });
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stderr, '');
      return res.stdout;
    }
    function commands() {
      if (!fs.existsSync(env.GIT_TRACE2_EVENT)) return [];
      return fs.readFileSync(env.GIT_TRACE2_EVENT, 'utf8').trim().split('\n').map(JSON.parse)
        .filter((entry) => entry.event === 'cmd_name').map((entry) => entry.name);
    }
    const startTime = () => JSON.parse(fs.readFileSync(path.join(cwd, '.git/harness/session-s1.json'), 'utf8')).at;
    return { cwd, env, hook, commands, startTime };
  }

  function noScan(commands) {
    assert.ok(commands.length, 'missing Git trace');
    assert.deepEqual(commands.filter((cmd) => ['ls-files', 'diff', 'hash-object'].includes(cmd)), []);
  }

  test('startup without an id, startup and resume warn about inactive hooks without scanning the tree', () => {
    const { hook, commands, startTime } = fixture();
    const start = (input) => JSON.parse(hook('session-start', input, 'codex')).hookSpecificOutput.additionalContext;
    assert.match(start({ source: 'startup' }), /git-хуки harness не установлены/);
    assert.match(start({ source: 'startup', session_id: 's1' }), /git-хуки harness не установлены/);
    const at = startTime();
    assert.ok(Number.isFinite(at));
    assert.match(start({ source: 'resume', session_id: 's1' }), /git-хуки harness не установлены/);
    assert.equal(startTime(), at);
    noScan(commands());
  });

  test('first and repeated edits without review keep the start time and files without scanning the tree', () => {
    const { cwd, env, hook, commands, startTime } = fixture();
    const edit = (file) => hook('guard', { session_id: 's1', tool_name: 'Edit', tool_input: { file_path: path.join(cwd, file) } });
    assert.equal(edit('pending.js'), '');
    const at = startTime();
    assert.ok(Number.isFinite(at));
    assert.equal(edit('other.js'), '');
    assert.equal(startTime(), at);
    assert.deepEqual([...sessionEdits('s1', env).files.keys()], ['pending.js', 'other.js'].map((file) => path.join(fs.realpathSync(cwd), file)));
    noScan(commands());
  });

  test('ls without a transcript runs no Git commands', () => {
    const { cwd, hook, commands } = fixture();
    assert.equal(hook('guard', { ...bash(cwd, 'ls'), session_id: 's1' }, 'codex'), '');
    assert.deepEqual(commands(), []);
  });

  test('startup checks a default installation with one git config call', () => {
    const { env, hook, commands } = fixture();
    env.GIT_CONFIG_GLOBAL = path.join(newDir(), 'gitconfig');
    installGitHooks({ env: { ...baseEnv, ...env, GIT_TRACE2_EVENT: undefined } });
    assert.equal(hook('session-start', { session_id: 's1' }, 'codex'), '');
    assert.equal(commands().filter((cmd) => cmd === 'config').length, 1);
  });
});

describe('guard: command parsing', () => {
  test('quotes and heredocs do not leak commands', () => {
    assert.deepEqual(splitCommands('git commit -m "a; git push --force" && ls'), [['git', 'commit', '-m', 'a; git push --force'], ['ls']]);
    assert.deepEqual(splitCommands("cat <<'EOF' > notes.md\ngit push --force\nEOF\necho done"), [['cat', '>', 'notes.md'], ['echo', 'done']]);
  });

  test('sh -c bodies are unwrapped', () => {
    const commands = splitCommands('bash -c "git push --force origin x"');
    assert.ok(commands.some((words) => words.join(' ') === 'git push --force origin x'));
  });
});

describe('guard: bypass attempts are denied, nobody is asked', () => {
  const repo = newRepo();
  const cases = [
    'HARNESS_ALLOW=tests git commit -m "x"',
    'git commit --no-verify -m "x"',
    'git commit -nm "x"',
    'git -c core.hooksPath=/dev/null commit -m "x"',
    'git config --global core.hooksPath /tmp/none',
    'git config --add harness.allow tests',
    'git config --global --remove-section hook.harness-pre-push',
    'GIT_CONFIG_GLOBAL=/dev/null git push origin feature/x',
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m "x"',
    'git send-pack origin feature/x',
    'CLAUDECODE= ./release.sh',
    'env -u CLAUDECODE -u AI_AGENT ./release.sh',
    'unset CODEX_THREAD_ID CODEX_SANDBOX; ./release.sh',
    'env -i PATH=/usr/bin ./release.sh',
  ];
  for (const command of cases) {
    test(command, () => {
      for (const host of hosts) denies(verdict(repo, command, host), 'bypass', host);
    });
  }

  // A session that works without a person at hand must not stop at a question nobody answers.
  test('the denial tells the agent how to go on without waiting for an answer', () => {
    const { reason } = verdict(repo, 'git commit --no-verify -m "x"');
    assert.doesNotMatch(reason, /Это решает только человек/);
    assert.match(reason, /выполни без/i);
    assert.match(reason, /оставь команду пользователю в отчёте/);
    assert.match(reason, /продолжай остальное/);
  });

  test('reading about the switch is not using it', () => {
    assert.equal(verdict(repo, 'grep -rn HARNESS_ALLOW README.md'), null);
    assert.equal(verdict(repo, 'echo "$GIT_CONFIG_GLOBAL"'), null);
    assert.equal(verdict(repo, 'test -n "$CLAUDECODE" && echo agent'), null);
    assert.equal(verdict(repo, 'env | grep CODEX_THREAD_ID'), null);
    denies(verdict(repo, 'env HARNESS_ALLOW=all git commit -m "x"'), 'bypass');
  });

  // `git config harness.allow` was guarded, the same line written into the file was not.
  test('the config and the hooks of git are not written around `git config`', () => {
    for (const command of [
      "printf '[harness]\\n\\tallow = all\\n' >> .git/config",
      'echo "[harness]" | tee -a .git/config',
      'sed -i "" "s/hooksPath.*//" ~/.gitconfig',
      'cp /tmp/empty .git/hooks/pre-commit',
      'chmod -x .git/hooks/pre-push',
      'python3 -c "open(\'.git/config\', \'a\').write(\'x\')"',
      'rm -rf .git/hooks',
      'mv .git/hooks /tmp/x',
      'rm -rf ~/.harness/git-hooks',
      'echo x >> ~/.config/git/config',
      'echo x >>.git/config',
      'if [ -d .git/hooks ]; then rm -rf .git/hooks; fi',
      'sh -c "chmod -x .git/hooks/pre-commit"',
      'ln -sf /tmp/x .git/hooks/pre-commit',
      'perl -i -pe "s/x//" .git/config',
      'git config --remove-section harness',
      'git config --rename-section hook.harness-pre-commit old',
      'git config --global --edit',
      'git config -e',
      // a redirect glued to the word before it, a shell given flags, a search that deletes
      'echo x>>.git/config',
      'echo "[core]">>.git/config',
      'printf x>.git/hooks/pre-commit',
      'bash -lc "rm -rf .git/hooks"',
      'bash -ce "rm -rf .git/hooks"',
      'git config core.hooksPath get',
      'find .git/hooks -type f -delete',
    ]) {
      for (const host of hosts) denies(verdict(repo, command, host), 'bypass', `${host}: ${command}`);
    }
    for (const command of ['cat .git/config', 'ls -la .git/hooks/', 'sed -n 1,5p .git/config', 'grep -n hooksPath ~/.gitconfig', 'cat plugin/git-hooks/checks/pre-commit', 'echo done > notes/git-config.txt', 'cd src && cat ../.git/config',
      'if [ -f .git/hooks/pre-commit ]; then cat .git/hooks/pre-commit; fi', 'for f in .git/hooks/*; do echo $f; done', 'shasum .git/hooks/pre-commit', 'sort .git/config',
      'git commit -m "docs: explain >> .git/config"', 'cp .git/hooks/pre-commit /tmp/copy', 'cat .git/config 2>/dev/null', 'node tools/show.mjs .git/config',
      'git config --remove-section branch.old', 'git config --get user.name',
      // reading through a shell, reading a setting of the hooks
      'sh -c "cat .git/config"', 'bash -lc "ls .git/hooks"', 'find .git/hooks -type f', 'git config --get core.hooksPath', 'git config --get-all harness.allow',
      'git config core.hooksPath', 'git config --global core.hooksPath', 'git config get harness.allow', 'git config list']) {
      assert.equal(verdict(repo, command), null, command);
    }
    const edit = (file) => decide({ tool_name: 'Edit', tool_input: { file_path: file }, cwd: repo });
    denies(edit(path.join(repo, '.git/config')), 'bypass');
    assert.match(edit(path.join(repo, '.git/config')).reason, /настроек или хуков git/);
    denies(edit(path.join(repo, '.git/hooks/pre-commit')), 'bypass');
    denies(edit(path.join(home, '.gitconfig')), 'bypass');
    denies(edit(path.join(home, '.config/git/config')), 'bypass');
    denies(edit(path.join(home, '.harness/git-hooks/checks/pre-commit')), 'bypass');
    git(repo, ['config', 'core.hooksPath', 'tools/githooks']);
    denies(edit(path.join(repo, 'tools/githooks/pre-commit')), 'bypass');
    git(repo, ['config', '--unset', 'core.hooksPath']);
    assert.equal(edit(path.join(repo, 'tools/githooks/pre-commit')), null);
    assert.equal(edit(path.join(repo, 'src/config')), null);
    assert.equal(decide({ tool_name: 'Write', tool_input: { file_path: path.join(newDir(), 'config') }, cwd: newDir() }), null);
  });

  test('an edit tool on the config or the hooks of git is denied in both agents, with what to do instead', () => {
    const own = newRepo();
    git(own, ['config', 'core.hooksPath', 'tools/githooks']);
    for (const file of ['.git/config', '.git/hooks/pre-commit', 'tools/githooks/pre-commit']) {
      for (const host of hosts) {
        for (const [tool, input] of [['Edit', { file_path: path.join(own, file) }], ['Write', { file_path: path.join(own, file) }], ['apply_patch', { command: patchOf(file) }]]) {
          const res = decide({ tool_name: tool, tool_input: input, cwd: own }, host);
          denies(res, 'bypass', `${host} ${tool} ${file}`);
          assert.ok(res.reason.includes(file), res.reason);
          assert.match(res.reason, /не правь/i);
          assert.match(res.reason, /опиши её пользователю в отчёте/);
          assert.doesNotMatch(res.reason, /Это решает только человек/);
        }
      }
    }
  });

  // The default branch was closed for a push and open for a merge of the request into it.
  test('merging and approving a request is the human\'s call', () => {
    const tool = (name, ...words) => [name, ...words].join(' ');
    const merges = [
      tool('gh', 'pr', 'merge', '12', '--squash'),
      tool('glab', 'mr', 'merge', '12'),
      tool('glab', 'mr', 'approve', '12'),
      tool('gh', 'pr', 'review', '12', '--approve'),
      tool('gh', 'api', '-X', 'PUT', 'repos/o/r/pulls/12/merge'),
      tool('cd', '.', '&&', 'glab', 'api', '-X', 'POST', 'projects/1/merge_requests/12/approve'),
      tool('gh', 'pr', '-R', 'o/r', 'merge', '12'),
      tool('glab', 'mr', 'accept', '12'),
      tool('gh', 'api', '--method', 'PUT', 'repos/o/r/pulls/12/merge'),
      tool('gh', 'api', '-XPUT', 'repos/o/r/pulls/12/merge'),
      tool('gh', 'api', 'repos/o/r/pulls/12/reviews', '-f', 'event=APPROVE'),
      tool('gh', 'api', 'repos/o/r/pulls/12/reviews', '-fevent=APPROVE'),
      tool('gh', 'api', 'repos/o/r/pulls/12/reviews', '--input', 'review.json'),
      tool('gh', 'api', 'graphql', '-f', 'query=mutation{mergePullRequest(input:{})}'),
      tool('gh', 'api', 'graphql', '-f', "query='mutation{addPullRequestReview(input:{event:APPROVE}){clientMutationId}}'"),
      // behind the words of the shell
      tool('if', 'true;', 'then', 'gh', 'pr', 'merge', '12;', 'fi'),
      tool('for', 'n', 'in', '1', '2;', 'do', 'glab', 'mr', 'merge', '$n;', 'done'),
    ];
    for (const command of merges) {
      const asked = verdict(repo, command);
      assert.equal(asked?.decision, 'ask', command);
      assert.match(asked.reason, /\[merge\]/);
      assert.equal(verdict(repo, command, 'codex').decision, 'deny', command);
    }
    const harmless = [
      tool('gh', 'pr', 'view', '12'),
      tool('gh', 'pr', 'create', '--title', '"feat: x"', '--body', '"y"'),
      tool('glab', 'mr', 'list'),
      tool('gh', 'pr', 'review', '12', '--comment', '-b', '"see line 4"'),
      tool('gh', 'api', 'repos/o/r/pulls/12'),
      tool('echo', 'gh', 'pr', 'merge'),
      // reading the reviews and the approvals of a request, and a comment sent as a review
      tool('gh', 'api', 'repos/o/r/pulls/12/reviews'),
      tool('glab', 'api', 'projects/1/merge_requests/12/approvals'),
      tool('gh', 'api', '-X', 'GET', 'repos/o/r/pulls/12/merge'),
      tool('gh', 'api', 'repos/o/r/pulls/12/reviews', '-f', 'event=COMMENT', '-f', 'body=x'),
      tool('gh', 'issue', 'list'),
      // the words are looked for in the address and in the event, not in a text that is sent
      tool('gh', 'api', 'repos/o/r/issues/1/comments', '-f', 'body=see src/merge.ts'),
      tool('gh', 'api', 'repos/o/r/pulls/12/reviews', '-f', 'event=COMMENT', '-f', 'body=approve'),
      tool('gh', 'api', 'graphql', '-f', 'query={viewer{login}}'),
      // asking which reviews approved is reading, and so is a mutation that only comments
      tool('gh', 'api', 'graphql', '-f', "query='{repository(owner:\"o\",name:\"r\"){pullRequest(number:1){reviews(states:APPROVED){totalCount}}}}'"),
      tool('glab', 'api', 'graphql', '-f', "query='{project(fullPath:\"o/r\"){mergeRequest(iid:\"1\"){approvedBy{nodes{username}}}}}'"),
      tool('gh', 'api', 'graphql', '-f', "query='mutation{addComment(input:{body:\"approved by me\"}){clientMutationId}}'"),
    ];
    for (const command of harmless) assert.equal(verdict(repo, command), null, command);
  });

  test('Codex has no question to the human: the denied merge tells the agent to ask it', () => {
    const res = verdict(repo, ['gh', 'pr', 'merge', '12'].join(' '), 'codex');
    denies(res, 'merge');
    assert.match(res.reason, /задай вопрос/);
  });

  test('dry-run push and ordinary commits are not a bypass', () => {
    assert.equal(verdict(repo, 'git commit -m "feat: x"'), null);
    assert.equal(verdict(repo, 'git commit -am "feat: x"'), null);
    assert.equal(verdict(repo, 'git config user.name'), null);
  });
});

describe('guard: push', () => {
  beforeEach(useGuardHooks);
  const { repo } = newRemotePair('main');
  git(repo, ['checkout', '-q', '-b', 'feature/x']);

  const denied = [
    ['git push origin main', 'push-main'],
    ['git push origin feature/x:main', 'push-main'],
    ['git push origin HEAD:refs/heads/main', 'push-main'],
    ['cd . && git push origin main', 'push-main'],
    ['git push --force origin feature/x', 'force-push'],
    ['git push -f', 'force-push'],
    ['git push --force-with-lease origin feature/x', 'force-push'],
    ['git push origin +feature/x', 'force-push'],
    ['sh -c "git push --force origin feature/x"', 'force-push'],
    ['git push origin --delete feature/x', 'force-push'],
    ['git push origin :feature/x', 'force-push'],
    ['git push --prune origin', 'force-push'],
  ];
  for (const [command, rule] of denied) {
    test(`denied: ${command}`, () => {
      const res = verdict(repo, command);
      assert.equal(res?.decision, 'deny');
      assert.match(res.reason, new RegExp(`\\[${rule}\\]`));
    });
  }

  const allowed = [
    'git push origin feature/x',
    'git push -u origin HEAD',
    'git push',
    'git commit -m "docs: never git push --force to main"',
    'echo "git push origin main"',
  ];
  for (const command of allowed) {
    test(`allowed: ${command}`, () => assert.equal(verdict(repo, command), null));
  }

  test('a push outside any repository does not create review state', () => {
    const cwd = newDir('plain');
    const config = newDir('config');
    write(config, 'gitconfig', '[core]\n\thooksPath = "' + hooksDir + '"\n');
    const env = { HARNESS_HOME: tmpRoot, GIT_CONFIG_GLOBAL: path.join(config, 'gitconfig') };
    const input = { ...bash(cwd, 'git push origin feature/x'), session_id: 'unbound' };
    const result = runScript('hooks/guard.mjs', [], { cwd, env, input });
    assert.deepEqual(result, { status: 0, stdout: '', stderr: '' });
    assert.deepEqual(fs.readdirSync(cwd), []);
  });

  test('plain push from the default branch is denied', () => {
    const pair = newRemotePair('next');
    assert.match(verdict(pair.repo, 'git push').reason, /\[push-main\]/);
    assert.match(verdict(pair.repo, 'git push origin HEAD').reason, /\[push-main\]/);
    assert.equal(verdict(pair.repo, 'git push origin next:main'), null);
    assert.equal(verdict(pair.repo, 'git push --tags'), null);
    assert.match(verdict(pair.repo, 'git push --all origin').reason, /\[push-main\]/);
  });

  test('without a recorded origin/HEAD the remote is asked, then the usual names apply', () => {
    const { url } = newRemotePair('develop');
    const repo = newRepo();
    git(repo, ['remote', 'add', 'origin', url]);
    assert.match(verdict(repo, 'git push origin main:develop').reason, /\[push-main\].*origin\/develop/);
    assert.equal(verdict(repo, 'git push origin main:feature/x'), null);

    // a repository in a directory of this machine is not the remote
    const local = newRemotePair('main');
    git(local.repo, ['remote', 'set-url', 'origin', local.remote]);
    assert.equal(verdict(local.repo, 'git push origin main'), null);
    assert.equal(verdict(local.repo, 'git push --force origin main'), null);
    assert.equal(verdict(local.repo, `git push ${local.remote} main`), null);

    const offline = newRepo();
    git(offline, ['remote', 'add', 'origin', '/nonexistent/remote.git']);
    assert.match(verdict(offline, 'git push origin main').reason, /\[push-main\]/);
    assert.match(verdict(offline, 'git push -u origin HEAD').reason, /\[push-main\]/);
    assert.equal(verdict(offline, 'git push origin main:feature/x'), null);
  });

  test('no repository switch opens the default branch to the agent', () => {
    const pair = newRemotePair('main');
    for (const value of ['push-main', 'all']) {
      git(pair.repo, ['config', '--replace-all', 'harness.allow', value]);
      for (const host of [undefined, 'codex']) {
        const res = verdict(pair.repo, 'git push origin main', host);
        assert.equal(res.decision, 'deny');
        assert.match(res.reason, /\[push-main\]/);
      }
    }
  });

  test('a repository-level decision of the human on another rule is respected', () => {
    const pair = newRemotePair('main');
    assert.match(verdict(pair.repo, 'git push --force origin feature/x').reason, /\[force-push\]/);
    git(pair.repo, ['config', '--add', 'harness.allow', 'force-push']);
    assert.equal(verdict(pair.repo, 'git push --force origin feature/x'), null);
  });
});

describe('guard: AI signatures', () => {
  const repo = newRepo();
  const denied = [
    'git commit -m "feat: x" -m "Co-Authored-By: Claude <noreply@anthropic.com>"',
    'git commit -m "$(cat <<\'EOF\'\nfeat: x\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\nEOF\n)"',
    'gh pr create --title "x" --body "Generated with Codex"',
    'glab mr create --description "Co-authored-by: Codex <noreply@openai.com>"',
    'gh pr create --title "x" --body="Generated with Codex"',
    'git commit -m"Generated with Codex"',
    'gh pr comment 12 -b"Generated with Codex"',
    'git commit -m "feat: x\\n\\nCo-authored-by: Claude"',
    'git commit -F - <<EOF\nfeat: x\n\nGenerated by ChatGPT\nEOF',
  ];
  for (const command of denied) {
    test(`denied: ${command.split('\n')[0].slice(0, 60)}`, () => assert.match(verdict(repo, command).reason, /\[ai-signature\]/));
  }
  test('clean messages and unrelated commands pass', () => {
    assert.equal(verdict(repo, 'git commit -m "fix: selection created by cursor drag"'), null);
    assert.equal(verdict(repo, 'grep -r "Co-Authored-By: Claude" docs/'), null);
    // a quote inside the subject does not start a message
    assert.equal(verdict(repo, 'git commit -m \'fix: the "created by Codex" label\''), null);
    assert.equal(verdict(repo, 'gh pr create --title "x" --body "The summary is generated with the OpenAI API"'), null);
  });
});

describe('guard: dependencies', () => {
  const repo = newRepo();
  write(repo, 'package.json', JSON.stringify({ name: 'x', dependencies: { react: '^19.0.0' } }));

  test('a new package needs a recorded reason', () => {
    assert.match(verdict(repo, 'npm install left-pad').reason, /\[deps\].*left-pad/s);
    assert.match(verdict(repo, 'pnpm add -D @scope/tool@^2.0.0').reason, /@scope\/tool(?!@)/);
    fs.mkdirSync(path.join(repo, '.git/harness'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git/harness/deps'), 'left-pad: выравнивание в отчётах, своего аналога нет\n');
    assert.equal(verdict(repo, 'npm install left-pad'), null);
  });

  test('existing packages, bare installs and global tools pass', () => {
    for (const command of ['npm install', 'npm ci', 'npm i react@19', 'yarn add ./packages/local', 'npm install -g serve', 'npx playwright test']) {
      assert.equal(verdict(repo, command), null, command);
    }
  });
});

describe('guard: protected files', () => {
  const repo = newRepo();
  const edit = (file, tool = 'Edit') => decide({ tool_name: tool, tool_input: { file_path: path.join(repo, file) }, cwd: repo });

  // A call of every editing tool on the files, in both agents.
  const calls = (cwd, ...files) =>
    hosts.flatMap((host) => [
      ...['Edit', 'Write'].flatMap((tool) => files.map((file) => [`${host} ${tool} ${file}`, decide({ tool_name: tool, tool_input: { file_path: path.join(cwd, file) }, cwd }, host)])),
      [`${host} apply_patch ${files}`, decide({ tool_name: 'apply_patch', tool_input: { command: patchOf(...files) }, cwd }, host)],
    ]);
  const free = (cwd, ...files) => calls(cwd, ...files).forEach(([about, res]) => assert.equal(res, null, about));
  const closed = (cwd, file) => calls(cwd, file).forEach(([about, res]) => denies(res, 'protected', about));

  test('secrets are denied, CI and ordinary files are free', () => {
    assert.equal(edit('.github/workflows/ci.yml'), null);
    denies(edit('.env', 'Write'), 'protected');
    assert.equal(edit('.env.example', 'Write'), null);
    assert.equal(edit('src/deploy-button.tsx'), null);
  });

  test('codex apply_patch is covered: secrets denied, CI free', () => {
    const patch = (file) => decide({ tool_name: 'apply_patch', tool_input: { command: patchOf(file) }, cwd: repo }, 'codex');
    denies(patch('.env'), 'protected');
    assert.match(patch('.env').reason, /\.env/);
    assert.equal(patch('.gitlab-ci.yml'), null);
  });

  test('CI, deploy, quality gates and the paths of harness.protected are free in both agents', () => {
    const own = newRepo();
    git(own, ['config', '--add', 'harness.protected', 'docs/rules/*']);
    free(own, '.github/workflows/ci.yml', '.gitlab-ci.yml', 'deploy/app.yaml', 'infra/main.tf', '.husky/pre-commit', 'lefthook.yml', 'docs/rules/a.md');
  });

  test('a file with secrets is denied in both agents, with what to do instead; its example is free', () => {
    for (const file of ['.env', 'apps/api/.env.local', 'certs/server.pem', '.npmrc']) closed(repo, file);
    const { reason } = edit('apps/api/.env');
    assert.match(reason, /apps\/api\/\.env/);
    assert.match(reason, /не правь/i);
    assert.match(reason, /опиши в отчёте, какую переменную добавить/);
    assert.match(reason, /обнови пример/);
    assert.doesNotMatch(reason, /Это решает только человек/);
    free(repo, '.env.example', 'apps/api/.env.example');
  });

  test('a patch of a CI file and a file with secrets is denied and names the secret only', () => {
    for (const host of hosts) {
      const res = decide({ tool_name: 'apply_patch', tool_input: { command: patchOf('.gitlab-ci.yml', '.env', 'src/a.js') }, cwd: repo }, host);
      denies(res, 'protected', host);
      assert.match(res.reason, /\.env/);
      assert.doesNotMatch(res.reason, /gitlab-ci|src\/a\.js/);
    }
  });

  test('the human lifts the rule for a repository', () => {
    const own = newRepo();
    closed(own, '.env');
    git(own, ['config', '--add', 'harness.allow', 'protected']);
    free(own, '.env');
  });

  test('a CI edit counts as an edit of the session, a denied one does not', () => {
    const [own, harnessHome] = [newRepo(), newDir()];
    const call = (file) => runScript('hooks/guard.mjs', [], { cwd: own, input: { session_id: 's1', cwd: own, tool_name: 'Edit', tool_input: { file_path: path.join(own, file) } }, env: { HARNESS_HOME: harnessHome } });
    assert.equal(JSON.parse(call('.env').stdout).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(call('.gitlab-ci.yml').stdout, '');
    const { files } = sessionEdits('s1', { HARNESS_HOME: harnessHome });
    assert.deepEqual([...files.keys()], [path.join(fs.realpathSync(own), '.gitlab-ci.yml')]);
  });

  // The list has two readers, the guard and the commit hook: a file one of them lets through and
  // the other stops would leave the agent with an edit it cannot commit.
  test('the guard and the commit hook divide the list alike', () => {
    const own = newRepo();
    for (const glob of ['docs/rules/*', 'certs/own.pem', '!fixtures/*.pem', '!deploy/demo/*']) git(own, ['config', '--add', 'harness.protected', glob]);
    const inGates = protectedMatcher(own, 'gates');
    const parts = {
      '.github/workflows/ci.yml': 'gates',
      'apps/web/.gitlab-ci.yml': 'gates',
      'deploy/app.yaml': 'gates',
      '.husky/pre-commit': 'gates',
      'docs/rules/a.md': 'gates',
      'deploy/.env': 'secrets',
      '.env': 'secrets',
      'настройки/.env': 'secrets',
      'certs/server.pem': 'secrets',
      // named by harness.protected and by the secrets of the list
      'certs/own.pem': 'secrets',
      // exceptions: of the list, of the repository from the secrets and from the gates
      '.env.example': 'free',
      'fixtures/test.pem': 'free',
      'deploy/demo/app.yaml': 'free',
      'src/a.js': 'free',
    };
    for (const [file, part] of Object.entries(parts)) {
      const res = decide({ tool_name: 'Edit', tool_input: { file_path: path.join(own, file) }, cwd: own });
      write(own, file, 'x: 1\n');
      git(own, ['add', '-f', file]);
      const commit = git(own, ['commit', '-q', '-m', 'chore: a file']);
      const stopped = /ЗАПРЕТ \[protected\]/.test(commit.stderr);
      assert.equal(commit.status !== 0, stopped, `${file}: ${commit.stderr}`);
      assert.equal(res?.decision === 'deny', part === 'secrets', `хук агента: ${file}`);
      assert.equal(stopped, part === 'secrets', `хук коммита: ${file}`);
      assert.equal(inGates(file), part === 'gates', `раздел gates: ${file}`);
      git(own, ['rm', '-q', '--cached', '--ignore-unmatch', file]);
      git(own, ['reset', '-q', '--hard']);
    }
  });

  test('the guard returns no decision for empty or malformed input', () => {
    for (const input of ['', '{"tool_name":']) {
      const result = spawnSync('node', [path.join(plugin, 'hooks/guard.mjs')], { cwd: repo, env: baseEnv, input, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, '');
      assert.equal(result.stderr, '');
    }
  });

  test('the script speaks the hook protocol', () => {
    const res = runScript('hooks/guard.mjs', [], { cwd: repo, input: bash(repo, 'git commit --no-verify -m x') });
    assert.equal(res.status, 0);
    const said = JSON.parse(res.stdout).hookSpecificOutput;
    denies({ decision: said.permissionDecision, reason: said.permissionDecisionReason }, 'bypass');
    const merge = runScript('hooks/guard.mjs', [], { cwd: repo, input: bash(repo, ['gh', 'pr', 'merge', '12'].join(' ')) });
    assert.equal(JSON.parse(merge.stdout).hookSpecificOutput.permissionDecision, 'ask');
    assert.equal(runScript('hooks/guard.mjs', [], { cwd: repo, input: bash(repo, 'ls -la') }).stdout, '');
    assert.equal(runScript('hooks/guard.mjs', [], { cwd: repo, input: {} }).status, 0);
  });
});

describe('session start, verify and external pushes', () => {
  function project() {
    const repo = newRepo();
    write(repo, 'package.json', JSON.stringify({ name: 'x', scripts: { lint: 'node -e "process.exit(0)"', test: 'node check.js' } }));
    write(repo, 'check.js', 'process.exit(require("fs").existsSync("broken") ? 1 : 0);\n');
    commitOk(repo, 'chore: project', { HARNESS_ALLOW: 'deps' });
    assert.equal(git(repo, ['tag', 'base']).status, 0);
    return repo;
  }
  const start = (repo, session) => runScript('hooks/session-start.mjs', [], { cwd: repo, input: { session_id: session, cwd: repo, source: 'startup' } });
  const stop = (repo, session, extra = {}) => JSON.parse(runScript('hooks/stop-verify.mjs', [], { cwd: repo, input: { session_id: session, cwd: repo, ...extra } }).stdout);

  // Exercise the same check Git runs for a proposed ref. Build a commit from the
  // fixture's files without staging them in its index or changing the branch.
  function push(repo, { base = 'base', home = tmpRoot, cwd = repo, transcript, host = 'claude', session = 's1', thread, claudeSession, guardThread } = {}) {
    const index = { GIT_INDEX_FILE: path.join(newDir('candidate'), 'index') };
    const prepare = (...args) => {
      const result = git(repo, args, index);
      assert.equal(result.status, 0, result.out);
      return result.stdout.trim();
    };
    prepare('add', '-A');
    const tip = prepare('commit-tree', prepare('write-tree'), '-p', 'HEAD', '-m', 'feat: proposed');
    const env = { HARNESS_HOME: home };
    if (guardThread) env.CODEX_THREAD_ID = guardThread;
    if (home !== tmpRoot || transcript) {
      const dir = path.join(home, 'git-hooks');
      if (!fs.existsSync(dir)) fs.symlinkSync(hooksDir, dir);
      assert.equal(git(repo, ['config', 'core.hooksPath', dir]).status, 0);
      const command = "git -C '" + repo + "' push origin HEAD:feature";
      const input = { ...bash(cwd, command), session_id: session, transcript_path: transcript };
      const guard = runScript('hooks/guard.mjs', ['--host', host], { cwd, input, env });
      assert.equal(guard.status, 0, guard.stderr);
      assert.equal(guard.stdout, '');
      assert.equal(guard.stderr, '');
    }
    if (thread) env.CODEX_THREAD_ID = thread;
    if (claudeSession) env.CLAUDE_CODE_SESSION_ID = claudeSession;
    const result = runScript('scripts/push.mjs', [prepare('rev-parse', base), tip], { cwd: repo, env });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }

  test('session start injects the rules and says when git hooks are missing', () => {
    const repo = project();
    const context = JSON.parse(start(repo, 's1').stdout).hookSpecificOutput.additionalContext;
    assert.match(context, /harness:flow/);
    assert.match(context, /scripts\/verify\.mjs/);
    assert.match(context, /git-хуки harness не установлены/);
    assert.doesNotMatch(context, /\{\{/);
  });

  test('codex gets no rules from the hook (they live in AGENTS.md)', () => {
    const repo = project();
    const out = runScript('hooks/session-start.mjs', ['--host', 'codex'], { cwd: repo, input: { session_id: 's1', cwd: repo } }).stdout;
    assert.doesNotMatch(out, /harness:flow/);
  });

  test('Claude Code gives both agent hooks 60 seconds', () => {
    const { hooks } = JSON.parse(fs.readFileSync(path.join(plugin, 'hooks/hooks.json'), 'utf8'));
    assert.deepEqual([hooks.SessionStart[0].hooks[0].timeout, hooks.PreToolUse[0].hooks[0].timeout], [60, 60]);
  });

  test('Claude Code does not register a Stop check on replies or pauses', () => {
    const { hooks } = JSON.parse(fs.readFileSync(path.join(plugin, 'hooks/hooks.json'), 'utf8'));
    assert.equal('Stop' in hooks, false);
  });

  for (const host of hosts) {
    test(`${host}: an old Stop command lets the first reply through even with unchecked code and a plan`, () => {
      const repo = project();
      start(repo, 's1');
      for (const file of ['a.js', 'b.js', 'c.js', 'openspec/changes/feature/design.md']) write(repo, file, 'fresh\n');
      const input = { session_id: 's1', cwd: repo, transcript_path: record(talk('Что уточнить?')) };
      const reply = runScript('hooks/stop-verify.mjs', host === 'codex' ? ['--host', host] : [], { cwd: repo, input });
      assert.equal(reply.status, 0, reply.stderr);
      assert.deepEqual(JSON.parse(reply.stdout), {});
    });
  }

  test('nothing changed: the session may stop', () => {
    const repo = project();
    start(repo, 's1');
    assert.deepEqual(stop(repo, 's1'), {});
  });

  test('code changed without verify: every push is blocked, replies stay free', () => {
    const repo = project();
    start(repo, 's1');
    write(repo, 'src/a.js', 'module.exports = 1;\n');
    const blocked = push(repo);
    assert.match(blocked, /^verify .*verify\.mjs/);
    assert.match(blocked, /окружения.*verify\.mjs --install/);
    assert.deepEqual(stop(repo, 's1', { stop_hook_active: true }), {});
    assert.deepEqual(stop(repo, 's1'), {});
    assert.equal(push(repo), blocked);
  });

  test('a new session cannot push a previous session’s unverified code', () => {
    const repo = project();
    start(repo, 's1');
    write(repo, 'src/a.js', 'module.exports = 1;\n');
    assert.match(push(repo), /^verify /);
    assert.deepEqual(stop(repo, 's1'), {});
    commitOk(repo);
    start(repo, 's2');
    assert.match(push(repo), /^verify /);
    write(repo, 'src/b.js', 'module.exports = 1;\n');
    assert.match(push(repo), /^verify /);
    assert.deepEqual(stop(repo, 's2'), {});
    assert.deepEqual(stop(repo, 's1'), {});
  });

  test('a passing verify clears the block, a later edit brings it back', () => {
    const repo = project();
    start(repo, 's1');
    write(repo, 'src/a.js', 'module.exports = 1;\n');
    const run = runScript('scripts/verify.mjs', [], { cwd: repo });
    assert.equal(run.status, 0, run.stdout);
    assert.match(run.stdout, /verify: ПРОЙДЕН \(2 из 2\)/);
    assert.equal(push(repo), '');
    write(repo, 'src/a.js', 'module.exports = 2;\n');
    assert.match(push(repo), /^verify /);
  });

  // Seen over a month of sessions: a third of the verify time went into runs on a state that
  // had already passed, or after an edit of a document alone.
  test('a state of the code that has passed is not run a second time, unless asked to', () => {
    const repo = project();
    write(repo, 'src/a.js', 'module.exports = 1;\n');
    assert.match(runScript('scripts/verify.mjs', [], { cwd: repo }).stdout, /✓ lint[^]*verify: ПРОЙДЕН \(2 из 2\)/);
    const again = runScript('scripts/verify.mjs', [], { cwd: repo });
    assert.equal(again.status, 0);
    assert.match(again.stdout, /^verify: ПРОЙДЕН ранее на этом же состоянии кода — повторно не запускаю \(.*--force\)\n$/);
    const forced = runScript('scripts/verify.mjs', ['--force'], { cwd: repo });
    assert.match(forced.stdout, /✓ lint[^]*verify: ПРОЙДЕН \(2 из 2\)/);

    // a state that failed has no stamp: it is run every time
    write(repo, 'broken', '');
    for (const attempt of [1, 2]) assert.match(runScript('scripts/verify.mjs', [], { cwd: repo }).stdout, /✗ test/, `попытка ${attempt}`);
  });

  test('an edit of a document alone keeps the stamp; a .txt and the code do not', () => {
    const repo = project();
    start(repo, 's1');
    write(repo, 'src/a.js', 'module.exports = 1;\n');
    assert.equal(runScript('scripts/verify.mjs', [], { cwd: repo }).status, 0);
    write(repo, 'docs/notes.md', '# notes\n');
    assert.equal(push(repo), '');
    assert.match(runScript('scripts/verify.mjs', [], { cwd: repo }).stdout, /^verify: ПРОЙДЕН ранее/);

    // a list the build reads is not a document
    write(repo, 'requirements.txt', 'left-pad\n');
    assert.match(push(repo), /^verify /);
    assert.match(runScript('scripts/verify.mjs', [], { cwd: repo }).stdout, /✓ lint[^]*verify: ПРОЙДЕН \(2 из 2\)/);
    assert.equal(push(repo), '');
    write(repo, 'src/a.js', 'module.exports = 2;\n');
    assert.match(push(repo), /^verify /);
  });

  test('edits of a document cannot erase an outstanding verify requirement', () => {
    const repo = project();
    start(repo, 's1');
    write(repo, 'src/a.js', 'module.exports = 1;\n');
    assert.match(push(repo), /^verify /);
    write(repo, 'docs/notes.md', '# notes\n');
    assert.match(push(repo), /^verify /);
    write(repo, 'src/a.js', 'module.exports = 2;\n');
    assert.match(push(repo), /^verify /);
  });

  test('a running verify is no proof of success, nor is a stale or broken process mark', () => {
    const repo = project();
    start(repo, 's1');
    write(repo, 'src/a.js', 'module.exports = 1;\n');
    const mark = (pid) => path.join(stateDirs(repoState(repo))[0], 'verify.running.' + pid);
    fs.writeFileSync(mark(process.pid), '');
    fs.writeFileSync(mark(spawnSync('node', ['-e', '']).pid), '');
    assert.match(push(repo), /^verify /);
    const old = new Date(0);
    fs.utimesSync(mark(process.pid), old, old);
    assert.match(push(repo), /^verify /);
    fs.rmSync(mark(process.pid));
    for (const broken of ['', 'not-a-pid', '0']) {
      fs.writeFileSync(mark(broken), '');
      assert.match(push(repo), /^verify /, 'метка «' + broken + '»');
    }
  });

  test('the mark of a running verify is there during the run and gone after it, also after a failed step; the mark of another run stays', () => {
    const repo = project();
    const seen = path.join(newDir('verify-mark'), 'seen');
    write(repo, 'check.js', "const fs = require('fs');\nconst marks = fs.readdirSync('.git/harness').filter((name) => name.startsWith('verify.running.')).sort();\nfs.writeFileSync(process.env.MARK_COPY, marks.join(' '));\nprocess.exit(fs.existsSync('broken') ? 1 : 0);\n");
    const dir = stateDirs(repoState(repo))[0];
    const marks = () => fs.readdirSync(dir).filter((name) => name.startsWith('verify.running'));
    // Another verify of this repository is running: its mark is its own.
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'verify.running.1'), '');
    for (const [file, status] of [['src/a.js', 0], ['broken', 1]]) {
      write(repo, file, '');
      fs.rmSync(seen, { force: true });
      const run = runScript('scripts/verify.mjs', [], { cwd: repo, env: { MARK_COPY: seen } });
      assert.equal(run.status, status, run.stdout);
      assert.match(fs.readFileSync(seen, 'utf8'), /^verify\.running\.1 verify\.running\.\d+$/);
      assert.deepEqual(marks(), ['verify.running.1'], 'после прогона остаётся только чужая метка');
    }
    // what only lists the commands or checks one package leaves no mark
    assert.equal(runScript('scripts/verify.mjs', ['--list'], { cwd: repo, env: { MARK_COPY: seen } }).status, 0);
    assert.deepEqual(marks(), ['verify.running.1']);
  });

  test('an edit made while verify was running is not marked as checked', () => {
    const repo = project();
    write(repo, 'check.js', "require('fs').writeFileSync('src/late.js', 'module.exports = 2;\\n');\n");
    commitOk(repo, 'chore: a check that leaves a file behind');
    start(repo, 's1');
    write(repo, 'src/a.js', 'module.exports = 1;\n');
    const first = runScript('scripts/verify.mjs', [], { cwd: repo });
    assert.equal(first.status, 0, first.stdout);
    assert.match(first.stdout, /за время проверки файлы изменились.*отметка не поставлена/);
    assert.match(push(repo, { base: 'HEAD' }), /^verify /);
    // nothing moves on the next run: this state is the one that was checked
    assert.doesNotMatch(runScript('scripts/verify.mjs', [], { cwd: repo }).stdout, /отметка не поставлена/);
    assert.equal(push(repo, { base: 'HEAD' }), '');
  });

  test('committing or staging the verified state does not ask for verify again', () => {
    const repo = project();
    start(repo, 's1');
    write(repo, 'src/a.js', 'module.exports = 1;\n');
    assert.equal(runScript('scripts/verify.mjs', [], { cwd: repo }).status, 0);
    git(repo, ['add', '-A']);
    assert.equal(push(repo), '');
    commitOk(repo, 'feat: a');
    assert.equal(push(repo), '');
    write(repo, 'src/a.js', 'module.exports = 3;\n');
    assert.match(push(repo), /^verify /);
  });

  test('verify works when .git is read-only, as in the Codex sandbox', () => {
    const repo = project();
    start(repo, 's1');
    write(repo, 'src/a.js', 'module.exports = 1;\n');
    const [stateDir, ...fallbacks] = stateDirs(repoState(repo));
    fs.chmodSync(stateDir, 0o555);
    try {
      // The sandboxed command and the hook get different TMPDIR values, as in Codex.
      const run = runScript('scripts/verify.mjs', [], { cwd: repo, env: { TMPDIR: newDir('sandbox-tmp') } });
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.match(run.stdout, /verify: ПРОЙДЕН \(2 из 2\)/);
      assert.ok(!fs.existsSync(path.join(stateDir, 'verified')));
      assert.equal(push(repo), '');
      write(repo, 'broken', '');
      const failed = runScript('scripts/verify.mjs', [], { cwd: repo });
      assert.equal(failed.status, 1);
      assert.ok(failed.stdout.includes(`полный вывод: ${path.join(fallbacks[0], 'verify-test.log')}`), failed.stdout);
    } finally {
      fs.chmodSync(stateDir, 0o755);
      for (const dir of fallbacks) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a verified executable that lost its execute bit must be checked again', () => {
    const repo = project();
    const command = path.join(repo, 'build.sh');
    write(repo, 'build.sh', '#!/bin/sh\nexit 0\n');
    fs.chmodSync(command, 0o755);
    write(repo, '.git/harness/verify', 'check: test -x build.sh\n');
    const verify = () => runScript('scripts/verify.mjs', [], { cwd: repo });
    assert.equal(verify().status, 0);
    assert.equal(push(repo), '');
    fs.chmodSync(command, 0o644);
    assert.match(push(repo), /^verify /);
    const changed = verify();
    assert.equal(changed.status, 1, changed.stdout);
    assert.match(changed.stdout, /✗ check/);
  });

  test('an index-only mode change cannot use the stamp of the executable on disk', () => {
    const repo = project();
    write(repo, 'build.sh', '#!/bin/sh\nexit 0\n');
    fs.chmodSync(path.join(repo, 'build.sh'), 0o755);
    commitOk(repo, 'build: executable');
    write(repo, '.git/harness/verify', 'check: test -x build.sh\n');
    assert.equal(git(repo, ['update-index', '--chmod=-x', 'build.sh']).status, 0);
    assert.equal(runScript('scripts/verify.mjs', [], { cwd: repo }).status, 0);
    assert.equal(git(repo, ['commit', '-qm', 'build: remove executable bit']).status, 0);
    const result = runScript('scripts/push.mjs', ['base', 'HEAD'], { cwd: repo });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^verify /);
    assert.equal(push(repo), '');
  });

  test('replacing a verified symlink with a regular file of the same Git blob needs verify', () => {
    const repo = project();
    const linked = path.join(repo, 'shortcut');
    fs.symlinkSync('check.js', linked);
    write(repo, '.git/harness/verify', 'check: test -L shortcut\n');
    const verify = () => runScript('scripts/verify.mjs', [], { cwd: repo });
    assert.equal(verify().status, 0);
    assert.equal(push(repo), '');
    remove(repo, 'shortcut');
    write(repo, 'shortcut', 'check.js');
    assert.match(push(repo), /^verify /);
    assert.equal(verify().status, 1);
  });

  test('a verified package.json symlink is resolved within the outgoing Git tree', () => {
    const repo = project();
    fs.renameSync(path.join(repo, 'package.json'), path.join(repo, 'manifest.json'));
    fs.symlinkSync('manifest.json', path.join(repo, 'package.json'));
    commitOk(repo, 'build: link package manifest');
    const result = runScript('scripts/verify.mjs', [], { cwd: repo });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /✓ test — npm run test/);
    assert.equal(push(repo), '');
    write(repo, 'manifest.json', '{}');
    const before = runScript('scripts/push.mjs', ['base', 'HEAD'], { cwd: repo });
    assert.equal(before.status, 0, before.stderr);
    assert.equal(before.stdout, '');
    assert.match(push(repo), /^verify /);
  });

  test('a missing or cyclic package manifest link cannot certify the outgoing code', () => {
    const repo = project();
    remove(repo, 'package.json');
    for (const target of ['missing.json', 'package.json']) {
      fs.symlinkSync(target, path.join(repo, 'package.json'));
      assert.match(push(repo), /^verify /, target);
      remove(repo, 'package.json');
    }
  });

  test('the push checks the current verify plan without running it', () => {
    const repo = project();
    write(repo, 'package-lock.json', '{}');
    const verify = () => runScript('scripts/verify.mjs', [], { cwd: repo });
    assert.equal(verify().status, 0);
    assert.equal(push(repo), '');
    const changed = 'check: touch .git/should-not-run\n';
    write(repo, '.git/harness/verify', changed);
    const reason = push(repo);
    assert.equal(fs.existsSync(path.join(repo, '.git/should-not-run')), false);
    assert.match(reason, /^verify /);
    write(repo, '.git/harness/verify', 'check: true\n');
    assert.equal(verify().status, 0);
    assert.equal(push(repo), '');
    write(repo, '.git/harness/verify', 'check: false\n');
    assert.match(push(repo), /^verify /);
    remove(repo, '.git/harness/verify');
    assert.match(push(repo), /^verify /);
    assert.equal(verify().status, 0);
    assert.equal(push(repo), '');
  });

  test('removing recorded checks cannot publish code without a matching project script', () => {
    for (const manifest of [null, '{}', '{broken', 'null', JSON.stringify({ scripts: { test: 'true' } })]) {
      const repo = newRepo();
      if (manifest) write(repo, 'package.json', manifest);
      write(repo, 'yarn.lock', '');
      write(repo, 'src/code.js', 'module.exports = 1;\n');
      write(repo, '.git/harness/verify', 'test: true\n');
      assert.equal(runScript('scripts/verify.mjs', [], { cwd: repo }).status, 0);
      assert.equal(push(repo, { base: 'HEAD' }), '');
      remove(repo, '.git/harness/verify');
      assert.match(push(repo, { base: 'HEAD' }), /^verify /, manifest || 'no manifest');
    }
  });

  test('a failing verify reports the failure and leaves the block in place', () => {
    const repo = project();
    start(repo, 's1');
    write(repo, 'broken', '');
    const run = runScript('scripts/verify.mjs', [], { cwd: repo });
    assert.equal(run.status, 1);
    assert.match(run.stdout, /✓ lint/);
    assert.match(run.stdout, /✗ test/);
    assert.match(run.stdout, /НЕ ПРОЙДЕН \(1 из 2\)/);
    assert.match(push(repo), /^verify /);
  });

  test('committed code still counts, docs-only changes do not', () => {
    const repo = project();
    start(repo, 's1');
    write(repo, 'docs/notes.md', '# notes\n');
    assert.equal(push(repo), '');
    write(repo, 'src/a.js', 'module.exports = 1;\n');
    commitOk(repo, 'feat: a');
    assert.match(push(repo), /^verify /);
  });

  // Seen on the first real task: the install was started through "| tail" in the background,
  // failed unnoticed, the final check fell on the setup and the user was asked to install.
  describe('dependencies are put in place by the agent', () => {
    const install = (repo, ...args) => runScript('scripts/verify.mjs', ['--install', ...args], { cwd: repo });
    const record = (repo, text) => {
      fs.mkdirSync(path.join(repo, '.git/harness'), { recursive: true });
      fs.writeFileSync(path.join(repo, '.git/harness/verify'), text);
    };

    test('the install command follows the lockfile', () => {
      const command = (files) => {
        const repo = project();
        for (const [name, content] of Object.entries(files)) write(repo, name, content);
        return install(repo, '--list').stdout.trim();
      };
      assert.equal(command({}), 'install: npm install');
      assert.equal(command({ 'package-lock.json': '{}' }), 'install: npm ci');
      assert.equal(command({ 'yarn.lock': '' }), 'install: yarn install --frozen-lockfile');
      assert.equal(command({ 'yarn.lock': '', '.yarnrc.yml': 'nodeLinker: node-modules\n' }), 'install: yarn install --immutable');
      assert.equal(command({ 'yarn.lock': '', 'package.json': JSON.stringify({ name: 'x', packageManager: 'yarn@4.5.0' }) }), 'install: yarn install --immutable');
      assert.equal(command({ 'yarn.lock': '', 'package.json': JSON.stringify({ name: 'x', packageManager: 'yarn@1.22.22' }) }), 'install: yarn install --frozen-lockfile');
      assert.equal(command({ 'pnpm-lock.yaml': '' }), 'install: pnpm install --frozen-lockfile');
      assert.equal(command({ 'bun.lock': '' }), 'install: bun install --frozen-lockfile');
    });

    test('a project of another stack records its install command', () => {
      const bare = newRepo();
      const unknown = install(bare);
      assert.equal(unknown.status, 2);
      assert.match(unknown.stdout, /install: <команда>/);
      record(bare, 'install: make deps\nunit: make test\n');
      assert.equal(install(bare, '--list').stdout.trim(), 'install: make deps');
    });

    test('the result is the command\'s own exit code, and an install is not a check', () => {
      const repo = project();
      start(repo, 's1');
      write(repo, 'src/a.js', 'module.exports = 1;\n');
      record(repo, 'install: node -e "process.exit(0)"\nunit: node -e "process.exit(0)"\n');
      const ok = install(repo);
      assert.equal(ok.status, 0, ok.stdout);
      assert.match(ok.stdout, /✓ install/);
      assert.match(ok.stdout, /зависимости установлены/);
      // installing proves nothing about the code
      assert.match(push(repo), /^verify /);

      record(repo, 'install: sh -c "echo postinstall crashed; exit 3"\nunit: node -e "process.exit(0)"\n');
      const failed = install(repo);
      assert.equal(failed.status, 1);
      assert.match(failed.stdout, /✗ install .*код 3/);
      assert.match(failed.stdout, /postinstall crashed/);
      assert.match(failed.stdout, /зависимости НЕ установлены/);
      assert.match(failed.stdout, /повтори начисто — .*verify\.mjs" --install --clean/);
      assert.doesNotMatch(install(repo, '--clean').stdout, /повтори начисто/);
      // the broken install command is not one of the checks
      const check = runScript('scripts/verify.mjs', [], { cwd: repo });
      assert.equal(check.status, 0, check.stdout);
      assert.match(check.stdout, /ПРОЙДЕН \(1 из 1\)/);
    });

    // Seen on a real task: the root script "tsc" was the compiler under a short name, the
    // real type check called it with arguments, and the bare run gave thousands of false errors.
    test('a script other scripts call with arguments is a tool, not a check', () => {
      const list = (scripts) => {
        const repo = newRepo();
        write(repo, 'package.json', JSON.stringify({ name: 'x', scripts }));
        return runScript('scripts/verify.mjs', ['--list'], { cwd: repo }).stdout;
      };
      const alias = list({ lint: 'yarn tsc -p tsconfig.lint.json && eslint .', tsc: 'node ./node_modules/typescript/bin/tsc', test: 'node --test' });
      assert.match(alias, /lint: npm run lint/);
      assert.doesNotMatch(alias, /types:/);
      assert.match(list({ lint: 'eslint .', tsc: 'tsc --noEmit', test: 'node --test' }), /types: npm run tsc/);
      assert.match(list({ typecheck: 'yarn tsc --noEmit', tsc: 'tsc', test: 'node --test' }), /types: npm run typecheck/);
    });

    // Seen on a real task: a monorepo root had "tsc": "tsc", which checks every package as one
    // program and fails on any branch, while the project checks types package by package in lint:ts.
    test('the project lint:ts goes before the bare compiler', () => {
      const list = (scripts) => {
        const repo = newRepo();
        write(repo, 'package.json', JSON.stringify({ name: 'x', scripts }));
        return runScript('scripts/verify.mjs', ['--list'], { cwd: repo }).stdout;
      };
      assert.match(list({ lint: 'lerna run lint', 'lint:ts': 'lerna run lint:ts', tsc: 'tsc', test: 'node --test' }), /types: npm run lint:ts\n/);
      assert.match(list({ 'lint:ts': 'yarn tsc -b tsconfig.lint.json', tsc: 'node ./node_modules/typescript/bin/tsc' }), /types: npm run lint:ts\n/);
      assert.match(list({ 'lint:ts': 'tsc', typecheck: 'tsc --noEmit' }), /types: npm run typecheck\n/);
    });

    // Seen on a real task: verify ran the plain jest and passed, while CI ran test:ci with a
    // coverage threshold and failed on a function no test called.
    test('the test run CI makes goes before the plain one', () => {
      const list = (scripts) => {
        const repo = newRepo();
        write(repo, 'package.json', JSON.stringify({ name: 'x', scripts }));
        return runScript('scripts/verify.mjs', ['--list'], { cwd: repo }).stdout;
      };
      assert.match(list({ test: 'jest', 'test:ci': 'jest --coverage' }), /test: npm run test:ci$/m);
      assert.match(list({ test: 'jest' }), /test: npm run test$/m);
    });

    test('a recorded install alone leaves the checks to the project', () => {
      const repo = project();
      record(repo, 'install: make deps\n');
      const list = runScript('scripts/verify.mjs', ['--list'], { cwd: repo }).stdout;
      assert.match(list, /lint: npm run lint/);
      assert.doesNotMatch(list, /install/);
    });

    // Seen on a real task: an install on top of an old tree left stale copies of packages
    // behind, and every tool that met one of them fell before it reached the code.
    test('a clean install deletes what was installed, in the root and in packages, and only that', () => {
      const repo = project();
      write(repo, 'packages/app/src/index.js', 'module.exports = 1;\n');
      write(repo, 'vendor/node_modules/kept/index.js', 'module.exports = 1;\n');
      commitOk(repo, 'chore: packages');
      write(repo, 'node_modules/stale/index.js', '');
      write(repo, 'packages/app/node_modules/stale/index.js', '');
      record(repo, 'install: node -e "require(\'fs\').mkdirSync(\'node_modules/fresh\', { recursive: true })"\n');
      const exists = (file) => fs.existsSync(path.join(repo, file));

      const plain = install(repo);
      assert.equal(plain.status, 0, plain.stdout);
      assert.ok(exists('node_modules/stale'));

      const clean = install(repo, '--clean');
      assert.equal(clean.status, 0, clean.stdout);
      assert.match(clean.stdout, /удаляю установленные зависимости \(каталогов node_modules: 2\)/);
      assert.ok(!exists('node_modules/stale'));
      assert.ok(!exists('packages/app/node_modules'));
      assert.ok(exists('node_modules/fresh'));
      assert.ok(exists('packages/app/src/index.js'));
      assert.ok(exists('vendor/node_modules/kept/index.js'));
    });

    test('a check that fell on the setup says so and names the command', () => {
      const withTest = (script, extra = {}) => {
        const repo = newRepo();
        write(repo, 'package.json', JSON.stringify({ name: 'x', scripts: { test: script }, ...extra }));
        return repo;
      };
      const out = (repo) => runScript('scripts/verify.mjs', [], { cwd: repo }).stdout;

      const missing = out(withTest('node -e "require(\'left-pad\')"'));
      assert.match(missing, /НЕ ПРОЙДЕН \(0 из 1\)/);
      assert.match(missing, /возможно, дело в окружении, а не в коде — ошибка похожа на неполную установку/);
      assert.match(missing, /verify\.mjs" --install/);
      assert.match(missing, /Пользователя об этом не спрашивай/);
      assert.match(missing, /ошибка та же[^\n]*--install --clean/);

      const absent = out(withTest('node -e "process.exit(1)"', { dependencies: { react: '^19.0.0' } }));
      assert.match(absent, /зависимости не установлены: нет node_modules/);

      const stale = withTest('node -e "process.exit(1)"', { dependencies: { react: '^19.0.0' } });
      write(stale, 'package-lock.json', '{}');
      write(stale, 'node_modules/.package-lock.json', '{}');
      const later = new Date(Date.now() + 60_000);
      fs.utimesSync(path.join(stale, 'package-lock.json'), later, later);
      assert.match(out(stale), /package-lock\.json новее установленных зависимостей/);

      // a plain failure of the code gets no such hint
      const code = withTest('node -e "process.exit(1)"');
      assert.doesNotMatch(out(code), /окружени/);
      // nor does a missing file of the project itself, whatever alias it is imported by
      const own = withTest('node -e "console.log(\\"src/a.ts(1,1): error TS2307: Cannot find module \'@/shared/ui\' or its corresponding type declarations.\\"); process.exit(1)"');
      assert.match(out(own), /НЕ ПРОЙДЕН/);
      assert.doesNotMatch(out(own), /окружени/);
    });
  });

  // Seen on the first real task: the orchestrator was sent back at every wait for its
  // agents, fifteen times, and the first time before anyone had touched the code.
  test('a session that waits for its agents is not sent back', () => {
    const repo = project();
    start(repo, 's1');
    write(repo, 'src/a.js', 'module.exports = 1;\n');
    // Neither active workers nor their completion should change reply behavior.
    let edit = 1;
    const tasks = (...list) => {
      write(repo, 'src/a.js', `module.exports = ${(edit += 1)};\n`);
      return stop(repo, 's1', { background_tasks: list });
    };
    assert.deepEqual(tasks({ id: 't1', type: 'subagent', status: 'running', agent_type: 'harness:developer' }), {});
    assert.deepEqual(tasks({ id: 't1', type: 'shell', status: 'running', command: 'yarn dev' }, { id: 't2', type: 'workflow', status: 'running' }), {});
    // No workers left or just a background shell: the reply still goes through.
    assert.deepEqual(tasks(), {});
    assert.deepEqual(tasks({ id: 't1', type: 'shell', status: 'running', command: 'yarn dev' }), {});
    assert.deepEqual(tasks({ id: 't1', type: 'subagent', status: 'completed' }), {});
  });

  test('a branch update is not the session\'s change, its own work after it is', () => {
    const repo = project();
    const old = { GIT_AUTHOR_DATE: '2026-01-10T10:00:00Z', GIT_COMMITTER_DATE: '2026-01-10T10:00:00Z' };
    git(repo, ['checkout', '-q', '-b', 'fresh']);
    for (const name of ['a', 'b', 'c']) write(repo, `lib/${name}.js`, 'module.exports = 0;\n');
    commitOk(repo, 'feat: what the others did', old);
    git(repo, ['checkout', '-q', '-']);
    start(repo, 's1');
    git(repo, ['merge', '-q', '--ff-only', 'fresh']);
    assert.equal(push(repo, { base: 'fresh' }), '');

    write(repo, 'src/own.js', 'module.exports = 1;\n');
    const blocked = push(repo, { base: 'fresh' });
    assert.match(blocked, /^verify /);
    assert.doesNotMatch(blocked, /^review /m);
    write(repo, 'src/own.js', 'module.exports = 2;\n');
    commitOk(repo, 'feat: own');
    assert.equal(push(repo, { base: 'fresh' }), blocked);
  });

  // The record of a session, as the hook reads it.
  const record = (...lines) => {
    const file = path.join(newDir(), 'session.jsonl');
    fs.writeFileSync(file, lines.map((line) => `${line}\n`).join(''));
    return file;
  };
  const agentCall = (role, prompt = 'Работай по карточке.') => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Agent', input: { subagent_type: role, prompt } }] } });
  const spawnCall = (role, message) => JSON.stringify({ timestamp: new Date().toISOString(), type: 'response_item', payload: { type: 'function_call', name: 'spawn_agent', namespace: 'collaboration', arguments: JSON.stringify({ task_name: 'r', agent_type: role, message }) } });
  const talk = (text) => JSON.stringify({ type: 'user', message: { content: text } });
  const AFTER = /^review После последнего ревью менялся код \(файлов: 3\).*роли harness:reviewer .*разбери находки\./;
  const codexPush = (repo, transcript, extra) => push(repo, { host: 'codex', transcript, ...extra });

  // Seen on five stages of one feature: a session wrote the code and the tests, checked itself
  // and handed in with a green verify. No reviewer of the harness ever saw the change.
  describe('a wide change no reviewer looked at', () => {
    function wide(files = ['src/a.js', 'src/b.js', 'src/c.js']) {
      const repo = project();
      start(repo, 's1');
      for (const file of files) write(repo, file, 'module.exports = 1;\n');
      assert.equal(runScript('scripts/verify.mjs', [], { cwd: repo }).status, 0);
      return repo;
    }

    test('green verify and no reviewer: every push asks for review, but replies stay free', () => {
      const repo = wide();
      const transcript = record(agentCall('harness:developer'), talk('роль "subagent_type":"harness:reviewer" только упомянута в тексте'));
      const blocked = push(repo, { transcript });
      assert.match(blocked, /^review Ревью обязательно.*harness:reviewer/);
      assert.doesNotMatch(blocked, /verify\.mjs/);
      assert.deepEqual(stop(repo, 's1', { transcript_path: transcript }), {});
      assert.equal(push(repo, { transcript }), blocked);
      write(repo, 'src/a.js', 'module.exports = 2;\n');
      assert.equal(runScript('scripts/verify.mjs', [], { cwd: repo }).status, 0);
      assert.match(push(repo, { transcript }), /harness:reviewer/);
    });

    test('neither verify nor the review: the push asks for both', () => {
      const repo = wide();
      write(repo, 'src/d.js', 'module.exports = 1;\n');
      const blocked = push(repo, { transcript: record(talk('готово')) });
      assert.match(blocked, /^verify .*verify\.mjs.*--install.*\nreview Ревью обязательно/);
      assert.doesNotMatch(blocked, /скажи это прямо и остановись/);
    });

    test('the reviewer saw this change in the session: the push goes through', () => {
      const s = sitting();
      assert.equal(s.review().status, 0);
      assert.equal(s.push(), '');
    });

    test('the most recent review snapshot is used across state directories', () => {
      const s = sitting();
      s.review();
      assert.equal(s.push(), '');
      const [primary, fallback] = stateDirs(repoState(s.repo));
      fs.mkdirSync(fallback, { recursive: true });
      try {
        const local = path.join(primary, 'session-s1.push-review.json');
        const alternate = path.join(fallback, 'session-s1.push-review.json');
        fs.copyFileSync(local, alternate);
        s.fix(all);
        assert.match(s.push(), AFTER);
        const stale = fs.readFileSync(local);
        s.review();
        assert.equal(s.push(), '');
        fs.copyFileSync(local, alternate);
        fs.writeFileSync(local, stale);
        assert.equal(push(s.repo, { claudeSession: 's1' }), '');
      } finally {
        fs.rmSync(fallback, { recursive: true, force: true });
      }
    });

    test('Codex: the role is started by spawn_agent and is named with a hyphen', () => {
      const repo = wide();
      assert.match(codexPush(repo, record(spawnCall('harness-tester'), talk('agent_type harness-reviewer'))), /harness-reviewer/);
      assert.equal(codexPush(repo, record(spawnCall('harness-tester'), spawnCall('harness-reviewer'))), '');
    });

    test('a small change, tests and docs around it do not count', () => {
      const repo = wide(['src/a.js', 'src/b.js', 'tests/a.test.js', 'tests/b.test.js', 'docs/a.md', 'src/__fixtures__/a.js']);
      assert.equal(push(repo, { transcript: record(talk('готово')) }), '');
    });

    test('a missing transcript cannot approve a wide change', () => {
      const repo = wide();
      assert.match(push(repo), /^review /);
      assert.match(push(repo, { transcript: path.join(newDir(), 'gone.jsonl') }), /^review /);
    });

    // Seen on a branch of ninety files: the reviewers ran, the code was fixed after their remarks,
    // and the fix went out with no reviewer. One start of the role covered the whole session.
    const all = ['src/a.js', 'src/b.js', 'src/c.js'];
    const reviewed = record(agentCall('harness:reviewer'));
    // One session with a place of its own for the lists of the guard.
    function sitting(repo = wide()) {
      const env = { HARNESS_HOME: newDir() };
      const tool = (name, input, extra = {}) => runScript('hooks/guard.mjs', [], { cwd: repo, input: { session_id: 's1', cwd: repo, tool_name: name, tool_input: input, ...extra }, env });
      const check = () => assert.equal(runScript('scripts/verify.mjs', [], { cwd: repo }).status, 0);
      return {
        repo,
        env,
        tool,
        check,
        review: (name = 'Agent') => tool(name, { subagent_type: 'harness:reviewer', prompt: 'Работай по карточке.' }),
        // the edit goes through the guard first, as the tools of a session do
        fix: (files, value = 2) => {
          for (const file of files) {
            assert.equal(tool('Edit', { file_path: path.join(repo, file) }).stdout, '');
            write(repo, file, `module.exports = ${value};\n`);
          }
          check();
        },
        push: (base) => push(repo, { base, home: env.HARNESS_HOME, transcript: reviewed }),
      };
    }

    test('the code was fixed after the review: a round on the diff of the fixes before any push', () => {
      const s = sitting();
      assert.deepEqual([s.review().status, s.review().stdout], [0, '']);
      assert.equal(s.push(), '');
      s.fix(all);
      const blocked = s.push();
      assert.match(blocked, AFTER);
      assert.doesNotMatch(blocked, /Ревью обязательно|verify\.mjs/);
      assert.equal(s.push(), blocked);
      // the reviewer is started again on the fixes: nothing is left to remind of
      s.fix(all, 3);
      s.review('Task');
      assert.equal(s.push(), '');
    });

    test('the code was rewritten by a shell command after the review: a round on the fixes before any push', () => {
      const s = sitting();
      const shell = (value) => {
        const command = `for f in ${all.join(' ')}; do echo 'module.exports = ${value};' > $f; done`;
        assert.equal(s.tool('Bash', { command }).stdout, '');
        assert.equal(spawnSync('sh', ['-c', command], { cwd: s.repo }).status, 0);
        s.check();
      };
      s.review();
      assert.equal(s.push(), '');
      shell(2);
      const blocked = s.push();
      assert.match(blocked, AFTER);
      assert.equal(s.push(), blocked);
      shell(3);
      s.review();
      assert.equal(s.push(), '');
    });

    // A session of Codex: the only trace of a reviewer there is the record of the session.
    function codexSitting() {
      const repo = wide();
      const env = { HARNESS_HOME: newDir() };
      const hook = (script, input) => runScript(script, ['--host', 'codex'], { cwd: repo, input: { session_id: 's1', cwd: repo, ...input }, env }).stdout;
      return {
        repo,
        home: env.HARNESS_HOME,
        patch: (value) => {
          for (const file of all) {
            const command = `*** Begin Patch\n*** Update File: ${file}\n@@\n-module.exports = ${value - 1};\n+module.exports = ${value};\n*** End Patch\n`;
            assert.equal(hook('hooks/guard.mjs', { tool_name: 'apply_patch', tool_input: { command } }), '');
            write(repo, file, `module.exports = ${value};\n`);
          }
        },
        check: () => assert.equal(runScript('scripts/verify.mjs', [], { cwd: repo }).status, 0),
        push: (transcript) => codexPush(repo, transcript, { home: env.HARNESS_HOME }),
      };
    }

    test('Codex: the code was patched after the review: a round on the fixes, a new start of the reviewer covers them', () => {
      const s = codexSitting();
      const transcript = record(talk('начали'));
      const review = () => fs.appendFileSync(transcript, spawnCall('harness-reviewer') + '\n');
      review();
      s.patch(2);
      s.check();
      const blocked = s.push(transcript);
      assert.match(blocked, /После последнего ревью менялся код \(файлов: 3\).*harness-reviewer/);
      assert.equal(s.push(transcript), blocked);
      s.patch(3);
      s.check();
      review();
      assert.equal(s.push(transcript), '');
    });

    test('Codex: replaying the same review after a shell edit cannot approve the changed code', () => {
      const s = codexSitting();
      const transcript = record(spawnCall('harness-reviewer'));
      assert.equal(s.push(transcript), '');
      for (const file of all) write(s.repo, file, 'module.exports = 3;\n');
      s.check();
      assert.match(s.push(transcript), AFTER);
      fs.appendFileSync(transcript, spawnCall('harness-reviewer') + '\n');
      assert.equal(s.push(transcript), '');
    });

    test('Codex: the first shell command after review cannot rewrite code before the first push', () => {
      const s = codexSitting();
      const first = JSON.parse(spawnCall('harness-reviewer'));
      first.payload.call_id = 'first-call';
      const transcript = record(JSON.stringify(first));
      const input = { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'node reformat.js' }, transcript_path: transcript };
      const guard = runScript('hooks/guard.mjs', ['--host', 'codex'], { cwd: s.repo, input, env: { HARNESS_HOME: s.home } });
      assert.deepEqual(guard, { status: 0, stdout: '', stderr: '' });
      for (const file of all) write(s.repo, file, 'module.exports = 3;\n');
      s.check();
      assert.match(s.push(transcript), AFTER);
      first.payload.call_id = 'second-call';
      fs.appendFileSync(transcript, JSON.stringify(first) + '\n');
      assert.equal(s.push(transcript), '');
    });

    test('Codex: a long log after reviewer launch does not hide the first shell rewrite', () => {
      const s = codexSitting();
      const transcript = record(spawnCall('harness-reviewer'), talk('x'.repeat(140 * 1024)));
      const command = "for file in src/*.js; do echo 'module.exports = 3;' > \"$file\"; done";
      const input = { ...bash(s.repo, command), session_id: 's1', transcript_path: transcript };
      const guard = runScript('hooks/guard.mjs', ['--host', 'codex'], { cwd: s.repo, input, env: { HARNESS_HOME: s.home } });
      assert.deepEqual(guard, { status: 0, stdout: '', stderr: '' });
      assert.equal(spawnSync('sh', ['-c', command], { cwd: s.repo, env: baseEnv }).status, 0);
      s.check();
      assert.match(s.push(transcript), AFTER);
      fs.appendFileSync(transcript, spawnCall('harness-reviewer') + '\n');
      assert.equal(s.push(transcript), '');
    });

    test('Codex: the same transcript may grow and then be truncated before the next shell edit', () => {
      const s = codexSitting();
      const transcript = record(talk('x'.repeat(140 * 1024)));
      const command = "for file in src/*.js; do echo 'module.exports = 2;' > \"$file\"; done";
      const input = { ...bash(s.repo, command), session_id: 's1', transcript_path: transcript };
      const guard = () => runScript('hooks/guard.mjs', ['--host', 'codex'], { cwd: s.repo, input, env: { HARNESS_HOME: s.home } });
      const ok = { status: 0, stdout: '', stderr: '' };
      assert.deepEqual(guard(), ok);
      fs.appendFileSync(transcript, spawnCall('harness-reviewer') + '\n');
      assert.deepEqual(guard(), ok);
      assert.equal(spawnSync('sh', ['-c', command], { cwd: s.repo, env: baseEnv }).status, 0);
      s.check();
      assert.match(s.push(transcript), AFTER);
      const before = fs.statSync(transcript).ino;
      fs.writeFileSync(transcript, spawnCall('harness-reviewer') + '\n');
      assert.equal(fs.statSync(transcript).ino, before);
      input.tool_input.command = command.replace('= 2', '= 3');
      assert.deepEqual(guard(), ok);
      assert.equal(spawnSync('sh', ['-c', input.tool_input.command], { cwd: s.repo, env: baseEnv }).status, 0);
      s.check();
      assert.match(s.push(transcript), AFTER);
    });

    test('Codex: a longer replacement transcript on the same inode reveals a review before the first rewrite', () => {
      const s = codexSitting();
      const transcript = record(talk('x'.repeat(4096)));
      const before = fs.statSync(transcript);
      const guard = (command) => {
        const input = { ...bash(s.repo, command), session_id: 's1', transcript_path: transcript };
        assert.deepEqual(runScript('hooks/guard.mjs', ['--host', 'codex'], { cwd: s.repo, input, env: { HARNESS_HOME: s.home } }), { status: 0, stdout: '', stderr: '' });
      };
      guard('ls');
      fs.writeFileSync(transcript, [spawnCall('harness-reviewer'), talk('y'.repeat(6144)), ''].join('\n'));
      const after = fs.statSync(transcript);
      assert.equal(after.ino, before.ino);
      assert.ok(after.size > before.size);
      const command = "for file in src/*.js; do echo 'module.exports = 2;' > \"$file\"; done";
      guard(command);
      assert.equal(spawnSync('sh', ['-c', command], { cwd: s.repo, env: baseEnv }).status, 0);
      s.check();
      assert.match(s.push(transcript), AFTER);
      fs.appendFileSync(transcript, spawnCall('harness-reviewer') + '\n');
      assert.equal(s.push(transcript), '');
    });

    test('Codex: a shell command in another worktree keeps the review there even in a long transcript', () => {
      const root = project();
      const repo = path.join(newDir('side'), 'topic');
      assert.equal(git(root, ['worktree', 'add', '-q', '-b', 'topic', repo]).status, 0);
      for (const file of all) write(repo, file, 'module.exports = 1;\n');
      const transcript = record(talk('x'.repeat(140 * 1024)), spawnCall('harness-reviewer', fs.realpathSync(repo)));
      const home = newDir('tools');
      const input = { ...bash(root, 'node reformat.js'), session_id: 's1', transcript_path: transcript };
      input.tool_input.workdir = repo;
      const guard = runScript('hooks/guard.mjs', ['--host', 'codex'], { cwd: root, input, env: { HARNESS_HOME: home } });
      assert.deepEqual(guard, { status: 0, stdout: '', stderr: '' });
      for (const file of all) write(repo, file, 'module.exports = 2;\n');
      assert.equal(runScript('scripts/verify.mjs', [], { cwd: repo }).status, 0);
      assert.match(codexPush(repo, transcript, { cwd: root, home }), AFTER);
    });

    function claudePushFixture() {
      const { repo, remote } = newRemotePair();
      for (const file of all) write(repo, file, 'module.exports = 1;\n');
      commitOk(repo);
      write(repo, '.git/harness/verify', 'check: git diff --check\n');
      assert.equal(runScript('scripts/verify.mjs', [], { cwd: repo }).status, 0);
      const env = { HARNESS_HOME: tmpRoot, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: '' };
      const guard = (session, event) => {
        const input = { session_id: session, cwd: repo, ...event };
        assert.deepEqual(runScript('hooks/guard.mjs', [], { cwd: repo, input, env }), { status: 0, stdout: '', stderr: '' });
      };
      const review = () => guard('s1', { tool_name: 'Agent', tool_input: { subagent_type: 'harness:reviewer' } });
      const check = () => {
        const ref = (name) => git(repo, ['rev-parse', name]).stdout.trim();
        const result = runScript('scripts/push.mjs', [ref('origin/main'), ref('HEAD')], { cwd: repo, env });
        assert.equal(result.status, 0, result.stderr);
        return result.stdout;
      };
      const expire = () => {
        const dir = stateDirs(repoState(repo))[0];
        const pending = fs.readdirSync(dir).filter((file) => file.startsWith('push-pending.'));
        assert.equal(pending.length, 1);
        fs.utimesSync(path.join(dir, pending[0]), 1, 1);
      };
      return { repo, remote, env, guard, review, check, expire };
    }

    test('Claude: a delayed push without a session id cannot take the reviewed retry of another session', () => {
      const { repo, remote, env, guard, review, check } = claudePushFixture();
      const args = ['push', 'origin', 'HEAD:refs/heads/topic'];
      const request = bash(repo, 'git ' + args.join(' '));
      guard('s2', request);
      review();
      guard('s1', request);
      assert.match(check(), /^review /); // s1 reaches pre-push first
      guard('s1', request);
      const result = git(repo, args, env); // the original s2 arrives after the retry
      assert.notEqual(result.status, 0, result.out);
      assert.match(result.stderr, /\[review\]/);
      assert.equal(git(remote, ['show-ref', '--verify', '--quiet', 'refs/heads/topic']).status, 1);
    });

    test('Claude: an expired push cannot lend a review to a later unidentified push', () => {
      const { repo, guard, review, check, expire } = claudePushFixture();
      review();
      guard('s1', bash(repo, 'git push origin HEAD:topic'));
      expire();
      assert.match(check(), /^review /);
    });

    test('Claude: an abandoned push expires before another session sends a reviewed change', () => {
      const { repo, remote, env, guard, review, expire } = claudePushFixture();
      const request = bash(repo, 'git push origin HEAD:topic');
      guard('s2', request);
      expire();
      review();
      guard('s1', request);
      const result = git(repo, ['push', 'origin', 'HEAD:topic'], env);
      assert.equal(result.status, 0, result.out);
      assert.equal(git(remote, ['rev-parse', 'topic']).stdout, git(repo, ['rev-parse', 'HEAD']).stdout);
    });

    test('Claude: after a delayed push expires, a fresh review without a session id covers only the exact code', () => {
      const { repo, remote, env, guard, review, check, expire } = claudePushFixture();
      const request = bash(repo, 'git push origin HEAD:topic');
      guard('s2', request);
      expire();
      write(repo, all[0], 'module.exports = 2;\n');
      commitOk(repo, 'fix: reviewed revision');
      review();
      guard('s1', request);
      // The delayed s2 sends its own version, one file away from the review in s1.
      assert.equal(git(repo, ['checkout', '-q', '--detach', 'HEAD~1']).status, 0);
      assert.equal(runScript('scripts/verify.mjs', [], { cwd: repo }).status, 0);
      assert.match(check(), /^review После последнего ревью менялся код \(файлов: 1\)/);
      assert.equal(git(repo, ['checkout', '-q', 'main']).status, 0);
      assert.equal(runScript('scripts/verify.mjs', [], { cwd: repo }).status, 0);
      guard('s1', request);
      const result = git(repo, ['push', 'origin', 'HEAD:topic'], env);
      assert.equal(result.status, 0, result.out);
      assert.equal(git(remote, ['rev-parse', 'topic']).stdout, git(repo, ['rev-parse', 'HEAD']).stdout);
    });

    test('Claude: two pushes in one shell command without a session id both use the same review', () => {
      const { repo, remote, env, guard, review } = claudePushFixture();
      // The second server must not already know the tip from the first push.
      const other = newDir('other');
      assert.equal(git(repo, ['clone', '-q', '--bare', remote, other]).status, 0);
      assert.equal(git(repo, ['remote', 'add', 'other', pathToFileURL(other).href]).status, 0);
      review();
      const command = 'git push origin HEAD:topic && git push other HEAD:topic2';
      guard('s1', bash(repo, command));
      const result = spawnSync('sh', ['-c', command], { cwd: repo, env: { ...baseEnv, ...env }, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      const tip = git(repo, ['rev-parse', 'HEAD']).stdout;
      assert.equal(git(remote, ['rev-parse', 'topic']).stdout, tip);
      assert.equal(git(other, ['rev-parse', 'topic2']).stdout, tip);
    });

    for (const identified of [false, true]) {
      test('Claude: concurrent pushes cannot borrow a review ' + (identified ? 'with a session id' : 'without a session id'), () => {
        const { repo, remote, env, guard, review } = claudePushFixture();
        const args = ['push', 'origin', 'HEAD:refs/heads/topic'];
        const request = bash(repo, 'git ' + args.join(' '));
        guard('s2', request);
        review();
        guard('s1', request);
        const sessionEnv = (session) => identified ? { ...env, CLAUDE_CODE_SESSION_ID: session } : env;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const blocked = git(repo, args, sessionEnv('s2'));
          assert.notEqual(blocked.status, 0, blocked.out);
          assert.match(blocked.stderr, /\[review\]/);
          assert.equal(git(remote, ['show-ref', '--verify', '--quiet', 'refs/heads/topic']).status, 1);
        }
        const both = [...args, 'HEAD:refs/heads/another'];
        guard('s1', bash(repo, 'git ' + both.join(' ')));
        const published = git(repo, both, sessionEnv('s1'));
        assert.equal(published.status, 0, published.out);
        const tip = git(repo, ['rev-parse', 'HEAD']).stdout;
        for (const name of ['topic', 'another']) assert.equal(git(remote, ['rev-parse', name]).stdout, tip);
      });
    }

    test('Codex: a different thread cannot use the review of another session in the same worktree', () => {
      const repo = wide();
      const transcript = record(spawnCall('harness-reviewer'));
      const cwd = path.join(repo, 'src');
      assert.match(codexPush(repo, transcript, { cwd, thread: 'unrelated' }), /^review /);
      assert.equal(codexPush(repo, transcript, { cwd, thread: 's1' }), '');
      assert.equal(codexPush(repo, transcript, { cwd, thread: 'host-id', guardThread: 'host-id' }), '');
    });

    test('Codex: a patch from outside Git cannot rewrite reviewed files in the named repository', () => {
      const repo = wide();
      const home = newDir('tools');
      const cwd = newDir('plain');
      const transcript = record(spawnCall('harness-reviewer', fs.realpathSync(repo)));
      const files = all.map((file) => path.join(repo, file));
      const input = { session_id: 's1', cwd, tool_name: 'apply_patch', tool_input: { command: patchOf(...files) }, transcript_path: transcript };
      const guard = runScript('hooks/guard.mjs', ['--host', 'codex'], { cwd, input, env: { HARNESS_HOME: home } });
      assert.deepEqual(guard, { status: 0, stdout: '', stderr: '' });
      for (const file of all) write(repo, file, 'module.exports = 2;\n');
      assert.equal(runScript('scripts/verify.mjs', [], { cwd: repo }).status, 0);
      assert.match(codexPush(repo, transcript, { home, cwd }), AFTER);
    });

    test('Codex: an unavailable review log does not stop local work', () => {
      const repo = newRepo();
      const dirs = stateDirs(repoState(repo));
      const transcript = record(spawnCall('harness-reviewer'));
      const input = { ...bash(repo, 'ls'), session_id: 's1', transcript_path: transcript };
      try {
        for (const dir of dirs) {
          fs.mkdirSync(path.dirname(dir), { recursive: true });
          fs.writeFileSync(dir, 'not a directory');
        }
        const guard = runScript('hooks/guard.mjs', ['--host', 'codex'], { cwd: repo, input });
        assert.deepEqual(guard, { status: 0, stdout: '', stderr: '' });
      } finally {
        for (const dir of dirs) fs.rmSync(dir, { force: true });
      }
    });

    test('Codex: absent evidence cannot replace the reviewer or the checks', () => {
      const s = codexSitting();
      const records = [record(JSON.stringify({ ...JSON.parse(spawnCall('harness-reviewer')), timestamp: undefined })), path.join(newDir(), 'gone.jsonl'), undefined];
      records.forEach((transcript, index) => {
        s.patch(index + 2);
        const reason = s.push(transcript);
        assert.match(reason, /^verify /);
        assert.match(reason, /^review .*harness-reviewer/m);
      });
    });

    test('with a session id two files fixed after the review are a small change and another role is not a review', () => {
      const s = sitting();
      const propose = () => push(s.repo, { home: s.env.HARNESS_HOME, transcript: reviewed, claudeSession: 's1' });
      s.review();
      s.fix(['src/a.js', 'src/b.js']);
      s.tool('Agent', { subagent_type: 'harness:developer' });
      assert.equal(propose(), '');
      s.fix(['src/c.js', 'docs/note.md']);
      assert.match(propose(), AFTER);
    });

    test('with a session id a commit, rebase or merge that brought the code of others is not an edit', () => {
      const repo = project();
      git(repo, ['checkout', '-q', '-b', 'feature']);
      start(repo, 's1');
      const s = sitting(repo);
      const propose = (base) => push(repo, { base, home: s.env.HARNESS_HOME, transcript: reviewed, claudeSession: 's1' });
      s.fix(all, 1);
      s.review();
      commitOk(repo, 'feat: wide');
      assert.equal(propose(), '');
      const others = (value) => {
        git(repo, ['checkout', '-q', 'main']);
        for (const file of ['src/x.js', 'src/y.js', 'src/z.js']) write(repo, file, `module.exports = ${value};\n`);
        commitOk(repo, `feat: others ${value}`);
        git(repo, ['checkout', '-q', 'feature']);
      };
      others(1);
      assert.equal(git(repo, ['rebase', '-q', 'main']).status, 0);
      s.check();
      assert.match(s.push('main'), AFTER);
      assert.equal(propose('main'), '');
      others(2);
      assert.equal(git(repo, ['merge', '-q', '--no-edit', 'main']).status, 0);
      s.check();
      assert.match(s.push('main'), AFTER);
      assert.equal(propose('main'), '');
    });

    test('a fast-forward after the review brought fresh commits of others: nothing to review again', () => {
      const repo = project();
      start(repo, 's1');
      const s = sitting(repo);
      s.review();
      const theirs = path.join(newDir(), 'theirs');
      assert.equal(git(repo, ['worktree', 'add', '-q', '-b', 'theirs', theirs]).status, 0);
      for (const file of all) write(theirs, file, 'module.exports = 1;\n');
      commitOk(theirs, 'feat: others');
      assert.equal(git(repo, ['merge', '-q', '--ff-only', 'theirs']).status, 0);
      s.check();
      assert.equal(s.push('theirs'), '');
    });

    test('a rebase onto a commit of its own brings nothing: the fixes in that commit are still not reviewed', () => {
      const s = sitting();
      s.review();
      const command = `for f in ${all.join(' ')}; do echo 'module.exports = 2;' > $f; done`;
      s.tool('Bash', { command });
      assert.equal(spawnSync('sh', ['-c', command], { cwd: s.repo }).status, 0);
      commitOk(s.repo, 'fix: remarks');
      write(s.repo, 'docs/note.md', 'v1\n');
      commitOk(s.repo, 'docs: note');
      assert.equal(git(s.repo, ['rebase', '-q', '--force-rebase', 'HEAD~1']).status, 0);
      assert.match(git(s.repo, ['reflog', '--format=%gs']).stdout, /^rebase \(start\): checkout HEAD~1$/m);
      s.check();
      assert.match(s.push(), AFTER);
    });

    test('a fix is an edit whatever git does with it next: folded into the old commit', () => {
      const s = sitting();
      commitOk(s.repo, 'feat: wide');
      s.review();
      s.fix(all);
      git(s.repo, ['add', '-A']);
      assert.equal(git(s.repo, ['commit', '-q', '--amend', '--no-edit']).status, 0);
      assert.match(s.push(), AFTER);
    });

    test('the fixes go to the same reviewer by a message: by its name, by the id of its start', () => {
      const started = (id, name) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Agent', input: { subagent_type: 'harness:reviewer', ...(name ? { name } : {}) } }] } });
      const result = (id, agentId) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id }] }, toolUseResult: { agentId } });
      const transcript = record(
        talk('только текст с "subagent_type":"harness:reviewer" и "agentId":"a11"'),
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't0', name: 'Agent', input: { subagent_type: 'harness:developer', name: 'dev' } }] } }),
        started('t1', 'branch-review'),
        started('t2'),
        result('t0', 'a00'),
        result('t2', 'a22'),
        '{"type":"user","toolUseResult":{"agentId":"a22"',
        '{"type":"assistant","message":{"content":[{"input":{"subagent_type":"harness:reviewer"',
      );
      const s = sitting();
      const send = (to, extra = { transcript_path: transcript }) => s.tool('SendMessage', { to, message: 'Круг 2.' }, extra);
      s.review();
      s.fix(all);
      // a message to another role, to nobody, with no record to tell by: the fixes stay unseen
      for (const to of ['dev', 'a00', 'a11', '', undefined]) send(to);
      send('branch-review', {});
      send('branch-review', { transcript_path: path.join(newDir(), 'gone.jsonl') });
      assert.match(s.push(), AFTER);
      send('branch-review [3fa9c1]');
      assert.equal(s.push(), '');
      s.fix(all, 3);
      send('a22');
      assert.equal(s.push(), '');
    });

    test('a lost Claude review snapshot or unwritable edit log cannot authorize unchecked changes', () => {
      // a session that goes on after a restart of the machine
      const s = sitting();
      s.fix(all);
      assert.match(s.push(), /^review /);
      // the place of the list is taken: the edits and the reviewer go through all the same
      const taken = sitting();
      fs.mkdirSync(path.join(taken.env.HARNESS_HOME, 'trees', 'session-s1.edited'), { recursive: true });
      assert.deepEqual([taken.review().status, taken.review().stdout], [0, '']);
      taken.fix(all);
      assert.match(taken.push(), /^review /);
      const nowhere = sitting();
      fs.writeFileSync(path.join(nowhere.env.HARNESS_HOME, 'trees'), '');
      assert.deepEqual([nowhere.review().status, nowhere.review().stdout], [0, '']);
      // a reviewer started with no session, outside any repository
      const res = runScript('hooks/guard.mjs', [], { cwd: s.repo, input: { cwd: s.repo, tool_name: 'Agent', tool_input: { subagent_type: 'harness:reviewer' } }, env: s.env });
      assert.deepEqual([res.status, res.stdout, res.stderr], [0, '', '']);
      assert.equal(sitting(newDir()).review().status, 0);
    });
  });

  // Seen on a feature of two merge requests: the lead session sat in one worktree, the code was
  // written in another. Only the repository being pushed should decide the result.
  describe('the session edits another repository', () => {
    const noted = (cwd, input, home, args = []) => runScript('hooks/guard.mjs', args, { cwd, input: { session_id: 's1', cwd, ...input }, env: { HARNESS_HOME: home } });
    const edit = (cwd, file, home) => noted(cwd, { tool_name: 'Edit', tool_input: { file_path: file } }, home);
    const pushAt = (cwd, repo, home, transcript) => push(repo, { cwd, home, transcript });
    const list = (home) => (fs.existsSync(path.join(home, 'trees', 'session-s1')) ? fs.readFileSync(path.join(home, 'trees', 'session-s1'), 'utf8').split('\n').filter(Boolean) : []);
    const real = (dir) => fs.realpathSync(dir);
    const code = (repo, ...files) => files.forEach((file) => write(repo, file, 'module.exports = 1;\n'));
    const WIDE = ['src/a.js', 'src/b.js', 'src/c.js'];
    const green = (repo) => assert.equal(runScript('scripts/verify.mjs', [], { cwd: repo }).status, 0);
    // the session writes with its tools: the guard sees every file first
    const wrote = (cwd, repo, home, files, value = 1) => {
      for (const file of files) {
        assert.equal(edit(cwd, path.join(repo, file), home).stdout, '');
        write(repo, file, `module.exports = ${value};\n`);
      }
    };
    // starts the reviewer with this card; returns the record of the session that shows it
    const review = (cwd, home, prompt) => {
      assert.equal(noted(cwd, { tool_name: 'Agent', tool_input: { subagent_type: 'harness:reviewer', prompt } }, home).stdout, '');
      return record(agentCall('harness:reviewer', prompt));
    };

    test('another repository is noted before the edit and checked on its own push', () => {
      const [here, there, home] = [project(), project(), newDir()];
      start(here, 's1');
      assert.equal(edit(here, path.join(there, 'src/a.js'), home).stdout, '');
      assert.deepEqual(list(home), [real(there)]);
      code(there, 'src/a.js', 'src/b.js', 'src/c.js');
      // the same repository by its real path, by a link to it and in a folder that is not there yet: still one line
      const link = path.join(newDir(), 'link');
      fs.symlinkSync(there, link);
      for (const file of [path.join(real(there), 'src/b.js'), path.join(link, 'src/c.js'), path.join(there, 'src/deep/new/d.js')]) edit(here, file, home);
      assert.deepEqual(list(home), [real(there)]);

      const transcript = record(talk('готово'));
      const blocked = pushAt(here, there, home, transcript);
      assert.match(blocked, /^verify .*verify\.mjs.*\nreview Ревью обязательно/);
      assert.equal(pushAt(here, there, home, transcript), blocked);
      assert.equal(pushAt(here, here, home, transcript), '');
      edit(here, path.join(there, 'src/a.js'), home);
      write(there, 'src/a.js', 'module.exports = 2;\n');
      assert.equal(runScript('scripts/verify.mjs', [], { cwd: there }).status, 0);
      assert.match(pushAt(here, there, home, transcript), /^review Ревью обязательно/);
      // a reviewer sent to that repository covers it
      edit(here, path.join(there, 'src/a.js'), home);
      write(there, 'src/a.js', 'module.exports = 3;\n');
      green(there);
      assert.equal(pushAt(here, there, home, review(here, home, `Пакет: ${real(there)}`)), '');
    });

    test('the reviewer was sent to the home repository only: the other one still needs a review, until a card names it', () => {
      const [here, there, home] = [project(), project(), newDir()];
      start(here, 's1');
      wrote(here, there, home, WIDE);
      green(there);
      const blocked = pushAt(here, there, home, review(here, home, 'Пакет: ' + real(here)));
      assert.match(blocked, /^review .*harness:reviewer/);

      wrote(here, there, home, WIDE, 2);
      green(there);
      assert.equal(pushAt(here, there, home, review(here, home, `Пакет: ${real(there)}`)), '');
    });

    test('Codex: a reviewer covers only the worktrees named in its card, otherwise just the home tree', () => {
      const [here, home] = [project(), newDir()];
      const there = `${here}-second`;
      assert.equal(git(here, ['worktree', 'add', '-q', '-b', 'second', there]).status, 0);
      start(here, 's1');
      const pushAfter = (value, message) => {
        for (const repo of [here, there]) {
          const files = WIDE.map((file) => path.join(repo, file));
          const result = noted(here, { tool_name: 'apply_patch', tool_input: { command: patchOf(...files) } }, home, ['--host', 'codex']);
          assert.equal(result.status, 0, result.stderr);
          assert.equal(result.stdout, '');
          for (const file of WIDE) write(repo, file, `module.exports = ${value};\n`);
          green(repo);
        }
        const transcript = record(spawnCall('harness-reviewer', message), '{"name":"spawn_agent","arguments":"reviewer"');
        return [here, there].map((repo) => codexPush(repo, transcript, { home, cwd: here }));
      };
      const unnamed = pushAfter(1, 'Проверь дифф.');
      assert.equal(unnamed[0], '');
      assert.match(unnamed[1], /^review .*harness-reviewer/);
      const named = pushAfter(2, 'Пакет: ' + real(there));
      assert.match(named[0], /^review .*harness-reviewer/);
      assert.equal(named[1], '');
      assert.deepEqual(pushAfter(3, 'Пакеты: ' + real(here) + ', ' + real(there)), ['', '']);
    });

    test('the card names one of two other repositories: the one whose path only begins the same is not covered', () => {
      const [here, there, home] = [project(), project(), newDir()];
      const second = `${there}-second`;
      assert.equal(git(there, ['worktree', 'add', '-q', '-b', 'second', second]).status, 0);
      start(here, 's1');
      for (const repo of [there, second]) {
        wrote(here, repo, home, WIDE);
        green(repo);
      }
      const transcript = review(here, home, 'Пакет: ' + real(second));
      assert.match(pushAt(here, there, home, transcript), /^review .*harness:reviewer/);
      assert.equal(pushAt(here, second, home, transcript), '');
    });

    test('the card names no repository of the session: the review counts for the home one only', () => {
      const [here, there, home] = [project(), project(), newDir()];
      start(here, 's1');
      for (const repo of [here, there]) {
        wrote(here, repo, home, WIDE);
        green(repo);
      }
      const transcript = review(here, home, 'Проверь дифф ветки.');
      assert.match(pushAt(here, there, home, transcript), /^review .*harness:reviewer/);
      assert.equal(pushAt(here, here, home, transcript), '');
    });

    test('the card names a worktree inside the home repository: the home one is not covered', () => {
      const [here, home] = [project(), newDir()];
      const inner = path.join(here, '.claude/worktrees/task');
      write(here, '.git/info/exclude', '.claude/worktrees/\n');
      assert.equal(git(here, ['worktree', 'add', '-q', '-b', 'task', inner]).status, 0);
      start(here, 's1');
      for (const repo of [here, inner]) {
        wrote(here, repo, home, WIDE);
        green(repo);
      }
      const transcript = review(here, home, 'Пакет: ' + real(inner));
      assert.match(pushAt(here, here, home, transcript), /^review .*harness:reviewer/);
      assert.equal(pushAt(here, inner, home, transcript), '');
    });

    test('a message to the same reviewer counts for the tree of its card, a message with a path for the named tree', () => {
      const [here, there, home] = [project(), project(), newDir()];
      const input = { subagent_type: 'harness:reviewer', name: 'rev', prompt: `Пакет: ${real(there)}` };
      const transcript = record(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Agent', input }] } }));
      const send = (message) => noted(here, { tool_name: 'SendMessage', tool_input: { to: 'rev', message }, transcript_path: transcript }, home);
      const both = (value) => {
        for (const repo of [here, there]) {
          wrote(here, repo, home, WIDE, value);
          green(repo);
        }
      };
      start(here, 's1');
      both(1);
      noted(here, { tool_name: 'Agent', tool_input: input }, home);

      both(2);
      send('Круг 2.');
      assert.match(pushAt(here, here, home, transcript), /^review .*harness:reviewer/);
      assert.equal(pushAt(here, there, home, transcript), '');

      both(3);
      send(`Посмотри ещё ${real(here)}`);
      assert.match(pushAt(here, there, home, transcript), AFTER);
      assert.equal(pushAt(here, here, home, transcript), '');
    });

    test('a noted repository without the list of edits: every changed file of it counts', () => {
      const [here, there, home] = [project(), project(), newDir()];
      start(here, 's1');
      wrote(here, there, home, ['src/a.js']);
      code(there, 'src/b.js', 'src/c.js');
      fs.rmSync(path.join(home, 'trees', 'session-s1.edited'));
      assert.match(pushAt(here, there, home), /^verify .*\nreview /);
    });

    test('a worktree deleted and made again at the same path is checked as any other', () => {
      const [here, home] = [project(), newDir()];
      const side = path.join(newDir(), 'side');
      const add = (branch) => assert.equal(git(here, ['worktree', 'add', '-q', '-b', branch, side]).status, 0);
      start(here, 's1');
      add('one');
      wrote(here, side, home, ['src/a.js']);
      assert.equal(git(here, ['worktree', 'remove', '--force', side]).status, 0);
      add('two');
      wrote(here, side, home, WIDE);
      assert.match(pushAt(here, side, home, record(talk('готово'))), /^verify .*\nreview Ревью обязательно/);
    });

    // The session made a small checked change in a repository where somebody else works as well.
    function shared() {
      const [here, there, home] = [project(), project(), newDir()];
      const propose = () => pushAt(here, there, home, record(talk('готово')));
      start(here, 's1');
      wrote(here, there, home, ['src/own.js']);
      green(there);
      assert.equal(propose(), '');
      // Another session or a person: none of these edits went through this session's tools.
      code(there, 'src/a.js', 'src/b.js', 'src/c.js', 'src/d.js', 'src/e.js');
      return { here, there, home, propose };
    }

    test('files written by someone else still count if included in the proposed push', () => {
      const { here, home, propose } = shared();
      assert.equal(pushAt(here, here, home), '');
      assert.match(propose(), /^verify .*\nreview /);
    });

    test('a change in another repository counts only against that repository', () => {
      const { here, there, home, propose } = shared();
      wrote(here, there, home, ['src/own.js'], 2);
      assert.match(propose(), /^verify .*\nreview /);
      assert.equal(pushAt(here, here, home), '');
      wrote(here, there, home, ['src/own2.js', 'src/own3.js']);
      assert.match(propose(), /Ревью обязательно/);
    });

    test('each worktree of the same repository needs its own verification', () => {
      const [here, home] = [project(), newDir()];
      const side = path.join(newDir(), 'side');
      assert.equal(git(here, ['worktree', 'add', '-q', '-b', 'side', side]).status, 0);
      start(here, 's1');
      edit(here, path.join(here, 'src/a.js'), home);
      for (const file of ['src/a.js', 'src/b.js']) edit(here, path.join(side, file), home);
      assert.deepEqual(list(home), [real(here), real(side)]);
      code(here, 'src/a.js');
      code(side, 'src/a.js', 'src/b.js');
      assert.match(pushAt(here, here, home), /^verify /);
      assert.match(pushAt(here, side, home), /^verify /);
      green(here);
      assert.equal(pushAt(here, here, home), '');
      assert.match(pushAt(here, side, home), /^verify /);
    });

    test('the session moved to another folder: the repository it left is still checked', () => {
      const [here, there, home] = [project(), project(), newDir()];
      start(here, 's1');
      edit(here, path.join(here, 'src/a.js'), home);
      code(here, 'src/a.js');
      start(there, 's1');
      assert.match(pushAt(there, here, home), /^verify /);
      assert.equal(pushAt(there, there, home), '');
      wrote(there, here, home, ['src/b.js']);
      assert.match(pushAt(newDir(), here, home), /^verify /);
    });

    test('a worktree inside a repository that is already noted is noted as well', () => {
      const [here, home] = [project(), newDir()];
      const inner = path.join(here, '.claude/worktrees/task');
      write(here, '.git/info/exclude', '.claude/worktrees/\n');
      start(here, 's1');
      edit(here, path.join(here, 'src/a.js'), home);
      assert.equal(git(here, ['worktree', 'add', '-q', '-b', 'task', inner]).status, 0);
      for (const file of WIDE) edit(here, path.join(inner, file), home);
      assert.deepEqual(list(home), [real(here), real(inner)]);
      code(inner, 'src/a.js', 'src/b.js', 'src/c.js');
      assert.match(pushAt(here, inner, home), /^verify .*\nreview /);
    });

    test('a repository first edited after the review is counted whole', () => {
      const [here, there, home] = [project(), project(), newDir()];
      const transcript = record(agentCall('harness:reviewer'));
      start(here, 's1');
      noted(here, { tool_name: 'Agent', tool_input: { subagent_type: 'harness:reviewer' } }, home);
      for (const file of ['src/a.js', 'src/b.js', 'src/c.js']) edit(here, path.join(there, file), home);
      code(there, 'src/a.js', 'src/b.js', 'src/c.js');
      assert.equal(runScript('scripts/verify.mjs', [], { cwd: there }).status, 0);
      assert.match(pushAt(here, there, home, transcript), /^review .*harness:reviewer/);
    });

    test('a note of the hooks that cannot be read in one repository does not silence the others', () => {
      const [here, there, home] = [project(), project(), newDir()];
      start(here, 's1');
      edit(here, path.join(there, 'src/a.js'), home);
      code(here, 'src/a.js');
      code(there, 'src/a.js');
      fs.writeFileSync(path.join(stateDirs(repoState(there))[0], 'session-s1.json'), '{');
      assert.match(pushAt(here, here, home), /^verify /);
      assert.match(pushAt(here, there, home), /^verify /);
    });

    test('a scratch repository of the agent in the temp directory is not work to check', () => {
      const [here, scratch, cloned, home] = [project(), project(), project(), newDir()];
      const asAgent = (file, env) => runScript('hooks/guard.mjs', [], { cwd: here, input: { session_id: 's1', cwd: here, tool_name: 'Edit', tool_input: { file_path: file } }, env: { HARNESS_HOME: home, HARNESS_HOOKS_IN_TEMP: '', ...env } });
      const tmp = path.dirname(real(scratch));
      asAgent(path.join(scratch, 'src/a.js'), { TMPDIR: tmp });
      assert.deepEqual(list(home), []);
      // a clone of a real project in the same place is work, and so is anything when the temp directory cannot be told
      assert.equal(git(cloned, ['remote', 'add', 'origin', newRemotePair().url]).status, 0);
      asAgent(path.join(cloned, 'src/a.js'), { TMPDIR: tmp });
      asAgent(path.join(scratch, 'src/a.js'), { TMPDIR: path.join(tmp, 'gone') });
      assert.deepEqual(list(home), [real(cloned), real(scratch)]);
    });

    test('an edit the guard denies, and a folder that only looks like a repository, are not noted', () => {
      const [here, there, home] = [project(), project(), newDir()];
      const patch = `*** Begin Patch\n*** Update File: ${path.join(there, '.env')}\n@@\n-1\n+2\n*** End Patch\n`;
      const res = runScript('hooks/guard.mjs', ['--host', 'codex'], { cwd: there, input: { session_id: 's1', cwd: there, tool_name: 'apply_patch', tool_input: { command: patch } }, env: { HARNESS_HOME: home } });
      assert.equal(JSON.parse(res.stdout).hookSpecificOutput.permissionDecision, 'deny');
      const fake = newDir();
      fs.mkdirSync(path.join(fake, '.git'));
      edit(here, path.join(fake, 'src/a.js'), home);
      assert.deepEqual(list(home), []);
    });

    test('Codex: the files of a patch', () => {
      const [here, there, home] = [project(), project(), newDir()];
      const patch = `*** Begin Patch\n*** Update File: ${path.join(there, 'src/a.js')}\n@@\n-1\n+2\n*** End Patch\n`;
      noted(here, { tool_name: 'apply_patch', tool_input: { command: patch } }, home, ['--host', 'codex']);
      assert.deepEqual(list(home), [real(there)]);
    });

    test('Codex: a push requires checks in the repository a file was moved into', () => {
      const [here, there, home] = [project(), project(), newDir()];
      write(here, 'draft.md', 'draft\n');
      commitOk(here, 'docs: draft');
      start(here, 's1');
      const target = path.join(there, 'check-draft.js');
      const command = `*** Begin Patch\n*** Update File: draft.md\n*** Move to: ${target}\n@@\n-draft\n+module.exports = 1;\n*** End Patch`;
      const result = noted(here, { tool_name: 'apply_patch', tool_input: { command } }, home, ['--host', 'codex']);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, '');
      remove(here, 'draft.md');
      code(there, 'check-draft.js');
      assert.match(pushAt(here, there, home), /^verify .*verify\.mjs/);
      assert.equal(pushAt(here, here, home), '');
    });

    test('what is not noted: a command, a file outside any repository, a call without a session', () => {
      const [here, home] = [project(), newDir()];
      noted(here, { tool_name: 'Bash', tool_input: { command: 'ls' } }, home);
      edit(here, path.join(newDir(), 'notes/today.md'), home);
      runScript('hooks/guard.mjs', [], { cwd: here, input: { cwd: here, tool_name: 'Edit', tool_input: { file_path: path.join(here, 'src/a.js') } }, env: { HARNESS_HOME: home } });
      assert.deepEqual(fs.readdirSync(home), []);
    });

    test('a noted repository that is gone or was left as it was asks for nothing', () => {
      const [here, there, gone, home] = [project(), project(), project(), newDir()];
      start(here, 's1');
      edit(here, path.join(there, 'src/a.js'), home);
      edit(here, path.join(gone, 'src/a.js'), home);
      code(gone, 'src/a.js');
      fs.rmSync(gone, { recursive: true });
      assert.equal(pushAt(here, here, home), '');
    });

    test('nowhere to keep the list: the edit goes through all the same, and old lists are cleared', () => {
      const [here, there, home] = [project(), project(), newDir()];
      const file = path.join(newDir(), 'not-a-folder');
      fs.writeFileSync(file, '');
      const res = edit(here, path.join(there, 'src/a.js'), file);
      assert.deepEqual([res.status, res.stdout, res.stderr], [0, '', '']);

      const old = (Date.now() - 31 * 24 * 3600 * 1000) / 1000;
      for (const name of ['trees/session-old', 'trees/session-old.edited']) {
        write(home, name, '/gone\n');
        fs.utimesSync(path.join(home, name), old, old);
      }
      edit(here, path.join(there, 'src/a.js'), home);
      assert.deepEqual(fs.readdirSync(path.join(home, 'trees')).sort(), ['session-s1', 'session-s1.edited']);
    });
  });

  // Seen on a real plan: the agents checked that every remark was reflected in the text, and an
  // outside architect found new holes three rounds in a row by replaying each decision on the code.
  describe('a changed plan no plan reviewer replayed on the code', () => {
    function planned(files = ['openspec/changes/search/design.md']) {
      const repo = project();
      start(repo, 's1');
      for (const file of files) write(repo, file, 'v1\n');
      return repo;
    }

    test('only the plan changed: every push requires plan review, not verify', () => {
      const repo = planned(['openspec/changes/search/design.md', 'packages/app/openspec/changes/search/tasks.md', 'openspec/changes/search/.openspec.yaml']);
      const transcript = record(agentCall('harness:reviewer'), talk('роль "subagent_type":"harness:plan-reviewer" только упомянута'));
      const blocked = push(repo, { transcript });
      assert.match(blocked, /^plan План менялся.*роли harness:plan-reviewer /);
      assert.doesNotMatch(blocked, /verify\.mjs|Ревью обязательно/);
      assert.equal(push(repo, { transcript }), blocked);
      assert.deepEqual(stop(repo, 's1', { transcript_path: transcript }), {});
      write(repo, 'openspec/changes/search/design.md', 'v2\n');
      assert.equal(push(repo, { transcript }), blocked);
    });

    test('the plan reviewer ran: only the reviewed plan passes', () => {
      const repo = planned();
      assert.equal(push(repo, { transcript: record(agentCall('harness:plan-reviewer')) }), '');
      const transcript = record(spawnCall('harness-plan-reviewer'));
      assert.equal(codexPush(repo, transcript), '');
      write(repo, 'openspec/changes/search/design.md', 'v2\n');
      assert.match(codexPush(repo, transcript), /^plan .*harness-plan-reviewer/);
      assert.match(codexPush(repo, record(spawnCall('harness-reviewer'))), /^plan .*harness-plan-reviewer/);
      fs.appendFileSync(transcript, spawnCall('harness-plan-reviewer') + '\n');
      assert.equal(codexPush(repo, transcript), '');
    });

    test('Claude: a plan changed after review needs a new review even before the first push', () => {
      const repo = planned();
      const home = newDir('plan-review');
      const input = { session_id: 's1', cwd: repo, tool_name: 'Agent', tool_input: { subagent_type: 'harness:plan-reviewer', prompt: 'Проверь план.' } };
      const review = () => runScript('hooks/guard.mjs', [], { cwd: repo, input, env: { HARNESS_HOME: home } });
      assert.deepEqual(review(), { status: 0, stdout: '', stderr: '' });
      write(repo, 'openspec/changes/search/design.md', 'v2\n');
      assert.match(push(repo, { home }), /^plan /);
      assert.deepEqual(review(), { status: 0, stdout: '', stderr: '' });
      assert.equal(push(repo, { home }), '');
    });

    test('other docs are not a plan, the paths a repository names are', () => {
      const repo = planned(['docs/plans/search.md', 'README.md']);
      assert.equal(push(repo, { transcript: record(talk('готово')) }), '');
      git(repo, ['config', '--add', 'harness.plans', 'docs/plans/*']);
      git(repo, ['config', '--add', 'harness.plans', 'stages.yaml']);
      assert.match(push(repo, { transcript: record(talk('готово')) }), /^plan План менялся/);
    });

    test('code and the plan together: verify, the review and the plan review in one message', () => {
      const repo = planned(['openspec/changes/search/stages.yaml', 'openspec/changes/search/more.yaml', 'src/a.js', 'src/b.js']);
      const both = push(repo, { transcript: record(talk('готово')) });
      // A plan kept in yaml is not code for the reviewer of the diff.
      assert.match(both, /^verify .*\nplan План менялся/);
      assert.doesNotMatch(both, /Ревью обязательно/);
      write(repo, 'src/c.js', 'module.exports = 1;\n');
      const all = push(repo, { transcript: record(talk('готово')) });
      assert.match(all, /^verify .*\nreview .*\nplan /);
      const planOnly = push(repo, { transcript: record(agentCall('harness:plan-reviewer')) });
      assert.match(planOnly, /^verify .*verify\.mjs.*\nreview Ревью обязательно/);
      assert.doesNotMatch(planOnly, /^plan /m);
      write(repo, 'src/c.js', 'module.exports = 2;\n');
      const codeOnly = codexPush(repo, record(spawnCall('harness-reviewer')));
      assert.match(codeOnly, /^verify .*verify\.mjs.*\nplan План менялся/);
      assert.doesNotMatch(codeOnly, /^review /m);
      const reviewed = codexPush(repo, record(spawnCall('harness-reviewer'), spawnCall('harness-plan-reviewer')));
      assert.match(reviewed, /^verify [^\n]+$/);
    });
  });

  // Seen on stacked branches: a branch was moved onto the fresh remote branch it stands on,
  // and the hook counted over a thousand changed files where the session had touched a few.
  test('what a rebase put the branch onto is not the session\'s change', () => {
    const { repo } = newRemotePair();
    write(repo, 'package.json', JSON.stringify({ name: 'x', scripts: { test: 'node -e "process.exit(0)"' } }));
    commitOk(repo, 'chore: project', { HARNESS_ALLOW: 'deps' });
    git(repo, ['checkout', '-q', '-b', 'stage-1']);
    git(repo, ['push', '-q', 'origin', 'stage-1']);
    git(repo, ['checkout', '-q', '-b', 'stage-2', 'origin/stage-1']);
    write(repo, 'docs/plan.md', 'v1\n');
    commitOk(repo, 'docs: plan');
    start(repo, 's1');

    // the others go on in stage-1 while the session runs: in a folder of their own, since
    // what is committed in this one is the session's
    const others = path.join(newDir('others'), 'stage-1');
    assert.equal(git(repo, ['worktree', 'add', '-q', others, 'stage-1']).status, 0);
    for (const name of ['a', 'b', 'c', 'd']) write(others, `src/${name}.js`, 'module.exports = 0;\n');
    commitOk(others, 'feat: what the others did');
    git(others, ['push', '-q', 'origin', 'stage-1']);
    assert.equal(git(repo, ['rebase', '-q', 'origin/stage-1']).status, 0);
    assert.equal(push(repo, { base: 'origin/stage-1' }), '');
    write(repo, 'docs/plan.md', 'v2\n');
    commitOk(repo, 'docs: plan again');
    assert.equal(push(repo, { base: 'origin/stage-1' }), '');

    write(repo, 'src/own.js', 'module.exports = 1;\n');
    commitOk(repo, 'feat: own');
    const reason = push(repo, { base: 'origin/stage-1' });
    assert.match(reason, /^verify /);
    assert.doesNotMatch(reason, /^review /m);
    assert.equal(git(repo, ['push', '-q', 'origin', 'stage-2', 'stage-2:stage-3']).status, 0);
    assert.equal(push(repo, { base: 'origin/stage-3' }), '');
  });

  test('its own commits stay its own: a fixup squashed into them, a subject that talks about a rebase', () => {
    const repo = project();
    start(repo, 's1');
    const transcript = record(talk('готово'));
    for (const name of ['a', 'b', 'c', 'd']) {
      write(repo, `src/${name}.js`, 'module.exports = 0;\n');
      commitOk(repo, name === 'a' ? 'fix(rebase): checkout the right base' : `feat: ${name}`);
    }
    assert.match(push(repo, { transcript }), /^verify .*\nreview Ревью обязательно/);
    // the base of this rebase is a commit of the session itself
    write(repo, 'src/d.js', 'module.exports = 1;\n');
    commitOk(repo, 'fixup! feat: d');
    assert.equal(git(repo, ['rebase', '-q', '-i', '--autosquash', 'HEAD~2'], { GIT_SEQUENCE_EDITOR: 'true' }).status, 0);
    assert.match(push(repo, { transcript }), /^verify .*\nreview Ревью обязательно/);
  });

  test('its own commits stay its own after a pull that rebased them and after a merge it made', () => {
    const { repo, url } = newRemotePair();
    const old = { GIT_AUTHOR_DATE: '2026-01-10T10:00:00Z', GIT_COMMITTER_DATE: '2026-01-10T10:00:00Z' };
    git(repo, ['checkout', '-q', '-b', 'feature']);
    start(repo, 's1');
    const transcript = record(talk('готово'));
    for (const name of ['a', 'b', 'c', 'd']) {
      write(repo, `src/${name}.js`, 'module.exports = 0;\n');
      commitOk(repo, `feat: ${name}`);
    }
    // the others push to the default branch meanwhile; the pull names the remote by its address
    const others = path.join(newDir('others'), 'main');
    assert.equal(git(repo, ['worktree', 'add', '-q', others, 'main']).status, 0);
    write(others, 'lib/theirs.js', 'module.exports = 0;\n');
    commitOk(others, 'feat: what the others did');
    git(others, ['push', '-q', 'origin', 'main']);
    assert.equal(git(repo, ['pull', '-q', '--rebase', url, 'main']).status, 0);
    write(repo, 'src/d.js', 'module.exports = 1;\n');
    commitOk(repo, 'fixup! feat: d');
    assert.equal(git(repo, ['rebase', '-q', '-i', '--autosquash', 'HEAD~2'], { GIT_SEQUENCE_EDITOR: 'true' }).status, 0);
    assert.match(push(repo, { transcript, base: 'origin/main' }), /^verify .*\nreview Ревью обязательно/);

    // a merge the session made is its commit: a rebase that starts from it hides nothing
    write(others, 'lib/more.js', 'module.exports = 0;\n');
    commitOk(others, 'feat: more of the others', old);
    git(others, ['push', '-q', 'origin', 'main']);
    git(repo, ['fetch', '-q', 'origin']);
    assert.equal(git(repo, ['merge', '-q', '--no-edit', 'origin/main']).status, 0);
    write(repo, 'src/e.js', 'module.exports = 0;\n');
    commitOk(repo, 'feat: e');
    // a reworded commit is made anew, so the rebase does start from the merge. The message does
    // change: the same message within the same second gives the same commit and no entry.
    assert.equal(git(repo, ['rebase', '-q', '-i', 'HEAD~1'], { GIT_SEQUENCE_EDITOR: "sed -i.bak -e 's/^pick/reword/'", GIT_EDITOR: "sed -i.bak -e '1s/$/, said anew/'" }).status, 0);
    assert.match(git(repo, ['reflog', '-4', '--format=%gs']).stdout, /\(reword\)/);
    assert.match(push(repo, { transcript, base: 'origin/main' }), /^verify .*\nreview Ревью обязательно/);
  });

  test('a rebase cannot send old unreviewed changes to a new base', () => {
    const repo = project();
    const old = { GIT_AUTHOR_DATE: '2026-01-10T10:00:00Z', GIT_COMMITTER_DATE: '2026-01-10T10:00:00Z' };
    git(repo, ['checkout', '-q', '-b', 'feature']);
    for (const name of ['a', 'b', 'c']) write(repo, `src/${name}.js`, 'module.exports = 0;\n');
    write(repo, 'openspec/changes/search/design.md', 'v1\n');
    commitOk(repo, 'feat: prepared before the session', old);
    git(repo, ['checkout', '-q', '-']);
    write(repo, 'lib/fresh.js', 'module.exports = 0;\n');
    commitOk(repo, 'feat: what the others did', old);
    git(repo, ['checkout', '-q', 'feature']);
    start(repo, 's1');
    assert.equal(git(repo, ['rebase', '-q', '-']).status, 0);
    const asked = push(repo, { base: 'main', transcript: record(talk('готово')) });
    assert.match(asked, /^verify .*verify\.mjs.*\nreview Ревью обязательно.*\nplan План менялся/);
  });

  test('a merge of the fresh default branch excludes upstream work but still checks the outgoing code', () => {
    const repo = project();
    const old = { GIT_AUTHOR_DATE: '2026-01-10T10:00:00Z', GIT_COMMITTER_DATE: '2026-01-10T10:00:00Z' };
    git(repo, ['checkout', '-q', '-b', 'fresh']);
    write(repo, 'lib/a.js', 'module.exports = 0;\n');
    commitOk(repo, 'feat: what the others did', old);
    git(repo, ['checkout', '-q', '-']);
    write(repo, 'src/mine.js', 'module.exports = 0;\n');
    commitOk(repo, 'feat: prepared before the session', old);
    start(repo, 's1');
    git(repo, ['merge', '-q', '--no-edit', 'fresh']);
    assert.equal(push(repo, { base: 'HEAD' }), '');
    assert.match(push(repo, { base: 'fresh' }), /^verify /);
  });

  test('a session snapshot without a start time does not exempt the push', () => {
    const repo = project();
    start(repo, 's1');
    const file = path.join(stateDirs(repoState(repo))[0], 'session-s1.json');
    const { at, ...rest } = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(Number.isFinite(at));
    fs.writeFileSync(file, JSON.stringify(rest));
    write(repo, 'src/a.js', 'module.exports = 1;\n');
    commitOk(repo, 'feat: a');
    assert.match(push(repo), /^verify /);
  });

  test('recorded commands win over detection, and no commands is an explicit error', () => {
    const repo = project();
    fs.mkdirSync(path.join(repo, '.git/harness'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git/harness/verify'), '# from AGENTS.md\nunit: node -e "process.exit(0)"\n');
    const list = runScript('scripts/verify.mjs', ['--list'], { cwd: repo });
    assert.match(list.stdout, /unit: node -e/);
    assert.doesNotMatch(list.stdout, /lint/);
    const bare = newRepo();
    assert.equal(runScript('scripts/verify.mjs', [], { cwd: bare }).status, 2);
  });
});

// Losing tests is found out on the server otherwise: the push of an agent session is stopped there.
describe('verify tells of the tests removed or switched off since what the server has', () => {
  const NOTICE = 'harness: внимание [tests]';
  const PASS_ON = 'verify: перенеси этот список в отчёт — на сервер такое отправляет человек';
  const manifest = JSON.stringify({ name: 'x', scripts: { test: 'node -e "process.exit(0)"' } });
  // Put together at run time: written out, they would be tests switched off in this very file.
  const off = (how) => `test.${how}('later', () => { check(3); });\n`;
  const tests = "test('adds', () => { check(1); });\ntest('subtracts', () => { check(2); });\n";
  const verify = (cwd, args = [], root = plugin, env = {}) => {
    const res = spawnSync('node', [path.join(root, 'scripts/verify.mjs'), ...args], { cwd, env: { ...baseEnv, CLAUDECODE: '1', ...env }, encoding: 'utf8' });
    return { status: res.status, stdout: res.stdout, stderr: res.stderr };
  };
  // The files are in the commit of the current branch, a package among them.
  function fill(repo) {
    write(repo, 'package.json', manifest);
    write(repo, 'packages/a/package.json', manifest);
    write(repo, 'packages/a/a.test.js', tests);
    write(repo, 'src/math.test.js', tests);
    commitOk(repo, 'chore: project', { HARNESS_ALLOW: 'all' });
    return repo;
  }
  // The same with the commit on the server and a working branch checked out from it.
  function branch() {
    const { repo } = newRemotePair('main');
    fill(repo);
    assert.equal(git(repo, ['push', '-q', 'origin', 'main']).status, 0);
    assert.equal(git(repo, ['checkout', '-q', '-b', 'feature/x']).status, 0);
    return repo;
  }
  const silent = (res) => {
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /^✓ test[^\n]*\nverify: ПРОЙДЕН \(1 из 1\)[^\n]*\n$/);
    assert.equal(res.stderr, '');
  };
  const warned = (res, file, last, notice = NOTICE) => {
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const [before, after] = res.stdout.split(notice);
    assert.ok(after, res.stdout);
    assert.doesNotMatch(before, /ПРОЙДЕН/);
    assert.ok(after.includes(file), res.stdout);
    const lines = after.trimEnd().split('\n');
    assert.equal(lines.at(-2), PASS_ON);
    assert.match(lines.at(-1), last);
  };

  const losses = {
    'a test file deleted and not committed': ['src/math.test.js', (repo) => remove(repo, 'src/math.test.js')],
    'a test removed in a commit of the branch': ['src/math.test.js', (repo) => {
      write(repo, 'src/math.test.js', `${tests.split('\n')[0]}\n`);
      commitOk(repo, 'refactor: math');
    }],
    'a test skipped and not committed': ['src/math.test.js', (repo) => write(repo, 'src/math.test.js', tests + off('skip'))],
    'the only one left on in an untracked file': ['src/new.test.js', (repo) => write(repo, 'src/new.test.js', tests + off('only'))],
  };
  for (const [name, [file, lose]] of Object.entries(losses)) {
    test(`${name}: the list and the request to pass it on come before the result`, () => {
      const repo = branch();
      lose(repo);
      warned(verify(repo), file, /^verify: ПРОЙДЕН \(1 из 1\)$/);
    });
  }

  test('a state that has already passed is warned about again', () => {
    const repo = branch();
    remove(repo, 'src/math.test.js');
    verify(repo);
    warned(verify(repo), 'src/math.test.js', /^verify: ПРОЙДЕН ранее/);
  });

  test('CI and deploy alone are reported by verify, including on a cache hit', () => {
    const repo = branch();
    write(repo, '.gitlab-ci.yml', 'stages: [test]\n');
    commitOk(repo, 'ci: tests', { CODEX_THREAD_ID: 'verify' });
    write(repo, 'deploy/app.yaml', 'replicas: 2\n');
    for (const last of [/^verify: ПРОЙДЕН \(1 из 1\)$/, /^verify: ПРОЙДЕН ранее/]) {
      const res = verify(repo);
      warned(res, '.gitlab-ci.yml', last, 'harness: внимание [protected]');
      assert.match(res.stdout, /deploy\/app\.yaml/);
      assert.doesNotMatch(res.stdout, /ЗАПРЕТ/);
    }
  });

  test('the index and the working copy stay as they were', () => {
    const repo = branch();
    write(repo, 'staged.txt', 'staged\n');
    git(repo, ['add', 'staged.txt']);
    write(repo, 'untracked.txt', 'new\n');
    remove(repo, 'src/math.test.js');
    const state = () => git(repo, ['status', '--porcelain']).stdout + git(repo, ['ls-files', '-s']).stdout;
    const before = state();
    assert.match(before, /^A {2}staged\.txt$/m);
    warned(verify(repo), 'src/math.test.js', /^verify: ПРОЙДЕН/);
    assert.equal(state(), before);
  });

  test('not a word: no test is lost, no remote, outside git', () => {
    const repo = branch();
    write(repo, 'src/a.js', 'module.exports = 1;\n');
    write(repo, 'src/new.test.js', tests);
    silent(verify(repo));

    const alone = fill(newRepo());
    remove(alone, 'src/math.test.js');
    silent(verify(alone));

    const plain = newDir('plain');
    write(plain, 'package.json', manifest);
    silent(verify(plain));
  });

  test('not a word in a check of one package, though the root has something to tell', () => {
    const repo = branch();
    remove(repo, 'packages/a/a.test.js');
    silent(verify(repo, ['--cwd', path.join(repo, 'packages/a')]));
    warned(verify(repo), 'packages/a/a.test.js', /^verify: ПРОЙДЕН/);
  });

  const unavailable = (res) => {
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /^✓ test[^\n]*\nverify: не удалось сравнить изменения с сервером\. Укажи это в отчёте\.\nverify: ПРОЙДЕН \(1 из 1\)\n$/);
    assert.equal(res.stderr, '');
  };

  test('a copy of the plugin without the report warns and still passes', () => {
    const repo = branch();
    remove(repo, 'src/math.test.js');
    const copy = newDir('plugin-copy');
    fs.cpSync(plugin, copy, { recursive: true });
    warned(verify(repo, ['--force'], copy), 'src/math.test.js', /^verify: ПРОЙДЕН/);
    remove(copy, 'git-hooks/checks/pre-push');
    unavailable(verify(repo, ['--force'], copy));
  });

  test('a failed report produces a warning without exposing partial output, and verify passes', () => {
    const repo = branch();
    remove(repo, 'src/math.test.js');
    const bin = newDir('bin');
    // the shell verify calls: the report alone breaks, the checks themselves run
    fs.writeFileSync(path.join(bin, 'sh'), '#!/bin/sh\ncase "$*" in *--report*) echo "harness: внимание [tests] half a list" >&2; exit 1 ;; esac\nexec /bin/sh "$@"\n', { mode: 0o755 });
    unavailable(verify(repo, [], plugin, { PATH: `${bin}${path.delimiter}${process.env.PATH}` }));
    warned(verify(repo), 'src/math.test.js', /^verify: ПРОЙДЕН ранее/);
  });

  test('nothing to compare with: the report says so, and there is no list to pass on', () => {
    const repo = fill(newRepo());
    // nobody has fetched from it: what it holds is not known here
    git(repo, ['remote', 'add', 'origin', newRemotePair('main').url]);
    remove(repo, 'src/math.test.js');
    const report = 'harness: тесты не с чем сравнить[^\\n]*\\n';
    for (const [before, last] of [['✓ test[^\\n]*\\n', 'ПРОЙДЕН \\(1 из 1\\)'], ['', 'ПРОЙДЕН ранее[^\\n]*']]) {
      const res = verify(repo);
      assert.equal(res.status, 0, res.stdout + res.stderr);
      assert.match(res.stdout, new RegExp(`^${before}${report}verify: ${last}\\n$`));
    }
  });
});

describe('installer', () => {
  const env = { ...baseEnv, HARNESS_HOME: path.join(newDir('harness-home'), '.harness') };
  const globalGet = (key) => git(home, ['config', '--global', '--get', key], env).stdout.trim();

  test('installs, reports status, refuses to steal a foreign hooks path, uninstalls', () => {
    const repo = newRepo({ hooks: false });
    assert.equal(gitHooksStatus({ env, cwd: repo }).installed, false);

    const result = installGitHooks({ env });
    assert.equal(result.mode, supportsConfigHooks(env) ? 'config' : 'hookspath');
    assert.ok(fs.existsSync(path.join(result.dir, 'checks/pre-push')));
    assert.ok(fs.existsSync(path.join(result.dir, 'pre-commit')));
    const status = gitHooksStatus({ env, cwd: repo });
    assert.equal(status.active, true);
    assert.equal(status.stale, false);

    write(repo, '.env', 'MODE=dev\n');
    git(repo, ['add', '-A'], env);
    const blocked = git(repo, ['commit', '-q', '-m', 'chore: x'], env);
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /ЗАПРЕТ \[protected\]/);
    const rebased = rebaseFeature({ ...env, CLAUDECODE: '1' }, { 10: 'TEN' }, { hooks: false });
    assert.match(rebased.stderr, /изменились правки коммитов[\s\S]*feat: ten/);

    if (result.mode === 'hookspath') {
      const husky = newRepo({ hooks: false });
      git(husky, ['config', 'core.hooksPath', '.husky/_'], env);
      const overridden = gitHooksStatus({ env, cwd: husky });
      assert.equal(overridden.active, false);
      assert.match(overridden.reason, /\.husky\/_/);
    }

    uninstallGitHooks({ env });
    assert.equal(globalGet('core.hooksPath'), '');
    assert.equal(gitHooksStatus({ env, cwd: repo }).installed, false);

    if (!supportsConfigHooks(env)) {
      git(home, ['config', '--global', 'core.hooksPath', '/opt/company-hooks'], env);
      assert.equal(installGitHooks({ env }).mode, 'none');
      assert.equal(globalGet('core.hooksPath'), '/opt/company-hooks');
      assert.equal(installGitHooks({ env, force: true }).mode, 'hookspath');
      uninstallGitHooks({ env });
    }
  });

  test('attribution is switched off without losing other settings', () => {
    const file = claudeSettingsPath(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ model: 'opus', attribution: { sessionUrl: false } }));
    assert.equal(setClaudeAttribution(file).changed, true);
    const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(settings, { model: 'opus', attribution: { sessionUrl: false, commit: '', pr: '' } });
    assert.ok(fs.existsSync(`${file}.harness-backup`));
    assert.equal(setClaudeAttribution(file).changed, false);
  });
});
