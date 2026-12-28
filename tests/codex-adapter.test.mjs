// The Codex adapter: generated files are complete, valid and leave the user's own config intact.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { baseEnv, cleanup, newDir } from './helpers.mjs';
import { install, projectTarget, uninstall, userTarget } from '../adapters/codex/build.mjs';

after(cleanup);

const read = (file) => fs.readFileSync(file, 'utf8');

function allFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? allFiles(path.join(dir, entry.name)) : [path.join(dir, entry.name)]));
}

function fakeUser() {
  const home = newDir('codex-home');
  return { home, target: userTarget({ HOME: home }) };
}

describe('read-only Codex status', () => {
  const cli = path.resolve(import.meta.dirname, '../adapters/codex/build.mjs');
  function status(home, ...args) {
    const env = { ...baseEnv, HOME: home, CODEX_HOME: path.join(home, 'custom-profile') };
    const result = spawnSync(process.execPath, [cli, '--status', ...args], { env, encoding: 'utf8' });
    assert.ifError(result.error);
    return { code: result.status, text: result.stdout + result.stderr };
  }

  for (const args of [[], ['--install']]) {
    test(`rejects --project followed by ${args[0] || 'no argument'} before checking status`, () => {
      const home = newDir('missing-project-path');
      const result = spawnSync(process.execPath, [cli, '--status', '--project', ...args], {
        cwd: home, env: { ...baseEnv, HOME: home }, encoding: 'utf8',
      });
      assert.ifError(result.error);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stderr, /папку проекта после --project/i);
      assert.equal(result.stdout, '');
      assert.deepEqual(fs.readdirSync(home), []);
    });
  }

  test('reports a missing project installation without creating any files', () => {
    const dir = newDir('empty-project');
    const result = status(dir, '--project', dir);
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.equal(result.code, 1, result.text);
    assert.match(result.text, /нет|отсутств|не установлен/i);
  });

  test('lists all five components of an up-to-date custom profile', () => {
    const home = newDir('profile');
    const target = userTarget({ HOME: home, CODEX_HOME: path.join(home, 'custom-profile') });
    install(target);
    const before = allFiles(home).map((file) => [file, fs.statSync(file).mtimeMs]);
    const result = status(home);
    assert.equal(result.code, 0, result.text);
    for (const component of [/агент|рол[иь]|agents/i, /навык|скилл|skills/i, /хук|hooks/i, /правил|AGENTS\.md/i, /runtime|рантайм/i]) {
      assert.match(result.text, component);
    }
    assert.deepEqual(allFiles(home).map((file) => [file, fs.statSync(file).mtimeMs]), before);
  });

  test('status detects an obsolete Stop hook without altering it and accepts a foreign Stop after upgrade', () => {
    const dir = newDir('old-project');
    const target = projectTarget(dir);
    install(target);
    const config = JSON.parse(read(target.hooksFile));
    const own = { type: 'command', command: 'say done' };
    const old = { type: 'command', command: 'node "' + target.runtime + '/hooks/stop-verify.mjs" --host codex', timeout: 30 };
    config.hooks.Stop = [{ hooks: [own, old] }];
    fs.writeFileSync(target.hooksFile, JSON.stringify(config));
    const before = status(dir, '--project', dir);
    assert.equal(before.code, 1, before.text);
    assert.match(before.text, /Хуки: (?!OK)/);
    assert.deepEqual(JSON.parse(read(target.hooksFile)), config);
    install(target);
    assert.deepEqual(JSON.parse(read(target.hooksFile)).hooks.Stop, [{ hooks: [own] }]);
    assert.equal(status(dir, '--project', dir).code, 0);
  });

  test('a damaged registry cannot orphan another profile on reinstall and uninstall', () => {
    const { home, target } = fakeUser();
    const other = userTarget({ HOME: home, CODEX_HOME: path.join(home, 'custom-profile') });
    install(target);
    install(other);
    const intact = status(home);
    assert.equal(intact.code, 0, intact.text);
    fs.writeFileSync(target.homesFile, '[');
    install(target);
    const marker = `${target.homesFile}.incomplete`;
    assert.ok(fs.existsSync(marker));
    uninstall(target);

    assert.ok(!fs.existsSync(target.rulesFile));
    assert.ok(fs.existsSync(marker));
    const remaining = status(home);
    assert.equal(remaining.code, 1, remaining.text);
    assert.ok(remaining.text.includes(marker), remaining.text);
    for (const component of ['Роли', 'Скиллы', 'Хуки', 'Правила', 'Runtime']) {
      assert.ok(remaining.text.includes(`${component}: OK`), remaining.text);
    }
    const hook = JSON.parse(read(other.hooksFile)).hooks.PreToolUse[0].hooks[0];
    const guard = /node "([^"]+)"/.exec(hook.command)[1];
    const res = spawnSync(process.execPath, [guard, '--host', 'codex'], {
      env: { ...baseEnv, HOME: home, CODEX_HOME: other.codexHome }, encoding: 'utf8',
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git commit --no-verify -m x' }, cwd: home }),
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).hookSpecificOutput.permissionDecision, 'deny');
  });

  for (const [component, relative, label] of [
    ['role', '.codex/agents/harness-scout.toml', /агент|рол[иь]|scout|agents/i],
    ['skill support file', '.agents/skills/harness-testing/repro-ladder.md', /навык|скилл|skills|repro-ladder/i],
    ['hook', '.codex/hooks.json', /хук|hooks/i],
    ['rules block', 'AGENTS.md', /правил|AGENTS\.md/i],
    ['runtime script', '.codex/harness/scripts/verify.mjs', /runtime|рантайм|verify\.mjs/i],
  ]) {
    test(`reports a stale ${component} without changing it, then confirms reinstall`, () => {
      const dir = newDir('stale-project');
      const target = projectTarget(dir);
      install(target);
      const file = path.join(dir, relative);
      const original = read(file);
      const stale = component === 'hook' ? original.replace('Bash|apply_patch', 'Bash')
        : component === 'rules block' ? original.replace('harness-flow', 'obsolete-flow') : `${original}\n# obsolete\n`;
      assert.notEqual(stale, original);
      fs.writeFileSync(file, stale);
      const result = status(dir, '--project', dir);
      assert.equal(read(file), stale);
      assert.equal(result.code, 1, result.text);
      assert.match(result.text, label);

      install(target);
      assert.equal(read(file), original);
      const current = status(dir, '--project', dir);
      assert.equal(current.code, 0, current.text);
    });
  }
});

describe('generated files', () => {
  const { target } = fakeUser();
  const result = install(target);

  test('six spawned roles become TOML agents, the orchestrator stays the main session', () => {
    assert.deepEqual(result.roles.sort(), ['architect', 'developer', 'plan-reviewer', 'reviewer', 'scout', 'tester']);
    assert.deepEqual(fs.readdirSync(target.agents).sort(), ['harness-architect.toml', 'harness-developer.toml', 'harness-plan-reviewer.toml', 'harness-reviewer.toml', 'harness-scout.toml', 'harness-tester.toml']);
  });

  test('role files are valid TOML with the required keys', () => {
    for (const file of fs.readdirSync(target.agents)) {
      const full = path.join(target.agents, file);
      const parsed = spawnSync('python3', ['-c', 'import json,sys,tomllib; print(json.dumps(tomllib.load(open(sys.argv[1],"rb"))))', full], { encoding: 'utf8' });
      if (parsed.error) continue; // no python3 on this machine: the structural checks below still run
      assert.equal(parsed.status, 0, `${file}: ${parsed.stderr}`);
      const data = JSON.parse(parsed.stdout);
      assert.equal(data.name, file.replace('.toml', ''));
      assert.ok(data.description.length > 20);
      assert.ok(data.developer_instructions.length > 200);
    }
  });

  test('a role with a preloaded skill carries the skill text', () => {
    const tester = read(path.join(target.agents, 'harness-tester.toml'));
    assert.match(tester, /Нестабильные тесты/);
    assert.match(tester, new RegExp(path.join(target.skills, 'harness-testing').replace(/[.]/g, '\\.')));
  });

  test('skills are renamed, complete and keep their supporting files', () => {
    assert.deepEqual(fs.readdirSync(target.skills).sort(), ['harness-diff', 'harness-docs-sync', 'harness-epic', 'harness-external-review', 'harness-flow', 'harness-journal', 'harness-review', 'harness-testing', 'harness-verify']);
    assert.match(read(path.join(target.skills, 'harness-flow', 'SKILL.md')), /^---\nname: harness-flow\ndescription: .+\n---\n/);
    for (const file of ['flows/bugfix.md', 'modes/cross-package.md', 'templates/report.md']) {
      assert.ok(fs.existsSync(path.join(target.skills, 'harness-flow', file)), file);
    }
    assert.ok(fs.existsSync(path.join(target.skills, 'harness-testing', 'repro-ladder.md')));
    assert.ok(fs.existsSync(path.join(target.skills, 'harness-review', 'checklist.md')));
  });

  test('a user-only skill is not offered to the model implicitly', () => {
    assert.match(read(path.join(target.skills, 'harness-docs-sync', 'agents', 'openai.yaml')), /allow_implicit_invocation: false/);
    assert.ok(!fs.existsSync(path.join(target.skills, 'harness-flow', 'agents')));
  });

  test('no Claude-only names or placeholders are left in any generated text', () => {
    const files = [...allFiles(target.agents), ...allFiles(target.skills), target.rulesFile, target.hooksFile];
    for (const file of files) {
      const text = read(file);
      assert.doesNotMatch(text, /\$\{CLAUDE_PLUGIN_ROOT\}/, file);
      assert.doesNotMatch(text, /\{\{VERIFY\}\}/, file);
      assert.doesNotMatch(text, /harness:(flow|testing|review|verify|scout|architect|developer|tester|reviewer|plan-reviewer|external-review|docs-sync)\b/, file);
    }
  });

  test('files of a skill the texts point to exist next to the installed skill', () => {
    const flow = fs.readFileSync(path.join(target.skills, 'harness-flow', 'SKILL.md'), 'utf8');
    const files = [...flow.matchAll(/`([^`\s]+\.md)`/g)].map((match) => match[1]).filter((file) => path.isAbsolute(file));
    assert.ok(files.length >= 12, `only ${files.length} full paths in the flow map`);
    for (const file of files) assert.ok(fs.existsSync(file), file);
    assert.ok(files.some((file) => file === path.join(target.skills, 'harness-flow', 'modes', 'cross-package.md')));
    assert.ok(files.some((file) => file === path.join(target.skills, 'harness-testing', 'repro-ladder.md')));
    assert.equal(flow.includes('CLAUDE_PLUGIN_ROOT'), false);
  });

  test('scripts the texts point to exist in the runtime', () => {
    const flow = read(path.join(target.skills, 'harness-flow', 'SKILL.md'));
    const scripts = [...flow.matchAll(/node "([^"]+\.mjs)"/g)].map((match) => match[1]);
    assert.ok(scripts.length >= 2);
    for (const script of scripts) assert.ok(fs.existsSync(script), script);
    assert.equal(spawnSync('node', [path.join(target.runtime, 'scripts', 'verify.mjs'), '--list'], { cwd: newDir('empty'), encoding: 'utf8' }).status, 2);
  });

  test('epic prompts refer to installed Codex roles and skills', () => {
    const epic = path.join(target.runtime, 'scripts', 'epic');
    const planner = read(path.join(epic, 'planner.md'));
    const node = read(path.join(epic, 'node.md'));
    assert.match(planner, /\bharness-scout\b/);
    assert.match(planner, /\bharness-architect\b/);
    assert.match(planner, /\bharness-verify\b/);
    assert.match(node, /\bharness-flow\b/);
    assert.doesNotMatch(planner + node, /harness:/);
  });

  test('Codex gives both agent hooks 60 seconds', () => {
    const { hooks } = JSON.parse(read(target.hooksFile));
    assert.deepEqual([hooks.SessionStart[0].hooks[0].timeout, hooks.PreToolUse[0].hooks[0].timeout], [60, 60]);
  });

  test('hooks point at the runtime, speak codex and cover apply_patch', () => {
    const hooks = JSON.parse(read(target.hooksFile)).hooks;
    assert.deepEqual(Object.keys(hooks).sort(), ['PreToolUse', 'SessionStart']);
    assert.equal(hooks.PreToolUse[0].matcher, 'Bash|apply_patch');
    for (const groups of Object.values(hooks)) {
      for (const hook of groups[0].hooks) {
        assert.match(hook.command, /--host codex$/);
        assert.ok(fs.existsSync(/node "([^"]+)"/.exec(hook.command)[1]));
      }
    }
    const guard = /node "([^"]+)"/.exec(hooks.PreToolUse[0].hooks[0].command)[1];
    const res = spawnSync('node', [guard, '--host', 'codex'], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git commit --no-verify -m x' }, cwd: newDir('cwd') }),
      encoding: 'utf8',
    });
    assert.equal(JSON.parse(res.stdout).hookSpecificOutput.permissionDecision, 'deny');
  });

  test('rules are written as a managed block', () => {
    const rules = read(target.rulesFile);
    assert.match(rules, /harness-flow/);
    assert.match(rules, /harness-scout/);
    assert.match(rules, /scripts\/verify\.mjs/);
    assert.match(rules, /agent_type/);
    assert.match(rules, /fork_turns="none"/);
  });
});

describe("the user's own files", () => {
  test('uninstall without a registry removes local rules but keeps shared files for other profiles', () => {
    const { home, target } = fakeUser();
    const other = userTarget({ HOME: home, CODEX_HOME: path.join(home, 'second') });
    install(target);
    install(other);
    const files = [other.rulesFile, path.join(other.runtime, 'scripts/verify.mjs'), path.join(other.skills, 'harness-flow/SKILL.md')];
    const before = files.map(read);
    fs.unlinkSync(target.homesFile);

    uninstall(target);
    assert.ok(!fs.existsSync(target.rulesFile));
    assert.deepEqual(files.map(read), before);
    assert.ok(!fs.existsSync(target.homesFile));
  });

  test('only the last CODEX_HOME uninstall removes shared runtime and skills', () => {
    const { home, target } = fakeUser();
    const second = userTarget({ HOME: home, CODEX_HOME: path.join(home, 'second') });
    install(target);
    install(second);
    const script = path.join(second.runtime, 'scripts', 'verify.mjs');
    const skill = path.join(second.skills, 'harness-flow', 'SKILL.md');
    const files = [script, skill, second.hooksFile, second.rulesFile, path.join(second.agents, 'harness-scout.toml')];
    const before = files.map(read);

    uninstall(target);
    assert.ok(!fs.existsSync(target.rulesFile));
    assert.ok(!fs.existsSync(target.hooksFile));
    assert.ok(!fs.existsSync(path.join(target.agents, 'harness-scout.toml')));
    assert.deepEqual(JSON.parse(read(second.homesFile)), [second.codexHome]);
    assert.deepEqual(files.map(read), before);

    uninstall(second);
    assert.ok(!fs.existsSync(second.runtime));
    assert.ok(!fs.existsSync(path.dirname(skill)));
  });

  for (const action of ['reinstall', 'uninstall']) {
    test(`${action} keeps foreign hooks and matcher in a mixed group`, () => {
      const { target } = fakeUser();
      install(target);
      const config = JSON.parse(read(target.hooksFile));
      const [group] = config.hooks.PreToolUse;
      const managed = [...group.hooks];
      const foreign = { type: 'command', command: 'echo checked', timeout: 8 };
      group.hooks.push(foreign);
      fs.writeFileSync(target.hooksFile, JSON.stringify(config));

      if (action === 'reinstall') install(target);
      else uninstall(target);
      assert.ok(fs.existsSync(target.hooksFile));
      const groups = JSON.parse(read(target.hooksFile)).hooks.PreToolUse;
      assert.deepEqual(groups.flatMap((item) => item.hooks).filter((hook) => hook.command !== foreign.command), action === 'reinstall' ? managed : []);
      assert.deepEqual(groups.filter((item) => item.matcher === group.matcher).flatMap((item) => item.hooks).filter((hook) => hook.command === foreign.command), [foreign]);
    });
  }

  for (const action of [install, uninstall]) {
    test(`${action.name} removes the legacy harness Stop command even in a group shared with the user's hook`, () => {
      const { target } = fakeUser();
      install(target);
      const config = JSON.parse(read(target.hooksFile));
      const legacy = { type: 'command', command: `node "${target.runtime}/hooks/stop-verify.mjs" --host codex`, timeout: 30 };
      const own = { ...legacy, command: 'node "/my/hooks/stop-verify.mjs" --host codex' };
      config.hooks.Stop = [{ hooks: [legacy] }, { matcher: 'mine', hooks: [own, legacy] }];
      fs.writeFileSync(target.hooksFile, JSON.stringify(config));
      action(target);
      assert.deepEqual(JSON.parse(read(target.hooksFile)).hooks.Stop, [{ matcher: 'mine', hooks: [own] }]);
    });
  }

  test('existing content survives install, re-install and uninstall', () => {
    const { target } = fakeUser();
    fs.mkdirSync(path.dirname(target.rulesFile), { recursive: true });
    fs.writeFileSync(target.rulesFile, '# Мои правила\n\nОтвечай по-русски.\n');
    const configFile = path.join(path.dirname(target.rulesFile), 'config.toml');
    const config = 'model = "gpt-x"\n\n[mcp_servers.docs]\nurl = "https://example.com/mcp"\n';
    fs.writeFileSync(configFile, config);
    const foreign = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] }, version: 1 };
    fs.writeFileSync(target.hooksFile, JSON.stringify(foreign));
    fs.mkdirSync(target.agents, { recursive: true });
    fs.writeFileSync(path.join(target.agents, 'mine.toml'), 'name = "mine"\n');

    install(target);
    install(target);

    const rules = read(target.rulesFile);
    assert.ok(rules.startsWith('# Мои правила\n\nОтвечай по-русски.\n'));
    assert.equal(rules.match(/harness:begin/g).length, 1);
    const hooks = JSON.parse(read(target.hooksFile));
    assert.equal(hooks.version, 1);
    assert.equal(hooks.hooks.Stop.length, 1);
    assert.equal(hooks.hooks.Stop[0].hooks[0].command, 'say done');
    assert.equal(hooks.hooks.PreToolUse.length, 1);
    assert.equal(read(configFile), config);

    uninstall(target);

    assert.equal(read(target.rulesFile), '# Мои правила\n\nОтвечай по-русски.\n');
    assert.deepEqual(JSON.parse(read(target.hooksFile)), foreign);
    assert.equal(read(configFile), config);
    assert.deepEqual(fs.readdirSync(target.agents), ['mine.toml']);
    assert.ok(!fs.existsSync(target.runtime));
    assert.ok(!fs.existsSync(path.join(target.skills, 'harness-flow')));
  });

  test('project scope keeps everything inside the project', () => {
    const dir = newDir('project');
    const target = projectTarget(dir);
    install(target);
    assert.ok(fs.existsSync(path.join(dir, '.codex/agents/harness-scout.toml')));
    assert.ok(fs.existsSync(path.join(dir, '.agents/skills/harness-flow/SKILL.md')));
    assert.ok(fs.existsSync(path.join(dir, '.codex/harness/scripts/verify.mjs')));
    assert.match(read(path.join(dir, 'AGENTS.md')), /harness-flow/);
    uninstall(target);
    assert.ok(!fs.existsSync(path.join(dir, 'AGENTS.md')));
    assert.ok(!fs.existsSync(path.join(dir, '.codex/harness')));
  });
});

describe('Codex shared file uninstall', () => {
  for (const scope of ['last profile', 'project']) {
    test(`${scope} keeps local additions and edits while removing unchanged files`, () => {
      const target = scope === 'project' ? projectTarget(newDir('project')) : fakeUser().target;
      install(target);
      const skill = path.join(target.skills, 'harness-testing');
      const local = [
        path.join(target.runtime, 'scripts/mine.mjs'),
        path.join(skill, 'mine.md'),
        path.join(target.runtime, 'scripts/verify.mjs'),
        path.join(skill, 'repro-ladder.md'),
      ];
      const managed = [path.join(target.runtime, 'scripts/queue.mjs'), path.join(skill, 'SKILL.md')];
      for (const file of managed) assert.ok(fs.existsSync(file), file);
      for (const file of local) fs.writeFileSync(file, 'local content');

      uninstall(target);
      for (const file of local) assert.equal(read(file), 'local content', file);
      for (const file of managed) assert.ok(!fs.existsSync(file), file);
    });
  }

  for (const [problem, data] of [
    ['missing', undefined], ['truncated', '{'], ['null', 'null'], ['array', '[]'],
    ['invalid hash', '{"file":"invalid"}'], ['non-string hash', '{"file":1}'],
  ]) {
    test(`manifest problem (${problem}) leaves runtime and skills intact`, () => {
      const target = projectTarget(newDir('project'));
      install(target);
      const manifest = path.join(target.runtime, '.harness-files.json');
      if (data === undefined) fs.unlinkSync(manifest);
      else fs.writeFileSync(manifest, data);
      const snapshot = () => [...allFiles(target.runtime), ...allFiles(target.skills)].sort().map((file) => [file, read(file)]);
      const before = snapshot();

      uninstall(target);
      assert.deepEqual(snapshot(), before);
      assert.ok(!fs.existsSync(target.rulesFile));
    });
  }

  test('uninstall reports an unexpected filesystem error when removing an empty directory', (t) => {
    const target = projectTarget(newDir('project'));
    install(target);
    const removeDir = fs.rmdirSync;
    const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    t.mock.method(fs, 'rmdirSync', (dir, ...args) => {
      if (dir === target.runtime) throw denied;
      return removeDir(dir, ...args);
    });

    assert.throws(() => uninstall(target), denied);
    assert.deepEqual(fs.readdirSync(target.runtime), []);
  });

  test('uninstall rejects a symlinked manifest before removing anything', () => {
    const target = projectTarget(newDir('project'));
    install(target);
    const manifest = path.join(target.runtime, '.harness-files.json');
    const outside = path.join(newDir('external'), 'manifest');
    fs.renameSync(manifest, outside);
    fs.symlinkSync(outside, manifest);
    const before = allFiles(target.root).map((file) => [file, read(file)]);

    assert.throws(() => uninstall(target), /Небезопасный путь/);
    assert.equal(fs.readlinkSync(manifest), outside);
    assert.deepEqual(allFiles(target.root).map((file) => [file, read(file)]), before);
  });

  for (const legacy of [false, true]) {
    test(`a different HARNESS_HOME cannot take over ${legacy ? 'legacy' : 'current'} skills from another profile`, () => {
      const { home, target } = fakeUser();
      install(target);
      if (legacy) fs.unlinkSync(target.ownerFile);
      const other = userTarget({ HOME: home, CODEX_HOME: path.join(home, 'other'), HARNESS_HOME: path.join(home, 'separate') });
      assert.equal(other.skills, target.skills);
      assert.notEqual(other.runtime, target.runtime);
      const before = allFiles(home).map((file) => [file, read(file)]);

      for (const action of [install, uninstall]) {
        assert.throws(() => action(other), /HARNESS_HOME/);
        assert.deepEqual(allFiles(home).map((file) => [file, read(file)]), before);
      }
      install(target);
      assert.equal(read(target.ownerFile), target.runtime);
    });
  }

  test('uninstall preserves links, linked files and a directory replacing an installed file', () => {
    const target = projectTarget(newDir('project'));
    install(target);
    const outside = newDir('external');
    const links = [path.join(target.runtime, 'scripts/epic'), path.join(target.skills, 'harness-testing/SKILL.md')];
    for (const link of links) {
      const dest = path.join(outside, path.basename(link));
      fs.renameSync(link, dest);
      fs.symlinkSync(dest, link);
    }
    const before = allFiles(outside).map((file) => [file, read(file)]);
    const replaced = path.join(target.runtime, 'scripts/verify.mjs');
    fs.unlinkSync(replaced);
    fs.mkdirSync(replaced);
    fs.writeFileSync(path.join(replaced, 'mine'), 'mine');

    uninstall(target);
    for (const link of links) assert.equal(fs.readlinkSync(link), path.join(outside, path.basename(link)));
    assert.deepEqual(allFiles(outside).map((file) => [file, read(file)]), before);
    assert.equal(read(path.join(replaced, 'mine')), 'mine');
  });

  test('matching hashes cannot authorize uninstall outside the runtime and installed skills', () => {
    const target = projectTarget(newDir('project'));
    install(target);
    const manifest = path.join(target.runtime, '.harness-files.json');
    const entries = JSON.parse(read(manifest));
    entries[path.join(target.runtime, 'scripts/bad\0path')] = entries[path.join(target.runtime, 'scripts/verify.mjs')];
    const files = [
      path.join(target.root, 'mine'),
      `${target.runtime}/../mine`,
      path.join(target.skills, 'harness-testing-copy/mine'),
    ];
    for (const file of files) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'mine');
      entries[file] = createHash('sha256').update('mine').digest('hex');
    }
    fs.writeFileSync(manifest, JSON.stringify(entries));

    uninstall(target);
    for (const file of files) assert.equal(read(path.normalize(file)), 'mine');
  });
});

describe('Codex rebuild', () => {
  function run(cli, ...args) {
    const result = spawnSync(process.execPath, [cli, ...args], { env: baseEnv, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return { code: result.status, text: result.stdout + result.stderr };
  }

  function previewFixture() {
    const dir = fs.realpathSync(newDir('preview'));
    for (const part of ['adapters', 'plugin']) {
      fs.cpSync(path.resolve(import.meta.dirname, '..', part), path.join(dir, part), { recursive: true });
    }
    return {
      dir,
      target: projectTarget(path.join(dir, 'dist/codex')),
      build() {
        const result = run(path.join(dir, 'adapters/codex/build.mjs'));
        assert.equal(result.code, 0, result.text);
      },
    };
  }

  test('preview rejects a symlinked dist before writing outside the project', () => {
    const { dir } = previewFixture();
    const dist = path.join(dir, 'dist');
    const outside = newDir('external');
    fs.symlinkSync(outside, dist);

    const result = run(path.join(dir, 'adapters/codex/build.mjs'));
    assert.deepEqual(fs.readdirSync(outside), []);
    assert.equal(fs.readlinkSync(dist), outside);
    assert.equal(result.code, 1, result.text);
  });

  test('repeating preview refreshes generated files and keeps local additions', () => {
    const { build, target } = previewFixture();
    build();
    const script = path.join(target.runtime, 'scripts/verify.mjs');
    const original = read(script);
    fs.writeFileSync(script, 'obsolete');
    const local = [path.dirname(target.rulesFile), target.runtime, path.join(target.skills, 'harness-testing')]
      .map((dir) => path.join(dir, 'mine.txt'));
    for (const file of local) fs.writeFileSync(file, 'mine');

    build();
    assert.equal(read(script), original);
    for (const file of local) assert.equal(read(file), 'mine');
    assert.equal(read(target.rulesFile).match(/harness:begin/g).length, 1);
  });

  for (const edited of [false, true]) {
    test(`preview ${edited ? 'keeps edited' : 'removes unchanged'} files no longer shipped`, () => {
      const { build, dir, target } = previewFixture();
      const files = [
        ['scripts', path.join(target.runtime, 'scripts')],
        ['skills/testing', path.join(target.skills, 'harness-testing')],
      ].map(([src, dest]) => [path.join(dir, 'plugin', src, 'old.md'), path.join(dest, 'old.md')]);
      for (const [source] of files) fs.writeFileSync(source, 'shipped\n');
      build();
      for (const [source, file] of files) {
        assert.equal(read(file), 'shipped\n');
        fs.unlinkSync(source);
        if (edited) fs.writeFileSync(file, 'local edit');
      }

      build();
      for (const [, file] of files) {
        if (edited) assert.equal(read(file), 'local edit');
        else assert.ok(!fs.existsSync(file), file);
      }
    });
  }

  const cli = path.resolve(import.meta.dirname, '../adapters/codex/build.mjs');
  for (const relative of ['.codex/harness/scripts/verify.mjs', '.agents/skills/harness-testing', '.codex/hooks.json', 'AGENTS.md']) {
    for (const action of ['status', 'install']) {
      test(`${action} rejects a symlink at ${relative}`, () => {
        const dir = newDir('project');
        install(projectTarget(dir));
        const link = path.join(dir, relative);
        const outside = path.join(newDir('external'), 'copy');
        fs.renameSync(link, outside);
        fs.symlinkSync(outside, link);
        const file = fs.statSync(outside).isDirectory() ? path.join(outside, 'SKILL.md') : outside;
        // Status must reject even a byte-identical copy. Install must not repair an external file.
        if (action === 'install') fs.writeFileSync(file, '{}');
        const before = read(file);
        const args = action === 'status' ? ['--status'] : [];
        const result = run(cli, ...args, '--project', dir);
        assert.equal(read(file), before);
        assert.equal(fs.readlinkSync(link), outside);
        assert.equal(result.code, 1, result.text);
      });
    }
  }

  test('reinstall preserves a local directory that replaced a retired runtime file', () => {
    const target = projectTarget(newDir('project'));
    install(target);
    const manifest = path.join(target.runtime, '.harness-files.json');
    const retired = path.join(target.runtime, 'scripts/retired.mjs');
    const hash = createHash('sha256').update('old script').digest('hex');
    fs.writeFileSync(manifest, JSON.stringify({ [retired]: hash }));
    fs.mkdirSync(retired);
    const local = path.join(retired, 'mine.txt');
    fs.writeFileSync(local, 'mine');

    install(target);
    assert.equal(read(local), 'mine');
    assert.ok(!Object.hasOwn(JSON.parse(read(manifest)), retired));
  });

  test('a matching manifest hash cannot authorize deletion outside the installation', () => {
    const dir = newDir('project');
    const target = projectTarget(dir);
    install(target);
    const manifest = path.join(target.runtime, '.harness-files.json');
    const outside = newDir('external');
    const scripts = path.join(target.runtime, 'scripts');
    fs.symlinkSync(outside, path.join(scripts, 'old'));
    const retired = path.join(scripts, 'retired.mjs');
    const files = [
      retired,
      path.join(outside, 'absolute'),
      `${scripts}/${path.relative(scripts, outside)}/relative`,
      path.join(scripts, 'old/link'),
    ];
    const hash = createHash('sha256').update('mine').digest('hex');
    for (const file of files) fs.writeFileSync(file, 'mine');
    fs.writeFileSync(manifest, JSON.stringify(Object.fromEntries(files.map((file) => [file, hash]))));

    const result = run(cli, '--project', dir);
    assert.equal(result.code, 0, result.text);
    assert.ok(!fs.existsSync(retired), retired);
    for (const name of ['absolute', 'relative', 'link']) assert.equal(read(path.join(outside, name)), 'mine');
  });
});
