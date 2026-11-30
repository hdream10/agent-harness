// agents.mjs of the epic draft: what a session's output means. The answers are the real ones.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { outcome } from '../experimental/epic/agents.mjs';
import { claude, codex } from './epic-answers.mjs';

const of = (agent) => (raw, { err = '', resumed = false } = {}) => outcome(agent, raw, err, { resumed });
const onClaude = of('claude');
const onCodex = of('codex');
const SESSION = '11111111-2222-4333-8444-666666666666';

// The row of the table each real answer belongs to, and the words of the agent.
const kinds = (read, table, options) => {
  for (const [name, raw, kind, text] of table) {
    const result = read(raw, options);
    assert.equal(result.kind, kind, `${name}: ${JSON.stringify(result)}`);
    if (text) assert.match(result.text, text, name);
  }
};

test('claude: a limit is a limit by its code, its status or its text', () => {
  kinds(onClaude, [
    ['the real answer', claude.limit(SESSION), 'limit', /5-hour limit · resets 3:30pm \(Europe\/Moscow\)/],
    ['another limit', claude.fableLimit(), 'limit'],
    ['only the code', JSON.stringify({ is_error: true, api_error: 'rate_limit', api_error_status: null, result: 'API Error' }), 'limit'],
    ['only the status', JSON.stringify({ is_error: true, api_error: null, api_error_status: 429, result: 'API Error' }), 'limit'],
    ['only the text', claude.bare("You've hit your 5-hour limit · resets 9pm (Europe/Moscow)"), 'limit'],
    ['the old text', claude.oldLimit(1796040000), 'limit'],
  ]);
});

test('a full or a lost session matters only to a continuation', () => {
  kinds(onClaude, [['full', claude.full(), 'full', /Prompt is too long/]], { resumed: true });
  kinds(onClaude, [['gone', '', 'gone']], { resumed: true, err: claude.gone(SESSION) });
  kinds(onClaude, [['full at the start', claude.full(), 'lost', /Prompt is too long/]]);
  kinds(onClaude, [['gone at the start', '', 'lost']], { err: claude.gone(SESSION) });
  kinds(onCodex, [['full', codex.fails(codex.full), 'full', /context window/], ['by code', codex.fails('context_length_exceeded'), 'full']], { resumed: true });
  kinds(onCodex, [['gone', '', 'gone']], { resumed: true, err: codex.gone(SESSION) });
  kinds(onCodex, [['full at the start', codex.fails(codex.full), 'lost']]);
  kinds(onCodex, [['gone at the start', '', 'lost']], { err: codex.gone(SESSION) });
});

test('claude: everything else is a broken session', () => {
  kinds(onClaude, [
    ['no network', claude.net(), 'lost', /Connection refused/],
    ['login', claude.login(), 'lost', /Login expired · Please run \/login/],
    ['529', claude.overloaded(), 'lost', /529 Overloaded/],
    ['another error', claude.other(), 'lost', /tool_use ids must be unique/],
    ['not an answer', 'Error: something broke', 'lost', /something broke/],
    ['cut off', claude.answer(SESSION).slice(0, 80), 'lost'],
    ['nothing', '', 'lost'],
  ]);
  kinds(onClaude, [['nothing, resumed', '', 'lost']], { resumed: true });
  kinds(onClaude, [['a session id in use', '', 'lost', /already in use/]], { err: claude.inUse(SESSION) });
});

test('claude: an array of messages is read by its last result', () => {
  const done = onClaude(claude.verbose(claude.answer(SESSION, 'готово', 0.5)));
  assert.deepEqual([done.kind, done.text, done.session, done.cost], ['answer', 'готово', SESSION, 0.5]);
  assert.equal(onClaude(claude.verbose(claude.answer(SESSION, 'ещё работаю'), claude.net(SESSION))).kind, 'lost', 'the last of two');
  assert.equal(onClaude(claude.verbose(claude.net(SESSION), claude.answer(SESSION, 'вернулась'))).text, 'вернулась', 'and the other way round');
  assert.equal(onClaude(claude.verbose(claude.limit(SESSION))).kind, 'limit');
  assert.equal(onClaude(claude.verbose(claude.full()), { resumed: true }).kind, 'full');
  assert.equal(onClaude(claude.verbose()).kind, 'lost', 'no result: no answer, whatever the messages say');
});

test('an answer that talks about limits, logins and lost connections is an answer', () => {
  const texts = ['Добавил обработку «usage limit» и rate_limit', "В тексте: You've hit your 5-hour limit · resets 3:30pm (Europe/Moscow)", 'Кнопка «sign in» ведёт на /login', 'Overloaded, ECONNRESET и 529 обработаны', 'Prompt is too long, no rollout found, context window — показываем ошибку'];
  for (const text of texts) {
    for (const resumed of [false, true]) {
      for (const result of [onClaude(claude.answer(SESSION, text), { resumed }), onCodex(codex.answer('t', text), { resumed, err: codex.noise })]) {
        assert.deepEqual([result.kind, result.text], ['answer', text]);
      }
    }
  }
});

test('the answer carries the session and what it has spent', () => {
  const one = onClaude(claude.answer(SESSION, 'готово', 0.25));
  assert.deepEqual([one.session, one.cost], [SESSION, 0.25]);
  assert.equal(onClaude(claude.net(SESSION)).session, SESSION, 'a failed one too');
  const thread = '01a22c08-f9d5-7583-ad28-5b635c0e4887';
  const two = onCodex(codex.answer(thread));
  assert.deepEqual([two.session, two.tokens], [thread, 1200]);
  assert.ok(!two.cost, 'codex has no price');
  assert.equal(onCodex(codex.offline(thread)).session, thread, 'a failed one too');
});

test('codex: a limit, and everything else is a broken session', () => {
  kinds(onCodex, [
    ['with a time', codex.fails(codex.limit), 'limit', /try again at 3:30 PM/],
    ['later', codex.fails(codex.limitLater), 'limit'],
    ['by its code', codex.fails('{"error":{"type":"usage_limit_reached"}}'), 'limit'],
    ['no network: the live snapshot', codex.offline(), 'lost'],
    ['login', codex.fails(codex.login), 'lost', /sign in again/],
    ['another error', codex.fails(codex.other), 'lost', /invalid_prompt/],
    ['cut off mid-turn', codex.cut(), 'lost'],
    ['only started', codex.started('t'), 'lost'],
    ['nothing', '', 'lost'],
  ]);
});

test('codex: the last outcome counts, what was recovered from does not', () => {
  assert.equal(onCodex(codex.recovered()).kind, 'answer');
  assert.equal(onCodex(`${codex.answer('t', 'первый ход')}${codex.failure(codex.limit)}`).kind, 'limit', 'a later failure');
  assert.equal(onCodex(`${codex.failure(codex.limit)}${codex.failure(codex.login)}`).kind, 'lost', 'the last of two');
});

test('codex: stderr counts only when there are no events', () => {
  assert.equal(onCodex(codex.fails(codex.full), { resumed: true, err: `${codex.noise}usage limit\n` }).kind, 'full');
  assert.equal(onCodex(codex.cut(), { err: codex.noise }).kind, 'lost');
  kinds(onCodex, [['before any event', '', 'lost', /Not logged in/]], { err: 'Not logged in\n' });
});
