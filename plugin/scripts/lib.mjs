// Shared helpers for the agent-side hooks and scripts. Node >= 18, no dependencies.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PATTERNS_DIR = path.join(PLUGIN_ROOT, 'git-hooks', 'patterns');

export function readStdinJson() {
  try {
    return JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  } catch {
    return {};
  }
}

// Trimmed stdout of a git command, or null when it fails.
export function gitOut(args, cwd) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return res.status === 0 ? res.stdout.trim() : null;
}

export function repoInfo(cwd) {
  const out = gitOut(['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'], cwd);
  if (!out) return null;
  const [top, gitDir, common] = out.split('\n');
  return { top, gitDir, commonDir: path.resolve(cwd, common) };
}

export function loadPatterns(name) {
  return fs
    .readFileSync(path.join(PATTERNS_DIR, name), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
}

// Rules a human switched off for this repository: git config --add harness.allow <rule>
export function allowedRules(cwd) {
  const out = gitOut(['config', '--get-all', 'harness.allow'], cwd) || '';
  return new Set(out.split(/[\s,]+/).filter(Boolean));
}

export function isAllowed(rule, cwd) {
  const rules = allowedRules(cwd);
  return rules.has('all') || rules.has(rule);
}

function globToRegExp(glob) {
  const body = glob.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${body}$`);
}

// Same semantics as the shell `case` in git-hooks/checks/lib.sh: "*" also matches "/".
export function protectedMatcher(cwd) {
  const extra = (gitOut(['config', '--get-all', 'harness.protected'], cwd) || '').split('\n').filter(Boolean);
  const globs = [...loadPatterns('protected-paths.txt'), ...extra];
  const deny = globs.filter((glob) => !glob.startsWith('!')).map(globToRegExp);
  const except = globs.filter((glob) => glob.startsWith('!')).map((glob) => globToRegExp(glob.slice(1)));
  return (relPath) => !except.some((re) => re.test(relPath)) && deny.some((re) => re.test(relPath));
}

// Files of a plan a plan reviewer has to see: the layout of OpenSpec, and what the
// repository names itself: git config --add harness.plans '<glob>'
export function planMatcher(cwd) {
  const extra = (gitOut(['config', '--get-all', 'harness.plans'], cwd) || '').split('\n').filter(Boolean);
  const globs = ['openspec/changes/*', '*/openspec/changes/*', ...extra].map(globToRegExp);
  return (relPath) => globs.some((re) => re.test(relPath));
}

// The commit-message patterns, as the git hook applies them: to a line from its start.
export function aiSignatureRegexes() {
  return loadPatterns('ai-signature.txt').map((pattern) => new RegExp(pattern, 'i'));
}

export function depsFile(cwd) {
  const info = repoInfo(cwd);
  return info ? path.join(info.commonDir, 'harness', 'deps') : null;
}

export function depHasReason(name, file) {
  if (!file || !fs.existsSync(file)) return false;
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .some((line) => {
      const sep = line.indexOf(':');
      if (sep === -1) return false;
      return line.slice(0, sep).trim() === name && line.slice(sep + 1).replace(/\s/g, '').length >= 10;
    });
}

// Texts and pictures. A .txt is not one of them: requirements.txt, CMakeLists.txt and lists of
// patterns are read by the build and by the checks.
const DOC_FILE = /\.(md|mdx|rst|adoc|png|jpe?g|gif|svg|webp)$/i;

function gitList(args, cwd, input) {
  const res = spawnSync('git', args, { cwd, input, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return res.status === 0 ? res.stdout.split(args.includes('-z') ? '\0' : '\n').filter(Boolean) : [];
}

// Fingerprint of the working tree content: every tracked and untracked (not ignored) file
// with its blob id. It does not depend on what is staged or committed, so committing an
// already verified state keeps the fingerprint.
// `code` is the same fingerprint without the documents: the checks are stamped by it, so an
// edit of a document alone does not ask for them again.
export function repoState(cwd) {
  const info = repoInfo(cwd);
  if (!info) return null;
  const head = gitOut(['rev-parse', '-q', '--verify', 'HEAD'], cwd) || 'none';
  const blobs = new Map();
  for (const record of gitList(['ls-files', '-s', '-z'], info.top)) {
    const tab = record.indexOf('\t');
    blobs.set(record.slice(tab + 1), record.slice(0, tab).split(' ')[1]);
  }
  const untracked = gitList(['ls-files', '--others', '--exclude-standard', '-z'], info.top);
  const onDisk = [];
  for (const file of [...gitList(['diff', '--name-only', '-z'], info.top), ...untracked]) {
    let isFile = false;
    try {
      isFile = fs.statSync(path.join(info.top, file)).isFile();
    } catch {
      // deleted in the working tree
    }
    if (isFile && !file.includes('\n')) onDisk.push(file);
    else blobs.delete(file);
  }
  if (onDisk.length) {
    const ids = gitList(['hash-object', '--stdin-paths'], info.top, `${onDisk.join('\n')}\n`);
    onDisk.forEach((file, index) => blobs.set(file, ids[index] || 'unreadable'));
  }
  const hash = crypto.createHash('sha256');
  const code = crypto.createHash('sha256');
  for (const file of [...blobs.keys()].sort()) {
    const entry = `${file}\0${blobs.get(file)}\n`;
    hash.update(entry);
    if (!DOC_FILE.test(file)) code.update(entry);
  }
  return { ...info, head, hash: hash.digest('hex'), code: code.digest('hex'), untracked };
}

// HEAD's log: the entries that make a commit here (a pull that rebases picks them too, a
// merge that is not a fast-forward makes one) and the entry a rebase starts with. The
// address of a remote may stand in such an entry, colons and all.
const MADE_HERE = /^(commit|cherry-pick|revert|am\b|(rebase|pull)\b[^(]*\((pick|reword|edit|squash|fixup|continue)\)|(merge|pull)\b.*: Merge made)/;
const REBASE_BASE = /^(rebase|pull)\b[^(]*(\(start\))?: checkout /;

// Files that differ between the commit `since` and the working tree, untracked included.
// What the session itself changed: uncommitted work and the commits made after `from`
// (ms). Commits that arrived with a branch update - a fast-forward, a merge of the fresh
// default branch - are older than the session and are not its work. Nor is what a rebase
// put the branch onto, however fresh: HEAD's own log names every such base. Guessing by
// the remote branches would not do: a pushed branch stacked on this one holds its commits.
// A base the session committed itself (a fixup squashed into its own commits) is its work.
// Without `from` everything between `since` and the working tree counts.
// `written`: only the commits written after `from`. A rebase gives every commit of the
// branch a fresh date, and the author's date alone tells an old commit that was moved.
export function changedSince(state, since, cwd, from, written = false) {
  if (!since || since === 'none') return [...state.untracked];
  if (!Number.isFinite(from)) return [...new Set([...gitList(['diff', '--name-only', '-z', since], cwd), ...state.untracked])];
  const uncommitted = gitList(['diff', '--name-only', '-z', 'HEAD'], cwd);
  const at = Math.floor(from / 1000);
  const moves = gitList(['reflog', 'show', '--date=unix', '--format=%H %gd %gs', 'HEAD'], cwd).map((entry) => /^(\S+) \S+@\{(\d+)\} (.*)$/.exec(entry)).filter(Boolean);
  const made = new Set(moves.filter(([, , time, action]) => Number(time) >= at && MADE_HERE.test(action)).map(([, hash]) => hash));
  const bases = moves.filter(([, hash, , action]) => REBASE_BASE.test(action) && !made.has(hash)).map(([, hash]) => hash);
  const commits = gitList(['log', '--no-merges', '--format=%H %at', `--since=@${at}`, `${since}..HEAD`, '--not', ...new Set(bases)], cwd)
    .map((line) => line.split(' '))
    .filter(([, authored]) => !written || Number(authored) >= at)
    .map(([hash]) => hash);
  const own = commits.length ? gitList(['log', '--no-walk', '--name-only', '--format=', '-z', ...commits], cwd) : [];
  return [...new Set([...uncommitted, ...own, ...state.untracked])];
}

export function onlyDocs(files) {
  return files.length > 0 && files.every((file) => DOC_FILE.test(file));
}

// Folders for the state the hooks and verify keep between calls: `.git/harness` first.
// A sandbox may keep `.git` read-only (Codex workspace-write does), so each repository
// also has a folder in the temp dir. `/tmp` goes before os.tmpdir(): a sandboxed command
// and the hook that reads its result may be given different TMPDIR values.
export function stateDirs(state) {
  const key = crypto.createHash('sha256').update(state.gitDir).digest('hex').slice(0, 16);
  /* node:coverage ignore next 2 */ // another platform: no getuid and no /tmp on Windows
  const user = typeof process.getuid === 'function' ? process.getuid() : 'user';
  const roots = process.platform === 'win32' ? [os.tmpdir()] : ['/tmp', os.tmpdir()];
  return [path.join(state.gitDir, 'harness'), ...[...new Set(roots)].map((root) => path.join(root, `harness-${user}`, key))];
}

// The folder in the temp dir that every session of this user can write, a sandboxed one too.
/* node:coverage ignore next 2 */ // another platform: no getuid and no /tmp on Windows
const TMP_USER = typeof process.getuid === 'function' ? process.getuid() : 'user';
const TMP_ROOT = process.platform === 'win32' ? os.tmpdir() : '/tmp';
export const sharedTmp = () => path.join(TMP_ROOT, `harness-${TMP_USER}`);

// When this machine was started. A record older than that speaks of processes that are gone:
// their ids belong to somebody else now. A sandbox may not let the system say it: then the time
// is not known (0), and no record is too old.
export function bootTime(uptime = os.uptime) {
  try {
    return Date.now() - uptime() * 1000;
  } catch {
    return 0;
  }
}

// Whether this state of the code has the stamp of a verify that passed, and no later mark of one
// that failed. A failed run that cannot remove the stamp (a sandbox keeps .git closed) leaves the
// mark where it can write: `verify.failed`, a line "<code> <time>" for each of the last states
// that failed. With `plan` the stamp must be for these very commands of the check.
export function stamped(state, plan) {
  const files = (name) =>
    stateDirs(state).flatMap((dir) => {
      const file = path.join(dir, name);
      try {
        return [{ lines: fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => line.split(' ')), at: fs.statSync(file).mtimeMs }];
      } catch {
        return [];
      }
    });
  const passed = files('verified').filter(({ lines: [[code, steps]] }) => code === state.code && (!plan || steps === plan));
  const failed = files('verify.failed').flatMap((file) => file.lines).filter(([code]) => code === state.code);
  return Math.max(0, ...passed.map((file) => file.at)) > Math.max(0, ...failed.map(([, at]) => Number(at)));
}

// Marks this state as one that failed its verify; the marks of the last states are kept.
export function markFailed(state) {
  const dir = harnessDir(state);
  if (!dir) return;
  const file = path.join(dir, 'verify.failed');
  const kept = (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n') : []).filter((line) => line && !line.startsWith(`${state.code} `));
  fs.writeFileSync(file, [...kept.slice(-49), `${state.code} ${Date.now()}`, ''].join('\n'));
}

// The first state folder this process can really write to, or null.
export function harnessDir(state) {
  for (const dir of stateDirs(state)) {
    const probe = path.join(dir, `.probe-${process.pid}`);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(probe, '');
      fs.rmSync(probe);
      return dir;
    } catch {
      // read-only here: try the next one
    }
  }
  return null;
}

// Contents of a state file from every folder that has it.
export function readState(state, name) {
  return stateDirs(state)
    .map((dir) => path.join(dir, name))
    .filter((file) => fs.existsSync(file))
    .map((file) => fs.readFileSync(file, 'utf8'));
}

// The name a session keeps its state under.
export const sessionKey = (id) => `session-${String(id || '').replace(/[^A-Za-z0-9_-]/g, '_')}`;

// What the tree was like when the session first met it: the stop hook counts from here.
// Returns the folder of the state, or null when there is nowhere to keep it.
export function markStart(state, session) {
  const dir = harnessDir(state);
  /* node:coverage ignore next */ // no state folder is writable: the system refuses, a test cannot arrange it
  if (!dir) return null;
  const file = path.join(dir, `${sessionKey(session)}.json`);
  if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify({ head: state.head, hash: state.hash, at: Date.now() }));
  return dir;
}

// The repositories a session edits: the guard notes each on the first edit there, before the
// edit is made, whatever folder the session or its subagent runs in. The stop hook then looks
// at every one, not only at the folder it is called in: a lead sits in one worktree while the
// code is written in another. The list lives where a sandboxed session can write as well.
const treesFile = (session, env) => path.join(env.HARNESS_HOME || sharedTmp(), 'trees', sessionKey(session));
const MONTH = 30 * 24 * 3600 * 1000;

export function sessionTrees(session, env = process.env) {
  try {
    return fs.readFileSync(treesFile(session, env), 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

function rememberTree(session, top, env) {
  const list = treesFile(session, env);
  const dir = path.dirname(list);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.appendFileSync(list, `${top}\n`);
  for (const name of fs.readdirSync(dir)) {
    if (fs.statSync(path.join(dir, name)).mtimeMs < Date.now() - MONTH) fs.rmSync(path.join(dir, name));
  }
}

// The closest folder up the tree that holds `.git`: a repository, its worktree, a submodule.
// A worktree may lie inside the repository it belongs to, so the path alone does not tell.
function nearestRepo(dir) {
  let at = dir;
  while (!fs.existsSync(path.join(at, '.git')) && path.dirname(at) !== at) at = path.dirname(at);
  return fs.existsSync(path.join(at, '.git')) ? at : null;
}

// A throwaway repository, as the git hooks see it: `.git` in the temp directory and no remote.
// An agent's scratch repository is not work to be checked. HARNESS_HOOKS_IN_TEMP=1 keeps it.
function throwaway(top, env) {
  if (env.HARNESS_HOOKS_IN_TEMP === '1' || gitOut(['remote'], top)) return false;
  const real = (dir) => {
    try {
      return fs.realpathSync(dir);
    } catch {
      return null;
    }
  };
  const git = real(repoInfo(top).commonDir);
  // The temp directory of the system and `/tmp` as well: an agent is given a scratch folder there.
  return [os.tmpdir(), '/tmp'].map(real).some((tmp) => tmp && `${git}${path.sep}`.startsWith(`${tmp}${path.sep}`));
}

export function noteTrees(session, cwd, files, env = process.env) {
  if (!session || !files.length) return;
  try {
    const known = sessionTrees(session, env);
    for (const file of files) {
      let dir = path.dirname(path.resolve(cwd, file));
      while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
      const near = nearestRepo(dir);
      if (!near || known.includes(near)) continue;
      const top = repoInfo(near)?.top;
      if (!top || known.includes(top) || throwaway(top, env) || !markStart(repoState(top), session)) continue;
      rememberTree(session, top, env);
      known.push(top);
    }
  } catch {
    // the list is a convenience of the stop hook: an edit never waits for it
  }
}

// Resolves symlinks for a path that may not exist yet (git reports real paths).
export function realPath(file) {
  const missing = [];
  let current = file;
  while (!fs.existsSync(current) && path.dirname(current) !== current) {
    missing.unshift(path.basename(current));
    current = path.dirname(current);
  }
  return path.join(fs.realpathSync(current), ...missing);
}

// The files the tools of a session wrote after a reviewer was last started or asked to go
// on: the guard empties the list at that moment and adds every file edited since. No list -
// the guard saw no reviewer start (Codex, a session after a restart of the machine). What a
// branch update brought is nobody's edit; in a repository first edited after the review the
// files the tools edited count like anywhere else.
const editedFile = (session, env) => `${treesFile(session, env)}.edited`;

export function markReviewed(session, env = process.env) {
  if (!session) return;
  try {
    fs.mkdirSync(path.dirname(editedFile(session, env)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(editedFile(session, env), '');
  } catch {
    // nowhere to keep the list: one start of the reviewer covers the session, as before
  }
}

export function noteEdits(session, cwd, files, env = process.env) {
  try {
    if (session && files.length && fs.existsSync(editedFile(session, env))) fs.appendFileSync(editedFile(session, env), files.map((file) => `${realPath(path.resolve(cwd, file))}\n`).join(''));
  } catch {
    // an edit never waits for the list
  }
}

export function editedSince(session, env = process.env) {
  try {
    return new Set(fs.readFileSync(editedFile(session, env), 'utf8').split('\n').filter(Boolean));
  } catch {
    return null;
  }
}

// Whether a message of the session goes to a reviewer it started: by the name the session gave
// the agent or by the id the start returned, as the record of the session (Claude Code) has them.
export function reviewerAsked(to, transcript) {
  const name = String(to || '').replace(/ \[[^\]]*\]$/, '');
  if (!name) return false;
  const parse = (line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  };
  let lines;
  try {
    lines = fs.readFileSync(String(transcript), 'utf8').split('\n');
  } catch {
    return false;
  }
  const calls = lines
    .filter((line) => line.includes('"subagent_type":"harness:reviewer"'))
    .flatMap((line) => parse(line)?.message?.content ?? [])
    .filter((part) => part?.type === 'tool_use' && part.input?.subagent_type === 'harness:reviewer');
  if (calls.some((call) => call.input.name === name)) return true;
  const started = lines.filter((line) => line.includes(`"agentId":${JSON.stringify(name)}`)).map((line) => parse(line)?.message?.content?.[0]?.tool_use_id);
  return calls.some((call) => started.includes(call.id));
}

// Whether a process with this id is running. A broken or empty id is nobody's.
export function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// A verify that is running right now at the root of this repository: a mark of its own for
// every run, `verify.running.<pid>`, in the state folders. A mark left by a process that is
// gone, or made before the machine was started, says nothing.
export function verifyRunning(state) {
  const started = bootTime() - 1000;
  return stateDirs(state).some((dir) => {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      // no such folder
    }
    return names.some((name) => {
      const pid = /^verify\.running\.(\d+)$/.exec(name)?.[1];
      return pid && alive(Number(pid)) && fs.statSync(path.join(dir, name), { throwIfNoEntry: false })?.mtimeMs >= started;
    });
  });
}

export function verifyCommand() {
  return `node "${path.join(PLUGIN_ROOT, 'scripts', 'verify.mjs')}"`;
}
