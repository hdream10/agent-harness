// state.json of an epic, what may go on by it, and the processes that work on it.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { readIf } from './plan.mjs';

export const STATUS = {
  waiting: 'ждёт',
  queued: 'ждёт лимита',
  running: 'в работе',
  interrupted: 'прервался',
  ready: 'к приёмке',
  rework: 'на доработке',
  stuck: 'застрял',
  accepted: 'принят',
  mr: 'в MR',
  merged: 'влит',
};
export const SETTLED = ['ready', 'accepted', 'mr', 'merged'];
export const ACCEPTED = ['accepted', 'mr', 'merged'];

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function readState(dir) {
  const file = path.join(dir, 'state.json');
  const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  return { mode: 'stop', hold: null, agent: { name: 'claude', home: null }, limits: {}, nodes: {}, ...saved };
}

export const entryOf = (state, id) => state.nodes[id] || { status: 'waiting' };

// Takes away a lock left by a crash: whoever took it is gone, or it has been held for longer than
// anything that runs under it takes. Says whether to try again at once.
function breakLock(lock) {
  const owner = readIf(path.join(lock, 'pid'));
  const since = fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
  if (!(Number(owner) > 0 && !alive(Number(owner))) && Date.now() - since <= 30000) return false;
  const dead = `${lock}-dead-${process.pid}`;
  try {
    fs.renameSync(lock, dead);
    // Somebody broke it first and has already taken it: give it back.
    if (readIf(path.join(dead, 'pid')) !== owner) fs.renameSync(dead, lock);
  } catch {
    // somebody was faster
  }
  fs.rmSync(dead, { recursive: true, force: true });
  return true;
}

// The one way state.json changes: under a lock, so commands and the runner never overwrite each
// other. Nothing slow runs under it. The lock comes and goes whole, with its owner's pid inside: a
// process killed at any moment leaves either no lock or one that says whose it was.
export function withState(dir, change) {
  const lock = path.join(dir, '.state-lock');
  const mine = `${lock}-${process.pid}`;
  fs.mkdirSync(mine, { recursive: true });
  fs.writeFileSync(path.join(mine, 'pid'), String(process.pid));
  for (;;) {
    try {
      fs.utimesSync(mine, new Date(), new Date());
      fs.renameSync(mine, lock);
      break;
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
      if (!breakLock(lock)) sleep(20);
    }
  }
  try {
    const state = readState(dir);
    const result = change(state, (id) => (state.nodes[id] ||= { status: 'waiting' }));
    const file = path.join(dir, 'state.json');
    // Flushed before the rename: a power loss must not leave an empty state behind.
    fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(state, null, 2)}\n`, { flush: true });
    fs.renameSync(`${file}.tmp`, file);
    return result;
  } finally {
    // Not ours any more when the machine slept here and somebody took it over.
    if (readIf(path.join(lock, 'pid')) === String(process.pid)) fs.renameSync(lock, mine);
    fs.rmSync(mine, { recursive: true, force: true });
  }
}

// The node with everything above it: holding a node holds its subtree.
function lineage(plan, id) {
  const ids = new Set([id]);
  for (const one of ids) for (const parent of plan.nodes.find((node) => node.id === one)?.parents || []) ids.add(parent);
  return [...ids];
}

// What keeps the node from starting by the owner's word: 'stop', 'pause' or nothing.
export function held(plan, state, id) {
  const holds = [state.hold, ...lineage(plan, id).map((one) => entryOf(state, one).hold)];
  return ['stop', 'pause'].find((hold) => holds.includes(hold)) || null;
}

// Whether the agent of the epic, in its profile, is the one that ran this launch or session.
export const sameAgent = (state, { agent, home }) => state.agent.name === agent && state.agent.home === home;

// Until when the agent of the epic is out of its limit; 0 when it is not.
export function limitedUntil(state, agent = state.agent.name) {
  const until = state.limits[agent] || 0;
  return until > Date.now() ? until : 0;
}

// --- processes -------------------------------------------------------------------------------

// Every process of this machine, or null where `ps` does not work.
export function processes() {
  const res = spawnSync('ps', ['-axww', '-o', 'pid=,ppid=,pgid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (res.error || res.status !== 0) return null;
  return res.stdout.split('\n').flatMap((line) => {
    const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return row ? [{ pid: Number(row[1]), ppid: Number(row[2]), pgid: Number(row[3]), command: row[4] }] : [];
  });
}

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// The processes of a launch: its prompt carries the launch id. The pid alone proves nothing — an
// agent may be a wrapper around another process, and after a reboot a pid belongs to anyone.
// Anything else may carry the bare id; the line of the prompt, `Запуск: <id>`, only a session does.
const marked = (table, run) => (run ? table.filter((row) => row.command.includes(`: ${run}`)) : []);

// What the script itself runs for a launch — checks, installs, git with its hooks — outlives a
// killed runner. Its mark is not that of a session.
export const helperMark = (run) => `epic-helper-${run}`;
const helpers = (table, run) => (run ? table.filter((row) => row.command.includes(helperMark(run))) : []);
export const helperAlive = (run, table) => helpers(table || [], run).length > 0;

export function sessionAlive(entry, table = processes()) {
  if (table && marked(table, entry.run).length) return true;
  if (!alive(entry.pid)) return false;
  if (!table) return true;
  // Caught between two programs (a wrapper replacing itself) a process shows no arguments: look
  // again before calling it dead.
  sleep(100);
  const again = processes();
  return !again || marked(again, entry.run).length > 0;
}

function signal(pid, name) {
  try {
    process.kill(pid, name);
  } catch {
    // already gone
  }
}

// The processes with everything they started. A set grows while it is walked: children of the
// children come along.
function family(table, pids) {
  const found = new Set(pids);
  for (const pid of found) for (const row of table) if (row.ppid === pid) found.add(row.pid);
  return found;
}

// Ends what a dead runner left behind for these launches.
export function endHelpers(runs, patience = 10000) {
  const table = processes() || [];
  const doomed = [...family(table, runs.flatMap((run) => helpers(table, run).map((row) => row.pid)))];
  for (const pid of doomed) signal(pid, 'SIGTERM');
  for (const end = Date.now() + patience; doomed.some(alive) && Date.now() < end; ) sleep(100);
  for (const pid of doomed) signal(pid, 'SIGKILL');
}

// Asks every launch to end, waits, then kills what is left together with its tools: they live in
// groups of their own, and only a live agent ends them itself. Says which launches survived.
export function endSessions(entries, patience = 10000) {
  const wait = (ms) => {
    for (const end = Date.now() + ms; ; sleep(100)) {
      const table = processes();
      const left = entries.filter((entry) => sessionAlive(entry, table));
      if (!left.length || Date.now() >= end) return left;
    }
  };
  const before = processes();
  const own = before?.find((row) => row.pid === process.pid)?.pgid;
  const groups = before ? entries.flatMap((entry) => marked(before, entry.run).map((row) => row.pgid)) : entries.map((entry) => entry.pid);
  for (const pgid of new Set(groups)) if (pgid > 1 && pgid !== own) signal(-pgid, 'SIGTERM');
  const stubborn = wait(patience);
  if (!stubborn.length) return [];
  const table = processes();
  const doomed = table ? family(table, stubborn.flatMap((entry) => marked(table, entry.run).map((row) => row.pid))) : stubborn.map((entry) => -entry.pid);
  for (const pid of doomed) if (Math.abs(pid) > 1 && pid !== process.pid) signal(pid, 'SIGKILL');
  return wait(2000);
}

// --- the runner ------------------------------------------------------------------------------

const pidFile = (dir) => path.join(dir, 'run.pid');
export const runnerPid = (dir) => Number(readIf(pidFile(dir))) || 0;

// A pid outlives its process: the runner has its script's name in the command line.
function isRunner(pid) {
  if (!alive(pid)) return false;
  const table = processes();
  return table ? table.some((row) => row.pid === pid && row.command.includes('epic.mjs')) : true;
}
export const runnerAlive = (dir) => isRunner(runnerPid(dir));

// Takes the place of the runner: 0, or the pid of the one that has it. `start` gives the pid to
// put there and runs under the lock, so two runners never start side by side.
export function takeRunner(dir, start) {
  for (;;) {
    const other = runnerPid(dir);
    if (other !== process.pid && isRunner(other)) return other;
    const took = withState(dir, () => {
      if (runnerPid(dir) !== other) return false; // somebody came first: look at them
      fs.writeFileSync(pidFile(dir), String(start()));
      return true;
    });
    if (took) return 0;
  }
}

// Under withState: the runner leaves its place, unless it is somebody else's already.
export function leaveRunner(dir) {
  if (runnerPid(dir) === process.pid) fs.rmSync(pidFile(dir), { force: true });
}
