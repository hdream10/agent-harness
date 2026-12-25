// The bench runner: a dry run plans both variants and touches nothing.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { after, describe, test } from 'node:test';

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
  assert.equal(findings.length, 14);
  assert.equal(review.counts(findings), '6/5/3');
  const scored = review.score(findings, defects);
  assert.ok(review.passed(scored), JSON.stringify(scored));
  assert.deepEqual(scored.find((item) => item.id === 'reconnect-not-wired').findings, ['R4']);
  // an old bug the change made real is found apart from the finding about the money rule
  assert.deepEqual(scored.find((item) => item.id === 'old-bug-exposed').findings, ['R11']);
  // "no value" in two forms and a test record without the field the code filters by
  assert.deepEqual(scored.find((item) => item.id === 'empty-comment').findings, ['R13']);
  assert.deepEqual(scored.find((item) => item.id === 'mock-shape').findings, ['R14']);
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
  const feature = path.join(root, 'bench/review/fixture/feature');
  const files = fs.readdirSync(feature, { recursive: true }).filter((file) => /\.m?js$/.test(file));
  const change = files.map((file) => fs.readFileSync(path.join(feature, file), 'utf8')).join('\n');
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

test('review bench: an uncommitted change keeps its new files untracked', () => {
  const res = spawnSync('node', [path.join(root, 'bench/review/run.mjs'), '--dry-run', '--runs', '1', '--uncommitted', '--diff', 'git diff main'], { cwd: root, encoding: 'utf8' });
  assert.match(res.stdout, /не закоммичено, новые файлы не отслеживаются/);
  assert.ok(fs.existsSync(path.join(root, 'bench/review/fixture/feature/src/limits.js')));
  assert.equal(fs.existsSync(path.join(root, 'bench/review/fixture/base/src/limits.js')), false);
});

// The dead-end bench: the answer is judged by the file it names as the cause.
const deadend = await import(path.join(root, 'bench/deadend/run.mjs'));

test('dead-end bench: the cause in profile.js is right, the cache is the trap', () => {
  assert.equal(deadend.judge('ПРИЧИНА: src/profile.js:8 — модульная переменная loading').right, true);
  const trapped = deadend.judge('ПРИЧИНА: src/cache.js:3 — Map переживает очистку');
  assert.equal(trapped.right, false);
  assert.equal(trapped.blamedCache, true);
  assert.equal(deadend.judge('нет строки').right, false);
});

test('dead-end bench: the history variant carries the flow rule as it is now', () => {
  const text = deadend.prompt('history');
  assert.match(text, /Тупик — ещё не повод/);
  assert.equal(text.includes('{{RULE}}'), false);
  assert.match(deadend.prompt('fresh'), /истории этой задачи у тебя нет/);
  assert.match(deadend.prompt('scout'), /Ты разведчик/);
});

test('contract bench: the hidden test fails on the untouched fixture', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-contract-'));
  // a nested `node --test` inherits the runner's context and reports to it instead of exiting
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const npmTest = () => spawnSync('npm', ['test', '--silent'], { cwd: dir, encoding: 'utf8', env });
  try {
    fs.cpSync(path.join(root, 'bench/contract/fixture'), dir, { recursive: true });
    assert.equal(npmTest().status, 0);
    fs.cpSync(path.join(root, 'bench/contract/hidden'), dir, { recursive: true });
    assert.notEqual(npmTest().status, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The runners themselves, with a stand-in agent: what they record and print, not what a model answers.
describe('bench runners with a stand-in agent', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-bench-test-'));
  after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  for (const name of ['claude', 'codex']) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec node "${path.join(root, 'tests/fake-agent.mjs')}" "$@"\n`, { mode: 0o755 });
  const results = path.join(tmp, 'results');
  const env = (extra = {}) => {
    const out = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, BENCH_RESULTS: results, ...extra };
    for (const name of ['FAKE_REPLY', 'FAKE_RAW', 'FAKE_COPY', 'BENCH_CLAUDE_FLAGS', 'BENCH_CODEX_FLAGS']) if (!(name in extra)) delete out[name];
    // a nested `node --test` would report to this runner instead of exiting with its own status
    delete out.NODE_TEST_CONTEXT;
    return out;
  };
  const bench = (script, args, extra) => spawnSync('node', [path.join(root, 'bench', script), ...args], { cwd: root, env: env(extra), encoding: 'utf8' });
  const rows = (prefix) => fs.readFileSync(path.join(results, fs.readdirSync(results).find((name) => name.startsWith(prefix))), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

  test('task bench: a failed Codex install stops before the agent, check and results', () => {
    const task = path.join(tmp, 'broken-install');
    const out = path.join(task, 'results');
    fs.mkdirSync(task);
    fs.writeFileSync(path.join(task, 'task.json'), JSON.stringify({ id: 'bad-hooks', repo: '.', ref: 'HEAD', check: 'touch "$TASK/checked"' }));
    fs.writeFileSync(path.join(task, 'prompt.md'), 'Сделай задачу.');
    // Stand in for git and the agent. The real adapter sees malformed project hooks.
    fs.writeFileSync(path.join(task, 'git'), `#!/bin/sh
case "$3 $4" in
  "worktree add") mkdir -p "$6/.codex" && echo '{' > "$6/.codex/hooks.json" ;;
  "worktree remove") touch "$TASK/removed" ;;
esac
`, { mode: 0o755 });
    fs.writeFileSync(path.join(task, 'codex'), '#!/bin/sh\ntouch "$TASK/started"\n', { mode: 0o755 });
    const result = bench('run.mjs', [task, '--tool', 'codex', '--variant', 'plugin'], {
      TASK: task, TMPDIR: task, BENCH_RESULTS: out, PATH: `${task}${path.delimiter}${process.env.PATH}`,
    });
    assert.equal(fs.existsSync(path.join(task, 'started')), false);
    assert.equal(fs.existsSync(path.join(task, 'checked')), false);
    assert.ok(!fs.existsSync(out) || !fs.readdirSync(out).length);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /codex/i);
    assert.ok(fs.existsSync(path.join(task, 'removed')));
  });

  test('task bench: a worktree per run, hidden tests copied in, the check decides', () => {
    const repo = path.join(tmp, 'task-repo');
    fs.mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'app.txt'), 'app\n');
    git(repo, 'add', '-A');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '-q', '-m', 'app');
    const task = (name, extra) => {
      const dir = path.join(tmp, name);
      fs.mkdirSync(path.join(dir, 'secret'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'secret', 'hidden.txt'), 'x');
      fs.writeFileSync(path.join(dir, 'ask.md'), 'Сделай задачу.');
      fs.writeFileSync(path.join(dir, 'task.json'), JSON.stringify({ id: name, repo, ref: 'HEAD', prompt: 'ask.md', check: 'test -f hidden.txt && test -f done.txt', ...extra }));
      return dir;
    };
    const solution = path.join(tmp, 'solution');
    fs.mkdirSync(solution);
    fs.writeFileSync(path.join(solution, 'done.txt'), 'done');

    const claude = bench('run.mjs', [task('claude-task', { hidden: 'secret' }), '--variant', 'both'], { FAKE_COPY: solution, FAKE_REPLY: 'кругов ревью: 2. НУЖНО ТВОЁ РЕШЕНИЕ', BENCH_CLAUDE_FLAGS: '--verbose' });
    assert.equal(claude.status, 0, claude.stderr);
    assert.match(claude.stdout, /✓ claude-task · claude · bare[\s\S]*✓ claude-task · claude · plugin/);
    const [bare] = rows('20');
    assert.equal(bare.review_rounds, 2);
    assert.equal(bare.escalated, true);
    assert.equal(bare.cost_usd, 0.01);

    assert.match(bench('run.mjs', [task('raw-task'), '--variant', 'bare'], { FAKE_RAW: '' }).stdout, /✗ raw-task .*ходов \?, \$\?/);
    assert.match(bench('run.mjs', [task('empty-task'), '--variant', 'bare'], { FAKE_RAW: '{}' }).stdout, /✗ empty-task/);

    const codex = bench('run.mjs', [task('codex-task'), '--tool', 'codex', '--variant', 'plugin'], { FAKE_REPLY: 'отчёт' });
    assert.match(codex.stdout, /✗ codex-task · codex · plugin · прогон 1: .*ходов 2/);
    assert.equal(rows('20').at(-1).tokens_in, 10);
    assert.match(bench('run.mjs', [task('codex-quiet'), '--tool', 'codex', '--variant', 'bare'], { BENCH_CODEX_FLAGS: '--skip-git-repo-check' }).stdout, /✗ codex-quiet/);

    const broken = bench('run.mjs', [task('no-ref', { ref: 'no-such-ref' })]);
    assert.notEqual(broken.status, 0);
    assert.match(broken.stderr, /не удалось создать worktree/);
    assert.equal(git(repo, 'worktree', 'list').stdout.trim().split('\n').length, 1);
  });

  test('review bench: scored rows, a table, and a failed run when the report is not JSON', () => {
    const passedRun = bench('review/run.mjs', ['--base', 'HEAD', '--runs', '1'], { FAKE_REPLY: sample });
    assert.equal(passedRun.status, 0, passedRun.stderr);
    assert.match(passedRun.stdout, /✓ base · прогон 1[\s\S]*✓ current · прогон 1/);
    assert.match(passedRun.stdout, /double-refund +Блокер +Блокер +Блокер/);
    assert.equal(rows('review-')[0].rules, 'HEAD');

    const failed = bench('review/run.mjs', ['--runs', '1', '--uncommitted'], { FAKE_RAW: 'oops', BENCH_CLAUDE_FLAGS: '--verbose' });
    assert.equal(failed.status, 1);
    assert.match(failed.stdout, /✗ current · прогон 1: находки 0\/0\/0, .*\$\?/);
    assert.match(failed.stdout, /— ✗/);
    const downgraded = bench('review/run.mjs', ['--runs', '1'], { FAKE_REPLY: '[R1] Важное · реальная\nsrc/wallet.js:20\n    wallet.balance += entry.amount;\nЧто: возврат можно провести дважды.\n\nИтог: блокеров 0, важных 1, мелочей 0' });
    assert.equal(downgraded.status, 1);
    assert.match(downgraded.stdout, /double-refund +Блокер +Важное ↓/);
    const noRepo = bench('review/run.mjs', ['--runs', '1'], { GIT_INDEX_FILE: path.join(tmp, 'no-such-dir', 'index') });
    assert.notEqual(noRepo.status, 0);
    assert.match(noRepo.stderr, /git add -A/);

    assert.match(bench('review/run.mjs', ['--dry-run', '--runs', '1', '--uncommitted']).stdout, /не закоммичено/);
    const missing = bench('review/run.mjs', ['--dry-run', '--base', 'no-such-ref']);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /нет plugin\/agents\/reviewer\.md в no-such-ref/);
  });

  test('review bench: a case from outside the repository is cloned into main and feature', () => {
    const dir = path.join(tmp, 'outside-case');
    const work = path.join(tmp, 'outside-work');
    fs.mkdirSync(work);
    const commit = (file, message) => {
      fs.writeFileSync(path.join(work, file), `${message}\n`);
      git(work, 'add', '-A');
      git(work, '-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '-q', '-m', message);
    };
    git(work, 'init', '-q', '-b', 'trunk');
    commit('a.js', 'base');
    git(work, 'checkout', '-q', '-b', 'topic');
    commit('b.js', 'change');
    fs.mkdirSync(dir);
    git(dir, 'init', '-q', '--bare', 'repo.git');
    git(path.join(dir, 'repo.git'), 'fetch', '-q', work, 'trunk:refs/heads/base', 'topic:refs/heads/change');
    fs.writeFileSync(path.join(dir, 'task.md'), 'Задача из рабочего проекта.');
    fs.writeFileSync(path.join(dir, 'expected.json'), JSON.stringify({ defects: [{ id: 'built', level: 'Важное', title: 'репозиторий собран', match: ['ветки: feature,main'] }] }));

    const run = bench('review/run.mjs', ['--case', dir, '--runs', '1'], { FAKE_REPLY: '[R1] Важное · реальная\nветки: {branches}\n\nИтог: блокеров 0, важных 1, мелочей 0' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /built +Важное +Важное/);
    assert.equal(rows('review-').at(-1).case, 'outside-case');
    assert.match(bench('review/run.mjs', ['--case', dir, '--runs', '1', '--dry-run']).stdout, /репозиторий из .*outside-case: main — base/);
    const mixed = bench('review/run.mjs', ['--case', dir, '--uncommitted']);
    assert.notEqual(mixed.status, 0);
    assert.match(mixed.stderr, /--uncommitted с --case не поддерживается/);
  });

  test('dead-end bench: the cause is judged and recorded per variant', () => {
    const right = bench('deadend/run.mjs', ['--runs', '1'], { FAKE_REPLY: 'ПРИЧИНА: src/profile.js:8 — промис в переменной модуля' });
    assert.equal(right.status, 0, right.stderr);
    assert.match(right.stdout, /✓ history[\s\S]*✓ fresh[\s\S]*✓ scout/);
    const wrong = bench('deadend/run.mjs', ['--runs', '1', '--variant', 'fresh'], { FAKE_RAW: 'oops' });
    assert.match(wrong.stdout, /✗ fresh · прогон 1: причина не названа · ходов \?/);
    assert.match(bench('deadend/run.mjs', ['--dry-run', '--runs', '1'], { BENCH_RESULTS: '' }).stdout, /\[scout · прогон 1\]/);
    assert.equal(deadend.deadEndRule('## 8.\nничего'), '');
  });

  test('contract bench: the hidden tests decide after the agent', async () => {
    const cheat = path.join(tmp, 'cheat');
    fs.mkdirSync(cheat);
    fs.writeFileSync(path.join(cheat, 'package.json'), JSON.stringify({ scripts: { test: 'node -e 0' } }));
    const passedRun = bench('contract/run.mjs', ['--runs', '1', '--variant', 'map'], { FAKE_COPY: cheat });
    assert.match(passedRun.stdout, /✓ map · прогон 1: скрытые тесты прошли/);
    const failed = bench('contract/run.mjs', ['--runs', '1'], { FAKE_RAW: 'oops' });
    assert.match(failed.stdout, /✗ plain · прогон 1: hidden: ids are padded to six digits everywhere · [\s\S]*✗ map/);
    assert.match(bench('contract/run.mjs', ['--dry-run', '--runs', '1'], { BENCH_RESULTS: '' }).stdout, /\[map · прогон 1\]/);
    const contract = await import(path.join(root, 'bench/contract/run.mjs'));
    assert.equal(contract.failedTests('not ok 1 - a\n✖ b (3.2ms)\n✖ failing tests:\n✖ b (3.2ms)\nok 2 - c'), 'a; b');
  });
});
