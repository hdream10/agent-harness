// Resolve the commands for a verify stamp without running any of them.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// By priority: a named check, then the project's own lint:ts, the bare compiler last.
const TYPE_SCRIPTS = ['typecheck', 'type-check', 'types', 'check-types', 'check:types', 'lint:ts', 'tsc'];
// The run CI makes goes first: it may hold a coverage threshold the plain run skips.
const TEST_SCRIPTS = ['test:ci', 'test'];
export const LOCKFILES = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
];

export function recordedCommands(info) {
  if (!info) return null;
  const file = path.join(info.commonDir, 'harness', 'verify');
  if (!fs.existsSync(file)) return null;
  const steps = fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line, index) => {
      const match = /^([A-Za-z0-9_-]+):\s+(.+)$/.exec(line);
      return match ? { label: match[1], command: match[2] } : { label: `step-${index + 1}`, command: line };
    });
  if (!steps.length) return null;
  return { steps: steps.filter((step) => step.label !== 'install'), source: file, install: steps.find((step) => step.label === 'install')?.command };
}

// A script that other scripts call with arguments is the tool itself under a short name
// ("tsc": "node …/bin/tsc", used as "yarn tsc -b tsconfig.lint.json"), not a check.
function isToolAlias(scripts, name) {
  const called = new RegExp(`\\b(?:yarn|pnpm|bun)(?:\\s+run)?\\s+${name}\\s+-|\\bnpm\\s+run\\s+${name}\\s+--\\s`);
  return Object.entries(scripts).some(([other, body]) => other !== name && called.test(String(body)));
}

export function packageCommands(manifest, pm, manifestPath) {
  const scripts = manifest?.scripts || {};
  const steps = [];
  if (scripts.lint) steps.push({ label: 'lint', command: `${pm} run lint` });
  const types = TYPE_SCRIPTS.find((name) => scripts[name] && !isToolAlias(scripts, name));
  if (types) steps.push({ label: 'types', command: `${pm} run ${types}` });
  const tests = TEST_SCRIPTS.find((name) => scripts[name] && !/no test specified/.test(scripts[name]));
  if (tests) steps.push({ label: 'test', command: `${pm} run ${tests}` });
  return steps.length ? { steps, source: manifestPath } : null;
}

export function stepsKey(plan) {
  return crypto.createHash('sha256').update(JSON.stringify((plan?.steps || []).map((step) => [step.label, step.command]))).digest('hex').slice(0, 16);
}
