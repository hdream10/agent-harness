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

const GB = 1024 ** 3;
const SESSION_GB = 2;
const E2E_GB = 3;

function availableBytes() {
  if (process.platform === 'darwin') {
    const out = spawnSync('vm_stat', { encoding: 'utf8' }).stdout || '';
    const pageSize = Number(/page size of (\d+) bytes/.exec(out)?.[1] || 16384);
    const pages = (name) => Number(new RegExp(`${name}:\\s+(\\d+)`).exec(out)?.[1] || 0);
    // free pages alone understate it: inactive, speculative and purgeable pages are reclaimable
    return (pages('Pages free') + pages('Pages inactive') + pages('Pages speculative') + pages('Pages purgeable')) * pageSize;
  }
  if (process.platform === 'linux') {
    const kb = /MemAvailable:\s+(\d+)/.exec(fs.readFileSync('/proc/meminfo', 'utf8'))?.[1];
    if (kb) return Number(kb) * 1024;
  }
  return os.freemem();
}

const available = availableBytes() / GB;
const total = os.totalmem() / GB;
const needFlag = process.argv.indexOf('--need');
const need = needFlag !== -1 ? Number(process.argv[needFlag + 1]) : 0;

console.log(`Память: доступно ~${available.toFixed(1)} ГБ из ${total.toFixed(0)} ГБ.`);
console.log(`Параллельных сессий влезет: ${Math.max(0, Math.floor(available / SESSION_GB))} (по ~${SESSION_GB} ГБ).`);
console.log(`E2E-прогон (~${E2E_GB} ГБ): ${available >= E2E_GB ? 'можно запускать' : 'не влезает, ставь в очередь'}.`);
if (need && available < need) {
  console.log(`Нужно ${need} ГБ — не хватает. Дождись, пока освободится память, и запусти следующим.`);
  process.exit(1);
}
