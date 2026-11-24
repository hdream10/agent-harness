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

// The review bench: a reviewer must keep catching the seeded defects after a change to the review rules.
const review = await import(path.join(root, 'bench/review/score.mjs'));
const { defects } = JSON.parse(fs.readFileSync(path.join(root, 'bench/review/expected.json'), 'utf8'));
const sample = fs.readFileSync(path.join(root, 'bench/review/sample-report.md'), 'utf8');

test('review bench: a real report passes and every seeded defect is matched', () => {
  const findings = review.parseFindings(sample);
  assert.equal(findings.length, 11);
  assert.equal(review.counts(findings), '5/3/3');
  const scored = review.score(findings, defects);
  assert.ok(review.passed(scored), JSON.stringify(scored));
  assert.deepEqual(scored.find((item) => item.id === 'reconnect-not-wired').findings, ['R4']);
  // an old bug the change made real is found apart from the finding about the money rule
  assert.deepEqual(scored.find((item) => item.id === 'old-bug-exposed').findings, ['R11']);
  // seeded minor defects only show where they landed
  assert.equal(scored.find((item) => item.id === 'redundant-guard').status, 'info');
});

test('review bench: a missed or downgraded blocker fails the run', () => {
  const findings = review.parseFindings(sample);
  const withoutStuck = findings.filter((finding) => finding.id !== 'R3');
  assert.equal(review.score(withoutStuck, defects).find((item) => item.id === 'reconnect-stuck').status, 'missed');
  const downgraded = findings.map((finding) => (finding.id === 'R6' ? { ...finding, level: 'Мелочь' } : finding));
  const scored = review.score(downgraded, defects);
  assert.equal(scored.find((item) => item.id === 'money-rule').status, 'underrated');
  assert.equal(review.passed(scored), false);
});

test('review bench: every defect points at code that is really in the change', () => {
  const change = ['wallet.js', 'session.js'].map((file) => fs.readFileSync(path.join(root, 'bench/review/fixture/feature/src', file), 'utf8')).join('\n');
  for (const defect of defects.filter((item) => item.id !== 'reconnect-not-wired')) {
    assert.ok(defect.match.some((source) => new RegExp(source).test(change)), `${defect.id} matches nothing in the fixture`);
  }
});

test('review bench: a dry run plans both rule versions and calls nothing', () => {
  const before = fs.readdirSync(path.join(root, 'bench/results'));
  const res = spawnSync('node', [path.join(root, 'bench/review/run.mjs'), '--dry-run', '--base', 'HEAD', '--runs', '1'], { cwd: root, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /base · прогон 1\] правила: коммит HEAD/);
  assert.match(res.stdout, /current · прогон 1\] правила: рабочая копия/);
  assert.match(res.stdout, /--disable-slash-commands --tools Bash,Read,Grep,Glob/);
  assert.match(res.stdout, /--model opus/);
  assert.deepEqual(fs.readdirSync(path.join(root, 'bench/results')), before);
});
