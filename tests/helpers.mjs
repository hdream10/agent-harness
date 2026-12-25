// Test helpers: throwaway git repositories wired to the harness hooks.
// Everything lives under one temp root; the user's real git config is never read or written.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { copyGitHooks } from '../plugin/scripts/install.mjs';

export const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-test-'));
export const hooksDir = path.join(tmpRoot, 'git-hooks');
const fakeHome = path.join(tmpRoot, 'home');
fs.mkdirSync(fakeHome);
const globalConfig = path.join(fakeHome, 'gitconfig');
fs.writeFileSync(globalConfig, '');
copyGitHooks(hooksDir);

// Guards also launch Git in-process. Permit only local transports in every fixture.
process.env.GIT_ALLOW_PROTOCOL = 'file';
export const baseEnv = {
  ...process.env,
  HOME: fakeHome,
  GIT_CONFIG_GLOBAL: globalConfig,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
};
// The tests act as a person at a terminal: markers of an agent session change what the hooks allow.
export const agentMarkers = ['AI_AGENT', 'CLAUDECODE', 'CODEX_SANDBOX', 'CODEX_THREAD_ID'];
for (const name of ['HARNESS_ALLOW', 'CLAUDE_CODE_SESSION_ID', ...agentMarkers]) delete baseEnv[name];
// The usage journal must not read the real sessions of whoever runs the tests.
for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'HARNESS_HOME']) delete baseEnv[name];
baseEnv.HARNESS_JOURNAL = 'off';
// The tests start hundreds of short commands: each one waiting for the machine to be idle would
// make the result depend on what else runs here. The queue has its own tests.
baseEnv.HARNESS_QUEUE = 'off';
delete baseEnv.HARNESS_QUEUE_WAIT;
// verify runs these tests as a queued command, on a share of the cores. What the tests start must
// not depend on that: it gets the machine as it is.
delete baseEnv.HARNESS_CORES;
baseEnv.NODE_OPTIONS = (baseEnv.NODE_OPTIONS || '').replace(/\s*--require "[^"]*cores\.cjs"/g, '').trim();
// The cores of the machine; `os` inside the tests may show the share only.
export const realCores = Number(spawnSync('node', ['-p', 'os.cpus().length'], { env: baseEnv, encoding: 'utf8' }).stdout);
// The test repositories live in the temp directory, where the hooks would otherwise stand aside.
baseEnv.HARNESS_HOOKS_IN_TEMP = '1';
process.env.HARNESS_HOOKS_IN_TEMP = '1';
// In-process calls (guard, installer helpers) must see the same isolated git config.
Object.assign(process.env, { HOME: fakeHome, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' });
delete process.env.HARNESS_ALLOW;
delete process.env.HARNESS_HOME;
export const home = fakeHome;

// configure() points Git at tmpRoot/git-hooks. Only guard tests that expect an active
// installation should see the same copy via HARNESS_HOME.
export function useGuardHooks(t) {
  process.env.HARNESS_HOME = tmpRoot;
  t.after(() => { delete process.env.HARNESS_HOME; });
}

export function cleanup() {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

export function git(cwd, args, env = {}) {
  const res = spawnSync('git', args, { cwd, env: { ...baseEnv, ...env }, encoding: 'utf8' });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, out: `${res.stdout}${res.stderr}` };
}

function mustGit(cwd, args, env) {
  const res = git(cwd, args, env);
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed:\n${res.out}`);
  return res;
}

let counter = 0;

export function newDir(prefix = 'dir') {
  counter += 1;
  const dir = path.join(tmpRoot, `${prefix}-${counter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function configure(repo, { hooks = true } = {}) {
  mustGit(repo, ['config', 'user.email', 'dev@example.com']);
  mustGit(repo, ['config', 'user.name', 'Dev']);
  mustGit(repo, ['config', 'commit.gpgsign', 'false']);
  if (hooks) mustGit(repo, ['config', 'core.hooksPath', hooksDir]);
}

// A repository with one commit on `main` and the harness hooks active.
export function newRepo(options = {}) {
  const repo = newDir('repo');
  mustGit(repo, ['init', '-q', '-b', 'main']);
  configure(repo, options);
  write(repo, 'README.md', '# sample\n');
  mustGit(repo, ['add', '-A']);
  mustGit(repo, ['commit', '-q', '-m', 'chore: init']);
  return repo;
}

// A bare "server" with the given default branch plus a clone of it with hooks active.
export function newRemotePair(defaultBranch = 'main') {
  const seed = newDir('seed');
  mustGit(seed, ['init', '-q', '-b', defaultBranch]);
  configure(seed, { hooks: false });
  write(seed, 'README.md', '# sample\n');
  mustGit(seed, ['add', '-A']);
  mustGit(seed, ['commit', '-q', '-m', 'chore: init']);
  const remote = newDir('remote');
  mustGit(tmpRoot, ['clone', '-q', '--bare', seed, remote]);
  const repo = newDir('clone');
  mustGit(tmpRoot, ['clone', '-q', remote, repo]);
  configure(repo);
  // A URL, as a real server has: a plain directory is local and is not guarded.
  const url = pathToFileURL(remote).href;
  mustGit(repo, ['remote', 'set-url', 'origin', url]);
  return { repo, remote, url };
}

export function write(repo, file, content) {
  const target = path.join(repo, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

export function remove(repo, file) {
  fs.rmSync(path.join(repo, file));
}

// Stage everything and commit; returns the git result without throwing.
export function commit(repo, message = 'feat: change', env = {}) {
  mustGit(repo, ['add', '-A']);
  return git(repo, ['commit', '-q', '-m', message], env);
}

export function commitOk(repo, message, env) {
  const res = commit(repo, message, env);
  if (res.status !== 0) throw new Error(`setup commit failed:\n${res.out}`);
  return res;
}

// Twenty numbered lines on `main`; `feature` rewrites line 10, then `main` moves on with
// `upstream` (an edit to its lines). The feature is rebased onto it in the given session,
// and a conflict is resolved by keeping both edits of line 10.
export function rebaseFeature(env, upstream, repoOptions) {
  const repo = newRepo(repoOptions);
  const lines = Array.from({ length: 20 }, (_, i) => `${i + 1}`);
  const text = (edit) => `${lines.map((line, i) => edit[i + 1] ?? line).join('\n')}\n`;
  write(repo, 'f.txt', text({}));
  commitOk(repo, 'chore: lines');
  git(repo, ['checkout', '-q', '-b', 'feature']);
  write(repo, 'f.txt', text({ 10: 'ten' }));
  commitOk(repo, 'feat: ten');
  git(repo, ['checkout', '-q', 'main']);
  write(repo, 'f.txt', text(upstream));
  commitOk(repo, 'feat: upstream');
  git(repo, ['checkout', '-q', 'feature']);
  const res = git(repo, ['rebase', 'main'], env);
  if (res.status === 0) return res;
  write(repo, 'f.txt', text({ ...upstream, 10: `ten ${upstream[10]}` }));
  git(repo, ['add', '-A']);
  return git(repo, ['rebase', '--continue'], { ...env, GIT_EDITOR: 'true' });
}
