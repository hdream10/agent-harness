// Edge cases of the hooks and scripts: empty or broken input, a folder without git, old git,
// state that cannot be written. The main scenarios live in the other test files.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { baseEnv, cleanup, git, home, newDir, newRemotePair, newRepo, realCores, remove, useGuardHooks, write } from './helpers.mjs';
import { copyTree, install as codexInstall, parseFrontmatter, projectTarget, userTarget } from '../adapters/codex/build.mjs';
import { decide, splitCommands } from '../plugin/hooks/guard.mjs';
import { claudeSettingsPath, copyGitHooks, describeGitHooks, gitHooksStatus, harnessHome, hooksVersion, installGitHooks, pluginVersion, supportsConfigHooks, uninstallGitHooks } from '../plugin/scripts/install.mjs';
import { advice, fromMeminfo, fromVmStat } from '../plugin/scripts/resources.mjs';
import { depHasReason, depsFile, harnessDir, readState, repoInfo, repoState, sessionEdits, stamped, stateDirs } from '../plugin/scripts/lib.mjs';
import { budget, fullShare } from '../plugin/scripts/queue.mjs';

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
      assert.match(repoState(repo).code, /^[0-9a-f]{64}$/);
    } finally {
      fs.chmodSync(path.join(repo, 'secret.txt'), 0o600);
    }
  });

  test('a first push compares the commit with an empty tree; a missing base fails explicitly', () => {
    const repo = newRepo();
    const empty = git(repo, ['hash-object', '-t', 'tree', '--stdin', '-w']);
    assert.equal(empty.status, 0, empty.out);
    write(repo, 'new.js', 'x');
    assert.equal(git(repo, ['add', 'new.js']).status, 0);
    assert.equal(git(repo, ['commit', '-qm', 'feat: new']).status, 0);
    const check = (base) => node('scripts/push.mjs', [base, 'HEAD'], { cwd: repo });
    const first = check(empty.stdout.trim());
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /^verify /);
    const missing = check('f'.repeat(40));
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /bad object|bad revision|unknown revision/);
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

describe('legacy Stop hook edge cases', () => {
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

describe('configured hook activation', () => {
  function installedHooks() {
    const cwd = newRepo({ hooks: false });
    const env = {
      ...baseEnv, PATH: fakeGitPath('git version 2.56.1'), HARNESS_HOME: newDir('config-hooks'),
      GIT_CONFIG_GLOBAL: path.join(newDir('config'), 'gitconfig'),
    };
    assert.equal(installGitHooks({ env }).mode, 'config');
    return { cwd, env };
  }

  test('a multiline local command cannot supply a second pre-push command key', () => {
    const { cwd, env } = installedHooks();
    const key = 'hook.harness-pre-push.command';
    const command = git(cwd, ['config', '--global', '--get', key], env);
    assert.equal(command.status, 0);
    const multiline = `echo extra\n${key}\n${command.stdout.trim()}`;
    assert.equal(git(cwd, ['config', '--local', key, multiline], env).status, 0);
    assert.equal(gitHooksStatus({ cwd, env }).pushActive, false);
    assert.equal(git(cwd, ['config', '--local', '--add', key, command.stdout.trim()], env).status, 0);
    assert.equal(gitHooksStatus({ cwd, env }).pushActive, true);
  });

  test('the last local enabled value wins, including false aliases and a bare true key', () => {
    const { cwd, env } = installedHooks();
    const key = 'hook.harness-pre-push.enabled';
    assert.equal(git(cwd, ['config', '--global', key, 'true'], env).status, 0);
    for (const value of ['false', 'OFF', 'no', '0', '']) {
      assert.equal(git(cwd, ['config', '--local', '--add', key, value], env).status, 0);
      assert.equal(gitHooksStatus({ cwd, env }).pushActive, false, JSON.stringify(value));
      fs.appendFileSync(path.join(cwd, '.git/config'), '[hook "harness-pre-push"]\n\tenabled\n');
      assert.equal(gitHooksStatus({ cwd, env }).active, true);
    }
  });

  test('a standalone core.hooksPath dispatcher needs the event enabled, regardless of the named config hook', () => {
    const cwd = newRepo({ hooks: false });
    const env = { ...baseEnv, PATH: fakeGitPath('git version 2.56.1'), HARNESS_HOME: newDir('hookspath') };
    const dir = copyGitHooks(path.join(env.HARNESS_HOME, 'git-hooks'));
    assert.equal(git(cwd, ['config', 'core.hooksPath', dir], env).status, 0);
    assert.equal(git(cwd, ['config', 'hook.harness-pre-push.enabled', 'false'], env).status, 0);
    assert.equal(gitHooksStatus({ cwd, env }).pushActive, true);
    // Git 2.56.1 still runs the hookdir script, but git-config documents that disabling
    // the event covers hookdir too. The status must not promise protection in this case.
    assert.equal(git(cwd, ['config', 'hook.pre-push.enabled', 'false'], env).status, 0);
    assert.equal(gitHooksStatus({ cwd, env }).pushActive, false);
  });

  for (const key of ['hook.harness-pre-push.enabled', 'hook.pre-push.enabled']) {
    for (const scope of ['--global', '--local']) {
      test(`${scope} ${key} controls pre-push even with an intact command and event`, () => {
        const cwd = newRepo({ hooks: false });
        const env = {
          ...baseEnv, PATH: fakeGitPath('git version 2.56.1'), HARNESS_HOME: newDir('config-hooks'),
          GIT_CONFIG_GLOBAL: path.join(newDir('config'), 'gitconfig'),
        };
        assert.equal(installGitHooks({ env }).mode, 'config');
        assert.equal(gitHooksStatus({ cwd, env }).active, true);
        assert.equal(git(cwd, ['config', scope, key, 'off'], env).status, 0);
        const disabled = gitHooksStatus({ cwd, env });
        assert.equal(disabled.pushActive, false);
        assert.equal(disabled.active, false);

        assert.equal(git(cwd, ['config', '--local', key, 'yes'], env).status, 0);
        assert.equal(gitHooksStatus({ cwd, env }).active, true);
      });
    }
  }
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

  test('on new git a missing commit-msg event is detected even when the pre-push command is wired', () => {
    const env = { ...oldGit, PATH: fakeGitPath('git version 2.54.0'), HARNESS_HOME: newDir('config-hooks') };
    try {
      assert.equal(installGitHooks({ env }).mode, 'config');
      const initial = git(home, ['config', '--global', '--get', 'hook.harness-commit-msg.event'], env);
      assert.equal(initial.status, 0, initial.stderr);
      assert.equal(initial.stdout.trim(), 'commit-msg');
      assert.equal(gitHooksStatus({ env, cwd: home }).active, true);
      assert.equal(git(home, ['config', '--global', '--unset', 'hook.harness-commit-msg.event'], env).status, 0);
      const status = gitHooksStatus({ env, cwd: home });
      assert.equal(status.active, false);
      assert.equal(status.pushActive, true);
      assert.match(status.reason, /commit-msg/);
    } finally {
      uninstallGitHooks({ env });
    }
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
  // A process started through a shell that is gone at once; gives its id.
  const orphan = (command) => Number(spawnSync('sh', ['-c', `${command} >/dev/null 2>&1 & echo $!`], { encoding: 'utf8' }).stdout);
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
    const broken = verify(repo, ['--cwd', 'packages/app']);
    assert.equal(broken.status, 2, `${broken.stdout}${broken.stderr}`);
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

  test('a step runs at a low priority on its share of the cores; the next time it holds only what it used', () => {
    const repo = newRepo();
    const queueHome = newDir('queue-home');
    // The line is kept, the load of the machine is not looked at: these tests run on a busy one.
    const queue = { HARNESS_HOME: queueHome, HARNESS_QUEUE: 'calm' };
    const seen = () => fs.readFileSync(path.join(repo, 'seen'), 'utf8').trim().split(/\s+/).map(Number);
    const held = () => JSON.parse(fs.readFileSync(path.join(repo, 'held'), 'utf8')).cores;
    const shares = () => JSON.parse(fs.readFileSync(path.join(queueHome, 'queue', 'shares.json'), 'utf8'));
    write(repo, '.gitignore', 'seen\nheld\n');
    pkg(repo, { test: `node -e "fs.writeFileSync('seen', os.availableParallelism() + ' ')" && ps -o nice= -p $$ >> seen && cat "$HARNESS_HOME"/queue/[0-9]*.json > held` });
    assert.match(verify(repo, ['--list']).stdout, /test: npm run test\n/);

    const full = fullShare(realCores);
    assert.equal(verify(repo, [], queue).status, 0);
    // The tests may run inside a queued command themselves: the priority counts from theirs.
    const own = Number(spawnSync('ps', ['-o', 'nice=', '-p', String(process.pid)], { encoding: 'utf8' }).stdout);
    assert.deepEqual([seen()[0], held()], [full, full], 'первый раз: полная доля ядер, и вся она занята в очереди');
    assert.ok(seen()[1] > own || seen()[1] >= 19, `приоритет понижен: был ${own}, стал ${seen()[1]}`);
    // The step is one short process: the next time it sees the same share and holds a core or two.
    const [used] = Object.values(shares());
    assert.ok(used <= Math.min(full, 2), `запомнил ${used} из ${full}`);
    assert.equal(verify(repo, ['--force'], queue).status, 0);
    assert.deepEqual([seen()[0], held()], [full, used]);

    // A step that failed teaches nothing: it may have stopped before it did any work.
    const failing = newRepo();
    pkg(failing, { test: 'node -e "process.exit(1)"' });
    assert.equal(verify(failing, [], queue).status, 1);
    assert.equal(Object.keys(shares()).length, 1);
  });

  test('verify waits for its turn in the queue of the machine, and stops when the room does not come', () => {
    const repo = newRepo();
    pkg(repo, { test: 'node -e "process.exit(0)"' });
    const queueHome = newDir('queue-home');
    const env = { HARNESS_HOME: queueHome, HARNESS_QUEUE: 'calm', HARNESS_QUEUE_WAIT: '1' };
    // Another run holds every core of the machine; this process stands in for it.
    const holds = (pid) => write(queueHome, `queue/${pid}.json`, JSON.stringify({ pid, label: 'other', want: 4, e2e: false, cores: 999, since: Date.now() }));
    holds(process.pid);

    const busy = verify(repo, [], env);
    assert.equal(busy.status, 75, busy.stdout);
    assert.match(busy.stdout, /очередь: verify test — НЕ ЗАПУЩЕНО: .+ Ничего не выполнялось/);
    assert.match(busy.stdout, /verify: НЕ ДОШЁЛ ДО КОНЦА/);
    assert.deepEqual(readState(repoState(repo), 'verified'), [], 'отметки нет');
    assert.deepEqual(fs.readdirSync(stateDirs(repoState(repo))[0]).filter((name) => name.startsWith('verify.running')), [], 'метка идущего прогона убрана');
    assert.equal(verify(repo, ['--install'], { ...env, npm_config_offline: 'true' }).status, 75);

    // With --wait it waits as long as it takes: the other run ends, this one goes.
    fs.rmSync(path.join(queueHome, 'queue', `${process.pid}.json`));
    // Not a child of this process: one that ended would stay on as a zombie, and a zombie still answers a signal.
    holds(orphan('sleep 1.5'));
    const patient = verify(repo, ['--wait'], env);
    assert.equal(patient.status, 0, patient.stdout);
    assert.match(patient.stdout, /очередь: verify test — жду: ядра заняты другими прогонами/);
    assert.match(patient.stdout, /ПРОЙДЕН \(1 из 1\)/);
  });

  // Seen in review: a green run, then a forced one that failed, and the next plain verify said
  // "passed before" about the state that had just failed.
  test('a run that fails takes the stamp of its state away', () => {
    const repo = newRepo();
    pkg(repo, { test: 'node -e "process.exit(process.env.FAIL ? 1 : 0)"' });
    assert.match(verify(repo, []).stdout, /ПРОЙДЕН \(1 из 1\)/);
    assert.match(verify(repo, []).stdout, /ПРОЙДЕН ранее/);
    assert.equal(verify(repo, ['--force'], { FAIL: '1' }).status, 1);
    assert.deepEqual(readState(repoState(repo), 'verified'), []);
    const again = verify(repo, []);
    assert.doesNotMatch(again.stdout, /ПРОЙДЕН ранее/);
    assert.match(again.stdout, /✓ test/);
  });

  test('the stamp counts for the commands it was put for: other commands run on the same code', () => {
    const repo = newRepo();
    pkg(repo, { test: 'node -e "process.exit(0)"' });
    assert.match(verify(repo, []).stdout, /ПРОЙДЕН \(1 из 1\)/);
    write(repo, '.git/harness/verify', 'test: node -e "process.exit(1)"\n');
    const changed = verify(repo, []);
    assert.equal(changed.status, 1, changed.stdout);
    write(repo, '.git/harness/verify', 'test: node -e "process.exit(0)"\n');
    assert.match(verify(repo, []).stdout, /ПРОЙДЕН \(1 из 1\)/);
    assert.match(verify(repo, []).stdout, /ПРОЙДЕН ранее/);
  });

  test('a state that passed while this verify stood in the line is not run again', async () => {
    const repo = newRepo();
    write(repo, '.gitignore', 'runs\n');
    pkg(repo, { test: 'echo run >> runs' });
    const queueHome = newDir('queue-home');
    const other = orphan('sleep 30');
    write(queueHome, `queue/${other}.json`, JSON.stringify({ pid: other, label: 'other', want: 4, e2e: false, cores: 999, since: Date.now() }));
    const waiting = spawn('node', [path.join(plugin, 'scripts/verify.mjs'), '--wait'], { cwd: repo, env: { ...baseEnv, HARNESS_HOME: queueHome, HARNESS_QUEUE: 'calm', HARNESS_QUEUE_WAIT: '50' } });
    let said = '';
    waiting.stdout.on('data', (chunk) => (said += chunk));
    const ended = new Promise((resolve) => waiting.on('close', resolve));
    try {
      const end = Date.now() + 20000;
      while (!/жду:/.test(said)) {
        assert.ok(Date.now() < end, `verify не встал в очередь: ${said}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      // The same state passes in another session meanwhile.
      assert.match(verify(repo, []).stdout, /ПРОЙДЕН \(1 из 1\)/);
      process.kill(other);
      assert.equal(await ended, 0, said);
      assert.match(said, /ПРОЙДЕН ранее/);
      assert.equal(fs.readFileSync(path.join(repo, 'runs'), 'utf8'), 'run\n', 'шаг шёл один раз');
    } finally {
      spawnSync('kill', [String(other)], { stdio: 'ignore' });
      waiting.kill();
    }
  });

  // A command recorded for the project runs in the shell of verify itself: nothing stands between
  // what it leaves behind and the descriptors of verify.
  test('what a step leaves running does not hold verify', () => {
    const repo = newRepo();
    write(repo, '.git/harness/verify', 'test: sleep 12 >/dev/null 2>&1 </dev/null &\n');
    const started = Date.now();
    assert.equal(verify(repo, []).status, 0);
    assert.ok(Date.now() - started < 8000, 'verify не ждёт того, что шаг оставил в фоне');
  });

  // A repository whose lint fails when FAIL is set, and then fills the queue of the machine: the
  // next step has to wait. With ELSEWHERE it first passes the same state as another session would.
  function failsThenWaits() {
    const repo = newRepo();
    write(
      repo,
      'step.js',
      [
        "const fs = require('fs');",
        "const { spawn, spawnSync } = require('child_process');",
        'if (!process.env.FAIL) process.exit(0);',
        "const other = { ...process.env, FAIL: '', HARNESS_QUEUE: 'off', HARNESS_CORES: '', NODE_OPTIONS: '' };",
        "if (process.env.ELSEWHERE) spawnSync('node', [process.env.VERIFY], { env: other, stdio: 'ignore' });",
        'let holder = Number(process.env.HOLDER);',
        "if (!holder) { const sleeper = spawn('sleep', ['2'], { detached: true, stdio: 'ignore' }); sleeper.unref(); holder = sleeper.pid; }",
        "fs.writeFileSync(process.env.HARNESS_HOME + '/queue/' + holder + '.json', JSON.stringify({ pid: holder, label: 'other', want: 4, e2e: false, cores: 999, since: Date.now() }));",
        'process.exit(1);',
        '',
      ].join('\n'),
    );
    pkg(repo, { lint: 'node step.js', test: 'node -e "process.exit(0)"' });
    return { repo, env: { HARNESS_HOME: newDir('queue-home'), HARNESS_QUEUE: 'calm', FAIL: '1' } };
  }

  // Seen in review: "the checks did not fail", code 75 and the old stamp kept, right under a failed step.
  test('a step failed and the next one did not get its turn: the run failed, it was not just cut short', () => {
    const { repo, env } = failsThenWaits();
    assert.match(verify(repo, []).stdout, /ПРОЙДЕН \(2 из 2\)/);
    const cut = verify(repo, ['--force'], { ...env, HARNESS_QUEUE_WAIT: '1', HOLDER: String(process.pid) });
    assert.equal(cut.status, 1, cut.stdout);
    assert.match(cut.stdout, /✗ lint/);
    assert.match(cut.stdout, /НЕ ПРОЙДЕН \(0 из 2\) — остальные шаги не запускались/);
    assert.doesNotMatch(cut.stdout, /Проверки не падали/);
    assert.equal(stamped(repoState(repo)), false);
    assert.doesNotMatch(verify(repo, []).stdout, /ПРОЙДЕН ранее/);
  });

  test('a step failed, and another session passed the same state meanwhile: the failure of this run stands', () => {
    const { repo, env } = failsThenWaits();
    const run = verify(repo, ['--wait'], { ...env, HARNESS_QUEUE_WAIT: '50', ELSEWHERE: '1', VERIFY: path.join(plugin, 'scripts/verify.mjs') });
    assert.equal(run.status, 1, run.stdout);
    assert.match(run.stdout, /✗ lint[^]*жду: ядра заняты другими прогонами[^]*✓ test/);
    assert.doesNotMatch(run.stdout, /ПРОЙДЕН ранее/);
    assert.match(run.stdout, /НЕ ПРОЙДЕН \(1 из 2\)\n/);
    assert.equal(stamped(repoState(repo)), false);
  });

  test('a clean install that did not get its turn deletes nothing', () => {
    const dir = newDir('no-git-clean');
    pkg(dir, {});
    fs.mkdirSync(path.join(dir, 'node_modules', 'old'), { recursive: true });
    const queueHome = newDir('queue-home');
    write(queueHome, `queue/${process.pid}.json`, JSON.stringify({ pid: process.pid, label: 'other', want: 4, e2e: false, cores: 999, since: Date.now() }));
    const res = verify(dir, ['--install', '--clean'], { HARNESS_HOME: queueHome, HARNESS_QUEUE: 'calm', HARNESS_QUEUE_WAIT: '1', npm_config_offline: 'true' });
    assert.equal(res.status, 75, res.stdout);
    assert.doesNotMatch(res.stdout, /удаляю/);
    assert.ok(fs.existsSync(path.join(dir, 'node_modules', 'old')));
  });

  test('verify inside a queued command runs on the whole outer share and remembers nothing about it', () => {
    const repo = newRepo();
    write(repo, '.gitignore', 'seen\n');
    pkg(repo, { test: `node -e "fs.writeFileSync('seen', String(os.availableParallelism()))"` });
    const queueHome = newDir('queue-home');
    const run = node('scripts/queue.mjs', ['--cores', '2', '--', 'node', path.join(plugin, 'scripts/verify.mjs')], { cwd: repo, env: { HARNESS_HOME: queueHome, HARNESS_QUEUE: 'calm' } });
    assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
    // The cores verify sees there are the outer share already: a fifth and a half are not taken off them again.
    assert.equal(fs.readFileSync(path.join(repo, 'seen'), 'utf8'), String(Math.min(budget(realCores), 2)));
    assert.ok(!fs.existsSync(path.join(queueHome, 'queue', 'shares.json')), 'доля шага по чужой доле не запоминается');
  });

  test('the task that has the priority: its verify asks for the whole budget of the machine', () => {
    const repo = newRepo();
    write(repo, '.gitignore', 'seen\nheld\n');
    pkg(repo, { test: `node -e "fs.writeFileSync('seen', String(os.availableParallelism()))" && cat "$HARNESS_HOME"/queue/[0-9]*.json > held` });
    const queue = { HARNESS_HOME: newDir('queue-home'), HARNESS_QUEUE: 'calm' };
    const seen = () => Number(fs.readFileSync(path.join(repo, 'seen'), 'utf8'));
    // The task is the folder verify is told to check, not the one it is started from.
    const elsewhere = newDir('elsewhere');
    const from = (args) => node('scripts/verify.mjs', ['--cwd', repo, ...args], { cwd: elsewhere, env: queue });
    assert.equal(from([]).status, 0);
    assert.equal(seen(), fullShare(realCores));
    const [learnt] = Object.values(JSON.parse(fs.readFileSync(path.join(queue.HARNESS_HOME, 'queue', 'shares.json'), 'utf8')));
    // On a machine of one or two cores the half and the whole budget are the same one core.
    if (budget(realCores) > fullShare(realCores)) assert.ok(learnt < budget(realCores), 'шаг выучил долю меньше всего бюджета');

    assert.match(from(['--priority', 'on']).stdout, new RegExp(`^очередь: приоритет у ${fs.realpathSync(repo)}\\.`));
    assert.equal(from(['--force']).status, 0);
    assert.equal(seen(), budget(realCores));
    const held = JSON.parse(fs.readFileSync(path.join(repo, 'held'), 'utf8'));
    assert.equal(held.dir, fs.realpathSync(repo), 'прогон записан за своей задачей');
    assert.equal(held.cores, budget(realCores), 'доля, выученная на половине, не занижает то, что шаг держит на всём бюджете');

    assert.match(verify(repo, ['--priority', 'off'], queue).stdout, /приоритет снят/);
    assert.equal(verify(repo, ['--force'], queue).status, 0);
    assert.equal(seen(), fullShare(realCores));
  });

  // A sandbox keeps .git closed for writing: the stamp put from outside it cannot be removed there.
  test('a failed run that cannot remove the stamp still takes it back', () => {
    const repo = newRepo();
    pkg(repo, { test: 'node -e "process.exit(process.env.FAIL ? 1 : 0)"' });
    assert.match(verify(repo, []).stdout, /ПРОЙДЕН \(1 из 1\)/);
    const closed = stateDirs(repoState(repo))[0];
    fs.chmodSync(closed, 0o555);
    try {
      assert.equal(verify(repo, ['--force'], { FAIL: '1' }).status, 1);
      assert.equal(readState(repoState(repo), 'verified').length, 1, 'отметку убрать не удалось');
      assert.equal(stamped(repoState(repo)), false, 'и всё же состояние не считается пройденным');
      // Another state fails after it; the first one is come back to: its failure is still remembered.
      write(repo, 'src/other.js', '');
      assert.equal(verify(repo, [], { FAIL: '1' }).status, 1);
      remove(repo, 'src/other.js');
      assert.equal(stamped(repoState(repo)), false, 'метка «упало» есть у каждого состояния, а не у последнего');
      const again = verify(repo, []);
      assert.doesNotMatch(again.stdout, /ПРОЙДЕН ранее/);
      assert.match(again.stdout, /ПРОЙДЕН \(1 из 1\)/);
      assert.match(verify(repo, []).stdout, /ПРОЙДЕН ранее/);
    } finally {
      fs.chmodSync(closed, 0o755);
    }
  });

  test('no folder for the stamp: verify says so and still passes; a run that fails there just fails', () => {
    const repo = newRepo();
    pkg(repo, { test: 'node -e "process.exit(process.env.FAIL ? 1 : 0)"' });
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
      const failed = verify(repo, [], { FAIL: '1' });
      assert.equal(failed.status, 1, failed.stderr);
      assert.match(failed.stdout, /НЕ ПРОЙДЕН \(0 из 1\)/);
    } finally {
      for (const dir of dirs) fs.rmSync(dir, { force: true });
    }
  });
});

describe('guard edge cases', () => {
  const bash = (cwd, command) => decide({ tool_name: 'Bash', tool_input: { command }, cwd });

  const move = (to, from = 'old.txt') => `*** Begin Patch\n*** Update File: ${from}\n*** Move to: ${to}\n@@\n-a\n+b\n*** End Patch`;

  test('edits and moves into a neighbouring repository cannot change its Git wiring', () => {
    const [cwd, other] = [newDir(), newDir()];
    for (const dir of [cwd, other]) fs.mkdirSync(path.join(dir, '.git'));
    for (const file of ['.git/config', '.git/hooks/pre-push']) {
      const target = path.join(other, file);
      for (const result of [
        decide({ cwd, tool_name: 'Edit', tool_input: { file_path: target } }, 'claude'),
        decide({ cwd, tool_name: 'apply_patch', tool_input: { command: move(target) } }, 'codex'),
      ]) {
        assert.equal(result?.decision, 'deny');
        assert.match(result.reason, /\[bypass\]/);
        assert.ok(result.reason.includes(file), result.reason);
      }
    }
  });

  test('edits and moves cannot change the current repository’s external core.hooksPath', () => {
    const cwd = newRepo({ hooks: false });
    const dir = newDir('external-hooks');
    const target = path.join(dir, 'pre-push');
    assert.equal(git(cwd, ['config', 'core.hooksPath', dir]).status, 0);
    for (const result of [
      decide({ cwd, tool_name: 'Edit', tool_input: { file_path: target } }, 'claude'),
      decide({ cwd, tool_name: 'apply_patch', tool_input: { command: move(target) } }, 'codex'),
    ]) {
      assert.equal(result?.decision, 'deny');
      assert.match(result.reason, /\[bypass\]/);
      assert.ok(result.reason.includes(target), result.reason);
    }
  });

  test('edits and moves use the target repository’s own exceptions and hooks path', () => {
    const [open, closed] = [newRepo(), newRepo()];
    assert.equal(git(open, ['config', 'harness.allow', 'protected']).status, 0);
    assert.equal(git(closed, ['config', 'core.hooksPath', 'tools/checks']).status, 0);
    const edits = (cwd, target) => [
      decide({ cwd, tool_name: 'Write', tool_input: { file_path: target } }, 'claude'),
      decide({ cwd, tool_name: 'apply_patch', tool_input: { command: move(target) } }, 'codex'),
    ];
    for (const result of edits(closed, path.join(open, '.env.local'))) assert.equal(result, null);
    for (const [file, rule] of [['.env.local', 'protected'], ['tools/checks/pre-push', 'bypass']]) {
      for (const result of edits(open, path.join(closed, file))) {
        assert.equal(result?.decision, 'deny');
        assert.ok(result.reason.includes(`[${rule}]`) && result.reason.includes(file), result.reason);
      }
    }
  });

  for (const [file, rule] of [['apps/api/.env.local', 'protected'], [path.join(home, '.gitconfig'), 'bypass']]) {
    test(`Codex Move to: a destination covered by ${rule} is denied`, () => {
      const cwd = newDir();
      for (const key of ['command', 'patch']) {
        const result = decide({ cwd, tool_name: 'apply_patch', tool_input: { [key]: move(file) } }, 'codex');
        assert.equal(result?.decision, 'deny');
        assert.ok(result.reason.includes(`[${rule}]`) && result.reason.includes(file), result.reason);
      }
    });
  }

  test('Codex Move to: the guard records both paths of an allowed move and neither path of a denied one', () => {
    const cwd = newDir();
    fs.mkdirSync(path.join(cwd, '.git'));
    const env = { HARNESS_HOME: newDir() };
    const patch = (file, from) => node('hooks/guard.mjs', ['--host', 'codex'], {
      cwd, env, input: JSON.stringify({ session_id: 'move', cwd, tool_name: 'apply_patch', tool_input: { command: move(file, from) } }),
    });
    const allowed = patch('deploy/new.yml');
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.equal(allowed.stdout, '');
    const files = () => [...sessionEdits('move', env).files.keys()].sort();
    const expected = ['deploy/new.yml', 'old.txt'].map((file) => path.join(fs.realpathSync(cwd), file));
    assert.deepEqual(files(), expected);
    assert.equal(JSON.parse(patch('.env', 'other.txt').stdout).hookSpecificOutput.permissionDecision, 'deny');
    assert.deepEqual(files(), expected);
  });

  for (const host of ['codex', 'claude']) {
    test(`${host}: missing pre-push denies a remote push but leaves a local push free`, () => {
      const cwd = newDir();
      const local = newDir();
      const guard = (target) => {
        const command = `git push "${target}" HEAD:feature`;
        const tool = host === 'codex' ? { tool_name: 'exec_command', tool_input: { cmd: command } } : { tool_name: 'Bash', tool_input: { command } };
        const res = node('hooks/guard.mjs', ['--host', host], { cwd, env: { HARNESS_HOME: newDir() }, input: JSON.stringify({ cwd, ...tool }) });
        assert.equal(res.status, 0, res.stderr);
        return res.stdout;
      };
      assert.equal(guard(local), '');
      const remote = guard('origin');
      assert.ok(remote, 'push without pre-push was permitted');
      const decision = JSON.parse(remote).hookSpecificOutput;
      assert.equal(decision.permissionDecision, 'deny');
      assert.match(decision.permissionDecisionReason, /\[pre-push\]/);
    });
  }

  test('local --repo and a dry run need no pre-push, cancelling the dry run does', () => {
    const cwd = newDir();
    const local = newDir();
    for (const option of [`--repo="${local}"`, `--repo "${local}"`]) assert.equal(bash(cwd, `git push ${option} HEAD:feature`), null);
    for (const flag of ['--dry-run', '-n']) assert.equal(bash(cwd, `git push ${flag} origin HEAD:feature`), null);
    const send = bash(cwd, 'git push --dry-run --no-dry-run origin HEAD:feature');
    assert.equal(send?.decision, 'deny');
    assert.match(send.reason, /\[pre-push\]/);
  });

  test('overriding hook settings with --config-env is denied in either spelling', () => {
    const cwd = newDir();
    for (const option of ['--config-env=core.hooksPath=HOOKS', '--config-env hook.harness-pre-push.command=COMMAND']) {
      const res = bash(cwd, `git ${option} push origin feature`);
      assert.equal(res?.decision, 'deny');
      assert.match(res.reason, /\[bypass\]/);
    }
  });

  test('unreadable pre-push status leaves changes local and denies the push', () => {
    const cwd = newDir();
    const env = { HARNESS_HOME: newDir() };
    fs.mkdirSync(path.join(env.HARNESS_HOME, 'git-hooks', 'VERSION'), { recursive: true });
    const input = JSON.stringify({ cwd, tool_name: 'Bash', tool_input: { command: 'git push origin HEAD:feature' } });
    const res = node('hooks/guard.mjs', [], { cwd, env, input });
    assert.equal(res.status, 0, res.stderr);
    const decision = JSON.parse(res.stdout).hookSpecificOutput;
    assert.equal(decision.permissionDecision, 'deny');
    assert.match(decision.permissionDecisionReason, /\[pre-push\]/);
  });

  test('a stale or missing pre-push in the configured hooks directory prevents a remote push', () => {
    const { repo, remote } = newRemotePair();
    const env = { HARNESS_HOME: newDir() };
    const dir = copyGitHooks(path.join(env.HARNESS_HOME, 'git-hooks'));
    assert.equal(git(repo, ['config', 'core.hooksPath', dir]).status, 0);
    const guard = (target) => {
      const input = JSON.stringify({ cwd: repo, tool_name: 'Bash', tool_input: { command: `git push "${target}" HEAD:feature` } });
      const res = node('hooks/guard.mjs', [], { cwd: repo, env, input });
      assert.equal(res.status, 0, res.stderr);
      return res.stdout;
    };
    assert.equal(guard('origin'), '');
    for (const damage of [
      () => write(dir, 'VERSION', 'old\n'),
      () => remove(dir, 'checks/pre-push'),
      () => write(dir, 'checks/lib.sh', '# stale\n'),
      () => write(dir, 'pre-push', '# stale dispatcher\n'),
      () => fs.chmodSync(path.join(dir, 'pre-push'), 0o644),
      () => fs.chmodSync(path.join(dir, 'checks/pre-push'), 0o644),
    ]) {
      damage();
      const decision = JSON.parse(guard('origin')).hookSpecificOutput;
      assert.equal(decision.permissionDecision, 'deny');
      assert.match(decision.permissionDecisionReason, /\[pre-push\]/);
      assert.equal(guard(remote), '');
      copyGitHooks(dir);
    }
  });

  test('the pre-push installation of the actual working directory counts', (t) => {
    useGuardHooks(t);
    const { repo } = newRemotePair();
    const other = newRemotePair().repo;
    assert.equal(git(other, ['config', '--unset', 'core.hooksPath']).status, 0);
    const push = 'git push origin HEAD:feature';
    assert.equal(bash(repo, push), null);
    for (const res of [
      bash(repo, `cd "${other}" && ${push}`),
      bash(repo, `git -C "${other}" push origin HEAD:feature`),
      decide({ cwd: repo, tool_name: 'exec_command', tool_input: { cmd: push, workdir: other } }, 'codex'),
    ]) {
      assert.equal(res?.decision, 'deny');
      assert.match(res.reason, /\[pre-push\]/);
    }
    assert.equal(bash(other, `cd "${repo}" && ${push}`), null);
  });

  test('describeGitHooks reports partial protection when only pre-push is confirmed', () => {
    const message = describeGitHooks({ active: false, pushActive: true, reason: 'нет commit-msg' });
    assert.match(message, /активны частично/i);
    assert.doesNotMatch(message, /активны полностью/i);
    assert.match(message, /commit-msg/);
    assert.match(message, /pre-push активен/i);
  });

  test('status and SessionStart report an active pre-push when commit-msg is missing', () => {
    const cwd = newRepo({ hooks: false });
    const env = { HARNESS_HOME: newDir() };
    const dir = copyGitHooks(path.join(env.HARNESS_HOME, 'git-hooks'));
    assert.equal(git(cwd, ['config', 'core.hooksPath', dir]).status, 0);
    remove(dir, 'checks/commit-msg');

    const status = node('scripts/install.mjs', ['--status'], { cwd, env });
    const start = node('hooks/session-start.mjs', ['--host', 'codex'], { cwd, env, input: JSON.stringify({ cwd }) });
    assert.equal(status.status, 0, status.stderr);
    assert.equal(start.status, 0, start.stderr);
    for (const message of [status.stdout, JSON.parse(start.stdout).hookSpecificOutput.additionalContext]) {
      assert.match(message, /активны частично/i);
      assert.doesNotMatch(message, /активны полностью/i);
      assert.match(message, /commit-msg/);
      assert.match(message, /pre-push активен/i);
      assert.doesNotMatch(message, /НЕ активны|Запреты на уровне git здесь не работают/i);
    }
  });

  for (const hook of ['pre-commit', 'commit-msg']) {
    test(`missing ${hook} is reported even when pre-push still works`, () => {
      const { repo } = newRemotePair();
      const env = { ...baseEnv, HARNESS_HOME: newDir() };
      const dir = copyGitHooks(path.join(env.HARNESS_HOME, 'git-hooks'));
      assert.equal(git(repo, ['config', 'core.hooksPath', dir]).status, 0);
      assert.equal(gitHooksStatus({ cwd: repo, env }).active, true);
      remove(dir, `checks/${hook}`);
      const status = gitHooksStatus({ cwd: repo, env });
      assert.equal(status.active, false);
      assert.equal(status.pushActive, true);
      assert.ok(status.reason.includes(hook), status.reason);
      const input = JSON.stringify({ cwd: repo, tool_name: 'Bash', tool_input: { command: 'git push origin HEAD:feature' } });
      const res = node('hooks/guard.mjs', [], { cwd: repo, env, input });
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout + res.stderr, '');
    });
  }

  test('quoting, escapes, odd heredocs and git options are parsed like a shell', () => {
    assert.deepEqual(splitCommands('echo "a\\"b" c\\ d \\\nnext'), [['echo', 'a"b', 'c d', 'next']]);
    assert.deepEqual(splitCommands('cat <<123'), [['cat', '<<123']]);
    assert.deepEqual(splitCommands('cat <<EOF\nno end'), [['cat']]);
    assert.deepEqual(splitCommands('eval "git push"').at(-1), ['git', 'push']);
  });

  test('push: option values, detached HEAD, deleting the default branch, bare git', (t) => {
    useGuardHooks(t);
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
    const patch = (file) => decide({ tool_name: 'apply_patch', tool_input: { patch: `*** Begin Patch\n*** Update File: ${file}\n*** End Patch` }, cwd: repo });
    assert.equal(patch('.env').decision, 'deny');
    assert.match(patch('.env').reason, /\[protected\]/);
    assert.equal(patch('.github/workflows/ci.yml'), null);
    assert.equal(decide({ tool_name: 'apply_patch', tool_input: {}, cwd: repo }), null);
    assert.equal(decide({ tool_name: 'Edit', tool_input: { file_path: 'a.js' }, cwd: newDir('plain') }), null);
    assert.equal(decide({ tool_name: 'Read' }), null);
  });

  test('the hook script: codex denies, an internal error lets the call through', () => {
    const repo = newRepo();
    const guard = (args, input) => node('hooks/guard.mjs', args, { cwd: repo, input: JSON.stringify(input) });
    const edit = (file) => guard(['--host', 'codex'], { tool_name: 'Edit', tool_input: { file_path: file }, cwd: repo }).stdout;
    const codex = JSON.parse(edit('.env')).hookSpecificOutput;
    assert.equal(codex.permissionDecision, 'deny');
    assert.match(codex.permissionDecisionReason, /\[protected\]/);
    assert.equal(edit('.github/workflows/ci.yml'), '');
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
