// The bench runner: a dry run plans both variants and touches nothing.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const run = (...args) => spawnSync('node', [path.join(root, 'bench/run.mjs'), ...args], { cwd: root, encoding: 'utf8' });

test('dry run prints the plan for the bare and the plugin variant', () => {
  const before = fs.readdirSync(path.join(root, 'bench/results'));
  const res = run('bench/tasks/_template', '--dry-run');
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /claude · bare/);
  assert.match(res.stdout, /claude · plugin[\s\S]*--plugin-dir/);
  assert.deepEqual(fs.readdirSync(path.join(root, 'bench/results')), before);
});

test('codex plugin variant lays the harness into the worktree first', () => {
  const res = run('bench/tasks/_template', '--dry-run', '--tool', 'codex', '--variant', 'plugin');
  assert.match(res.stdout, /build\.mjs --project[\s\S]*codex exec -C/);
});

test('a missing task is an explicit error', () => {
  assert.equal(run('bench/tasks/none').status, 2);
});
