import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { changeApp, runTool, safePath } from '../hosted/pr-agent.js';
import { DIFF_SCRIPT } from '../hosted/pr-diff.js';

const tree = (root, files) => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  }
};

test('the PR diff: added, modified and deleted files; build output, node_modules and a new lockfile left out', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-pr-'));
  tree(join(dir, 'a'), { 'app/page.tsx': 'one\ntwo\n', 'old.txt': 'x\n', 'node_modules/m/i.js': '1' });
  tree(join(dir, 'b'), { 'app/page.tsx': 'one\nTWO\nthree\n', 'src/lib/sc.ts': 'export {}\n', 'node_modules/m/i.js': '2', '.next/x': 'y', 'package-lock.json': '{}' });
  const out = JSON.parse(execFileSync(process.execPath, ['-e', DIFF_SCRIPT, join(dir, 'a'), join(dir, 'b')], { encoding: 'utf8' }));
  const by = Object.fromEntries(out.map((f) => [f.path, f]));
  assert.deepEqual(Object.keys(by).sort(), ['app/page.tsx', 'old.txt', 'src/lib/sc.ts']);
  assert.equal(by['app/page.tsx'].status, 'modified');
  assert.deepEqual([by['app/page.tsx'].plus, by['app/page.tsx'].minus], [2, 1]);
  assert.equal(by['src/lib/sc.ts'].content, 'export {}\n');
  assert.equal(by['old.txt'].status, 'deleted');
});

test('safePath keeps Claude inside the app folder', () => {
  assert.equal(safePath('./src/app/page.tsx'), 'src/app/page.tsx');
  assert.equal(safePath(), '.');
  for (const p of ['/etc/passwd', '../secrets', 'src/../../x', 'node_modules/next/x.js']) assert.throws(() => safePath(p), p);
});

const fakeBox = (files) => ({
  files,
  readFile: async (p) => files[p] ?? null,
  writeFile: async (p, t) => { files[p] = t; },
  run: async () => ({ code: 0, out: 'ok' }),
  sh: async () => ({ code: 0, out: 'ok' }),
});

test('edit_file replaces exactly one unique piece, or says why not', async () => {
  const box = fakeBox({ '/w/app/page.tsx': 'a b a' });
  assert.match(await runTool(box, '/w/app', 'edit_file', { path: 'page.tsx', old_text: 'a', new_text: 'z' }), /2 times/);
  assert.equal(await runTool(box, '/w/app', 'edit_file', { path: 'page.tsx', old_text: 'b', new_text: '$&' }), 'Edited page.tsx');
  assert.equal(box.files['/w/app/page.tsx'], 'a $& a');
});

test('changeApp runs tools until done, and adds up the cost', async () => {
  const box = fakeBox({ '/w/app/page.tsx': 'Hello' });
  const answers = [
    { content: [{ type: 'tool_use', id: '1', name: 'edit_file', input: { path: 'page.tsx', old_text: 'Hello', new_text: 'Hi' } }], usage: { input_tokens: 1000, output_tokens: 100 } },
    { content: [{ type: 'tool_use', id: '2', name: 'run_build', input: {} }], usage: { input_tokens: 0, output_tokens: 100, cache_read_input_tokens: 1000 } },
    { content: [{ type: 'tool_use', id: '3', name: 'done', input: { summary: 'Said hi' } }], usage: { output_tokens: 10 } },
  ];
  const sent = [];
  const fetchFn = async (url, init) => { sent.push(JSON.parse(init.body)); return Response.json(answers.shift()); };
  box.run = async () => ({ code: 0, out: 'Build passed?' });
  const r = await changeApp({ box, app: '/w/app', brief: 'Change it', apiKey: 'k', fetchFn });
  assert.equal(r.summary, 'Said hi');
  assert.equal(r.turns, 3);
  assert.equal(box.files['/w/app/page.tsx'], 'Hi');
  assert.ok(r.usd > 0);
  // one cache mark per request, on its last block
  for (const body of sent) assert.equal(JSON.stringify(body.messages).split('cache_control').length - 1, 1);
});
