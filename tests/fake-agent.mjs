// Stands in for `claude` and `codex` in the bench tests. FAKE_REPLY is the agent's answer,
// FAKE_RAW replaces the whole output, FAKE_COPY is a folder copied into the working copy.
import fs from 'node:fs';

const args = process.argv.slice(2);
const reply = process.env.FAKE_REPLY || '';
if (process.env.FAKE_COPY) fs.cpSync(process.env.FAKE_COPY, process.cwd(), { recursive: true });
if (args[0] === 'exec') {
  if (reply) fs.writeFileSync(args[args.indexOf('-o') + 1], reply);
  const events = [{ type: 'turn.started' }, { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }, { type: 'turn.completed' }];
  process.stdout.write(['not json', ...events.map((event) => JSON.stringify(event))].join('\n'));
} else {
  process.stdout.write(process.env.FAKE_RAW ?? JSON.stringify({ result: reply, num_turns: 3, total_cost_usd: 0.01, usage: { input_tokens: 5, output_tokens: 2 } }));
}
