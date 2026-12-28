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

// Within a hook, callers that already resolved a directory can pass its repoInfo.
const resolveRepo = (repo) => typeof repo === 'string' ? repoInfo(repo) : repo;

const readPatterns = (name) => fs.readFileSync(path.join(PATTERNS_DIR, name), 'utf8');

const patternLines = (text) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));

export function loadPatterns(name) {
  return patternLines(readPatterns(name));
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

// Whether a path belongs to a part of protected-paths.txt: 'gates' (CI, quality checks, deploy)
// or 'secrets'. The same rules as harness_check_protected in git-hooks/checks/lib.sh: "*" also
// matches "/", the globs of harness.protected are gates, the exceptions work for both parts, a
// path that is in both is a secret.
export function protectedMatcher(cwd, section) {
  const extra = (gitOut(['config', '--get-all', 'harness.protected'], cwd) || '').split('\n').filter(Boolean);
  const [gates, secrets = []] = readPatterns('protected-paths.txt').split(/^# \[secrets\]$/m).map(patternLines);
  const matcher = (globs) => {
    const patterns = globs.map(globToRegExp);
    return (relPath) => patterns.some((re) => re.test(relPath));
  };
  const named = (globs) => matcher(globs.filter((glob) => !glob.startsWith('!')));
  const isExcepted = matcher([...gates, ...secrets, ...extra].filter((glob) => glob.startsWith('!')).map((glob) => glob.slice(1)));
  const isSecret = named(secrets);
  const isGate = named([...gates, ...extra]);
  return (relPath) => !isExcepted(relPath) && (section === 'secrets' ? isSecret(relPath) : isGate(relPath) && !isSecret(relPath));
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

export function depsFile(repo) {
  const info = resolveRepo(repo);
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
// with its Git mode and blob id. It does not depend on what is staged or committed, so committing an
// already verified state keeps the fingerprint.
// `code` is the same fingerprint without the documents: the checks are stamped by it, so an
// edit of a document alone does not ask for them again.
export function repoState(repo) {
  const info = resolveRepo(repo);
  if (!info) return null;
  const head = gitOut(['rev-parse', '-q', '--verify', 'HEAD'], info.top) || 'none';
  const blobs = new Map();
  for (const record of gitList(['ls-files', '-s', '-z'], info.top)) {
    const tab = record.indexOf('\t');
    blobs.set(record.slice(tab + 1), record.slice(0, tab).split(' ', 2).join(' '));
  }
  const untracked = gitList(['ls-files', '--others', '--exclude-standard', '-z'], info.top);
  const onDisk = [];
  for (const file of [...gitList(['-c', 'core.filemode=true', 'diff', '--name-only', '-z'], info.top), ...untracked]) {
    const full = path.join(info.top, file);
    blobs.delete(file);
    try {
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        const [id] = gitList(['hash-object', '--stdin'], info.top, fs.readlinkSync(full));
        blobs.set(file, `120000 ${id}`);
      } else if (stat.isFile() && !file.includes('\n')) {
        onDisk.push({ file, mode: stat.mode & 0o100 ? '100755' : '100644' });
      }
    } catch {
      // deleted in the working tree
    }
  }
  if (onDisk.length) {
    const ids = gitList(['hash-object', '--stdin-paths'], info.top, `${onDisk.map(({ file }) => file).join('\n')}\n`);
    onDisk.forEach(({ file, mode }, index) => blobs.set(file, `${mode} ${ids[index] || 'unreadable'}`));
  }
  return { ...info, head, ...fingerprint(blobs, [...blobs.keys()]), blobs, untracked };
}

// The two fingerprints over the named files only.
export function fingerprint(blobs, files) {
  const hash = crypto.createHash('sha256');
  const code = crypto.createHash('sha256');
  for (const file of [...files].sort()) {
    const entry = `${file}\0${blobs.get(file)}\n`;
    hash.update(entry);
    if (!DOC_FILE.test(file)) code.update(entry);
  }
  return { hash: hash.digest('hex'), code: code.digest('hex') };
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

// When the session first met this tree. Only the timestamp is needed.
// Returns the folder of the state, or null when there is nowhere to keep it.
export function markStart(info, session) {
  const dir = harnessDir(info);
  /* node:coverage ignore next */ // no state folder is writable: the system refuses, a test cannot arrange it
  if (!dir) return null;
  const file = path.join(dir, `${sessionKey(session)}.json`);
  if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify({ at: Date.now() }));
  return dir;
}

// The repositories a session edits: the guard notes each on the first edit there, before the
// edit is made, whatever folder the session or its subagent runs in. Review cards can name
// several such trees. The list lives where a sandboxed session can write as well.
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

// The closest folder up the tree from a file that holds `.git`: a repository, its worktree, a
// submodule. The file and its folder may not exist yet. A worktree may lie inside the repository
// it belongs to, so the path alone does not tell.
export function nearestRepo(file) {
  let at = path.dirname(file);
  while (!fs.existsSync(path.join(at, '.git')) && path.dirname(at) !== at) at = path.dirname(at);
  return fs.existsSync(path.join(at, '.git')) ? at : null;
}

// A throwaway repository, as the git hooks see it: `.git` in the temp directory and no remote.
// An agent's scratch repository is not work to be checked. HARNESS_HOOKS_IN_TEMP=1 keeps it.
function throwaway(info, env) {
  if (env.HARNESS_HOOKS_IN_TEMP === '1' || gitOut(['remote'], info.top)) return false;
  const real = (dir) => {
    try {
      return fs.realpathSync(dir);
    } catch {
      return null;
    }
  };
  const git = real(info.commonDir);
  // The temp directory of the system and `/tmp` as well: an agent is given a scratch folder there.
  return [os.tmpdir(), '/tmp'].map(real).some((tmp) => tmp && `${git}${path.sep}`.startsWith(`${tmp}${path.sep}`));
}

export function noteTrees(session, cwd, files, env = process.env) {
  if (!session || !files.length) return;
  try {
    const known = sessionTrees(session, env);
    for (const near of new Set(files.map((file) => nearestRepo(path.resolve(cwd, file))).filter(Boolean))) {
      const info = repoInfo(near);
      // A worktree deleted and made again at the same path is known but has lost its start.
      if (!info || (known.includes(info.top) && readState(info, `${sessionKey(session)}.json`).length)) continue;
      if (throwaway(info, env) || !markStart(info, session) || known.includes(info.top)) continue;
      rememberTree(session, info.top, env);
      known.push(info.top);
    }
  } catch {
    // an edit never waits for the list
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

// What the guard saw of a session, a line each: `<ms> <file>` for an edit made by its tools,
// `review` once a reviewer was started. No such line - the guard saw no start (Codex, a session
// after a restart of the machine) - and the record of the session is all there is to go by.
const editedFile = (session, env) => `${treesFile(session, env)}.edited`;

function noteLines(session, lines, env) {
  fs.mkdirSync(path.dirname(editedFile(session, env)), { recursive: true, mode: 0o700 });
  fs.appendFileSync(editedFile(session, env), lines.map((line) => `${line}\n`).join(''));
}

export function noteEdits(session, cwd, files, env = process.env) {
  try {
    const inRepos = files.map((file) => path.resolve(cwd, file)).filter(nearestRepo);
    if (session && inRepos.length) noteLines(session, inRepos.map((file) => `${Date.now()} ${realPath(file)}`), env);
  } catch {
    // an edit never waits for the list
  }
}

// { files: Map of an edited file to the time of its last edit, reviewSeen }, or null: no list.
export function sessionEdits(session, env = process.env) {
  try {
    const lines = fs.readFileSync(editedFile(session, env), 'utf8').split('\n');
    const files = new Map(lines.map((line) => /^(\d+) (.+)$/.exec(line)).filter(Boolean).map(([, at, file]) => [file, Number(at)]));
    return { files, reviewSeen: lines.includes('review') };
  } catch {
    return null;
  }
}

// The trees a text names by their paths. The longest path goes first and is taken out of the
// text: a worktree inside a repository does not name the repository, and `<repo>-second` is
// not `<repo>`.
export function namedTrees(text, trees) {
  let rest = String(text || '');
  return [...trees].sort((a, b) => b.length - a.length).filter((top) => {
    const before = rest;
    rest = rest.replace(new RegExp(`(?<![\\p{L}\\p{N}_./~-])${top.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_@+~-]|\\.[\\p{L}\\p{N}_])`, 'gu'), ' ');
    return rest !== before;
  });
}

// Remembers what the reviewer was given: the content of every file of the tree at that moment.
// The trees are the ones the first of the texts that names any speaks of, else the home one.
export function markReviewed(session, cwd, texts, suffix = 'reviewed', env = process.env) {
  if (!session) return;
  try {
    const info = repoInfo(cwd);
    const home = [info?.top].filter(Boolean);
    const trees = new Set([...home, ...sessionTrees(session, env)]);
    const named = texts.map((text) => namedTrees(text, trees)).find((list) => list.length) || home;
    noteLines(session, ['review'], env);
    const states = named.map((top) => repoState(top === info?.top ? info : top));
    for (const state of states.filter(Boolean)) {
      fs.writeFileSync(path.join(harnessDir(state), `${sessionKey(session)}.${suffix}`), JSON.stringify({ at: Date.now(), blobs: [...state.blobs] }));
    }
  } catch {
    // the edit may continue, but a missing review will need to be repeated before a push
  }
}

// The card of the reviewer a message of the session goes to, or null when it goes to anybody
// else: by the name the session gave the agent or by the id the start returned, as the record
// of the session (Claude Code) has them.
export function reviewerCard(to, transcript) {
  const name = String(to || '').replace(/ \[[^\]]*\]$/, '');
  if (!name) return null;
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
    return null;
  }
  const calls = lines
    .filter((line) => line.includes('"subagent_type":"harness:reviewer"'))
    .flatMap((line) => parse(line)?.message?.content ?? [])
    .filter((part) => part?.type === 'tool_use' && part.input?.subagent_type === 'harness:reviewer');
  const started = lines.filter((line) => line.includes(`"agentId":${JSON.stringify(name)}`)).map((line) => parse(line)?.message?.content?.[0]?.tool_use_id);
  const call = calls.findLast((item) => item.input.name === name || started.includes(item.id));
  return call ? String(call.input.prompt || '') : null;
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

export function verifyCommand() {
  return `node "${path.join(PLUGIN_ROOT, 'scripts', 'verify.mjs')}"`;
}
