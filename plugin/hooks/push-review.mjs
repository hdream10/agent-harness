// The Git hook has no access to the session record. Pass on the content a reviewer
// saw in this worktree, never a decision about a ref or a future push.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { harnessDir, namedTrees, nearestRepo, planMatcher, readState, realPath, repoInfo, repoState, sessionEdits, sessionKey, sessionTrees, stateDirs } from '../scripts/lib.mjs';

function lastRuns(event, host, top, record) {
  const cwd = realPath(event.cwd || process.cwd());
  const home = cwd.startsWith(top + path.sep) ? top : cwd;
  const trees = new Set([top, home, ...sessionTrees(event.session_id)]);
  const runs = {};
  for (const line of record.split('\n')) {
    if (!line.includes(host === 'codex' ? 'spawn_agent' : 'reviewer')) continue;
    try {
      const { timestamp, payload, message } = JSON.parse(line);
      const note = (role, prompt, id) => {
        const named = namedTrees(prompt, trees);
        if (named.length ? named.includes(top) : home === top) {
          const key = crypto.createHash('sha256').update(id || line).digest('hex');
          runs[role] = { key, at: Date.parse(timestamp) || 0 };
        }
      };
      if (host === 'codex' && payload?.name === 'spawn_agent') {
        const card = JSON.parse(payload.arguments);
        if (card.agent_type === 'harness-reviewer') note('code', card.message, payload.call_id);
        if (card.agent_type === 'harness-plan-reviewer') note('plans', card.message, payload.call_id);
      } else if (host === 'claude' && Array.isArray(message?.content)) {
        for (const part of message.content) {
          if (part.type === 'tool_use' && part.input?.subagent_type === 'harness:plan-reviewer') note('plans', part.input.prompt, part.id);
        }
      }
    } catch {
      // A partial line or malformed call says nothing about a review.
    }
  }
  return runs;
}

// Keep the first snapshot of each call, even if a shell rewrites files and
// another session pushes in the meantime. SessionStart expires old records.
function snapshots(info, event, host, record, evidence) {
  const runs = lastRuns(event, host, info.top, record);
  let state;
  for (const [role, { key, at }] of Object.entries(runs)) {
    const file = `${sessionKey(event.session_id)}.${role}.${key}`;
    if (stateDirs(info).some((dir) => fs.existsSync(path.join(dir, file)))) {
      if (evidence) evidence[role] = JSON.parse(readState(info, file)[0]);
      continue;
    }
    state ??= repoState(info);
    const seen = new Map(state.blobs);
    // No tool callback when Codex starts a reviewer. A later edit, including a
    // deletion, cannot be attributed to that review just because it is here now.
    for (const [edited, time] of sessionEdits(event.session_id)?.files || []) {
      if (time > at && edited.startsWith(info.top + path.sep)) seen.set(path.relative(info.top, edited), null);
    }
    let blobs = [...seen];
    if (role === 'plans') {
      const isPlan = planMatcher(info.top);
      blobs = blobs.filter(([name]) => isPlan(name));
    }
    fs.writeFileSync(path.join(harnessDir(info), file), JSON.stringify(blobs));
    if (evidence) evidence[role] = blobs;
  }
}

export function captureCodexReview(event, cwd, files) {
  if (!event.session_id || !event.transcript_path) return;
  try {
    // Compaction can rewrite a longer transcript in place. Neither inode nor
    // size proves that an earlier offset is still a safe starting point.
    const record = fs.readFileSync(event.transcript_path, 'utf8');
    if (!record.includes('spawn_agent')) return;
    const targets = files.map((file) => nearestRepo(path.resolve(cwd, file))).filter(Boolean);
    for (const tree of new Set([cwd, ...targets])) {
      const info = repoInfo(tree);
      if (info) snapshots(info, event, 'codex', record);
    }
  } catch {
    // Editing never waits for the log. The push still needs evidence of a review.
  }
}

export function recordPush(cwd, event, host) {
  const info = repoInfo(cwd);
  if (!info) return;
  const dir = harnessDir(info);
  const session = event.session_id;
  const evidence = { at: Date.now() };
  if (session) {
    let record;
    try {
      record = fs.readFileSync(event.transcript_path, 'utf8');
    } catch {
      record = '';
    }
    snapshots(info, event, host, record, evidence);
    if (host === 'claude') {
      for (const [role, suffix] of [['code', 'reviewed'], ['plans', 'plan-reviewed']]) {
        const [reviewed] = readState(info, `${sessionKey(session)}.${suffix}`);
        if (reviewed) evidence[role] = JSON.parse(reviewed).blobs;
      }
    }
  }
  const data = JSON.stringify(evidence);
  const key = sessionKey(session);
  const thread = host === 'codex' && process.env.CODEX_THREAD_ID;
  for (const name of new Set([key, thread && sessionKey(thread)].filter(Boolean))) {
    fs.writeFileSync(path.join(dir, `${name}.push-review.json`), data);
  }
  // Publish one request per git push, including repeated commands in one
  // shell. The filename alone is the request, visible atomically to Git.
  fs.writeFileSync(path.join(dir, `push-pending.${crypto.randomUUID()}.${thread ? sessionKey(thread) : key}`), '');
}
