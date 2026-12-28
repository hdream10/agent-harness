// A package script may put its own flags before the queue's preload.
const PRELOAD = `--require ${JSON.stringify(require('node:path').join(__dirname, 'cores.cjs'))}`;
function withoutPreload(options) {
  if (options === PRELOAD) return undefined;
  if (options?.startsWith(`${PRELOAD} `)) return options.slice(PRELOAD.length + 1);
  if (options?.endsWith(` ${PRELOAD}`)) return options.slice(0, -PRELOAD.length - 1);
  return options?.replace(` ${PRELOAD} `, ' ');
}

// Load first, once. The separator records the difference between absent and empty.
exports.queuedOptions = function queuedOptions(options) {
  const original = withoutPreload(options);
  return original === undefined ? PRELOAD : `${PRELOAD} ${original}`;
};

// Node uses the last limit. Keep a smaller one and leave invalid values for Node to diagnose.
function testArgs(execArgv, share, version) {
  const [major, minor] = version.split('.').map(Number);
  if (major < 21 && !(major === 20 && minor >= 10) && !(major === 18 && minor >= 19)) return execArgv;
  let limit = '0';
  for (const [index, arg] of execArgv.entries()) {
    const match = /^--test[-_]concurrency(?:=(.*))?$/.exec(arg);
    if (match) limit = match[1] ?? execArgv[index + 1];
  }
  // Node takes a decimal prefix, defaulting to zero when there are no digits.
  const count = Number.parseInt(limit, 10) || 0;
  if (!limit || count < 0 || count > 0xffffffff || (count > 0 && count <= share)) return execArgv;
  return [...execArgv, `--test-concurrency=${share}`];
}
exports.testArgs = testArgs;

// Changing process.env alone would still pass the preload to test files via execArgv.
// Restart the runner once, before project code. Node drops the '--' separator from argv.
exports.runTests = function runTests(proc, share, spawnSync) {
  if (!proc.execArgv.includes('--test') || !require('node:worker_threads').isMainThread) return;
  const env = proc.env;
  const queued = env.NODE_OPTIONS;
  const options = withoutPreload(queued);
  if (options === queued) return;
  if (options === undefined) delete env.NODE_OPTIONS;
  else env.NODE_OPTIONS = options;
  // With child processes forbidden, Node can still run tests in this process.
  if (proc.permission?.has('child') === false) return true;
  // Earlier requires already ran. Keep the os limit in place without replaying them.
  // NODE_OPTIONS splits on spaces outside double quotes and permits escapes inside.
  const prefix = queued.slice(0, queued.indexOf(PRELOAD));
  for (const [arg] of prefix.matchAll(/(?:[^ "]+|"(?:\\.|[^"\\])*")+/g)) {
    if (/^(?:-r|--require)(?:=|$)/.test(arg.replace(/["\\]/g, ''))) return;
  }
  const args = [...testArgs(proc.execArgv, share, proc.versions.node), '--', ...proc.argv.slice(1)];
  if (proc.platform !== 'win32' && proc.execve) return proc.execve(proc.execPath, [proc.argv0, ...args], env);
  const run = spawnSync(proc.execPath, args, { argv0: proc.argv0, env, stdio: 'inherit' });
  proc.exit(run.status ?? 1);
};
