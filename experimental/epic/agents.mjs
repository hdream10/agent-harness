// What differs between the agents: command lines, and how their output tells an answer from a
// break. No state and no git here.

const MINUTE = 60000;
const LIMIT_WAIT = 15 * MINUTE;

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
  // The node writes its report into the epic folder, outside its working directory.
  const args = ['-p', prompt, '--agent', 'harness:orchestrator', '--output-format', 'json', '--permission-mode', permissionMode, '--add-dir', dir];
  args.push(...(resumed ? ['--resume', session] : ['--session-id', session]));
  return { file: 'claude', args, env };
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

// A failing server, the way the agents name it.
const SERVER = /\b(?:status:?|HTTP|Error:) 5\d\d\b/i;

// How a broken session broke, by agent; the first match wins. `full` and `gone` say something only
// about a session that was resumed. Words anybody may print to stderr prove nothing about the network.
const CAUSES = {
  claude: [
    ['limit', /\brate_limit|hit your .*limit|reached your .*limit|usage limit/i],
    ['owner', /authentication_failed|account_on_hold|verification_required|billing_error|\/login\b/i],
    ['full', /Prompt is too long/i],
    ['gone', /No conversation found/i],
    ['network', /^(?:connection_failed|server_error|overloaded)$|ECONN|ENOTFOUND|API Error:(?: 5\d\d\b|.*(?:\bConnection\b|Overloaded|went to sleep|stopped arriving))/im],
  ],
  codex: [
    ['limit', /usage limit|usage_limit/i],
    ['owner', /not logged in|unauthorized|\blog ?in\b|sign in/i],
    ['full', /context window|context_length/i],
    ['gone', /no rollout found/i],
    ['network', new RegExp(`stream disconnected|waiting for network|${SERVER.source}`, 'i')],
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

// What a finished session said: { kind, text, session, cost, tokens, until }. Kinds: answer, limit
// (until — when to try again), owner, full, gone, network, lost.
export function outcome(agent, raw = '', err = '', { resumed = false, now = Date.now() } = {}) {
  const found = agent === 'codex' ? readCodex(raw, err) : readClaude(raw, err);
  const { answered, said, text, session = null, cost = 0, tokens = 0 } = found;
  const kind = answered ? 'answer' : causeOf(agent, said, resumed);
  const until = kind === 'limit' ? resetAt(agent, said, now) : null;
  return { kind, text, session, cost, tokens, until };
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
  const status = Number(answer.api_error_status) || 0;
  const said = [code, text, status === 429 ? 'rate_limit' : '', status >= 500 || SERVER.test(text) ? 'server_error' : ''].join('\n');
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

// When a limit resets, with a minute to spare; not understood — in 15 minutes.
function resetAt(agent, text, now) {
  const at = agent === 'codex' ? codexReset(text, now) : claudeReset(text, now);
  return at === null ? now + LIMIT_WAIT : Math.max(at, now) + MINUTE;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function claudeReset(text, now) {
  const epoch = /\|(\d{10})\b/.exec(text);
  if (epoch) return Number(epoch[1]) * 1000;
  const named = /resets\s+(?:([a-z]{3})[a-z]*\s+(\d{1,2})(?:,|\s+at)?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)/i.exec(text);
  if (!named) return null;
  const [, month, day, hours, minutes, half, zone] = named;
  const target = minutesOf(hours, minutes, half);
  if (month) return nearestDate(MONTHS.indexOf(month.toLowerCase()), Number(day), target, zone, now);
  const at = nextClock(target, zone, now);
  // The message names the time only: more than half a day ahead means it has just passed.
  return at !== null && at - now <= 12 * 60 * MINUTE ? at : null;
}

const UNITS = { day: 24 * 60, hour: 60, minute: 1 };

function codexReset(text, now) {
  const span = /\bin ((?:\d+ (?:day|hour|minute)s?(?:,? and |, | )?)+)/i.exec(text);
  if (span) {
    const parts = [...span[1].matchAll(/(\d+) (day|hour|minute)/gi)];
    return now + parts.reduce((sum, [, count, unit]) => sum + Number(count) * UNITS[unit.toLowerCase()], 0) * MINUTE;
  }
  const when = /try again at ([^.\n]+)/i.exec(text)?.[1].trim();
  if (!when) return null;
  const clock = /^(\d{1,2}):(\d{2})\s*(am|pm)?$/i.exec(when) || /^(\d{1,2})()\s*(am|pm)$/i.exec(when);
  if (clock) return nextClock(minutesOf(clock[1], clock[2], clock[3]), undefined, now);
  const date = Date.parse(when.replace(/(\d)(?:st|nd|rd|th)\b/i, '$1'));
  return Number.isNaN(date) ? null : date;
}

function minutesOf(hours, minutes, half) {
  const hour = half ? (Number(hours) % 12) + (/pm/i.test(half) ? 12 : 0) : Number(hours);
  return hour * 60 + Number(minutes || 0);
}

// What the clock of the zone (by default, of this machine) shows at a moment; null for a zone nobody knows.
function clockOf(timeZone) {
  try {
    const clock = new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
    return (ms) => Object.fromEntries(clock.formatToParts(ms).map(({ type, value }) => [type, Number(value)]));
  } catch {
    return null;
  }
}

// The moment that clock shows the date and the minute of the day. Looked at twice: a clock change
// in between moves the moment, not the time on the clock.
function moment(shown, year, month, day, minutes) {
  const wall = Date.UTC(year, month, day, 0, minutes);
  const behind = (ms) => {
    const at = shown(ms);
    return ms - Date.UTC(at.year, at.month - 1, at.day, at.hour, at.minute);
  };
  return wall + behind(wall + behind(wall));
}

// The nearest moment the clock shows that minute of the day; this very minute is not tomorrow.
function nextClock(target, timeZone, now) {
  const shown = clockOf(timeZone);
  if (!shown) return null;
  const { year, month, day } = shown(now);
  const today = moment(shown, year, month - 1, day, target);
  return today >= now - (now % MINUTE) ? today : moment(shown, year, month - 1, day + 1, target);
}

// The date names no year: the nearest one is meant.
function nearestDate(month, day, target, timeZone, now) {
  const shown = clockOf(timeZone);
  if (!shown || month < 0) return null;
  const { year } = shown(now);
  const [nearest] = [year - 1, year, year + 1].map((one) => moment(shown, one, month, day, target)).sort((a, b) => Math.abs(a - now) - Math.abs(b - now));
  return nearest;
}
