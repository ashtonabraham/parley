import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { readLines } from '../src/core/agent.ts';
import { unusedColor } from '../src/core/colors.ts';
import { describeAlways, describeTool, shortName, shortPath, titleFrom } from '../src/core/describe.ts';
import { Store } from '../src/core/store.ts';
import { findServer, findShells, Terminals, type SpawnPty } from '../src/core/terminal.ts';
import type { Conversation, EngineEvent } from '../src/shared/types.ts';
import { FAR, globeColor, NEAR } from '../src/ui/globe.ts';
import { tempDir } from './support/claude-env.ts';

function fakeTerminals() {
  const ptys: { shell: string; typed: string; killed: boolean; print: (s: string) => void; exit: () => void }[] = [];
  const events: EngineEvent[] = [];
  const spawn: SpawnPty = ({ shell }) => {
    const p = { shell, typed: '', killed: false, print: (_: string) => {}, exit: () => {} };
    ptys.push(p);
    return { onData: (fn) => { p.print = fn; }, onExit: (fn) => { p.exit = fn; }, write: (d) => { p.typed += d; }, resize: () => {}, kill: () => { p.killed = true; } };
  };
  return { terms: new Terminals(spawn, ['/bin/zsh', '/bin/bash'], (e) => events.push(e)), ptys, events };
}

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
  const { terms, ptys, events } = fakeTerminals();
  const { id } = terms.add('talk');
  assert.deepEqual(terms.start(id, '/', {}, 80, 24), { text: '', end: 0 });
  ptys[0]!.print('$ ');
  ptys[0]!.print('ls\n');
  assert.deepEqual(terms.start(id, '/', {}, 80, 24), { text: '$ ls\n', end: 5 });
  assert.deepEqual(events.flatMap((e) => (e.type === 'term-data' ? [e.end] : [])), [2, 5]);
  assert.equal(ptys.length, 1);
});

test('a conversation can have several terminals, each with its own shell and output', () => {
  const { terms, ptys, events } = fakeTerminals();
  const names = () => terms.list('talk').map((t) => t.name);
  const [zsh, bash, again] = [terms.add('talk'), terms.add('talk', { shell: 'bash' }), terms.add('talk', { shell: 'zsh', run: 'claude auth login' })];
  const other = terms.add('elsewhere');
  assert.deepEqual(names(), ['zsh', 'bash', 'zsh 2']);
  assert.equal(other.name, 'zsh', 'names only need to differ within a conversation');
  assert.throws(() => terms.add('talk', { shell: '/tmp/evil' }), /isn’t available/);

  for (const t of [zsh, bash, again, other]) terms.start(t.id, '/', {}, 80, 24);
  assert.deepEqual(ptys.map((p) => p.shell), ['/bin/zsh', '/bin/bash', '/bin/zsh', '/bin/zsh']);
  assert.deepEqual(ptys.map((p) => p.typed), ['', '', 'claude auth login\r', '']);
  ptys[1]!.print('only bash');
  assert.equal(terms.start(zsh.id, '/', {}, 80, 24).text, '');
  assert.equal(terms.start(bash.id, '/', {}, 80, 24).text, 'only bash');

  // Leaving one of several closes it. Leaving the last one keeps its place, ready to start over.
  ptys[2]!.exit();
  assert.deepEqual(names(), ['zsh', 'bash']);
  terms.close(zsh.id);
  assert.ok(ptys[0]!.killed);
  assert.ok(!events.some((e) => e.type === 'term-exit'));
  ptys[1]!.exit();
  assert.deepEqual(names(), ['bash']);
  assert.deepEqual(events.at(-1), { type: 'term-exit', terminalId: bash.id });
  assert.deepEqual(terms.start(bash.id, '/', {}, 80, 24), { text: '', end: 0 });
  assert.equal(ptys.at(-1)!.shell, '/bin/bash');

  terms.closeAll('talk');
  assert.deepEqual([names(), terms.list('elsewhere').length], [[], 1]);
});

test('your own shell is offered first, and nothing twice', () => {
  const dir = tempDir('shells');
  const mine = path.join(dir, 'bash');
  writeFileSync(mine, '');
  assert.equal(findShells(mine)[0], mine);
  assert.equal(findShells(mine).filter((p) => path.basename(p) === 'bash').length, 1);
  assert.ok(!findShells(path.join(dir, 'gone')).includes(path.join(dir, 'gone')));
});

test('describes tools in plain words', () => {
  assert.deepEqual(describeTool('Edit', { file_path: '/w/src/a.ts' }, '/w'), { label: 'Edited', detail: 'src/a.ts' });
  assert.equal(describeTool('mcp__github__create_issue', {}, '/w').label, 'Used create issue (github)');
  assert.equal(shortPath('/other/a.ts', '/w'), '/other/a.ts');
  assert.equal(describeAlways([{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test *' }] }]), 'Always allow npm test *');
  assert.equal(describeAlways([{ type: 'somethingNew' }]), undefined);
});

test('names are cut to whole words that fit, with none left hanging', () => {
  assert.equal(shortName('Deal Sniper local server'), 'Deal Sniper local server');
  assert.equal(shortName('Steam game cards Next.js project'), 'Steam game cards Next.js');
  assert.equal(shortName('Saving recipes on the phone screen'), 'Saving recipes');
  assert.equal(shortName('Login, signup, and password reset'), 'Login, signup');
  assert.equal(shortName('  AbstractSingletonProxyFactoryBean errors '), 'AbstractSingletonProxyFactoryBean');
  assert.equal(titleFrom('\n  Fix the login bug\nmore'), 'Fix the login bug');
  assert.equal(titleFrom('Please go through every single component and rename the props to match'), 'Please go through every');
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

test('a new project never gets a color that is in use, nor one close to the last', () => {
  const gap = (a: number, b: number) => Math.min(Math.abs(a - b), 1 - Math.abs(a - b));
  const used: number[] = []; // Latest first.
  for (let i = 0; i < 100; i++) {
    const next = unusedColor(used);
    assert.ok(!used.includes(next), `project ${i + 1} repeats a color`);
    if (i && i < 48) assert.ok(gap(next, used[0]!) >= 1 / 8, `conversation ${i + 1} is too close to the one before`);
    used.unshift(next);
  }
  assert.equal(new Set(used.slice(-12).map((c) => Math.round(c * 12))).size, 12); // All the main colors first.
  assert.equal(new Set(used.map((c) => globeColor(c).light)).size, 100);
  const freed = used.pop()!;
  assert.equal(unusedColor(used), freed); // A deleted project's main color can be used again.
});

test('a globe turns without a seam', () => {
  for (const { spin } of [NEAR, FAR]) {
    const lines = (d: string) => d.split('M').filter(Boolean).sort();
    assert.deepEqual(lines(spin.at(-1)!), lines(spin[0]!));
    assert.notDeepEqual(lines(spin[6]!), lines(spin[0]!));
    // The browser can only blend one shape into the next if they have the same points.
    assert.equal(new Set(spin.map((d) => d.replace(/[\d.]+/g, ''))).size, 1);
  }
});
