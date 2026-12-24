// The queue of heavy runs: the shares of the cores, the fifth left to the person, short memory,
// waiting, the record of who runs, and what a run learns about its own share.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { baseEnv, cleanup, newDir, realCores } from './helpers.mjs';
import { bootTime, sharedTmp } from '../plugin/scripts/lib.mjs';
import { BUSY, WAITS, budget, cpuSeconds, decide, entries, fullHere, fullShare, idleCores, learned, lowPriority, machine, main, memoryFromLevel, memoryFromPart, noteShare, queueDir, shareEnv, shareOf, take } from '../plugin/scripts/queue.mjs';

after(cleanup);

const script = path.resolve(import.meta.dirname, '../plugin/scripts/queue.mjs');
const free = { cores: 10, budget: 8, spare: 8, memory: 'ok' };
const busy = { ...free, spare: 0 };

// A home of its own for every test, with the queue switched on.
function queueEnv() {
  const env = { ...baseEnv, HARNESS_HOME: newDir('queue-home') };
  delete env.HARNESS_QUEUE;
  return env;
}
const dirOf = (env) => path.join(env.HARNESS_HOME, 'queue');
// Records of this session of the machine: a minute old, in the order of `at`.
const EARLIER = Date.now() - 60000;
function plant(env, { at = 1, ...entry }) {
  fs.mkdirSync(dirOf(env), { recursive: true });
  fs.writeFileSync(path.join(dirOf(env), `${entry.pid}.json`), JSON.stringify({ label: 'other', want: 4, e2e: false, cores: 0, since: EARLIER + at, ...entry }));
}
// Another run that is alive: pid 1 is always there and is not ours to signal.
const OTHER = 1;
const gone = () => spawnSync('true').pid;
const quick = { poll: 5, soft: 40, hard: 80 };
// A run on its full share, with a turn of its own.
const whole = { most: 4, cores: 4, held: 4 };
function heard() {
  const lines = [];
  return { lines, say: (line) => lines.push(line) };
}
const until = (ready, what) => {
  const end = Date.now() + 10000;
  while (!ready()) {
    assert.ok(Date.now() < end, `не дождался: ${what}`);
    spawnSync('sleep', ['0.05']);
  }
};

describe('queue: shares', () => {
  test('a fifth of the cores stays with the person, a full run takes half of the rest', () => {
    assert.deepEqual([1, 2, 4, 8, 10, 12, 14].map(budget), [1, 1, 3, 6, 8, 10, 11]);
    assert.deepEqual([1, 2, 4, 10, 14].map(fullShare), [1, 1, 2, 4, 6]);
  });

  test('a run starts on its share, on what is left, or waits', () => {
    const now = (over = {}) => ({ ...free, running: [], ahead: false, ...over });
    assert.deepEqual(decide({ want: 4 }, now()), { cores: 4 });
    assert.deepEqual(decide({ want: 4 }, now({ running: [{ cores: 5 }] })), { cores: 3 }, 'в бюджете осталось три');
    assert.deepEqual(decide({ want: 4 }, now({ spare: 2.7 })), { cores: 2 }, 'машина свободна на два ядра');
    assert.deepEqual(decide({ want: 1 }, now({ spare: 1 })), { cores: 1 });
    assert.deepEqual(decide({ want: 4 }, now({ spare: 1.9 })), { cores: 2 }, 'простой измерен, а не посчитан: без малого два ядра — это два');
    assert.deepEqual(decide({ want: 4 }, now({ spare: 1.7 })), { wait: 'машина занята', soft: 2 });
    assert.match(decide({ want: 4 }, now({ running: [{ cores: 7 }] })).wait, /ядра заняты/);
    assert.match(decide({ want: 4 }, now({ ahead: true })).wait, /раньше в очереди/);
    // A machine of one or two cores that is idle starts the run: the idle part is never a whole core.
    assert.deepEqual(decide({ want: 1 }, now({ cores: 2, budget: 1, spare: 0.95 })), { cores: 1 });
    assert.deepEqual(decide({ want: 1 }, now({ cores: 1, budget: 1, spare: 0.98 })), { cores: 1 });
  });

  test('short memory: one run at a time on its least share, none when it is critical', () => {
    const now = (over = {}) => ({ ...free, running: [], ahead: false, ...over });
    assert.deepEqual(decide({ want: 4 }, now({ memory: 'tight' })), { cores: 2 });
    assert.match(decide({ want: 4 }, now({ memory: 'tight', running: [{ cores: 1 }] })).wait, /по одному/);
    assert.deepEqual(decide({ want: 4 }, now({ memory: 'out' })), { wait: 'память на исходе' });
    assert.deepEqual([1, 2, 3, 4].map(memoryFromLevel), ['ok', 'tight', 'tight', 'out']);
    assert.deepEqual([0.5, 0.1, 0.01].map(memoryFromPart), ['ok', 'tight', 'out']);
  });

  test('two E2E runs do not go side by side', () => {
    const now = { ...free, ahead: false, running: [{ cores: 2, e2e: true }] };
    assert.match(decide({ want: 2, e2e: true }, now).wait, /E2E/);
    assert.deepEqual(decide({ want: 2 }, now), { cores: 2 });
  });

  test('a run holds the cores it used, with a fifth on top, within the full share', () => {
    assert.equal(learned(3.9, 4), 4, 'больше полной доли не держит');
    assert.equal(learned(1.1, 4), 2);
    assert.equal(learned(2.4, 4), 3);
    assert.equal(learned(0.05, 4), 1);
  });

  test('processor time is read from `times` of the shell', () => {
    assert.equal(cpuSeconds('0m0.002s 0m0.004s\n1m2.500s 0m0,250s\n'), 62.75);
    assert.equal(cpuSeconds('0m0.002s 0m0.004s'), null);
    assert.equal(cpuSeconds('no such command\nnonsense'), null);
    assert.equal(cpuSeconds(undefined), null);
  });

  test('idle cores are counted from the counters of the system', () => {
    const ticks = [[{ times: { user: 100, idle: 100 } }, { times: { user: 100, idle: 100 } }], [{ times: { user: 150, idle: 150 } }, { times: { user: 200, idle: 100 } }, { times: { user: 0, idle: 50 } }]];
    // 100 idle ticks out of 250 over three cores.
    assert.equal(idleCores(1, () => ticks.shift()).toFixed(2), '1.20', 'первое простаивало наполовину, второе занято, третье появилось и простаивает');
    const still = () => [{ times: { user: 5, idle: 5 } }];
    assert.equal(idleCores(1, still), 1, 'счётчики не сдвинулись: считаем свободным');
  });

  test('the machine: its cores, the fifth taken off what is idle, the memory as the system names it', () => {
    const cores = os.cpus().length;
    const seen = machine({ idle: () => cores, level: () => 'tight' });
    assert.deepEqual(seen, { cores, budget: budget(cores), spare: budget(cores), memory: 'tight' }, 'на простаивающей машине прогонам свободен весь их бюджет');
    assert.equal(machine({ idle: () => 1.5, level: () => 'ok' }).spare, 1.5 - (cores - budget(cores)));
    const real = machine();
    assert.ok(real.spare <= real.budget && ['ok', 'tight', 'out'].includes(real.memory));
  });

  test('how long a run waits by default', () => {
    assert.deepEqual({ ...WAITS }, { poll: 5000, soft: 5 * 60 * 1000, hard: 20 * 60 * 1000 });
  });

  test('the line is kept where a sandboxed session can write too; HARNESS_HOME moves it', () => {
    assert.equal(queueDir({}), path.join(sharedTmp(), 'queue'));
    assert.match(sharedTmp(), /[\\/]harness-\w+$/);
    assert.ok(!sharedTmp().startsWith(os.homedir()));
    assert.equal(queueDir({ HARNESS_HOME: '/somewhere' }), path.join('/somewhere', 'queue'));
  });
});

describe('queue: the line', () => {
  test('a free machine gives the share at once, and the record goes away with the run', () => {
    const env = queueEnv();
    const { lines, say } = heard();
    const turn = take({ label: 'tests', want: 4, env, probe: () => free, say });
    assert.deepEqual([turn.cores, turn.held, turn.waited], [4, 4, false]);
    assert.deepEqual(lines, []);
    assert.deepEqual(entries(dirOf(env)).map((entry) => [entry.pid, entry.label, entry.cores]), [[process.pid, 'tests', 4]]);
    turn.release();
    assert.deepEqual(entries(dirOf(env)), []);
    assert.deepEqual(fs.readdirSync(dirOf(env)), [], 'после прогона в очереди ничего не остаётся');
  });

  test('a run known to use fewer cores sees its share and holds only what it uses', () => {
    const env = queueEnv();
    const turn = take({ label: 'lint', want: 4, hold: 1, env, probe: () => free });
    assert.deepEqual([turn.cores, turn.held], [4, 1]);
    assert.deepEqual(entries(dirOf(env)).map((entry) => entry.cores), [1]);
    turn.release();
    // On a busy machine it sees less, and does not hold more than it sees.
    const tight = take({ label: 'tests', want: 4, hold: 3, env, probe: () => ({ ...free, spare: 2 }) });
    assert.deepEqual([tight.cores, tight.held], [2, 2]);
    tight.release();
  });

  test('a busy machine is waited out, then the run starts on its least share', () => {
    const env = queueEnv();
    const { lines, say } = heard();
    const started = Date.now();
    const turn = take({ label: 'tests', want: 4, env, probe: () => busy, say, ...quick });
    assert.deepEqual([turn.cores, turn.waited], [2, true]);
    assert.ok(Date.now() - started >= quick.soft);
    assert.deepEqual(lines, ['очередь: tests — жду: машина занята', 'очередь: tests — запускаю на 2 из 10 ядер'], 'причина названа один раз');
    turn.release();
  });

  test('the machine gets free while the run waits: it starts on its full share', () => {
    const env = queueEnv();
    const states = [busy, busy, free];
    const turn = take({ label: 'tests', want: 4, env, probe: () => states.shift(), say: () => {}, ...quick, soft: 60000 });
    assert.equal(turn.cores, 4);
    turn.release();
  });

  test('short memory is not waited out: the run gives up and leaves no record', () => {
    const env = queueEnv();
    const { lines, say } = heard();
    assert.equal(take({ label: 'tests', want: 4, env, probe: () => ({ ...free, memory: 'out' }), say, ...quick }), null);
    assert.match(lines.at(-1), /^очередь: tests — НЕ ЗАПУЩЕНО: память на исходе\. Ничего не выполнялось/);
    assert.deepEqual(entries(dirOf(env)), []);
  });

  test('a patient run waits as long as it takes', () => {
    const env = queueEnv();
    plant(env, { pid: OTHER, cores: 7 });
    let looks = 0;
    const probe = () => {
      looks += 1;
      if (looks === 6) fs.rmSync(path.join(dirOf(env), `${OTHER}.json`));
      return free;
    };
    const turn = take({ label: 'tests', want: 4, patient: true, env, probe, say: () => {}, poll: 5, soft: 1, hard: 1 });
    assert.equal(turn.cores, 4);
    assert.ok(looks >= 6, 'срок вышел давно, а прогон дождался');
    turn.release();
  });

  test('runs of other processes hold their shares; an earlier one that waits goes first', () => {
    const env = queueEnv();
    plant(env, { pid: OTHER, cores: 7 });
    const { lines, say } = heard();
    assert.equal(take({ label: 'tests', want: 4, env, probe: () => free, say, ...quick }), null);
    assert.match(lines[0], /жду: ядра заняты другими прогонами/);

    plant(env, { pid: OTHER, cores: 0 });
    assert.equal(take({ label: 'tests', want: 4, env, probe: () => free, say, ...quick }), null);
    assert.match(lines.at(-1), /раньше в очереди стоит другой прогон/);

    // One that came later does not stand in the way.
    plant(env, { pid: OTHER, cores: 0, since: Date.now() + 60000 });
    const turn = take({ label: 'tests', want: 4, env, probe: () => free, say, ...quick });
    assert.equal(turn.cores, 4);
    turn.release();
  });

  test('an E2E run that waits for another E2E run does not hold the others back', () => {
    const env = queueEnv();
    const waiting = spawn('sleep', ['30']);
    try {
      plant(env, { pid: OTHER, cores: 2, e2e: true });
      plant(env, { pid: waiting.pid, cores: 0, e2e: true });
      assert.equal(take({ label: 'e2e', want: 2, e2e: true, env, probe: () => free, say: () => {}, ...quick }), null);
      const turn = take({ label: 'tests', want: 4, env, probe: () => free, say: () => {}, ...quick });
      assert.equal(turn.cores, 4);
      turn.release();
    } finally {
      waiting.kill();
    }
  });

  test('records of dead runs, broken records and other files are not runs', () => {
    const env = queueEnv();
    assert.deepEqual(entries(dirOf(env)), [], 'очереди ещё нет');
    plant(env, { pid: gone(), cores: 8 });
    plant(env, { pid: OTHER, cores: 1, at: 5 });
    plant(env, { pid: process.pid, cores: 1, at: 5 });
    fs.writeFileSync(path.join(dirOf(env), '77.json'), '{ half');
    fs.writeFileSync(path.join(dirOf(env), 'shares.json'), '{}');
    assert.deepEqual(entries(dirOf(env)).map((entry) => entry.pid), [OTHER, process.pid], 'кто раньше; в одну миллисекунду — по номеру процесса');
    assert.deepEqual(fs.readdirSync(dirOf(env)).sort(), [`${OTHER}.json`, `${process.pid}.json`, 'shares.json'].sort());
  });

  // After a restart the process ids are handed out anew: an old record would pass for a live run
  // of whoever got the id, and hold the line for every session.
  test('a record from before the machine was started is nobody\'s, whoever has its process id now', () => {
    const env = queueEnv();
    plant(env, { pid: OTHER, cores: 8, since: Date.now() - (os.uptime() + 3600) * 1000 });
    plant(env, { pid: process.pid, cores: 0, since: 1 });
    assert.deepEqual(entries(dirOf(env)), []);
    // A sandbox may not let the system say when it was started: then no record is too old.
    assert.equal(bootTime(() => { throw new Error('EPERM'); }), 0);
    assert.ok(Math.abs(bootTime() - (Date.now() - os.uptime() * 1000)) < 5000);
    assert.deepEqual(fs.readdirSync(dirOf(env)), []);
    const turn = take({ label: 'tests', want: 4, env, probe: () => free, ...quick });
    assert.equal(turn.cores, 4);
    turn.release();
  });

  test('a run whose process was killed holds its share while the shell of its command lives', () => {
    const env = queueEnv();
    const dir = dirOf(env);
    const dead = (pid) => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    };
    // Started through a shell that is gone at once: a killed process of ours would stay on as a
    // zombie, and a zombie still answers a signal.
    const started = spawnSync('sh', ['-c', `node "${script}" --cores 1 -- 'exec sleep 30' >/dev/null 2>&1 & echo $!`], { env: { ...env, HARNESS_QUEUE: 'calm' }, encoding: 'utf8' });
    const run = Number(started.stdout);
    const mark = path.join(dir, `${run}.run`);
    let shell = 0;
    try {
      until(() => fs.existsSync(mark) && fs.readFileSync(mark, 'utf8').trim(), 'команда не началась');
      shell = Number(fs.readFileSync(mark, 'utf8'));
      process.kill(run, 'SIGKILL');
      until(() => dead(run), 'процесс очереди не умер');
      assert.deepEqual(entries(dir).map((entry) => [entry.pid, entry.cores]), [[run, 1]], 'команда ещё идёт: доля занята');
      process.kill(shell, 'SIGKILL');
      until(() => entries(dir).length === 0, 'запись не ушла вместе с командой');
      assert.deepEqual(fs.readdirSync(dir), []);
    } finally {
      for (const pid of [run, shell]) if (pid && !dead(pid)) process.kill(pid, 'SIGKILL');
    }
  });

  test('a lock nobody released is taken over, a fresh one is waited for', () => {
    const env = queueEnv();
    const lock = path.join(dirOf(env), 'lock');
    fs.mkdirSync(lock, { recursive: true });
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(lock, old, old);
    take({ label: 'tests', want: 1, env, probe: () => free }).release();

    fs.mkdirSync(lock);
    spawn('sh', ['-c', `sleep 0.3; rmdir "${lock}"`], { stdio: 'ignore', detached: true }).unref();
    const started = Date.now();
    take({ label: 'tests', want: 1, env, probe: () => free }).release();
    assert.ok(Date.now() - started >= 200, 'ждал, пока замок отдадут');
    assert.ok(!fs.existsSync(lock));
  });

  test('the folder of the line went away while a run waited: it is made again, the run keeps its place', () => {
    const env = queueEnv();
    const states = [busy, busy, free];
    const probe = () => {
      if (states.length === 2) fs.rmSync(dirOf(env), { recursive: true, force: true });
      return states.shift();
    };
    const turn = take({ label: 'tests', want: 4, env, probe, say: () => {}, ...quick, soft: 60000 });
    assert.equal(turn.cores, 4);
    assert.deepEqual(entries(dirOf(env)).map((entry) => entry.cores), [4]);
    turn.release();
  });

  test('where the line cannot be kept the run says so and gets what it asks', () => {
    const blocked = path.join(newDir('queue-file'), 'file');
    fs.writeFileSync(blocked, '');
    const { lines, say } = heard();
    const started = Date.now();
    const turn = take({ label: 'tests', want: 3, env: { ...baseEnv, HARNESS_QUEUE: '', HARNESS_HOME: blocked }, probe: () => busy, say });
    assert.deepEqual([turn.cores, turn.held], [3, 0]);
    assert.ok(Date.now() - started < 5000, 'не ждёт и не крутится на месте');
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^очередь: tests — очередь недоступна \(.+: ENOTDIR\): запускаю без неё$/, 'причина названа как есть');
    turn.release();
  });

  test('with the queue switched off the run gets what it asks, and nothing is kept', () => {
    const never = () => assert.fail('машину не спрашивают');
    const off = { ...queueEnv(), HARNESS_QUEUE: 'off' };
    const turn = take({ label: 'tests', want: 3, env: off, probe: never });
    assert.equal(turn.cores, 3);
    turn.release();
    noteShare('repo:test', { cpu: 5, wall: 10, ...whole }, off);
    assert.ok(!fs.existsSync(dirOf(off)));
  });

  // A queued command that queues another one (a script that calls the queue, a verify put in the
  // queue) used to wait for its own parent until the wait ran out.
  test('inside a queued command a run does not stand in the line again: it gets the outer share', () => {
    const env = queueEnv();
    const never = () => assert.fail('машину не спрашивают');
    const inner = take({ label: 'tests', want: 4, env: { ...env, HARNESS_CORES: '2' }, probe: never });
    assert.deepEqual([inner.cores, inner.held], [2, 0]);
    assert.equal(take({ label: 'tests', want: 1, env: { ...env, HARNESS_CORES: '2' }, probe: never }).cores, 1);
    assert.ok(!fs.existsSync(dirOf(env)));

    const out = path.join(newDir('queue-out'), 'seen');
    const probe = () => ({ ...free, budget: 64, spare: 64 });
    const show = `node -e "fs.writeFileSync('${out}', process.env.HARNESS_CORES + ' ' + os.availableParallelism())"`;
    // The inner command gets the whole outer share: the cores it sees are that share already, and
    // a fifth and a half are not taken off them a second time.
    const outer = Math.min(budget(os.cpus().length), 2);
    assert.equal(main(['--cores', '2', '--', 'node', script, '--', show], env, probe, quick), 0);
    assert.equal(fs.readFileSync(out, 'utf8'), `${outer} ${outer}`);
    assert.deepEqual(entries(dirOf(env)), []);
    assert.equal(fullHere({ HARNESS_CORES: '4' }), 4);
    assert.equal(fullHere({}), fullShare(os.cpus().length));
  });

  test('the tests of the harness may shorten the wait, and take the machine as free', () => {
    const env = { ...queueEnv(), HARNESS_QUEUE_WAIT: '20' };
    const started = Date.now();
    assert.equal(take({ label: 'tests', want: 4, env, probe: () => ({ ...free, memory: 'out' }), say: () => {} }), null);
    assert.ok(Date.now() - started < 5000);
    const calm = take({ label: 'tests', want: 1, env: { ...queueEnv(), HARNESS_QUEUE: 'calm' }, probe: () => assert.fail('машину не спрашивают') });
    assert.deepEqual([calm.cores, calm.held], [1, 1]);
    calm.release();
  });
});

describe('queue: what a run learns', () => {
  test('the cores a run used are held for it the next time', () => {
    const env = queueEnv();
    assert.equal(shareOf('repo:test', 4, env), 4, 'первый раз — полная доля');
    noteShare('repo:test', { cpu: 12, wall: 10, ...whole }, env);
    assert.equal(shareOf('repo:test', 4, env), 2);
    assert.equal(shareOf('repo:test', 1, env), 1, 'не больше полной доли этой машины');
    assert.equal(shareOf('repo:lint', 4, env), 4, 'у каждого шага своя');
    noteShare('repo:lint', { cpu: 39, wall: 10, ...whole }, env);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dirOf(env), 'shares.json'), 'utf8')), { 'repo:test': 2, 'repo:lint': 4 });
    assert.deepEqual(fs.readdirSync(dirOf(env)), ['shares.json'], 'замок отдан');
  });

  test('a run that was not measured, and a home closed for writing, change nothing', () => {
    const env = queueEnv();
    noteShare('repo:test', { cpu: null, wall: 10, ...whole }, env);
    noteShare('repo:test', { cpu: 5, wall: 0, ...whole }, env);
    // On fewer cores than the full share a runner starts fewer workers: what it used there would
    // pull the share down for good. Inside another queued command the turn is not its own.
    noteShare('repo:test', { cpu: 5, wall: 10, most: 4, cores: 3, held: 3 }, env);
    noteShare('repo:test', { cpu: 5, wall: 10, most: 4, cores: 4, held: 0 }, env);
    assert.ok(!fs.existsSync(dirOf(env)));
    const blocked = path.join(newDir('queue-file'), 'file');
    fs.writeFileSync(blocked, '');
    const closed = { ...baseEnv, HARNESS_QUEUE: '', HARNESS_HOME: blocked };
    noteShare('repo:test', { cpu: 5, wall: 10, ...whole }, closed);
    assert.equal(shareOf('repo:test', 4, closed), 4);
    fs.mkdirSync(dirOf(env), { recursive: true });
    fs.writeFileSync(path.join(dirOf(env), 'shares.json'), '{ "repo:test": "много" }');
    assert.equal(shareOf('repo:test', 4, env), 4, 'нечитаемое число — полная доля');
  });
});

describe('queue: the command', () => {
  test('a queued command and everything it starts see only its share of the cores', () => {
    const count = (env) => spawnSync('node', ['-e', 'console.log(os.cpus().length, os.availableParallelism(), require("child_process").execSync("node -p \\"os.cpus().length\\"").toString().trim())'], { env, encoding: 'utf8' }).stdout.trim();
    const real = realCores;
    assert.equal(count(shareEnv(1, baseEnv)), '1 1 1');
    assert.equal(count(shareEnv(real + 5, baseEnv)), `${real} ${real} ${real}`, 'больше, чем есть, не покажет');
    assert.equal(count({ ...shareEnv(1, baseEnv), HARNESS_CORES: '' }), count({ ...baseEnv, HARNESS_CORES: '', NODE_OPTIONS: '' }), 'без доли ничего не меняет');
    // Queued from inside another queued command: no more than the outer share.
    assert.equal(shareEnv(4, { HARNESS_CORES: '2' }).HARNESS_CORES, '2');
    assert.equal(shareEnv(1, { HARNESS_CORES: '2' }).HARNESS_CORES, '1');
    assert.equal(shareEnv(4, {}).HARNESS_CORES, '4');
    assert.match(shareEnv(2, { NODE_OPTIONS: '--no-warnings' }).NODE_OPTIONS, /^--no-warnings --require ".*cores\.cjs"$/);
    assert.deepEqual(lowPriority('make test'), { file: 'nice', args: ['-n', '10', 'sh', '-c', 'make test'] });
    assert.deepEqual(lowPriority('make test', "/tmp/it's/7.run").args.at(-1), "{ echo $$ > '/tmp/it'\\''s/7.run'; } 2>/dev/null\nmake test");
  });

  test('the script runs the command in its turn and gives back its code', () => {
    const env = queueEnv();
    const out = path.join(newDir('queue-out'), 'seen');
    const seen = () => fs.readFileSync(out, 'utf8').trim();
    const show = `node -e "fs.writeFileSync('${out}', os.availableParallelism() + ' ' + process.env.HARNESS_CORES)"`;
    const probe = () => ({ ...free, budget: 64, spare: 64 });
    const full = Math.min(budget(os.cpus().length), fullShare(os.cpus().length));

    assert.equal(main(['--', show], env, probe), 0);
    assert.equal(seen(), `${full} ${full}`);
    assert.equal(main(['--cores', '1', '--', show], env, probe), 0);
    assert.equal(seen(), '1 1');
    assert.equal(main(['--e2e', '--', show], env, probe), 0);
    assert.equal(seen().split(' ')[1], String(Math.min(budget(os.cpus().length), 2)));
    assert.equal(main(['--cores', 'many', '--', show], env, probe), 0);
    assert.equal(seen(), `${full} ${full}`, 'непонятное число — полная доля');

    assert.equal(main(['--', 'exit', '3'], env, probe), 3);
    assert.equal(main(['--', 'kill -9 $$'], env, probe), 1, 'команду убили: не ноль');
    assert.equal(main(['--', 'true'], env, () => ({ ...free, memory: 'out' }), { ...quick, say: () => {} }), BUSY);
    assert.deepEqual(entries(dirOf(env)), [], 'после команды записи не остаётся');
  });

  test('an E2E run is on record as one: a second one waits for it', () => {
    const env = queueEnv();
    const out = path.join(newDir('queue-out'), 'record');
    const probe = () => ({ ...free, budget: 64, spare: 64 });
    const copy = `cat '${dirOf(env)}/${process.pid}.json' > '${out}'`;
    assert.equal(main(['--e2e', '--', copy], env, probe), 0);
    assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).e2e, true);
    assert.equal(main(['--', copy], env, probe), 0);
    assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).e2e, false);
  });

  // `-- jest -t "adds an item"` used to reach the shell as `jest -t adds an item`, and a `|` in a
  // word started a pipe.
  test('the words of a command reach it as they were typed', () => {
    const env = queueEnv();
    const out = path.join(newDir('queue-out'), 'words');
    const probe = () => ({ ...free, budget: 64, spare: 64 });
    const save = 'fs.writeFileSync(process.argv[1], process.argv.slice(2).join("\\n"))';
    const words = ['login form', 'a|b', "it's", '$HOME', '--grep=x', 'plain'];
    assert.equal(main(['--', 'node', '-e', save, out, ...words], env, probe), 0);
    assert.deepEqual(fs.readFileSync(out, 'utf8').split('\n'), words);
    // One word is a line for the shell, with everything a shell does.
    assert.equal(main(['--', `echo one two | tr ' ' '-' > '${out}'`], env, probe), 0);
    assert.equal(fs.readFileSync(out, 'utf8'), 'one-two\n');
    assert.equal(main(['--', 'CHECK=1', 'sh', '-c', `echo "$CHECK" > '${out}'`], env, probe), 0, 'переменная перед командой остаётся переменной');
    assert.equal(fs.readFileSync(out, 'utf8'), '1\n');
  });

  test('words without `--` are not a command: nothing runs, and the script says how to write it', () => {
    const env = queueEnv();
    const out = path.join(newDir('queue-out'), 'ran');
    const wrong = spawnSync('node', [script, 'touch', out], { env, encoding: 'utf8' });
    assert.equal(wrong.status, 2);
    assert.match(wrong.stderr, /команду пиши после «--».+Ничего не запущено/);
    assert.ok(!fs.existsSync(out));
  });

  test('without a command the script shows who runs and who waits', () => {
    const env = queueEnv();
    const empty = spawnSync('node', [script], { env, encoding: 'utf8' });
    assert.equal(empty.status, 0);
    assert.match(empty.stdout, new RegExp(`^Очередь тяжёлых прогонов: ядер ${realCores}, прогонам — ${budget(realCores)}, занято 0\\.\\n  пусто\\n$`));
    plant(env, { pid: OTHER, label: 'verify test', cores: 4 });
    plant(env, { pid: process.pid, label: 'e2e', want: 2, e2e: true, at: 9 });
    const shown = spawnSync('node', [script, '--'], { env, encoding: 'utf8' }).stdout;
    assert.match(shown, /занято 4\.\n {2}verify test \(pid 1\): идёт, держит ядер 4\n {2}e2e \(pid \d+\), E2E: ждёт, просит 2\n$/);
  });
});
