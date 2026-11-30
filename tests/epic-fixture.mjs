// An epic over a throwaway repository, with fake `claude` and `codex` in PATH (fake-epic-agent.mjs).
// Shared by the epic tests. Every wait has a ceiling, and whatever a test left running is killed.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { baseEnv, cleanup, commitOk, git, newDir, newRepo, tmpRoot, write } from './helpers.mjs';
import { install as npm } from './epic-answers.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const EPIC = path.join(ROOT, 'plugin', 'scripts', 'epic');
const SCRIPT = path.join(EPIC, 'epic.mjs');
const AGENT = path.join(ROOT, 'tests', 'fake-epic-agent.mjs');
const CEILING = 120000; // of one command; far above what a busy machine needs

// For `test(...)`: a hung test fails by itself.
export const LIMITED = { timeout: 150000 };

const bin = newDir('bin');
for (const name of ['claude', 'codex']) fs.symlinkSync(AGENT, path.join(bin, name));
// A checkout is the window between booking a node and its session, the message of a merge is the middle
// of an update: each takes as long as the test holds it. One file: macOS checks a new one for half a second.
const HOOK = path.join(bin, 'git-hook');
fs.writeFileSync(
  HOOK,
  `#!/bin/sh
case "\${0##*/}:$2" in post-checkout:*) name=checkout ;; prepare-commit-msg:merge) name=merge ;; *) exit 0 ;; esac
[ -f "$FAKE_EPIC/hold-$name" ] || exit 0
echo "{\\"event\\":\\"$name\\",\\"git\\":$PPID}" >> "$FAKE_EPIC/log.jsonl"
n=0
while [ -f "$FAKE_EPIC/hold-$name" ] && [ $n -lt 900 ]; do sleep 0.05; n=$((n + 1)); done
`,
  { mode: 0o755 },
);

export const PATH = `${bin}${path.delimiter}${baseEnv.PATH}`;

export function processes() {
  const ps = spawnSync('ps', ['-axww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return ps.stdout.split('\n').map((text) => /^\s*(\d+)\s+(\d+) (.*)$/.exec(text)).filter(Boolean).map(([, pid, ppid, command]) => ({ pid: Number(pid), ppid: Number(ppid), command }));
}

after(() => {
  const ours = path.basename(tmpRoot);
  for (const { pid, command } of processes()) {
    if (pid === process.pid || !command.includes(ours)) continue;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // it left by itself
    }
  }
  cleanup();
});

export const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(check, ms = 30000) {
  for (const end = Date.now() + ms; Date.now() < end; await pause(25)) {
    const value = await check();
    if (value) return value;
  }
  throw new Error(`не дождался: ${check}`);
}

// Everything a process started and has not let go of.
export function descendants(pid) {
  const table = processes();
  const found = new Set([pid]);
  for (const one of found) for (const row of table) if (row.ppid === one) found.add(row.pid);
  found.delete(pid);
  return [...found];
}

export const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// The first words of a prompt: what the session is told about itself.
export const FIRST = /^Ты ведёшь узел эпика\. Прочитай .*node\.md и работай по нему\./m;
export const SAME = /^Сессия прервалась\. Продолжай с того места, где остановилась\./m;
export const OTHER = /Ты продолжаешь узел эпика за другой сессией\. Прочитай .*node\.md, потом handoff\.md и progress\.md/m;
export const REWORK = /^Доработка узла по замечаниям/m;
export const STILL_REWORK = /Это доработка по замечаниям\./;

// The agent loses a session: the file is gone, the id is known to nobody.
export const forget = ({ agent, session, home }) =>
  fs.rmSync(agent === 'claude' ? path.join(baseEnv.HOME, '.claude', 'projects', 'fake', `${session}.jsonl`) : path.join(home || path.join(baseEnv.HOME, '.codex'), 'sessions', `${session}.jsonl`));

const card = (id) =>
  `# ${id}\n\n## Срез\n\nСрез ${id}.\n\n## Сценарии\n\n1. Пользователь видит ${id}.\n\n## Готово, когда\n\n- есть тест\n\n## Не трогать\n\n- чужие срезы\n\n## ТЗ\n\n- [Участники](../../spec/source/participants.md#список)\n`;

// A task.md with a description of the given length.
export const task = (length, { title = 'Список участников', type = 'Тип: фича', text = 'Участник виден в списке. ' } = {}) =>
  `# ${title}\n\n${type}\n\n${text.repeat(Math.ceil(length / text.length)).slice(0, length - 1)}я\n`;

// The project's checks: fail when FAIL is there or A and B are together, wait while the test holds them.
const CHECK = `const fs = require('fs');
const fake = process.env.FAKE_EPIC;
const id = require('path').basename(process.cwd());
fs.appendFileSync(fake + '/log.jsonl', JSON.stringify({ event: 'verify', id, at: Date.now() }) + '\\n');
for (const end = Date.now() + 30000; fs.existsSync(fake + '/hold-verify-' + id) && Date.now() < end; ) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
fs.appendFileSync(fake + '/log.jsonl', JSON.stringify({ event: 'verified', id }) + '\\n');
process.exit(fs.existsSync('FAIL') || (fs.existsSync('A') && fs.existsSync('B')) ? 1 : 0);
`;
// The moments of the runner around the start of a session, as `env` of it: `hold('spawn')` stops it right
// before, `throw-spawn` in the folder of the test makes it fail right after the session has come to life.
const AROUND_SPAWN = `const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const fake = process.env.FAKE_EPIC;
const nap = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
const log = () => (fs.existsSync(fake + '/log.jsonl') ? fs.readFileSync(fake + '/log.jsonl', 'utf8') : '');
const { spawn } = cp;
cp.spawn = (program, ...rest) => {
  if (!['claude', 'codex'].includes(path.basename(program))) return spawn(program, ...rest);
  if (fs.existsSync(fake + '/hold-spawn')) fs.appendFileSync(fake + '/log.jsonl', JSON.stringify({ event: 'spawn' }) + '\\n');
  for (const end = Date.now() + 30000; fs.existsSync(fake + '/hold-spawn') && Date.now() < end; ) nap();
  const child = spawn(program, ...rest);
  if (!fs.existsSync(fake + '/throw-spawn')) return child;
  fs.rmSync(fake + '/throw-spawn');
  for (const end = Date.now() + 30000; !log().includes('"event":"start"') && Date.now() < end; ) nap();
  throw new Error('EIO: i/o error, close');
};
require('node:module').syncBuiltinESMExports();
`;

// Leaves what an install leaves, takes as long as the test holds it, and fails on demand.
export const INSTALL = `say() { echo "{\\"event\\":\\"$1\\",\\"id\\":\\"$(basename "$PWD")\\",\\"cwd\\":\\"$PWD\\"}" >> "$FAKE_EPIC/log.jsonl"; }
say install
mkdir -p node_modules/dep
echo '{}' > package-lock.json
echo 'x' > node_modules/dep/index.js
n=0
while [ -f "$FAKE_EPIC/hold-install" ] && [ $n -lt 300 ]; do sleep 0.1; n=$((n + 1)); done
say installed
fails="$FAKE_EPIC/install-fails-$(basename "$PWD")"
[ -f "$fails" ] && { cat "$fails" >&2; exit 1; }
exit 0
`;

// The same the way `npm ci` does it: what was there goes first. A manifest with `newdep` never installs.
export const CI = `echo "{\\"event\\":\\"install\\",\\"id\\":\\"$(basename "$PWD")\\"}" >> "$FAKE_EPIC/log.jsonl"
rm -rf node_modules
fails="$FAKE_EPIC/install-fails-$(basename "$PWD")"
if [ -f "$fails" ]; then cat "$fails" >&2; exit 1; fi
if grep -qs newdep package.json; then cat "$FAKE_EPIC/install-text" >&2; exit 1; fi
mkdir -p node_modules
cat package.json > node_modules/.for 2>/dev/null
exit 0
`;
// Checks that need what the manifest names to be in place.
export const NEEDS_DEPS = '[ ! -f package.json ] || cmp -s package.json node_modules/.for';

// `install` is a shell script for `verify --install`; without it there is nothing to install. `checks` —
// what the checks of the project run besides check.js.
export function newEpic(nodes, { install, checks, files = {}, ...plan } = {}) {
  const repo = newRepo({ hooks: false });
  const fake = newDir('fake');
  write(repo, 'check.js', CHECK);
  for (const [name, text] of Object.entries(files)) write(repo, name, text);
  commitOk(repo, 'chore: app');
  for (const name of ['post-checkout', 'prepare-commit-msg']) fs.symlinkSync(HOOK, path.join(repo, '.git/hooks', name));
  let verify = `test: node check.js${checks ? ` && { ${checks}; }` : ''}\n`;
  if (install) {
    write(fake, 'install-text', npm.broken);
    write(fake, 'install.sh', install);
    verify += `install: sh "${path.join(fake, 'install.sh')}"\n`;
  }
  write(repo, '.git/harness/verify', verify);
  const dir = newDir('epic');
  write(dir, 'spec/index.md', '# ТЗ\n\n- [Участники](source/participants.md) — список и добавление\n- [Участники: наше](added/participants.md) — что додумали\n');
  write(dir, 'spec/source/participants.md', '# Участники\n');
  write(dir, 'spec/added/participants.md', '# Участники: дополнения\n');
  write(dir, 'epic.md', '# Эпик\n\n## Цель\n\nУчастники конференции.\n\n## Флаг\n\nИмя: `participants`.\n');
  write(dir, 'task.md', task(600, { title: 'Участники конференции' }));
  for (const node of nodes) {
    write(dir, `nodes/${node.id}/card.md`, card(node.id));
    write(dir, `nodes/${node.id}/task.md`, task(400, { title: `Срез ${node.id}` }));
  }
  const list = nodes.map((node) => ({ title: `срез ${node.id}`, parents: [], estimate: 100, ...node }));
  write(dir, 'plan.json', JSON.stringify({ name: 'participants', repo, base: 'main', branch_prefix: 'epic/p', nodes: list, ...plan }));
  return { dir, repo, fake, wt: (id) => path.join(dir, 'worktrees', id), folder: (id) => path.join(dir, 'nodes', id), ...driver(dir, repo, fake) };
}

function driver(dir, repo, fake) {
  const env = (extra) => ({ ...baseEnv, PATH, HARNESS_EPIC_TICK_MS: '120', FAKE_EPIC: fake, ...extra });

  // A command in the background: `done` gives its exit code and output, and never hangs.
  function start(args, extra = {}) {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: env(extra), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (out += chunk));
    const timer = setTimeout(() => child.kill('SIGKILL'), CEILING);
    const done = new Promise((resolve) =>
      child.once('exit', (status, signal) => {
        clearTimeout(timer);
        setTimeout(() => resolve({ status, signal, out: child.killed && signal && !child.expected ? `${out}\n(не закончил за ${CEILING} мс)` : out }), 20);
      }),
    );
    const kill = (signal = 'SIGKILL') => {
      child.expected = true;
      child.kill(signal);
      return done;
    };
    return { pid: child.pid, done, kill, output: () => out };
  }
  const aroundSpawn = () => {
    write(fake, 'around-spawn.cjs', AROUND_SPAWN);
    return { NODE_OPTIONS: `--require ${path.join(fake, 'around-spawn.cjs')}` };
  };
  const epic = (args, extra) => start(args, extra).done;
  const startRun = (extra) => start(['run', dir, '--permission-mode', 'auto'], extra);
  async function run(extra) {
    const res = await startRun(extra).done;
    assert.equal(res.status, 0, res.out);
    return res;
  }
  // A command that has to work, by its name: ok('resume', 'list').
  async function ok(command, ...args) {
    const res = await epic([command, dir, ...args]);
    assert.equal(res.status, 0, `${command}: ${res.out}`);
    return res.out;
  }
  // The owner lets what has broken off go on, all of it or one node, and the runner is started.
  async function goOn(...ids) {
    await ok('resume', ...ids);
    await run();
  }
  // Commands do not wait for what is slow: a checkout, an install, the checks, a session that does not die.
  async function quick(command, ...args) {
    const started = Date.now();
    const out = await ok(command, ...args);
    assert.ok(Date.now() - started < 8000, `${command} ждала ${Date.now() - started} мс`);
    return out;
  }
  // A command that has to refuse; the epic says why and does not crash.
  async function refused(command, ...args) {
    const res = await epic([command, dir, ...args]);
    assert.equal(res.status, 1, `${command} ${args.join(' ')}: ${res.out}`);
    assert.match(res.out, /^epic: /m, res.out);
    assert.doesNotMatch(res.out, /\n\s+at /, res.out);
    return res.out;
  }

  const readState = () => {
    const file = path.join(dir, 'state.json');
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { nodes: {} };
  };
  const entry = (id) => readState().nodes?.[id] || {};
  const status = (id) => entry(id).status || 'waiting';
  const statuses = () => Object.fromEntries(Object.entries(readState().nodes || {}).map(([id, value]) => [id, value.status]));
  const note = (id) => `${status(id)}: ${entry(id).note || ''}`;
  // The epic's own lock, taken the way the epic takes it: whole, with the pid of its owner inside.
  const lock = path.join(dir, '.state-lock');
  async function holdLock() {
    const mine = `${lock}-test`;
    fs.mkdirSync(mine);
    fs.writeFileSync(path.join(mine, 'pid'), String(process.pid));
    await until(() => {
      try {
        fs.utimesSync(mine, new Date(), new Date());
        fs.renameSync(mine, lock);
        return true;
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
        return false;
      }
    });
    return {
      write(change) {
        const value = readState();
        change(value);
        fs.writeFileSync(path.join(dir, 'state.json.test'), JSON.stringify(value));
        fs.renameSync(path.join(dir, 'state.json.test'), path.join(dir, 'state.json'));
      },
      release() {
        fs.renameSync(lock, mine);
        fs.rmSync(mine, { recursive: true });
      },
    };
  }
  // What time or a crash would do to state.json.
  async function editState(change) {
    const held = await holdLock();
    held.write(change);
    held.release();
  }

  // A wait that says, when it fails, where the epic has got to.
  const wait = (check, ms) =>
    until(check, ms).catch((error) => {
      throw new Error(`${error.message}\n${JSON.stringify(readState(), null, 1)}`);
    });

  const log = () => {
    const file = path.join(fake, 'log.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((text) => JSON.parse(text)) : [];
  };
  // The sessions of a node, in order. Two at once on one worktree is never right.
  const sessions = (id) => {
    const found = log().filter((event) => event.event === 'start' && (!id || event.id === id));
    for (const event of found) assert.ok(!event.overlap, `вторая сессия на worktree узла ${event.id}`);
    return found;
  };
  const started = (id, count = 1) => wait(() => sessions(id).length >= count && sessions(id)[count - 1]);
  const ended = (id, count = 1) => wait(() => log().filter((event) => event.event === 'end' && event.id === id).length >= count);

  return {
    until: wait,
    start,
    epic,
    startRun,
    run,
    ok,
    goOn,
    quick,
    refused,
    readState,
    entry,
    status,
    statuses,
    note,
    editState,
    holdLock,
    lock,
    aroundSpawn,
    log,
    sessions,
    started,
    ended,
    // What the node sessions do, node by node.
    play: (plan) => write(fake, 'plan.json', JSON.stringify(plan)),
    release: (name) => write(fake, `release-${name}`, ''),
    // The install of a node fails with this text, or works again.
    failInstall: (id, text) => write(fake, `install-fails-${id}`, text),
    fixInstall: (id) => fs.rmSync(path.join(fake, `install-fails-${id}`), { force: true }),
    // What the script itself runs for this launch of the node: it goes on when the script is killed.
    helpers: (id) => processes().filter(({ command }) => command.includes(`epic-helper-${entry(id).run}`)),
    // The events with these names, in order.
    order: (...names) => log().map(({ event }) => event).filter((name) => names.includes(name)),
    hold: (name) => write(fake, `hold-${name}`, ''),
    throwSpawn: () => write(fake, 'throw-spawn', ''),
    unhold: (name) => fs.rmSync(path.join(fake, `hold-${name}`), { force: true }),
    // The process of a session is killed the way a crash or the system does it: the whole group.
    async crash(id) {
      const { pid } = sessions(id).at(-1);
      const group = spawnSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
      assert.ok(group, `процесса сессии ${id} уже нет`);
      process.kill(-Number(group), 'SIGKILL');
      await until(() => !isAlive(pid));
    },
    inBranch: (id, file) => git(repo, ['cat-file', '-e', `epic/p/${id}:${file}`]).status === 0,
    fileIn: (id, file) => git(repo, ['show', `epic/p/${id}:${file}`]).stdout,
    isAncestor: (one, two) => git(repo, ['merge-base', '--is-ancestor', one, two]).status === 0,
    subjects: (id) => git(repo, ['log', '--format=%s', `main..epic/p/${id}`]).stdout.trim().split('\n'),
    report: (id) => fs.readFileSync(path.join(dir, 'nodes', id, 'report.md'), 'utf8'),
    remarks: (id) => {
      const file = path.join(dir, 'nodes', id, 'remarks.md');
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    },
  };
}
