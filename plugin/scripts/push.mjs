// Invoked once by pre-push with every outgoing tree. The guard cannot know which commits Git
// will send. Conversely this process has the commits, but not the agent's transcript.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { kindOf } from './kinds.mjs';
import { fingerprint, onlyDocs, planMatcher, readState, sessionKey, stamped, stateDirs } from './lib.mjs';
import { LOCKFILES, packageCommands, recordedCommands, stepsKey } from './verify-plan.mjs';

const SMALL_CHANGE = 2;
const SESSION_ID = process.env.CODEX_THREAD_ID || process.env.CLAUDE_CODE_SESSION_ID;
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const records = (...args) => git(...args).split('\0').filter(Boolean);

// The commands recorded in Git's common directory take precedence. Otherwise
// resolve the scripts and lockfile from the outgoing tree, never the checkout.
function commands(tip, blobs) {
  const configured = recordedCommands({ commonDir: git('rev-parse', '--git-common-dir').trim() });
  if (configured?.steps.length) return configured;
  if (!blobs.has('package.json')) return null;
  let manifest;
  try {
    // Git follows links within this tree. For an external target it returns
    // a symlink header instead of opening the target in the filesystem.
    const result = execFileSync('git', ['cat-file', '--batch', '--follow-symlinks'], {
      input: `${tip}:package.json\n`, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
    });
    if (!/^[a-f0-9]+ blob \d+\n/.test(result)) return null;
    manifest = JSON.parse(result.slice(result.indexOf('\n') + 1));
  } catch {
    return null;
  }
  const pm = LOCKFILES.find(([file]) => blobs.has(file))?.[1] || 'npm';
  return packageCommands(manifest, pm, 'package.json');
}

// Claim one request for the whole push, even when it updates several refs.
// Without a host id we cannot tell which session reached Git first. Mark
// every other request ambiguous before removing one, so a retry cannot
// lend its review to a delayed push. New guards create independent files.
function claimRequest(state, session) {
  const pending = [];
  const expiresBefore = Date.now() - 5 * 60 * 1000;
  try {
    for (const dir of stateDirs(state)) {
      if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
      for (const name of fs.readdirSync(dir)) {
        if (!name.startsWith('push-pending.')) continue;
        const file = path.join(dir, name);
        const at = fs.statSync(file).mtimeMs;
        if (at < expiresBefore) fs.unlinkSync(file);
        else pending.push({ file, at, key: name.split('.').at(-1) });
      }
    }
    // Consume the newest first so retries never extend an abandoned request.
    pending.sort((a, b) => b.at - a.at);
    const mine = session ? pending.find(({ key }) => key === session) : pending[0];
    if (!mine) return session;
    const ambiguous = !session && pending.some(({ key }) => key !== mine.key);
    if (ambiguous) {
      for (const { file } of pending.slice(1)) fs.renameSync(file, file.slice(0, file.lastIndexOf('.')) + '.conflict');
    }
    fs.unlinkSync(mine.file);
    return ambiguous ? 'conflict' : mine.key;
  /* node:coverage ignore next 3 */ // another Git process won the race between readdir and stat/rename/unlink
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return claimRequest(state, session);
  }
}

function reviewForPush(state) {
  const key = claimRequest(state, SESSION_ID && sessionKey(SESSION_ID));
  if (!key || key === 'conflict') return {};
  const [review = {}] = readState(state, `${key}.push-review.json`).map(JSON.parse).sort((a, b) => b.at - a.at);
  return review;
}

function check(base, tip, gitDir, review) {
  const isPlan = planMatcher(process.cwd());
  const changed = records('diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', base, tip, '--');
  const plans = changed.filter(isPlan);
  const rest = changed.filter((file) => !isPlan(file));
  const verify = rest.length && !onlyDocs(rest);
  if (!verify && !plans.length) return;

  const blobs = new Map(records('ls-tree', '-r', '-z', '--full-tree', tip).map((entry) => {
    const [mode, , id] = entry.split(/[ \t]/, 3);
    return [entry.slice(entry.indexOf('\t') + 1), `${mode} ${id}`];
  }));
  const state = { gitDir, ...fingerprint(blobs, [...blobs.keys()]) };
  if (verify && !stamped(state, stepsKey(commands(tip, blobs)))) {
    console.log('verify Проверки отправляемого кода не пройдены. Запусти verify.mjs в корне проекта и покажи результат. При сбое окружения установи зависимости через verify.mjs --install и повтори проверку.');
  }

  const isCode = (file) => !isPlan(file) && kindOf(file) === 'code' && !onlyDocs([file]);
  const code = changed.filter(isCode);
  if (code.length <= SMALL_CHANGE && !plans.length) return;
  const unseen = (files, before) => files.filter((file) => before.get(file) !== blobs.get(file)).length;
  if (code.length > SMALL_CHANGE) {
    if (!review.code) {
      console.log('review Ревью обязательно. Отдай дифф и требования роли harness:reviewer или harness-reviewer и разбери находки.');
    } else {
      // A delayed push without an id can claim another session's request.
      // Only an exact match of all code paths, modes and blobs is safe then.
      const before = new Map(review.code);
      const files = SESSION_ID ? code : [...new Set([...before.keys(), ...blobs.keys()])].filter(isCode);
      const later = unseen(files, before);
      if (later > (SESSION_ID ? SMALL_CHANGE : 0)) console.log(`review После последнего ревью менялся код (файлов: ${later}). Отдай дифф правок роли harness:reviewer или harness-reviewer и разбери находки.`);
    }
  }
  if (plans.length && (!review.plans || unseen(plans, new Map(review.plans)))) {
    console.log('plan План менялся. Отдай план и требования роли harness:plan-reviewer или harness-plan-reviewer и разбери находки.');
  }
}

const gitDir = git('rev-parse', '--absolute-git-dir').trim();
const review = reviewForPush({ gitDir });
for (let index = 2; index < process.argv.length; index += 2) {
  check(process.argv[index], process.argv[index + 1], gitDir, review);
}
