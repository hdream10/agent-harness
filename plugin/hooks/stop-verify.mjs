#!/usr/bin/env node
// Stop hook: a safety net for "done" without checks. If code changed during this
// session and the current state has not passed verify, the agent is sent back once.
// The second stop always passes, so an agent that stops to ask a question is not trapped.

import { changedSince, onlyDocs, readState, readStdinJson, repoState, verifyCommand } from '../scripts/lib.mjs';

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

  const [snapshot] = readState(state, `session-${String(event.session_id || '').replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
  if (!snapshot) allow();
  const start = JSON.parse(snapshot);
  if (start.hash === state.hash) allow();

  if (readState(state, 'verified').some((stamp) => stamp.trim() === state.hash)) allow();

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
