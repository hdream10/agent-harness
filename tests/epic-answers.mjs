// What `claude` and `codex` really print, for the epic tests. Nothing here is made up: an invented
// limit text once kept the tests green while a real limit left the node stuck.
// Sources: live runs of 2026-11-30 (Claude Code 2.1.332, Codex 0.171.0) without a network and with an
// unknown session; texts of 58 real Claude limits and of other errors from session journals. Codex's
// limit, login and context texts and Claude's weekly limit were not seen live: they are taken from the
// programs themselves (same versions). `hold`, `verification`, `billing`: only the code is real.
// What a session has spent is the total of the session, not of the run: seen live in both (a Claude
// session resumed four times, a Codex thread resumed twice), a run killed without an answer included.
// The array is what Claude prints when its settings make it verbose; its `result` is the same object.

// --- claude -p --output-format json ------------------------------------------------------------

const CLAUDE = {
  duration_api_ms: 0,
  stop_reason: 'stop_sequence',
  session_id: '11111111-2222-4333-8444-666666666666',
  total_cost_usd: 0,
  usage: {
    output_tokens_details: { thinking_tokens: 0 },
    input_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    output_tokens: 0,
    server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
    service_tier: 'standard',
    cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
    inference_geo: '',
    iterations: [],
    speed: 'standard',
    fallback_credit: null,
  },
  modelUsage: {},
  permission_denials: [],
  terminal_reason: 'api_error',
  fast_mode_state: 'off',
  fast_mode_disabled_reason: 'sdk_opt_in_required',
  subagent_stats: {
    spawned: 0,
    requested: { background: 0, foreground: 0, unset: 0 },
    started_in_background: 0,
    max_depth: 0,
    spawned_by_subagents: 0,
    completed: 0,
    failed: 0,
    killed: { parent: 0, user: 0, system: 0 },
    refused: { depth_limit: 0, concurrency_limit: 0, budget: 0 },
    by_type: {},
  },
  safety_stops: 0,
  is_error: true,
  num_turns: 1,
  subtype: 'success',
  api_error_status: null,
  api_error: 'connection_failed',
  result: 'API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)',
  type: 'result',
  duration_ms: 1624,
  uuid: 'b95bce1b-0c76-495e-a507-b8422a7861f6',
  queued_turn_count: 0,
  result_index: 0,
};

const claudeText = (fields) => `${JSON.stringify({ ...CLAUDE, ...fields })}\n`;
const claudeError = (api_error, api_error_status, result) => (session = CLAUDE.session_id, cost = 0) => claudeText({ session_id: session, total_cost_usd: cost, api_error, api_error_status, result });

// "3:30pm" or "9pm", the way Claude writes it; "Dec 3, 3:30pm" when it is more than a day away.
export function claudeClock(at, zone) {
  const date = new Date(at);
  const minute = new Intl.DateTimeFormat('en-US', { minute: 'numeric', timeZone: zone }).format(date) === '0' ? undefined : '2-digit';
  const far = at - Date.now() > 24 * 3600 * 1000;
  const day = far ? { month: 'short', day: 'numeric' } : {};
  return date.toLocaleString('en-US', { ...day, hour: 'numeric', minute, hour12: true, timeZone: zone }).replace(/[  ]([AP]M)/i, (_, half) => half.toLowerCase());
}

const ZONE = 'Europe/Moscow';

export const claude = {
  answer: (session = CLAUDE.session_id, result = 'готово', cost = 0.25) => {
    const { api_error, ...rest } = CLAUDE;
    return `${JSON.stringify({ ...rest, stop_reason: 'end_turn', terminal_reason: 'completed', is_error: false, num_turns: 7, session_id: session, total_cost_usd: cost, result })}\n`;
  },
  // All the messages of the session, the result among them.
  verbose: (...results) =>
    `${JSON.stringify([
      { type: 'system', subtype: 'init', cwd: '/repo', session_id: CLAUDE.session_id, tools: ['Bash'], model: 'claude-opus-5-5', permissionMode: 'auto' },
      { type: 'assistant', message: { type: 'message', role: 'assistant', content: [{ type: 'text', text: "You've hit your 5-hour limit — обработал" }] }, session_id: CLAUDE.session_id },
      ...results.map((text) => JSON.parse(text)),
    ])}\n`,
  net: claudeError('connection_failed', null, CLAUDE.result),
  limit: (session, resets = `${claudeClock(Date.now() + 2 * 3600 * 1000, ZONE)} (${ZONE})`, cost = 0) =>
    claudeError('rate_limit', 429, `You've hit your 5-hour limit · resets ${resets}`)(session, cost),
  weekly: (resets) => claudeError('rate_limit', 429, `You've hit your weekly limit · resets ${resets}`)(),
  fableLimit: claudeError('rate_limit', 429, "You've reached your Fable limit. Run /usage-credits to continue or switch models with /model."),
  oldLimit: (epoch) => claudeText({ api_error: undefined, api_error_status: undefined, result: `Claude AI usage limit reached|${epoch}` }),
  login: claudeError('authentication_failed', 401, 'Login expired · Please run /login'),
  hold: claudeError('account_on_hold', 403, 'Your account is on hold'),
  verification: claudeError('verification_required', 403, 'API Error: 403 verification required'),
  billing: claudeError('billing_error', 400, 'Credit balance is too low'),
  full: claudeError('invalid_request', 400, 'Prompt is too long'),
  overloaded: claudeError('overloaded', 529, 'API Error: 529 Overloaded. This is a server-side issue, usually temporary'),
  status500: claudeError(null, 500, 'API Error: 500 Internal server error'),
  slept: claudeError('server_error', null, 'API Error: Your computer went to sleep mid-response'),
  stopped: claudeError('server_error', null, 'API Error: The response stopped arriving'),
  unreachable: claudeError('server_error', null, "API Error: Can't reach the API server (ENOTFOUND)"),
  dropped: claudeError('server_error', null, 'API Error: Connection dropped (ECONNRESET)'),
  // The same failures with no code at all: only the text is left to go by.
  bare: (result, session) => claudeText({ session_id: session || CLAUDE.session_id, api_error: undefined, api_error_status: undefined, result }),
  other: claudeError('invalid_request', 400, 'API Error: 400 messages.3: tool_use ids must be unique'),
  // To stderr, stdout stays empty.
  gone: (id) => `No conversation found with session ID: ${id}\n`,
  inUse: (id) => `Error: Session ID ${id} is already in use.\n`,
};

// --- codex exec --json -------------------------------------------------------------------------

const line = (event) => JSON.stringify(event);
const lines = (...events) => `${events.map(line).join('\n')}\n`;
const THREAD = '01a22c08-f9d5-7583-ad28-5b635c0e4887';
const started = (thread) => [{ type: 'thread.started', thread_id: thread }, { type: 'turn.started' }];
const failed = (message) => [{ type: 'error', message }, { type: 'turn.failed', error: { message } }];
const said = (text, id = 'item_0') => ({ type: 'item.completed', item: { id, type: 'agent_message', text } });
// `turns` — how many runs of the thread the usage is of.
const completed = (turns = 1) => ({
  type: 'turn.completed',
  usage: { input_tokens: 1000 * turns, cached_input_tokens: 400 * turns, cache_write_input_tokens: 0, output_tokens: 200 * turns, reasoning_output_tokens: 0 },
});
const RECONNECTS = [
  ...[2, 3, 4, 5].map((n) => ({ type: 'error', message: `Reconnecting... ${n}/5 (stream disconnected before completion: Connection refused (os error 61))` })),
  { type: 'item.completed', item: { id: 'item_0', type: 'error', message: 'Falling back from WebSockets to HTTPS transport. stream disconnected before completion: Connection refused (os error 61)' } },
];
const WAITING = { type: 'error', message: 'Reconnecting... waiting for network (Connection failed: error sending request)' };
const USAGE = "You've hit your usage limit. Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), or ";

// "3:30 PM" today, "Dec 2nd, 2026 3:30 PM" on another day.
export function codexClock(at) {
  const date = new Date(at);
  const time = date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true }).replace(' ', ' ');
  if (date.toDateString() === new Date().toDateString()) return time;
  const day = date.getDate();
  const suffix = day % 100 >= 11 && day % 100 <= 13 ? 'th' : { 1: 'st', 2: 'nd', 3: 'rd' }[day % 10] || 'th';
  return `${date.toLocaleString('en-US', { month: 'short' })} ${day}${suffix}, ${date.getFullYear()} ${time}`;
}

export const codex = {
  started: (thread) => lines(...started(thread)),
  answer: (thread = THREAD, text = 'готово') => lines(...started(thread), said(text), completed()),
  answered: (text = 'готово', turns = 1) => lines(said(text), completed(turns)),
  failure: (message) => lines(...failed(message)),
  fails: (message, thread = THREAD) => lines(...started(thread), ...failed(message)),
  // The live snapshot: the process never left, this is all it wrote.
  offline: (thread = THREAD) => lines(...started(thread), ...RECONNECTS, WAITING, WAITING, WAITING, WAITING),
  offlineTail: lines(...RECONNECTS, WAITING, WAITING),
  recovered: (thread = THREAD) => lines(...started(thread), ...RECONNECTS, WAITING, said('готово', 'item_1'), completed()),
  // Back on the network, at work, and gone before the end of the turn.
  cutAfterOffline: (thread = THREAD) => lines(...started(thread), ...RECONNECTS, WAITING, WAITING, said('смотрю код', 'item_1')),
  cut: (thread = THREAD) => `${lines(...started(thread), said('смотрю код'))}{"type":"item.comp`,
  limitAt: (at) => `${USAGE}try again at ${at}.`,
  limitIn: (span) => `You've hit your usage limit. Try again in ${span}.`,
  limitLater: `${USAGE}try again later.`,
  login: 'Your access token could not be refreshed. Please log out and sign in again.',
  unauthorized: 'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header',
  full: "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.",
  stream: 'stream disconnected before completion: Connection refused (os error 61)',
  status502: 'unexpected status 502 Bad Gateway: upstream connect error, url: https://chatgpt.com/backend-api/codex/responses',
  status503: 'exceeded retry limit, last status: 503 Service Unavailable',
  other: 'unexpected status 400 Bad Request: invalid_prompt',
  // stderr of the live runs.
  gone: (id) => `Error: thread/resume: thread/resume failed: no rollout found for thread id ${id} (code -32600)\n`,
  goneFork: (id) => `Error: thread/fork: thread/fork failed: no rollout found for thread id ${id} (code -32600)\n`,
  noise:
    'Reading additional input from stdin...\n2026-11-30T10:38:38.353252Z ERROR codex_models_manager::manager: failed to refresh available models: Connection failed: error sending request\n' +
    '2026-11-30T10:38:38.668805Z ERROR rmcp::transport::worker: worker quit with fatal: Transport channel closed, when Client(HttpRequest(HttpRequest("http/request failed: error sending request")))\n',
};

// --- an install that fails -----------------------------------------------------------------------

// `offline` and `broken`: npm 11.19.1, live, against a closed port and with a script that fails. The
// other network texts are those of npm, yarn and corepack.
export const install = {
  offline:
    'npm error code ECONNREFUSED\nnpm error syscall connect\nnpm error errno ECONNREFUSED\n' +
    'npm error FetchError: request to http://127.0.0.1:9/left-pad failed, reason: connect ECONNREFUSED 127.0.0.1:9\n' +
    'npm error     at ClientRequest.<anonymous> (/npm/node_modules/minipass-fetch/lib/index.js:130:14)\n',
  network: {
    ENOTFOUND: 'npm error code ENOTFOUND\nnpm error syscall getaddrinfo\nnpm error errno ENOTFOUND\nnpm error request to https://registry.npmjs.org/left-pad failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org\n',
    ETIMEDOUT: 'npm error code ETIMEDOUT\nnpm error errno ETIMEDOUT\nnpm error request to https://registry.npmjs.org/left-pad failed, reason: connect ETIMEDOUT 104.16.2.35:443\n',
    EAI_AGAIN: 'npm error code EAI_AGAIN\nnpm error syscall getaddrinfo\nnpm error errno EAI_AGAIN\nnpm error request to https://registry.npmjs.org/left-pad failed, reason: getaddrinfo EAI_AGAIN registry.npmjs.org\n',
    network: 'info There appears to be trouble with your network connection. Retrying...\nerror An unexpected error occurred: "https://registry.yarnpkg.com/left-pad: ESOCKETTIMEDOUT".\n',
    'fetch failed': 'Internal Error: Error when performing the request to https://registry.yarnpkg.com/yarn\nTypeError: fetch failed\n    at node:internal/deps/undici/undici:13510:13\n',
  },
  broken:
    '\n> x@1.0.0 preinstall\n> sh build.sh\n\nнет компилятора\nnpm error code 1\nnpm error path /repo\nnpm error command failed\nnpm error command sh -c sh build.sh\n' +
    'npm error A complete log of this run can be found in: /home/dev/.npm/_logs/2026-11-30T13_09_18_802Z-debug-0.log\n',
};
