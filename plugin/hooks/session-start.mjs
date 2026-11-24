#!/usr/bin/env node
// SessionStart hook: injects the always-on rules (Claude Code), remembers the state of
// the working tree for the Stop hook, warns when the git hooks are not protecting this
// repository and refreshes the usage journal in the background. In Codex the rules live
// in AGENTS.md, so `--host codex` skips them.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { gitHooksStatus } from '../scripts/install.mjs';
import { PLUGIN_ROOT, harnessDir, readStdinJson, repoState, verifyCommand } from '../scripts/lib.mjs';

const event = readStdinJson();
const cwd = event.cwd || process.cwd();
const host = process.argv.includes('codex') ? 'codex' : 'claude';
const parts = [];

if (host === 'claude') {
  parts.push(fs.readFileSync(path.join(PLUGIN_ROOT, 'hooks', 'core-rules.md'), 'utf8').replaceAll('{{VERIFY}}', verifyCommand()).trim());
}

try {
  const state = repoState(cwd);
  const dir = state && event.session_id ? harnessDir(state) : null;
  if (dir) {
    const file = path.join(dir, `session-${String(event.session_id).replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
    if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify({ head: state.head, hash: state.hash, at: Date.now() }));
    const monthAgo = Date.now() - 30 * 24 * 3600 * 1000;
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith('session-') && fs.statSync(path.join(dir, name)).mtimeMs < monthAgo) fs.rmSync(path.join(dir, name));
    }
  }
  const hooks = gitHooksStatus({ cwd });
  if (!hooks.active || hooks.stale) {
    const why = hooks.stale ? 'git-хуки harness старее плагина' : hooks.reason;
    parts.push(
      `Внимание: ${why}. Запреты на уровне git здесь не работают, остаётся только слой хуков агента. ` +
        `Скажи об этом пользователю один раз за сессию и предложи команду: node "${path.join(PLUGIN_ROOT, 'scripts', 'install.mjs')}"`,
    );
  }
} catch {
  // never block a session start
}

// The usage journal reads finished sessions on its own: this session never waits for it.
if (process.env.HARNESS_JOURNAL !== 'off') {
  try {
    spawn(process.execPath, [path.join(PLUGIN_ROOT, 'scripts', 'journal.mjs'), 'collect'], { detached: true, stdio: 'ignore' }).unref();
    /* node:coverage disable */ // spawning node itself fails only when the system is out of processes
  } catch {
    // the journal is optional
  }
  /* node:coverage enable */
}

if (parts.length) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: parts.join('\n\n') } }));
}
