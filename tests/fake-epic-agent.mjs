// Stands in for `claude` in the epic tests: plays one node session in its worktree.
// FAKE_EPIC maps a node id to what its runs do, in order (the last one repeats): ok, stuck, blocker,
// limit, late (does the work and reports, then hits the limit), crash, noreport, noverdict, dirty,
// fail, away (commits on another branch), shared (a file every node writes), merge (takes the parent
// the script names in remarks.md). FAKE_EPIC_LOG gets a line per run; FAKE_EPIC_SLEEP keeps it busy.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const prompt = flag('-p');
const session = flag('--session-id') || flag('--resume');
const say = (answer) => process.stdout.write(JSON.stringify({ type: 'result', session_id: session, total_cost_usd: 0.25, ...answer }));
const git = (...rest) => execFileSync('git', rest, { encoding: 'utf8' });

if (args.includes('--fork-session')) {
  if (process.env.FAKE_EPIC_LOG) fs.appendFileSync(process.env.FAKE_EPIC_LOG, `${JSON.stringify({ event: 'ask', at: Date.now(), args })}\n`);
  say({ is_error: false, result: `ответ узла: ${prompt.split('\n').pop()}` });
  process.exit(0);
}

const id = /^Узел: (.+)$/m.exec(prompt)[1];
const folder = /^Папка узла: (.+)$/m.exec(prompt)[1];
const counter = path.join(folder, 'fake-runs');
const runs = Number(fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8') : 0);
fs.writeFileSync(counter, String(runs + 1));
const plan = JSON.parse(process.env.FAKE_EPIC || '{}')[id] || ['ok'];
const action = plan[Math.min(runs, plan.length - 1)];
const log = (event) => process.env.FAKE_EPIC_LOG && fs.appendFileSync(process.env.FAKE_EPIC_LOG, `${JSON.stringify({ id, action, event, at: Date.now(), args })}\n`);

log('start');
if (process.env.FAKE_EPIC_SLEEP) await new Promise((resolve) => setTimeout(resolve, Number(process.env.FAKE_EPIC_SLEEP)));

const limit = () => say({ is_error: true, result: `Claude AI usage limit reached|${Math.floor(Date.now() / 1000) - 120}` });
if (action === 'limit') {
  limit();
} else if (action === 'crash') {
  process.stdout.write('Error: something broke');
  process.exitCode = 1;
} else {
  if (action === 'merge') {
    const ref = /Влей (\S+) в свою ветку/.exec(fs.readFileSync(path.join(folder, 'remarks.md'), 'utf8'))[1];
    try {
      git('merge', '--no-edit', ref);
    } catch {
      git('checkout', '--ours', '.');
      git('add', '-A');
      git('commit', '-q', '--no-edit');
    }
  }
  const lines = Number(process.env.FAKE_EPIC_LINES || 10);
  fs.mkdirSync('src', { recursive: true });
  fs.writeFileSync(`src/${id}.js`, `${Array.from({ length: lines + runs }, (_, n) => `export const v${n} = ${n};`).join('\n')}\n`);
  if (action === 'fail') fs.writeFileSync('FAIL', 'checks fail\n');
  if (action === 'shared') fs.writeFileSync('shared.js', `export const owner = '${id}-${runs}';\n`);
  if (action !== 'dirty') {
    git('add', '-A');
    git('commit', '-q', '-m', `feat: ${id} run ${runs}`);
  }
  if (action === 'away') git('checkout', '-q', '-b', `feature/${id}-own`);
  const verdicts = { stuck: 'ИТОГ: застрял — нет доступа к стенду', blocker: 'ИТОГ: блокер: нет доступа', noverdict: 'Итог где-то ниже' };
  const verdict = verdicts[action] || 'ИТОГ: готово';
  if (action !== 'noreport') {
    fs.writeFileSync(
      path.join(folder, 'report.md'),
      `${verdict}\n\n## Решил сам\n\n- ${id}: страница по 50 строк — варианты: а) 20 б) 50\n\n## Отступления от ТЗ\n\nнет\n\n## Сделано\n\n- срез ${id}\n`,
    );
  }
  if (action === 'late') limit();
  else say({ is_error: false, result: 'готово' });
}
log('end');
