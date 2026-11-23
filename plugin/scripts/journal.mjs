#!/usr/bin/env node
// harness journal: what agent sessions cost. One compact record per session is built
// from the records Claude Code and Codex keep on disk and stays on this machine, in
// ~/.harness/journal. Numbers and places only: no prompts, no code, nothing is sent
// anywhere. Node >= 18, no dependencies.
//
//   node journal.mjs                 refresh, then print the last 7 days
//   node journal.mjs --days 30       another period (or --since 2026-11-01)
//   node journal.mjs --repo shop     one repository
//   node journal.mjs --json          the same sessions, one JSON object per line
//   node journal.mjs collect         refresh only (the session start hook runs this)

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { harnessHome } from './install.mjs';

// A phrase of the always-on rules. Found at the very start of a session, it means the
// harness was on in that session.
export const MARKER = 'обвязкой harness';
const DAY = 24 * 3600 * 1000;
const WINDOW_DAYS = 30;
// A longer silence between two records is a wait for a person, not work of the agent.
const MAX_GAP_MS = 15 * 60 * 1000;

const zero = () => ({ input: 0, cache_write: 0, cache_read: 0, output: 0 });
const add = (sum, part) => {
  for (const key of Object.keys(sum)) sum[key] += part[key] || 0;
  return sum;
};
const roleName = (raw) => String(raw || 'subagent').replace(/^harness[:-]/, '');
const iso = (time) => (Number.isFinite(time) ? new Date(time).toISOString() : null);
const tilde = (file) => (file && file.startsWith(os.homedir()) ? `~${file.slice(os.homedir().length)}` : file);

function list(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function mtime(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

async function eachEntry(file, visit) {
  const lines = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // the last line of a live session can be half-written
    }
    if (entry && typeof entry === 'object') visit(entry, line);
  }
}

function repoName(cwd) {
  if (!cwd) return '';
  if (fs.existsSync(cwd)) {
    const top = spawnSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
    if (top.status === 0 && top.stdout.trim()) return path.basename(top.stdout.trim());
  }
  return path.basename(cwd);
}

// --- Claude Code -----------------------------------------------------------------------
// A session is <projects>/<folder>/<id>.jsonl; its sub-agents are separate files in
// <id>/subagents/, each with a .meta.json that names the agent type.

async function scanClaude(file, { subagent = false } = {}) {
  const seen = { replies: new Map(), marks: [], prompts: new Set(), harness: false, cwd: '', branch: '', model: '' };
  await eachEntry(file, (entry) => {
    if (!seen.cwd && entry.cwd) seen.cwd = entry.cwd;
    if (entry.gitBranch) seen.branch = entry.gitBranch;
    const hook = entry.type === 'attachment' ? entry.attachment : null;
    if (hook && hook.hookEvent === 'SessionStart' && `${hook.stdout || ''}${hook.content || ''}`.includes(MARKER)) seen.harness = true;
    if (entry.type !== 'user' && entry.type !== 'assistant') return;

    const content = entry.message?.content;
    const isToolResult = Array.isArray(content) && content.some((block) => block?.type === 'tool_result');
    const isPrompt = entry.type === 'user' && !subagent && !entry.isSidechain && !isToolResult;
    if (isPrompt && !entry.isMeta) seen.prompts.add(entry.promptId || entry.uuid);
    const time = Date.parse(entry.timestamp);
    if (Number.isFinite(time)) seen.marks.push({ time, prompt: isPrompt });

    const usage = entry.message?.usage;
    if (entry.type !== 'assistant' || !usage || entry.message.model === '<synthetic>') return;
    // One reply is stored as several lines that repeat its usage: the last snapshot wins.
    seen.replies.set(entry.message.id || entry.uuid, {
      input: usage.input_tokens || 0,
      cache_write: usage.cache_creation_input_tokens || 0,
      cache_read: usage.cache_read_input_tokens || 0,
      output: usage.output_tokens || 0,
    });
    if (entry.message.model) seen.model = entry.message.model;
  });
  return seen;
}

const spent = (replies) => [...replies.values()].reduce(add, zero());

export async function claudeRecord(file) {
  const main = await scanClaude(file);
  if (!main.replies.size) return null;
  const tokens = spent(main.replies);
  const marks = [...main.marks];
  const agents = {};
  const subDir = path.join(file.replace(/\.jsonl$/, ''), 'subagents');
  for (const name of list(subDir).filter((entry) => entry.endsWith('.jsonl'))) {
    const sub = await scanClaude(path.join(subDir, name), { subagent: true });
    const role = roleName(readJson(path.join(subDir, name.replace(/\.jsonl$/, '.meta.json')))?.agentType);
    const part = spent(sub.replies);
    agents[role] ||= { runs: 0, tokens: zero() };
    agents[role].runs += 1;
    add(agents[role].tokens, part);
    add(tokens, part);
    marks.push(...sub.marks);
  }

  marks.sort((a, b) => a.time - b.time);
  let active = 0;
  for (let i = 1; i < marks.length; i += 1) {
    const gap = marks[i].time - marks[i - 1].time;
    // The pause before a new prompt is the person's time.
    if (!marks[i].prompt && gap <= MAX_GAP_MS) active += gap;
  }
  return {
    v: 1,
    tool: 'claude',
    session: path.basename(file, '.jsonl'),
    cwd: main.cwd,
    repo: repoName(main.cwd),
    branch: main.branch,
    model: main.model,
    started: iso(marks[0]?.time),
    ended: iso(marks[marks.length - 1]?.time),
    active_ms: active,
    prompts: main.prompts.size,
    harness: main.harness,
    tokens,
    agents,
  };
}

// --- Codex -----------------------------------------------------------------------------
// Every thread is its own rollout file, sub-agents included: a sub-agent names its
// parent thread, and the summary folds it into the session that started it.

export async function codexRecord(file, home = '') {
  let meta = null;
  let usage = null;
  let limit = null;
  let model = '';
  let harness = false;
  let contextSeen = false;
  let active = 0;
  let prompts = 0;
  let first = NaN;
  let last = NaN;
  await eachEntry(file, (entry, line) => {
    const time = Date.parse(entry.timestamp);
    if (Number.isFinite(time)) {
      if (!Number.isFinite(first)) first = time;
      last = time;
    }
    const payload = entry.payload || {};
    if (entry.type === 'session_meta') meta = payload;
    if (entry.type === 'turn_context') {
      contextSeen = true;
      if (payload.model) model = payload.model;
    }
    // The profile's AGENTS.md is handed over before the first turn starts.
    if (!contextSeen && line.includes(MARKER)) harness = true;
    if (entry.type !== 'event_msg') return;
    if (payload.type === 'task_started') prompts += 1;
    if (payload.type === 'task_complete' || payload.type === 'turn_aborted') active += payload.duration_ms || 0;
    if (payload.type !== 'token_count') return;
    if (payload.info?.total_token_usage) usage = payload.info.total_token_usage;
    const primary = payload.rate_limits?.primary;
    if (primary && typeof primary.used_percent === 'number') {
      limit = { start: limit ? limit.start : primary.used_percent, end: primary.used_percent, window_min: primary.window_minutes ?? null };
    }
  });
  if (!meta || !usage) return null;

  const spawned = meta.source?.subagent?.thread_spawn || {};
  const role = meta.agent_role || spawned.agent_role;
  const cached = usage.cached_input_tokens || 0;
  return {
    v: 1,
    tool: 'codex',
    session: meta.id,
    parent: meta.parent_thread_id || spawned.parent_thread_id || null,
    role: role ? roleName(role) : null,
    home: tilde(home),
    cwd: meta.cwd || '',
    repo: repoName(meta.cwd),
    branch: meta.git?.branch || '',
    model,
    started: iso(first),
    ended: iso(last),
    active_ms: active,
    prompts,
    harness,
    // Codex counts cached tokens inside the input; here they are kept apart, as in Claude Code.
    tokens: { input: Math.max(0, (usage.input_tokens || 0) - cached), cache_write: usage.cache_write_input_tokens || 0, cache_read: cached, output: usage.output_tokens || 0 },
    limit,
  };
}

// --- collecting ------------------------------------------------------------------------

export function journalDir(env = process.env) {
  return path.join(harnessHome(env), 'journal');
}

// The default profile, the current one and every profile the Codex adapter was installed into.
export function codexHomes(env = process.env) {
  const listed = readJson(path.join(journalDir(env), 'codex-homes.json'));
  const homes = [path.join(env.HOME || os.homedir(), '.codex'), env.CODEX_HOME, ...(Array.isArray(listed) ? listed : [])];
  return [...new Set(homes.filter(Boolean).map((home) => path.resolve(home)))];
}

function* claudeSessions(env) {
  const root = path.join(env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude'), 'projects');
  for (const project of list(root)) {
    for (const name of list(path.join(root, project))) {
      if (!name.endsWith('.jsonl')) continue;
      const file = path.join(root, project, name);
      const id = name.slice(0, -'.jsonl'.length);
      const subDir = path.join(root, project, id, 'subagents');
      const subs = list(subDir).filter((entry) => entry.endsWith('.jsonl')).map((entry) => path.join(subDir, entry));
      yield { key: `claude-${id}`, sources: [file, ...subs], read: () => claudeRecord(file) };
    }
  }
}

function* rollouts(dir, depth = 0) {
  for (const name of list(dir)) {
    const file = path.join(dir, name);
    if (/^rollout-.*\.jsonl$/.test(name)) yield file;
    else if (depth < 4 && !name.includes('.')) yield* rollouts(file, depth + 1);
  }
}

function* codexThreads(env) {
  for (const home of codexHomes(env)) {
    for (const file of rollouts(path.join(home, 'sessions'))) {
      yield { key: `codex-${path.basename(file, '.jsonl')}`, sources: [file], read: () => codexRecord(file, home) };
    }
  }
}

// Reads the sessions that changed since their record was written. Old sessions are left
// alone: their records stay in the journal after the tools delete the originals.
export async function collect({ env = process.env, days = WINDOW_DAYS } = {}) {
  const out = path.join(journalDir(env), 'sessions');
  const cutoff = Date.now() - days * DAY;
  let seen = 0;
  let updated = 0;
  for (const item of [...claudeSessions(env), ...codexThreads(env)]) {
    try {
      const newest = Math.max(...item.sources.map(mtime));
      if (newest < cutoff) continue;
      seen += 1;
      const target = path.join(out, `${item.key}.json`);
      if (mtime(target) >= newest) continue;
      const record = await item.read();
      if (!record) continue;
      fs.mkdirSync(out, { recursive: true });
      const draft = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(draft, `${JSON.stringify(record)}\n`);
      fs.renameSync(draft, target);
      updated += 1;
    } catch {
      // one unreadable session must not stop the rest
    }
  }
  return { seen, updated };
}

export function readRecords(env = process.env) {
  const dir = path.join(journalDir(env), 'sessions');
  return list(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => readJson(path.join(dir, name)))
    .filter(Boolean);
}

// --- summary ---------------------------------------------------------------------------

// One entry per session a person started: Codex sub-agent threads are folded into it.
export function rollup(records) {
  const threads = new Map(records.filter((record) => record.tool === 'codex').map((record) => [record.session, record]));
  const sessions = new Map();
  const open = (record) => {
    const key = `${record.tool}:${record.session}`;
    if (!sessions.has(key)) {
      const agents = {};
      for (const [role, part] of Object.entries(record.agents || {})) agents[role] = { runs: part.runs, tokens: { ...part.tokens } };
      sessions.set(key, { ...record, tokens: { ...record.tokens }, agents, limit: record.limit ? { ...record.limit } : null });
    }
    return sessions.get(key);
  };
  const rootOf = (record) => {
    let root = record;
    const walked = new Set();
    while (root.parent && threads.has(root.parent) && !walked.has(root.session)) {
      walked.add(root.session);
      root = threads.get(root.parent);
    }
    return root;
  };

  for (const record of records) {
    if (record.tool !== 'codex' || rootOf(record) === record) open(record);
  }
  for (const record of records) {
    if (record.tool !== 'codex') continue;
    const root = rootOf(record);
    if (root === record) continue;
    const session = open(root);
    const role = record.role || 'subagent';
    session.agents[role] ||= { runs: 0, tokens: zero() };
    session.agents[role].runs += 1;
    add(session.agents[role].tokens, record.tokens);
    add(session.tokens, record.tokens);
    if (record.limit) {
      session.limit = session.limit
        ? { ...session.limit, start: Math.min(session.limit.start, record.limit.start), end: Math.max(session.limit.end, record.limit.end) }
        : { ...record.limit };
    }
  }
  return [...sessions.values()].sort((a, b) => String(a.started).localeCompare(String(b.started)));
}

const count = (value) => {
  if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}k`;
  return String(value);
};
const span = (ms) => {
  const minutes = Math.round(ms / 60000);
  if (minutes < 1) return '<1 м';
  return minutes < 60 ? `${minutes} м` : `${Math.floor(minutes / 60)} ч ${String(minutes % 60).padStart(2, '0')} м`;
};
const two = (value) => String(value).padStart(2, '0');
const day = (time) => {
  const date = new Date(time);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
};
const minute = (time) => {
  const date = new Date(time);
  return `${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
};
const fresh = (tokens) => tokens.input + tokens.cache_write;
const whole = (tokens) => tokens.input + tokens.cache_write + tokens.cache_read + tokens.output;
const percent = (limit) => (limit ? `${limit.start}% → ${limit.end}%` : '');
const toolName = (session) => (session.tool === 'codex' && session.home ? `codex ${session.home}` : session.tool);

function table(head, rows) {
  const widths = head.map((title, column) => Math.max(title.length, ...rows.map((row) => String(row[column]).length)));
  const line = (row) => row.map((cell, column) => String(cell).padEnd(widths[column])).join('  ').trimEnd();
  return [line(head), line(widths.map((width) => '-'.repeat(width))), ...rows.map(line)];
}

export function render(sessions, { since = 0, repo = '' } = {}) {
  const picked = sessions.filter((session) => Date.parse(session.started) >= since && (!repo || session.repo === repo));
  if (!picked.length) return 'Журнал harness: за этот период сессий нет.\n';
  const out = [];
  const withHarness = picked.filter((session) => session.harness).length;
  out.push(`Журнал harness: ${day(Date.parse(picked[0].started))} — ${day(Date.parse(picked[picked.length - 1].started))}, сессий: ${picked.length} (с обвязкой: ${withHarness})`);
  out.push('Ввод — новые токены на входе, кэш — прочитано из кэша, вывод — ответы модели. Работа — время агента без ожидания человека.');

  const groups = new Map();
  for (const session of picked) {
    const key = `${toolName(session)}|${session.harness ? 'да' : 'нет'}`;
    if (!groups.has(key)) groups.set(key, { sessions: 0, prompts: 0, active: 0, tokens: zero(), runs: 0, limit: null });
    const group = groups.get(key);
    group.sessions += 1;
    group.prompts += session.prompts || 0;
    group.active += session.active_ms || 0;
    add(group.tokens, session.tokens);
    group.runs += Object.values(session.agents).reduce((sum, part) => sum + part.runs, 0);
    // sessions come in time order: the first start and the last end frame the period
    if (session.limit) group.limit = { start: group.limit ? group.limit.start : session.limit.start, end: session.limit.end };
  }
  out.push('', 'ИТОГО');
  out.push(
    ...table(
      ['инструмент', 'обвязка', 'сессий', 'запросов', 'работа', 'ввод', 'кэш', 'вывод', 'саб-агентов', 'лимит'],
      [...groups.entries()].map(([key, group]) => [
        ...key.split('|'),
        group.sessions,
        group.prompts,
        span(group.active),
        count(fresh(group.tokens)),
        count(group.tokens.cache_read),
        count(group.tokens.output),
        group.runs,
        percent(group.limit),
      ]),
    ),
  );

  const roles = new Map();
  let all = 0;
  for (const session of picked) {
    const own = { ...session.tokens };
    for (const [role, part] of Object.entries(session.agents)) {
      if (!roles.has(role)) roles.set(role, { runs: 0, tokens: zero() });
      roles.get(role).runs += part.runs;
      add(roles.get(role).tokens, part.tokens);
      for (const key of Object.keys(own)) own[key] -= part.tokens[key] || 0;
    }
    if (!roles.has('основная сессия')) roles.set('основная сессия', { runs: 0, tokens: zero() });
    roles.get('основная сессия').runs += 1;
    add(roles.get('основная сессия').tokens, own);
    all += whole(session.tokens);
  }
  out.push('', 'ПО РОЛЯМ');
  out.push(
    ...table(
      ['роль', 'запусков', 'ввод', 'кэш', 'вывод', 'доля'],
      [...roles.entries()]
        .sort((a, b) => whole(b[1].tokens) - whole(a[1].tokens))
        .map(([role, part]) => [role, part.runs, count(fresh(part.tokens)), count(part.tokens.cache_read), count(part.tokens.output), `${all ? Math.round((whole(part.tokens) / all) * 100) : 0}%`]),
    ),
  );

  out.push('', 'СЕССИИ');
  out.push(
    ...table(
      ['начало', 'инструмент', 'обв.', 'репозиторий', 'запр.', 'работа', 'ввод', 'кэш', 'вывод', 'роли', 'лимит'],
      picked.map((session) => [
        minute(Date.parse(session.started)),
        session.tool,
        session.harness ? '+' : '-',
        session.repo,
        session.prompts || 0,
        span(session.active_ms || 0),
        count(fresh(session.tokens)),
        count(session.tokens.cache_read),
        count(session.tokens.output),
        Object.entries(session.agents)
          .map(([role, part]) => `${role}×${part.runs}`)
          .join(' '),
        percent(session.limit),
      ]),
    ),
  );
  return `${out.join('\n')}\n`;
}

// --- command line ----------------------------------------------------------------------

async function main(argv) {
  if (argv[0] === 'collect') {
    await collect();
    return 0;
  }
  const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const days = Number(option('--days')) || 7;
  const sinceArg = option('--since');
  const since = sinceArg ? Date.parse(`${sinceArg}T00:00:00`) : Date.now() - days * DAY;
  if (!Number.isFinite(since)) {
    console.error('journal: дата для --since нужна в виде 2026-11-01');
    return 2;
  }
  await collect({ days: Math.max(WINDOW_DAYS, Math.ceil((Date.now() - since) / DAY) + 1) });
  const sessions = rollup(readRecords());
  const repo = option('--repo') || '';
  if (argv.includes('--json')) {
    for (const session of sessions) {
      if (Date.parse(session.started) >= since && (!repo || session.repo === repo)) process.stdout.write(`${JSON.stringify(session)}\n`);
    }
    return 0;
  }
  process.stdout.write(render(sessions, { since, repo }));
  console.log(`\nЗаписи: ${tilde(path.join(journalDir(), 'sessions'))}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  process.exit(await main(process.argv.slice(2)));
}
