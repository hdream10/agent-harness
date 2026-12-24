#!/usr/bin/env node
// Stop hook: a safety net for "done" without checks. If the session changed code and
// the current state has not passed verify, the agent is sent back once.
// The second stop always passes, so an agent that stops to ask a question is not trapped.
// A session that waits for the agents it started is not handing in: it is left alone.
// The same stop reminds of the review: a change wider than two code files that no reviewer
// of the harness looked at, and a changed plan no plan reviewer replayed on the code.
// Each reminder comes once per state of the code: an agent that only answers questions is
// not told the same thing after every reply.
// The checks go by the code alone: an edit of a document after a green verify does not ask
// for them again, and a verify that is running right now is not asked for a second time.

import fs from 'node:fs';
import path from 'node:path';
import { kindOf } from '../scripts/diff.mjs';
import { changedSince, harnessDir, onlyDocs, planMatcher, readState, readStdinJson, repoState, stamped, verifyCommand, verifyRunning } from '../scripts/lib.mjs';

// The always-on rules send anything wider to the flow, and the flow ends in a review.
const SMALL_CHANGE = 2;
const roleName = (role) => `harness${process.argv.includes('codex') ? '-' : ':'}${role}`;

// How the record of a session shows that a role ran: the Agent call of Claude Code, the
// spawn_agent call of Codex. Text that only mentions the role is quoted differently there.
// Without a readable record there is no telling, and the hook does not guess.
let record;
function ran(role, transcript) {
  try {
    record ??= fs.readFileSync(String(transcript), 'utf8');
  } catch {
    return true;
  }
  return new RegExp(`"subagent_type":"harness:${role}"|"name":"spawn_agent".*\\\\"agent_type\\\\":\\\\"harness-${role}\\\\"`).test(record);
}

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

  const session = `session-${String(event.session_id || '').replace(/[^A-Za-z0-9_-]/g, '_')}`;
  const [snapshot] = readState(state, `${session}.json`);
  if (!snapshot) allow();
  const start = JSON.parse(snapshot);
  if (start.hash === state.hash) allow();

  const changed = changedSince(state, start.head, cwd, start.at);
  // A review is for what the session wrote: old commits of the branch that it only moved
  // onto a fresh base are checked again, but are not its diff or its plan.
  const written = changedSince(state, start.head, cwd, start.at, true);
  const isPlan = planMatcher(cwd);
  const plans = written.filter(isPlan);
  const rest = changed.filter((file) => !isPlan(file));
  const code = rest.length > 0 && !onlyDocs(rest);
  if (!code && !plans.length) allow();

  // What this session was already told about this very state of the code.
  const mark = (about) => (about === 'verify' ? state.code : state.hash);
  const told = (about) => readState(state, `${session}.${about}`).some((hash) => hash === mark(about));
  const asks = [];
  const remembered = [];
  if (code && !stamped(state) && !told('verify') && !verifyRunning(state)) {
    remembered.push('verify');
    asks.push(
      `Проверки на текущем состоянии не проходили: запусти ${verifyCommand()} и покажи результат. ` +
        `Проверка упала на окружении, а не на коде — это не блокер: поставь зависимости сам (${verifyCommand()} --install) и запусти её снова.`,
    );
  }
  const wide = written.filter((file) => kindOf(file) === 'code' && !isPlan(file)).length > SMALL_CHANGE;
  if (wide && !told('review') && !ran('reviewer', event.transcript_path)) {
    remembered.push('review');
    asks.push(
      `Изменение шире двух файлов кода, а ревьюер harness в этой сессии не запускался. Ревью обязательно: отдай дифф и требования роли ${roleName('reviewer')} и разбери находки. ` +
        'Собственный просмотр и другие скиллы ревью его не заменяют.',
    );
  }
  if (plans.length && !told('plan') && !ran('plan-reviewer', event.transcript_path)) {
    remembered.push('plan');
    asks.push(`План менялся, а его ревью по коду в этой сессии не запускалось: отдай план и требования роли ${roleName('plan-reviewer')} и разбери находки до передачи плана людям.`);
  }
  if (!asks.length) allow();
  try {
    const dir = harnessDir(state);
    for (const about of remembered) fs.writeFileSync(path.join(dir, `${session}.${about}`), mark(about));
    /* node:coverage disable */ // no state folder is writable: the reminder only comes again
  } catch {
    // nothing to remember it in
  }
  /* node:coverage enable */

  process.stdout.write(
    JSON.stringify({
      decision: 'block',
      reason: `harness: в этой сессии ${code ? 'менялся код' : 'менялся план'} (файлов: ${changed.length}). ${asks.join(' ')} Если ты не сдаёшь работу, а останавливаешься с вопросом или блокером, скажи это прямо и остановись.`,
    }),
  );
} catch {
  allow();
}
