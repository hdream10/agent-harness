#!/usr/bin/env node
// A merge request's diff, locally: the current branch against its target as GitLab shows it
// (what changed since the merge base), with tests, e2e, fixtures, docs and generated files set
// apart, so that the architecture of a change is seen without pushing it. Node >= 18, no dependencies.
//
//   node diff.mjs [target] [options]   a page like a merge request, opened in the browser:
//                                      the diff of every file, a tree, «viewed» marks, a module map
//   target           a branch or ref; without it, in a worktree of an epic node the base of the node
//                    by the plan, elsewhere the nearest branch the current one grew from
//   --arch           code only: hides styles, tests, e2e, fixtures, stories, docs, translations, generated files
//   --hide a,b       hide these kinds        --only a,b   show only these kinds
//   --exclude <re>   hide paths that match a regular expression; may repeat
//   --committed      only what is committed; by default uncommitted edits and new files not yet
//                    added to git count too, marked on the page
//   --watch          keeps running: the page rebuilds and reloads itself after a commit or an
//                    edit; Ctrl+C stops it
//   --text           a summary in the terminal instead of the page
//   --patch          with --text: after the summary, the diff itself of what is shown

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { baseRef } from './epic/branches.mjs';
import { loadPlan } from './epic/plan.mjs';

// The first match wins: a fixture of an e2e suite is a fixture.
const KINDS = [
  ['fixtures', 'фикстуры', /(^|\/)(__fixtures__|fixtures?|__mocks__|mocks?|testdata|test-data|__snapshots__)\/|\.snap$/i],
  ['e2e', 'e2e', /(^|\/)[^/]*(e2e|cypress|playwright)[^/]*\/|\.(e2e|cy)\.[^/]+$/i],
  ['stories', 'stories', /\.stories\.[^/]+$|(^|\/)\.storybook\//i],
  ['tests', 'тесты', /(^|\/)(__)?(tests?|specs?)([-_][^/]*)?\/|[._-](test|spec)\.[^/]+$|(^|\/)test_[^/]+\.py$/i],
  ['docs', 'документация', /(^|\/)docs?\/|\.(md|mdx|rst|adoc|txt)$/i],
  ['i18n', 'переводы', /(^|\/)(locales?|i18n|translations?)\//i],
  ['generated', 'сгенерированное', /(^|\/)(dist|build|generated|__generated__)\/|(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|go\.sum|poetry\.lock)$|\.min\.(js|css)$|\.map$|\.generated\./i],
  ['styles', 'стили', /\.(s?css|sass|less|styl|pcss)$|(^|\/)styles?\/|(^|[./])(styles?|styled)\.[cm]?[jt]sx?$/i],
  ['code', 'код', /(?:)/],
];
const ORDER = ['code', 'styles', 'tests', 'e2e', 'fixtures', 'stories', 'docs', 'i18n', 'generated'];
const NAMES = Object.fromEntries(KINDS.map(([kind, name]) => [kind, name]));
export const kindOf = (file) => KINDS.find(([, , pattern]) => pattern.test(file))[0];

const PAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'diff-page.html');
// A lock file can weigh megabytes: the page keeps the start of such a diff.
const LIMIT = 400000;
const SOURCE = /\.(m?[jt]sx?|cjs)$/;
const SPEC = /(?:\bfrom|\bimport|\brequire\()\s*\(?\s*['"]([^'"\n]+)['"]/g;
const ENDINGS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '/index.ts', '/index.tsx', '/index.js'];

const MANIFESTS = ['package.json', 'go.mod', 'pyproject.toml', 'Cargo.toml', 'build.gradle', 'build.gradle.kts', 'pom.xml'];
const DEP_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

class Refusal extends Error {}
const refuse = (message) => {
  throw new Refusal(message);
};

function git(cwd, args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return { ok: res.status === 0, raw: res.stdout || '', out: (res.stdout || '').trim(), err: (res.stderr || '').trim() };
}

export function parseArgs(argv) {
  const options = { hide: new Set(), only: null, exclude: [], worktree: true, patch: false, text: false, watch: false, target: null };
  const kinds = (value) => {
    const list = String(value || '').split(',').filter(Boolean);
    const wrong = list.filter((kind) => !NAMES[kind]);
    if (!list.length || wrong.length) refuse(`нет такого вида: ${wrong.join(', ') || 'пусто'}. Виды: ${Object.keys(NAMES).join(', ')}`);
    return list;
  };
  for (let at = 0; at < argv.length; at += 1) {
    const arg = argv[at];
    const value = () => argv[(at += 1)];
    if (arg === '--arch') KINDS.forEach(([kind]) => kind !== 'code' && options.hide.add(kind));
    else if (arg === '--hide') kinds(value()).forEach((kind) => options.hide.add(kind));
    else if (arg === '--only') options.only = new Set(kinds(value()));
    else if (arg === '--exclude') {
      const text = value() || refuse('нужно выражение: --exclude <regex>');
      try {
        options.exclude.push(new RegExp(text));
      } catch (error) {
        refuse(`--exclude: ${error.message}`);
      }
    } else if (arg === '--worktree') options.worktree = true;
    else if (arg === '--committed') options.worktree = false;
    else if (arg === '--patch') options.patch = true;
    else if (arg === '--text') options.text = true;
    else if (arg === '--watch') options.watch = true;
    else if (arg.startsWith('-') || options.target) refuse(`непонятный аргумент: ${arg}`);
    else options.target = arg;
  }
  return options;
}

// The nearest branch the current one grew from: the one with the fewest own commits of HEAD on
// top of their merge base. A branch grown out of HEAD is not one. The default branch wins a tie,
// and is the answer when every branch has HEAD in it: a branch merged already has nothing to show.
// A worktree of an epic node (<epic>/worktrees/<id>) starts where its plan says: git alone cannot
// tell a parent from a child that branched off before the parent's rework.
function fromEpic(top) {
  const epic = path.dirname(path.dirname(top));
  if (path.basename(path.dirname(top)) !== 'worktrees' || !fs.existsSync(path.join(epic, 'plan.json'))) return null;
  const plan = loadPlan(epic);
  const node = plan.nodes.find((one) => one.id === path.basename(top));
  return node && { ref: baseRef(plan, node), why: `по плану эпика ${plan.name}: ${(node.parents || []).length ? 'ветка родителя' : 'база эпика'}` };
}

function nearest(cwd, head) {
  const current = git(cwd, ['symbolic-ref', '-q', '--short', 'HEAD']).out;
  const remote = git(cwd, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']).out;
  const local = git(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).out.split('\n');
  let best = null;
  for (const ref of [remote, ...local].filter((one) => one && one !== current)) {
    const base = git(cwd, ['merge-base', ref, 'HEAD']).out;
    if (!base || base === head) continue;
    const ahead = Number(git(cwd, ['rev-list', '--count', `${base}..HEAD`]).out);
    if (!best || ahead < best.ahead) best = { ref, ahead };
  }
  const fallback = [remote, 'main', 'master'].find((ref) => ref && git(cwd, ['rev-parse', '--verify', '-q', ref]).ok);
  return best?.ref || fallback || refuse('не нашлась ветка, от которой выросла текущая: назови её, node diff.mjs <ветка>');
}

// Statuses and line counts of every changed file, renames as one entry.
function changes(cwd, range) {
  const files = new Map();
  const names = git(cwd, ['diff', '--name-status', '-z', '-M', ...range]).raw.split('\0');
  for (let at = 0; at < names.length - 1; ) {
    const status = names[at++];
    const old = /^[RC]/.test(status) ? names[at++] : null;
    const file = names[at++];
    files.set(file, { file, old, status: status[0], added: 0, removed: 0 });
  }
  const counts = git(cwd, ['diff', '--numstat', '-z', '-M', ...range]).raw.split('\0');
  for (let at = 0; at < counts.length - 1; ) {
    // The name may hold a tab itself: only the first two split off the counts.
    const [added, removed, ...rest] = counts[at++].split('\t');
    const file = rest.join('\t');
    const name = file || counts[(at += 2) - 1];
    Object.assign(files.get(name), { added: Number(added) || 0, removed: Number(removed) || 0 });
  }
  return [...files.values()].sort((a, b) => a.file.localeCompare(b.file));
}

// New files git does not track yet, as changes of their own: an agent often has not added them.
function untracked(top) {
  return git(top, ['ls-files', '-z', '--others', '--exclude-standard']).raw.split('\0').filter(Boolean).map((file) => {
    const [added] = git(top, ['diff', '--no-index', '--numstat', '--', '/dev/null', file]).out.split('\t');
    return { file, old: null, status: 'A', added: Number(added) || 0, removed: 0, untracked: true };
  });
}

// The package of a file (the nearest folder with a manifest, '' for the root) and its folders inside it.
function packageOf(file, packages) {
  let dir = path.posix.dirname(file);
  const inside = [];
  while (dir !== '.' && !packages(dir)) {
    inside.unshift(path.posix.basename(dir));
    dir = path.posix.dirname(dir);
  }
  return { dir: dir === '.' ? '' : dir, inside };
}

// A module: the package and two levels in it.
function moduleOf(file, packages) {
  const { dir, inside } = packageOf(file, packages);
  return [dir, ...inside.slice(0, 2)].filter(Boolean).join('/') || '.';
}

function readIf(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function packageFinder(top) {
  const known = new Map();
  return (dir) => {
    if (!known.has(dir)) known.set(dir, MANIFESTS.some((name) => fs.existsSync(path.join(top, dir, name))));
    return known.get(dir);
  };
}

function manifest(text) {
  try {
    const found = JSON.parse(text);
    return found && typeof found === 'object' ? found : {};
  } catch {
    return {};
  }
}

// What a changed package.json adds, removes and moves to another version.
function dependencies(cwd, top, base, worktree, entries) {
  const lines = [];
  for (const { file, old } of entries.filter(({ file }) => path.posix.basename(file) === 'package.json')) {
    const before = manifest(git(cwd, ['show', `${base}:${old || file}`]).raw);
    const now = path.join(top, file);
    // A file deleted on the branch has nothing at HEAD, and git says so with an empty output.
    const after = manifest(!worktree ? git(cwd, ['show', `HEAD:${file}`]).raw : fs.existsSync(now) ? fs.readFileSync(now, 'utf8') : '');
    const said = [];
    for (const field of DEP_FIELDS) {
      const was = before[field] || {};
      const now = after[field] || {};
      const tag = field === 'dependencies' ? '' : ` (${field})`;
      for (const name of [...new Set([...Object.keys(was), ...Object.keys(now)])].sort()) {
        if (!(name in was)) said.push(`+ ${name} ${now[name]}${tag}`);
        else if (!(name in now)) said.push(`− ${name}${tag}`);
        else if (was[name] !== now[name]) said.push(`~ ${name} ${was[name]} → ${now[name]}${tag}`);
      }
    }
    if (said.length) lines.push(`  ${file}: ${said.join(' · ')}`);
  }
  return lines;
}

function groupBy(entries, key) {
  const groups = new Map();
  for (const entry of entries) groups.set(key(entry), [...(groups.get(key(entry)) || []), entry]);
  return [...groups];
}

const counted = (entries) => groupBy(entries, (entry) => entry.kind).sort(([a], [b]) => ORDER.indexOf(a) - ORDER.indexOf(b)).map(([kind, list]) => `${NAMES[kind]} ${list.length}`).join(', ');
const total = (list) => ({ added: list.reduce((sum, entry) => sum + entry.added, 0), removed: list.reduce((sum, entry) => sum + entry.removed, 0) });
const lines = ({ added, removed }) => `+${added} −${removed}`;

// What a file of the change imports among the changed files, and which other packages it uses.
function links(entry, text, changed, names) {
  const uses = new Set();
  const packages = new Set();
  for (const [, spec] of text.matchAll(SPEC)) {
    if (spec.startsWith('.')) {
      const at = path.posix.normalize(path.posix.join(path.posix.dirname(entry.file), spec));
      const hit = ENDINGS.map((ending) => at + ending).find((one) => changed.has(one));
      if (hit && hit !== entry.file) uses.add(hit);
    } else {
      const dir = names.get(spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/'));
      if (dir !== undefined && dir !== entry.package) packages.add(dir);
    }
  }
  return { uses: [...uses], packages: [...packages] };
}

// The commits of the branch, oldest first, each with the files it changed and their diffs: the
// page steps through them. A file is found in a commit's diff by the names in its header.
const COMMITS = 50;
function commitsOf(cwd, base, keep, packages, cut) {
  const list = git(cwd, ['log', '--reverse', '--first-parent', `--max-count=${COMMITS}`, '--format=%H%x09%s', `${base}..HEAD`]).out;
  return list.split('\n').filter(Boolean).map((line) => {
    const [sha, subject] = line.split('\t');
    const range = [`${sha}^`, sha];
    const chunks = new Map();
    const whole = git(cwd, ['-c', 'core.quotepath=false', 'diff', '--no-color', '--no-ext-diff', '-M', ...range]).raw;
    for (const chunk of whole.split(/^(?=diff --git )/m).filter(Boolean)) {
      const named = /^rename to (.+)$/m.exec(chunk) || /^\+\+\+ b\/(.+)$/m.exec(chunk) || /^--- a\/(.+)$/m.exec(chunk) || /^diff --git a\/(.+) b\/\1$/m.exec(chunk);
      // A name git had to quote (a tab, a newline) is not read: that file shows no diff here.
      if (named) chunks.set(named[1], chunk);
    }
    const files = changes(cwd, range).filter(keep).map((entry) => {
      const patch = chunks.get(entry.file) || '';
      const id = crypto.createHash('sha1').update(`${sha}\0${entry.file}\0${patch}`).digest('hex').slice(0, 16);
      return { ...entry, kind: kindOf(entry.file), module: moduleOf(entry.file, packages), package: packageOf(entry.file, packages).dir, id, patch: cut(patch), uses: [], packages: [] };
    });
    return { sha: sha.slice(0, 7), subject, files };
  });
}

// The page: every file with its diff and links, put into the template as data.
function page(cwd, top, range, worktree, all, meta, keep) {
  const packages = packageFinder(top);
  for (const entry of all) Object.assign(entry, { module: moduleOf(entry.file, packages), package: packageOf(entry.file, packages).dir });
  // Every package of the repository by its name: a change may start to use one it does not touch.
  const names = new Map();
  for (const file of git(cwd, ['ls-files', '-z', '--', 'package.json', ':(glob)**/package.json']).raw.split('\0').filter(Boolean)) {
    const name = manifest(readIf(path.join(top, file))).name;
    if (name) names.set(name, path.posix.dirname(file).replace(/^\.$/, ''));
  }
  const changed = new Set(all.map((entry) => entry.file));
  const cut = (patch) => (patch.length > LIMIT ? `${patch.slice(0, LIMIT)}\n\\ дифф обрезан: файл слишком большой\n` : patch);
  const files = all.map((entry) => {
    const paths = [entry.old, entry.file].filter(Boolean).map((one) => `:(literal)${one}`);
    const patchOf = (...flags) =>
      entry.untracked
        ? git(top, ['-c', 'core.quotepath=false', 'diff', '--no-color', '--no-index', ...flags, '--', '/dev/null', entry.file]).raw
        : git(cwd, ['-c', 'core.quotepath=false', 'diff', '--no-color', '--no-ext-diff', '-M', ...flags, ...range, '--', ...paths]).raw;
    const patch = patchOf();
    // Without whitespace, for the switch on the page; kept only where it differs.
    const spaced = patchOf('-w');
    const text = entry.status === 'D' || !SOURCE.test(entry.file) ? '' : worktree ? readIf(path.join(top, entry.file)) : git(cwd, ['show', `HEAD:${entry.file}`]).raw;
    const id = crypto.createHash('sha1').update(`${entry.file}\0${patch}`).digest('hex').slice(0, 16);
    return { ...entry, id, patch: cut(patch), ...(spaced !== patch && { wpatch: cut(spaced) }), ...links(entry, text, changed, names) };
  });
  const data = { ...meta, kinds: ORDER.map((kind) => ({ kind, name: NAMES[kind] })), files, history: commitsOf(cwd, meta.full, keep, packages, cut) };
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  const file = path.join(os.tmpdir(), 'harness-diff', `${meta.current.replace(/[^\w.-]+/g, '_')}.html`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, fs.readFileSync(PAGE, 'utf8').replace('"__DATA__"', () => json));
  return file;
}

// The browser of the system.
function open(file) {
  /* node:coverage ignore next */ // other platforms
  const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  spawnSync(opener, [file], { stdio: 'ignore' });
}

// The page, or with --text the summary printed: what the run shows, built anew on every change under --watch.
function build(options, cwd, watch) {
  const top = git(cwd, ['rev-parse', '--show-toplevel']);
  if (!top.ok) refuse('здесь нет git-репозитория');
  const head = git(cwd, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']).out || refuse('в репозитории ещё нет коммитов');
  const epic = options.target ? null : fromEpic(top.out);
  const target = options.target || epic?.ref || nearest(cwd, head);
  if (!git(cwd, ['rev-parse', '--verify', '-q', `${target}^{commit}`]).ok) refuse(`нет такой ветки или коммита: ${target}`);
  const base = git(cwd, ['merge-base', target, 'HEAD']).out || refuse(`у ${target} и текущей ветки нет общей истории`);
  const range = options.worktree ? [base] : [base, 'HEAD'];
  // What is not in a commit yet: edits of tracked files and new files.
  const loose = new Set(options.worktree ? git(cwd, ['diff', '--name-only', '-z', 'HEAD']).raw.split('\0').filter(Boolean) : []);
  const all = [...changes(cwd, range), ...(options.worktree ? untracked(top.out) : [])]
    .sort((a, b) => a.file.localeCompare(b.file))
    .map((entry) => ({ ...entry, kind: kindOf(entry.file), ...((entry.untracked || loose.has(entry.file)) && { uncommitted: true }) }));
  const keep = ({ file, old }) => !options.exclude.some((re) => re.test(file) || (old && re.test(old)));
  const kept = all.filter(keep);
  const visible = (kind) => !options.hide.has(kind) && (!options.only || options.only.has(kind));
  const shown = kept.filter(({ kind }) => visible(kind));
  const hidden = all.filter((entry) => !shown.includes(entry));

  const current = git(cwd, ['symbolic-ref', '-q', '--short', 'HEAD']).out || head.slice(0, 7);
  const commits = git(cwd, ['rev-list', '--count', `${base}..HEAD`]).out;
  const uncommitted = all.filter((entry) => entry.uncommitted).length;
  const out = [`ДИФФ ${current} → ${target} · база ${base.slice(0, 7)} · коммитов ${commits}${uncommitted ? ` · не в коммите файлов: ${uncommitted}` : ''}${options.worktree ? '' : ' · только закоммиченное'}`];
  const why = options.target ? '' : `Цель выбрана сама, ${epic?.why || 'ближайшая ветка, от которой выросла текущая'}. Другая — node diff.mjs <ветка>`;
  if (why) out.push(why);
  if (!options.text) {
    const deps = dependencies(cwd, top.out, base, options.worktree, all).map((line) => line.trim());
    // The page holds every kind: the ones hidden here start switched off there.
    const repo = path.basename(path.dirname(path.resolve(top.out, git(cwd, ['rev-parse', '--git-common-dir']).out)));
    const file = page(cwd, top.out, range, options.worktree, kept, { current, target, base: base.slice(0, 7), full: base, commits, worktree: options.worktree, uncommitted, why, deps, shownKinds: ORDER.filter(visible), repo, ...watch }, keep);
    return { file, out: `${out.join('\n')}\nСтраница: ${file}` };
  }
  if (!all.length) {
    console.log([...out, 'Изменений нет.'].join('\n'));
    return null;
  }
  out.push(`Показано: ${counted(shown) || 'ничего'}${hidden.length ? ` · скрыто: ${counted(hidden)}` : ''}`);

  if (shown.length) {
    const packages = packageFinder(top.out);
    const modules = groupBy(shown, (entry) => moduleOf(entry.file, packages))
      .map(([name, list]) => ({ name, list, sum: total(list) }))
      .sort((a, b) => b.sum.added + b.sum.removed - (a.sum.added + a.sum.removed) || a.name.localeCompare(b.name));
    const width = Math.max(...[...shown, ...modules.map(({ sum }) => sum)].map((one) => lines(one).length));
    out.push('', 'ПО МОДУЛЯМ');
    for (const { name, list, sum } of modules) out.push(`  ${lines(sum).padEnd(width)}  ${String(list.length).padStart(3)}  ${name}`);
    out.push('', 'ФАЙЛЫ');
    for (const entry of shown) out.push(`  ${entry.status}  ${lines(entry).padEnd(width)}  ${entry.old ? `${entry.old} → ` : ''}${entry.file}${entry.uncommitted ? '  (не в коммите)' : ''}`);
  }
  const deps = dependencies(cwd, top.out, base, options.worktree, all);
  if (deps.length) out.push('', 'ЗАВИСИМОСТИ', ...deps);
  console.log(out.join('\n'));

  if (options.patch && shown.length) {
    const paths = shown.flatMap(({ file, old }) => [old, file].filter(Boolean).map((one) => `:(literal)${one}`));
    console.log('');
    spawnSync('git', ['diff', '-M', ...range, '--', ...paths], { cwd, stdio: 'inherit' });
  }
  return null;
}

// What a rebuild waits for: a commit, a moved branch, and with --worktree an edit of a tracked file.
function snapshot(cwd, options) {
  const said = [git(cwd, ['rev-parse', 'HEAD']).out, git(cwd, ['for-each-ref', '--format=%(objectname) %(refname)']).out];
  if (options.worktree) {
    const top = git(cwd, ['rev-parse', '--show-toplevel']).out;
    said.push(git(cwd, ['diff', '--no-ext-diff', 'HEAD']).raw);
    // A new file is not in git diff: its name, size and time of change stand for it.
    for (const file of git(top, ['ls-files', '-z', '--others', '--exclude-standard']).raw.split('\0').filter(Boolean)) {
      const stat = fs.statSync(path.join(top, file), { throwIfNoEntry: false });
      said.push(`${file} ${stat?.size} ${stat?.mtimeMs}`);
    }
  }
  return crypto.createHash('sha1').update(said.join('\0')).digest('hex');
}

// A small server tells the page its version: the page asks it every second and reloads when it grows.
function watch(options, cwd) {
  if (options.text) refuse('--watch собирает страницу, с --text он не работает');
  let version = 0;
  let last = null;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store', 'Content-Type': 'text/plain' });
    res.end(String(version));
  });
  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    const tick = () => {
      const now = snapshot(cwd, options);
      if (now === last) return;
      last = now;
      try {
        const built = build(options, cwd, { watch: port, version: version + 1 });
        version += 1;
        if (version > 1) return console.log(`${new Date().toLocaleTimeString('ru-RU')} страница обновлена`);
        open(built.file);
        console.log(`${built.out}\nСлежу за веткой: страница обновится сама после коммита${options.worktree ? ' или правки' : ''}. Ctrl+C — остановить.`);
      } catch (error) {
        // Any failure of a rebuild is said and waited out: the next change may fix it.
        console.error(`diff: ${error.message}`);
        if (!version) process.exit(1);
      }
    };
    tick();
    setInterval(tick, 1000);
  });
  const stop = () => process.exit(0);
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return 0;
}

export function main(argv, cwd = process.cwd()) {
  const options = parseArgs(argv);
  if (options.watch) return watch(options, cwd);
  const built = build(options, cwd);
  if (built) {
    open(built.file);
    console.log(built.out);
  }
  return 0;
}

export function run(argv, cwd) {
  try {
    return main(argv, cwd);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    console.error(`diff: ${error.message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) process.exitCode = run(process.argv.slice(2));
