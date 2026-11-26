#!/usr/bin/env node
// harness journal: what agent sessions cost and how the tasks went. It stays on this
// machine, in ~/.harness/journal, and nothing is sent anywhere. Two kinds of entries:
//   sessions/  one compact record per session, built from the records Claude Code and
//              Codex keep on disk: numbers and places only, no prompts, no code;
//   notes/     task notes the orchestrator writes at the end of the flow: what was
//              asked, where it was hard, what in the harness helped or got in the way.
// Node >= 18, no dependencies.
//
//   node journal.mjs                 refresh, then print the last 7 days
//   node journal.mjs --notes         the task notes of the period with the cost of each
//   node journal.mjs --session 1f2e  one session step by step: who worked when, on what kind of calls
//   node journal.mjs --days 30       another period (or --since 2026-11-01)
//   node journal.mjs --repo shop     one repository
//   node journal.mjs --all           also the sessions that ran without the harness
//   node journal.mjs --limits        what every session spent in the windows where the usage limit was hit
//   node journal.mjs --json          the same sessions with their notes, one JSON object per line
//   node journal.mjs collect         refresh only (the session start hook runs this)
//   node journal.mjs note < x.json   store a task note (see skills/flow/templates/retro.md)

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
// Shape of a session record. A change here makes the next collection read the sessions again.
const VERSION = 8;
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
const isHarnessRole = (raw) => /^harness[:-]/.test(String(raw || ''));
const iso = (time) => (Number.isFinite(time) ? new Date(time).toISOString() : null);
/* node:coverage ignore next */ // another platform: no /tmp on Windows
const TMP_ROOTS = process.platform === 'win32' ? [os.tmpdir()] : [...new Set(['/tmp', os.tmpdir()])];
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

// What a tool call was, by its name and, for the shell, by the command. Only the kind is kept.
const HARNESS_SKILLS = ['docs-sync', 'external-review', 'flow', 'journal', 'review', 'testing', 'verify'];
const HARNESS_FILE = new RegExp(`skills/(?:harness-)?(${HARNESS_SKILLS.join('|')})/([A-Za-z0-9_/.-]+\\.md)`, 'g');
const RUNS_E2E = /\b(?:playwright|cypress)\s+(?:test|run|open)\b|@playwright\/cli|\b(?:npm|yarn|pnpm|bun)\s+(?:run\s+)?[\w:-]*e2e[\w:-]*/;
const RUNS_TESTS = /\b(?:jest|vitest|mocha|pytest)\b|\b(?:npm|yarn|pnpm|bun)\s+(?:run\s+)?test\b|\bnode\s+--test\b|\b(?:go|cargo)\s+test\b/;
const STARTS_SESSION = /\bclaude\s+(?:-p|--print)\b|--agent\s+harness:orchestrator\b|\bcodex\s+exec\b/;
// Refusals of the tool itself or of the person; what the harness blocked is counted by rule.
const REFUSED = /denied by the Claude Code auto mode classifier|The user doesn't want to proceed with this tool use/;
const BLOCKED = /harness: ЗАПРЕТ \[([a-z-]+)\]/;
const BLOCKED_ALL = new RegExp(BLOCKED.source, 'g');
// Claude Code writes the limit as a reply of its own: "You've hit your 5-hour limit · resets 3:30pm (Europe/Moscow)".
const LIMIT_HIT = /hit your (.{0,40}?)\s*limit\b(?:[^\n]*?\bresets\s+([^\n]{1,60}))?/i;
const STOP_PUSH = /^Stop hook feedback:\s*harness:/;
const RUNS_VERIFY = /scripts\/verify\.mjs"?(?![^|;&]*--list)/;
const noKinds = () => ({ shell: 0, tests: 0, e2e: 0, edits: 0, reads: 0, other: 0 });

function callKind(name, input) {
  if (name === 'Bash') {
    const command = String(input?.command || '');
    return RUNS_E2E.test(command) ? 'e2e' : RUNS_TESTS.test(command) ? 'tests' : 'shell';
  }
  if (name === 'Edit' || name === 'Write' || name === 'NotebookEdit') return 'edits';
  if (name === 'Read' || name === 'Grep' || name === 'Glob') return 'reads';
  return 'other';
}

const textOf = (content) => (typeof content === 'string' ? content : Array.isArray(content) ? content.map((block) => block?.text || '').join(' ') : '');

async function scanClaude(file, { subagent = false } = {}) {
  const seen = {
    replies: new Map(),
    marks: [],
    prompts: new Set(),
    turns: [],
    calls: [],
    kinds: noKinds(),
    denied: 0,
    errors: 0,
    questions: 0,
    verify: 0,
    stops: 0,
    blocks: {},
    inside: {},
    limits: [],
    context: 0,
    skills: new Set(),
    files: new Set(),
    launches: [],
    sessions: 0,
    asked_at: null,
    flow_at: null,
    harness: false,
    cwd: '',
    branch: '',
    model: '',
  };
  let asked = null;
  let askedAt = null;
  let instructed = null;
  let turn = null;
  const counted = new Set();
  const shell = new Set();
  await eachEntry(file, (entry) => {
    if (!seen.cwd && entry.cwd) seen.cwd = entry.cwd;
    if (entry.gitBranch) seen.branch = entry.gitBranch;
    const hook = entry.type === 'attachment' ? entry.attachment : null;
    if (hook && hook.hookEvent === 'SessionStart' && `${hook.stdout || ''}${hook.content || ''}`.includes(MARKER)) seen.harness = true;
    if (entry.type !== 'user' && entry.type !== 'assistant') return;

    const content = entry.message?.content;
    const results = Array.isArray(content) ? content.filter((block) => block?.type === 'tool_result') : [];
    const isToolResult = results.length > 0;
    for (const result of results) {
      const text = textOf(result.content);
      if (result.is_error) seen.errors += 1;
      if (REFUSED.test(text)) seen.denied += 1;
      const rule = result.is_error ? BLOCKED.exec(text)?.[1] : null;
      if (rule) seen.blocks[rule] = (seen.blocks[rule] || 0) + 1;
      // A hook can also stop what the command itself started, such as a test of the project
      // that commits or pushes: the call does not fail, the block is only in its output.
      // Only the output of a shell command counts: a file that quotes a block is not one.
      if (!result.is_error && shell.has(result.tool_use_id)) {
        for (const inner of new Set([...text.matchAll(BLOCKED_ALL)].map((match) => match[1]))) seen.inside[inner] = (seen.inside[inner] || 0) + 1;
      }
    }
    // the harness's own stop hook sent the session back to work
    if (entry.type === 'user' && entry.isMeta && STOP_PUSH.test(textOf(content))) seen.stops += 1;
    // Notifications about finished background agents and hook feedback are written as user
    // messages too, but nobody was waited for: only a person's own message is a prompt.
    const fromTool = entry.isMeta || entry.promptSource === 'system' || entry.origin?.kind === 'task-notification';
    const isPrompt = entry.type === 'user' && !subagent && !entry.isSidechain && !isToolResult && !fromTool;
    const time = Date.parse(entry.timestamp);
    if (isPrompt) {
      asked = entry.promptId || entry.uuid;
      askedAt = time;
    }
    // In a sub-agent file every message that is not a tool result is an instruction to it.
    // Several in a row (a preloaded skill, then the card) open one turn, not several.
    const isTurn = entry.type === 'user' && !isToolResult;
    if (isTurn) {
      // the wait for the next instruction is not this run's time
      turn = null;
      if (instructed === null) instructed = time;
    }
    if (Number.isFinite(time)) {
      seen.marks.push({ time, prompt: isPrompt, turn: isTurn });
      if (turn && !isTurn) {
        if (time - turn.last <= MAX_GAP_MS) turn.ms += time - turn.last;
        turn.last = time;
      }
    }

    if (entry.type === 'assistant' && entry.message?.model === '<synthetic>' && Number.isFinite(time)) {
      const hit = LIMIT_HIT.exec(textOf(content));
      if (hit) seen.limits.push({ at: iso(time), kind: hit[1].trim(), resets: (hit[2] || '').trim() });
    }
    const usage = entry.message?.usage;
    if (entry.type !== 'assistant' || !usage || entry.message.model === '<synthetic>') return;
    // A local command such as /model is stored as a message too, but the model never saw it:
    // a prompt is counted when the model answers it.
    if (asked && !subagent && !entry.isSidechain) {
      seen.prompts.add(asked);
      if (seen.asked_at === null) seen.asked_at = askedAt;
      asked = null;
    }
    if (instructed !== null) {
      turn = { started: iso(instructed), ms: Number.isFinite(time) && time - instructed <= MAX_GAP_MS ? time - instructed : 0, calls: 0, last: time };
      seen.turns.push(turn);
      instructed = null;
    }
    // One reply is stored as several lines that repeat its usage: the last snapshot wins.
    seen.replies.set(entry.message.id || entry.uuid, {
      input: usage.input_tokens || 0,
      cache_write: usage.cache_creation_input_tokens || 0,
      cache_read: usage.cache_read_input_tokens || 0,
      output: usage.output_tokens || 0,
      // for the view by limit windows: when, on which model, and how long the write lives
      write_1h: usage.cache_creation?.ephemeral_1h_input_tokens || 0,
      time,
      model: entry.message.model || '',
    });
    seen.context = Math.max(seen.context, (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0));
    if (entry.message.model) seen.model = entry.message.model;

    for (const block of Array.isArray(content) ? content : []) {
      if (block?.type !== 'tool_use' || counted.has(block.id)) continue;
      counted.add(block.id);
      const kind = callKind(block.name, block.input);
      seen.kinds[kind] += 1;
      seen.calls.push(time);
      if (turn) turn.calls += 1;
      if (block.name === 'Agent' || block.name === 'Task') seen.launches.push(time);
      if (block.name === 'AskUserQuestion') seen.questions += 1;
      if (block.name === 'Bash') shell.add(block.id);
      if (block.name === 'Bash' && RUNS_VERIFY.test(String(block.input?.command || ''))) seen.verify += 1;
      if (block.name === 'Skill' && /^harness[:-]/.test(String(block.input?.skill || ''))) {
        seen.skills.add(roleName(block.input.skill));
        if (roleName(block.input.skill) === 'flow' && seen.flow_at === null) seen.flow_at = time;
      }
      const where = block.name === 'Bash' ? String(block.input?.command || '') : String(block.input?.file_path || '');
      if (block.name === 'Bash' && STARTS_SESSION.test(where)) seen.sessions += 1;
      for (const match of where.matchAll(HARNESS_FILE)) {
        if (match[2] !== 'SKILL.md') seen.files.add(`${match[1]}/${match[2]}`);
      }
    }
  });
  return seen;
}

const spent = (replies) => [...replies.values()].reduce(add, zero());

// Spending by ten-minute slots and models, so that it can be laid over a limit window:
// [slot start, model, input, 5-minute cache write, 1-hour cache write, cache read, output, requests].
const SLOT_MS = 10 * 60 * 1000;
function slots(scans) {
  const rows = new Map();
  for (const scan of scans) {
    for (const reply of scan.replies.values()) {
      if (!Number.isFinite(reply.time)) continue;
      const key = `${Math.floor(reply.time / SLOT_MS) * SLOT_MS}|${reply.model}`;
      const row = rows.get(key) || [0, 0, 0, 0, 0, 0];
      rows.set(key, row);
      row[0] += reply.input;
      row[1] += reply.cache_write - reply.write_1h;
      row[2] += reply.write_1h;
      row[3] += reply.cache_read;
      row[4] += reply.output;
      row[5] += 1;
    }
  }
  return [...rows].sort(([a], [b]) => a.localeCompare(b)).map(([key, row]) => [iso(Number(key.split('|')[0])), key.split('|')[1], ...row]);
}

// Time between records, without the waits that start at `pause` marks and without long silences.
function activeMs(marks, pause) {
  let active = 0;
  for (let i = 1; i < marks.length; i += 1) {
    const gap = marks[i].time - marks[i - 1].time;
    if (!marks[i][pause] && gap <= MAX_GAP_MS) active += gap;
  }
  return active;
}

// How long the session worked and how many calls it made before a moment, counted from the
// first prompt the model answered.
const lead = (scan, moment) => (Number.isFinite(moment) && scan.asked_at !== null ? { ms: Math.max(0, moment - scan.asked_at), calls: scan.calls.filter((time) => time < moment).length } : null);
const total = (kinds) => Object.values(kinds).reduce((sum, value) => sum + value, 0);

export async function claudeRecord(file) {
  const main = await scanClaude(file);
  if (!main.replies.size) return null;
  const tokens = spent(main.replies);
  const marks = [...main.marks];
  const agents = {};
  const steps = [];
  const files = new Set(main.files);
  let flow = false;
  let denied = main.denied;
  let errors = main.errors;
  let verify = main.verify;
  const blocks = { ...main.blocks };
  const inside = { ...main.inside };
  const scans = [main];
  const subDir = path.join(file.replace(/\.jsonl$/, ''), 'subagents');
  for (const name of list(subDir).filter((entry) => entry.endsWith('.jsonl'))) {
    const sub = await scanClaude(path.join(subDir, name), { subagent: true });
    // A role started under a name of its own keeps the name in agentType and the role aside.
    const meta = readJson(path.join(subDir, name.replace(/\.jsonl$/, '.meta.json')));
    const type = meta?.spawnedAgentType || meta?.agentType;
    const role = roleName(type);
    if (isHarnessRole(type)) flow = true;
    const part = spent(sub.replies);
    agents[role] ||= { runs: 0, tokens: zero() };
    agents[role].runs += 1;
    add(agents[role].tokens, part);
    add(tokens, part);
    denied += sub.denied;
    errors += sub.errors;
    verify += sub.verify;
    for (const [rule, times] of Object.entries(sub.blocks)) blocks[rule] = (blocks[rule] || 0) + times;
    for (const [rule, times] of Object.entries(sub.inside)) inside[rule] = (inside[rule] || 0) + times;
    scans.push(sub);
    for (const item of sub.files) files.add(item);
    steps.push({
      role,
      started: iso(sub.marks[0]?.time),
      ms: activeMs(sub.marks, 'turn'),
      turns: sub.turns.length,
      tokens: part,
      calls: total(sub.kinds),
      kinds: sub.kinds,
      context: sub.context,
      denied: sub.denied,
      errors: sub.errors,
      model: sub.model,
      runs: sub.turns.map((turn) => ({ started: turn.started, ms: turn.ms, calls: turn.calls })),
    });
    // inside the session a sub-agent's records are plain activity
    marks.push(...sub.marks.map((mark) => ({ time: mark.time, prompt: false })));
  }

  marks.sort((a, b) => a.time - b.time);
  steps.sort((a, b) => String(a.started).localeCompare(String(b.started)));
  return {
    v: VERSION,
    tool: 'claude',
    session: path.basename(file, '.jsonl'),
    cwd: main.cwd,
    repo: repoName(main.cwd),
    branch: main.branch,
    model: main.model,
    started: iso(marks[0]?.time),
    ended: iso(marks[marks.length - 1]?.time),
    // the pause before a new prompt is the person's time
    active_ms: activeMs(marks, 'prompt'),
    prompts: main.prompts.size,
    // harness: its rules were in the session; flow: its roles were started
    harness: main.harness,
    flow,
    tokens,
    agents,
    steps,
    // what the main session did itself, and how much of it before the roles started
    main: { calls: total(main.kinds), kinds: main.kinds, context: main.context, before_flow: lead(main, main.flow_at), before_role: lead(main, main.launches[0]) },
    denied,
    errors,
    questions: main.questions,
    // runs of the harness check, by anyone in the session
    verify,
    // what the harness itself did to the session: sent it back from a stop, blocked by a rule;
    // inside: its hooks stopped something a command of the session had started on its own
    hooks: { stop: main.stops, blocks, inside },
    usage: slots(scans),
    limits: scans.flatMap((scan) => scan.limits),
    skills: [...main.skills].sort(),
    // files of the harness that were opened: a mode that was declared but not read shows here
    files: [...files].sort(),
    sessions_started: main.sessions,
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
    v: VERSION,
    tool: 'codex',
    session: meta.id,
    parent: meta.parent_thread_id || spawned.parent_thread_id || null,
    role: role ? roleName(role) : null,
    harness_role: isHarnessRole(role),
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
export async function collect({ env = process.env, days = WINDOW_DAYS, tmpRoots = TMP_ROOTS } = {}) {
  gatherNotes(env, tmpRoots);
  const out = path.join(journalDir(env), 'sessions');
  const versionFile = path.join(journalDir(env), 'version');
  let reread = true;
  try {
    reread = fs.readFileSync(versionFile, 'utf8').trim() !== String(VERSION);
  } catch {
    // the first collection
  }
  const cutoff = Date.now() - days * DAY;
  let seen = 0;
  let updated = 0;
  for (const item of [...claudeSessions(env), ...codexThreads(env)]) {
    try {
      const newest = Math.max(...item.sources.map(mtime));
      if (newest < cutoff) continue;
      seen += 1;
      const target = path.join(out, `${item.key}.json`);
      if (!reread && mtime(target) >= newest) continue;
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
  if (reread) {
    try {
      fs.mkdirSync(journalDir(env), { recursive: true });
      fs.writeFileSync(versionFile, String(VERSION));
    } catch {
      // read-only journal folder: the sessions are read again next time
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

// --- task notes ------------------------------------------------------------------------

const NOTE_TYPES = { bug: 'баг', feature: 'фича', change: 'доработка', refactor: 'рефакторинг', tests: 'тесты', other: 'другое' };
const NOTE_OUTCOMES = { done: 'готово', partial: 'частично', blocked: 'блокер' };
const REVIEW_KEYS = ['rounds', 'blocker', 'important', 'minor', 'dismissed'];
const isText = (value) => typeof value === 'string' && value.trim() !== '';
const isTexts = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string');

// What is missing in a note, in words the orchestrator can act on.
export function checkNote(note) {
  if (!note || typeof note !== 'object' || Array.isArray(note)) return ['разбор: нужен один объект JSON'];
  const problems = [];
  if (!isText(note.task)) problems.push('task: что просили, одним-двумя предложениями');
  if (!Object.hasOwn(NOTE_TYPES, note.type)) problems.push(`type: одно из ${Object.keys(NOTE_TYPES).join(', ')}`);
  if (!Object.hasOwn(NOTE_OUTCOMES, note.outcome)) problems.push(`outcome: одно из ${Object.keys(NOTE_OUTCOMES).join(', ')}`);
  if (!isTexts(note.modes) || !note.modes.length) problems.push('modes: список режимов, для простого — ["simple"]');
  const scope = note.scope || {};
  if (!Number.isInteger(scope.repos) || !isTexts(scope.packages) || !Number.isInteger(scope.files) || !isText(scope.shape)) {
    problems.push('scope: { "repos": число, "packages": [имена], "files": число, "shape": "как устроено изменение" }');
  }
  const review = note.review || {};
  if (!REVIEW_KEYS.every((key) => Number.isInteger(review[key]))) problems.push(`review: { ${REVIEW_KEYS.join(', ')} } — целые числа, нули допустимы`);
  if (!Number.isInteger(note.questions)) problems.push('questions: сколько вопросов задано пользователю, число');
  for (const key of ['hard', 'dead_ends']) {
    if (!isTexts(note[key])) problems.push(`${key}: список строк, пустой допустим`);
  }
  const harness = note.harness || {};
  if (!isTexts(harness.helped) || !isTexts(harness.hindered)) problems.push('harness: { "helped": [...], "hindered": [...] } — списки строк, пустые допустимы');
  return problems;
}

// The journal folder first; a temp folder when a sandbox closes the home folder for
// writing. The next collection moves such notes into the journal.
function noteDirs(env, tmpRoots) {
  /* node:coverage ignore next */ // another platform: no getuid on Windows
  const user = typeof process.getuid === 'function' ? process.getuid() : 'user';
  return [path.join(journalDir(env), 'notes'), ...tmpRoots.map((root) => path.join(root, `harness-${user}`, 'notes'))];
}

// A temp folder is shared with other users of the machine: only a real folder of our own counts.
function ownFolder(dir) {
  try {
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && (typeof process.getuid !== 'function' || stat.uid === process.getuid());
  } catch {
    return false;
  }
}
const ownTemp = (dir) => ownFolder(dir) && ownFolder(path.dirname(dir));

export function writeNote(note, { env = process.env, cwd = process.cwd(), tmpRoots = TMP_ROOTS } = {}) {
  // Codex first: started from another agent's shell it inherits that agent's variables.
  const tool = env.CODEX_THREAD_ID ? 'codex' : env.CLAUDE_CODE_SESSION_ID ? 'claude' : 'other';
  const session = env.CODEX_THREAD_ID || env.CLAUDE_CODE_SESSION_ID || null;
  const branch = fs.existsSync(cwd) ? spawnSync('git', ['-C', cwd, 'branch', '--show-current'], { encoding: 'utf8' }).stdout?.trim() || '' : '';
  const record = {
    v: 1,
    at: new Date().toISOString(),
    tool,
    session,
    cwd,
    repo: repoName(cwd),
    branch,
    task: note.task.trim(),
    type: note.type,
    outcome: note.outcome,
    modes: note.modes,
    scope: { repos: note.scope.repos, packages: note.scope.packages, files: note.scope.files, shape: note.scope.shape.trim() },
    review: Object.fromEntries(REVIEW_KEYS.map((key) => [key, note.review[key]])),
    questions: note.questions,
    hard: note.hard,
    dead_ends: note.dead_ends,
    harness: { helped: note.harness.helped, hindered: note.harness.hindered },
  };
  const name = `${tool}-${String(session || 'none').replace(/[^A-Za-z0-9_-]/g, '_')}-${Date.now()}.json`;
  const [home, ...waiting] = noteDirs(env, tmpRoots);
  for (const dir of [home, ...waiting]) {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (dir !== home && !ownTemp(dir)) continue;
      fs.writeFileSync(path.join(dir, name), `${JSON.stringify(record)}\n`, { mode: 0o600 });
      return path.join(dir, name);
    } catch {
      // closed for writing here: try the next one
    }
  }
  return null;
}

function gatherNotes(env, tmpRoots) {
  const [home, ...waiting] = noteDirs(env, tmpRoots);
  for (const dir of waiting.filter(ownTemp)) {
    for (const name of list(dir).filter((entry) => entry.endsWith('.json'))) {
      try {
        if (!fs.lstatSync(path.join(dir, name)).isFile()) continue;
        fs.mkdirSync(home, { recursive: true });
        fs.copyFileSync(path.join(dir, name), path.join(home, name));
        fs.rmSync(path.join(dir, name));
      } catch {
        // stays where it is until the journal folder is writable
      }
    }
  }
}

export function readNotes(env = process.env) {
  const dir = path.join(journalDir(env), 'notes');
  return list(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => readJson(path.join(dir, name)))
    // a damaged note must not break the review of the others
    .filter((note) => note && Number.isFinite(Date.parse(note.at)) && checkNote(note).length === 0);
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
      const steps = (record.steps || []).map((step) => ({ ...step }));
      const flow = Boolean(record.flow || record.harness_role);
      sessions.set(key, { ...record, flow, tokens: { ...record.tokens }, agents, steps, threads: [record.session], limit: record.limit ? { ...record.limit } : null });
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
    session.steps.push({ role, started: record.started, ms: record.active_ms || 0, turns: record.prompts || 0, tokens: { ...record.tokens } });
    session.threads.push(record.session);
    if (record.harness_role) session.flow = true;
    if (record.limit) {
      session.limit = session.limit
        ? { ...session.limit, start: Math.min(session.limit.start, record.limit.start), end: Math.max(session.limit.end, record.limit.end) }
        : { ...record.limit };
    }
  }
  const byStart = (a, b) => String(a.started).localeCompare(String(b.started));
  for (const session of sessions.values()) session.steps.sort(byStart);
  return [...sessions.values()].sort(byStart);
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
// How much of the harness a session used: its roles, only its rules, or nothing.
const harnessUse = (session) => (session.flow ? 'флоу' : session.harness ? 'да' : 'нет');
const usesHarness = (session) => Boolean(session.harness || session.flow);

function table(head, rows) {
  const widths = head.map((title, column) => Math.max(title.length, ...rows.map((row) => String(row[column]).length)));
  const line = (row) => row.map((cell, column) => String(cell).padEnd(widths[column])).join('  ').trimEnd();
  return [line(head), line(widths.map((width) => '-'.repeat(width))), ...rows.map(line)];
}

// Sessions without the harness are somebody else's work for this journal: they are kept,
// marked, and shown only on request, for comparison.
export function render(sessions, { since = 0, repo = '', all = false } = {}) {
  const inPeriod = sessions.filter((session) => Date.parse(session.started) >= since && (!repo || session.repo === repo));
  const withHarness = inPeriod.filter(usesHarness).length;
  const hidden = all ? 0 : inPeriod.length - withHarness;
  const picked = all ? inPeriod : inPeriod.filter(usesHarness);
  const aside = hidden ? `Без обвязки: ${hidden} — не показаны; ключ --all добавит их для сравнения.\n` : '';
  if (!picked.length) return `Журнал harness: за этот период сессий с обвязкой нет.\n${aside}`;
  const out = [];
  out.push(`Журнал harness: ${day(Date.parse(picked[0].started))} — ${day(Date.parse(picked[picked.length - 1].started))}, сессий: ${picked.length}${all ? ` (с обвязкой: ${withHarness})` : ''}`);
  if (aside) out.push(aside.trim());
  out.push('Обвязка: флоу — запускались её роли, да — действовали только правила, нет — сессия шла без неё.');
  out.push('Ввод — новые токены на входе, кэш — прочитано из кэша, вывод — ответы модели. Работа — время агента без ожидания человека.');

  const groups = new Map();
  for (const session of picked) {
    const key = `${toolName(session)}|${harnessUse(session)}`;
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
  let total = 0;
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
    total += whole(session.tokens);
  }
  out.push('', 'ПО РОЛЯМ');
  out.push(
    ...table(
      ['роль', 'запусков', 'ввод', 'кэш', 'вывод', 'доля'],
      [...roles.entries()]
        .sort((a, b) => whole(b[1].tokens) - whole(a[1].tokens))
        .map(([role, part]) => [role, part.runs, count(fresh(part.tokens)), count(part.tokens.cache_read), count(part.tokens.output), `${total ? Math.round((whole(part.tokens) / total) * 100) : 0}%`]),
    ),
  );

  out.push('', 'СЕССИИ');
  out.push(
    ...table(
      ['сессия', 'начало', 'инструмент', 'обвязка', 'репозиторий', 'запр.', 'работа', 'ввод', 'кэш', 'вывод', 'роли', 'лимит'],
      picked.map((session) => [
        session.session.slice(0, 8),
        minute(Date.parse(session.started)),
        session.tool,
        harnessUse(session),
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

const sessionOf = (sessions) => {
  const index = new Map();
  for (const session of sessions) {
    for (const thread of session.threads) index.set(`${session.tool}:${thread}`, session);
  }
  return (note) => index.get(`${note.tool}:${note.session}`) || null;
};

// The task notes of the period, each with what its session cost.
export function renderNotes(sessions, notes, { since = 0, repo = '' } = {}) {
  const find = sessionOf(sessions);
  const picked = notes.filter((note) => Date.parse(note.at) >= since && (!repo || note.repo === repo)).sort((a, b) => String(a.at).localeCompare(String(b.at)));
  if (!picked.length) return 'Журнал harness: за этот период разборов нет. Их пишет оркестратор в конце флоу.\n';
  const out = [`Разборы задач: ${picked.length}`];
  const items = (title, lines) => (lines.length ? [`  ${title}:`, ...lines.map((line) => `    - ${line}`)] : []);
  for (const note of picked) {
    const session = find(note);
    const head = [minute(Date.parse(note.at)), note.tool, note.repo, note.branch, NOTE_TYPES[note.type], NOTE_OUTCOMES[note.outcome], `режимы: ${note.modes.join(', ')}`];
    out.push('', head.filter(Boolean).join(' · '));
    out.push(`  Задача: ${note.task}`);
    out.push(`  Структура: репозиториев ${note.scope.repos}; пакеты: ${note.scope.packages.join(', ') || 'нет'}; файлов ${note.scope.files}. ${note.scope.shape}`);
    const review = note.review;
    out.push(`  Ревью: кругов ${review.rounds}; блокеров ${review.blocker}, важных ${review.important}, мелочей ${review.minor}, отклонено ${review.dismissed}. Вопросов пользователю: ${note.questions}`);
    out.push(...items('Трудно', note.hard), ...items('Тупики', note.dead_ends), ...items('Обвязка помогла', note.harness.helped), ...items('Обвязка мешала', note.harness.hindered));
    if (!session) {
      out.push('  Расход: записи сессии в журнале нет.');
      continue;
    }
    const limit = session.limit ? `; лимит ${percent(session.limit)}` : '';
    out.push(`  Расход: работа ${span(session.active_ms || 0)}; ввод ${count(fresh(session.tokens))}, кэш ${count(session.tokens.cache_read)}, вывод ${count(session.tokens.output)}; запросов ${session.prompts || 0}${limit}`);
    if (session.steps.length) {
      out.push(`  Шаги: ${session.steps.map((step) => `${step.role} ${span(step.ms)}${step.turns > 1 ? ` (заходов: ${step.turns})` : ''}`).join(' → ')}`);
    }
  }
  return `${out.join('\n')}\n`;
}

const KIND_NAMES = [['shell', 'оболочка'], ['tests', 'тесты'], ['e2e', 'e2e'], ['edits', 'правки'], ['reads', 'чтение'], ['other', 'прочее']];
const clock = (time) => new Date(time).toTimeString().slice(0, 5);
const leadText = (value) => (value ? `${span(value.ms)}, вызовов ${value.calls}` : 'не было');

// One session step by step: what the main session did itself, then every run of every role.
export function renderSession(session, notes = []) {
  const out = [];
  out.push(`Сессия ${session.session.slice(0, 8)} · ${session.tool} · ${session.repo} · ${session.branch || 'без ветки'} · обвязка: ${harnessUse(session)} · ${session.model || ''}`);
  const refused = session.denied ? ` · отказов инструментам: ${session.denied}` : '';
  out.push(`${minute(Date.parse(session.started))} → ${clock(Date.parse(session.ended))} · работа ${span(session.active_ms || 0)} · запросов ${session.prompts || 0}${refused}`);
  out.push(`Расход: ввод ${count(fresh(session.tokens))}, кэш ${count(session.tokens.cache_read)}, вывод ${count(session.tokens.output)}${session.limit ? `, лимит ${percent(session.limit)}` : ''}`);
  const main = session.main;
  if (main) {
    const kinds = KIND_NAMES.filter(([key]) => main.kinds[key]).map(([key, name]) => `${name} ${main.kinds[key]}`).join(', ');
    out.push('', `Основная сессия: вызовов ${main.calls}${kinds ? ` (${kinds})` : ''}, контекст до ${count(main.context)}`);
    out.push(`  до загрузки флоу: ${leadText(main.before_flow)}`);
    out.push(`  до первой роли:   ${leadText(main.before_role)}`);
    out.push(`  скиллы обвязки: ${(session.skills || []).join(', ') || 'нет'}`);
    out.push(`  файлы обвязки, которые открывались: ${(session.files || []).join(', ') || 'нет'}`);
    out.push(`  отдельных сессий запущено: ${session.sessions_started || 0}`);
    const blocked = Object.entries(session.hooks?.blocks || {}).map(([rule, times]) => `${rule} ${times}`).join(', ');
    out.push(`  обвязка вмешалась: стоп-хук вернул к работе ${session.hooks?.stop || 0} раз, запреты: ${blocked || 'нет'}`);
    const inside = Object.entries(session.hooks?.inside || {}).map(([rule, times]) => `${rule} ${times}`).join(', ');
    if (inside) out.push(`  запреты внутри команд (хук остановил то, что команда запускала сама, например тест проекта): ${inside}`);
    out.push(`  проверок запущено: ${session.verify || 0} · ошибок инструментов: ${session.errors || 0} · вопросов пользователю: ${session.questions || 0}`);
  }
  const steps = session.steps;
  if (steps.length) {
    out.push('', 'РОЛИ');
    out.push(
      ...table(
        ['начало', 'роль', 'заходов', 'работа', 'вызовов', ...KIND_NAMES.map(([, name]) => name), 'ошибок', 'контекст', 'ввод', 'кэш', 'вывод', 'модель'],
        steps.map((step) => [
          clock(Date.parse(step.started)),
          step.role,
          step.turns,
          span(step.ms),
          step.calls ?? '',
          ...KIND_NAMES.map(([key]) => step.kinds?.[key] ?? ''),
          step.errors ?? '',
          step.context ? count(step.context) : '',
          count(fresh(step.tokens)),
          count(step.tokens.cache_read),
          count(step.tokens.output),
          String(step.model || '').replace(/^claude-/, ''),
        ]),
      ),
    );
    const runs = steps.flatMap((step) => (step.runs || []).map((run, index) => ({ ...run, role: step.role, turn: `${index + 1} из ${step.runs.length}` })));
    if (runs.length) {
      runs.sort((a, b) => String(a.started).localeCompare(String(b.started)));
      out.push('', 'ХОД');
      out.push(...table(['начало', 'роль', 'заход', 'длился', 'вызовов'], runs.map((run) => [clock(Date.parse(run.started)), run.role, run.turn, span(run.ms), run.calls])));
    }
  }
  out.push('', notes.length ? renderNotes([session], notes, { since: 0 }).trim() : 'Разбор задачи не записан.');
  return `${out.join('\n')}\n`;
}

// --- command line ----------------------------------------------------------------------

// --- limit windows ------------------------------------------------------------------------
// $ per million tokens: input, output, cache read, 5-minute cache write, 1-hour cache write.
// API prices of November 2026. A subscription counts its limit in its own way and does not
// publish it: this is only one scale to put sessions on different models side by side.
const PRICES = [
  ['claude-fable-5-2', [8, 40, 0.2, 10, 16]],
  ['claude-opus-5-5', [4, 20, 0.2, 5, 8]],
  ['claude-sonnet-5-5', [2, 10, 0.1, 2.5, 4]],
];
const priceOf = (model) => PRICES.find(([id]) => String(model).startsWith(id))?.[1] || null;
const costOf = (row) => {
  const price = priceOf(row[1]);
  return price ? (row[2] * price[0] + row[3] * price[3] + row[4] * price[4] + row[5] * price[2] + row[6] * price[1]) / 1e6 : null;
};
const money = (value) => (value >= 10 ? value.toFixed(0) : value.toFixed(1));

// "3:30pm (Europe/Moscow)" written at a hit: the first minute after the hit that shows this time there.
export function resetTime(hit, text) {
  const match = /(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)/i.exec(text || '');
  if (!match || !Number.isFinite(hit)) return null;
  const want = `${two((Number(match[1]) % 12) + (match[3].toLowerCase() === 'pm' ? 12 : 0))}:${match[2] || '00'}`;
  let wall;
  try {
    wall = new Intl.DateTimeFormat('en-GB', { timeZone: match[4].trim(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  } catch {
    return null;
  }
  const from = Math.ceil(hit / 60000) * 60000;
  for (let time = from; time <= from + DAY; time += 60000) {
    if (wall.format(time) === want) return time;
  }
  return null;
}

// Every session counts here, with the harness or without: the limit is one for all of them.
export function renderLimits(records, { since = 0 } = {}) {
  const claude = records.filter((record) => record.tool === 'claude' && Array.isArray(record.usage));
  const rows = claude.flatMap((record) => record.usage.map((row) => ({ record, row, time: Date.parse(row[0]), cost: costOf(row) })));
  const out = [];
  const unknown = new Set(rows.filter((item) => item.cost === null).map((item) => item.row[1]));
  const sum = (items) => items.reduce((total, item) => total + (item.cost || 0), 0);
  const tokens = (items, index) => count(items.reduce((total, item) => total + item.row[index], 0));

  // one window per reset moment: several sessions run into the same limit one after another
  const windows = new Map();
  const loose = [];
  for (const record of claude) {
    for (const hit of record.limits || []) {
      const at = Date.parse(hit.at);
      if (at < since) continue;
      const hours = Number(/(\d+)\s*-?\s*hour/i.exec(hit.kind)?.[1]);
      const end = hours ? resetTime(at, hit.resets) : null;
      if (!end) {
        loose.push({ at, kind: hit.kind, resets: hit.resets });
        continue;
      }
      const known = windows.get(end);
      if (!known || at < known.at) windows.set(end, { at, kind: hit.kind, start: end - hours * 3600 * 1000, end });
    }
  }

  out.push(`Лимиты Claude Code с ${day(since)}. Считаются все сессии, с обвязкой и без: лимит у них общий.`);
  out.push('≈ $ — расход по ценам API. Это общая шкала для сессий на разных моделях, а не формула лимита: подписка считает его по-своему.');
  const ordered = [...windows.values()].sort((a, b) => a.start - b.start);
  if (!ordered.length && !loose.length) out.push('', 'За период лимит не срабатывал.');
  for (const window of ordered) {
    const inside = rows.filter((item) => item.time >= window.start && item.time < window.end);
    const whole = sum(inside);
    const groups = new Map();
    for (const item of inside) {
      const key = `${item.record.session}|${item.row[1]}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    out.push('', `ОКНО ${minute(window.start)} → ${clock(window.end)} · лимит (${window.kind}) сработал в ${clock(window.at)} · всего ≈ $${money(whole)}`);
    const lines = [...groups.values()]
      .sort((a, b) => sum(b) - sum(a))
      .map((items) => {
        const { record, row } = items[0];
        const cost = items[0].cost === null ? '?' : money(sum(items));
        const share = items[0].cost === null || !whole ? '' : `${Math.round((100 * sum(items)) / whole)}%`;
        return [record.session.slice(0, 8), record.repo, harnessUse(record), row[1].replace(/^claude-/, ''), cost, share, items.reduce((total, item) => total + item.row[7], 0), count(items.reduce((total, item) => total + item.row[3] + item.row[4], 0)), tokens(items, 5), tokens(items, 6)];
      });
    out.push(...table(['сессия', 'репозиторий', 'обвязка', 'модель', '≈ $', 'доля', 'запросов', 'запись кэша', 'чтение кэша', 'вывод'], lines));
  }
  for (const hit of loose.sort((a, b) => a.at - b.at)) {
    out.push('', `Лимит (${hit.kind || 'без названия'}) сработал ${minute(hit.at)}${hit.resets ? `, сброс: ${hit.resets}` : ''}. Окно по этой записи не определить.`);
  }

  const days = new Map();
  for (const item of rows) {
    if (item.time < since) continue;
    const key = day(item.time);
    if (!days.has(key)) days.set(key, []);
    days.get(key).push(item);
  }
  if (days.size) {
    out.push('', 'ПО ДНЯМ');
    out.push(
      ...table(
        ['день', '≈ $', 'сессий', 'запросов', 'запись кэша', 'чтение кэша', 'вывод'],
        [...days].sort(([a], [b]) => a.localeCompare(b)).map(([key, items]) => [key, money(sum(items)), new Set(items.map((item) => item.record.session)).size, items.reduce((total, item) => total + item.row[7], 0), count(items.reduce((total, item) => total + item.row[3] + item.row[4], 0)), tokens(items, 5), tokens(items, 6)]),
      ),
    );
  }
  if (unknown.size) out.push('', `Без цены (в суммы не вошли): ${[...unknown].sort().join(', ')}.`);
  return `${out.join('\n')}\n`;
}

function noteCommand() {
  if (process.env.HARNESS_JOURNAL === 'off') {
    console.log('journal: журнал выключен, разбор не записан');
    return 0;
  }
  let note;
  try {
    note = JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch {
    console.error('разбор: на вход нужен JSON по шаблону templates/retro.md');
    return 2;
  }
  const problems = checkNote(note);
  if (problems.length) {
    console.error(problems.join('\n'));
    return 2;
  }
  /* node:coverage ignore next */ // every folder closed, /tmp included: not something a test may do to the machine
  console.log(writeNote(note) ? 'journal: разбор записан' : 'journal: разбор записать некуда (всё закрыто на запись). Упомяни это в отчёте.');
  return 0;
}

async function main(argv) {
  if (argv[0] === 'collect') {
    await collect();
    return 0;
  }
  if (argv[0] === 'note') return noteCommand();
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
  const notes = readNotes();
  const repo = option('--repo') || '';
  const all = argv.includes('--all');
  const wanted = option('--session');
  if (wanted) {
    const found = sessions.filter((session) => session.threads.some((id) => id.startsWith(wanted)));
    if (found.length !== 1) {
      console.error(found.length ? `journal: под «${wanted}» подходит несколько сессий, уточни` : `journal: сессии «${wanted}» в журнале нет`);
      return 2;
    }
    const find = sessionOf(sessions);
    process.stdout.write(renderSession(found[0], notes.filter((note) => find(note) === found[0])));
    return 0;
  }
  if (argv.includes('--limits')) {
    process.stdout.write(renderLimits(readRecords(), { since }));
    return 0;
  }
  if (argv.includes('--json')) {
    const find = sessionOf(sessions);
    for (const session of sessions) {
      if (Date.parse(session.started) < since || (repo && session.repo !== repo) || (!all && !usesHarness(session))) continue;
      process.stdout.write(`${JSON.stringify({ ...session, notes: notes.filter((note) => find(note) === session) })}\n`);
    }
    return 0;
  }
  process.stdout.write(argv.includes('--notes') ? renderNotes(sessions, notes, { since, repo }) : render(sessions, { since, repo, all }));
  console.log(`\nЗаписи: ${tilde(journalDir())}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  process.exit(await main(process.argv.slice(2)));
}
