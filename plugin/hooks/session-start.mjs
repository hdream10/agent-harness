#!/usr/bin/env node
// SessionStart hook: injects the always-on rules (Claude Code), marks the start of
// the session in the working tree, warns when the git hooks are not protecting this
// repository and refreshes the usage journal in the background. In Codex the rules live
// in AGENTS.md, so `--host codex` skips them.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describeGitHooks, gitHooksStatus } from '../scripts/install.mjs';
import { PLUGIN_ROOT, markStart, readStdinJson, repoInfo, verifyCommand } from '../scripts/lib.mjs';

const event = readStdinJson();
const cwd = event.cwd || process.cwd();
const host = process.argv.includes('codex') ? 'codex' : 'claude';
const parts = [];

if (host === 'claude') {
  parts.push(fs.readFileSync(path.join(PLUGIN_ROOT, 'hooks', 'core-rules.md'), 'utf8').replaceAll('{{VERIFY}}', verifyCommand()).trim());
}

try {
  const info = event.session_id && repoInfo(cwd);
  const dir = info && markStart(info, event.session_id);
  if (dir) {
    const monthAgo = Date.now() - 30 * 24 * 3600 * 1000;
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith('session-') && fs.statSync(path.join(dir, name)).mtimeMs < monthAgo) fs.rmSync(path.join(dir, name));
    }
  }
  const hooks = gitHooksStatus({ cwd, inRepo: info ? true : undefined });
  if (!hooks.active || hooks.stale) {
    const why = hooks.stale ? 'git-хуки harness старее плагина. ' : '';
    parts.push(
      `Внимание: ${why}Git-хуки ${describeGitHooks(hooks)}. ` +
        `Скажи об этом пользователю один раз за сессию и предложи команду: node "${path.join(PLUGIN_ROOT, 'scripts', 'install.mjs')}"` +
        (host === 'codex' ? ' --no-claude-settings' : ''),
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
