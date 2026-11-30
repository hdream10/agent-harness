// Branches and worktrees of the nodes: where a node starts, what it changed, what it lacks.
import fs from 'node:fs';
import path from 'node:path';
import { firstLine, git, refuse } from './plan.mjs';
import { SETTLED, entryOf, helperMark } from './state.mjs';

export const branchOf = (plan, id) => `${plan.branch_prefix}/${id}`;
export const worktreeOf = (dir, id) => path.join(dir, 'worktrees', id);
const commitOf = (cwd, ref) => git(cwd, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]).out || null;
export const headOf = (plan, ref) => commitOf(plan.repo, ref);

// Git that works for a launch: hooks and checkouts may take long, and whoever comes after a killed
// runner has to see it.
const helperGit = (run, cwd, args) => git(cwd, ['-c', `epic.helper=${helperMark(run)}`, ...args]);

// Where the node's own changes start: the epic base for a root, the parent's branch for one
// parent, a merge of the parents (a branch of its own) for several.
export function baseRef(plan, node) {
  const parents = node.parents || [];
  if (!parents.length) return plan.base;
  return parents.length === 1 ? branchOf(plan, parents[0]) : `${branchOf(plan, node.id)}--base`;
}

// Brings the base of a node with several parents up to their current heads.
export function buildBase(plan, node) {
  const parents = node.parents || [];
  if (parents.length < 2) return { ref: baseRef(plan, node) };
  let commit = headOf(plan, branchOf(plan, parents[0]));
  for (const parent of parents.slice(1)) {
    const other = headOf(plan, branchOf(plan, parent));
    const tree = git(plan.repo, ['merge-tree', '--write-tree', commit, other]);
    if (!tree.ok) return { error: `родители ${parents.join(', ')} правят одно и то же место: их ветки не сливаются без конфликта` };
    commit = git(plan.repo, ['commit-tree', tree.out.split('\n')[0], '-p', commit, '-p', other, '-m', `epic: base of ${node.id}`]).out;
  }
  git(plan.repo, ['update-ref', `refs/heads/${baseRef(plan, node)}`, commit]);
  return { ref: baseRef(plan, node) };
}

// A node is stale when a settled parent moved on (rework, a fix) and the node lacks its new head.
export function isStale(plan, state, node) {
  if (!['ready', 'accepted'].includes(entryOf(state, node.id).status)) return false;
  return (node.parents || []).some(
    (parent) => SETTLED.includes(entryOf(state, parent).status) && !git(plan.repo, ['merge-base', '--is-ancestor', branchOf(plan, parent), branchOf(plan, node.id)]).ok,
  );
}

// --- worktrees -------------------------------------------------------------------------------

export const hasWorktree = (wt) => fs.existsSync(path.join(wt, '.git'));

// Creates what the node works in: its branch and its worktree; `fresh` — no session has worked
// there yet. Says what went wrong, if anything.
export function prepareWorktree(dir, plan, node, run, fresh) {
  const wt = worktreeOf(dir, node.id);
  if (!hasWorktree(wt)) {
    const base = buildBase(plan, node);
    if (base.error) return base.error;
    const branch = branchOf(plan, node.id);
    // No upstream: started from origin/main the branch would track it, and a bare push would aim there.
    const made = helperGit(run, plan.repo, headOf(plan, branch) ? ['worktree', 'add', wt, branch] : ['worktree', 'add', '--no-track', '-b', branch, wt, base.ref]);
    if (!made.ok) return `worktree не создан: ${firstLine(made.err)}`;
  }
  unlock(wt);
  // The index appears when the checkout is over: without it `worktree add` was cut off halfway.
  if (fresh && !fs.existsSync(gitPath(wt, 'index'))) helperGit(run, wt, ['reset', '-q', '--hard']);
  return '';
}

function gitPath(wt, name) {
  const found = git(wt, ['rev-parse', '--git-path', name]).out;
  return found && path.resolve(wt, found);
}

// A killed git leaves its lock behind, and no git command works in that worktree any more.
export function unlock(wt) {
  const lock = hasWorktree(wt) && gitPath(wt, 'index.lock');
  if (lock) fs.rmSync(lock, { force: true });
}

export const branchGone = (plan, wt, node) =>
  git(wt, ['symbolic-ref', '-q', 'HEAD']).out === `refs/heads/${branchOf(plan, node.id)}` ? '' : `worktree ушёл с ветки узла ${branchOf(plan, node.id)}`;

const under = (file, roots) => roots.some((root) => file === root || file.startsWith(`${root}/`));

export const untracked = (wt, installed = []) =>
  git(wt, ['ls-files', '--others', '--exclude-standard', '-z']).raw.split('\0').filter((file) => file && !under(file, installed));

// Uncommitted files as [state, path], apart from `installed` — what an install put there. A git that
// cannot tell does not say there are none.
export function dirty(wt, installed = []) {
  const { ok, raw, err } = git(wt, ['status', '--porcelain', '-z', '-uall', '--no-renames']);
  if (!ok) refuse(`git status: ${firstLine(err)}`);
  const rows = raw.split('\0').filter(Boolean);
  return rows.map((row) => [row.slice(0, 2), row.slice(3)]).filter(([, file]) => !under(file, installed));
}

// What appeared since the list `before`: files, and node_modules as a whole.
export function appeared(wt, before) {
  const known = new Set(before);
  const files = untracked(wt).filter((file) => !known.has(file));
  return [...new Set(files.map((file) => file.replace(/(^|\/)node_modules\/.*$/s, '$1node_modules')))];
}

// --- commits and merges ----------------------------------------------------------------------

// Commits the node's work the ordinary way, hooks included. Says what went wrong, if anything.
function commit(wt, installed, run, args) {
  const staged = helperGit(run, wt, ['add', '-A', '--', '.', ...installed.map((file) => `:(exclude,literal)${file}`)]);
  const done = staged.ok ? helperGit(run, wt, ['commit', ...args]) : staged;
  return done.ok ? '' : `коммит не прошёл: ${firstLine(done.err || done.out)}`;
}

export function commitWork(wt, message, { installed = [], run }) {
  if (!dirty(wt, installed).length || mergeHead(wt)) return '';
  return message ? commit(wt, installed, run, ['-m', message]) : 'в worktree незакоммиченные правки';
}

export const mergeHead = (wt) => commitOf(wt, 'MERGE_HEAD');

// Files of a begun merge. `plain` ones have no markers: one side deleted the file, or it is binary.
export function conflicts(wt) {
  const stages = new Map();
  for (const row of git(wt, ['ls-files', '-u', '-z']).raw.split('\0').filter(Boolean)) {
    const tab = row.indexOf('\t');
    const file = row.slice(tab + 1);
    stages.set(file, [...(stages.get(file) || []), row.slice(0, tab).split(' ')[2]]);
  }
  const files = [...stages.keys()];
  return { files, plain: files.filter((file) => !(stages.get(file).includes('2') && stages.get(file).includes('3')) || !hasMarkers(wt, file)) };
}

export function hasMarkers(wt, file) {
  const full = path.join(wt, file);
  return fs.statSync(full, { throwIfNoEntry: false })?.isFile() === true && /^<<<<<<< /m.test(fs.readFileSync(full, 'utf8'));
}

// Merges the updated parent into the node's branch. A conflict stays begun: it is the node's work.
export function mergeParent(wt, ref, run) {
  const merged = helperGit(run, wt, ['merge', '--no-edit', ref]);
  if (merged.ok) return {};
  const sha = mergeHead(wt);
  const text = firstLine(merged.err || merged.out);
  return sha ? { conflict: { sha, ...conflicts(wt) }, text } : { error: `родитель не влился: ${text}` };
}

// A merge cut off with its runner is the script's own: nobody has worked on it.
export function dropMerge(wt, run) {
  unlock(wt);
  helperGit(run, wt, ['merge', '--abort']);
}

// Ends the merge the node was given. Says what is wrong with it, if anything.
export function endMerge(wt, { merging: { sha, files }, installed = [], run }) {
  const left = files.filter((file) => hasMarkers(wt, file));
  if (left.length) return `конфликт не разрешён: ${left.join(', ')}`;
  if (mergeHead(wt)) {
    const failed = commit(wt, installed, run, ['--no-edit']);
    if (failed) return failed;
  }
  return git(wt, ['merge-base', '--is-ancestor', sha, 'HEAD']).ok ? '' : 'узел не влил обновлённого родителя';
}

// --- size ------------------------------------------------------------------------------------

// Changed lines split into code, tests and the rest (docs, lock files, generated files, images):
// only code counts against the ceiling.
const TESTS = /(^|\/)(__tests__|__mocks__|tests?|specs?|e2e|cypress|fixtures?)\/|\.(test|spec|e2e|cy)\.[^/]+$/;
const OTHER =
  /(^|\/)(docs?|dist|build|generated|__generated__|locales?|i18n)\/|\.(md|mdx|txt|rst|adoc|snap|lock|map|svg|png|jpe?g|gif|ico|webp)$|(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$|\.min\.js$|\.generated\./;

export function countLines(numstat) {
  const lines = { code: 0, tests: 0, other: 0 };
  for (const row of numstat.split('\n').filter(Boolean)) {
    const [added, removed, file] = row.split('\t');
    if (added === '-') continue; // a binary file
    lines[TESTS.test(file) ? 'tests' : OTHER.test(file) ? 'other' : 'code'] += Number(added) + Number(removed);
  }
  return lines;
}

// The node's lines against its base, committed or not: the node checks itself before review.
export function sizeOf(dir, plan, node, installed = []) {
  const wt = worktreeOf(dir, node.id);
  const start = git(wt, ['merge-base', baseRef(plan, node), 'HEAD']).out;
  const rows = [git(wt, ['diff', '--numstat', start]).out];
  for (const file of untracked(wt, installed)) {
    const text = fs.readFileSync(path.join(wt, file), 'utf8');
    if (text && !text.includes('\0')) rows.push(`${text.split('\n').length - (text.endsWith('\n') ? 1 : 0)}\t0\t${file}`);
  }
  return countLines(rows.join('\n'));
}
