// agents.mjs of the epic draft: what a session's output means. The answers are the real ones
// (epic-answers.mjs); the clock is given, so every reset time is exact.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { outcome } from '../experimental/epic/agents.mjs';
import { claude, codex } from './epic-answers.mjs';

process.env.TZ = 'Europe/Moscow'; // Codex names local time

const MIN = 60000;
const HOUR = 60 * MIN;
// 15:00 on Monday 30 November 2026 in Moscow.
const NOW = Date.parse('2026-11-30T12:00:00Z');
const of = (agent) => (raw, { err = '', resumed = false, now = NOW } = {}) => outcome(agent, raw, err, { resumed, now });
const onClaude = of('claude');
const onCodex = of('codex');
const SESSION = '11111111-2222-4333-8444-666666666666';

// The row of the table each real answer belongs to.
const kinds = (read, table, options) => {
  for (const [name, raw, kind, text] of table) {
    const result = read(raw, options);
    assert.equal(result.kind, kind, `${name}: ${JSON.stringify(result)}`);
    if (text) assert.match(result.text, text, name);
  }
};

test('claude: a limit is a limit by its code, its status or its text', () => {
  kinds(onClaude, [
    ['the real answer', claude.limit(SESSION, '3:30pm (Europe/Moscow)'), 'limit'],
    ['another limit', claude.fableLimit(), 'limit'],
    ['the weekly one', claude.weekly('Dec 3, 3:30pm (Europe/Moscow)'), 'limit'],
    ['only the code', JSON.stringify({ is_error: true, api_error: 'rate_limit', api_error_status: null, result: 'API Error' }), 'limit'],
    ['only the status', JSON.stringify({ is_error: true, api_error: null, api_error_status: 429, result: 'API Error' }), 'limit'],
    ['only the text', claude.bare("You've hit your 5-hour limit · resets 9pm (Europe/Moscow)"), 'limit'],
    ['only the other text', claude.bare("You've reached your Fable limit. Run /usage-credits to continue or switch models with /model."), 'limit'],
    ['the old text', claude.oldLimit(1796040000), 'limit'],
  ]);
});

test('claude: what only the owner can fix', () => {
  kinds(onClaude, [
    ['login expired', claude.login(), 'owner', /Login expired · Please run \/login/],
    ['account on hold', claude.hold(), 'owner'],
    ['verification', claude.verification(), 'owner'],
    ['billing', claude.billing(), 'owner'],
    ['only the text', claude.bare('Login expired · Please run /login'), 'owner'],
  ]);
});

test('claude: no network, an overloaded server, a laptop that slept', () => {
  kinds(onClaude, [
    ['the live snapshot', claude.net(), 'network', /Connection refused/],
    ['529', claude.overloaded(), 'network', /529 Overloaded/],
    ['500 without a code', claude.status500(), 'network'],
    ['slept', claude.slept(), 'network'],
    ['stopped arriving', claude.stopped(), 'network'],
    ['unreachable', claude.unreachable(), 'network'],
    ['dropped', claude.dropped(), 'network'],
    ['only the text: ECONN', claude.bare('API Error: fetch failed (ECONNRESET)'), 'network'],
    ['only the text: ENOTFOUND', claude.bare("API Error: Can't reach the API server (ENOTFOUND)"), 'network'],
    ['only the text: Connection', claude.bare('API Error: Connection refused — a firewall or proxy may be blocking it'), 'network'],
    ['only the text: Overloaded', claude.bare('API Error: Overloaded'), 'network'],
    ['only the text: went to sleep', claude.bare('API Error: Your computer went to sleep mid-response'), 'network'],
    ['only the text: stopped arriving', claude.bare('API Error: The response stopped arriving'), 'network'],
  ]);
});

test('claude: a full or a lost session matters only to a continuation', () => {
  kinds(onClaude, [['full', claude.full(), 'full', /Prompt is too long/]], { resumed: true });
  kinds(onClaude, [['gone', '', 'gone']], { resumed: true, err: claude.gone(SESSION) });
  kinds(onClaude, [['full at the start', claude.full(), 'lost', /Prompt is too long/]]);
  kinds(onClaude, [['gone at the start', '', 'lost']], { err: claude.gone(SESSION) });
});

// The words of a lost connection are in every project: only what the API itself says counts.
test('claude: a connection that is not the one to the API is no network', () => {
  kinds(onClaude, [
    ['a tool', claude.bare('Connection closed by the MCP server'), 'lost', /MCP server/],
    ['a number', claude.bare('Reached line 512 of 529'), 'lost'],
    ['API Error, only the text', claude.bare('API Error: 503 Service Unavailable'), 'network'],
  ]);
  kinds(onClaude, [['stderr', '', 'lost', /Connection closed/]], { err: 'MCP server "figma" Connection closed\n' });
  kinds(onClaude, [['stderr with a number', '', 'lost']], { err: 'Warning: 503 files skipped\n' });
});

test('claude: an array of messages is read by its last result', () => {
  const done = onClaude(claude.verbose(claude.answer(SESSION, 'готово', 0.5)));
  assert.deepEqual([done.kind, done.text, done.session, done.cost], ['answer', 'готово', SESSION, 0.5]);
  assert.equal(onClaude(claude.verbose(claude.answer(SESSION, 'ещё работаю'), claude.net(SESSION))).kind, 'network', 'the last of two');
  assert.equal(onClaude(claude.verbose(claude.net(SESSION), claude.answer(SESSION, 'вернулась'))).text, 'вернулась', 'and the other way round');
  const limit = onClaude(claude.verbose(claude.limit(SESSION, '3:30pm (Europe/Moscow)')));
  assert.deepEqual([limit.kind, limit.until], ['limit', Date.parse('2026-11-30T12:31:00Z')]);
  assert.equal(onClaude(claude.verbose(claude.full()), { resumed: true }).kind, 'full');
  assert.equal(onClaude(claude.verbose()).kind, 'lost', 'no result: no answer, whatever the messages say');
});

test('claude: everything else is a broken session', () => {
  kinds(onClaude, [
    ['nothing', '', 'lost'],
    ['cut off', claude.answer(SESSION).slice(0, 80), 'lost'],
    ['not an answer', 'Error: something broke', 'lost', /something broke/],
    ['another error', claude.other(), 'lost', /tool_use ids must be unique/],
  ]);
  kinds(onClaude, [['nothing, resumed', '', 'lost']], { resumed: true });
  kinds(onClaude, [['a session id in use', '', 'lost']], { err: claude.inUse(SESSION) });
  assert.ok(!onClaude('').until, 'no reset time');
});

test('claude: an answer that talks about limits, logins and lost connections is an answer', () => {
  for (const text of ['Добавил обработку «usage limit» и rate_limit', "В тексте: You've hit your 5-hour limit · resets 3:30pm (Europe/Moscow)", 'Кнопка «sign in» ведёт на /login', 'Overloaded, ECONNRESET, 529 и Connection refused обработаны', 'Prompt is too long — показываем ошибку']) {
    for (const resumed of [false, true]) {
      const result = onClaude(claude.answer(SESSION, text), { resumed });
      assert.equal(result.kind, 'answer', text);
      assert.equal(result.text, text);
    }
  }
});

test('claude: the answer carries the session and its cost', () => {
  const result = onClaude(claude.answer(SESSION, 'готово', 0.25));
  assert.equal(result.session, SESSION);
  assert.equal(result.cost, 0.25);
  assert.equal(onClaude(claude.net(SESSION)).session, SESSION, 'a failed one too');
});

test('claude: the reset is the nearest such time in its zone, and a minute', () => {
  const at = (resets, now = NOW) => onClaude(claude.limit(SESSION, resets), { now }).until;
  assert.equal(at('3:30pm (Europe/Moscow)'), Date.parse('2026-11-30T12:31:00Z'));
  assert.equal(at('9pm (Europe/Moscow)'), Date.parse('2026-11-30T18:01:00Z'));
  assert.equal(at('9am (America/New_York)'), Date.parse('2026-11-30T14:01:00Z'));
  assert.equal(at('12am (Europe/Moscow)'), Date.parse('2026-11-30T21:01:00Z'), 'midnight');
  assert.equal(at('12:15am (Europe/Moscow)'), Date.parse('2026-11-30T21:16:00Z'), 'after midnight is the next day');
  assert.equal(at('12:05pm (Europe/Moscow)', Date.parse('2026-11-30T08:00:00Z')), Date.parse('2026-11-30T09:06:00Z'), 'noon');
  assert.equal(at('2am (Europe/Moscow)', Date.parse('2026-11-30T22:30:00Z')), Date.parse('2026-11-30T23:01:00Z'), 'the day of the zone, not of UTC');
});

test('claude: a reset that has just passed is not tomorrow: a quarter of an hour', () => {
  const at = (resets) => onClaude(claude.limit(SESSION, resets)).until;
  assert.equal(at('2:59pm (Europe/Moscow)'), NOW + 15 * MIN);
  assert.equal(at('11am (Europe/Moscow)'), NOW + 15 * MIN);
});

test('claude: a reset in seconds, and one nobody can read', () => {
  const epoch = NOW / 1000 + 3600;
  assert.equal(onClaude(claude.oldLimit(epoch)).until, epoch * 1000 + MIN);
  assert.equal(onClaude(claude.fableLimit()).until, NOW + 15 * MIN);
  assert.equal(onClaude(claude.limit(SESSION, '3:30pm (Mars/Olympus)')).until, NOW + 15 * MIN, 'an unknown zone does not break the collection');
});

test('claude: a reset with a date is that date, however far', () => {
  const at = (resets, now = NOW) => onClaude(claude.weekly(resets), { now }).until;
  assert.equal(at('Dec 3, 3:30pm (Europe/Moscow)'), Date.parse('2026-12-03T12:31:00Z'));
  assert.equal(at('Dec 3 at 3pm (Europe/Moscow)'), Date.parse('2026-12-03T12:01:00Z'));
  assert.equal(at('Dec 1, 12am (Europe/Moscow)'), Date.parse('2026-11-30T21:01:00Z'), 'midnight');
  assert.equal(at('Dec 6, 12:15pm (Europe/Moscow)'), Date.parse('2026-12-06T09:16:00Z'), 'noon');
  assert.equal(at('Dec 4, 9am (America/New_York)'), Date.parse('2026-12-04T14:01:00Z'), 'the clock of the zone');
  assert.equal(at('Dec 1 at 1am (Asia/Tokyo)'), Date.parse('2026-11-30T16:01:00Z'), 'the day of the zone');
  assert.equal(at('Nov 30, 11:30pm (Europe/Moscow)', Date.parse('2026-11-30T05:00:00Z')), Date.parse('2026-11-30T20:31:00Z'), 'fifteen hours ahead on the same day');
  assert.equal(at('Jan 2, 9am (Europe/Moscow)', Date.parse('2026-12-30T12:00:00Z')), Date.parse('2027-01-02T06:01:00Z'), 'over the new year');
  assert.equal(at('Mar 15, 9am (America/New_York)', Date.parse('2027-03-12T12:00:00Z')), Date.parse('2027-03-15T13:01:00Z'), 'over the change of the clocks');
  assert.equal(at('Dec 3, 3:30pm (Mars/Olympus)'), NOW + 15 * MIN, 'an unknown zone');
});

test('claude: a reset with a date that has just passed is not a year away', () => {
  const until = onClaude(claude.weekly('Nov 30, 2:59pm (Europe/Moscow)')).until;
  assert.ok(until >= NOW + MIN && until <= NOW + 15 * MIN, new Date(until).toISOString());
});

test('a reset in this very minute is now, not tomorrow', () => {
  const now = NOW + 30 * MIN + 20 * 1000; // 15:30:20
  assert.equal(onClaude(claude.limit(SESSION, '3:30pm (Europe/Moscow)'), { now }).until, now + MIN);
  assert.equal(onCodex(codex.fails(codex.limitAt('3:30 PM')), { now }).until, now + MIN);
  assert.equal(onClaude(claude.limit(SESSION, '3:29pm (Europe/Moscow)'), { now }).until, now + 15 * MIN, 'a minute ago is past');
});

test('a reset is never sooner than in a minute', () => {
  const epoch = NOW / 1000 - 3600;
  assert.equal(onClaude(claude.oldLimit(epoch)).until, NOW + MIN);
  assert.equal(onCodex(codex.fails(codex.limitAt('Nov 29th, 2026 4:30 PM'))).until, NOW + MIN);
  assert.equal(onClaude(claude.limit(SESSION, '3pm (Europe/Moscow)')).until, NOW + MIN, 'exactly now');
});

test('codex: a limit', () => {
  kinds(onCodex, [
    ['with a time', codex.fails(codex.limitAt('3:30 PM')), 'limit', /hit your usage limit/],
    ['later', codex.fails(codex.limitLater), 'limit'],
    ['by its code', codex.fails('{"error":{"type":"usage_limit_reached"}}'), 'limit'],
  ]);
});

test('codex: what only the owner can fix', () => {
  kinds(onCodex, [
    ['refresh', codex.fails(codex.login), 'owner', /sign in again/],
    ['401', codex.fails(codex.unauthorized), 'owner'],
    ['not logged in', codex.fails('Not logged in'), 'owner'],
    ['please log in', codex.fails('Please log in to continue'), 'owner'],
    ['please login', codex.fails('Run codex login first'), 'owner'],
  ]);
  kinds(onCodex, [['before any event', '', 'owner', /Not logged in/]], { err: 'Not logged in\n' });
  kinds(onCodex, [['a catalog in the text', codex.fails('cannot read blog index'), 'lost']]);
});

test('codex: no network, a broken stream, a failing server', () => {
  kinds(onCodex, [
    ['the live snapshot', codex.offline(), 'network', /waiting for network/],
    ['stream', codex.fails(codex.stream), 'network'],
    ['503', codex.fails(codex.status503), 'network'],
    ['502', codex.fails(codex.status502), 'network'],
    ['HTTP 500', codex.fails('request failed: HTTP 500'), 'network'],
    ['Error: 529', codex.fails('API Error: 529 Overloaded'), 'network'],
  ]);
  kinds(onCodex, [
    ['a number', codex.fails('cannot apply the patch at line 512'), 'lost', /line 512/],
    ['a count', codex.fails('too many files: 500 of 503 read'), 'lost'],
  ]);
});

test('codex: a full or a lost session matters only to a continuation', () => {
  kinds(onCodex, [['full', codex.fails(codex.full), 'full', /context window/]], { resumed: true });
  kinds(onCodex, [['full by code', codex.fails('context_length_exceeded'), 'full']], { resumed: true });
  kinds(onCodex, [['gone', '', 'gone']], { resumed: true, err: codex.gone(SESSION) });
  kinds(onCodex, [['full at the start', codex.fails(codex.full), 'lost']]);
  kinds(onCodex, [['gone at the start', '', 'lost']], { err: codex.gone(SESSION) });
});

test('codex: everything else is a broken session', () => {
  kinds(onCodex, [
    ['nothing', '', 'lost'],
    ['cut off mid-turn', codex.cut(), 'lost'],
    ['only started', codex.started('t'), 'lost'],
    ['another error', codex.fails(codex.other), 'lost', /invalid_prompt/],
  ]);
});

test('codex: the last outcome counts, what was recovered from does not', () => {
  assert.equal(onCodex(codex.recovered()).kind, 'answer');
  assert.equal(onCodex(`${codex.answer('t', 'первый ход')}${codex.failure(codex.limitAt('3:30 PM'))}`).kind, 'limit', 'a later failure');
  assert.equal(onCodex(`${codex.failure(codex.stream)}${codex.failure(codex.login)}`).kind, 'owner', 'the last of two');
  assert.equal(onCodex(codex.cutAfterOffline()).kind, 'lost', 'it was back at work: the network is not what broke it');
});

test('codex: stderr counts only when there are no events', () => {
  assert.equal(onCodex(codex.fails(codex.full), { resumed: true, err: `${codex.noise}401 Unauthorized\n` }).kind, 'full');
  assert.equal(onCodex(codex.answer(), { err: `${codex.noise}usage limit\n` }).kind, 'answer');
  assert.equal(onCodex(codex.cut(), { err: codex.noise }).kind, 'lost');
});

test('codex: an answer that talks about limits, logins and lost connections is an answer', () => {
  for (const text of ['Добавил обработку «usage limit»', 'Кнопка «log in» и «sign in»', 'unauthorized, 503 и stream disconnected обработаны', 'no rollout found, context window']) {
    for (const resumed of [false, true]) {
      const result = onCodex(codex.answer('t', text), { resumed, err: codex.noise });
      assert.equal(result.kind, 'answer', text);
      assert.equal(result.text, text);
    }
  }
});

test('codex: the answer carries the thread and its tokens', () => {
  const result = onCodex(codex.answer('01a22c08-f9d5-7583-ad28-5b635c0e4887'));
  assert.equal(result.session, '01a22c08-f9d5-7583-ad28-5b635c0e4887');
  assert.equal(result.tokens, 1200);
  assert.ok(!result.cost, 'codex has no price');
  assert.equal(onCodex(codex.offline()).session, '01a22c08-f9d5-7583-ad28-5b635c0e4887', 'a failed one too');
});

// The contract names the time, not the extra minute.
const near = (actual, expected, name) => assert.ok(actual >= expected && actual <= expected + MIN, `${name}: ${new Date(actual).toISOString()}, а ждали ${new Date(expected).toISOString()}`);

test('codex: the reset is a time of the day, however far', () => {
  const at = (text, now = NOW) => onCodex(codex.fails(codex.limitAt(text)), { now }).until;
  near(at('3:30 PM'), Date.parse('2026-11-30T12:30:00Z'), 'soon');
  near(at('11:05 PM', Date.parse('2026-11-30T03:00:00Z')), Date.parse('2026-11-30T20:05:00Z'), 'seventeen hours ahead');
  near(at('12:10 AM', Date.parse('2026-11-29T21:05:00Z')), Date.parse('2026-11-29T21:10:00Z'), 'just after midnight');
});

test('codex: the reset is a span', () => {
  const at = (span) => onCodex(codex.fails(codex.limitIn(span))).until;
  near(at('2 days 3 hours 12 minutes'), NOW + 51 * HOUR + 12 * MIN, 'days');
  near(at('1 day 1 hour 1 minute'), NOW + 25 * HOUR + MIN, 'singular');
  near(at('5 hours 30 minutes'), NOW + 5 * HOUR + 30 * MIN, 'hours');
  near(at('45 minutes'), NOW + 45 * MIN, 'minutes');
  near(at('4 days'), NOW + 96 * HOUR, 'only days');
});

test('codex: the reset on another day has a date and is not taken for today', () => {
  const { until } = onCodex(codex.fails(codex.limitAt('Dec 3rd, 2026 4:30 PM')));
  const exact = Date.parse('2026-12-03T13:30:00Z');
  assert.ok(until === NOW + 15 * MIN || (until >= exact && until <= exact + MIN), new Date(until).toISOString());
});

test('codex: a limit without a time waits a quarter of an hour', () => {
  assert.equal(onCodex(codex.fails(codex.limitLater)).until, NOW + 15 * MIN);
});
