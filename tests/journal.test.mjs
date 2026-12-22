// The usage journal is built from the session records Claude Code and Codex keep on disk.
// The fixtures repeat the real record shapes (Claude Code 2.1, Codex 0.170).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { baseEnv, cleanup, newDir, newRepo } from './helpers.mjs';
import { MARKER, checkNote, claudeRecord, codexRecord, collect, readNotes, render, renderLimits, renderNotes, renderSession, resetTime, rollup, writeNote } from '../plugin/scripts/journal.mjs';
import { install, uninstall, userTarget } from '../adapters/codex/build.mjs';

after(cleanup);

const plugin = path.resolve('plugin');
const at = (sec) => new Date(Date.UTC(2026, 10, 20, 10, 0, sec)).toISOString();
const writeLines = (file, entries) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
};
const rules = `# harness\n\nТы работаешь с ${MARKER}. Это весь её постоянный слой.`;

// --- Claude Code ---------------------------------------------------------------------

const SID = '11111111-2222-3333-4444-555555555555';
const common = { cwd: '/work/shop', sessionId: SID, version: '2.1.330', gitBranch: 'feat/x' };
const prompt = (sec, text, promptId, extra = {}) => ({ parentUuid: null, isSidechain: false, promptId, type: 'user', message: { role: 'user', content: text }, uuid: `u${sec}`, timestamp: at(sec), ...common, ...extra });
const toolResult = (sec, promptId) => ({ parentUuid: 'x', isSidechain: false, promptId, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] }, uuid: `r${sec}`, timestamp: at(sec), ...common });
const reply = (sec, id, usage, extra = {}) => ({ parentUuid: 'x', isSidechain: false, message: { id, model: 'claude-fable-5-2', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage }, requestId: `req-${id}`, type: 'assistant', uuid: `a${sec}-${id}`, timestamp: at(sec), ...common, ...extra });
const startHook = (sec) => ({ parentUuid: null, isSidechain: false, type: 'attachment', attachment: { type: 'hook_success', hookName: 'SessionStart:startup', hookEvent: 'SessionStart', stdout: JSON.stringify({ hookSpecificOutput: { additionalContext: rules } }), command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/session-start.mjs"' }, uuid: `h${sec}`, timestamp: at(sec), ...common });
const usage = (input, cacheWrite, cacheRead, output) => ({ input_tokens: input, cache_creation_input_tokens: cacheWrite, cache_read_input_tokens: cacheRead, output_tokens: output });

function claudeSession(projects, { withHook = true } = {}) {
  const file = path.join(projects, '-work-shop', `${SID}.jsonl`);
  writeLines(file, [
    { type: 'mode', mode: 'default', sessionId: SID },
    ...(withHook ? [startHook(0)] : []),
    prompt(0, 'добавь промокоды', 'p1'),
    // one API message is written as several lines, each with a usage snapshot
    reply(10, 'm1', usage(100, 1000, 2000, 5)),
    reply(10, 'm1', usage(100, 1000, 2000, 50)),
    toolResult(20, 'p1'),
    reply(30, 'm2', usage(10, 0, 3000, 20)),
    prompt(3630, 'теперь тесты', 'p2'),
    reply(3640, 'm3', usage(5, 0, 4000, 30)),
  ]);
  const sub = path.join(projects, '-work-shop', SID, 'subagents');
  writeLines(path.join(sub, 'agent-a1.jsonl'), [
    { ...prompt(12, 'карточка', 'p1'), isSidechain: true, agentId: 'a1' },
    { ...reply(18, 's1', usage(7, 0, 500, 40)), isSidechain: true, agentId: 'a1' },
  ]);
  fs.writeFileSync(path.join(sub, 'agent-a1.meta.json'), JSON.stringify({ agentType: 'harness:developer', description: 'Код' }));
  return file;
}

describe('journal: a Claude Code session', () => {
  test('tokens are counted once per API message and split by role', async () => {
    const record = await claudeRecord(claudeSession(newDir('claude')));
    assert.deepEqual(record.tokens, { input: 122, cache_write: 1000, cache_read: 9500, output: 140 });
    assert.deepEqual(record.agents, { developer: { runs: 1, tokens: { input: 7, cache_write: 0, cache_read: 500, output: 40 } } });
    assert.equal(record.tool, 'claude');
    assert.equal(record.session, SID);
    assert.equal(record.repo, 'shop');
    assert.equal(record.branch, 'feat/x');
    assert.equal(record.model, 'claude-fable-5-2');
    assert.equal(record.prompts, 2);
  });

  test('a session where harness roles ran is marked as a flow session', async () => {
    const projects = newDir('claude');
    const file = claudeSession(projects);
    assert.equal((await claudeRecord(file)).flow, true);
    fs.writeFileSync(path.join(projects, '-work-shop', SID, 'subagents', 'agent-a1.meta.json'), JSON.stringify({ agentType: 'general-purpose' }));
    const plain = await claudeRecord(file);
    assert.equal(plain.flow, false);
    assert.equal(plain.harness, true);
  });

  test('every sub-agent run is a step of the process log', async () => {
    const record = await claudeRecord(claudeSession(newDir('claude')));
    assert.deepEqual(record.steps, [
      {
        role: 'developer',
        started: at(12),
        ms: 6_000,
        turns: 1,
        tokens: { input: 7, cache_write: 0, cache_read: 500, output: 40 },
        calls: 0,
        kinds: { shell: 0, tests: 0, e2e: 0, edits: 0, reads: 0, other: 0 },
        context: 507,
        denied: 0,
        errors: 0,
        model: 'claude-fable-5-2',
        runs: [{ started: at(12), ms: 6_000, calls: 0 }],
      },
    ]);
  });

  test('waiting for the next prompt is not agent time', async () => {
    const record = await claudeRecord(claudeSession(newDir('claude')));
    assert.equal(record.started, at(0));
    assert.equal(record.ended, at(3640));
    assert.equal(record.active_ms, 40_000);
  });

  test('a message the tool wrote itself is not a prompt of the person', async () => {
    const file = path.join(newDir('claude'), '-work-shop', `${SID}.jsonl`);
    writeLines(file, [
      prompt(0, 'сделай фичу', 'p1'),
      reply(10, 'm1', usage(1, 0, 0, 1)),
      // a background sub-agent finished five minutes later: the agent was working all this time
      prompt(310, '<task-notification> ... </task-notification>', 'p2', { origin: { kind: 'task-notification' }, promptSource: 'system' }),
      reply(320, 'm2', usage(1, 0, 0, 1)),
      // a hook answered after the agent stopped
      prompt(321, 'Stop hook feedback: ...', 'p2', { isMeta: true }),
      reply(330, 'm3', usage(1, 0, 0, 1)),
    ]);
    const record = await claudeRecord(file);
    assert.equal(record.prompts, 1);
    assert.equal(record.active_ms, 330_000);
  });

  test('a local command the model never answered is not a prompt', async () => {
    const file = path.join(newDir('claude'), '-work-shop', `${SID}.jsonl`);
    writeLines(file, [
      prompt(0, 'model', 'p1', { origin: { kind: 'human' }, promptSource: 'typed' }),
      prompt(5, '<command-name>/model</command-name>', 'p2'),
      prompt(5, '<local-command-stdout>Set model</local-command-stdout>', 'p2'),
      prompt(60, 'сделай фичу', 'p3', { origin: { kind: 'human' }, promptSource: 'typed' }),
      reply(70, 'm1', usage(1, 0, 0, 1)),
    ]);
    assert.equal((await claudeRecord(file)).prompts, 1);
  });

  test('a silent gap longer than a quarter of an hour is not agent time either', async () => {
    const file = path.join(newDir('claude'), '-work-shop', `${SID}.jsonl`);
    writeLines(file, [prompt(0, 'запусти', 'p1'), reply(10, 'm1', usage(1, 0, 0, 1)), toolResult(7210, 'p1'), reply(7220, 'm2', usage(1, 0, 0, 1))]);
    assert.equal((await claudeRecord(file)).active_ms, 20_000);
  });

  test('the harness is recognised by its session start hook, not by a mention in the talk', async () => {
    assert.equal((await claudeRecord(claudeSession(newDir('claude')))).harness, true);
    const projects = newDir('claude');
    const file = claudeSession(projects, { withHook: false });
    fs.appendFileSync(file, `${JSON.stringify(prompt(3700, `что такое ${MARKER}?`, 'p3'))}\n`);
    assert.equal((await claudeRecord(file)).harness, false);
  });

  test('a session without a single model reply gives no record', async () => {
    const file = path.join(newDir('claude'), '-work-shop', `${SID}.jsonl`);
    writeLines(file, [{ type: 'mode', mode: 'default', sessionId: SID }, prompt(0, 'привет', 'p1')]);
    assert.equal(await claudeRecord(file), null);
  });
});

// What the numbers of one session must show to find a bottleneck without opening its record:
// how long the main session worked alone, what kind of calls every role made, run by run.
const call = (sec, id, name, input) => ({ ...reply(sec, id, usage(10, 0, 1000, 5)), message: { id, model: 'claude-fable-5-2', role: 'assistant', content: [{ type: 'tool_use', id: `tool-${id}`, name, input }], usage: usage(10, 0, 1000, 5) } });
const failed = (sec, promptId, text) => ({ ...toolResult(sec, promptId), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', is_error: true, content: text }] } });
const refusal = (sec, promptId) => failed(sec, promptId, 'Permission for this action was denied by the Claude Code auto mode classifier.');
const stopPush = (sec) => ({ type: 'user', isMeta: true, isSidechain: false, uuid: `stop-${sec}`, timestamp: at(sec), cwd: '/work/shop', gitBranch: 'feat/x', message: { role: 'user', content: 'Stop hook feedback:\nharness: в этой сессии менялся код (файлов: 3), а проверки на текущем состоянии не проходили.' } });

function flowSession(projects) {
  const file = path.join(projects, '-work-shop', `${SID}.jsonl`);
  writeLines(file, [
    startHook(0),
    prompt(0, 'почини баг', 'p1', { origin: { kind: 'human' }, promptSource: 'typed' }),
    call(5, 'm1', 'Bash', { command: 'grep -rn "limit" src' }),
    toolResult(6, 'p1'),
    call(8, 'm2', 'Bash', { command: 'git reset --hard FETCH_HEAD' }),
    refusal(9, 'p1'),
    call(20, 'm3', 'Skill', { skill: 'harness:flow' }),
    toolResult(21, 'p1'),
    call(30, 'm4', 'Read', { file_path: '/opt/agent-harness/plugin/skills/flow/modes/critical.md' }),
    toolResult(31, 'p1'),
    call(40, 'm5', 'Agent', { subagent_type: 'harness:tester', prompt: 'карточка' }),
    toolResult(140, 'p1'),
    reply(150, 'm6', usage(10, 0, 1000, 5)),
  ]);
  const sub = path.join(projects, '-work-shop', SID, 'subagents');
  const inside = (entry) => ({ ...entry, isSidechain: true, agentId: 'b1' });
  writeLines(path.join(sub, 'agent-b1.jsonl'), [
    // a preloaded skill and the card arrive as two messages: one run, not two
    inside(prompt(41, 'текст скилла', 'p1')),
    inside(prompt(41, 'карточка', 'p1')),
    inside(call(45, 's1', 'Bash', { command: 'yarn test src/a.test.ts' })),
    inside(toolResult(50, 'p1')),
    inside(call(55, 's2', 'Edit', { file_path: '/work/shop/src/a.test.ts' })),
    inside(toolResult(56, 'p1')),
    inside(reply(60, 's3', usage(10, 0, 2000, 5))),
    // the orchestrator came back forty seconds later
    inside(prompt(100, 'правки после ревью', 'p1')),
    inside(call(110, 's4', 'Bash', { command: 'cat /opt/agent-harness/plugin/skills/testing/e2e.md && npx playwright test e2e/a.spec.ts' })),
    inside(toolResult(130, 'p1')),
    inside(call(131, 's5', 'Bash', { command: 'git push origin --delete feature/x' })),
    inside(failed(132, 'p1', 'harness: ЗАПРЕТ [force-push] Удаление веток и тегов на удалённом репозитории запрещено.')),
    inside(reply(135, 's6', usage(10, 0, 2000, 5))),
  ]);
  // A role started under a name of its own: the type field carries the name, the role is kept aside.
  fs.writeFileSync(path.join(sub, 'agent-b1.meta.json'), JSON.stringify({ agentType: 'tester-x', name: 'tester-x', spawnedAgentType: 'harness:tester', description: 'Тесты' }));
  return file;
}

describe('journal: one session step by step', () => {
  test('the main session: its own calls, what it did before the flow and before the first role', async () => {
    const record = await claudeRecord(flowSession(newDir('claude')));
    assert.deepEqual(record.main, {
      calls: 5,
      kinds: { shell: 2, tests: 0, e2e: 0, edits: 0, reads: 1, other: 2 },
      context: 1010,
      before_flow: { ms: 20_000, calls: 2 },
      before_role: { ms: 40_000, calls: 4 },
    });
    assert.equal(record.denied, 1);
    assert.deepEqual(record.skills, ['flow']);
    assert.equal(record.sessions_started, 0);
  });

  test('harness files that were opened are listed, whoever opened them', async () => {
    const record = await claudeRecord(flowSession(newDir('claude')));
    assert.deepEqual(record.files, ['flow/modes/critical.md', 'testing/e2e.md']);
  });

  test('a role: kinds of calls and every run with its own time', async () => {
    const [step] = (await claudeRecord(flowSession(newDir('claude')))).steps;
    assert.equal(step.role, 'tester');
    assert.equal(step.turns, 2);
    assert.equal(step.calls, 4);
    assert.deepEqual(step.kinds, { shell: 1, tests: 1, e2e: 1, edits: 1, reads: 0, other: 0 });
    assert.equal(step.context, 2010);
    assert.equal(step.errors, 1);
    assert.equal(step.model, 'claude-fable-5-2');
    assert.deepEqual(step.runs, [
      { started: at(41), ms: 19_000, calls: 2 },
      { started: at(100), ms: 35_000, calls: 2 },
    ]);
  });

  test('what the harness itself did to the session is counted apart from other refusals', async () => {
    const file = flowSession(newDir('claude'));
    const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
    // the stop hook sent the orchestrator back twice while it waited, then it ran the check
    lines.splice(lines.length - 1, 0, JSON.stringify(stopPush(141)), JSON.stringify(stopPush(143)));
    lines.push(JSON.stringify(call(151, 'm7', 'Bash', { command: 'node "/opt/agent-harness/plugin/scripts/verify.mjs" --list' })), JSON.stringify(toolResult(152, 'p1')));
    lines.push(JSON.stringify(call(153, 'm8', 'Bash', { command: 'node "/opt/agent-harness/plugin/scripts/verify.mjs"' })), JSON.stringify(toolResult(154, 'p1')));
    lines.push(JSON.stringify(call(155, 'm9', 'AskUserQuestion', { questions: [] })), JSON.stringify(toolResult(156, 'p1')), JSON.stringify(reply(157, 'm10', usage(1, 0, 0, 1))));
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
    const record = await claudeRecord(file);
    assert.deepEqual(record.hooks, { stop: 2, blocks: { 'force-push': 1 }, inside: {} });
    // the classifier's refusal is not the harness's block, and the other way round
    assert.equal(record.denied, 1);
    assert.equal(record.errors, 2);
    assert.equal(record.verify, 1);
    assert.equal(record.questions, 1);
    // a hook's message is not the person's prompt
    assert.equal(record.prompts, 1);
    const text = renderSession(rollup([record])[0]);
    assert.ok(text.includes('обвязка вмешалась: стоп-хук вернул к работе 2 раз, запреты: force-push 1'), text);
    assert.ok(text.includes('проверок запущено: 1 · ошибок инструментов: 2 · вопросов пользователю: 1'), text);
    assert.ok(text.includes('Разбор задачи не записан.'), text);
  });

  // Seen on a real task: a test of the project committed and pushed inside its own fixture,
  // the hooks stopped it, and the view of the session still said "запреты: нет".
  test('a block inside what a command started on its own is counted apart', async () => {
    const file = flowSession(newDir('claude'));
    const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
    const said = (sec, tool, text) => ({ ...toolResult(sec, 'p1'), uuid: `said${sec}`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tool-${tool}`, content: text }] } });
    lines.push(JSON.stringify(call(151, 'm7', 'Bash', { command: 'node verify.mjs' })), JSON.stringify(said(152, 'm7', '✗ test — yarn run test\n  harness: ЗАПРЕТ [deps]\n  …\n  harness: ЗАПРЕТ [deps]\n  harness: ЗАПРЕТ [push-main]')));
    // a file that quotes a block is not a block
    lines.push(JSON.stringify(call(153, 'm8', 'Read', { file_path: '/work/shop/notes.md' })), JSON.stringify(said(154, 'm8', 'вчера было: harness: ЗАПРЕТ [secrets]')), JSON.stringify(reply(157, 'm9', usage(1, 0, 0, 1))));
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
    const record = await claudeRecord(file);
    // one answer of a tool is one sighting of a rule, however many times it is printed there
    assert.deepEqual(record.hooks.inside, { deps: 1, 'push-main': 1 });
    assert.deepEqual(record.hooks.blocks, { 'force-push': 1 });
    const text = renderSession(rollup([record])[0]);
    assert.ok(text.includes('запреты внутри команд'), text);
    assert.ok(text.includes('deps 1, push-main 1'), text);
    assert.equal(renderSession(rollup([await claudeRecord(flowSession(newDir('claude')))])[0]).includes('запреты внутри команд'), false);
  });

  test('a session without the flow and without roles has nothing before them', async () => {
    const record = await claudeRecord(claudeSession(newDir('claude')));
    assert.equal(record.main.before_flow, null);
    assert.equal(record.main.before_role, null);
    assert.deepEqual(record.files, []);
  });

  test('a separate session started from the shell is counted', async () => {
    const file = path.join(newDir('claude'), '-work-shop', `${SID}.jsonl`);
    writeLines(file, [prompt(0, 'задача', 'p1'), call(5, 'm1', 'Bash', { command: 'cd ../api && claude -p "карточка" --agent harness:orchestrator --output-format json' }), toolResult(90, 'p1'), reply(95, 'm2', usage(1, 0, 0, 1))]);
    assert.equal((await claudeRecord(file)).sessions_started, 1);
  });

  test('the view of one session shows all of it and nothing of the talk', async () => {
    const [session] = rollup([await claudeRecord(flowSession(newDir('claude')))]);
    const text = renderSession(session);
    for (const piece of ['Сессия 11111111', 'обвязка: флоу', 'отказов инструментам: 1', 'до загрузки флоу: <1 м, вызовов 2', 'до первой роли:   1 м, вызовов 4', 'flow/modes/critical.md', 'отдельных сессий запущено: 0', 'РОЛИ', 'ХОД', 'tester', '1 из 2', '2 из 2']) {
      assert.ok(text.includes(piece), `no "${piece}" in:\n${text}`);
    }
    for (const secret of ['почини баг', 'карточка', 'grep', 'a.test.ts']) assert.equal(text.includes(secret), false, secret);
  });

  test('the command line finds a session by the start of its id', () => {
    const box = machine();
    flowSession(path.join(box.home, '.claude', 'projects'));
    const run = (...args) => spawnSync('node', [path.join(plugin, 'scripts', 'journal.mjs'), ...args], { env: { ...baseEnv, ...box.env }, encoding: 'utf8' });
    const found = run('--since', '2026-11-01', '--session', '1111');
    assert.equal(found.status, 0, found.stderr);
    assert.match(found.stdout, /Сессия 11111111/);
    assert.equal(run('--since', '2026-11-01', '--session', 'zzzz').status, 2);
  });
});

// The limit is one for every session of the account, so the question "will two tasks fit"
// is answered by windows of the limit, not by sessions.
describe('journal: limit windows', () => {
  const OTHER = '99999999-2222-3333-4444-555555555555';
  const spend = (sec, id, model, { write = 0, long = 0, read = 0, output = 0 }) => {
    const entry = reply(sec, id, { ...usage(0, write + long, read, output), cache_creation: { ephemeral_5m_input_tokens: write, ephemeral_1h_input_tokens: long } });
    entry.message.model = model;
    return entry;
  };
  const hit = (sec, text) => ({ parentUuid: 'x', isSidechain: false, type: 'assistant', isApiErrorMessage: true, message: { id: `lim${sec}`, model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }] }, uuid: `l${sec}`, timestamp: at(sec), ...common });
  const elsewhere = (entry) => ({ ...entry, cwd: '/work/api', sessionId: OTHER });

  async function twoSessions(extra = []) {
    const projects = newDir('claude');
    const first = path.join(projects, '-work-shop', `${SID}.jsonl`);
    // 10:01 UTC: $10 of cache writes, $2 of cache reads, $4 of output on the dearer model
    writeLines(first, [prompt(0, 'задача', 'p1'), spend(60, 'm1', 'claude-fable-5-2', { write: 1_000_000, read: 10_000_000, output: 100_000 })]);
    const second = path.join(projects, '-work-api', `${OTHER}.jsonl`);
    writeLines(
      second,
      [
        // six hours earlier: the same account, but before the window
        prompt(-21600, 'раньше', 'p0'),
        spend(-21590, 'm0', 'claude-opus-5-5', { write: 1_000_000 }),
        prompt(100, 'задача', 'p1'),
        // 10:02 UTC: $8 of one-hour cache writes
        spend(120, 'm2', 'claude-opus-5-5', { long: 1_000_000 }),
        // 10:10 UTC is 13:10 in Moscow: the window is 10:30 → 15:30 there
        hit(600, "You've hit your 5-hour limit · resets 3:30pm (Europe/Moscow)"),
        ...extra,
      ].map(elsewhere),
    );
    return [await claudeRecord(first), await claudeRecord(second)];
  }

  test('the moment of the reset is read from the message of the limit', () => {
    const at1432 = Date.parse('2026-11-23T11:32:20Z');
    assert.equal(resetTime(at1432, '3:30pm (Europe/Moscow)'), Date.parse('2026-11-23T12:30:00Z'));
    assert.equal(resetTime(at1432, '12am (UTC)'), Date.parse('2026-11-24T00:00:00Z'));
    assert.equal(resetTime(at1432, '3:30pm (Nowhere/Land)'), null);
    assert.equal(resetTime(at1432, 'soon'), null);
  });

  test('a record keeps the spending by time and model, and the hits of the limit', async () => {
    const [first, second] = await twoSessions();
    assert.deepEqual(first.usage, [['2026-11-20T10:00:00.000Z', 'claude-fable-5-2', 0, 1_000_000, 0, 10_000_000, 100_000, 1]]);
    assert.deepEqual(first.limits, []);
    assert.equal(second.usage.length, 2);
    assert.deepEqual(second.limits, [{ at: at(600), kind: '5-hour', resets: '3:30pm (Europe/Moscow)' }]);
    // the message of the limit is not a reply of the model
    assert.equal(second.tokens.cache_write, 2_000_000);
  });

  test('a window shows every session in it and its share, and leaves out what was before', async () => {
    const text = renderLimits(await twoSessions(), { since: Date.parse('2026-11-01T00:00:00Z') });
    assert.match(text, /лимит \(5-hour\) сработал/);
    assert.match(text, /всего ≈ \$24\n/);
    assert.match(text, /11111111\s+shop\s+нет\s+fable-5-2\s+16\s+67%\s+1\s/);
    assert.match(text, /99999999\s+api\s+нет\s+opus-5-5\s+8\.0\s+33%\s+1\s/);
    assert.match(text, /ПО ДНЯМ/);
    assert.match(text, /не формула лимита/);
  });

  test('a limit without a readable window is still shown, and a quiet period says so', async () => {
    const records = await twoSessions([hit(700, "You've hit your weekly limit · resets Nov 27")]);
    const text = renderLimits(records, { since: Date.parse('2026-11-01T00:00:00Z') });
    assert.match(text, /Лимит \(weekly\) сработал/);
    assert.match(text, /Окно по этой записи не определить/);
    assert.match(renderLimits(records, { since: Date.parse('2026-11-21T00:00:00Z') }), /За период лимит не срабатывал/);
  });

  test('a model without a known price is shown without a sum', async () => {
    const projects = newDir('claude');
    const file = path.join(projects, '-work-shop', `${SID}.jsonl`);
    writeLines(file, [prompt(0, 'задача', 'p1'), spend(60, 'm1', 'claude-next-9', { write: 1000 }), hit(600, "You've hit your 5-hour limit · resets 3:30pm (Europe/Moscow)")]);
    const text = renderLimits([await claudeRecord(file)], { since: 0 });
    assert.match(text, /next-9\s+\?/);
    assert.match(text, /Без цены \(в суммы не вошли\): claude-next-9/);
  });

  test('the command line prints the windows', () => {
    const box = machine();
    const file = path.join(box.home, '.claude', 'projects', '-work-shop', `${SID}.jsonl`);
    writeLines(file, [prompt(0, 'задача', 'p1'), spend(60, 'm1', 'claude-opus-5-5', { write: 1_000_000 }), hit(600, "You've hit your 5-hour limit · resets 3:30pm (Europe/Moscow)")]);
    const res = spawnSync('node', [path.join(plugin, 'scripts', 'journal.mjs'), '--since', '2026-11-01', '--limits'], { env: { ...baseEnv, ...box.env }, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Лимиты Claude Code/);
    assert.match(res.stdout, /всего ≈ \$5\.0/);
  });
});

// --- Codex -----------------------------------------------------------------------------

const row = (sec, type, payload) => ({ timestamp: at(sec), type, payload });
const tokenCount = (sec, input, cached, output, percent) =>
  row(sec, 'event_msg', {
    type: 'token_count',
    info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, total_tokens: input + output } },
    rate_limits: { limit_id: 'codex', primary: { used_percent: percent, window_minutes: 10080, resets_at: 1795679795 }, secondary: null },
  });
const instructions = (sec, text) => row(sec, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });

function codexRoot(home, { withRules = true } = {}) {
  const file = path.join(home, 'sessions', '2026', '11', '20', 'rollout-2026-11-20T10-00-00-root-1.jsonl');
  writeLines(file, [
    row(0, 'session_meta', { id: 'root-1', cwd: '/work/shop', cli_version: '0.170.0', originator: 'codex_exec', source: 'exec', git: { branch: 'main' } }),
    row(0, 'event_msg', { type: 'task_started', turn_id: 't1' }),
    instructions(0, withRules ? `<!-- harness:begin (generated, do not edit) -->\n${rules}` : 'Правила профиля.'),
    row(1, 'turn_context', { turn_id: 't1', cwd: '/work/shop', model: 'gpt-6.2-astra' }),
    instructions(2, `расскажи, что такое ${MARKER}`),
    tokenCount(20, 1000, 800, 50, 77),
    tokenCount(60, 3000, 2500, 120, 78),
    row(61, 'event_msg', { type: 'task_complete', turn_id: 't1', duration_ms: 60_000 }),
    row(100, 'event_msg', { type: 'task_started', turn_id: 't2' }),
    row(105, 'event_msg', { type: 'turn_aborted', turn_id: 't2', duration_ms: 5_000 }),
  ]);
  return file;
}

function codexChild(home) {
  const file = path.join(home, 'sessions', '2026', '11', '20', 'rollout-2026-11-20T10-00-30-child-1.jsonl');
  writeLines(file, [
    row(30, 'session_meta', {
      id: 'child-1',
      parent_thread_id: 'root-1',
      cwd: '/work/shop',
      source: { subagent: { thread_spawn: { parent_thread_id: 'root-1', depth: 1, agent_role: 'harness-reviewer' } } },
      agent_role: 'harness-reviewer',
    }),
    row(30, 'event_msg', { type: 'task_started', turn_id: 'c1' }),
    row(31, 'turn_context', { turn_id: 'c1', model: 'gpt-6.2-astra' }),
    tokenCount(50, 500, 400, 30, 79),
    row(51, 'event_msg', { type: 'task_complete', turn_id: 'c1', duration_ms: 20_000 }),
  ]);
  return file;
}

describe('journal: a Codex thread', () => {
  test('tokens, agent time and the limit come from the thread record', async () => {
    const home = newDir('codex');
    const record = await codexRecord(codexRoot(home), home);
    assert.deepEqual(record.tokens, { input: 500, cache_write: 0, cache_read: 2500, output: 120 });
    assert.deepEqual(record.limit, { start: 77, end: 78, window_min: 10080 });
    assert.equal(record.active_ms, 65_000);
    assert.equal(record.prompts, 2);
    assert.equal(record.tool, 'codex');
    assert.equal(record.session, 'root-1');
    assert.equal(record.parent, null);
    assert.equal(record.repo, 'shop');
    assert.equal(record.branch, 'main');
    assert.equal(record.model, 'gpt-6.2-astra');
  });

  test('a sub-agent thread keeps its parent and its role', async () => {
    const home = newDir('codex');
    const record = await codexRecord(codexChild(home), home);
    assert.equal(record.parent, 'root-1');
    assert.equal(record.role, 'reviewer');
  });

  test('the harness is recognised in the starting instructions only', async () => {
    const home = newDir('codex');
    assert.equal((await codexRecord(codexRoot(home), home)).harness, true);
    assert.equal((await codexRecord(codexRoot(home, { withRules: false }), home)).harness, false);
  });
});

// --- collecting --------------------------------------------------------------------------

function machine() {
  const home = newDir('machine');
  const env = { HOME: home, HARNESS_HOME: path.join(home, '.harness') };
  const sessions = path.join(env.HARNESS_HOME, 'journal', 'sessions');
  return { home, env, sessions, stored: () => (fs.existsSync(sessions) ? fs.readdirSync(sessions).sort() : []) };
}

describe('journal: collecting', () => {
  test('one record per session; an unchanged session is not read again', async () => {
    const box = machine();
    const transcript = claudeSession(path.join(box.home, '.claude', 'projects'));
    codexRoot(path.join(box.home, '.codex'));
    assert.equal((await collect({ env: box.env })).updated, 2);
    assert.deepEqual(box.stored(), [`claude-${SID}.json`, 'codex-rollout-2026-11-20T10-00-00-root-1.json']);
    assert.equal((await collect({ env: box.env })).updated, 0);

    fs.appendFileSync(transcript, `${JSON.stringify(reply(3650, 'm4', usage(1, 0, 0, 1000)))}\n`);
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(transcript, later, later);
    assert.equal((await collect({ env: box.env })).updated, 1);
    const record = JSON.parse(fs.readFileSync(path.join(box.sessions, `claude-${SID}.json`), 'utf8'));
    assert.equal(record.tokens.output, 1140);
  });

  test('a sub-agent that is still writing refreshes its session', async () => {
    const box = machine();
    const projects = path.join(box.home, '.claude', 'projects');
    claudeSession(projects);
    await collect({ env: box.env });
    const sub = path.join(projects, '-work-shop', SID, 'subagents', 'agent-a1.jsonl');
    fs.appendFileSync(sub, `${JSON.stringify({ ...reply(19, 's2', usage(1, 0, 0, 60)), isSidechain: true })}\n`);
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(sub, later, later);
    assert.equal((await collect({ env: box.env })).updated, 1);
  });

  test('sessions older than the window are left alone', async () => {
    const box = machine();
    const transcript = claudeSession(path.join(box.home, '.claude', 'projects'));
    const old = new Date(Date.now() - 60 * 24 * 3600 * 1000);
    fs.utimesSync(transcript, old, old);
    for (const name of fs.readdirSync(path.join(path.dirname(transcript), SID, 'subagents'))) {
      fs.utimesSync(path.join(path.dirname(transcript), SID, 'subagents', name), old, old);
    }
    assert.equal((await collect({ env: box.env })).updated, 0);
    assert.deepEqual(box.stored(), []);
  });

  test('Codex profiles the adapter was installed into are read too', async () => {
    const box = machine();
    const work = path.join(box.home, '.codex-second');
    install(userTarget({ ...box.env, CODEX_HOME: work }));
    codexRoot(work);
    assert.equal((await collect({ env: box.env })).updated, 1);
    uninstall(userTarget({ ...box.env, CODEX_HOME: work }));
    codexChild(work);
    assert.equal((await collect({ env: box.env })).updated, 0);
  });

  test('records written by an older version of the journal are read again', async () => {
    const box = machine();
    claudeSession(path.join(box.home, '.claude', 'projects'));
    assert.equal((await collect({ env: box.env })).updated, 1);
    fs.writeFileSync(path.join(box.env.HARNESS_HOME, 'journal', 'version'), '0');
    assert.equal((await collect({ env: box.env })).updated, 1);
    assert.equal((await collect({ env: box.env })).updated, 0);
  });

  test('a broken record of one session does not stop the others', async () => {
    const box = machine();
    claudeSession(path.join(box.home, '.claude', 'projects'));
    fs.writeFileSync(path.join(box.home, '.claude', 'projects', '-work-shop', 'broken.jsonl'), '{not json\n\n{"type":"assistant"}\n');
    assert.equal((await collect({ env: box.env })).updated, 1);
  });
});

// --- summary -----------------------------------------------------------------------------

describe('journal: summary', () => {
  test('Codex sub-agent threads are folded into the session that started them', async () => {
    const home = newDir('codex');
    const sessions = rollup([await codexRecord(codexRoot(home), home), await codexRecord(codexChild(home), home)]);
    assert.equal(sessions.length, 1);
    const [session] = sessions;
    assert.deepEqual(session.tokens, { input: 600, cache_write: 0, cache_read: 2900, output: 150 });
    assert.deepEqual(session.agents, { reviewer: { runs: 1, tokens: { input: 100, cache_write: 0, cache_read: 400, output: 30 } } });
    assert.deepEqual(session.limit, { start: 77, end: 79, window_min: 10080 });
    assert.equal(session.active_ms, 65_000);
    assert.deepEqual(session.steps, [{ role: 'reviewer', started: at(30), ms: 20_000, turns: 1, tokens: { input: 100, cache_write: 0, cache_read: 400, output: 30 } }]);
    assert.deepEqual(session.threads, ['root-1', 'child-1']);
    assert.equal(session.flow, true);
    assert.equal(rollup([await codexRecord(codexRoot(home), home)])[0].flow, false);
  });

  test('a sub-agent thread whose parent is not in the journal still counts', async () => {
    const home = newDir('codex');
    const sessions = rollup([await codexRecord(codexChild(home), home)]);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].tokens.output, 30);
  });

  test('the report shows tools, roles, repositories and the Codex limit', async () => {
    const home = newDir('codex');
    const records = [
      await claudeRecord(claudeSession(newDir('claude'))),
      await codexRecord(codexRoot(home), home),
      await codexRecord(codexChild(home), home),
    ];
    const text = render(rollup(records), { since: Date.UTC(2026, 10, 1) });
    for (const piece of ['claude', 'codex', 'shop', 'developer', 'reviewer', '77% → 79%', 'сессий: 2', 'флоу']) {
      assert.ok(text.includes(piece), `no "${piece}" in:\n${text}`);
    }
    assert.ok(!text.includes('добавь промокоды'), 'a prompt leaked into the report');
    assert.equal(render(rollup(records), { since: Date.UTC(2027, 0, 1) }).includes('shop'), false);
  });
});

// A session of the same tool that has nothing of the harness: no rules, no roles.
function plainSession(projects) {
  const file = claudeSession(projects, { withHook: false });
  fs.writeFileSync(path.join(projects, '-work-shop', SID, 'subagents', 'agent-a1.meta.json'), JSON.stringify({ agentType: 'general-purpose' }));
  return file;
}

describe('journal: only the harness is counted', () => {
  const records = async () => {
    const home = newDir('codex');
    return [
      await claudeRecord(plainSession(newDir('claude'))),
      await codexRecord(codexRoot(home), home),
      await codexRecord(codexChild(home), home),
    ];
  };

  test('sessions without the harness are kept apart and left out of the report', async () => {
    const text = render(rollup(await records()), { since: 0 });
    assert.ok(text.includes('сессий: 1'), text);
    assert.ok(text.includes('codex'));
    assert.equal(/^\S+\s+\d\d-\d\d \d\d:\d\d\s+claude/m.test(text), false, text);
    assert.match(text, /Без обвязки: 1/);
  });

  test('they are shown for comparison on request', async () => {
    const text = render(rollup(await records()), { since: 0, all: true });
    assert.ok(text.includes('сессий: 2 (с обвязкой: 1)'), text);
    assert.match(text, /^11111111\s+\d\d-\d\d \d\d:\d\d\s+claude\s+нет/m);
    assert.match(text, /^root-1\s+\d\d-\d\d \d\d:\d\d\s+codex\s+флоу/m);
  });

  test('the command line follows the same rule', () => {
    const box = machine();
    plainSession(path.join(box.home, '.claude', 'projects'));
    const run = (...args) => spawnSync('node', [path.join(plugin, 'scripts', 'journal.mjs'), '--since', '2026-11-01', ...args], { env: { ...baseEnv, ...box.env }, encoding: 'utf8' }).stdout;
    assert.match(run(), /Без обвязки: 1/);
    assert.equal(run('--json').trim(), '');
    assert.equal(JSON.parse(run('--json', '--all').trim()).harness, false);
    assert.match(run('--all'), /shop/);
  });
});

// --- wiring ------------------------------------------------------------------------------

describe('journal: wiring', () => {
  test('the marker is a phrase of the always-on rules', () => {
    assert.ok(fs.readFileSync(path.join(plugin, 'hooks', 'core-rules.md'), 'utf8').includes(MARKER));
  });

  test('the record keeps numbers and places, never prompts', async () => {
    const record = await claudeRecord(claudeSession(newDir('claude')));
    assert.ok(!JSON.stringify(record).includes('промокоды'));
  });

  test('a session start refreshes the journal in the background, unless switched off', async () => {
    const box = machine();
    claudeSession(path.join(box.home, '.claude', 'projects'));
    const repo = newRepo();
    const start = (extra) =>
      spawnSync('node', [path.join(plugin, 'hooks', 'session-start.mjs')], {
        cwd: repo,
        input: JSON.stringify({ session_id: 's1', cwd: repo }),
        env: { ...baseEnv, ...box.env, ...extra },
        encoding: 'utf8',
      });
    assert.equal(start({ HARNESS_JOURNAL: 'off' }).status, 0);
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.deepEqual(box.stored(), []);

    assert.equal(start({ HARNESS_JOURNAL: '' }).status, 0);
    const deadline = Date.now() + 15_000;
    while (!box.stored().length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(box.stored(), [`claude-${SID}.json`]);
  });

  test('the command prints a summary for the asked period', () => {
    const box = machine();
    claudeSession(path.join(box.home, '.claude', 'projects'));
    const res = spawnSync('node', [path.join(plugin, 'scripts', 'journal.mjs'), '--since', '2026-11-01'], { env: { ...baseEnv, ...box.env }, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /shop/);
    assert.match(res.stdout, /developer/);
    const json = spawnSync('node', [path.join(plugin, 'scripts', 'journal.mjs'), '--since', '2026-11-01', '--json'], { env: { ...baseEnv, ...box.env }, encoding: 'utf8' });
    assert.equal(JSON.parse(json.stdout.trim().split('\n')[0]).session, SID);
  });
});

// --- task notes --------------------------------------------------------------------------
// What the numbers cannot tell: the orchestrator writes down what the task was, where it
// was hard and what in the harness itself got in the way.

const note = () => ({
  task: 'Промокоды в корзине: скидка по коду, один код на заказ.',
  type: 'feature',
  outcome: 'done',
  modes: ['simple'],
  scope: { repos: 1, packages: ['cart', 'api'], files: 7, shape: 'Новый модуль в cart и одно поле в ответе API.' },
  review: { rounds: 2, blocker: 1, important: 3, minor: 4, dismissed: 2 },
  questions: 1,
  hard: ['Тест на истёкший код зависел от системных часов.'],
  dead_ends: ['Мок таймеров сделал тест нечестным, вернули настоящие часы.'],
  harness: { helped: ['Пересказ поймал вторую трактовку: код на заказ или на товар.'], hindered: ['Второй круг ревью перечитал весь дифф, а не только правки.'] },
});

describe('journal: task notes', () => {
  test('a complete note passes, a thin one is sent back with what is missing', () => {
    assert.deepEqual(checkNote(note()), []);
    assert.deepEqual(checkNote({ ...note(), hard: [], dead_ends: [], harness: { helped: [], hindered: [] } }), []);
    const problems = checkNote({ task: '', type: 'epic', scope: { repos: 1 }, review: { rounds: 'много' } });
    for (const field of ['task', 'type', 'outcome', 'modes', 'scope', 'review', 'questions', 'hard', 'dead_ends', 'harness']) {
      assert.ok(problems.some((line) => line.startsWith(`${field}:`)), `nothing said about ${field}`);
    }
    assert.ok(checkNote('text').length);
  });

  test('a note is tied to the session of the tool that wrote it', () => {
    const box = machine();
    const claude = writeNote(note(), { env: { ...box.env, CLAUDE_CODE_SESSION_ID: SID }, cwd: '/work/shop' });
    assert.equal(path.dirname(claude), path.join(box.env.HARNESS_HOME, 'journal', 'notes'));
    // Codex started from inside another agent's shell still writes as Codex
    writeNote(note(), { env: { ...box.env, CLAUDE_CODE_SESSION_ID: SID, CODEX_THREAD_ID: 'root-1' }, cwd: '/work/shop' });
    const notes = readNotes(box.env).sort((a, b) => a.tool.localeCompare(b.tool));
    assert.deepEqual(notes.map((entry) => [entry.tool, entry.session, entry.repo]), [['claude', SID, 'shop'], ['codex', 'root-1', 'shop']]);
    assert.equal(notes[0].task, note().task);
    assert.deepEqual(notes[0].review, note().review);
  });

  test('fields the journal does not know are not stored', () => {
    const box = machine();
    writeNote({ ...note(), diff: 'const secret = 1;', scope: { ...note().scope, code: 'x' } }, { env: box.env, cwd: '/work/shop' });
    const [stored] = readNotes(box.env);
    assert.equal(stored.diff, undefined);
    assert.equal(stored.scope.code, undefined);
    assert.equal(stored.tool, 'other');
  });

  test('when the journal folder is closed for writing, the note waits in a temp folder and is picked up later', async () => {
    const box = machine();
    const closed = path.join(box.home, 'closed');
    fs.mkdirSync(closed);
    fs.chmodSync(closed, 0o555);
    const tmpRoots = [newDir('tmp')];
    const sandboxed = { ...box.env, HARNESS_HOME: path.join(closed, '.harness'), CODEX_THREAD_ID: 'root-1' };
    const file = writeNote(note(), { env: sandboxed, cwd: '/work/shop', tmpRoots });
    fs.chmodSync(closed, 0o755);
    assert.ok(file.startsWith(tmpRoots[0]), file);
    assert.deepEqual(readNotes(box.env), []);

    await collect({ env: box.env, tmpRoots });
    assert.deepEqual(readNotes(box.env).map((entry) => entry.session), ['root-1']);
    assert.equal(fs.existsSync(file), false);
  });

  test('a damaged note does not break the review of the others', () => {
    const box = machine();
    writeNote(note(), { env: { ...box.env, CLAUDE_CODE_SESSION_ID: SID }, cwd: '/work/shop' });
    const dir = path.join(box.env.HARNESS_HOME, 'journal', 'notes');
    fs.writeFileSync(path.join(dir, 'broken.json'), '{"task": "обрезано');
    fs.writeFileSync(path.join(dir, 'thin.json'), JSON.stringify({ at: at(0), task: 'без остальных полей' }));
    assert.deepEqual(readNotes(box.env).map((entry) => entry.session), [SID]);
    assert.match(renderNotes([], readNotes(box.env), { since: 0 }), /Разборы задач: 1/);
  });

  test('a temp folder that is not our own is neither written to nor read', async () => {
    const box = machine();
    const tmp = newDir('tmp');
    const real = newDir('elsewhere');
    const user = typeof process.getuid === 'function' ? process.getuid() : 'user';
    // somebody put a link where our folder would be
    fs.symlinkSync(real, path.join(tmp, `harness-${user}`));
    fs.mkdirSync(path.join(real, 'notes'));
    fs.writeFileSync(path.join(real, 'notes', 'planted.json'), JSON.stringify({ ...note(), at: at(0), tool: 'claude', session: 'x', repo: 'r', branch: '' }));
    const closed = path.join(box.home, 'closed');
    fs.mkdirSync(closed);
    fs.chmodSync(closed, 0o555);
    const written = writeNote(note(), { env: { ...box.env, HARNESS_HOME: path.join(closed, '.harness') }, cwd: '/work/shop', tmpRoots: [tmp] });
    fs.chmodSync(closed, 0o755);
    assert.equal(written, null);
    await collect({ env: box.env, tmpRoots: [tmp] });
    assert.deepEqual(readNotes(box.env), []);
    assert.deepEqual(fs.readdirSync(path.join(real, 'notes')), ['planted.json']);
  });

  test('with the journal switched off no note is stored', () => {
    const box = machine();
    const result = spawnSync('node', [path.join(plugin, 'scripts', 'journal.mjs'), 'note'], {
      input: JSON.stringify(note()),
      env: { ...baseEnv, ...box.env, HARNESS_JOURNAL: 'off', CLAUDE_CODE_SESSION_ID: SID },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /выключен/);
    assert.deepEqual(readNotes(box.env), []);
  });

  test('the command takes a note on stdin and refuses a thin one', () => {
    const box = machine();
    const run = (input) =>
      spawnSync('node', [path.join(plugin, 'scripts', 'journal.mjs'), 'note'], { input, cwd: newRepo(), env: { ...baseEnv, ...box.env, HARNESS_JOURNAL: '', CLAUDE_CODE_SESSION_ID: SID }, encoding: 'utf8' });
    const thin = run(JSON.stringify({ task: 'x' }));
    assert.equal(thin.status, 2);
    assert.match(thin.stderr, /^review:/m);
    assert.equal(run('не json').status, 2);
    assert.deepEqual(readNotes(box.env), []);

    const ok = run(JSON.stringify(note()));
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(readNotes(box.env).length, 1);
    assert.equal(readNotes(box.env)[0].branch, 'main');
  });

  test('the review of notes shows the task, the trouble, the harness feedback and the cost of that session', async () => {
    const box = machine();
    const home = newDir('codex');
    const records = [await claudeRecord(claudeSession(newDir('claude'))), await codexRecord(codexRoot(home), home), await codexRecord(codexChild(home), home)];
    writeNote(note(), { env: { ...box.env, CLAUDE_CODE_SESSION_ID: SID }, cwd: '/work/shop' });
    writeNote({ ...note(), task: 'Гонка при отмене заказа.', type: 'bug', outcome: 'blocked' }, { env: { ...box.env, CODEX_THREAD_ID: 'child-1' }, cwd: '/work/shop' });
    writeNote({ ...note(), task: 'Задача из сессии, которой в журнале нет.' }, { env: { ...box.env, CLAUDE_CODE_SESSION_ID: 'gone' }, cwd: '/work/other' });
    const text = renderNotes(rollup(records), readNotes(box.env), { since: 0 });
    for (const piece of [
      'Промокоды в корзине',
      'фича',
      'готово',
      'пакеты: cart, api',
      'кругов 2',
      'блокеров 1',
      'Тест на истёкший код',
      'Мок таймеров',
      'Пересказ поймал',
      'Второй круг ревью',
      'developer',
      'Гонка при отмене заказа',
      'блокер',
      'reviewer',
      '77% → 79%',
      'Задача из сессии, которой в журнале нет',
      'записи сессии в журнале нет',
    ]) {
      assert.ok(text.includes(piece), `no "${piece}" in:\n${text}`);
    }
    assert.equal(renderNotes(rollup(records), readNotes(box.env), { since: 0, repo: 'other' }).includes('Промокоды'), false);
    assert.match(renderNotes([], [], { since: 0 }), /разборов нет/);
  });

  test('the rules keep exploring out of the main session', () => {
    // seen on the first real task: forty shell calls and 150k tokens of context before the flow was even loaded
    const core = fs.readFileSync(path.join(plugin, 'hooks', 'core-rules.md'), 'utf8');
    assert.match(core, /без разведки/);
    assert.match(core, /не больше пяти обращений к коду/);
    const flow = fs.readFileSync(path.join(plugin, 'skills', 'flow', 'SKILL.md'), 'utf8');
    assert.match(flow, /Код под задачу сам не исследуешь/);
    assert.match(flow, /Одним ходом запусти разведку \(`harness:scout`\) и отправь пересказ/);
  });

  test('the flow gives a role that has grown past 200k tokens to a new agent', () => {
    // seen on the first real task: roles were continued up to 360k, and after every pause
    // between rounds their whole context was written to the cache again
    const flow = fs.readFileSync(path.join(plugin, 'skills', 'flow', 'SKILL.md'), 'utf8');
    const rule = flow.slice(flow.indexOf('**Продолжать или звать нового.**'));
    assert.match(rule, /контекст агента больше 200 тысяч токенов/);
    // the orchestrator is told where to see the size, and when the rule is checked
    assert.match(rule, /`subagent_tokens`/);
    assert.match(rule, /на границе заходов: работающего агента не прерывают/);
    // a threshold in shares of the window never fired with a window of a million
    assert.equal(/половин\S+ окна/.test(flow), false);
    // the new agent builds on the old one's decisions but proves the result itself
    assert.match(rule, /решения прежнего не пересматривай, а его «тесты проходят» — не доказательство, прогони сам/);
  });

  test('review stops at what a user would hit, and a dead end is re-thought before asking', () => {
    // the owner: a task without the harness dragged on while review kept finding new small defects
    const review = fs.readFileSync(path.join(plugin, 'skills', 'review', 'SKILL.md'), 'utf8');
    assert.match(review, /\*\*Важное\*\* — регрессия или неправильное поведение, на которое может наткнуться пользователь/);
    assert.match(review, /Не можешь назвать, что сломается у пользователя или какое правило проекта нарушено, — это мелочь/);
    assert.match(review, /Всё, что нашёл, — сразу/);
    assert.match(review, /Новые блокеры или важное на третьем круге/);
    const flow = fs.readFileSync(path.join(plugin, 'skills', 'flow', 'SKILL.md'), 'utf8');
    const rounds = flow.slice(flow.indexOf('## 6. Ревью'), flow.indexOf('## 7.'));
    assert.match(rounds, /обновление ветки без конфликтов и правка текста или комментариев ревью не повторяют/);
    // a probe read "minor defects the change did not touch" and would have fixed new minor ones
    assert.match(rounds, /Все мелочи, а также старые дефекты/);
    // a dead end gets one re-think by the agent; the user is asked only after it
    const ask = flow.slice(flow.indexOf('## 8.'));
    assert.match(ask, /Тупик — ещё не повод/);
    assert.match(ask, /запиши, что предполагали все попытки, и проверь это напрямую/);
    assert.match(ask, /Перезаход один/);
    assert.match(ask, /1\. Перезаход после тупика не помог/);
    assert.equal(/зови пользователя/i.test(rounds), false);
  });

  test('the review of notes names what holds each proposal and keeps texts short', () => {
    // the owner: every extra line of rules loads every agent and makes them worse
    const journal = fs.readFileSync(path.join(plugin, 'skills', 'journal', 'SKILL.md'), 'utf8');
    const review = journal.slice(journal.indexOf('## Разбор'), journal.indexOf('## Одна сессия'));
    assert.match(review, /хук или скрипт, тест, строка в правилах\. Текст — последним/);
    assert.match(review, /предлагай уровень выше, а не ещё одну фразу/);
    assert.match(review, /Новый текст сначала ищет, что заменить или убрать/);
    assert.match(review, /Отбрось разовое/);
    // a report written by the agent that did the work marks what it did not prove
    const report = fs.readFileSync(path.join(plugin, 'skills', 'flow', 'templates', 'report.md'), 'utf8');
    assert.match(report, /доказательство \(команда, файл и строка\) или пометка «вывод» или «догадка»/);
  });

  test('the flow makes the orchestrator bring branches up to date on its own', () => {
    const flow = fs.readFileSync(path.join(plugin, 'skills', 'flow', 'SKILL.md'), 'utf8');
    const start = flow.slice(flow.indexOf('## 1. Старт'), flow.indexOf('### Свежесть веток'));
    assert.deepEqual(start.match(/^\d+\./gm), ['1.', '2.', '3.', '4.', '5.', '6.']);
    const fresh = flow.slice(flow.indexOf('### Свежесть веток'), flow.indexOf('## 2. Режимы'));
    // the source of fresh code is found by the agent, a fork included
    for (const piece of ['git remote -v', 'upstream', 'isFork', 'git ls-remote --symref', 'git merge --ff-only', 'git rebase', '--autostash', 'harness:developer']) {
      assert.ok(fresh.includes(piece), `no "${piece}" in the freshness section`);
    }
    // it is done without questions; the one limit is that nobody's work is lost
    assert.match(fresh, /спрашивать его об этом не нужно/);
    // locally the agent is free, the remote is never damaged
    assert.match(fresh, /Локально можно всё/);
    assert.match(fresh, /Удалённый репозиторий не ломается/);
    assert.equal(/[Вв]опрос пользователю/.test(fresh), false);
  });

  test('every file the plugin texts send the agent to exists and is named by its full path', () => {
    // seen on the first real task: the modes were declared, their files were never opened
    const texts = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) walk(path.join(dir, entry.name));
        else if (entry.name.endsWith('.md')) texts.push(path.join(dir, entry.name));
      }
    };
    walk(path.join(plugin, 'skills'));
    walk(path.join(plugin, 'agents'));
    let seen = 0;
    for (const file of texts) {
      for (const match of fs.readFileSync(file, 'utf8').matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([A-Za-z0-9_\/.-]+\.(?:md|mjs))/g)) {
        seen += 1;
        assert.ok(fs.existsSync(path.join(plugin, match[1])), `${path.relative(plugin, file)} points to a missing ${match[1]}`);
      }
    }
    assert.ok(seen >= 20, `only ${seen} full paths found`);
    const flow = fs.readFileSync(path.join(plugin, 'skills', 'flow', 'SKILL.md'), 'utf8');
    assert.equal(/`(modes|flows|templates)\//.test(flow), false, 'a flow file is named without its full path');
    assert.match(flow, /Режим, файл которого ты не читал, не включён/);
  });

  test('the rules make the agent install dependencies itself and never hand it to the user', () => {
    const flow = fs.readFileSync(path.join(plugin, 'skills', 'flow', 'SKILL.md'), 'utf8');
    assert.match(flow, /\*\*Зависимости\.\*\* После обновления ветки и в свежей рабочей копии поставь зависимости: `node "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/verify\.mjs" --install`/);
    assert.match(flow, /упавшая установка выглядит успешной/);
    assert.match(flow, /Окружение — не повод звать/);
    assert.match(flow, /Команду, которую можешь выполнить сам, пользователю не выдаёшь/);
    const core = fs.readFileSync(path.join(plugin, 'hooks', 'core-rules.md'), 'utf8');
    assert.match(core, /\{\{VERIFY\}\} --install/);
    const verify = fs.readFileSync(path.join(plugin, 'skills', 'verify', 'SKILL.md'), 'utf8');
    assert.match(verify, /Просить пользователя поставить зависимости нельзя/);
  });

  test('the flow tells the orchestrator to write the note and gives the template', () => {
    const flow = fs.readFileSync(path.join(plugin, 'skills', 'flow', 'SKILL.md'), 'utf8');
    assert.match(flow, /templates\/retro\.md/);
    const template = fs.readFileSync(path.join(plugin, 'skills', 'flow', 'templates', 'retro.md'), 'utf8');
    assert.match(template, /scripts\/journal\.mjs" note/);
    const sample = /<<'JSON'\n([\s\S]*?)\nJSON/.exec(template)[1];
    const filled = JSON.parse(sample);
    assert.deepEqual(Object.keys(filled).sort(), Object.keys(note()).sort());
  });
});

// Records with fields missing: a session cut short, an older version of a tool, a journal
// written by an older harness. Nothing of it may break reading or rendering.
describe('journal: incomplete and old records', () => {
  const kinds = { shell: 0, tests: 0, e2e: 0, edits: 0, reads: 0, other: 0 };
  const empty = { input: 0, cache_write: 0, cache_read: 0, output: 0 };

  function sparseClaude(projects) {
    const file = path.join(projects, '-sparse', 'sparse-0001.jsonl');
    writeLines(file, [
      { type: 'attachment', attachment: { hookEvent: 'SessionStart', content: rules } },
      { type: 'user', uuid: 'u1', timestamp: at(0), message: { content: 'задача' } },
      { type: 'assistant', uuid: 'a1', timestamp: at(1000), message: { content: 'ответ', usage: {} } },
      { type: 'assistant', uuid: 'a2', timestamp: at(1001), message: { id: 'm2', model: 'claude-opus-5-5', usage: usage(1, 0, 0, 1), content: [{ type: 'tool_use', id: 'b1', name: 'Bash' }, { type: 'tool_use', id: 's1', name: 'Skill' }, { type: 'tool_use', id: 'r1', name: 'Read' }] } },
      { type: 'user', uuid: 'u2', timestamp: at(1002), message: { content: [{ type: 'tool_result', tool_use_id: 'b1', content: [{ type: 'image' }] }, { type: 'tool_result', tool_use_id: 'r1', content: {} }] } },
      { type: 'assistant', uuid: 'a3', timestamp: at(1003), message: { model: '<synthetic>', content: [{ type: 'text', text: "You've hit your limit" }] } },
      { type: 'assistant', uuid: 'a4', timestamp: 'never', message: { id: 'm3', model: 'claude-opus-5-5', usage: usage(0, 0, 0, 1), content: [] } },
    ]);
    const sub = path.join(projects, '-sparse', 'sparse-0001', 'subagents');
    writeLines(path.join(sub, 'agent-q.jsonl'), [{ type: 'user', uuid: 'q1', message: { content: 'карточка' } }, { type: 'assistant', uuid: 'q2', message: { id: 'q', usage: usage(1, 0, 0, 1), content: [] } }]);
    fs.writeFileSync(path.join(sub, 'agent-q.meta.json'), '{}');
    writeLines(path.join(sub, 'agent-t.jsonl'), [
      { type: 'user', uuid: 't1', timestamp: at(500), message: { content: 'тесты' } },
      { type: 'assistant', uuid: 't2', timestamp: at(501), message: { id: 't', usage: usage(1, 0, 0, 1), content: [{ type: 'tool_use', id: 'x1', name: 'Bash', input: { command: 'npm test' } }] } },
      { type: 'user', uuid: 't3', timestamp: at(502), message: { content: [{ type: 'tool_result', tool_use_id: 'x1', content: 'harness: ЗАПРЕТ [push-main] нельзя' }] } },
    ]);
    fs.writeFileSync(path.join(sub, 'agent-t.meta.json'), JSON.stringify({ agentType: 'harness:tester' }));
    return file;
  }

  function sparseCodex(home) {
    const dir = path.join(home, 'sessions', '2026', '11', '20');
    writeLines(path.join(dir, 'rollout-2026-11-20T10-00-00-bare-1.jsonl'), [
      { timestamp: at(0), type: 'other' },
      row(0, 'session_meta', { id: 'bare-1' }),
      row(1, 'event_msg', { type: 'task_complete' }),
      row(2, 'event_msg', { type: 'token_count', info: { total_token_usage: {} } }),
    ]);
    writeLines(path.join(dir, 'rollout-2026-11-20T10-00-05-kid-1.jsonl'), [
      row(5, 'session_meta', { id: 'kid-1', parent_thread_id: 'bare-1' }),
      row(6, 'event_msg', { type: 'task_started' }),
      row(7, 'event_msg', { type: 'task_started' }),
      row(8, 'event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 5 } }, rate_limits: { primary: { used_percent: 10 } } }),
      row(9, 'event_msg', { type: 'token_count', rate_limits: { primary: { used_percent: 20 } } }),
    ]);
    writeLines(path.join(dir, 'rollout-2026-11-20T10-00-09-headless-1.jsonl'), [row(9, 'event_msg', { type: 'task_started' })]);
    return dir;
  }

  test('a Claude Code session with fields missing is still a record', async () => {
    const record = await claudeRecord(sparseClaude(newDir('claude')));
    assert.equal(record.repo, '');
    assert.equal(record.harness, true);
    assert.equal(record.flow, true);
    assert.deepEqual(record.limits.map((hit) => [hit.kind, hit.resets]), [['', '']]);
    assert.equal(record.agents.subagent.runs, 1);
    assert.deepEqual(record.hooks.inside, { 'push-main': 1 });
    assert.deepEqual(record.steps.map((step) => [step.role, step.started]), [['tester', at(500)], ['subagent', null]]);
    assert.deepEqual(record.main.kinds, { ...kinds, shell: 1, reads: 1, other: 1 });
    assert.equal(record.usage.reduce((sum, item) => sum + item[7], 0), 3);
  });

  test('Codex threads with fields missing, and one without a start, fold as far as they can', async () => {
    const dir = sparseCodex(newDir('codex'));
    const bare = await codexRecord(path.join(dir, 'rollout-2026-11-20T10-00-00-bare-1.jsonl'));
    assert.deepEqual([bare.repo, bare.cwd, bare.active_ms, bare.tokens], ['', '', 0, empty]);
    const kid = await codexRecord(path.join(dir, 'rollout-2026-11-20T10-00-05-kid-1.jsonl'));
    assert.deepEqual(kid.limit, { start: 10, end: 20, window_min: null });
    assert.equal(await codexRecord(path.join(dir, 'rollout-2026-11-20T10-00-09-headless-1.jsonl')), null);

    const [session] = rollup([bare, kid]);
    assert.deepEqual(session.agents.subagent.runs, 1);
    assert.deepEqual(session.limit, { start: 10, end: 20, window_min: null });
    const text = renderSession(session, [{ ...note(), at: at(0), tool: 'codex', session: 'bare-1', repo: '', branch: '', hard: [], scope: { ...note().scope, packages: [] } }]);
    for (const piece of ['без ветки', 'лимит 10% → 20%', 'РОЛИ', 'subagent', 'заходов: 2', 'пакеты: нет']) assert.ok(text.includes(piece), `no "${piece}" in:\n${text}`);
    assert.equal(text.includes('Трудно'), false);
  });

  test('a journal written by an older harness renders without the newer fields', () => {
    const old = { tool: 'claude', session: 'old-00001', started: at(0), ended: at(60), repo: 'shop', tokens: { ...empty }, agents: {}, main: { calls: 0, kinds: { ...kinds }, context: 0 } };
    const [session] = rollup([old]);
    const text = renderSession(session);
    for (const piece of ['без ветки', 'запросов 0', 'до загрузки флоу: не было', 'скиллы обвязки: нет', 'запреты: нет', 'проверок запущено: 0', 'Разбор задачи не записан']) assert.ok(text.includes(piece), `no "${piece}" in:\n${text}`);
    const table = render([session], { all: true });
    assert.match(table, /основная сессия +1 +0 +0 +0 +0%/);
    assert.match(renderLimits([{ ...old, usage: [] }], { since: 0 }), /лимит не срабатывал/);
    const [codex] = rollup([{ tool: 'codex', session: 'old-root', started: at(0), tokens: { ...empty } }, { tool: 'codex', session: 'old-kid', parent: 'old-root', started: at(5), tokens: { ...empty } }]);
    assert.deepEqual(codex.steps.map((step) => [step.role, step.ms, step.turns]), [['subagent', 0, 0]]);
  });

  test('the summary: rules-only sessions, a repository filter, limits of a group, long work', () => {
    const base = { tool: 'claude', repo: 'shop', prompts: 1, tokens: { ...empty, input: 10 }, agents: {}, threads: ['x'] };
    const sessions = [
      { ...base, session: 'rules-001', started: at(0), active_ms: 2 * 3600_000 + 5 * 60_000, harness: true, limit: { start: 5, end: 9 } },
      { ...base, session: 'rules-002', started: at(10), active_ms: 0, harness: true, limit: { start: 9, end: 12 } },
      { ...base, session: 'other-001', started: at(20), active_ms: 0, harness: true, repo: 'api' },
    ];
    const text = render(sessions, { repo: 'shop' });
    assert.match(text, /claude +да +2 +2 +2 ч 05 м .* 5% → 12%/);
    assert.doesNotMatch(text, /other-00/);
  });

  test('limit windows: the earliest hit of a window, several windows, hits without a window, two days', () => {
    const rowAt = (sec, model) => [at(sec), model, 1000, 0, 0, 0, 10, 1];
    const record = (session, hits, usageRows) => ({ tool: 'claude', session, repo: 'shop', harness: true, limits: hits, usage: usageRows });
    const hit = (sec, resets, kind = '5-hour') => ({ at: at(sec), kind, resets });
    const records = [
      record('lim-0001', [hit(3600, '3pm (UTC)'), hit(1800, '3pm (UTC)'), hit(7200, '8pm (UTC)'), hit(60, ''), hit(30, '', '')], [rowAt(100, 'claude-opus-5-5'), rowAt(200, 'gpt-x')]),
      record('lim-0002', [], [rowAt(86400 * 2, 'claude-opus-5-5')]),
    ];
    const text = renderLimits(records, { since: 0 });
    assert.equal((text.match(/^ОКНО/gm) || []).length, 2);
    assert.match(text, /сработал в \d\d:30/);
    assert.match(text, /Лимит \(без названия\) сработал .*Окно по этой записи не определить[\s\S]*Лимит \(5-hour\)/);
    assert.equal((text.match(/^2026-11-2\d/gm) || []).length, 2);
    assert.match(text, /Без цены .*gpt-x/);
    assert.equal(resetTime(Date.parse(at(0))), null);
    assert.equal(resetTime(Date.parse(at(0)), '3:75pm (UTC)'), null);
  });

  test('collecting: a broken session, a closed version file, notes that cannot move, a second pass', async () => {
    const box = machine();
    const projects = path.join(box.home, '.claude', 'projects');
    sparseClaude(projects);
    fs.mkdirSync(path.join(projects, '-sparse', 'broken.jsonl'), { recursive: true });
    fs.mkdirSync(path.join(box.env.HARNESS_HOME, 'journal', 'version'), { recursive: true });
    const tmp = newDir('notes-tmp');
    const waiting = path.join(tmp, `harness-${process.getuid()}`, 'notes');
    fs.mkdirSync(path.join(waiting, 'folder.json'), { recursive: true });
    fs.writeFileSync(path.join(waiting, 'note.json'), '{}');
    fs.writeFileSync(path.join(box.env.HARNESS_HOME, 'journal', 'notes'), 'a file where the folder should be');

    assert.deepEqual(await collect({ env: box.env, days: 3650, tmpRoots: [tmp] }), { seen: 2, updated: 1 });
    assert.ok(fs.existsSync(path.join(waiting, 'note.json')));
    fs.rmSync(path.join(box.env.HARNESS_HOME, 'journal', 'version'), { recursive: true });
    await collect({ env: box.env, days: 3650, tmpRoots: [] });
    sparseCodex(path.join(box.home, '.codex'));
    assert.equal((await collect({ env: box.env, days: 3650, tmpRoots: [] })).updated, 2);
    assert.deepEqual(await collect({ env: { HARNESS_HOME: path.join(newDir('bare-home'), '.harness') }, tmpRoots: [] }), { seen: 0, updated: 0 });
  });

  test('a note from a folder without git has no branch', () => {
    const box = machine();
    const file = writeNote(note(), { env: box.env, cwd: newDir('plain'), tmpRoots: [] });
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).branch, '');
  });

  test('the command line: a default period, a wrong date, an ambiguous id, json by repository, notes', () => {
    const box = machine();
    const projects = path.join(box.home, '.claude', 'projects');
    flowSession(projects);
    const twin = path.join(projects, '-work-shop', '11112222-0000-0000-0000-000000000000.jsonl');
    fs.copyFileSync(path.join(projects, '-work-shop', `${SID}.jsonl`), twin);
    writeNote(note(), { env: { ...box.env, CLAUDE_CODE_SESSION_ID: SID }, cwd: newRepo(), tmpRoots: [] });
    const run = (...args) => spawnSync('node', [path.join(plugin, 'scripts', 'journal.mjs'), ...args], { env: { ...baseEnv, ...box.env }, encoding: 'utf8' });

    assert.equal(run('--days', '3').status, 0);
    assert.equal(run('--since', '2026-13-45').status, 2);
    assert.match(run('--since', '2026-11-01', '--session', '1111').stderr, /несколько сессий/);
    assert.match(run('--since', '2026-11-01', '--session', '11111111').stdout, /Задача: Промокоды/);
    const json = run('--since', '2026-11-01', '--json', '--repo', 'shop').stdout.trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(json.find((item) => item.session === SID).notes.length, 1);
    assert.match(run('--since', '2026-11-01', '--notes').stdout, /Разборы задач: 1/);
  });
});
