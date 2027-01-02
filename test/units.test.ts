import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { readLines } from '../src/core/agent.ts';
import { unusedColor } from '../src/core/colors.ts';
import { BLACK, WHITE } from '../src/shared/types.ts';
import { describeAlways, describeTool, shortName, shortPath, titleFrom } from '../src/core/describe.ts';
import { Store } from '../src/core/store.ts';
import { findServer, findShells, Terminals, type SpawnPty } from '../src/core/terminal.ts';
import type { Conversation, EngineEvent } from '../src/shared/types.ts';
import { allowMicrophone } from '../src/main/microphone.ts';
import { Speech, spoken } from '../src/main/speech.ts';
import { heardAnything, pieces, RATE } from '../src/shared/sound.ts';
import { FAR, globeColor, NEAR } from '../src/ui/globe.ts';
import { weave } from '../src/ui/voice.ts';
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
  assert.equal(unusedColor([BLACK, WHITE, ...used]), unusedColor(used)); // Black and white are only ever your choice.
  assert.equal(unusedColor([WHITE]), unusedColor([]));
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

/** Sound for some seconds: a voice comes and goes several times a second, and a fan doesn't. */
const sound = (seconds: number, loud: number, voice = true) => Float32Array.from({ length: seconds * RATE }, (_, i) => (Math.random() * 2 - 1) * loud * (voice ? Math.max(0, Math.sin((i / RATE) * 2 * Math.PI * 3)) : 1));
const join = (...parts: Float32Array[]) => { const all = new Float32Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { all.set(p, at); at += p.length; } return all; };

test('silence and steady noise are not taken for speech', () => {
  assert.equal(heardAnything(sound(3, 0.2)), true);
  assert.equal(heardAnything(join(sound(6, 0.001, false), sound(1, 0.1))), true, 'a word after a long wait');
  assert.equal(heardAnything(new Float32Array(3 * RATE)), false);
  assert.equal(heardAnything(sound(3, 0.01, false)), false, 'a fan');
  assert.equal(heardAnything(sound(3, 0.2, false)), false, 'a loud fan');
  assert.equal(heardAnything(new Float32Array()), false);
});

test('a long recording is cut in the pauses, and nothing that was said is lost', () => {
  const pause = new Float32Array(RATE / 2);
  const said = join(sound(20, 0.2), pause, sound(20, 0.2), pause, sound(21, 0.2));
  const cut = pieces(said);
  assert.deepEqual(cut.map((p) => Math.round(p.length / RATE)), [20, 21, 21]);
  assert.equal(cut.reduce((n, p) => n + p.length, 0), said.length);
  assert.ok(pieces(sound(100, 0.2)).every((p) => p.length <= 28 * RATE), 'even without a pause');
  assert.equal(pieces(join(sound(20, 0.2), new Float32Array(40 * RATE))).length, 1, 'long silences are skipped');
});

test('what you said is put at the cursor, with spaces where they belong', () => {
  assert.deepEqual(weave('', 0, 'Fix it.'), { text: 'Fix it.', caret: 7 });
  assert.deepEqual(weave('First:', 6, 'fix it.'), { text: 'First: fix it.', caret: 14 });
  assert.deepEqual(weave('Please  now', 7, 'fix it'), { text: 'Please fix it now', caret: 13 });
  assert.deepEqual(weave('Please now', 7, 'fix it'), { text: 'Please fix it now', caret: 13 });
  assert.deepEqual(weave('Fix.', 3, 'this'), { text: 'Fix this.', caret: 8 });
  assert.equal(spoken(' [BLANK_AUDIO] Fix the button (the blue one). (soft music) ♪'), 'Fix the button (the blue one).');
});

test('the speech model is downloaded once, checked, and closed when it isn’t needed', async () => {
  const dir = path.join(tempDir('speech'), 'model'), worker = path.join(tempDir('worker'), 'listener.cjs');
  writeFileSync(worker, `process.send({ ready: true }); process.on('disconnect', () => process.exit()); process.on('message', ({ id, audio, language }) => { if (audio.length === 13) process.exit(1); process.send(audio.length === 7 ? { id, error: 'no' } : { id, text: ' ' + audio.length + ' in ' + language + ' by ' + process.pid }); });`);
  const file = (name: string, text: string) => ({ name, size: text.length, sha256: createHash('sha256').update(text).digest('hex'), text });
  const files = [file('config.json', '{}'), file('onnx/model.onnx', 'a'.repeat(5000))];
  const asked: string[] = [];
  let damaged = true;
  const speech = new Speech({ dir, worker, idle: 150, model: { from: 'https://models.test/', files }, fetch: async (url) => {
    asked.push(url);
    return new Response(damaged && url.endsWith('.onnx') ? 'nonsense' : files.find((f) => url.endsWith(f.name))!.text);
  } });

  await assert.rejects(speech.ready(), /Couldn’t download the speech model: a file arrived damaged/);
  assert.equal(existsSync(path.join(dir, 'onnx/model.onnx')), false);
  assert.equal(speech.progress, null);
  damaged = false;
  const [first] = await Promise.all([speech.write(new Float32Array(5), 'de-DE'), speech.ready()]);
  assert.match(first, /^5 in de by \d+$/);
  assert.deepEqual(asked, ['config.json', 'onnx/model.onnx', 'onnx/model.onnx'].map((n) => `https://models.test/${n}`), 'only what was missing, and not twice');
  assert.equal(await speech.write(new Float32Array(5), 'tlh'), first.replace('de', 'en'), 'the same listener, in English for a language it doesn’t know');

  await assert.rejects(speech.write(new Float32Array(7), 'en'), /Couldn’t write that down/);
  await assert.rejects(speech.write(new Float32Array(13), 'en'), /stopped/, 'it says so if the listener crashes');
  const pid = Number((await speech.write(new Float32Array(5), 'en')).split(' ').at(-1));
  assert.notEqual(pid, Number(first.split(' ').at(-1)), 'and opens another');
  const running = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (const end = Date.now() + 5000; running() && Date.now() < end;) await new Promise((r) => { setTimeout(r, 20); });
  assert.equal(running(), false, 'closed after a while without use');
  assert.equal(asked.length, 3);
  speech.close();
});

test('clicking the microphone brings up Apple’s window, even after a no', async () => {
  /** macOS remembers an answer, and only asks when there is none. `managed` answers can't be forgotten. */
  const mac = (status: string, answer = true, managed = false) => {
    const log: string[] = [];
    return { log, status: () => status, ask: async () => { if (status === 'not-determined') { log.push('window'); status = answer ? 'granted' : 'denied'; } return status === 'granted'; }, forget: async () => { log.push('forget'); if (!managed) status = 'not-determined'; }, openSettings: async () => { log.push('settings'); } };
  };
  const first = mac('not-determined');
  assert.equal(await allowMicrophone(first), true);
  assert.equal(await allowMicrophone(first), true);
  assert.deepEqual(first.log, ['window'], 'asked once, and a yes is never forgotten');

  const no = mac('not-determined', false);
  assert.equal(await allowMicrophone(no), false);
  assert.deepEqual(no.log, ['window'], 'no is no, until the next click');
  assert.equal(await allowMicrophone(no), false);
  assert.deepEqual(no.log, ['window', 'forget', 'window']);

  const managed = mac('denied', true, true);
  await assert.rejects(allowMicrophone(managed), /settings that just opened/);
  assert.deepEqual(managed.log, ['forget', 'settings']);
});
