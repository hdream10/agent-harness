#!/usr/bin/env node
// Stop hook: a safety net for "done" without checks. If the session changed code and
// the current state has not passed verify, the agent is sent back once.
// The second stop always passes, so an agent that stops to ask a question is not trapped.
// A session that waits for the agents it started is not handing in: it is left alone.
// The same stop reminds of the review: a change wider than two code files that no reviewer
// of the harness looked at, and a changed plan no plan reviewer replayed on the code.
// Each reminder comes once per state of the code: an agent that only answers questions is
// not told the same thing after every reply.
// A reviewer that ran once does not cover what was written later: the guard keeps the content
// of the tree the reviewer was given, and more than two code files that differ from it ask for
// a round on the diff of the fixes. In Codex the guard sees no start of a reviewer: there the
// files patched after the last start in the record of the session are counted.
// The session may edit other repositories and worktrees than the one it started in: the guard
// notes them, and each is looked at in the same way. Others may work there too, so only the
// files the tools of this session edited count.
// The checks go by the code alone: an edit of a document after a green verify does not ask
// for them again, and a verify that is running right now is not asked for a second time.

import fs from 'node:fs';
import path from 'node:path';
import { kindOf } from '../scripts/diff.mjs';
import { changedSince, fingerprint, harnessDir, namedTrees, notBrought, onlyDocs, planMatcher, readState, readStdinJson, repoInfo, repoState, sessionEdits, sessionKey, sessionTrees, stamped, verifyCommand, verifyRunning } from '../scripts/lib.mjs';

// The always-on rules send anything wider to the flow, and the flow ends in a review.
const SMALL_CHANGE = 2;
const roleName = (role) => `harness${process.argv.includes('codex') ? '-' : ':'}${role}`;

// How the record of a session shows that a role ran: the Agent call of Claude Code, the
// spawn_agent call of Codex. Text that only mentions the role is quoted differently there.
// Returns the time of the last start (ms), or null when there was none. Without a readable
// record there is no telling, and the hook does not guess: Infinity, nothing is later than that.
let record;
function lastRun(role, transcript, top, trees) {
  try {
    record ??= fs.readFileSync(String(transcript), 'utf8').split('\n');
  } catch {
    return Infinity;
  }
  const line = record.findLast((item) => {
    if (!item.includes('"name":"spawn_agent"')) return item.includes(`"subagent_type":"harness:${role}"`);
    try {
      const card = JSON.parse(JSON.parse(item).payload.arguments);
      if (card.agent_type !== `harness-${role}`) return false;
      const named = namedTrees(card.message, trees.filter(Boolean));
      return named.length ? named.includes(top) : top === trees[0];
    } catch {
      return false;
    }
  });
  return line === undefined ? null : Date.parse(/"timestamp":"([^"]+)"/.exec(line)?.[1]) || Infinity;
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

// Which of these files changed since the reviewer saw them; null - it saw none of this tree.
function afterReview(state, session, files, editedAt, reviewSeen, transcript, trees) {
  const [given] = readState(state, `${session}.reviewed`);
  if (given) {
    const { at, blobs } = JSON.parse(given);
    const before = new Map(blobs);
    return notBrought(state, files.filter((file) => before.get(file) !== state.blobs.get(file)), at);
  }
  const at = reviewSeen ? null : lastRun('reviewer', transcript, state.top, trees);
  return at === null ? null : files.filter((file) => editedAt(file) > at);
}

// One repository of the session: what it is asked to do there before handing in, or null.
// `elsewhere`: not the folder the session runs in, so the message names it.
function look(cwd, session, transcript, elsewhere, edits, trees) {
  const state = repoState(cwd);
  if (!state || state.head === 'none') return null;
  const [snapshot] = readState(state, `${session}.json`);
  if (!snapshot) return null;
  const start = JSON.parse(snapshot);
  if (start.hash === state.hash) return null;

  const editedAt = (file) => edits?.files.get(path.join(state.top, file));
  const own = (file) => !elsewhere || !edits || editedAt(file) !== undefined;
  const changed = changedSince(state, start.head, cwd, start.at).filter(own);
  // A review is for what the session wrote: old commits of the branch that it only moved
  // onto a fresh base are checked again, but are not its diff or its plan.
  const written = changedSince(state, start.head, cwd, start.at, true).filter(own);
  const isPlan = planMatcher(cwd);
  const isCode = (file) => kindOf(file) === 'code' && !isPlan(file);
  const plans = written.filter(isPlan);
  const rest = changed.filter((file) => !isPlan(file));
  const code = rest.length > 0 && !onlyDocs(rest);
  if (!code && !plans.length) return null;

  // What this session was already told about this very state of the code. Where others work
  // too, it is the state of its own files.
  const seen = elsewhere ? fingerprint(state.blobs, changed) : state;
  const mark = (about) => (about === 'verify' ? seen.code : seen.hash);
  const told = (about) => readState(state, `${session}.${about}`).some((hash) => hash === mark(about));
  const asks = [];
  const remembered = [];
  const passed = stamped(state);
  // Its own files passed here: what others change next to them does not ask for the checks again.
  if (elsewhere && passed) remembered.push('verify');
  if (code && !passed && !told('verify') && !verifyRunning(state)) {
    remembered.push('verify');
    asks.push(
      `Проверки на текущем состоянии не проходили: запусти ${verifyCommand()}${elsewhere ? ' из этой папки' : ''} и покажи результат. ` +
        `Проверка упала на окружении, а не на коде — это не блокер: поставь зависимости сам (${verifyCommand()} --install) и запусти её снова.`,
    );
  }
  const wide = written.filter(isCode);
  if (wide.length > SMALL_CHANGE && !told('review')) {
    const later = afterReview(state, session, wide, editedAt, edits?.reviewSeen, transcript, trees);
    if (!later) {
      remembered.push('review');
      asks.push(
        `Изменение шире двух файлов кода, а ревьюеру harness его в этой сессии не отдавали. Ревью обязательно: отдай дифф и требования роли ${roleName('reviewer')} и разбери находки. ` +
          'Собственный просмотр и другие скиллы ревью его не заменяют.',
      );
    } else if (later.length > SMALL_CHANGE) {
      remembered.push('review');
      asks.push(`После последнего ревью менялся код (файлов: ${later.length}), и ревьюер этих правок не видел: отдай дифф правок роли ${roleName('reviewer')} — круг по правкам — и разбери находки.`);
    }
  }
  if (plans.length && !told('plan') && lastRun('plan-reviewer', transcript, state.top, trees) === null) {
    remembered.push('plan');
    asks.push(`План менялся, а его ревью по коду в этой сессии не запускалось: отдай план и требования роли ${roleName('plan-reviewer')} и разбери находки до передачи плана людям.`);
  }
  try {
    const dir = harnessDir(state);
    for (const about of remembered) fs.writeFileSync(path.join(dir, `${session}.${about}`), mark(about));
    /* node:coverage disable */ // no state folder is writable: the reminder only comes again
  } catch {
    // nothing to remember it in
  }
  /* node:coverage enable */
  if (!asks.length) return null;
  const what = `${code ? 'менялся код' : 'менялся план'} (файлов: ${changed.length})`;
  return `${elsewhere ? `В папке ${state.top} эта сессия тоже работала: ${what}` : `в этой сессии ${what}`}. ${asks.join(' ')}`;
}

try {
  const event = readStdinJson();
  if (event.stop_hook_active || waitsForAgents(event)) allow();
  const cwd = event.cwd || process.cwd();
  const home = repoInfo(cwd)?.top;
  const others = sessionTrees(event.session_id).filter((top) => top !== home && fs.existsSync(top));
  const edits = sessionEdits(event.session_id);
  // A repository that cannot be read - a broken note of the hooks, say - does not silence the rest.
  const safe = (dir, index) => {
    try {
      return look(dir, sessionKey(event.session_id), event.transcript_path, index > 0, edits, [home, ...others]);
    } catch {
      return null;
    }
  };
  const found = [cwd, ...others].map(safe).filter(Boolean);
  if (!found.length) allow();
  process.stdout.write(
    JSON.stringify({
      decision: 'block',
      reason: `harness: ${found.join(' ')} Если ты не сдаёшь работу, а останавливаешься с вопросом или блокером, скажи это прямо и остановись.`,
    }),
  );
  /* node:coverage disable */ // a failure of the system outside any one repository: the stop goes through whatever happens
} catch {
  allow();
}
/* node:coverage enable */
