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
import { runTests, testArgs } from '../plugin/scripts/core-options.cjs';
import { BUSY, WAITS, budget, cpuSeconds, decide, entries, fullHere, fullShare, idleCores, learned, lowPriority, machine, main, memoryFromLevel, memoryFromPart, noteShare, priorityOf, queueDir, setPriority, shareEnv, shareOf, take, taskDir } from '../plugin/scripts/queue.mjs';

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
    assert.equal(fullHere(queueEnv()), fullShare(os.cpus().length));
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

// The person may give one task the priority: to finish it sooner, the others wait.
describe('queue: the priority of one task', () => {
  const HOUR = 60 * 60 * 1000;
  const first = (env, dir, over = {}) => {
    fs.mkdirSync(dirOf(env), { recursive: true });
    fs.writeFileSync(path.join(dirOf(env), 'priority.json'), JSON.stringify({ dir, since: Date.now(), seen: Date.now(), ...over }));
  };

  test('it is given to the task of the folder, to one task at a time, and taken away by a word', () => {
    const env = queueEnv();
    const [one, two] = [newDir('task-one'), newDir('task-two')];
    const { lines, say } = heard();
    assert.equal(setPriority('on', env, one, say), 0);
    assert.match(lines.at(-1), /^очередь: приоритет у .+task-one.*\. Прогоны этой задачи идут первыми/);
    assert.equal(priorityOf(dirOf(env)).dir, taskDir(one));
    // inside the task: any folder of its working copy is the task
    assert.equal(taskDir(import.meta.dirname), path.resolve(import.meta.dirname, '..'));

    assert.equal(setPriority('on', env, two, say), 1);
    assert.match(lines.at(-1), /приоритет уже у .+task-one.*Двум задачам сразу он не даётся/);
    assert.equal(priorityOf(dirOf(env)).dir, taskDir(one));
    const since = priorityOf(dirOf(env)).since;
    assert.equal(setPriority('on', env, one, say), 0, 'той же задаче — ещё раз можно');
    assert.equal(priorityOf(dirOf(env)).since, since);

    assert.equal(setPriority('off', env, two, say), 0, 'снять может любая сессия: это слово пользователя');
    assert.match(lines.at(-1), /приоритет снят \(был у .+task-one/);
    assert.equal(priorityOf(dirOf(env)), null);
    assert.equal(setPriority('off', env, two, say), 0);
    assert.match(lines.at(-1), /приоритета ни у кого нет/);
    assert.equal(setPriority('maybe', env, one, say), 2);
    assert.match(lines.at(-1), /--priority on \| --priority off/);
    // a folder that is not there: said so, and nobody gets the priority
    const gone = path.join(one, 'gone');
    assert.equal(taskDir(gone), gone);
    assert.equal(setPriority('on', env, gone, say), 1);
    assert.match(lines.at(-1), /приоритет не дан: папки .+gone нет/);
    assert.equal(priorityOf(dirOf(env)), null);

    const blocked = path.join(newDir('queue-file'), 'file');
    fs.writeFileSync(blocked, '');
    assert.equal(setPriority('on', { ...baseEnv, HARNESS_QUEUE: '', HARNESS_HOME: blocked }, one, say), 1);
    assert.match(lines.at(-1), /приоритет не записан \(.+: ENOTDIR\)/);
  });

  test('its runs stand first in the line, whoever came earlier, and the others do not start meanwhile', () => {
    const env = queueEnv();
    first(env, '/task');
    // An ordinary run came earlier and waits: the run of the task does not stand behind it.
    plant(env, { pid: OTHER, cores: 0, dir: '/other' });
    const turn = take({ label: 'tests', want: 4, task: '/task', env, probe: () => free, ...quick });
    assert.equal(turn.cores, 4);
    // While it runs, an ordinary run does not start, though there is room for it.
    const { lines, say } = heard();
    fs.rmSync(path.join(dirOf(env), `${OTHER}.json`));
    plant(env, { pid: OTHER, cores: 2, dir: '/task' });
    turn.release();
    assert.equal(take({ label: 'lint', want: 2, task: '/other', env, probe: () => free, say, ...quick }), null);
    assert.match(lines[0], /жду: идёт задача с приоритетом \(\/task\)/);
    // And while a run of the task only waits for its turn: a later one of it, too.
    plant(env, { pid: OTHER, cores: 0, dir: '/task', since: Date.now() + HOUR });
    assert.equal(take({ label: 'lint', want: 2, task: '/other', env, probe: () => free, say: () => {}, ...quick }), null);
    // Even one that waits behind another task's E2E run: the others do not go round it.
    first(env, '/task', { seen: Date.now() - HOUR });
    plant(env, { pid: OTHER, cores: 0, e2e: true, dir: '/task' });
    plant(env, { pid: process.ppid, cores: 2, e2e: true, dir: '/elsewhere' });
    assert.equal(take({ label: 'lint', want: 2, task: '/other', env, probe: () => free, say, ...quick }), null);
    assert.match(lines.at(-1), /идёт задача с приоритетом/);
    fs.rmSync(path.join(dirOf(env), `${process.ppid}.json`));
    first(env, '/task');
    // Two runs of the task itself go in the order they came.
    plant(env, { pid: OTHER, cores: 0, dir: '/task' });
    assert.equal(take({ label: 'tests', want: 2, task: '/task', env, probe: () => free, say, ...quick }), null);
    assert.match(lines.at(-1), /раньше в очереди стоит другой прогон/);
  });

  test('between two steps of its check the others still wait: for ten seconds after its run', () => {
    const env = queueEnv();
    first(env, '/task', { seen: Date.now() - HOUR });
    take({ label: 'verify lint', want: 4, task: '/task', env, probe: () => free }).release();
    assert.deepEqual(entries(dirOf(env)), [], 'прогон задачи кончился, очередь пуста');
    const { lines, say } = heard();
    assert.equal(take({ label: 'tests', want: 2, task: '/other', env, probe: () => free, say, ...quick }), null);
    assert.match(lines[0], /жду: идёт задача с приоритетом \(\/task\)/);
    // the next step of the task itself goes at once
    take({ label: 'verify test', want: 4, task: '/task', env, probe: () => free }).release();
    // ten seconds later the others go
    first(env, '/task', { seen: Date.now() - 11 * 1000 });
    assert.ok(take({ label: 'tests', want: 2, task: '/other', env, probe: () => free, say: () => {}, ...quick }), 'через десять секунд обычный прогон идёт');
    for (const entry of entries(dirOf(env))) fs.rmSync(path.join(dirOf(env), `${entry.pid}.json`));
    // a clock that was set back: the mark from the future holds nobody
    first(env, '/task', { seen: Date.now() + HOUR });
    assert.ok(take({ label: 'tests', want: 2, task: '/other', env, probe: () => free, say: () => {}, ...quick }), 'метка из будущего никого не держит');
    for (const entry of entries(dirOf(env))) fs.rmSync(path.join(dirOf(env), `${entry.pid}.json`));
    // The priority given while a step of the task runs: the end of that step counts, too.
    fs.rmSync(path.join(dirOf(env), 'priority.json'));
    const step = take({ label: 'verify lint', want: 4, task: '/task', env, probe: () => free });
    first(env, '/task', { seen: Date.now() - HOUR });
    step.release();
    assert.ok(Date.now() - priorityOf(dirOf(env)).seen < 5000);
    assert.equal(take({ label: 'tests', want: 2, task: '/other', env, probe: () => free, say: () => {}, ...quick }), null);
    // A mark that cannot be written: the turn is given back all the same.
    const stuck = take({ label: 'verify test', want: 4, task: '/task', env, probe: () => free });
    fs.mkdirSync(path.join(dirOf(env), 'priority.json.tmp'));
    stuck.release();
    assert.deepEqual(entries(dirOf(env)), []);
  });

  test('runs that are going already are left to finish: the run of the task waits for the room', () => {
    const env = queueEnv();
    first(env, '/task');
    plant(env, { pid: OTHER, cores: 7, dir: '/other' });
    const { lines, say } = heard();
    assert.equal(take({ label: 'tests', want: 8, task: '/task', env, probe: () => free, say, ...quick }), null);
    assert.match(lines[0], /жду: ядра заняты другими прогонами/);
    assert.deepEqual(entries(dirOf(env)).map((entry) => entry.pid), [OTHER], 'чужой прогон на месте');
  });

  test('without the priority nothing changes; a run of the task asks for the whole budget', () => {
    const env = queueEnv();
    const here = taskDir(process.cwd());
    const cores = os.cpus().length;
    assert.equal(fullHere(env), fullShare(cores));
    first(env, '/elsewhere');
    assert.equal(fullHere(env), fullShare(cores), 'приоритет у другой задачи');
    first(env, here);
    assert.equal(fullHere(env), budget(cores));
    assert.equal(fullHere({ ...env, HARNESS_CORES: '3' }), 3, 'внутри команды из очереди — доля внешней');
    assert.equal(fullHere({ ...env, HARNESS_QUEUE: 'off' }), fullShare(cores));

    const out = path.join(newDir('queue-out'), 'seen');
    const show = `node -e "fs.writeFileSync('${out}', process.env.HARNESS_CORES)"`;
    assert.equal(main(['--', show], env, () => ({ ...free, budget: 64, spare: 64 })), 0);
    assert.equal(fs.readFileSync(out, 'utf8'), String(budget(cores)));
  });

  test('it ends by itself after two hours without a run of the task, and a run of the task keeps it', () => {
    const env = queueEnv();
    const mark = path.join(dirOf(env), 'priority.json');
    first(env, '/task', { seen: Date.now() - 3 * HOUR });
    assert.equal(priorityOf(dirOf(env)), null);
    // Reading removes nothing (a sandbox may not write there): a closed folder is no trouble.
    fs.chmodSync(dirOf(env), 0o555);
    try {
      assert.equal(priorityOf(dirOf(env)), null);
      assert.equal(fullHere(env), fullShare(os.cpus().length));
    } finally {
      fs.chmodSync(dirOf(env), 0o755);
    }
    assert.ok(fs.existsSync(mark));
    // The next run removes the mark that is over, and a run of that task does not bring it back.
    take({ label: 'tests', want: 1, task: '/task', env, probe: () => free }).release();
    assert.ok(!fs.existsSync(mark), 'метка убрана');
    assert.equal(priorityOf(dirOf(env)), null);
    // a run of the task is going: however long, the priority stays
    first(env, '/task', { seen: Date.now() - 3 * HOUR });
    plant(env, { pid: OTHER, cores: 4, dir: '/task' });
    assert.equal(priorityOf(dirOf(env)).dir, '/task');
    fs.rmSync(path.join(dirOf(env), `${OTHER}.json`));
    // every turn of the task moves the two hours on, when it starts and when it ends
    first(env, '/task', { seen: Date.now() - HOUR });
    const turn = take({ label: 'tests', want: 1, task: '/task', env, probe: () => free });
    assert.ok(Date.now() - priorityOf(dirOf(env)).seen < 5000);
    first(env, '/task', { seen: Date.now() - HOUR });
    turn.release();
    assert.ok(Date.now() - priorityOf(dirOf(env)).seen < 5000, 'два часа считаются от конца прогона');
    assert.deepEqual(fs.readdirSync(dirOf(env)).filter((name) => name.endsWith('.tmp')), [], 'метка пишется целиком');
    // the end of a run does not give the priority back to a task it was taken from
    const late = take({ label: 'tests', want: 1, task: '/task', env, probe: () => free });
    first(env, '/elsewhere');
    late.release();
    assert.equal(priorityOf(dirOf(env)).dir, '/elsewhere');
    fs.rmSync(mark);
    const last = take({ label: 'tests', want: 1, task: '/task', env, probe: () => free });
    last.release();
    assert.ok(!fs.existsSync(mark));
    // a turn of another task does not
    first(env, '/task', { seen: Date.now() - HOUR });
    take({ label: 'tests', want: 1, task: '/other', env, probe: () => free }).release();
    assert.ok(Date.now() - priorityOf(dirOf(env)).seen > HOUR - 5000);
    // a mark that is not one, and a record without a folder, give nobody the priority
    fs.writeFileSync(path.join(dirOf(env), 'priority.json'), '{ "seen": 1 }');
    plant(env, { pid: OTHER, cores: 1 });
    assert.equal(priorityOf(dirOf(env)), null);
    fs.writeFileSync(path.join(dirOf(env), 'priority.json'), 'not json');
    assert.equal(priorityOf(dirOf(env)), null);
  });

  test('the script and verify set it, and the script shows who has it', () => {
    const env = queueEnv();
    const dir = newDir('task-one');
    const verify = path.resolve(import.meta.dirname, '../plugin/scripts/verify.mjs');
    const on = spawnSync('node', [verify, '--priority', 'on'], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(on.status, 0, on.stderr);
    assert.match(on.stdout, /^очередь: приоритет у .+task-one.*\nverify: проверки не запускались — это команда приоритета\.\n$/);
    assert.match(spawnSync('node', [script], { env, encoding: 'utf8' }).stdout, /занято 0\.\n {2}приоритет: .+task-one.*\n {2}пусто\n$/);
    const off = spawnSync('node', [script, '--priority', 'off'], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(off.status, 0, off.stderr);
    assert.match(off.stdout, /приоритет снят/);
    assert.equal(priorityOf(dirOf(env)), null);
    // with a command it is a mistake: nothing runs and nobody gets the priority
    const ran = path.join(newDir('queue-out'), 'ran');
    const both = spawnSync('node', [script, '--priority', 'on', '--', 'touch', ran], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(both.status, 2);
    assert.match(both.stderr, /приоритет включается отдельной командой.*Ничего не запущено\./);
    assert.ok(!fs.existsSync(ran));
    assert.equal(priorityOf(dirOf(env)), null);
    // after `--` the words are the command's own
    const out = path.join(newDir('queue-out'), 'words');
    assert.equal(main(['--', 'sh', '-c', `echo "$1" > '${out}'`, 'sh', '--priority'], { ...env, HARNESS_QUEUE: 'calm' }), 0);
    assert.equal(fs.readFileSync(out, 'utf8'), '--priority\n');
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

describe('queue: node --test', () => {
  const help = spawnSync(process.execPath, ['--help'], { env: baseEnv, encoding: 'utf8' }).stdout;
  const hasConcurrency = help.includes('--test-concurrency');
  // Model a package script that starts the built-in runner. A runner nested in this
  // test process would refuse to start if it inherited NODE_TEST_CONTEXT.
  function run(cwd, args, options, cores = 2) {
    const env = { ...baseEnv, NODE_OPTIONS: options };
    delete env.NODE_TEST_CONTEXT;
    if (options === undefined) delete env.NODE_OPTIONS;
    const launch = `const child = require('node:child_process').spawnSync(process.execPath, ${JSON.stringify(args)}, { stdio: 'inherit' });
      process.exitCode = child.status ?? 1;`;
    return spawnSync(process.execPath, ['-e', launch], { cwd, env: shareEnv(cores, env), encoding: 'utf8', timeout: 10000 });
  }

  for (const options of [undefined, '', ' --no-warnings  --require "./user preload.cjs" ']) {
    test(`runner, test file and its child inherit the original NODE_OPTIONS (${JSON.stringify(options)})`, () => {
      const cwd = newDir('runner');
      fs.writeFileSync(path.join(cwd, 'user preload.cjs'), "require('node:fs').appendFileSync('loads', 'x')");
      fs.writeFileSync(path.join(cwd, 'probe.cjs'), `
        require('node:fs').appendFileSync('seen', JSON.stringify([process.env.NODE_OPTIONS, process.env.HARNESS_CORES]) + '\\n');
      `);
      fs.writeFileSync(path.join(cwd, 'sample.cjs'), `
        require('node:test')('sample', () => require('node:child_process').execFileSync(process.execPath, ['probe.cjs']));
      `);
      const result = run(cwd, ['--test', '--require', './probe.cjs', 'sample.cjs'], options);
      assert.equal(result.status, 0, result.stderr + result.stdout);
      const seen = fs.readFileSync(path.join(cwd, 'seen'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      assert.deepEqual(seen, Array(3).fill([options ?? null, '2']));
      // Once each for the package script, runner, test file and its child.
      if (options) assert.equal(fs.readFileSync(path.join(cwd, 'loads'), 'utf8'), 'xxxx');
    });
  }

  for (const preload of [
    '--require ./user.cjs', '--require="./user.cjs"', '"-r" "./user.cjs"',
    String.raw`"--requ\ire" ./user.cjs`, String.raw`"-\r" ./user.cjs`,
  ]) {
    test(`a prepended ${preload} runs once in the runner and once per test file`, () => {
      const cwd = newDir('runner');
      fs.writeFileSync(path.join(cwd, 'user.cjs'), `
        const name = process.execArgv.includes('--test') ? 'runner' : require('node:path').basename(process.argv[1]);
        require('node:fs').appendFileSync('loads', name + '\\n');
      `);
      const files = ['a.cjs', 'b.cjs'];
      const expected = `${preload} --trace-warnings`;
      for (const file of files) {
        fs.writeFileSync(path.join(cwd, file), `
          require('node:test')('options', () => {
            require('node:assert/strict').equal(process.env.NODE_OPTIONS, ${JSON.stringify(expected)});
          });
        `);
      }
      const env = shareEnv(2, { ...baseEnv, NODE_OPTIONS: '--trace-warnings' });
      delete env.NODE_TEST_CONTEXT;
      env.NODE_OPTIONS = `${preload} ${env.NODE_OPTIONS}`;
      const result = spawnSync(process.execPath, ['--test', ...files], { cwd, env, encoding: 'utf8', timeout: 10000 });
      assert.equal(result.status, 0, result.stderr + result.stdout);
      assert.deepEqual(fs.readFileSync(path.join(cwd, 'loads'), 'utf8').trim().split('\n').sort(), [...files, 'runner']);
    });
  }

  test('a script prepending options keeps its flags and receives the supported concurrency limit', () => {
    const cwd = newDir('runner');
    fs.writeFileSync(path.join(cwd, 'args.cjs'), `
      if (process.execArgv.includes('--test')) require('node:fs').writeFileSync('args', JSON.stringify([process.execArgv, process.env.NODE_OPTIONS]));
    `);
    fs.writeFileSync(path.join(cwd, 'sample.cjs'), "require('node:test')('sample', () => {})");
    const env = shareEnv(2, { ...baseEnv, NODE_OPTIONS: '--trace-warnings' });
    delete env.NODE_TEST_CONTEXT;
    env.NODE_OPTIONS = `--no-warnings ${env.NODE_OPTIONS}`;
    const flags = hasConcurrency ? ['--test-concurrency=8'] : [];
    const result = spawnSync(process.execPath, ['--test', '--require', './args.cjs', ...flags, '--', 'sample.cjs'], { cwd, env, encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const [args, options] = JSON.parse(fs.readFileSync(path.join(cwd, 'args'), 'utf8'));
    assert.equal(options, '--no-warnings --trace-warnings');
    assert.equal(args.filter(arg => arg.startsWith('--test-concurrency=')).at(-1), hasConcurrency ? '--test-concurrency=2' : undefined);
  });

  if (help.includes('--test-isolation=') && help.includes('--permission ')) {
    test('a runner without process isolation needs no permission to start a child', () => {
      const cwd = newDir('runner');
      fs.writeFileSync(path.join(cwd, 'sample.cjs'), "require('node:test')('sample', () => require('node:assert/strict').equal(process.env.NODE_OPTIONS, undefined))");
      const result = run(cwd, ['--test', '--test-isolation=none', '--permission', '--allow-fs-read=*', 'sample.cjs']);
      assert.equal(result.status, 0, result.stderr + result.stdout);
      assert.match(result.stdout, /sample/);
    });
  }

  test('a failing test keeps its exit status and diagnostic', () => {
    const cwd = newDir('runner');
    fs.writeFileSync(path.join(cwd, 'bad.cjs'), "require('node:test')('failure', () => { throw Error('deliberate failure') })");
    const failed = run(cwd, ['--test', 'bad.cjs']);
    assert.equal(failed.status, 1);
    assert.match(failed.stdout + failed.stderr, /deliberate failure/);
  });

  test('invalid arguments keep the exit status and diagnostics of the installed Node', () => {
    const cwd = newDir('runner');
    const env = { ...baseEnv };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_OPTIONS;
    fs.writeFileSync(path.join(cwd, 'sample.cjs'), "require('node:test')('sample', () => {})");
    const cases = hasConcurrency ? [['--test', '--test-concurrency=-1', 'sample.cjs'], ['--test', '--test-concurrency']] : [['--test', '--test-name-pattern']];
    for (const args of cases) {
      const direct = spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8' });
      const queued = run(cwd, args);
      assert.ok(direct.status > 0 && direct.stderr);
      assert.equal(queued.status, direct.status);
      assert.equal(queued.stderr, direct.stderr);
    }
  });

  test('a script receiving --test as data still sees its share', () => {
    const cwd = newDir('runner');
    fs.writeFileSync(path.join(cwd, 'script.cjs'), "console.log(process.argv[2], require('node:os').availableParallelism())");
    const result = run(cwd, ['script.cjs', '--test'], undefined, 1);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), '--test 1');
  });

  test('nested queues add the preload just once, with or without user options', () => {
    const preload = shareEnv(1, {}).NODE_OPTIONS;
    for (const env of [{}, { NODE_OPTIONS: '' }, { NODE_OPTIONS: '--no-warnings' }]) {
      const outer = shareEnv(2, env);
      assert.equal(shareEnv(1, outer).NODE_OPTIONS, outer.NODE_OPTIONS);
      const prepended = { ...outer, NODE_OPTIONS: `--no-warnings ${outer.NODE_OPTIONS}` };
      const expected = [preload, '--no-warnings', ...Object.values(env)].join(' ');
      assert.equal(shareEnv(1, prepended).NODE_OPTIONS, expected);
    }
  });

  test('only versions that support --test-concurrency receive it', () => {
    for (const version of ['18.18.0', '19.9.0', '20.9.0']) {
      assert.deepEqual(testArgs(['--test'], 2, version), ['--test'], version);
    }
    for (const version of ['18.19.0', '20.10.0', '21.0.0', '24.0.0']) {
      assert.deepEqual(testArgs(['--test'], 2, version), ['--test', '--test-concurrency=2'], version);
    }
  });

  test('the last concurrency value wins and a stricter limit stays in force', () => {
    const limit = (...args) => testArgs(['--test', ...args], 2, '24.0.0');
    assert.deepEqual(limit('--test-concurrency', '1'), ['--test', '--test-concurrency', '1']);
    assert.deepEqual(limit('--test-concurrency=8', '--test_concurrency=1'), ['--test', '--test-concurrency=8', '--test_concurrency=1']);
    assert.deepEqual(limit('--test-concurrency=1', '--test-concurrency', '8'), ['--test', '--test-concurrency=1', '--test-concurrency', '8', '--test-concurrency=2']);
    assert.deepEqual(limit('--test-concurrency=0'), ['--test', '--test-concurrency=0', '--test-concurrency=2']);
  });

  test('limits that Node accepts as a number or the default are still capped', () => {
    for (const value of ['+2', '2.5', 'many']) {
      const args = ['--test', `--test-concurrency=${value}`];
      assert.deepEqual(testArgs([...args], 1, '24.0.0'), [...args, '--test-concurrency=1']);
    }
    const smaller = ['--test', '--test-concurrency=1.5'];
    assert.deepEqual(testArgs([...smaller], 2, '24.0.0'), smaller);
  });

  test('an invalid or missing limit is left to Node to diagnose', () => {
    for (const value of ['-1', '4294967296', '']) {
      const args = ['--test', `--test-concurrency=${value}`];
      assert.deepEqual(testArgs([...args], 2, '24.0.0'), args);
    }
    const missing = ['--test', '--test-concurrency'];
    assert.deepEqual(testArgs([...missing], 2, '24.0.0'), missing);
  });

  // Observe the process boundary on both sides of Node's execve support.
  const runner = {
    execPath: '/bin/node', argv0: 'node', platform: 'linux', versions: { node: '24.0.0' },
    execArgv: ['--test'], argv: ['/bin/node', '--file.cjs'],
  };

  test('when child processes are forbidden the runner restores its environment in place', () => {
    const permission = { has: name => name !== 'child' };
    const forbidden = () => assert.fail('запуск дочернего процесса запрещён');
    for (const original of [{}, { NODE_OPTIONS: '--no-warnings' }]) {
      const proc = { ...runner, permission, env: shareEnv(2, original), execve: forbidden };
      runTests(proc, 2, forbidden);
      assert.deepEqual(proc.env, { ...original, HARNESS_CORES: '2' });
    }
  });

  test('replacing the process preserves argv0, the option separator and the environment', () => {
    for (const env of [{}, { NODE_OPTIONS: '' }, { NODE_OPTIONS: '--no-warnings' }]) {
      const calls = [];
      runTests({ ...runner, env: shareEnv(2, env), execve: (...args) => calls.push(args) }, 2, assert.fail);
      assert.deepEqual(calls, [['/bin/node', ['node', '--test', '--test-concurrency=2', '--', '--file.cjs'], { ...env, HARNESS_CORES: '2' }]]);
    }
  });

  test('a quoted path containing --require still allows the runner to restart with its limit', () => {
    const prefix = '--no-warnings --diagnostic-dir="logs --require sample"';
    const env = shareEnv(2, {});
    env.NODE_OPTIONS = `${prefix} ${env.NODE_OPTIONS}`;
    const calls = [];
    runTests({ ...runner, env, execve: (...args) => calls.push(args) }, 2, assert.fail);
    assert.deepEqual(calls, [['/bin/node', ['node', '--test', '--test-concurrency=2', '--', '--file.cjs'], { NODE_OPTIONS: prefix, HARNESS_CORES: '2' }]]);
  });

  test('a user preload after another option prevents replaying the runner', () => {
    const prefix = '--no-warnings --require "./user preload.cjs"';
    const env = shareEnv(2, {});
    env.NODE_OPTIONS = `${prefix} ${env.NODE_OPTIONS}`;
    const forbidden = () => assert.fail('пользовательский preload уже выполнен');
    runTests({ ...runner, env, execve: forbidden }, 2, forbidden);
    assert.equal(env.NODE_OPTIONS, prefix);
  });

  test('without execve the caller inherits the runner exit status, including failure by signal', () => {
    for (const [platform, status, expected] of [['win32', 7, 7], ['linux', null, 1]]) {
      const exits = [];
      const proc = { ...runner, platform, env: shareEnv(2, {}), exit: code => exits.push(code) };
      runTests(proc, 2, (file, args, options) => {
        assert.equal(file, '/bin/node');
        assert.deepEqual(args, ['--test', '--test-concurrency=2', '--', '--file.cjs']);
        assert.deepEqual(options, { argv0: 'node', env: { HARNESS_CORES: '2' }, stdio: 'inherit' });
        return { status };
      });
      assert.deepEqual(exits, [expected]);
    }
  });

  test('a runner with no queue preload is never restarted', () => {
    for (const env of [{}, { NODE_OPTIONS: '--no-warnings' }]) {
      const calls = [];
      const record = (...args) => calls.push(args);
      runTests({ ...runner, env, execve: record }, 2, record);
      assert.deepEqual(calls, []);
    }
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
    assert.match(shareEnv(2, { NODE_OPTIONS: '--no-warnings' }).NODE_OPTIONS, /^--require ".*cores\.cjs" --no-warnings$/);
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
