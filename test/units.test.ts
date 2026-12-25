import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { readLines } from '../src/core/agent.ts';
import { describeAlways, describeTool, shortPath, titleFrom } from '../src/core/describe.ts';
import { Store } from '../src/core/store.ts';
import { findServer, Terminals } from '../src/core/terminal.ts';
import type { Conversation } from '../src/shared/types.ts';
import { tempDir } from './support/claude-env.ts';

test('lines survive being split mid-character', async () => {
  const s = new PassThrough();
  const got: string[] = [];
  readLines(s, (l) => got.push(l));
  for (const byte of Buffer.from('{"a":"héllo 👋"}\n{"b":1}')) s.write(Buffer.from([byte]));
  s.end();
  await new Promise((r) => s.on('end', r));
  assert.deepEqual(got, ['{"a":"héllo 👋"}', '{"b":1}']);
});

test('finds dev servers in real terminal output', () => {
  assert.equal(findServer('  \x1b[32m➜\x1b[39m  \x1b[1mLocal\x1b[22m:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m'), 'http://localhost:5173/');
  assert.equal(findServer('Listening on http://0.0.0.0:8000.'), 'http://localhost:8000');
  assert.equal(findServer('Serving HTTP on :: port 8000 (http://[::]:8000/) ...'), 'http://localhost:8000/');
  assert.equal(findServer('see https://example.com:8080/x'), null);
});

test('reopening a terminal gives its history, with a position to continue from', () => {
  let print = (_: string) => {};
  const ends: number[] = [];
  const terms = new Terminals(() => ({ onData: (fn) => { print = fn; }, onExit: () => {}, write: () => {}, resize: () => {}, kill: () => {} }), (e) => { if (e.type === 'term-data') ends.push(e.end); });
  assert.deepEqual(terms.start('a', '/', {}, 80, 24), { text: '', end: 0 });
  print('$ ');
  print('ls\n');
  assert.deepEqual(terms.start('a', '/', {}, 80, 24), { text: '$ ls\n', end: 5 });
  assert.deepEqual(ends, [2, 5]);
});

test('describes tools in plain words', () => {
  assert.deepEqual(describeTool('Edit', { file_path: '/w/src/a.ts' }, '/w'), { label: 'Edited', detail: 'src/a.ts' });
  assert.equal(describeTool('mcp__github__create_issue', {}, '/w').label, 'Used create issue (github)');
  assert.equal(shortPath('/other/a.ts', '/w'), '/other/a.ts');
  assert.equal(describeAlways([{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test *' }] }]), 'Always allow npm test *');
  assert.equal(describeAlways([{ type: 'somethingNew' }]), undefined);
});

test('titles are the first line, cut at a word', () => {
  assert.equal(titleFrom('\n  Fix the login bug\nmore'), 'Fix the login bug');
  const t = titleFrom('Please go through every single component and rename the props to match');
  assert.ok(t.length <= 49 && t.endsWith('…'));
});

test('a damaged file is set aside, not overwritten', async () => {
  const dir = tempDir('store');
  writeFileSync(path.join(dir, 'conversations.json'), '[{"id":');
  const store = new Store(dir);
  assert.deepEqual(await store.load(), []);
  assert.ok(existsSync(path.join(dir, 'conversations.json.damaged')));
  store.saveIndex(() => [{ id: 'x' } as Conversation]);
  await store.flush();
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'conversations.json'), 'utf8')), [{ id: 'x' }]);
});

test('attachment names cannot escape their folder', async () => {
  const store = new Store(tempDir('store'));
  const file = await store.addAttachment('abc', '../../evil.sh', Buffer.from('x'));
  assert.equal(path.dirname(file), path.join(store.attachments, 'abc'));
  assert.throws(() => store.saveItems('../x', () => []));
});
