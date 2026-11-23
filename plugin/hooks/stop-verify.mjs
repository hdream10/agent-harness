#!/usr/bin/env node
// Stop hook: a safety net for "done" without checks. If code changed during this
// session and the current state has not passed verify, the agent is sent back once.
// The second stop always passes, so an agent that stops to ask a question is not trapped.

import fs from 'node:fs';
import path from 'node:path';
import { changedSince, harnessDir, onlyDocs, readStdinJson, repoState, verifyCommand } from '../scripts/lib.mjs';

function allow() {
  process.stdout.write('{}');
  process.exit(0);
}

try {
  const event = readStdinJson();
  if (event.stop_hook_active) allow();
  const cwd = event.cwd || process.cwd();
  const state = repoState(cwd);
  if (!state || state.head === 'none') allow();

  const dir = harnessDir(state);
  const snapshot = path.join(dir, `session-${String(event.session_id || '').replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
  if (!fs.existsSync(snapshot)) allow();
  const start = JSON.parse(fs.readFileSync(snapshot, 'utf8'));
  if (start.hash === state.hash) allow();

  const verifiedFile = path.join(dir, 'verified');
  if (fs.existsSync(verifiedFile) && fs.readFileSync(verifiedFile, 'utf8').trim() === state.hash) allow();

  const changed = changedSince(state, start.head, cwd);
  if (!changed.length || onlyDocs(changed)) allow();

  process.stdout.write(
    JSON.stringify({
      decision: 'block',
      reason:
        `harness: в этой сессии менялся код (файлов: ${changed.length}), а проверки на текущем состоянии не проходили. ` +
        `Запусти ${verifyCommand()} и покажи результат. ` +
        'Если ты не сдаёшь работу, а останавливаешься с вопросом или блокером, скажи это прямо и остановись.',
    }),
  );
} catch {
  allow();
}
