#!/usr/bin/env node
// harness resources: how much memory is really available before starting parallel
// sessions or an E2E run. Node >= 18, no dependencies.
//
//   node resources.mjs             print available memory and what fits
//   node resources.mjs --need 4    exit 1 when less than 4 GB is available
//
// Planning numbers (rough, tune them to the project): about 2 GB per extra agent
// session with its test runner, about 3 GB for an E2E run with a browser and the app.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

const GB = 1024 ** 3;
const SESSION_GB = 2;
const E2E_GB = 3;

// macOS: free pages alone understate it, inactive, speculative and purgeable pages are reclaimable.
export function fromVmStat(out) {
  const pageSize = Number(/page size of (\d+) bytes/.exec(out)?.[1] || 16384);
  const pages = (name) => Number(new RegExp(`${name}:\\s+(\\d+)`).exec(out)?.[1] || 0);
  return (pages('Pages free') + pages('Pages inactive') + pages('Pages speculative') + pages('Pages purgeable')) * pageSize;
}

// Linux: what the kernel itself counts as available; null on a kernel too old to say.
export function fromMeminfo(text) {
  const kb = /MemAvailable:\s+(\d+)/.exec(text)?.[1];
  return kb ? Number(kb) * 1024 : null;
}

/* node:coverage disable */ // one branch per operating system runs on a machine; the parsers above are tested on their own
function availableBytes() {
  if (process.platform === 'darwin') return fromVmStat(spawnSync('vm_stat', { encoding: 'utf8' }).stdout || '');
  if (process.platform === 'linux') return fromMeminfo(fs.readFileSync('/proc/meminfo', 'utf8')) ?? os.freemem();
  return os.freemem();
}
/* node:coverage enable */

// What fits into `available` GB; not ok when less than `need` GB is available.
export function advice(available, total, need) {
  const lines = [
    `Память: доступно ~${available.toFixed(1)} ГБ из ${total.toFixed(0)} ГБ.`,
    `Параллельных сессий влезет: ${Math.max(0, Math.floor(available / SESSION_GB))} (по ~${SESSION_GB} ГБ).`,
    `E2E-прогон (~${E2E_GB} ГБ): ${available >= E2E_GB ? 'можно запускать' : 'не влезает, ставь в очередь'}.`,
  ];
  const ok = !need || available >= need;
  if (!ok) lines.push(`Нужно ${need} ГБ — не хватает. Дождись, пока освободится память, и запусти следующим.`);
  return { lines, ok };
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const needFlag = process.argv.indexOf('--need');
  const { lines, ok } = advice(availableBytes() / GB, os.totalmem() / GB, needFlag !== -1 ? Number(process.argv[needFlag + 1]) : 0);
  console.log(lines.join('\n'));
  process.exit(ok ? 0 : 1);
}
