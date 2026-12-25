// Run manually with a local Codex CLI: node tests/codex-smoke.mjs
// No model or login. The marketplace and the adapter both use a disposable profile.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const adapter = path.join(root, 'adapters/codex/build.mjs');
const profile = path.join(root, 'adapters/codex/profile.mjs');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-codex-smoke-'));
const env = { PATH: process.env.PATH, OPENSSL_CONF: process.env.OPENSSL_CONF, HOME: home, CODEX_HOME: path.join(home, '.codex'), TMPDIR: home };

function run(command, args, expected = 0) {
  const result = spawnSync(command, args, { cwd: home, env, encoding: 'utf8', timeout: 30000 });
  assert.ifError(result.error);
  assert.equal(result.status, expected, `${command} ${args.join(' ')} exited with ${result.status}`);
  return result.stdout;
}

try {
  fs.mkdirSync(env.CODEX_HOME);
  run('codex', ['plugin', 'marketplace', 'add', root, '--json']);
  run('codex', ['plugin', 'add', 'harness@harness', '--json']);
  const list = JSON.parse(run('codex', ['plugin', 'list', '-m', 'harness', '--json']));
  const plugin = list.installed.find((entry) => entry.pluginId === 'harness@harness');
  assert.equal(plugin?.installed, true);
  assert.equal(plugin.enabled, true);

  const missing = run(process.execPath, [adapter, '--status'], 1);
  assert.match(missing, /Роли: не установлено/);
  assert.ok(!fs.existsSync(path.join(env.CODEX_HOME, 'agents', 'harness-scout.toml')));
  run(process.execPath, [adapter, '--install']);
  run(process.execPath, [adapter, '--status']);
  run('codex', ['app-server', '--strict-config', '--print-startup-config']);
  const config = path.join(env.CODEX_HOME, 'config.toml');
  const original = fs.readFileSync(config, 'utf8');
  run(process.execPath, [profile, '--install', '--activate']);
  run(process.execPath, [profile, '--status', '--activate']);
  const active = fs.readFileSync(config, 'utf8');
  assert.match(active, /^default_permissions\s*=\s*["']harness-developer["']/m);
  run('codex', ['app-server', '--strict-config', '--print-startup-config']);
  run(process.execPath, [profile, '--uninstall']);
  assert.equal(fs.readFileSync(config, 'utf8'), original);
  console.log('Codex CLI accepted the plugin, adapter and active Harness Developer profile.');
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
