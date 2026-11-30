// Running the nodes: start a session, collect what it left, keep children up with their parents.
// A session is a cache: what a node is lives in its folder, its branch and its worktree.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoState } from '../../plugin/scripts/lib.mjs';
import { command, outcome } from './agents.mjs';
import { appeared, baseRef, branchGone, branchOf, buildBase, commitWork, conflicts, dirty, dropMerge, endMerge, hasMarkers, hasWorktree, isStale, mergeHead, mergeParent, prepareWorktree, sizeOf, unlock, untracked, worktreeOf } from './branches.mjs';
import { EpicError, firstLine, git, order, readIf } from './plan.mjs';
import { ACCEPTED, SETTLED, STATUS, endSessions, entryOf, held, helperAlive, helperMark, limitedUntil, processes, readState, sameAgent, sessionAlive, withState } from './state.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VERIFY = path.resolve(HERE, '../../plugin/scripts/verify.mjs');
const NODE_RULES = path.join(HERE, 'node.md');
const MINUTE = Number(process.env.HARNESS_EPIC_MINUTE_MS || 60000);
const WAITS = [1, 5, 15];
const FALLS = 3;
const wait = (tries) => ({ tries, retry_at: Date.now() + WAITS[Math.min(tries, WAITS.length) - 1] * MINUTE });
const offline = (tries = 0, text) => ({ ...wait(tries + 1), note: `нет связи: ${text}` });

const folderOf = (dir, id) => path.join(dir, 'nodes', id);
const inFolder = (dir, id, name) => path.join(folderOf(dir, id), name);

// --- the node's files ------------------------------------------------------------------------

function remark(dir, id, text, author) {
  const stamp = new Date().toLocaleString('sv').slice(0, 16); // local time, the ISO way
  fs.appendFileSync(inFolder(dir, id, 'remarks.md'), `\n## ${stamp} · ${author}\n\n${text}\n`);
}

// New work makes the old verdict void: whoever ends it has to write a new one.
function openReport(dir, id) {
  const file = inFolder(dir, id, 'report.md');
  const rest = readIf(file).replace(/^ИТОГ:.*\n?/m, '').replace(/^КОММИТ:.*\n?/gm, '').replace(/^\s+/, '');
  fs.writeFileSync(`${file}.tmp`, `ИТОГ: в работе\n${rest ? `\n${rest}` : ''}`);
  fs.renameSync(`${file}.tmp`, file);
}

// Hands the node more work. Under withState.
export function giveWork(dir, id, entry, { text, author, note }) {
  remark(dir, id, text, author);
  openReport(dir, id);
  Object.assign(entry, { status: 'rework', rework: true, tries: 0, fails: 0, retry_at: null, stuck_by: null, note });
}

const LISTED = 100;
const list = (items) => (items.length ? [...items.slice(0, LISTED), ...(items.length > LISTED ? [`… и ещё ${items.length - LISTED}`] : [])].map((item) => `- ${item}`).join('\n') : 'нет');

// What the next session, of any agent, finds on disk. `entry` is the node before this launch.
function handoff(dir, plan, node, entry, bare) {
  const wt = worktreeOf(dir, node.id);
  const base = baseRef(plan, node);
  const commits = git(wt, ['log', '--oneline', '--no-decorate', `${git(wt, ['merge-base', base, 'HEAD']).out}..HEAD`]).out;
  const merging = mergeHead(wt);
  const files = entry.merging?.files || conflicts(wt).files;
  const text = [
    `# Что на диске: узел ${node.id}`,
    `Прошлый запуск: ${entry.agent} — ${entry.ended || entry.note || 'чем кончился, неизвестно'}`,
    `Сейчас: ${entry.rework ? 'доработка по замечаниям' : 'работа по карточке'}`,
    `Ветка: ${branchOf(plan, node.id)} от ${base}`,
    ...(bare ? [bare] : []),
    `## Коммиты узла\n\n${list(commits.split('\n').filter(Boolean))}`,
    `## Незакоммиченные файлы\n\n${list(dirty(wt, entry.installed).map(([state, file]) => `${state.trim()} ${file}`))}`,
    `## Слияние\n\n${merging ? `Начато слияние с ${merging}, не отменяй его. Файлы:\n\n${list(files)}` : 'не начато'}`,
    `## Файлы узла\n\n${list(['progress.md', 'report.md', 'remarks.md'].map((name) => `${name} — ${fs.existsSync(inFolder(dir, node.id, name)) ? 'есть' : 'нет'}`))}`,
  ];
  fs.writeFileSync(inFolder(dir, node.id, 'handoff.md'), `${text.join('\n\n')}\n`);
}

function prompt(dir, node, { run, agent, first, resumed, status, rework, ended, bare }) {
  const file = (name) => inFolder(dir, node.id, name);
  const where = `\nПапка эпика: ${dir}\nУзел: ${node.id}\nПапка узла: ${folderOf(dir, node.id)}\nЗапуск: ${run}${bare ? `\n${bare}` : ''}`;
  const card = `\nКарточка: ${file('card.md')}`;
  const disk = `\nЧто на диске: ${file('handoff.md')}`;
  const remarks = fs.existsSync(file('remarks.md')) ? `\nЗамечания: ${file('remarks.md')}, новые внизу.` : '';
  const again = rework ? ' Это доработка по замечаниям.' : '';
  if (resumed && status === 'rework') return `Доработка узла по замечаниям, правила те же: ${NODE_RULES}. Исправь и обнови отчёт.${where}${remarks}`;
  if (resumed) return `Сессия прервалась. Продолжай с того места, где остановилась. Прошлый запуск: ${ended}.${again}${where}${disk}${remarks}`;
  const flow = agent === 'codex' ? `Работай по скиллу $harness-flow с отличиями из ${NODE_RULES}. ` : '';
  if (first) return `${flow}Ты ведёшь узел эпика. Прочитай ${NODE_RULES} и работай по нему.${where}${card}${remarks}`;
  return `${flow}Ты продолжаешь узел эпика за другой сессией. Прочитай ${NODE_RULES}, потом handoff.md и progress.md, и сверь с git. Сделанное не переделывай, решения не пересматривай, «тесты проходят» проверь прогоном.${again}${where}${card}${disk}\nХод работы: ${file('progress.md')}${remarks}`;
}

// A session that changes neither the code nor its notes has not moved on.
const progressOf = (dir, id) => `${repoState(worktreeOf(dir, id))?.hash} ${crypto.createHash('sha256').update(readIf(inFolder(dir, id, 'progress.md'))).digest('hex')}`;

// --- checks and dependencies -----------------------------------------------------------------

const script = (run, wt, args = []) => spawnSync(process.execPath, [`--title=${helperMark(run)}`, VERIFY, ...args], { cwd: wt, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

const MANIFEST = /^(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lock.*)$/;
const manifests = (wt) => fs.readdirSync(wt).filter((name) => MANIFEST.test(name)).sort();

// What the dependencies of the worktree have to match; `entry.deps` is what the last install was
// for: empty — it has to be made again, none — the agent looks after its dependencies itself.
function wanted(wt) {
  const hash = crypto.createHash('sha256');
  for (const name of manifests(wt)) hash.update(`${name}\0`).update(fs.readFileSync(path.join(wt, name)));
  return hash.digest('hex');
}

// Facts about the worktree, put down at once; `entry` is the caller's copy of the node.
function keep(dir, node, entry, facts) {
  withState(dir, (_, edit) => Object.assign(edit(node.id), facts));
  Object.assign(entry, facts);
}

const OFFLINE = /ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|(?<![\w/-])network(?![\w/-])|fetch failed/i;

// What an install leaves behind is not the node's work: what there was before is written down, so
// that it is told apart even when the runner dies halfway.
function sweep(dir, node, entry) {
  if (!entry.installing) return;
  const made = appeared(worktreeOf(dir, node.id), entry.installing);
  keep(dir, node, entry, { installing: null, installed: [...new Set([...(entry.installed || []), ...made])] });
}

// Installs what the manifests ask for now; ones with conflict markers wait for the session. It decides
// nothing about the node: `later` — no network, try again, `failed` — why the dependencies are not there.
function install(dir, node, entry, run) {
  const wt = worktreeOf(dir, node.id);
  if (entry.deps === wanted(wt) || manifests(wt).some((name) => hasMarkers(wt, name))) return {};
  keep(dir, node, entry, { installing: untracked(wt, entry.installed) });
  const done = script(run, wt, ['--install']);
  sweep(dir, node, entry);
  const ok = [0, 2].includes(done.status); // 2: nothing to install here
  keep(dir, node, entry, { deps: ok ? wanted(wt) : '' });
  if (ok) return {};
  const said = `${done.stdout || ''}\n${done.stderr || ''}`;
  // What the package manager said stands indented under the line of the step, the path of the log last.
  const lines = said.split('\n').filter((line) => /^ {4}/.test(line)).map((line) => line.trim());
  const log = lines.pop();
  const why = lines.find((line) => /\berror\b|ERR[!_]/i.test(line) && !/\bwarn/i.test(line)) || lines.find((line) => !/^…?$/.test(line)) || firstLine(said);
  return OFFLINE.test(said) ? { later: offline(entry.tries, why) } : { failed: [why, log].filter(Boolean).join('; ') };
}

// --- starting --------------------------------------------------------------------------------

// A launch that never got to its session gives back what its reservation took.
function unreserve(entry) {
  Object.assign(entry, entry.before);
  delete entry.before;
  entry.pid = null;
}

// The session of the node can go on when the agent of the epic is the one that ran it.
export const sameSession = (state, { session }) => Boolean(session && !session.lost && sameAgent(state, session));

// Starts a session of the node. The launch is reserved before anything slow: a runner that dies
// at any moment leaves behind either a live session with the launch id or a reservation to undo.
function launch(dir, plan, node, permissionMode) {
  if (!startable(plan, readState(dir), node)) return;
  const run = crypto.randomUUID();
  const file = (name) => inFolder(dir, node.id, name);
  const was = withState(dir, (state, edit) => {
    const busy = plan.nodes.filter((one) => entryOf(state, one.id).status === 'running').length;
    if (busy >= plan.parallel || !startable(plan, state, node)) return null;
    for (const name of ['run.json', 'run.err']) fs.rmSync(file(name), { force: true });
    const entry = edit(node.id);
    const old = structuredClone(entry);
    const reserved = { status: 'running', run, agent: state.agent.name, home: state.agent.home, pid: null, note: '', retry_at: null };
    const before = Object.fromEntries([...Object.keys(reserved), 'session'].map((name) => [name, old[name] ?? null]));
    Object.assign(entry, reserved, { before });
    return { ...old, by: state.agent, resumed: sameSession(state, old) };
  });
  if (!was) return;
  const { by: { name: agent, home }, resumed } = was;
  const wt = worktreeOf(dir, node.id);
  const first = !was.run && !was.session;
  // Writes to the node while the launch is still ours; says whether it was.
  const update = (change) =>
    withState(dir, (state, edit) => {
      const entry = edit(node.id);
      return entry.run === run && entry.status === 'running' && (change(entry, state) ?? true);
    });
  const giveUp = (result) =>
    update((entry) => {
      unreserve(entry);
      Object.assign(entry, result);
    });

  // A worktree made anew has nothing installed.
  if (was.deps && !hasWorktree(wt)) keep(dir, node, was, { deps: null });
  const broken = prepareWorktree(dir, plan, node, run, first);
  if (broken) return giveUp({ status: 'stuck', stuck_by: null, note: broken });
  sweep(dir, node, was);
  // Codex cannot install: its sandbox has no network.
  const { later, failed } = agent === 'codex' ? install(dir, node, was, run) : {};
  if (later) return giveUp({ status: 'interrupted', ...later });
  const bare = failed && `Зависимости не встали: ${failed}`;
  if (first) openReport(dir, node.id);
  else handoff(dir, plan, node, was, bare);
  const text = prompt(dir, node, { run, agent, first, resumed, status: was.status, rework: was.rework, ended: was.ended, bare });
  const mark = progressOf(dir, node.id);

  // Codex names its sessions itself: its id is known once it has said something.
  const session = resumed || agent === 'codex' ? was.session : { agent, id: crypto.randomUUID(), home };
  const go = update((entry, state) => {
    if (held(plan, state, node.id)) {
      unreserve(entry);
      return false;
    }
    Object.assign(entry, { mark, resumed, session });
    return true;
  });
  if (!go) return;

  const { file: program, args, env } = command(agent, { prompt: text, session: session?.id, resumed, dir, folder: folderOf(dir, node.id), wt, home, permissionMode });
  const out = fs.openSync(file('run.json'), 'w');
  const err = fs.openSync(file('run.err'), 'w');
  const child = spawn(program, args, { cwd: wt, detached: true, stdio: ['ignore', out, err], env: { ...process.env, ...env } });
  child.on('error', () => {});
  child.unref();
  fs.closeSync(out);
  fs.closeSync(err);
  if (!child.pid) return giveUp({ status: 'stuck', stuck_by: 'agent', note: `не запустился ${program}` });
  const stopped = update((entry, state) => {
    entry.pid = child.pid;
    delete entry.before;
    if (held(plan, state, node.id) !== 'stop') return false;
    entry.stopped = run;
    return true;
  });
  if (stopped) endSessions([{ run, pid: child.pid }]);
}

// --- collecting ------------------------------------------------------------------------------

// The checks the script makes itself: a session saying it is done is not proof. No status — no
// network for the dependencies: nothing is decided until it is back.
function settle(dir, plan, node, entry) {
  const wt = worktreeOf(dir, node.id);
  const gone = branchGone(plan, wt, node);
  if (gone) return { status: 'stuck', note: gone };
  const { later, failed } = entry.deps == null ? {} : install(dir, node, entry, entry.run);
  if (later) return later;
  if (dirty(wt, entry.installed).length || mergeHead(wt)) return { status: 'stuck', note: 'в worktree незакоммиченные правки' };
  const verify = script(entry.run, wt);
  if (verify.status !== 0) {
    const lines = (verify.stdout || '').split('\n').map((line) => line.trim());
    const tail = [...lines.filter((line) => /НЕ ПРОЙДЕН/.test(line)), ...lines.filter((line) => /полный вывод/.test(line))];
    if (entry.deps) keep(dir, node, entry, { deps: '' });
    const why = [`verify не прошёл${tail.length ? `: ${tail.join('; ')}` : ''}`, ...(failed ? [`зависимости не встали: ${failed}`] : [])];
    return { status: 'stuck', note: why.join('; ') };
  }
  const lines = sizeOf(dir, plan, node, entry.installed);
  return { status: 'ready', lines, note: lines.code > plan.max_lines ? `выше потолка: ${lines.code} строк кода при оценке ${node.estimate}` : '' };
}

// The message for the script's commit; what stands there in its place is not one.
function messageOf(report) {
  const message = /^КОММИТ:[ \t]*(\S.*)$/m.exec(report)?.[1].trim();
  return /^(нет\.?|[-–—]+|<.*>)$/i.test(message || '-') ? '' : message;
}

// What an answered session did: its report, then its merge, its commit and the checks. `lost` and
// `vague` — it said nothing that ends the work.
function judge(dir, plan, node, entry) {
  const wt = worktreeOf(dir, node.id);
  const file = inFolder(dir, node.id, 'report.md');
  const stuck = (note) => ({ status: 'stuck', note });
  if (!fs.existsSync(file)) return stuck('нет отчёта report.md');
  const report = fs.readFileSync(file, 'utf8');
  const verdict = /^ИТОГ:[ \t]*(.*)$/m.exec(report)?.[1].trim();
  if (!verdict) return stuck('в отчёте нет строки «ИТОГ:»');
  if (/^в работе/i.test(verdict)) return { lost: 'закончила ход, а отчёт „в работе“' };
  if (/^(застрял|блокер)/i.test(verdict)) return stuck(verdict);
  if (!/^готово/i.test(verdict)) return { vague: `в отчёте непонятный ИТОГ «${firstLine(verdict)}»: нужно «готово» или «застрял — причина»` };
  const gone = branchGone(plan, wt, node);
  if (gone) return stuck(gone);
  sweep(dir, node, entry);
  const unmerged = entry.merging ? endMerge(wt, entry) : '';
  if (unmerged) return stuck(unmerged);
  const uncommitted = commitWork(wt, messageOf(report), entry);
  if (uncommitted) return { ...stuck(uncommitted), merging: null };
  const checked = settle(dir, plan, node, entry);
  if (!checked.status) return checked;
  return { ...checked, merging: null, ...(checked.status === 'ready' ? { rework: false } : {}) };
}

const lastOutcome = (dir, id, entry) =>
  outcome(entry.agent, readIf(inFolder(dir, id, 'run.json')), readIf(inFolder(dir, id, 'run.err')), { resumed: entry.resumed });

export const answered = (dir, id, entry) => lastOutcome(dir, id, entry).kind === 'answer';

// The session of the launch and what it spent. Both agents count what the session has cost so far,
// launches that never answered included; a count that went down began anew.
function spent(entry, said) {
  const { agent, home } = entry;
  const session = said.session && said.session !== entry.session?.id ? { agent, id: said.session, home } : entry.session;
  const [field, total] = agent === 'codex' ? ['tokens', said.tokens] : ['cost', said.cost];
  const before = session?.total || 0;
  const more = total < before ? total : total - before;
  return { session: total ? { ...session, total } : session, [field]: (entry[field] || 0) + more };
}

// What a finished session left, and what becomes of the node; no status — it is collected again later.
function finish(dir, plan, node, entry) {
  unlock(worktreeOf(dir, node.id));
  const said = lastOutcome(dir, node.id, entry);
  const moved = progressOf(dir, node.id) !== entry.mark;
  const { tries = 0, fails = 0 } = moved ? {} : entry;
  const done = { pid: null, note: '', retry_at: null, stuck_by: null, tries, fails, ...spent(entry, said) };
  const text = firstLine(said.text);
  const stopped = entry.stopped === entry.run && { ...done, status: 'interrupted', note: 'остановлен владельцем' };
  const lost = (what, fallen) => {
    if (fallen >= FALLS) return { ...done, fails: fallen, status: 'stuck', stuck_by: 'agent', note: `сессия падает: ${what}` };
    return { ...done, fails: fallen, ...wait(tries + 1), status: 'interrupted', note: `сессия оборвалась: ${what}` };
  };
  if (stopped && said.kind !== 'answer') return stopped;
  switch (said.kind) {
    case 'limit':
      return { ...done, status: 'queued', note: 'ждёт сброса лимита', limit: said.until };
    case 'owner':
      return { ...done, status: 'stuck', stuck_by: 'agent', note: `нужен владелец: ${text}` };
    case 'full':
    case 'gone': {
      const note = said.kind === 'full' ? 'сессия переполнилась, продолжит новая' : 'сессия не нашлась, продолжит новая';
      return { ...done, status: 'interrupted', note, session: { ...done.session, lost: true } };
    }
    case 'network':
      return { ...done, ...offline(tries, text || 'нет ответа'), status: 'interrupted' };
    case 'answer': {
      const { lost: unfinished, vague, ...verdict } = judge(dir, plan, node, entry);
      // A session that keeps working and never ends the work is no better than one that falls.
      const again = (entry.fails || 0) + 1;
      if (unfinished) return stopped || lost(unfinished, again);
      if (vague) return { ...done, tries: 0, fails: again, status: again >= FALLS ? 'stuck' : 'interrupted', note: vague };
      return verdict.status ? { ...done, tries: 0, fails: 0, ...verdict } : verdict;
    }
    default:
      return lost(text || 'нет ответа', moved ? 0 : fails + 1);
  }
}

// Takes in a session that has ended. Both the runner and `stop` may come here: the first one to
// write the launch down wins.
export function collect(dir, plan, node, table) {
  const entry = entryOf(readState(dir), node.id);
  if (entry.status !== 'running' || entry.retry_at > Date.now() || sessionAlive(entry, table)) return;
  // Reserved by a runner that died before it started anything.
  const unborn = !entry.pid && !fs.existsSync(inFolder(dir, node.id, 'run.json'));
  const result = unborn ? null : finish(dir, plan, node, entry);
  withState(dir, (state, edit) => {
    const now = edit(node.id);
    if (now.status !== 'running' || now.run !== entry.run) return;
    if (unborn) {
      unreserve(now);
      Object.assign(now, { status: 'interrupted', note: now.note || 'запуск прервался до начала сессии' });
      return;
    }
    const { limit, ...rest } = result;
    delete now.before;
    Object.assign(now, rest, rest.status && { ended: rest.note || STATUS[rest.status] });
    // A limit of another profile says nothing about the one in use now.
    if (limit && (state.agent.name !== entry.agent || sameAgent(state, entry))) state.limits[entry.agent] = limit;
  });
}

// --- keeping up with the parents -------------------------------------------------------------

function conflictRemark(ref, { files, plain }, text) {
  const marked = files.filter((file) => !plain.includes(file));
  return [
    `Родитель изменился, и его ветка ${ref} не вливается без конфликта. Слияние начато в твоём worktree, не отменяй его: разреши конфликт, сохранив поведение обеих сторон, и прогони проверки.`,
    marked.length ? `Файлы с маркерами конфликта:\n\n${list(marked)}` : '',
    plain.length ? `Файлы без маркеров (удалены на одной стороне или бинарные), выбери, что остаётся:\n\n${list(plain)}` : '',
    files.length ? '' : `Сам конфликт git не показал, но слияние не закончил: ${text}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

// A stale node takes its parents' new heads. A conflict or failed checks go back to the node as
// `work`; with `retry_at` it is all done again later.
function refresh(dir, plan, node, entry) {
  const base = buildBase(plan, node);
  if (base.error) return { status: 'stuck', stuck_by: null, note: base.error };
  const wt = worktreeOf(dir, node.id);
  sweep(dir, node, entry);
  if (entry.refreshing) dropMerge(wt, entry.run);
  const { error, conflict, text } = mergeParent(wt, base.ref, entry.run);
  if (error) return { status: 'stuck', stuck_by: null, note: error };
  // The agent installed for the manifests there were before the merge.
  if (entry.deps == null && wanted(wt) !== entry.deps_before) keep(dir, node, entry, { deps: entry.deps_before });
  if (conflict) {
    const { sha, files } = conflict;
    return { merging: { sha, files }, work: { note: 'конфликт с обновлённым родителем', text: conflictRemark(base.ref, conflict, text) } };
  }
  const checked = settle(dir, plan, node, entry);
  if (!checked.status) return checked;
  if (checked.status !== 'ready') {
    const why = `После того как в ветку влилась новая версия родителя (${base.ref}): ${checked.note}. Почини.`;
    return { work: { note: `после обновления от родителя: ${checked.note}`, text: why } };
  }
  return { lines: checked.lines, note: `обновлён от родителя${checked.note ? `; ${checked.note}` : ''}` };
}

function refreshStale(dir, plan, node) {
  const state = readState(dir);
  const entry = entryOf(state, node.id);
  if (entry.retry_at > Date.now() || (!entry.refreshing && !isStale(plan, state, node))) return;
  if (!entry.refreshing) entry.deps_before = wanted(worktreeOf(dir, node.id));
  // Marked before the merge: until the merged branch passes the checks, commands leave the node
  // alone, and a runner that dies meanwhile has the next one check it again.
  const marked = withState(dir, (_, edit) => {
    const now = edit(node.id);
    Object.assign(now, { refreshing: ['ready', 'accepted'].includes(now.status), deps_before: entry.deps_before });
    return now.refreshing;
  });
  if (!marked) return;
  const { work, ...result } = refresh(dir, plan, node, entry);
  withState(dir, (_, edit) => {
    const now = edit(node.id);
    if (work) giveWork(dir, node.id, now, { ...work, author: 'скрипт' });
    Object.assign(now, { tries: 0, retry_at: null }, result, { refreshing: Boolean(result.retry_at) });
  });
}

// --- one pass --------------------------------------------------------------------------------

// May start now or will with time: nothing but a limit or a pause between tries is in the way.
function willStart(plan, state, node) {
  if (held(plan, state, node.id)) return false;
  const { status } = entryOf(state, node.id);
  if (['rework', 'queued', 'interrupted'].includes(status)) return true;
  if (status !== 'waiting') return false;
  const enough = state.mode === 'nonstop' ? SETTLED : ACCEPTED;
  return (node.parents || []).every((parent) => enough.includes(entryOf(state, parent).status));
}

const startable = (plan, state, node) => willStart(plan, state, node) && !limitedUntil(state) && Date.now() >= (entryOf(state, node.id).retry_at || 0);

// Whether there is anything left to do or to wait for.
export const pending = (plan, state) =>
  plan.nodes.some((node) => {
    const { status, refreshing } = entryOf(state, node.id);
    return status === 'running' || refreshing || willStart(plan, state, node) || isStale(plan, state, node);
  });

// The trouble of one node does not stop the others.
function guard(dir, node, action) {
  try {
    action();
  } catch (error) {
    console.error(error);
    const { status, run, pid } = entryOf(readState(dir), node.id);
    if (status === 'running' && sessionAlive({ run, pid })) return; // it goes on: collected when it ends
    const note = error instanceof EpicError ? error.message : `сбой скрипта: ${firstLine(error.message)}`;
    withState(dir, (_, edit) => {
      const entry = edit(node.id);
      // Its session had run, and this is how the launch ended.
      if (entry.status === 'running' && !entry.before) entry.ended = note;
      unreserve(entry);
      Object.assign(entry, { status: 'stuck', stuck_by: null, refreshing: false, note });
    });
  }
}

// One pass: collect finished sessions, refresh stale nodes, start what may start.
export function step(dir, plan, permissionMode) {
  const nodes = order(plan).map(({ node }) => node);
  const table = processes();
  // Checks, installs and git of a killed runner end by themselves: nobody works beside them.
  const each = (action) => {
    for (const node of nodes) if (!helperAlive(entryOf(readState(dir), node.id).run, table)) guard(dir, node, () => action(node));
  };
  each((node) => collect(dir, plan, node, table));
  each((node) => refreshStale(dir, plan, node));
  each((node) => launch(dir, plan, node, permissionMode));
}
