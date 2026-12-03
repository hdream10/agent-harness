// What differs between the agents: command lines, and how their output tells an answer from a
// break. No state and no git here.

const envOf = (agent, home) => (agent === 'codex' && home ? { CODEX_HOME: home } : {});

// The command line of a node session. `session` is the id to go on with, or, for a new session,
// the id to give it; Codex names its sessions itself.
export function command(agent, { prompt, session, resumed, dir, folder, wt, home, permissionMode }) {
  const env = envOf(agent, home);
  if (agent === 'codex') {
    // `exec resume` takes neither -C nor -s nor --add-dir: the sandbox goes through -c, the folder is the cwd.
    const roots = `sandbox_workspace_write.writable_roots=${JSON.stringify([folder])}`;
    const args = resumed
      ? ['exec', 'resume', '--json', '-c', 'sandbox_mode="workspace-write"', '-c', roots, session, prompt]
      : ['exec', '--json', '-C', wt, '-s', 'workspace-write', '--add-dir', folder, prompt];
    return { file: 'codex', args, env };
  }
  // The node writes its report into the epic folder, outside its working directory. Background
  // roles are off: a turn that ended on them left the report „в работе“.
  const args = ['-p', prompt, '--agent', 'harness:orchestrator', '--output-format', 'json', '--permission-mode', permissionMode, '--add-dir', dir];
  args.push(...(resumed ? ['--resume', session] : ['--session-id', session]));
  return { file: 'claude', args, env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' } };
}

// A read-only question: to a copy of the session, or, without one, to a new session.
export function askCommand(agent, { question, session, dir, wt, home }) {
  const env = envOf(agent, home);
  if (agent === 'codex') {
    const args = session ? ['exec', 'fork', '--json', '-c', 'sandbox_mode="read-only"', session, question] : ['exec', '--json', '-C', wt, '-s', 'read-only', question];
    return { file: 'codex', args, env };
  }
  const fork = session ? ['--resume', session, '--fork-session'] : [];
  return { file: 'claude', args: ['-p', question, ...fork, '--permission-mode', 'plan', '--output-format', 'json', '--add-dir', dir], env };
}

// How a broken session broke, by agent; the first match wins. `full` and `gone` say something only
// about a session that was resumed.
const CAUSES = {
  claude: [
    ['limit', /\brate_limit|hit your .*limit|reached your .*limit|usage limit/i],
    ['full', /Prompt is too long/i],
    ['gone', /No conversation found/i],
  ],
  codex: [
    ['limit', /usage limit|usage_limit/i],
    ['full', /context window|context_length/i],
    ['gone', /no rollout found/i],
  ],
};

function causeOf(agent, text, resumed) {
  const hit = CAUSES[agent].find(([kind, pattern]) => pattern.test(text) && (resumed || !['full', 'gone'].includes(kind)));
  return hit ? hit[0] : 'lost';
}

function json(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

// What a finished session said: { kind, text, session, cost, tokens }. Kinds: answer, limit, full,
// gone, lost.
export function outcome(agent, raw = '', err = '', { resumed = false } = {}) {
  const found = agent === 'codex' ? readCodex(raw, err) : readClaude(raw, err);
  const { answered, said, text, session = null, cost = 0, tokens = 0 } = found;
  return { kind: answered ? 'answer' : causeOf(agent, said, resumed), text, session, cost, tokens };
}

function readClaude(raw, err) {
  const found = json(raw);
  // With `verbose` on in the settings it prints the whole conversation, the result among it.
  const answer = Array.isArray(found) ? found.findLast((event) => event?.type === 'result') : found;
  if (!answer) {
    // Half an answer is not worth showing; a message printed instead of it is.
    const plain = /^\s*[{[]/.test(raw) ? '' : raw.trim();
    return { said: `${plain}\n${err}`, text: plain || err.trim() };
  }
  const text = String(answer.result ?? '');
  const code = answer.api_error ?? answer.error ?? '';
  const said = [code, text, Number(answer.api_error_status) === 429 ? 'rate_limit' : ''].join('\n');
  return { answered: !answer.is_error, said, text: text || String(code), session: answer.session_id, cost: answer.total_cost_usd || 0 };
}

// Codex prints events. Only the last outcome counts: an error it came back from, to go on working, is
// not one. The usage is that of the whole session.
function readCodex(raw, err) {
  const events = raw.split('\n').map(json).filter((event) => event?.type);
  const session = events.find((event) => event.type === 'thread.started')?.thread_id;
  const usage = events.findLast((event) => event.type === 'turn.completed')?.usage;
  const tokens = (usage?.input_tokens || 0) + (usage?.output_tokens || 0);
  if (!events.length) return { said: `${raw}\n${err}`, text: raw.trim() || err.trim() };
  const worked = events.findLastIndex((event) => event.type.startsWith('item.'));
  const last = events.findLast((event, at) => ['turn.completed', 'turn.failed'].includes(event.type) || (event.type === 'error' && at > worked));
  if (last?.type === 'turn.completed') {
    const message = events.findLast((event) => event.type === 'item.completed' && event.item?.type === 'agent_message');
    return { answered: true, said: '', text: String(message?.item.text ?? ''), session, tokens };
  }
  const text = String(last?.error?.message ?? last?.message ?? '');
  return { said: text, text, session, tokens };
}
