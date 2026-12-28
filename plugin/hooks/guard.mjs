#!/usr/bin/env node
// PreToolUse guard for Claude Code and Codex (same stdin/stdout contract in both).
// An early, readable stop in front of the git hooks: the git hooks stay the real
// enforcement, this layer catches the attempt before work is wasted and covers
// the things git never sees (bypass flags, MR bodies, package installs).
//
// What breaks a rule is denied with what to do instead, so the agent goes on without waiting
// for an answer. Only merging and approving a request is left to the human:
//   node guard.mjs                 Claude Code: "ask" hands that decision to the human
//   node guard.mjs --host codex    Codex has no "ask": that call is denied too
//
// Any internal error lets the call through: a broken guard must not brick the session.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { gitHooksStatus, harnessHome } from '../scripts/install.mjs';
import { aiSignatureRegexes, depHasReason, depsFile, gitOut, isAllowed, markReviewed, nearestRepo, noteEdits, noteTrees, protectedMatcher, readStdinJson, realPath, repoInfo, reviewerCard } from '../scripts/lib.mjs';
import { captureCodexReview, recordPush } from './push-review.mjs';

// --- shell command parsing ------------------------------------------------------

// Splits a command line into simple commands (arrays of words). Quotes are honoured,
// heredoc bodies are skipped, command substitutions stay opaque inside their word.
export function splitCommands(input) {
  const commands = [];
  let words = [];
  let word = '';
  let hasWord = false;
  let quote = '';
  const pendingHeredocs = [];
  const endWord = () => {
    if (hasWord) words.push(word);
    word = '';
    hasWord = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length) commands.push(words);
    words = [];
  };

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) quote = '';
      else if (ch === '\\' && quote === '"' && i + 1 < input.length) word += input[(i += 1)];
      else word += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasWord = true;
    } else if (ch === '\\' && i + 1 < input.length) {
      i += 1;
      if (input[i] !== '\n') {
        word += input[i];
        hasWord = true;
      }
    } else if (ch === '<' && input[i + 1] === '<' && input[i + 2] !== '<') {
      const match = /^<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(input.slice(i));
      if (match) {
        pendingHeredocs.push(match[2]);
        i += match[0].length - 1;
      } else {
        word += ch;
        hasWord = true;
      }
    } else if (ch === '\n') {
      endCommand();
      while (pendingHeredocs.length) {
        const tag = pendingHeredocs.shift();
        const end = new RegExp(`^[ \\t]*${tag}[ \\t]*$`, 'm').exec(input.slice(i + 1));
        i = end ? i + 1 + end.index + end[0].length : input.length;
      }
    } else if (ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')') {
      endCommand();
    } else if (ch === ' ' || ch === '\t') {
      endWord();
    } else if (ch === '>' && !/^\d*>?$/.test(word)) {
      // `echo x>>file`: the redirect is not a part of the word before it
      endWord();
      word = ch;
      hasWord = true;
    } else {
      word += ch;
      hasWord = true;
    }
  }
  endCommand();

  // Unwrap `sh -c "..."` and friends so the inner commands are checked too.
  const nested = [];
  for (const cmd of commands) {
    const words0 = stripPrefix(cmd);
    if (/^(ba|z|da)?sh$/.test(path.basename(words0[0] || '')) || words0[0] === 'eval') {
      const index = words0[0] === 'eval' ? 0 : words0.findIndex((word) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(word));
      if (index !== -1 && words0[index + 1]) nested.push(...splitCommands(words0.slice(index + 1).join(' ')));
    }
  }
  return [...commands, ...nested];
}

// Drops leading VAR=value assignments, transparent wrappers and the words of the shell a
// command stands behind in `if ...; then <command>` or `for ...; do <command>`.
const TRANSPARENT = new Set(['sudo', 'command', 'env', 'time', 'nohup', 'noglob', 'exec', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{']);

function stripPrefix(words) {
  let i = 0;
  while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]) || TRANSPARENT.has(words[i]))) i += 1;
  return words.slice(i);
}

const GIT_OPTS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);

// { sub, args, cwd, configs } for a git invocation, null otherwise.
function parseGit(words, cwd) {
  const rest = stripPrefix(words);
  if (path.basename(rest[0] || '') !== 'git') return null;
  let i = 1;
  let dir = cwd;
  const configs = [];
  while (i < rest.length && rest[i].startsWith('-')) {
    if (GIT_OPTS_WITH_VALUE.has(rest[i])) {
      if (rest[i] === '-C' && rest[i + 1]) dir = path.resolve(dir, rest[i + 1]);
      if (['-c', '--config-env'].includes(rest[i]) && rest[i + 1]) configs.push(rest[i + 1]);
      i += 2;
    } else {
      if (rest[i].startsWith('--config-env=')) configs.push(rest[i].slice('--config-env='.length));
      i += 1;
    }
  }
  return { sub: rest[i] || '', args: rest.slice(i + 1), cwd: dir, configs };
}

// --- checks -----------------------------------------------------------------------

const BYPASS_KEY = /^(harness\.|core\.hookspath|hook\.)/i;

// The git hooks tell an agent session from a person by these variables (see harness_agent_session).
const AGENT_MARKER = '(?:AI_AGENT|CLAUDECODE|CODEX_SANDBOX|CODEX_THREAD_ID)';
const HIDES_AGENT = new RegExp(
  [
    `\\b${AGENT_MARKER}=`,
    `\\bunset\\b[^;&|\\n]*\\b${AGENT_MARKER}\\b`,
    `\\benv\\b[^;&|\\n]*\\s-u\\s*${AGENT_MARKER}\\b`,
    '\\benv\\s+(?:-i\\b|--ignore-environment\\b|-\\s)',
  ].join('|'),
);

// Where the git hooks are wired in and the rules are switched off: a line written there by
// hand does what `git config` is not allowed to. A heuristic for the plain ways to write: a
// redirect into such a path or a writing command named with one. Reading stays free, and a
// path that is only text of a message is not a write. `cd .git && echo x >> config` is not seen.
const WIRING = /(?:^|[\s"'=/>])\.git\/(?:config|hooks)\b|\.gitconfig\b|\.config\/git\/config\b|\.harness\/git-hooks\b/;
const WRITERS = new Set(['mv', 'rm', 'rmdir', 'unlink', 'chmod', 'chown', 'tee', 'truncate', 'dd', 'touch']);
const COPIERS = new Set(['cp', 'ln', 'install', 'rsync']);
// a shell is not here: the command it is given is taken apart and checked by itself
const INTERPRETERS = /^(node|deno|bun|python[0-9.]*|perl|ruby|php)$/;
const REDIRECT = /^\d*>>?/;

function writesWiring(raw, commands) {
  if (!WIRING.test(raw)) return false;
  return commands.some((all) => {
    const words = stripPrefix(all);
    // a redirect is a word of its own or the head of one: inside a quoted message it is text
    if (words.some((word, i) => REDIRECT.test(word) && WIRING.test(word.replace(REDIRECT, '') || words[i + 1]))) return true;
    const named = words.filter((word) => !REDIRECT.test(word) && WIRING.test(word));
    if (!named.length) return false;
    const tool = path.basename(words[0]);
    if (WRITERS.has(tool) || (tool === 'find' && words.includes('-delete'))) return true;
    // a copy writes where it lands: taking a hook out to look at it is reading
    if (COPIERS.has(tool)) return WIRING.test(words.filter((word) => !word.startsWith('-') && !REDIRECT.test(word)).at(-1));
    if (words.some((word) => /^(-[a-zA-Z]*i|--in-place)/.test(word))) return ['sed', 'awk', 'perl', 'ruby'].includes(tool);
    return INTERPRETERS.test(tool) && words.some((word) => /^-[a-zA-Z]*[ce]$/.test(word));
  });
}

// Merging and approving a request puts code into the default branch without a push. Reading
// a request, its reviews and approvals, creating one and commenting stay free.
const REQUEST_FLAGS_WITH_VALUE = new Set(['-R', '--repo', '--hostname', '-X', '--method', '-f', '-F', '--field', '--raw-field', '-H', '--header', '--input', '-q', '--jq', '-t', '--template']);

function mergesRequest(commands) {
  return commands.some((words) => {
    const rest = stripPrefix(words);
    if (!['gh', 'glab'].includes(path.basename(rest[0] || ''))) return false;
    const args = rest.slice(1);
    const [group, action] = args.filter((word, i) => !word.startsWith('-') && !REQUEST_FLAGS_WITH_VALUE.has(args[i - 1]));
    if (group === 'api') {
      // `action` is the address here. Only a call that writes counts, and for a review only
      // an approval: its event is a field of the call or sits in a file the hook cannot see.
      const method = args.map((word, i) => (word === '-X' || word === '--method' ? args[i + 1] : /^(?:-X|--method=)(.+)$/.exec(word)?.[1])).find(Boolean);
      const sends = args.some((word) => /^(-f|-F|--field|--raw-field|--input)/.test(word));
      if (!(method ? method.toUpperCase() !== 'GET' : sends)) return false;
      // a query reads; an approval is the event of a review, not the state `APPROVED` asked about
      if (action === 'graphql') return args.some((word) => /\bmutation\b/.test(word) && /mergePullRequest|enablePullRequestAutoMerge|mergeRequestAccept|\bAPPROVE\b/.test(word));
      const approves = args.some((word) => /event=approve/i.test(word) || word.startsWith('--input'));
      return /\/(merge|approve)\b/.test(action) || (/\/reviews\b/.test(action) && approves);
    }
    if (!['pr', 'mr'].includes(group)) return false;
    return ['merge', 'approve', 'accept'].includes(action) || (action === 'review' && args.some((word) => word === '--approve' || word === '-a'));
  });
}

function checkBypass(raw, gitCalls, commands) {
  if (/\bHARNESS_ALLOW\s*=/.test(raw)) return 'команда снимает запрет harness через HARNESS_ALLOW';
  if (writesWiring(raw, commands)) return 'команда правит настройки или хуки git в обход `git config`';
  if (HIDES_AGENT.test(raw)) return 'команда скрывает от git-хуков, что её запустил агент';
  // GIT_CONFIG_GLOBAL, GIT_CONFIG_COUNT and friends swap the config the git hooks are wired in.
  if (/\bGIT_CONFIG_[A-Z0-9_]+\s*=/.test(raw)) return 'команда подменяет конфиг git через переменные GIT_CONFIG_*';
  for (const call of gitCalls) {
    if (call.sub === 'send-pack') return 'git send-pack отправляет коммиты мимо хука pre-push';
    if (call.configs.some((entry) => BYPASS_KEY.test(entry))) return 'команда подменяет настройки хуков git (-c)';
    // reading a setting changes nothing
    // by the form of the command: `get` and `list` as the action, a flag that reads, or one
    // name with no value. A word `get` after the name is a value being set.
    const named = call.args.filter((arg) => !arg.startsWith('-'));
    const reads =
      call.sub === 'config' &&
      !call.args.some((arg) => /^(--unset(-all)?|--add|--replace-all)$/.test(arg)) &&
      (['get', 'list'].includes(named[0]) || named.length === 1 || call.args.some((arg) => /^(--get(-all|-regexp|-urlmatch)?|--list|-l)$/.test(arg)));
    if (call.sub === 'config' && !reads && call.args.some((arg) => BYPASS_KEY.test(arg))) return 'команда меняет настройки хуков git или правила harness';
    // the same settings by the section, or the whole file in an editor
    if (call.sub === 'config' && call.args.some((arg, i) => /^(--)?(remove|rename)-section$/.test(arg) && /^(harness|hook|core)(\.|$)/i.test(call.args[i + 1]))) return 'команда убирает раздел настроек хуков git или правил harness';
    if (call.sub === 'config' && (call.args.includes('--edit') || call.args.includes('-e') || call.args[0] === 'edit')) return 'команда открывает конфиг git на правку целиком';
    if (['commit', 'push', 'merge', 'cherry-pick', 'rebase', 'am'].includes(call.sub)) {
      if (call.args.includes('--no-verify')) return 'команда отключает git-хуки (--no-verify)';
      if (call.sub === 'commit' && call.args.some((arg) => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(arg))) return 'команда отключает git-хуки (git commit -n)';
    }
  }
  return '';
}

const PUSH_OPTS_WITH_VALUE = new Set(['-o', '--push-option', '--receive-pack', '--exec']);

// A repository in a directory of this machine is not the remote (the same rule as in
// git-hooks/checks/lib.sh): only a URL is guarded.
function localTarget(remote, cwd) {
  const target = gitOut(['remote', 'get-url', '--push', remote], cwd) || remote;
  if (target.includes('://')) return false;
  try {
    return fs.statSync(path.resolve(cwd, target)).isDirectory();
  } catch {
    return false;
  }
}

function checkPush(call, event, host) {
  const positional = [];
  let force = false;
  let remove = false;
  let dryRun = false;
  const everyBranch = call.args.includes('--all') || call.args.includes('--branches');
  const tagsOnly = call.args.includes('--tags');
  for (let i = 0; i < call.args.length; i += 1) {
    const arg = call.args[i];
    if (arg === '--repo') positional.push(call.args[++i]);
    else if (arg.startsWith('--repo=')) positional.push(arg.slice('--repo='.length));
    else if (arg === '--no-dry-run') dryRun = false;
    else if (arg === '--dry-run' || arg === '-n') dryRun = true;
    else if (arg === '--force' || arg === '--mirror' || arg.startsWith('--force-with-lease') || arg === '--force-if-includes' || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(arg)) force = true;
    else if (arg === '--delete' || arg === '--prune' || /^-[a-zA-Z]*d[a-zA-Z]*$/.test(arg)) remove = true;
    else if (PUSH_OPTS_WITH_VALUE.has(arg)) i += 1;
    else if (!arg.startsWith('-')) positional.push(arg);
  }
  const [remote = 'origin', ...refspecs] = positional;
  if (refspecs.some((spec) => spec.startsWith('+'))) force = true;
  // ":branch" pushes nothing into the branch, which deletes it
  if (refspecs.some((spec) => spec.startsWith(':'))) remove = true;
  if (localTarget(remote, call.cwd)) return null;
  if (force && !isAllowed('force-push', call.cwd)) {
    return { rule: 'force-push', reason: 'Force push запрещён: он перезаписывает чужую историю. Добавь новый коммит вместо переписывания или позови человека.' };
  }

  const mains = defaultBranches(remote, call.cwd);
  const current = gitOut(['branch', '--show-current'], call.cwd) || '';
  const targets = refspecs.length
    ? refspecs.map((spec) => {
        const clean = spec.replace(/^\+/, '');
        const dst = clean.includes(':') ? clean.split(':')[1] : clean;
        return (dst === 'HEAD' ? current : dst).replace(/^refs\/heads\//, '');
      })
    : tagsOnly
      ? []
      : [current];
  if (everyBranch) targets.push(mains[0]);
  const main = targets.find((target) => mains.includes(target));
  if (main) {
    const what = remove ? 'Удаление основной ветки' : 'Push в основную ветку';
    // No repository switch lifts this one: a person pushes there freely, the agent never does.
    const label = remote.replace(/^.*:.*$/, 'remote');
    return { rule: 'push-main', reason: `${what} ${label}/${main} запрещён. Отправь рабочую ветку и открой MR.` };
  }
  if (remove && !isAllowed('force-push', call.cwd)) {
    return { rule: 'force-push', reason: 'Удаление веток и тегов на удалённом репозитории запрещено. Локально удаляй что угодно, на удалённом это делает человек.' };
  }
  if (dryRun) return null;
  let reason;
  try {
    const status = gitHooksStatus({ cwd: call.cwd });
    if (status.pushActive && !status.stale) {
      recordPush(call.cwd, event, host);
      return null;
    }
    reason = status.stale ? 'установленные хуки устарели' : status.reason;
  } catch {
    reason = 'не удалось проверить установку хуков или сохранить данные ревью';
  }
  return { rule: 'pre-push', reason: `Проверка pre-push недоступна — ${reason}. Оставь изменения локально и сообщи об этом в отчёте.` };
}

// The remote's default branch: recorded origin/HEAD, else asked from the remote, else the
// usual names. The guard must hold on its own: in a repository where the git hooks are
// not active (old git plus Husky) it is the only thing in front of the default branch.
function defaultBranches(remote, cwd) {
  const recorded = gitOut(['symbolic-ref', '-q', `refs/remotes/${remote}/HEAD`], cwd);
  if (recorded) return [recorded.replace(`refs/remotes/${remote}/`, '')];
  const asked = spawnSync('git', ['ls-remote', '--symref', remote, 'HEAD'], {
    cwd,
    encoding: 'utf8',
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const symref = /^ref:\s+refs\/heads\/(\S+)\s+HEAD/m.exec(asked.stdout || '');
  if (symref) return [symref[1]];
  return [...new Set(['main', 'master', 'trunk', gitOut(['config', '--get', 'init.defaultBranch'], cwd)].filter(Boolean))];
}

function checkSignature(raw, commands, gitCalls) {
  const writesMessage =
    gitCalls.some((call) => ['commit', 'merge', 'tag', 'notes', 'revert', 'cherry-pick'].includes(call.sub)) ||
    commands.some((words) => ['gh', 'glab'].includes(path.basename(stripPrefix(words)[0] || '')));
  if (!writesMessage) return '';
  // A message is a line of the command (a heredoc, a quoted text of several lines) or an
  // argument: `-m "..."`, `--body="..."`, with line breaks written out as \n too. A quote
  // inside a subject does not start one.
  // `-m"..."` and a field `body=...` carry a message too.
  const texts = [raw.replace(/\\n/g, '\n'), ...commands.flat().flatMap((word) => [word.replace(/^-[a-zA-Z]/, ''), word.replace(/^-{0,2}[a-zA-Z_-]+=/, '')])];
  const patterns = aiSignatureRegexes();
  for (const text of texts) {
    for (const line of text.split('\n')) {
      if (patterns.some((re) => re.test(line))) return line.trim().slice(0, 120);
    }
  }
  return '';
}

const PM_ADD = { npm: ['install', 'i', 'add'], pnpm: ['add', 'install', 'i'], yarn: ['add'], bun: ['add', 'install', 'i'] };

function packageNames(words) {
  const rest = stripPrefix(words);
  const pm = path.basename(rest[0] || '');
  if (!PM_ADD[pm]) return [];
  const args = rest.slice(1);
  if (args.some((arg) => arg === '-g' || arg === '--global')) return [];
  const verb = args.findIndex((arg) => !arg.startsWith('-'));
  if (verb === -1 || !PM_ADD[pm].includes(args[verb])) return [];
  return args
    .slice(verb + 1)
    .filter((arg) => !arg.startsWith('-') && !/^[./~]|:/.test(arg))
    .map((arg) => arg.replace(/(?!^)@[^/]*$/, ''));
}

function knownDependencies(cwd, top) {
  const names = new Set();
  for (const dir of new Set([cwd, top].filter(Boolean))) {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
        Object.keys(manifest[field] || {}).forEach((name) => names.add(name));
      }
    } catch {
      // no manifest here
    }
  }
  return names;
}

function checkDeps(commands, cwd) {
  const wanted = commands.flatMap(packageNames);
  if (!wanted.length || isAllowed('deps', cwd)) return null;
  const info = repoInfo(cwd);
  const known = knownDependencies(cwd, info?.top);
  const file = depsFile(info);
  const missing = wanted.filter((name) => !known.has(name) && !depHasReason(name, file));
  if (!missing.length) return null;
  const target = file || '.git/harness/deps';
  return {
    rule: 'deps',
    reason:
      `Новая зависимость без записанной причины: ${missing.join(', ')}. Сначала проверь, нет ли в проекте библиотеки с тем же назначением. ` +
      `Если она нужна, запиши причину (она пойдёт в отчёт) и повтори: mkdir -p "${path.dirname(target)}" && echo '${missing[0]}: <зачем и почему не подходит то, что уже есть>' >> "${target}"`,
  };
}

function editedFiles(tool, input) {
  if (tool === 'apply_patch') {
    return [...String(input.command || input.patch || '').matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)].map((m) => m[1].trim());
  }
  return [input.file_path, input.notebook_path].filter(Boolean);
}

// Files with secrets. CI, quality gates and deploy are free to edit here: git-hooks/checks/pre-push
// stops them on the way to the server.
function checkEdits(files, cwd) {
  const groups = new Map();
  const external = [];
  for (const file of files) {
    const full = realPath(path.resolve(cwd, file));
    const top = nearestRepo(full) || (full.startsWith(realPath(cwd) + path.sep) ? realPath(cwd) : path.dirname(full));
    if (top !== cwd) external.push(full);
    if (!groups.has(top)) groups.set(top, []);
    groups.get(top).push(full);
  }
  // The calling repository's core.hooksPath can point outside its own tree.
  const wiring = external.length ? gitWiring(external, cwd) : [];
  const hits = [];
  for (const [top, paths] of groups) {
    wiring.push(...gitWiring(paths, top));
    if (isAllowed('protected', top)) continue;
    const matches = protectedMatcher(top, 'secrets');
    hits.push(...paths.map((file) => path.relative(top, file)).filter(matches));
  }
  return { wiring: [...new Set(wiring)], hits };
}

// The same files reached by an edit tool: the config and the hooks of the repository, of its
// worktree and of the user.
function gitWiring(files, cwd) {
  const info = repoInfo(cwd);
  const home = os.homedir();
  const [top, gitDirs] = info ? [info.top, [...new Set([info.gitDir, info.commonDir])]] : [cwd, [path.join(cwd, '.git')]];
  const configs = [path.join(home, '.gitconfig'), path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'git', 'config'), ...gitDirs.flatMap((dir) => [path.join(dir, 'config'), path.join(dir, 'config.worktree')])].map(realPath);
  // the hooks of the repository, the installed hooks of harness, and wherever git is told to look
  const elsewhere = gitOut(['config', '--get', 'core.hooksPath'], cwd);
  const hooks = [...gitDirs.map((dir) => path.join(dir, 'hooks')), path.join(harnessHome(), 'git-hooks'), ...(elsewhere ? [path.resolve(top, elsewhere.replace(/^~(?=\/)/, home))] : [])].map(realPath);
  return files.filter((full) => configs.includes(full) || hooks.some((dir) => full === dir || full.startsWith(dir + path.sep)));
}

// --- decision ---------------------------------------------------------------------

export function decide(event, host = 'claude') {
  const tool = event.tool_name || '';
  const input = event.tool_input || {};
  const cwd = event.cwd || process.cwd();
  const deny = (rule, reason) => ({ decision: 'deny', reason: `harness: ЗАПРЕТ [${rule}] ${reason}` });

  const isShell = tool === 'Bash' || tool === 'shell' || tool === 'local_shell' || tool === 'exec_command';
  if (isShell) {
    const raw = Array.isArray(input.command) ? input.command.join(' ') : String(input.command || input.cmd || '');
    if (!raw) return null;
    const commands = splitCommands(raw);
    let dir = path.resolve(cwd, input.workdir || '.');
    const gitCalls = commands.map((words) => {
      if (words[0] === 'cd' && words[1]) dir = path.resolve(dir, words.at(-1));
      return parseGit(words, dir);
    }).filter(Boolean);

    const bypass = checkBypass(raw, gitCalls, commands);
    if (bypass) return deny('bypass', `${bypass}. Обход запрещён: выполни без него. Нужен именно он — оставь команду пользователю в отчёте и продолжай остальное.`);
    if (mergesRequest(commands)) {
      // Only a human decides this. Claude Code can ask them in place; Codex cannot.
      const reason = 'слияние и одобрение MR или PR. Это решает только человек';
      return host === 'claude' ? { decision: 'ask', reason: `harness [merge]: ${reason}.` } : deny('merge', `${reason}: задай вопрос и не выполняй команду сам.`);
    }

    for (const call of gitCalls.filter((item) => item.sub === 'push')) {
      const hit = checkPush(call, event, host);
      if (hit) return deny(hit.rule, hit.reason);
    }

    const signature = checkSignature(raw, commands, gitCalls);
    if (signature && !isAllowed('ai-signature', cwd)) {
      return deny('ai-signature', `В тексте коммита или MR есть подпись ИИ («${signature}»). Убери Co-Authored-By и любые упоминания ИИ как автора и повтори.`);
    }

    const deps = checkDeps(commands, cwd);
    if (deps) return deny(deps.rule, deps.reason);
    return null;
  }

  const { wiring, hits } = checkEdits(editedFiles(tool, input), cwd);
  if (wiring.length) return deny('bypass', `Правка настроек или хуков git: ${wiring.join(', ')}. Не правь их; нужна правка — опиши её пользователю в отчёте и продолжай остальное.`);
  if (hits.length) return deny('protected', `Файл с секретами: ${hits.join(', ')}. Не правь его: опиши в отчёте, какую переменную добавить, или обнови пример (\`.env.example\`).`);
  return null;
}

// What pre-push will need to know of this call: another repository the session edits, a
// file it edits, a reviewer started or asked to go on. Kept after the verdict
// is out, and a denied call changes nothing and is not kept.
function remember(event, host) {
  const [tool, input, cwd] = [event.tool_name || '', event.tool_input || {}, event.cwd || process.cwd()];
  const files = editedFiles(tool, input);
  noteTrees(event.session_id, cwd, files);
  if (host === 'codex') captureCodexReview(event, path.resolve(cwd, input.workdir || '.'), files);
  noteEdits(event.session_id, cwd, files);
  if (tool === 'Agent' || tool === 'Task') {
    if (input.subagent_type === 'harness:reviewer') markReviewed(event.session_id, cwd, [input.prompt]);
    if (input.subagent_type === 'harness:plan-reviewer') markReviewed(event.session_id, cwd, [input.prompt], 'plan-reviewed');
  }
  const card = tool === 'SendMessage' ? reviewerCard(input.to, event.transcript_path) : null;
  if (card !== null) markReviewed(event.session_id, cwd, [input.message, card]);
}

function main() {
  const host = process.argv.includes('codex') ? 'codex' : 'claude';
  let verdict = null;
  let event = {};
  try {
    event = readStdinJson();
    verdict = decide(event, host);
  } catch (error) {
    process.stderr.write(`harness guard: внутренняя ошибка, вызов пропущен (${error.message})\n`);
  }
  if (verdict) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: verdict.decision, permissionDecisionReason: verdict.reason },
      }),
    );
  }
  if (verdict?.decision !== 'deny') remember(event, host);
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) main();
