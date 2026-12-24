#!/usr/bin/env node
// harness queue: the heavy commands of every session on this machine share its cores and memory.
// Node >= 18, no dependencies.
//
//   node queue.mjs -- <command>             run a heavy command in its turn
//   node queue.mjs --e2e -- <command>       an E2E run: two cores, one such run at a time
//   node queue.mjs --cores 2 -- <command>   ask for a share of the cores yourself
//   node queue.mjs                          who runs and who waits
//   node queue.mjs --priority on            the task of this folder goes first (off: no task does)
//
// Every number comes from the machine the script runs on. A fifth of the cores stays with the
// person at the keyboard; the rest is the budget the runs divide. A run gets its share when the
// budget has room, the machine really has that many idle cores, and memory is not short. With
// less room it starts on fewer cores; with none it waits. A machine busy with something else is
// waited out for a few minutes, then the run starts on its least share: a slow run harms nothing.
// Short memory is never waited out like that: the run gives up with code 75 and says so.
// The command runs at a low priority and sees only its share of the cores (cores.cjs), so the
// test runners it starts, however deep, size their worker pools by it. A command queued from
// inside another queued command does not stand in the line again: it runs on the outer share.
// verify.mjs takes its turn here for every step, and remembers how many cores a step really
// used: the next time the step holds that many in the budget, and still sees its full share.
//
// One task at a time may have the priority (the person asks for it): its runs stand first in the
// line and ask for the whole budget, and while one of them waits or runs, and for ten seconds
// after it (the next step of the same check is on its way), no other run starts.
// Runs that are going already are left to finish. The priority ends by itself after two hours
// without a run of that task.
//
// The line is kept in the temp dir, which sandboxed sessions can write too: one line for all.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { alive, bootTime, repoInfo, sharedTmp } from './lib.mjs';
import { fromVmStat } from './resources.mjs';

const PRELOAD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cores.cjs');
const E2E_CORES = 2;
// How often a waiting run looks again, how long a busy machine is waited out, and when the run gives up.
export const WAITS = Object.freeze({ poll: 5000, soft: 5 * 60 * 1000, hard: 20 * 60 * 1000 });
const STALE_LOCK = 30 * 1000;
const PRIORITY_IDLE = 2 * 60 * 60 * 1000;
const PRIORITY_GAP = 10 * 1000;
export const BUSY = 75;

const sum = (numbers) => numbers.reduce((total, number) => total + number, 0);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const quoted = (text) => `'${text.replace(/'/g, `'\\''`)}'`;

// The cores the runs may take together: all but a fifth, and never fewer than one.
export const budget = (cores) => Math.max(1, cores - Math.max(1, Math.round(cores / 5)));

// The share of a full run (a whole test set, a build, a lint of everything): half of the budget,
// so two of them fit side by side.
export const fullShare = (cores) => Math.max(1, Math.ceil(budget(cores) / 2));

// The full share where this process runs: inside a queued command it is the whole outer share
// (the cores shown there are that share already, not the machine); for the task that has the
// priority it is the whole budget.
export function fullHere(env = process.env, cwd = process.cwd()) {
  if (Number(env.HARNESS_CORES) > 0) return Number(env.HARNESS_CORES);
  const first = env.HARNESS_QUEUE === 'off' ? null : priorityOf(queueDir(env));
  return first && first.dir === taskDir(cwd) ? budget(os.cpus().length) : fullShare(os.cpus().length);
}

// What to do with a run that asks for `want` cores.
//   now.budget   cores the runs may take together
//   now.spare    cores the machine has idle right now, the person's fifth already taken off
//   now.memory   'ok', 'tight' (the system warns) or 'out' (critical)
//   now.running  runs that hold a share: [{ cores, e2e }]
//   now.ahead    an earlier run is still waiting for its turn
//   now.yield    the task that has the priority, when a run of it waits, runs or has just ended
//                and this run is not of it
// Gives { cores } to start, or { wait, soft }: soft is the share a long wait may end with.
// The idle cores are measured, never a whole number: a quarter of a core short still counts.
export function decide(ask, now) {
  const least = Math.min(ask.want, 2);
  if (now.yield) return { wait: `идёт задача с приоритетом (${now.yield})` };
  if (now.ahead) return { wait: 'раньше в очереди стоит другой прогон' };
  if (now.memory === 'out') return { wait: 'память на исходе' };
  if (ask.e2e && now.running.some((run) => run.e2e)) return { wait: 'уже идёт E2E-прогон' };
  if (now.memory === 'tight' && now.running.length) return { wait: 'памяти мало: тяжёлые прогоны идут по одному' };
  const room = now.budget - sum(now.running.map((run) => run.cores));
  if (room < least) return { wait: 'ядра заняты другими прогонами' };
  const cores = Math.min(now.memory === 'tight' ? least : ask.want, room, Math.floor(now.spare + 0.25));
  if (cores >= least) return { cores };
  return { wait: 'машина занята', soft: least };
}

// The cores a run holds in the budget the next time: what it really used, with a fifth on top.
export const learned = (used, most) => Math.max(1, Math.min(most, Math.ceil(used * 1.2)));

// `times` of a POSIX shell, second line: user and system time of the children it waited for.
export function cpuSeconds(text) {
  const line = String(text).trim().split('\n')[1] || '';
  const parts = [...line.matchAll(/(\d+)m([\d.,]+)s/g)].map((match) => Number(match[1]) * 60 + Number(match[2].replace(',', '.')));
  return parts.length === 2 ? parts[0] + parts[1] : null;
}

// macOS names the level itself: 1 normal, 2 warning, 4 critical.
export const memoryFromLevel = (level) => (Number(level) >= 4 ? 'out' : Number(level) >= 2 ? 'tight' : 'ok');
// Elsewhere: the part of memory that is still available.
export const memoryFromPart = (part) => (part < 0.05 ? 'out' : part < 0.15 ? 'tight' : 'ok');

/* node:coverage disable */ // one branch per operating system runs on a machine; the rules above are tested on their own
function memory() {
  if (process.platform === 'darwin') {
    const level = spawnSync('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { encoding: 'utf8' }).stdout?.trim();
    if (level) return memoryFromLevel(level);
    // A sandbox may not let the system name the level: count the pages that can be taken.
    const pages = spawnSync('vm_stat', { encoding: 'utf8' }).stdout;
    return pages ? memoryFromPart(fromVmStat(pages) / os.totalmem()) : 'ok';
  }
  if (process.platform === 'linux') {
    const kb = /MemAvailable:\s+(\d+)/.exec(fs.readFileSync('/proc/meminfo', 'utf8'))?.[1];
    return kb ? memoryFromPart((Number(kb) * 1024) / os.totalmem()) : 'ok';
  }
  return memoryFromPart(os.freemem() / os.totalmem());
}
/* node:coverage enable */

// Idle cores over `ms`, from the counters of the system.
export function idleCores(ms, cpus = os.cpus) {
  const read = () => cpus().map((cpu) => cpu.times);
  const before = read();
  sleep(ms);
  const after = read();
  let idle = 0;
  let all = 0;
  after.forEach((times, index) => {
    const was = before[index] || { idle: 0 };
    for (const kind of Object.keys(times)) all += times[kind] - (was[kind] || 0);
    idle += times.idle - was.idle;
  });
  return all > 0 ? (idle / all) * after.length : after.length;
}

// The machine as it is now.
export function machine({ idle = idleCores, level = memory } = {}) {
  const cores = os.cpus().length;
  return { cores, budget: budget(cores), spare: idle(500) - (cores - budget(cores)), memory: level() };
}

// Where the line is kept. HARNESS_HOME moves it, as it moves everything else of the harness.
export const queueDir = (env = process.env) => path.join(env.HARNESS_HOME || sharedTmp(), 'queue');

// The place in the line: who came first, and of two that came in the same millisecond the lower process id.
const place = (entry) => `${String(entry.since).padStart(16, '0')}${String(entry.pid).padStart(10, '0')}`;

const numberIn = (file) => {
  try {
    return Number(fs.readFileSync(file, 'utf8'));
  } catch {
    return 0;
  }
};

// The runs on record that are still there: the process that took the turn, or the shell of its
// command (the process may be killed while the command goes on). A record left by dead ones is
// removed, and so is one from before the machine was started: its process ids are somebody else's now.
export function entries(dir) {
  const found = [];
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    // no queue yet
  }
  const started = bootTime() - 1000;
  for (const name of names.filter((file) => /^\d+\.json$/.test(file))) {
    const file = path.join(dir, name);
    const shell = file.replace(/json$/, 'run');
    let entry = { pid: 0 };
    try {
      entry = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      // not a record: nobody's
    }
    if (entry.since >= started && (alive(entry.pid) || alive(numberIn(shell)))) found.push(entry);
    else for (const left of [file, shell]) fs.rmSync(left, { force: true });
  }
  return found.sort((a, b) => place(a).localeCompare(place(b)));
}

// The task a run belongs to: its working copy, or the folder itself outside git.
// A folder that is not there is its own name: the caller says what is wrong with it.
export function taskDir(cwd = process.cwd()) {
  const top = repoInfo(cwd)?.top || cwd;
  return fs.existsSync(top) ? fs.realpathSync(top) : path.resolve(top);
}

// The task that has the priority: { dir, since, seen }, or null. A mark that cannot be read is
// nobody's; one whose task has had no run for two hours, and has none now, is over. Only reads:
// a mark that is over is removed by the one who holds the lock.
const markFile = (dir) => path.join(dir, 'priority.json');
export function priorityOf(dir, now = Date.now()) {
  let mark = null;
  try {
    mark = JSON.parse(fs.readFileSync(markFile(dir), 'utf8'));
  } catch {
    // no mark, or not one
  }
  return mark?.dir && (now - mark.seen < PRIORITY_IDLE || entries(dir).some((entry) => entry.dir === mark.dir)) ? mark : null;
}

// Written whole or not at all, and under the lock: a reader never sees half a mark.
function writeMark(dir, mark) {
  fs.writeFileSync(`${markFile(dir)}.tmp`, JSON.stringify({ ...mark, seen: Date.now() }));
  fs.renameSync(`${markFile(dir)}.tmp`, markFile(dir));
}

// One decision at a time: a folder is made by one process only. A lock nobody released is taken
// over. A queue folder that went away is made again; any other trouble is the caller's to hear.
function locked(dir, work) {
  const lock = path.join(dir, 'lock');
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code === 'ENOENT') fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      else if (error.code !== 'EEXIST') throw error;
      // A lock that went away between the two calls has no age: the next try takes it.
      else if (Date.now() - fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs >= STALE_LOCK) fs.rmSync(lock, { recursive: true, force: true });
      else sleep(50);
    }
  }
  try {
    return work();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

// Waits for a share of the machine. Gives the turn, or null when it did not come.
//   cores     the cores the command sees
//   held      the cores the turn holds in the budget: `hold` when the run is known to use fewer
//   waited    the turn did not come at once
//   mark      a file for the process id of the command's shell (lowPriority writes it)
//   release   gives the share back
// `patient` waits as long as it takes. Inside a queued command (HARNESS_CORES is set) the outer
// turn already holds the share: the run gets it without standing in the line again. Where the line
// cannot be kept the run says so and gets what it asks; so it does, silently, with
// HARNESS_QUEUE=off. That switch, HARNESS_QUEUE=calm (the line is kept, the load of the machine is
// not looked at) and HARNESS_QUEUE_WAIT (how long to wait, ms) are for the tests of the harness itself.
export function take({ label, want, hold = want, e2e = false, patient = false, task, env = process.env, probe = machine, say = console.error, ...timing }) {
  const free = (cores) => ({ cores, held: 0, waited: false, release() {} });
  if (env.HARNESS_QUEUE === 'off') return free(want);
  if (Number(env.HARNESS_CORES) > 0) return free(Math.min(want, Number(env.HARNESS_CORES)));
  const wait = Number(env.HARNESS_QUEUE_WAIT);
  const { poll, soft, hard } = env.HARNESS_QUEUE_WAIT ? { poll: Math.min(WAITS.poll, wait), soft: wait, hard: wait } : { ...WAITS, ...timing };
  const dir = queueDir(env);
  const mine = path.join(dir, `${process.pid}.json`);
  const mark = path.join(dir, `${process.pid}.run`);
  const record = { pid: process.pid, label, want, e2e, cores: 0, since: Date.now(), dir: task || taskDir() };
  // Written whole or not at all: a reader never sees half a record.
  const write = () => {
    fs.writeFileSync(`${mine}.tmp`, JSON.stringify(record));
    fs.renameSync(`${mine}.tmp`, mine);
  };
  const release = () => {
    for (const file of [mine, mark]) fs.rmSync(file, { force: true });
  };
  // The end of a run of the task that has the priority (it may have got it while the run went) is
  // the time its two hours count from. A mark that cannot be written stays as it was.
  const done = () => {
    try {
      locked(dir, () => {
        const first = priorityOf(dir);
        if (first?.dir === record.dir) writeMark(dir, first);
      });
    } catch {
      // the turn is given back all the same
    }
    release();
  };
  const calm = () => ({ cores: os.cpus().length, budget: budget(os.cpus().length), spare: budget(os.cpus().length), memory: 'ok' });
  let told = '';
  for (;;) {
    const now = env.HARNESS_QUEUE === 'calm' ? calm() : probe();
    const waited = Date.now() - record.since;
    let verdict;
    try {
      verdict = locked(dir, () => {
        const others = entries(dir).filter((entry) => entry.pid !== process.pid);
        const running = others.filter((entry) => entry.cores > 0);
        const stuck = (entry) => entry.e2e && running.some((run) => run.e2e);
        // The runs of the task that has the priority go before the others, whoever came first.
        const first = priorityOf(dir);
        if (!first) fs.rmSync(markFile(dir), { force: true });
        const prior = (entry) => Boolean(first) && entry.dir === first.dir;
        // Between two steps of its check the task has no run for a moment: the others wait that out.
        // A clock that was set back makes no mark a fresh one.
        const going = Boolean(first) && (others.some(prior) || Math.abs(Date.now() - first.seen) < PRIORITY_GAP);
        const ahead = others.some((entry) => !entry.cores && !stuck(entry) && (prior(entry) === prior(record) ? place(entry) < place(record) : prior(entry)));
        const found = decide({ want, e2e }, { ...now, running, ahead, yield: !prior(record) && going && first.dir });
        const cores = found.cores || (found.soft && waited >= soft ? found.soft : 0);
        record.cores = Math.min(cores, hold);
        write();
        if (cores && prior(record)) writeMark(dir, first);
        return { ...found, cores };
      });
    } catch (error) {
      say(`очередь: ${label} — очередь недоступна (${dir}: ${error.code}): запускаю без неё`);
      return free(want);
    }
    if (verdict.cores) {
      if (told) say(`очередь: ${label} — запускаю на ${verdict.cores} из ${now.cores} ядер`);
      return { cores: verdict.cores, held: record.cores, waited: Boolean(told), mark, release: done };
    }
    if (!patient && waited >= hard) {
      release();
      say(`очередь: ${label} — НЕ ЗАПУЩЕНО: ${verdict.wait}. Ничего не выполнялось. Займись другим и повтори позже.`);
      return null;
    }
    if (told !== verdict.wait) say(`очередь: ${label} — жду: ${verdict.wait}`);
    told = verdict.wait;
    sleep(poll);
  }
}

// What a run used the last time decides what it holds the next time.
const sharesFile = (env) => path.join(queueDir(env), 'shares.json');
function shares(env) {
  try {
    return JSON.parse(fs.readFileSync(sharesFile(env), 'utf8'));
  } catch {
    return {};
  }
}
const remembers = (env) => env.HARNESS_QUEUE !== 'off';

// The cores to hold for a run known by `key`: what it used before, or `most` the first time.
export function shareOf(key, most, env = process.env) {
  const known = remembers(env) ? Number(shares(env)[key]) : 0;
  return known > 0 ? Math.min(most, Math.floor(known)) : most;
}

// Remembers the cores a run used: `cpu` seconds of processor time over `wall` seconds. Only a run
// on its full share, with a turn of its own in the line, is worth remembering: on fewer cores a
// runner starts fewer workers, and inside another queued command the share is the outer one.
export function noteShare(key, { cpu, wall, most, cores, held }, env = process.env) {
  if (cpu === null || wall <= 0 || cores !== most || !held || !remembers(env)) return;
  const dir = queueDir(env);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    locked(dir, () => fs.writeFileSync(sharesFile(env), JSON.stringify({ ...shares(env), [key]: learned(cpu / wall, most) })));
  } catch {
    // nowhere to remember it: the run holds the full share again
  }
}

// The environment of a queued command: it sees `cores` cores, and so does everything it starts.
// A command queued from inside another one gets no more than the outer share.
export function shareEnv(cores, env = process.env) {
  return { ...env, HARNESS_CORES: String(Math.min(cores, Number(env.HARNESS_CORES) || cores)), NODE_OPTIONS: `${env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ` : ''}--require ${JSON.stringify(PRELOAD)}` };
}

// The command at a low priority, so that the person's own work goes first. Its shell leaves its
// process id in `mark`: the turn is held while the shell lives, whoever started it.
export function lowPriority(command, mark) {
  /* node:coverage ignore next */ // Windows has no nice
  if (process.platform === 'win32') return { file: 'cmd', args: ['/d', '/s', '/c', command] };
  return { file: 'nice', args: ['-n', '10', 'sh', '-c', mark ? `{ echo $$ > ${quoted(mark)}; } 2>/dev/null\n${command}` : command] };
}

// Gives the priority to the task of this folder, or takes it from whoever has it.
export function setPriority(state, env = process.env, cwd = process.cwd(), say = console.log) {
  if (!['on', 'off'].includes(state)) {
    say('очередь: приоритет включается словом on и снимается словом off: --priority on | --priority off');
    return 2;
  }
  const dir = queueDir(env);
  const mine = taskDir(cwd);
  if (state === 'on' && !fs.existsSync(mine)) {
    say(`очередь: приоритет не дан: папки ${mine} нет`);
    return 1;
  }
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return locked(dir, () => {
      const first = priorityOf(dir);
      if (state === 'off') {
        fs.rmSync(markFile(dir), { force: true });
        say(first ? `очередь: приоритет снят (был у ${first.dir})` : 'очередь: приоритета ни у кого нет');
        return 0;
      }
      if (first && first.dir !== mine) {
        say(`очередь: приоритет уже у ${first.dir}. Двум задачам сразу он не даётся: скажи об этом пользователю.`);
        return 1;
      }
      writeMark(dir, { dir: mine, since: first?.since || Date.now() });
      say(`очередь: приоритет у ${mine}. Прогоны этой задачи идут первыми и на всех ядрах, отведённых прогонам. Снимется сам через два часа без её прогонов.`);
      return 0;
    });
  } catch (error) {
    say(`очередь: приоритет не записан (${dir}: ${error.code})`);
    return 1;
  }
}

function status(dir, cores) {
  const first = priorityOf(dir);
  const all = entries(dir);
  const line = (entry) => `  ${entry.label} (pid ${entry.pid})${entry.e2e ? ', E2E' : ''}: ${entry.cores ? `идёт, держит ядер ${entry.cores}` : `ждёт, просит ${entry.want}`}`;
  return [`Очередь тяжёлых прогонов: ядер ${cores}, прогонам — ${budget(cores)}, занято ${sum(all.map((entry) => entry.cores))}.`, ...(first ? [`  приоритет: ${first.dir}`] : []), ...(all.length ? all.map(line) : ['  пусто'])].join('\n');
}

// One word after `--` is a line for the shell. Several are the words of one command, as they
// were typed: a word with a space or a shell sign in it stays one word.
const asTyped = (word) => (/^[\w@%+=:,./-]+$/.test(word) ? word : quoted(word));

export function main(argv, env = process.env, probe = machine, timing = {}) {
  const cores = os.cpus().length;
  const split = argv.indexOf('--');
  const priority = argv.indexOf('--priority');
  if (priority !== -1 && split === -1) return setPriority(argv[priority + 1], env);
  if (priority !== -1 && priority < split) {
    console.error('очередь: приоритет включается отдельной командой, без «--» и команды: node queue.mjs --priority on. Ничего не запущено.');
    return 2;
  }
  if (split === -1 && argv.length) {
    console.error('очередь: команду пиши после «--»: node queue.mjs [--e2e] [--cores N] -- <команда>. Ничего не запущено.');
    return 2;
  }
  if (split === -1 || !argv[split + 1]) {
    console.log(status(queueDir(env), cores));
    return 0;
  }
  const flags = argv.slice(0, split);
  const words = argv.slice(split + 1);
  const command = words.length === 1 ? words[0] : words.map(asTyped).join(' ');
  const e2e = flags.includes('--e2e');
  const asked = Math.floor(Number(flags[flags.indexOf('--cores') + 1]));
  // The most a run may ask for: the budget of the machine, or the outer share inside a queued command.
  const most = Number(env.HARNESS_CORES) > 0 ? Number(env.HARNESS_CORES) : budget(cores);
  const want = Math.min(most, flags.includes('--cores') && asked > 0 ? asked : e2e ? E2E_CORES : fullHere(env));
  const turn = take({ label: command.slice(0, 60), want, e2e, env, probe, ...timing });
  if (!turn) return BUSY;
  try {
    const { file, args } = lowPriority(command, turn.mark);
    return spawnSync(file, args, { stdio: 'inherit', env: shareEnv(turn.cores, env) }).status ?? 1;
  } finally {
    turn.release();
  }
}

/* node:coverage ignore next 3 */ // run as a script: the tests call main() and start the script itself
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  process.exit(main(process.argv.slice(2)));
}
