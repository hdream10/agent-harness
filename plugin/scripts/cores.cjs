// harness: a command started by the queue (queue.mjs) sees only its share of the cores.
// Loaded into every Node process of that command through NODE_OPTIONS, so test runners and
// builds size their worker pools by the share, also when one package script starts another.
// Without HARNESS_CORES it changes nothing.
const os = require('node:os');

const share = Number(process.env.HARNESS_CORES);
if (share > 0) {
  const cpus = os.cpus.bind(os);
  os.cpus = () => cpus().slice(0, share);
  os.availableParallelism = () => Math.min(share, cpus().length);
}
