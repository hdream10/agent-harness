// The coverage check of `npm test`: places are merged over processes, ignores need a reason,
// a file no test loaded is reported.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { ignoredLines, report, sources, uncovered } from './coverage.mjs';

// a blank line the size of an ignore comment, so that the comment keeps every offset
const IGNORE = '/* node:coverage ignore next */ // never called';
const src = `export function f(a) {\n  return a ? 1 : 2;\n}\n${' '.repeat(IGNORE.length)}\nexport function g() {}\n`;
const range = (text, count) => ({ startOffset: src.indexOf(text), endOffset: src.indexOf(text) + text.length, count });
const module = () => ({ functionName: '', ranges: [{ startOffset: 0, endOffset: src.length, count: 1 }] });
const body = 'function f(a) {\n  return a ? 1 : 2;\n}';
// process A took the "then" branch only, process B the "else" branch only; g never ran
const processA = [module(), { functionName: 'f', ranges: [range(body, 1), range(': 2', 0)] }, { functionName: 'g', ranges: [range('function g() {}', 0)] }];
const processB = [module(), { functionName: 'f', ranges: [range(body, 1), range('? 1', 0)] }, { functionName: 'g', ranges: [range('function g() {}', 0)] }];

test('a branch run by any process is covered; a function no process ran is not', () => {
  assert.deepEqual(uncovered(src, [processA, processB]), [{ line: 5, kind: 'функция g', text: 'function g() {}' }]);
  assert.deepEqual(uncovered(src, [processA]).map((gap) => gap.kind), ['ветка', 'функция g']);
});

test('ignores cover the next lines or a region, and need a reason on the same line', () => {
  const text = '/* node:coverage ignore next */\nx\n/* node:coverage ignore next 2 */ // why\na\nb\n/* node:coverage disable */ // why\nc\n/* node:coverage enable */\nd';
  const { ignored, unexplained } = ignoredLines(text);
  assert.deepEqual([...ignored].sort(), [2, 4, 5, 6, 7, 8]);
  assert.deepEqual(unexplained, [1]);
  assert.deepEqual(uncovered(src.replace(' '.repeat(IGNORE.length), IGNORE), [processA, processB]), []);
});

test('the report names unloaded files, gaps and unexplained ignores', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-coverage-test-'));
  const dir = path.join(root, 'v8');
  try {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(root, 'a.mjs'), src);
    fs.writeFileSync(path.join(root, 'b.mjs'), '/* node:coverage disable */\n');
    fs.writeFileSync(path.join(dir, 'coverage-1.json'), JSON.stringify({ result: [{ url: pathToFileURL(path.join(root, 'a.mjs')).href, functions: processA }, { url: 'node:fs', functions: [] }] }));
    assert.deepEqual(report(dir, ['a.mjs', 'b.mjs'], root), [
      'a.mjs:2 — ветка не выполнялась: : 2',
      'a.mjs:5 — функция g не выполнялась: function g() {}',
      'b.mjs:1 — исключение без причины в той же строке',
      'b.mjs — ни один тест его не загрузил',
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the rule covers the plugin, the adapters and the bench runners, not fixtures or tests', () => {
  const files = sources();
  for (const file of ['plugin/scripts/verify.mjs', 'adapters/codex/build.mjs', 'bench/review/run.mjs']) assert.ok(files.includes(file), file);
  assert.equal(files.some((file) => file.includes('/fixture/') || file.startsWith('tests/')), false);
});
