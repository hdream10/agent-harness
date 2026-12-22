// Edge cases of the hooks and scripts: empty or broken input, a folder without git, old git,
// state that cannot be written. The main scenarios live in the other test files.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { baseEnv, cleanup, git, home, newDir, newRemotePair, newRepo, remove, write } from './helpers.mjs';
import { copyTree, install as codexInstall, parseFrontmatter, projectTarget, userTarget } from '../adapters/codex/build.mjs';
import { decide, splitCommands } from '../plugin/hooks/guard.mjs';
import { claudeSettingsPath, gitHooksStatus, harnessHome, hooksVersion, installGitHooks, pluginVersion, supportsConfigHooks, uninstallGitHooks } from '../plugin/scripts/install.mjs';
import { advice, fromMeminfo, fromVmStat } from '../plugin/scripts/resources.mjs';
import { changedSince, depHasReason, depsFile, harnessDir, repoInfo, repoState, stateDirs } from '../plugin/scripts/lib.mjs';

after(cleanup);

const plugin = path.resolve(import.meta.dirname, '../plugin');
const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();

// A git that reports the given version and passes everything else to the real one.
function fakeGitPath(version) {
  const bin = newDir('fake-git');
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  return `${bin}${path.delimiter}${process.env.PATH}`;
}

function node(script, args = [], { cwd, input, env = {} } = {}) {
  return spawnSync('node', [path.join(plugin, script), ...args], { cwd, input, env: { ...baseEnv, ...env }, encoding: 'utf8' });
}

describe('lib', () => {
  test('a folder without git has no repository, state or deps file', () => {
    const dir = newDir('plain');
    assert.equal(repoInfo(dir), null);
    assert.equal(repoState(dir), null);
    assert.equal(depsFile(dir), null);
  });

  test('a reason line needs a colon', () => {
    const file = path.join(newDir('deps'), 'deps');
    fs.writeFileSync(file, 'left-pad without a colon here\nlodash: needed for deep merge of configs\n');
    assert.equal(depHasReason('left-pad', file), false);
    assert.equal(depHasReason('lodash', file), true);
  });

  test('a repository without commits has head "none"; deleted and unreadable files are fingerprinted', () => {
    const empty = newDir('empty');
    git(empty, ['init', '-q', '-b', 'main']);
    assert.equal(repoState(empty).head, 'none');

    const repo = newRepo();
    const before = repoState(repo).hash;
    remove(repo, 'README.md');
    assert.notEqual(repoState(repo).hash, before);

    write(repo, 'secret.txt', 'x');
    fs.chmodSync(path.join(repo, 'secret.txt'), 0o000);
    try {
      assert.match(repoState(repo).hash, /^[0-9a-f]{64}$/);
    } finally {
      fs.chmodSync(path.join(repo, 'secret.txt'), 0o600);
    }
  });

  test('changes since nothing are the untracked files; an unknown commit lists only them too', () => {
    const repo = newRepo();
    write(repo, 'new.js', 'x');
    const state = repoState(repo);
    assert.deepEqual(changedSince(state, 'none', repo), ['new.js']);
    assert.deepEqual(changedSince(state, 'f'.repeat(40), repo), ['new.js']);
  });

  test('no writable state folder: null', () => {
    const gitDir = path.join(newDir('readonly'), '.git');
    for (const dir of stateDirs({ gitDir })) {
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      fs.writeFileSync(dir, 'a file where the folder should be');
    }
    try {
      assert.equal(harnessDir({ gitDir }), null);
    } finally {
      for (const dir of stateDirs({ gitDir })) fs.rmSync(dir, { force: true });
    }
  });
});

describe('stop hook edge cases', () => {
  const stop = (cwd, input) => node('hooks/stop-verify.mjs', [], { cwd, input });

  test('empty or broken input, no repository, no commits: the session may stop', () => {
    const repo = newRepo();
    assert.equal(stop(repo, '').stdout, '{}');
    assert.equal(stop(repo, 'not json').stdout, '{}');
    assert.equal(stop(newDir('plain'), '{}').stdout, '{}');
    const empty = newDir('empty');
    git(empty, ['init', '-q', '-b', 'main']);
    assert.equal(stop(empty, '{}').stdout, '{}');
  });

  test('an agent without a status is still running; no session snapshot or a broken one lets it stop', () => {
    const repo = newRepo();
    assert.equal(stop(repo, JSON.stringify({ background_tasks: [{ type: 'subagent' }] })).stdout, '{}');
    assert.equal(stop(repo, JSON.stringify({ cwd: repo })).stdout, '{}');
    const dir = harnessDir(repoState(repo));
    fs.writeFileSync(path.join(dir, 'session-broken.json'), '{');
    write(repo, 'a.js', 'x');
    assert.equal(stop(repo, JSON.stringify({ session_id: 'broken' })).stdout, '{}');
  });
});

describe('session start edge cases', () => {
  const start = (cwd, input, env) => node('hooks/session-start.mjs', [], { cwd, input: JSON.stringify(input), env });

  test('no cwd or session id in the event; month-old session snapshots are removed', () => {
    const repo = newRepo();
    const dir = harnessDir(repoState(repo));
    const old = path.join(dir, 'session-old.json');
    fs.writeFileSync(old, '{}');
    const monthAgo = new Date(Date.now() - 31 * 24 * 3600 * 1000);
    fs.utimesSync(old, monthAgo, monthAgo);
    assert.equal(start(repo, {}).status, 0);
    assert.equal(start(repo, { session_id: 's1' }).status, 0);
    assert.equal(fs.existsSync(old), false);
    assert.ok(fs.existsSync(path.join(dir, 'session-s1.json')));
  });

  test('stale git hooks are reported; a broken hooks folder never blocks the start', () => {
    const repo = newRepo({ hooks: false });
    const env = { HARNESS_HOME: path.join(newDir('harness-home'), '.harness') };
    installGitHooks({ env: { ...baseEnv, ...env } });
    fs.writeFileSync(path.join(env.HARNESS_HOME, 'git-hooks', 'VERSION'), '0.0.1\n');
    assert.match(start(repo, { cwd: repo }, env).stdout, /старее плагина/);
    // the plugin's number alone says nothing: it stays while the checks change
    fs.writeFileSync(path.join(env.HARNESS_HOME, 'git-hooks', 'VERSION'), `${pluginVersion()}\n`);
    assert.match(start(repo, { cwd: repo }, env).stdout, /старее плагина/);
    fs.writeFileSync(path.join(env.HARNESS_HOME, 'git-hooks', 'VERSION'), `${hooksVersion()}\n`);
    assert.doesNotMatch(start(repo, { cwd: repo }, env).stdout, /старее плагина/);
    assert.match(hooksVersion(), /^\d+\.\d+\.\d+\+[0-9a-f]{8}$/);
    // a file the system dropped next to the hooks does not make them look changed
    const dropped = path.join(plugin, 'git-hooks', '.DS_Store');
    const clean = hooksVersion();
    fs.writeFileSync(dropped, 'x');
    try {
      assert.equal(hooksVersion(), clean);
    } finally {
      fs.rmSync(dropped);
    }

    fs.rmSync(path.join(env.HARNESS_HOME, 'git-hooks', 'VERSION'));
    fs.mkdirSync(path.join(env.HARNESS_HOME, 'git-hooks', 'VERSION'));
    const res = start(repo, { cwd: repo }, env);
    assert.equal(res.status, 0);
    assert.doesNotMatch(res.stdout, /Внимание/);
    uninstallGitHooks({ env: { ...baseEnv, ...env } });
  });

  test('the journal is refreshed in the background when it is on', () => {
    const repo = newRepo();
    const empty = newDir('no-sessions');
    const res = start(repo, { cwd: repo }, { HARNESS_JOURNAL: '', HARNESS_HOME: newDir('journal-home'), CLAUDE_CONFIG_DIR: empty, CODEX_HOME: empty });
    assert.equal(res.status, 0);
  });
});

describe('installer on old git', () => {
  const oldGit = { ...baseEnv, PATH: fakeGitPath('git version 2.40.1'), HARNESS_HOME: path.join(newDir('old-git-home'), '.harness') };
  const install = (args, env = oldGit, cwd = home) => spawnSync('node', [path.join(plugin, 'scripts/install.mjs'), ...args], { cwd, env, encoding: 'utf8' });
  const globalGet = (key) => git(home, ['config', '--global', '--get', key], oldGit).stdout.trim();

  test('no version in the output means no config hooks; home falls back to the OS', () => {
    assert.equal(supportsConfigHooks({ ...baseEnv, PATH: fakeGitPath('git version unknown') }), false);
    assert.equal(supportsConfigHooks(oldGit), false);
    assert.equal(harnessHome({}), path.join(home, '.harness'));
  });

  test('installs through core.hooksPath, refuses a foreign one without --force, replaces it with it', () => {
    const first = install(['--no-claude-settings']);
    assert.equal(first.status, 0);
    assert.match(first.stdout, /глобальный core\.hooksPath/);
    assert.match(first.stdout, /git старше 2\.54/);
    assert.equal(gitHooksStatus({ env: { ...oldGit, HOME: undefined }, cwd: newDir('outside') }).active, true);

    git(home, ['config', '--global', 'core.hooksPath', '~/.harness-elsewhere'], oldGit);
    assert.match(gitHooksStatus({ env: oldGit, cwd: newDir('outside') }).reason, /harness-elsewhere/);
    git(home, ['config', '--global', '--unset', 'core.hooksPath'], oldGit);
    assert.match(gitHooksStatus({ env: oldGit, cwd: newDir('outside') }).reason, /не настроен/);

    git(home, ['config', '--global', 'core.hooksPath', '/opt/company-hooks'], oldGit);
    const refused = install(['--no-claude-settings']);
    assert.equal(refused.status, 1);
    assert.match(refused.stdout, /уже занят: \/opt\/company-hooks/);
    assert.equal(globalGet('core.hooksPath'), '/opt/company-hooks');

    const forced = install(['--force', '--no-claude-settings']);
    assert.equal(forced.status, 0);
    assert.match(forced.stdout, /заменено: \/opt\/company-hooks/);

    const repo = newRepo({ hooks: false });
    git(repo, ['config', 'core.hooksPath', '.husky/_'], oldGit);
    assert.match(install(['--status', repo]).stdout, /НЕ активны: .*\.husky\/_/);

    const noHome = { ...oldGit, HOME: undefined };
    assert.equal(installGitHooks({ env: noHome }).mode, 'hookspath');
    fs.writeFileSync(path.join(oldGit.HARNESS_HOME, 'git-hooks', 'VERSION'), '0.0.1\n');
    assert.match(install(['--status']).stdout, /устарели/);
    uninstallGitHooks({ env: noHome });
    assert.equal(globalGet('core.hooksPath'), '');
    assert.match(install(['--uninstall']).stdout, /сняты/);
    assert.equal(install(['--status']).stdout.includes('не установлены'), true);
    assert.equal(claudeSettingsPath({}), path.join(home, '.claude', 'settings.json'));
  });

  test('on new git an old core.hooksPath of ours is dropped; Claude settings are reported', () => {
    const env = { ...oldGit, PATH: fakeGitPath('git version 2.54.0'), HARNESS_HOME: path.join(newDir('new-git-home'), '.harness') };
    git(home, ['config', '--global', 'core.hooksPath', path.join(env.HARNESS_HOME, 'git-hooks')], env);
    const settings = path.join(newDir('claude'), 'settings.json');
    fs.writeFileSync(settings, '{ broken');
    const broken = install([], { ...env, CLAUDE_CONFIG_DIR: path.dirname(settings) });
    assert.equal(broken.status, 0);
    assert.match(broken.stdout, /hook\.\* в глобальном конфиге/);
    assert.match(broken.stdout, /не удалось разобрать/);
    assert.equal(git(home, ['config', '--global', '--get', 'core.hooksPath'], env).stdout.trim(), '');

    fs.writeFileSync(settings, JSON.stringify({ attribution: false }));
    assert.match(install([], { ...env, CLAUDE_CONFIG_DIR: path.dirname(settings) }).stdout, /уже отключена/);
    fs.rmSync(settings);
    assert.match(install([], { ...env, CLAUDE_CONFIG_DIR: path.dirname(settings) }).stdout, /подпись ИИ отключена в/);
    install(['--uninstall'], env);
  });
});


describe('verify edge cases', () => {
  const verify = (cwd, args = [], env) => node('scripts/verify.mjs', args, { cwd, env });
  const pkg = (dir, scripts, extra = {}) => write(dir, 'package.json', JSON.stringify({ name: 'x', scripts, ...extra }));

  test('outside git: commands come from package.json, nothing is stamped or logged', () => {
    const dir = newDir('no-git');
    pkg(dir, { test: 'node -e "process.exit(0)"' });
    const ok = verify(dir);
    assert.equal(ok.status, 0);
    assert.match(ok.stdout, /ПРОЙДЕН \(1 из 1\)$/m);

    pkg(dir, { test: 'node -e "process.exit(1)"' }, { dependencies: { leftpad: '1.0.0' } });
    const failed = verify(dir);
    assert.equal(failed.status, 1);
    assert.match(failed.stdout, /нет node_modules/);
    assert.doesNotMatch(failed.stdout, /полный вывод/);

    assert.match(verify(dir, ['--install', '--list']).stdout, /install: npm install/);
  });

  test('recorded commands: unlabelled lines, comments only, a killed step and a long output', () => {
    const repo = newRepo();
    const file = path.join(repo, '.git', 'harness', 'verify');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '# nothing yet\n');
    pkg(repo, { test: 'node -e "process.exit(0)"' });
    assert.match(verify(repo, ['--list']).stdout, /команды из .*package\.json/);

    fs.writeFileSync(file, 'node -e "process.exit(0)"\nkill -KILL $$\nfor i in $(seq 1 60); do echo line $i; done; exit 3\n');
    const run = verify(repo);
    assert.equal(run.status, 1);
    assert.match(run.stdout, /✓ step-1/);
    assert.match(run.stdout, /✗ step-2 — .*\(код нет,/);
    assert.match(run.stdout, /^ {4}…$/m);
    assert.match(run.stdout, /line 60/);
    assert.doesNotMatch(run.stdout, /line 20$/m);
  });

  test('a package inside the repository: partial check, lockfile found at the root, broken manifests are skipped', () => {
    const repo = newRepo();
    write(repo, 'package-lock.json', '{}');
    pkg(path.join(repo, 'packages/app'), { lint: 'node -e "process.exit(0)"' });
    const partial = verify(repo, ['--cwd', 'packages/app']);
    assert.equal(partial.status, 0);
    assert.match(partial.stdout, /✓ lint — npm run lint/);
    assert.match(partial.stdout, /частичная проверка пакета/);

    write(repo, 'packages/app/package.json', '{ broken');
    assert.equal(verify(repo, ['--cwd', 'packages/app']).status, 2);
    assert.equal(verify(path.join(repo, 'packages/app'), ['--cwd']).status, 2);
  });

  test('a clean install outside git skips folders it cannot read', () => {
    const dir = newDir('no-git-install');
    pkg(dir, {});
    fs.mkdirSync(path.join(dir, 'node_modules', 'old'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'locked'));
    fs.chmodSync(path.join(dir, 'locked'), 0o000);
    try {
      const res = verify(dir, ['--install', '--clean'], { npm_config_offline: 'true' });
      assert.match(res.stdout, /каталогов node_modules: 1/);
      write(dir, 'package-lock.json', '{}');
      assert.match(verify(dir, ['--install', '--clean'], { npm_config_offline: 'true' }).stdout, /каталогов node_modules: 0/);
    } finally {
      fs.chmodSync(path.join(dir, 'locked'), 0o700);
    }
  });

  test('jest and vitest get half of the cores, unless the command sets that itself', () => {
    const repo = newRepo();
    pkg(repo, { lint: 'eslint .', typecheck: 'vitest typecheck --maxWorkers=2', test: 'cross-env CI=1 jest --ci' });
    const listed = () => verify(repo, ['--list']).stdout;
    assert.match(listed(), /lint: npm run lint\n/);
    assert.match(listed(), /types: npm run typecheck\n/);
    assert.match(listed(), /test: npm run test -- --maxWorkers=50%\n/);
    write(repo, 'yarn.lock', '');
    assert.match(listed(), /test: yarn run test --maxWorkers=50%\n/);

    const file = path.join(repo, '.git', 'harness', 'verify');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lines = ['a: npx vitest run', 'b: jest -w 2', 'c: jest && echo done', 'd: yarn run test', 'e: yarn run missing', 'f: make test'];
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
    const out = listed();
    for (const said of ['a: npx vitest run --maxWorkers=50%', 'b: jest -w 2\n', 'c: jest && echo done\n', 'd: yarn run test --maxWorkers=50%', 'e: yarn run missing\n', 'f: make test\n']) assert.ok(out.includes(said), `${said} в:\n${out}`);
  });

  test('in a worktree of an epic one verify runs at a time, the next one waits its turn', () => {
    const epic = newDir('verify-epic');
    write(epic, 'plan.json', '{}');
    const wt = path.join(epic, 'worktrees', 'b');
    fs.mkdirSync(wt, { recursive: true });
    git(wt, ['init', '-q']);
    pkg(wt, { test: 'node -e "process.exit(0)"' });
    const lock = path.join(epic, 'verify.lock');

    // A live verify of another worktree holds the turn for a while.
    // Not a child of this process: an ended child stays a zombie while spawnSync blocks, and looks alive.
    const holder = Number(spawnSync('sh', ['-c', 'sleep 2.5 >/dev/null 2>&1 & echo $!'], { encoding: 'utf8' }).stdout);
    fs.writeFileSync(lock, JSON.stringify({ pid: holder, worktree: 'a' }));
    const started = Date.now();
    const waited = verify(wt);
    assert.equal(waited.status, 0, waited.stdout);
    assert.ok(Date.now() - started >= 1000, 'ждал своей очереди');
    assert.match(waited.stdout, /^verify: жду — в worktrees\/a этого эпика уже идёт verify \(pid \d+\), два сразу не запускаю\nverify: очередь дошла, запускаю\n/);
    assert.ok(!fs.existsSync(lock), 'замок отдан');

    // A broken lock is nobody's; a folder closed for writing runs without a turn.
    fs.writeFileSync(lock, '{ half');
    assert.doesNotMatch(verify(wt).stdout, /жду/);
    assert.ok(!fs.existsSync(lock));
    fs.chmodSync(epic, 0o555);
    try {
      const closed = verify(wt, ['--install'], { npm_config_offline: 'true' });
      assert.doesNotMatch(closed.stdout, /жду/);
      assert.match(verify(wt).stdout, /ПРОЙДЕН/);
    } finally {
      fs.chmodSync(epic, 0o755);
    }
    assert.match(verify(path.join(epic, 'worktrees')).stdout, /ПРОЙДЕН|не нашёл команд/);
  });

  test('no folder for the stamp: verify says so and still passes', () => {
    const repo = newRepo();
    pkg(repo, { test: 'node -e "process.exit(0)"' });
    const dirs = stateDirs(repoState(repo));
    for (const dir of dirs) {
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      fs.rmSync(dir, { recursive: true, force: true });
      fs.writeFileSync(dir, '');
    }
    try {
      const res = verify(repo);
      assert.equal(res.status, 0);
      assert.match(res.stdout, /отметку о проверке записать некуда/);
    } finally {
      for (const dir of dirs) fs.rmSync(dir, { force: true });
    }
  });
});

describe('guard edge cases', () => {
  const bash = (cwd, command) => decide({ tool_name: 'Bash', tool_input: { command }, cwd });

  test('quoting, escapes, odd heredocs and git options are parsed like a shell', () => {
    assert.deepEqual(splitCommands('echo "a\\"b" c\\ d \\\nnext'), [['echo', 'a"b', 'c d', 'next']]);
    assert.deepEqual(splitCommands('cat <<123'), [['cat', '<<123']]);
    assert.deepEqual(splitCommands('cat <<EOF\nno end'), [['cat']]);
    assert.deepEqual(splitCommands('eval "git push"').at(-1), ['git', 'push']);
  });

  test('push: option values, detached HEAD, deleting the default branch, bare git', () => {
    const pair = newRemotePair();
    assert.equal(bash(pair.repo, 'git --no-pager -C . push -o ci.skip origin feature'), null);
    git(pair.repo, ['checkout', '-q', '--detach']);
    assert.equal(bash(pair.repo, 'git push origin HEAD:feature'), null);
    git(pair.repo, ['checkout', '-q', 'main']);
    assert.match(bash(pair.repo, 'git push origin --delete main').reason, /Удаление основной ветки/);
    assert.equal(bash(pair.repo, 'git'), null);
  });

  test('deps outside git and without a manifest; a switched-off signature rule', () => {
    assert.match(bash(newDir('plain'), 'npm install left-pad').reason, /\.git\/harness\/deps/);
    const repo = newRepo();
    assert.match(bash(repo, 'npm install left-pad').reason, /left-pad/);
    git(repo, ['config', '--add', 'harness.allow', 'ai-signature']);
    assert.equal(bash(repo, 'git commit -m "x" -m "Co-Authored-By: Claude <noreply@anthropic.com>"'), null);
  });

  test('shell commands as arrays or "cmd", empty ones; patches in "patch"; edits outside git', () => {
    const repo = newRepo();
    assert.equal(decide({ tool_name: 'exec_command', tool_input: { cmd: 'ls' }, cwd: repo }), null);
    assert.equal(decide({ tool_name: 'shell', tool_input: { command: ['git', 'status'] }, cwd: repo }), null);
    assert.equal(decide({ tool_name: 'Bash', tool_input: {}, cwd: repo }), null);
    const patch = '*** Begin Patch\n*** Update File: .github/workflows/ci.yml\n*** End Patch';
    assert.equal(decide({ tool_name: 'apply_patch', tool_input: { patch }, cwd: repo }).decision, 'ask');
    assert.equal(decide({ tool_name: 'apply_patch', tool_input: {}, cwd: repo }), null);
    assert.equal(decide({ tool_name: 'Edit', tool_input: { file_path: 'a.js' }, cwd: newDir('plain') }), null);
    assert.equal(decide({ tool_name: 'Read' }), null);
  });

  test('the hook script: codex denies, an internal error lets the call through', () => {
    const repo = newRepo();
    const guard = (args, input) => node('hooks/guard.mjs', args, { cwd: repo, input: JSON.stringify(input) });
    const codex = JSON.parse(guard(['--host', 'codex'], { tool_name: 'Edit', tool_input: { file_path: '.github/workflows/ci.yml' }, cwd: repo }).stdout);
    assert.equal(codex.hookSpecificOutput.permissionDecision, 'deny');
    const broken = guard([], { tool_name: 'Edit', tool_input: { file_path: 5 }, cwd: repo });
    assert.equal(broken.stdout, '');
    assert.match(broken.stderr, /внутренняя ошибка/);
  });
});

describe('codex adapter edge cases', () => {
  const build = path.resolve(import.meta.dirname, '../adapters/codex/build.mjs');
  const run = (args, env = {}) => spawnSync('node', [build, ...args], { cwd: newDir('cli'), env: { ...baseEnv, ...env }, encoding: 'utf8' });

  test('frontmatter: none, and lines that are not pairs', () => {
    assert.deepEqual(parseFrontmatter('plain text'), { meta: {}, body: 'plain text' });
    assert.deepEqual(parseFrontmatter('---\nnot a pair\nname: x\n---\nbody').meta, { name: 'x' });
  });

  test('a skill folder copies files that are not markdown as they are', () => {
    const src = newDir('skill-src');
    write(src, 'run.sh', 'echo hi\n');
    write(src, 'notes/a.md', 'text');
    const dest = newDir('skill-dest');
    copyTree(src, dest, (text) => text.toUpperCase());
    assert.equal(fs.readFileSync(path.join(dest, 'run.sh'), 'utf8'), 'echo hi\n');
    assert.equal(fs.readFileSync(path.join(dest, 'notes/a.md'), 'utf8'), 'TEXT');
  });

  test('a role model from models.json lands in the role; foreign hook groups and a broken profile list survive', () => {
    const dir = newDir('codex-project');
    const target = { ...projectTarget(dir), codexHome: path.join(dir, '.codex'), homesFile: path.join(dir, 'homes.json') };
    write(dir, '.codex/hooks.json', JSON.stringify({ hooks: { Stop: [{ matcher: 'x' }] } }));
    fs.writeFileSync(target.homesFile, '{}');
    codexInstall(target, { opus: 'gpt-5-codex' });
    assert.match(fs.readFileSync(path.join(target.agents, 'harness-reviewer.toml'), 'utf8'), /^model = "gpt-5-codex"$/m);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, '.codex/hooks.json'), 'utf8')).hooks.Stop[0], { matcher: 'x' });
    assert.deepEqual(JSON.parse(fs.readFileSync(target.homesFile, 'utf8')), [path.resolve(target.codexHome)]);
    assert.equal(userTarget({}).skills, path.join(home, '.agents', 'skills'));
  });

  test('the command line: preview, a project, the user profile and uninstall', () => {
    assert.match(run([]).stdout, /Предпросмотр собран/);
    const project = newDir('cli-project');
    assert.match(run(['--project', project]).stdout, /harness разложен для Codex/);
    assert.ok(fs.existsSync(path.join(project, '.codex/agents/harness-reviewer.toml')));
    const env = { CODEX_HOME: path.join(newDir('codex-home'), '.codex'), HARNESS_HOME: path.join(newDir('cli-harness'), '.harness') };
    assert.match(run(['--install'], env).stdout, /Осталось руками/);
    assert.match(run(['--uninstall'], env).stdout, /harness убран из Codex/);
    assert.equal(fs.existsSync(path.join(env.CODEX_HOME, 'agents', 'harness-reviewer.toml')), false);
  });
});

describe('resources', () => {
  test('available memory from vm_stat and /proc/meminfo, and what fits into it', () => {
    const vmStat = 'Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages free: 10.\nPages inactive: 5.\nPages speculative: 1.\nPages purgeable: 4.\n';
    assert.equal(fromVmStat(vmStat), 20 * 4096);
    assert.equal(fromVmStat(''), 0);
    assert.equal(fromMeminfo('MemTotal: 9 kB\nMemAvailable:   2048 kB\n'), 2048 * 1024);
    assert.equal(fromMeminfo('MemFree: 1 kB\n'), null);
    assert.equal(advice(8, 16, 0).ok, true);
    assert.match(advice(8, 16, 4).lines.join('\n'), /сессий влезет: 4 .*\n.*можно запускать/);
    const short = advice(1, 16, 4);
    assert.equal(short.ok, false);
    assert.match(short.lines.join('\n'), /не влезает[\s\S]*Нужно 4 ГБ — не хватает/);
  });

  test('the command line exits 1 when the asked memory is not there', () => {
    const fits = node('scripts/resources.mjs');
    assert.equal(fits.status, 0);
    assert.match(fits.stdout, /^Память: доступно/);
    assert.equal(node('scripts/resources.mjs', ['--need', '1000000']).status, 1);
  });
});
