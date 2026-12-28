// harness: a command started by the queue (queue.mjs) sees only its share of the cores.
// Most runners and builds size their pools from os. The built-in runner has its own flag
// and keeps the project's NODE_OPTIONS for test files and their children.
// Without HARNESS_CORES it changes nothing.
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { runTests } = require('./core-options.cjs');

const share = Number(process.env.HARNESS_CORES);
if (share > 0 && !runTests(process, share, spawnSync)) {
  const cpus = os.cpus.bind(os);
  os.cpus = () => cpus().slice(0, share);
  os.availableParallelism = () => Math.min(share, cpus().length);
}
