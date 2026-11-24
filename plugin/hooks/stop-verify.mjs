#!/usr/bin/env node
// Stop hook: a safety net for "done" without checks. If the session changed code and
// the current state has not passed verify, the agent is sent back once.
// The second stop always passes, so an agent that stops to ask a question is not trapped.
// A session that waits for the agents it started is not handing in: it is left alone.

import { changedSince, onlyDocs, readState, readStdinJson, repoState, verifyCommand } from '../scripts/lib.mjs';

function allow() {
  process.stdout.write('{}');
  process.exit(0);
}

// Claude Code lists what is still in flight for the session. Only work that will wake the
// session up counts: a dev server left in the background says nothing about being done.
const WORKERS = new Set(['subagent', 'workflow', 'teammate']);
const OVER = /^(completed|complete|done|failed|error|killed|stopped|cancell?ed)$/i;
const waitsForAgents = (event) => Array.isArray(event.background_tasks) && event.background_tasks.some((task) => WORKERS.has(task?.type) && !OVER.test(String(task?.status || '')));

try {
  const event = readStdinJson();
  if (event.stop_hook_active || waitsForAgents(event)) allow();
  const cwd = event.cwd || process.cwd();
  const state = repoState(cwd);
  if (!state || state.head === 'none') allow();

  const [snapshot] = readState(state, `session-${String(event.session_id || '').replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
  if (!snapshot) allow();
  const start = JSON.parse(snapshot);
  if (start.hash === state.hash) allow();

  if (readState(state, 'verified').some((stamp) => stamp.trim() === state.hash)) allow();

  const changed = changedSince(state, start.head, cwd, start.at);
  if (!changed.length || onlyDocs(changed)) allow();

  process.stdout.write(
    JSON.stringify({
      decision: 'block',
      reason:
        `harness: в этой сессии менялся код (файлов: ${changed.length}), а проверки на текущем состоянии не проходили. ` +
        `Запусти ${verifyCommand()} и покажи результат. ` +
        `Проверка упала на окружении, а не на коде — это не блокер: поставь зависимости сам (${verifyCommand()} --install) и запусти её снова. ` +
        'Если ты не сдаёшь работу, а останавливаешься с вопросом или блокером, скажи это прямо и остановись.',
    }),
  );
} catch {
  allow();
}
