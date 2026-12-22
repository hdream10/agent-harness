// The Codex adapter: generated files are complete, valid and leave the user's own config intact.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { cleanup, newDir } from './helpers.mjs';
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

  test('hooks point at the runtime, speak codex and cover apply_patch', () => {
    const hooks = JSON.parse(read(target.hooksFile)).hooks;
    assert.deepEqual(Object.keys(hooks).sort(), ['PreToolUse', 'SessionStart', 'Stop']);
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
    assert.equal(hooks.hooks.Stop.length, 2);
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
