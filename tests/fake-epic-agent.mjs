#!/usr/bin/env node
// Stands in for `claude` and `codex` in the epic tests: plays one node session in its worktree, or
// answers a question about the node. It is who it is called by; the command line is that of the real
// program, and what the real program refuses, this one refuses too. As a git hook it makes git wait.
// One executable file for all of it: macOS checks a new one for half a second before its first run.
//
// FAKE_EPIC is a folder of the test: plan.json maps a node to what its runs do, in order (the last
// one repeats); log.jsonl gets a line per event; `release-<name>` lets `wait:<name>` go on. A run is a
// list of steps, then the answer:
//   ok = work commit report          part: a piece of work, uncommitted      progress: progress.md
//   shared: the file every node edits   put:<file>=<text>   rm:<file>   binary:<file>   resolve: conflict markers away
//   manifest (package.json, new every run), manifest:<dep> (one that asks for it), commit:own (all but what an install left)
//   report, done (only the verdict of the report there is), noreport, dirreport, verdict:<text_with_underscores>
//   message:<commit_message_for_the_script>   fail, away, lock (index.lock left behind), badindex (the index is
//   garbage), abort (the merge), add, tool, stubborn, wait:<name>
//   offline (codex says it waits for the network, and goes on), meter (what the session spent is counted anew)
//   answers: answer (default), net, limit, login, full, crash, cut, empty, kill, text:<text_with_underscores>
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { claude, codex, codexClock } from './epic-answers.mjs';

const CEILING = 45000; // nothing here outlives its test
const SELF = fileURLToPath(import.meta.url);
const native = process.argv[2] === 'codex-native';
const who = native ? process.argv[2] : path.basename(process.argv[1]);
const args = process.argv.slice(native ? 3 : 2);
const fake = process.env.FAKE_EPIC;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A checkout is the window between booking a node and its session, the message of a merge is the
// middle of an update: each takes as long as the test holds it.
const HELD = { 'post-checkout': 'checkout', 'prepare-commit-msg': args[1] === 'merge' ? 'merge' : null };
if (who in HELD) {
  const hold = HELD[who] && fake && path.join(fake, `hold-${HELD[who]}`);
  if (hold && fs.existsSync(hold)) fs.appendFileSync(path.join(fake, 'log.jsonl'), `${JSON.stringify({ event: HELD[who], git: process.ppid })}\n`);
  for (const end = Date.now() + CEILING; hold && fs.existsSync(hold) && Date.now() < end; ) await pause(30);
  process.exit(0);
}
const bail = (text, code) => {
  fs.writeSync(2, text);
  process.exit(code);
};

// The real `codex` is a node wrapper: the agent is another process, with the same arguments.
if (who === 'codex') {
  const child = spawn(process.execPath, [SELF, 'codex-native', ...args], { stdio: 'inherit' });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal));
  await new Promise((resolve) =>
    child.once('exit', (code, signal) => {
      process.exitCode = code ?? 1;
      if (signal) {
        process.removeAllListeners(signal);
        process.kill(process.pid, signal);
      }
      resolve();
    }),
  );
  process.exit();
}

const agent = native ? 'codex' : 'claude';
const call = agent === 'codex' ? codexCall(args) : claudeCall(args);

function claudeCall(list) {
  const flag = (name) => (list.includes(name) ? list[list.indexOf(name) + 1] : null);
  const writable = (dir) => Boolean(flag('--add-dir')) && !path.relative(flag('--add-dir'), dir).startsWith('..');
  return { prompt: flag('-p'), mode: flag('--permission-mode'), resume: flag('--resume'), fork: list.includes('--fork-session'), create: flag('--session-id'), readOnly: flag('--permission-mode') === 'plan', writable, cwd: process.cwd() };
}

// clap: `exec` takes these options, `exec resume` and `exec fork` only --json and -c.
function codexCall(list) {
  if (list[0] !== 'exec') bail(`error: unrecognized subcommand '${list[0]}'\n`, 2);
  const sub = ['resume', 'fork'].includes(list[1]) ? list[1] : null;
  const options = sub ? ['-c'] : ['-c', '-C', '-s', '--add-dir', '-m'];
  const given = {};
  const positional = [];
  for (let n = sub ? 2 : 1; n < list.length; n += 1) {
    if (list[n] === '--json') given.json = true;
    else if (list[n] === '--') positional.push(...list.slice(n + 1)), (n = list.length);
    else if (options.includes(list[n])) (given[list[n]] ||= []).push(list[(n += 1)]);
    else if (list[n].startsWith('-')) bail(`error: unexpected argument '${list[n]}' found\n\nUsage: codex exec ${sub || ''} [OPTIONS]\n`, 2);
    else positional.push(list[n]);
  }
  if (!given.json) bail('the epic reads events: --json is missing\n', 2);
  const config = Object.fromEntries((given['-c'] || []).map((pair) => [pair.slice(0, pair.indexOf('=')), JSON.parse(pair.slice(pair.indexOf('=') + 1))]));
  const mode = given['-s']?.[0] || config.sandbox_mode || 'read-only';
  const roots = [...(given['--add-dir'] || []), ...(config['sandbox_workspace_write.writable_roots'] || [])].map((dir) => fs.realpathSync(dir));
  const cwd = given['-C']?.[0] || process.cwd();
  const writable = (dir) => mode === 'workspace-write' && roots.some((root) => !path.relative(root, fs.realpathSync(dir)).startsWith('..'));
  return { prompt: positional.at(-1), resume: sub && positional[0], fork: sub === 'fork', create: null, readOnly: mode === 'read-only', mode, writable, cwd };
}

process.chdir(call.cwd);
const git = (...rest) => execFileSync('git', ['--no-optional-locks', ...rest], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const tryGit = (...rest) => {
  try {
    return git(...rest).trim();
  } catch {
    return '';
  }
};

// --- sessions: each agent knows only its own, codex also only those of its home ------------------

const home = process.env.CODEX_HOME || path.join(process.env.HOME, '.codex');
const shelf = agent === 'codex' ? path.join(home, 'sessions') : path.join(process.env.HOME, '.claude', 'projects', 'fake');
const known = (id) => fs.existsSync(path.join(shelf, `${id}.jsonl`));
const keep = (id) => {
  fs.mkdirSync(shelf, { recursive: true });
  fs.appendFileSync(path.join(shelf, `${id}.jsonl`), `${JSON.stringify({ prompt: call.prompt })}\n`);
};
if (agent === 'codex') {
  fs.readFileSync(0); // the real one reads the rest of the prompt from stdin until it is closed
  if (!tryGit('rev-parse', '--git-dir')) bail('Not inside a trusted directory and --skip-git-repo-check was not specified.\n', 1);
}
if (call.resume && !known(call.resume)) {
  fs.appendFileSync(path.join(fake, 'log.jsonl'), `${JSON.stringify({ event: 'unknown', agent, resume: call.resume, fork: call.fork, at: Date.now(), args })}\n`);
  bail(agent === 'claude' ? claude.gone(call.resume) : call.fork ? codex.goneFork(call.resume) : codex.gone(call.resume), 1);
}
if (call.create && known(call.create)) bail(claude.inUse(call.create), 1);
const session = call.fork ? crypto.randomUUID() : call.create || call.resume || crypto.randomUUID();
keep(session);

const write = (text) => fs.writeSync(1, text);
const record = (event) => fs.appendFileSync(path.join(fake, 'log.jsonl'), `${JSON.stringify({ agent, at: Date.now(), pid: process.pid, args, ...event })}\n`);

// --- a question ----------------------------------------------------------------------------------

if (call.fork || call.readOnly) {
  record({ event: 'ask', prompt: call.prompt, cwd: process.cwd(), session, resume: call.resume, fork: call.fork, readOnly: call.readOnly, home: process.env.CODEX_HOME || null });
  const answer = `ответ узла: ${/почему.*/.exec(call.prompt)?.[0] ?? ''}`;
  write(agent === 'claude' ? claude.answer(session, answer) : codex.answer(session, answer));
  process.exit(0);
}

// --- a node session ------------------------------------------------------------------------------

const line = (name) => new RegExp(`^${name}: (.+)$`, 'm').exec(call.prompt)?.[1];
const id = line('Узел');
const folder = line('Папка узла');
const read = (file) => (fs.existsSync(file) && fs.statSync(file).isFile() ? fs.readFileSync(file, 'utf8') : null);
const inFolder = (name) => read(path.join(folder, name));
const counter = path.join(fake, `${id}.runs`);
const run = Number(read(counter) || 0);
fs.writeFileSync(counter, String(run + 1));
const actions = JSON.parse(read(path.join(fake, 'plan.json')) || '{}')[id] || ['ok'];
const action = actions[Math.min(run, actions.length - 1)];
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const events = (read(path.join(fake, 'log.jsonl')) || '').split('\n').filter(Boolean).map((text) => JSON.parse(text));
const ended = new Set(events.filter((event) => event.event === 'end').map((event) => event.pid));
const reportFile = path.join(folder, 'report.md');
const marked = () => tryGit('-c', 'core.quotepath=false', 'grep', '-l', '-E', '^<<<<<<< ').split('\n').filter(Boolean);

record({
  event: 'start',
  id,
  run,
  action,
  prompt: call.prompt,
  mark: line('Запуск'),
  session,
  resumed: Boolean(call.resume),
  mode: call.mode,
  cwd: process.cwd(),
  home: process.env.CODEX_HOME || null,
  // What the session sees when it begins.
  dirty: tryGit('status', '--porcelain').split('\n').filter(Boolean),
  head: tryGit('log', '-1', '--format=%s'),
  merging: Boolean(tryGit('rev-parse', '-q', '--verify', 'MERGE_HEAD')),
  markers: marked(),
  report: inFolder('report.md'),
  progress: inFolder('progress.md'),
  handoff: inFolder('handoff.md'),
  remarks: inFolder('remarks.md'),
  writable: call.writable(folder),
  overlap: events.some((event) => event.event === 'start' && event.id === id && !ended.has(event.pid) && alive(event.pid)),
});

// A run that got as far as the network is paid for, whatever became of it, and what the agents name is
// the total of the session.
const meter = path.join(shelf, `${session}.spent`);
const spend = (runs) => fs.writeFileSync(meter, String(runs));
const spent = () => Number(read(meter) || 0);
if (!/^(net|limit|login|full)\b/.test(action)) spend(spent() + 1);
const cost = () => 0.25 * spent();

// Both agents leave on SIGTERM at once and end the tools they started; SIGKILL leaves the tools alone.
const tools = [];
let stubborn = false;
process.on('SIGTERM', () => {
  if (stubborn) return record({ event: 'sigterm', id });
  for (const tool of tools) if (alive(tool)) process.kill(tool, 'SIGKILL');
  process.exit(143);
});

const inNode = (name, text) => {
  if (!call.writable(folder)) bail(`${path.join(folder, name)}: Operation not permitted\n`, 1);
  fs.writeFileSync(path.join(folder, name), text);
};
const lastly = (text, code) => {
  write(text);
  record({ event: 'end', id, run });
  process.exit(code);
};
const reply = (text) => lastly(agent === 'claude' ? claude.answer(session, text, cost()) : codex.answered(text, spent()), 0);
const failed = (claudeText, codexText) => lastly(agent === 'claude' ? claudeText : codexText, 1);
const hours = 2 * 3600 * 1000;
let message = '';

const STEPS = {
  ok: () => ['work', 'commit', 'report'].forEach((step) => STEPS[step]()),
  work() {
    fs.mkdirSync('src', { recursive: true });
    fs.writeFileSync(`src/${id}.js`, `${Array.from({ length: 10 + run }, (_, n) => `export const v${n} = ${n};`).join('\n')}\n`);
  },
  part() {
    fs.mkdirSync('src', { recursive: true });
    fs.writeFileSync(`src/${id}-${run}.js`, `export const by = '${agent}';\n`);
  },
  progress: () => inNode('progress.md', `## Сейчас\n\nшаг ${run}, ${agent}\n`),
  shared: () => fs.writeFileSync('shared.js', `export const owner = '${id}-${run}';\n`),
  put: (text) => fs.writeFileSync(text.slice(0, text.indexOf('=')).replaceAll('_', ' '), `${text.slice(text.indexOf('=') + 1)} ${id} ${run}\n`),
  manifest: (dep) => fs.writeFileSync('package.json', `${JSON.stringify(dep ? { dependencies: { [dep]: '*' } } : { name: id, private: true, version: `1.0.${run}` })}\n`),
  rm: (name) => fs.rmSync(name, { force: true }),
  binary: (name) => fs.writeFileSync(name, Buffer.from([0, 1, 2, 0, run, ...Buffer.from(id)])),
  resolve() {
    for (const file of marked()) fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^(<<<<<<< |=======|>>>>>>> ).*\n/gm, ''));
  },
  add: () => git('add', '-A'),
  message: (text) => (message = text.replaceAll('_', ' ')),
  // .git is read-only in the sandbox of codex: it leaves the work and names the commit.
  commit(what) {
    if (agent === 'codex') message = `feat: ${id} run ${run}`;
    else {
      git('add', '-A', '--', '.', ...(what === 'own' ? [':(exclude)node_modules', ':(exclude)package-lock.json'] : []));
      git('commit', '-q', '--no-edit', ...(tryGit('rev-parse', '-q', '--verify', 'MERGE_HEAD') ? [] : ['-m', `feat: ${id} run ${run}`]));
    }
  },
  report() {
    inNode('report.md', `${verdict}\n${message ? `КОММИТ: ${message}\n` : ''}\n## Решил сам\n\n- ${id}: страница по 50 строк — варианты: а) 20 б) 50\n\n## Отступления от ТЗ\n\nнет\n\n## Сделано\n\n- срез ${id}\n`);
  },
  done: () => inNode('report.md', inFolder('report.md').replace(/^.*\n/, 'ИТОГ: готово\n')),
  noreport: () => fs.rmSync(reportFile, { force: true }),
  dirreport() {
    fs.rmSync(reportFile, { force: true });
    fs.mkdirSync(reportFile);
  },
  fail: () => fs.writeFileSync('FAIL', 'checks fail\n'),
  away: () => git('checkout', '-q', '-b', `feature/${id}-own`),
  lock: () => fs.writeFileSync(path.join(git('rev-parse', '--absolute-git-dir').trim(), 'index.lock'), ''),
  badindex: () => fs.writeFileSync(git('rev-parse', '--path-format=absolute', '--git-path', 'index').trim(), 'garbage'),
  abort: () => git('merge', '--abort'),
  // A process of a tool lives in its own group, as with the real agents.
  tool() {
    const child = spawn(process.execPath, ['-e', `process.on('SIGTERM', () => {}); setTimeout(() => {}, ${CEILING})`, fake], { detached: true, stdio: 'ignore' });
    tools.push(child.pid);
    record({ event: 'tool', id, tool: child.pid });
  },
  stubborn: () => (stubborn = true),
  offline: () => agent === 'codex' && write(codex.offlineTail),
  meter: () => spend(1),
  async wait(name) {
    record({ event: 'waits', id, name });
    for (const end = Date.now() + CEILING; !fs.existsSync(path.join(fake, `release-${name}`)); await pause(20)) if (Date.now() > end) process.exit(3);
  },
  verdict: (text) => (verdict = text.replaceAll('_', ' ')),
  answer: () => reply('готово'),
  text: (text) => reply(text.replaceAll('_', ' ')),
  net: () => failed(claude.net(session, cost()), codex.offlineTail),
  limit: () => failed(claude.limit(session, undefined, cost()), codex.failure(codex.limitAt(codexClock(Date.now() + hours)))),
  login: () => failed(claude.login(session, cost()), codex.failure(codex.login)),
  full: () => failed(claude.full(session, cost()), codex.failure(codex.full)),
  crash: () => failed('Error: something broke', codex.failure(codex.other)),
  cut: () => failed(claude.answer(session).slice(0, 60), '{"type":"item.comp'),
  empty: () => lastly('', 1),
  kill: () => process.kill(process.pid, 'SIGKILL'),
};
let verdict = 'ИТОГ: готово';

if (agent === 'codex') write(codex.started(session));
for (const step of action.split(' ')) {
  const [name, ...rest] = step.split(':');
  if (!STEPS[name]) bail(`fake agent: нет шага ${name}\n`, 4);
  await STEPS[name](rest.join(':'));
}
reply('готово');
