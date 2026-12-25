// Exercise the public CLI only, with disposable homes and an independent TOML reader.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { baseEnv, cleanup, newDir } from './helpers.mjs';

after(cleanup);
const cli = path.resolve(import.meta.dirname, '../adapters/codex/profile.mjs');
const name = 'harness-developer';
const active = { default_permissions: name, approval_policy: 'on-request', approvals_reviewer: 'auto_review' };
const read = (file) => fs.readFileSync(file, 'utf8');

function parse(config) {
  const result = spawnSync('python3', ['-I', '-B', '-c', 'import json,sys,tomllib; print(json.dumps(tomllib.load(sys.stdin.buffer)))'], {
    input: read(config), encoding: 'utf8', env: baseEnv,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function fixture(original, custom = false) {
  const home = fs.realpathSync(newDir('profile home'));
  const env = { ...baseEnv, HOME: home };
  if (custom) {
    env.CODEX_HOME = path.join(home, 'codex home');
    env.HARNESS_HOME = path.join(home, 'shared harness');
  }
  const config = path.join(env.CODEX_HOME || path.join(home, '.codex'), 'config.toml');
  const journal = path.join(env.HARNESS_HOME || path.join(home, '.harness'), 'journal');
  const epics = path.join(home, '.harness', 'epics');
  if (original !== undefined) {
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, original);
  }
  function run(...args) {
    const result = spawnSync(process.execPath, [cli, ...args], { env, cwd: home, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    const output = result.stdout + result.stderr;
    assert.doesNotMatch(output, /MODULE_NOT_FOUND|PRIVATE_FIXTURE_VALUE/);
    return { code: result.status, output };
  }
  function ok(...args) {
    const { code, output } = run(...args);
    assert.equal(code, 0, output);
  }
  function unchanged(success, ...args) {
    const before = snapshot(home);
    const { code, output } = run(...args);
    assert.deepEqual(snapshot(home), before);
    assert.equal(code === 0, success, output);
    if (!success) assert.ok(output.trim(), 'explain the refusal');
    return output;
  }
  return { home, env, config, journal, epics, run, ok, unchanged };
}

// Include link targets, never follow them. Rewriting identical bytes also violates read-only status.
function snapshot(dir) {
  return fs.readdirSync(dir).sort().map((entry) => {
    const file = path.join(dir, entry);
    const stat = fs.lstatSync(file);
    const content = stat.isSymbolicLink() ? fs.readlinkSync(file)
      : stat.isDirectory() ? snapshot(file) : fs.readFileSync(file);
    return [entry, stat.ino, stat.mtimeMs, content];
  });
}

const original = [
  '# user settings',
  'model = "PRIVATE_FIXTURE_VALUE"',
  'default_permissions = "development" # local choice',
  "approval_policy = 'untrusted'",
  'approvals_reviewer = "user"',
  '',
  '[permissions.development]',
  'extends = ":workspace"',
  '[shell_environment_policy]',
  'include_only = ["PATH", "HOME"]',
  'exclude = ["PRIVATE_*"]',
].join('\n');

function checkPermissions(f) {
  const profile = parse(f.config).permissions[name];
  assert.deepEqual(profile, {
    extends: ':workspace', description: 'Harness Developer',
    filesystem: { [f.journal]: 'write', [f.epics]: 'write' },
  });
  for (const dir of [f.journal, f.epics]) assert.ok(fs.lstatSync(dir).isDirectory());
}

describe('Harness Developer permissions', () => {
  test('a fresh install grants exactly two additional write paths without selecting a profile', () => {
    const f = fixture();
    f.ok('--install');
    checkPermissions(f);
    assert.deepEqual(Object.keys(parse(f.config)), ['permissions']);
    f.ok('--uninstall');
    assert.ok(!fs.existsSync(f.config));
  });
});

describe('profile lifecycle', () => {
  test('status and uninstall on an empty home leave no files behind', () => {
    const f = fixture();
    f.unchanged(false, '--status');
    f.unchanged(false, '--status', '--activate');
    f.unchanged(true, '--uninstall');
  });

  test('install preserves development, activation only replaces the three choices, removal restores exact bytes', () => {
    const f = fixture(original, true);
    const user = parse(f.config);
    f.unchanged(false, '--status');
    f.ok('--install');
    checkPermissions(f);
    const expected = { ...user, permissions: { ...user.permissions, [name]: parse(f.config).permissions[name] } };
    assert.deepEqual(parse(f.config), expected);
    f.unchanged(true, '--status');
    f.unchanged(false, '--status', '--activate');
    const installed = read(f.config);
    f.ok('--install');
    assert.equal(read(f.config), installed);

    f.ok('--install', '--activate');
    assert.deepEqual(parse(f.config), { ...expected, ...active });
    const activated = read(f.config);
    assert.ok(activated.includes('# local choice'));
    assert.ok(activated.includes(original.slice(original.indexOf('[permissions.development]'))));
    f.unchanged(true, '--status');
    f.unchanged(true, '--status', '--activate');
    for (const args of [[], ['--activate']]) {
      f.ok('--install', ...args);
      assert.equal(read(f.config), activated);
    }
    f.ok('--uninstall');
    assert.equal(read(f.config), original);
    f.unchanged(true, '--uninstall');
  });

  for (const [label, before] of [
    ['CRLF containing an old selection', 'default_permissions = "development"\r\n'],
    ['missing config', undefined], ['empty file', ''], ['CRLF and trailing blank lines', 'model = "mine"\r\n\r\n'],
  ]) {
    test(`direct activation and removal round-trip: ${label}`, () => {
      const f = fixture(before);
      f.ok('--install', '--activate');
      checkPermissions(f);
      const data = parse(f.config);
      for (const key of Object.keys(active)) assert.equal(data[key], active[key]);
      f.unchanged(true, '--status', '--activate');
      f.ok('--uninstall');
      if (before === undefined) assert.ok(!fs.existsSync(f.config));
      else assert.equal(read(f.config), before);
    });
  }

  test('uninstall keeps later changes to user settings, additional sections and journal data', () => {
    const f = fixture(original + '\n');
    f.ok('--install', '--activate');
    const extra = '[profiles.other]\nmodel = "test"\n';
    fs.writeFileSync(f.config, read(f.config).replace('# user settings', '# my edit') + extra);
    const edited = read(f.config);
    f.ok('--install', '--activate');
    assert.equal(read(f.config), edited);
    const entry = path.join(f.journal, 'keep.md');
    fs.writeFileSync(entry, 'user data');
    f.ok('--uninstall');
    assert.equal(read(f.config), original.replace('# user settings', '# my edit') + '\n' + extra);
    assert.equal(read(entry), 'user data');
  });

  test('a comment prepended after activation survives removal', () => {
    const f = fixture(original);
    f.ok('--install', '--activate');
    const note = '# added before activation block\n';
    fs.writeFileSync(f.config, note + read(f.config));
    f.ok('--uninstall');
    assert.equal(read(f.config), note + original);
  });

  test('a section added after install remains separate from an unterminated original line', () => {
    const f = fixture('model = "mine"');
    f.ok('--install');
    fs.appendFileSync(f.config, '[profiles.work]\nmodel = "other"\n');
    f.ok('--uninstall');
    assert.equal(read(f.config), 'model = "mine"\n[profiles.work]\nmodel = "other"\n');
  });

  test('uninstall preserves a user section added to a previously absent config', () => {
    const f = fixture();
    f.ok('--install', '--activate');
    const added = '[profiles.work]\nmodel = "mine"\n';
    fs.appendFileSync(f.config, added);
    f.ok('--uninstall');
    assert.equal(read(f.config), added);
  });

  test('keys in named profiles and commented legacy values never become root settings', () => {
    const settings = '# sandbox_mode = "read-only"\n[profiles.work]\napproval_policy = "never"\n';
    const f = fixture(settings);
    f.ok('--install', '--activate');
    const data = parse(f.config);
    assert.equal(data.approval_policy, 'on-request');
    assert.equal(data.profiles.work.approval_policy, 'never');
    f.ok('--uninstall');
    assert.equal(read(f.config), settings);
  });

  test('a missing write directory invalidates status and reinstall restores it', () => {
    const f = fixture();
    f.ok('--install');
    fs.rmdirSync(f.journal);
    f.unchanged(false, '--status');
    f.ok('--install');
    checkPermissions(f);
    f.unchanged(true, '--status');
  });
});

describe('profile refusals leave the whole home unchanged', () => {
  for (const [label, value] of [
    ['malformed TOML', 'model = "PRIVATE_FIXTURE_VALUE'],
    ['duplicate key', 'model = "PRIVATE_FIXTURE_VALUE"\nmodel = "other"'],
    ['foreign profile', '[permissions.harness-developer]\ndescription = "PRIVATE_FIXTURE_VALUE"'],
    ['foreign quoted profile', '[permissions."harness-developer".filesystem]\n"/example" = "write"'],
    ['inline permissions', 'permissions = { development = { extends = ":workspace" } }'],
    ['non-table permissions', 'permissions = "PRIVATE_FIXTURE_VALUE"'],
    ['invalid UTF-8', Buffer.from([0x23, 0xff])],
  ]) {
    test(label, () => {
      const f = fixture(value);
      f.unchanged(false, '--install', '--activate');
      f.unchanged(false, '--install');
      f.unchanged(false, '--status');
    });
  }

  for (const setting of ['default_permissions = 7', 'approval_policy = """on-request\n"""']) {
    test(`activation refuses unsupported ${setting.split(' ')[0]} without discarding the value`, () => {
      fixture(setting).unchanged(false, '--install', '--activate');
    });
  }

  for (const conflict of ['sandbox_mode = "workspace-write"', '[sandbox_workspace_write]\nnetwork_access = false']) {
    test(`activation refuses ${conflict.split(/\s/)[0]} even after passive installation`, () => {
      const f = fixture(conflict);
      f.unchanged(false, '--install', '--activate');
      f.ok('--install');
      f.unchanged(false, '--install', '--activate');
      f.ok('--uninstall');
      assert.equal(read(f.config), conflict);
    });
  }

  for (const [label, from, to] of [
    ['saved original selection', 'development" # local choice', 'other" # local choice'],
    ['description', 'Harness Developer', 'edited'],
    ['write permission', '"write"', '"read"'],
    ['approval policy', 'on-request', 'never'],
    ['reviewer', 'auto_review', 'user'],
    ['profile selection', '"harness-developer"', '"development"'],
  ]) {
    test(`manual change to ${label} is never overwritten`, () => {
      const f = fixture(original);
      f.ok('--install', '--activate');
      const before = read(f.config);
      const edited = before.replace(from, to);
      assert.notEqual(edited, before);
      fs.writeFileSync(f.config, edited);
      f.unchanged(false, '--status', '--activate');
      f.unchanged(false, '--install', '--activate');
      f.unchanged(false, '--uninstall');
    });
  }

  for (const target of ['config', 'codex home', 'journal', 'harness home', 'epics']) {
    test(`reject a symlink to an identical ${target}`, () => {
      const f = fixture(original, true);
      f.ok('--install', '--activate');
      const file = { config: f.config, 'codex home': f.env.CODEX_HOME, journal: f.journal,
        'harness home': f.env.HARNESS_HOME, epics: f.epics }[target];
      const outside = path.join(f.home, 'other');
      fs.renameSync(file, outside);
      fs.symlinkSync(outside, file);
      f.unchanged(false, '--status', '--activate');
      f.unchanged(false, '--install', '--activate');
    });
  }

  test('uninstall refuses to remove a passively installed profile selected by the user', () => {
    const f = fixture();
    f.ok('--install');
    fs.writeFileSync(f.config, 'default_permissions = "harness-developer"\n' + read(f.config));
    assert.equal(parse(f.config).default_permissions, name);
    f.unchanged(false, '--uninstall');
  });

  test('activation refuses to take over a manually selected passive installation', () => {
    const f = fixture();
    f.ok('--install');
    fs.writeFileSync(f.config, 'default_permissions = "harness-developer"\n' + read(f.config));
    assert.equal(parse(f.config).default_permissions, name);
    f.unchanged(false, '--install', '--activate');
  });

  for (const args of [[], ['--activate']]) {
    test(`${['--install', ...args].join(' ')} refuses a missing profile selected in advance`, () => {
      const f = fixture('default_permissions = "harness-developer"\n');
      f.unchanged(false, '--install', ...args);
    });
  }

  test('uninstall refuses to restore a saved root key inside a new profile table', () => {
    const f = fixture('default_permissions = "development"\n');
    f.ok('--install', '--activate');
    const before = read(f.config);
    const edited = before.replace('# harness-developer:saved', '[profiles.work]\n# harness-developer:saved');
    assert.notEqual(edited, before);
    fs.writeFileSync(f.config, edited);
    assert.deepEqual(parse(f.config).profiles.work, {});
    f.unchanged(false, '--uninstall');
  });

  test('a missing closing marker cannot authorize replacing a partially edited profile', () => {
    const f = fixture(original);
    f.ok('--install');
    const before = read(f.config);
    const truncated = before.trimEnd().slice(0, before.trimEnd().lastIndexOf('\n') + 1);
    fs.writeFileSync(f.config, truncated);
    f.unchanged(false, '--install');
    f.unchanged(false, '--uninstall');
  });

  test('a regular file at the last write target rejects installation before creating any other path', () => {
    const f = fixture(original, true);
    fs.mkdirSync(path.dirname(f.epics));
    fs.writeFileSync(f.epics, 'PRIVATE_FIXTURE_VALUE');
    f.unchanged(false, '--install', '--activate');
  });

  test('a directory at config.toml cannot be replaced', () => {
    const f = fixture();
    fs.mkdirSync(f.config, { recursive: true });
    f.unchanged(false, '--install');
  });

  test('a dangling config symlink cannot redirect a fresh install', () => {
    const f = fixture();
    fs.mkdirSync(path.dirname(f.config));
    fs.symlinkSync(path.join(f.home, 'new file'), f.config);
    f.unchanged(false, '--install');
  });

  test('no TOML reader available leaves the original configuration intact', () => {
    const f = fixture(original);
    f.env.PATH = f.home;
    f.unchanged(false, '--install', '--activate');
  });

  for (const args of [[], ['--activate'], ['--install', '--status'], ['--install', '--unknown'], ['--uninstall', '--activate']]) {
    test(`invalid invocation: ${args.join(' ') || 'no arguments'}`, () => {
      fixture(original).unchanged(false, ...args);
    });
  }
});

describe('concurrent config changes', () => {
  for (const [operation, change] of [
    ['--install', 'edit'], ['--install', 'create'], ['--install', 'remove'], ['--uninstall', 'replace'],
  ]) {
    test(`${operation} preserves a concurrent config ${change}`, () => {
      const f = fixture(change === 'edit' || change === 'remove' ? 'model = "before"\n' : undefined);
      if (operation === '--uninstall') f.ok('--install');
      fs.mkdirSync(path.dirname(f.config), { recursive: true });

      // Let the real TOML reader finish, then act as the other writer before control returns to Node.
      const writer = path.join(f.home, 'python3');
      const marker = path.join(f.home, 'changed');
      const updated = 'model = "editor"\n';
      Object.assign(f.env, {
        REAL_PATH: f.env.PATH, PATH: f.home + path.delimiter + f.env.PATH,
        CONFIG: f.config, CHANGE: change, UPDATED: updated, MARKER: marker,
      });
      fs.writeFileSync(writer, `#!/bin/sh
set -e
export PATH="$REAL_PATH"
python3 "$@"
if [ ! -e "$MARKER" ]; then
  case "$CHANGE" in
    remove) mv "$CONFIG" "$CONFIG.backup" ;;
    replace) printf %s "$UPDATED" > "$CONFIG.new" && mv "$CONFIG.new" "$CONFIG" ;;
    *) printf %s "$UPDATED" > "$CONFIG" ;;
  esac
  touch "$MARKER"
fi
`, { mode: 0o700 });

      const { code, output } = f.run(operation);
      assert.ok(fs.existsSync(marker), 'the concurrent change must happen');
      if (change === 'remove') assert.ok(!fs.existsSync(f.config));
      else assert.equal(fs.existsSync(f.config) && read(f.config), updated);
      assert.notEqual(code, 0, output);
    });
  }
});

describe('profile path boundaries', () => {
  for (const key of ['CODEX_HOME', 'HARNESS_HOME']) {
    test(`an intermediate symlink in ${key} outside HOME prevents installation`, () => {
      const f = fixture();
      f.env.HOME = path.join(f.home, 'user');
      const outer = path.join(f.home, 'outer');
      const target = path.join(f.home, 'elsewhere');
      for (const dir of [f.env.HOME, outer, target]) fs.mkdirSync(dir);
      fs.symlinkSync(target, path.join(outer, 'link'));
      f.env[key] = path.join(outer, 'link', 'custom');
      f.unchanged(false, '--install', '--activate');
    });
  }

  test('the system temp path remains usable through the standard macOS /var or /tmp alias', () => {
    const f = fixture();
    f.env.HOME = process.platform === 'darwin' ? f.home.replace(/^\/private(?=\/(var|tmp)\/)/, '') : f.home;
    assert.equal(fs.realpathSync(f.env.HOME), f.home);
    f.ok('--install', '--activate');
    f.unchanged(true, '--status', '--activate');
    f.ok('--uninstall');
    assert.ok(!fs.existsSync(f.config));
  });

  test('an outstanding temporary file belongs to the other writer', () => {
    const f = fixture(original);
    const pending = f.config + '.harness-developer.tmp';
    fs.writeFileSync(pending, 'pending write');
    const output = f.unchanged(false, '--install');
    assert.ok(output.includes(path.basename(pending)), output);
    assert.match(output, /перемест|переимен|убер|удал|дождит|подождит/i);
  });
});
