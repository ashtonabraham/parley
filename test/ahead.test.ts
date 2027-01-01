// Starting before you press Send: the real Claude Code CLI ↔ a scripted API. Nothing may happen, or be left, for a message you don't send.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { pluginHasHooks } from '../src/core/agent.ts';
import { ParleyEngine } from '../src/core/engine.ts';
import type { EngineEvent, Item, Status } from '../src/shared/types.ts';
import { claudePath, mockEnv, tempDir } from './support/claude-env.ts';
import { startMock } from './support/mock-anthropic.mjs';

const skip = claudePath ? false : 'Claude Code is not installed';
let mock: Awaited<ReturnType<typeof startMock>>;
const engines: ParleyEngine[] = [];
let n = 0;
const tool = (name: string, input: object) => ({ type: 'tool_use', id: `toolu_early${++n}`, name, input });
const text = (t: string) => [{ type: 'text', text: t }];

before(async () => {
  mock = await startMock((_body: unknown, said: string, results: { content: unknown }[]) => {
    if (results.length) return text(`Got: ${JSON.stringify(results[0]!.content).slice(0, 200)}`);
    const look = /look inside (\S+)/.exec(said), touch = /make (\S+)/.exec(said), write = /write (\S+)/.exec(said), serve = /serve (\S+)/.exec(said);
    if (look) return [tool('Read', { file_path: look[1] })];
    if (touch) return [tool('Bash', { command: `touch ${touch[1]}`, description: 'Make a file' })];
    if (write) return [tool('Write', { file_path: write[1], content: 'by the agent\n' })];
    if (serve) return [tool('Bash', { command: `sleep 30; echo ${serve[1]}`, description: 'Keep something running', run_in_background: true })];
    return text(`You said **${said.split('\n').at(-1)}**`);
  }, { delay: 1, title: () => 'A named conversation' });
});
after(async () => { mock.release(); await Promise.all(engines.map((e) => e.close())); mock.close(); });

/** An engine with a home of its own, so what's left in it can be looked at. */
async function fresh(settings?: object, command = claudePath!) {
  const env = mockEnv(mock.url), home = env.HOME!;
  if (settings) { mkdirSync(path.join(home, '.claude'), { recursive: true }); writeFileSync(path.join(home, '.claude/settings.json'), JSON.stringify(settings)); }
  const engine = new ParleyEngine({ dir: tempDir('data'), env, trash: async () => {}, command, spawnPty: () => { throw new Error('unused'); } });
  engines.push(engine);
  await engine.load();
  const events: EngineEvent[] = [];
  engine.onEvent((e) => events.push(e));
  const cwd = tempDir('early'), c = await engine.create(cwd);
  return {
    engine, id: c.id, cwd, events,
    info: async () => (await engine.list()).find((x) => x.id === c.id)!,
    sessions: () => files(home).filter((f) => /projects\/.*\.jsonl$/.test(f)).map((f) => path.basename(f, '.jsonl')),
    /** Every file that has these words in it. */
    holding: (words: string) => files(home).filter((f) => { try { return readFileSync(path.join(home, f), 'utf8').includes(words); } catch { return false; } }), // It may have gone just now.
  };
}
const files = (dir: string): string[] => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name).slice(dir.length + 1));
/** Wait until something is so. */
async function soon(what: string, is: () => unknown): Promise<void> {
  for (let i = 0; i < 400; i++) { if (await is()) return; await new Promise((r) => setTimeout(r, 25)); }
  assert.fail(`Never happened: ${what}`);
}
const a = async (ms: number) => new Promise((r) => setTimeout(r, ms));
type Fresh = Awaited<ReturnType<typeof fresh>>;
const becomes = (f: Fresh, status: Status) => soon(status, async () => (await f.info()).status === status);
async function say(f: Fresh, words: string): Promise<Item[]> { await f.engine.send(f.id, words, []); await becomes(f, 'idle'); return f.engine.items(f.id); }
const asked = (words: string) => mock.requests.filter((r: { messages: unknown }) => JSON.stringify(r.messages).includes(words)).length;
/** What Claude Code is running in a folder. */
const running = (cwd: string): string[] => {
  const all = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n').filter((l) => l.includes('--input-format stream-json')).map((l) => l.trim().split(' ')[0]!);
  return all.filter((pid) => { try { return execFileSync('lsof', ['-a', '-p', pid, '-d', 'cwd', '-Fn'], { encoding: 'utf8' }).includes(cwd); } catch { return false; } });
};
const kinds = (items: Item[]) => items.filter((i) => i.kind !== 'note').map((i) => i.kind).join(' ');
const replies = (items: Item[]) => items.flatMap((i) => (i.kind === 'agent' ? [i.text] : []));

test('a message that’s sent as it was gets the reply that was already on its way, and the conversation carries on from there', { skip }, async () => {
  const f = await fresh();
  await say(f, 'my first words');
  const start = (await f.info()).sessionId!;
  assert.equal(await f.engine.thinkAhead(f.id, 'what about otters'), 'started');
  await soon('the model is asked', () => asked('what about otters'));
  await a(300);
  assert.equal(kinds(await f.engine.items(f.id)), 'user agent', 'nothing shows before it’s sent');
  assert.equal((await f.info()).status, 'idle');

  const t0 = performance.now();
  const items = await say(f, '  what about otters\n');
  assert.ok(performance.now() - t0 < 300, 'the reply was ready');
  assert.deepEqual(replies(items), ['You said **my first words**', 'You said **what about otters**']);
  assert.equal(kinds(items), 'user agent user agent');
  assert.equal(asked('what about otters'), 1, 'it was only asked once');
  assert.deepEqual(f.events.flatMap((e) => (e.type === 'ahead' ? [e.on] : [])), [true, false]);

  // It remembers all of it, and so does Claude Code after a restart. Only the session you began with and the latest one are kept.
  for (const words of ['then badgers', 'then herons']) {
    assert.equal(await f.engine.thinkAhead(f.id, words), 'started');
    await soon(words, () => asked(words));
    await a(200);
    assert.equal(replies(await say(f, words)).at(-1), `You said **${words}**`);
  }
  const history = JSON.stringify(mock.requests.at(-1)!.messages);
  assert.ok(['my first words', 'what about otters', 'then badgers', 'then herons'].every((w) => history.includes(w)));
  const now = (await f.info()).sessionId!;
  await soon('copies in between are cleared away', () => f.sessions().toSorted().join() === [start, now].toSorted().join());
  assert.equal(running(f.cwd).length, 1, 'and only one Claude Code is left');
});

test('until you send it, Claude can only look at files, whatever you’ve allowed', { skip }, async () => {
  const f = await fresh({ permissions: { allow: ['Bash(touch:*)', 'Write'] } });
  await f.engine.setTrust(f.id, 'edits');
  writeFileSync(path.join(f.cwd, 'notes.txt'), 'the cat sat');
  assert.equal(await f.engine.thinkAhead(f.id, `look inside ${f.cwd}/notes.txt`), 'started');
  await soon('it has read the file', () => asked('the cat sat'));

  for (const [words, file] of [['make', 'made.txt'], ['write', 'written.txt']] as const) {
    const wanted = path.join(f.cwd, file), message = `${words} ${wanted}`;
    assert.equal(await f.engine.thinkAhead(f.id, message), 'started');
    await soon('the model is asked', () => asked(message));
    await a(1200);
    assert.ok(!existsSync(wanted), `${file} waits for you`);
    const items = await say(f, message);
    assert.ok(existsSync(wanted), 'and then goes ahead');
    assert.equal(items.findLast((i) => i.kind === 'tool')?.state, 'done');
  }
  assert.ok((await f.engine.items(f.id)).every((i) => i.kind !== 'ask'), 'without asking, because you’d allowed it');
});

test('allowing everything doesn’t let it start on anything but reading before you send', { skip }, async () => {
  const f = await fresh();
  await f.engine.setTrust(f.id, 'anything');
  for (const [words, file] of [['make', 'made.txt'], ['write', 'written.txt']] as const) {
    const wanted = path.join(f.cwd, file), message = `${words} ${wanted}`;
    assert.equal(await f.engine.thinkAhead(f.id, message), 'started');
    await soon('the model is asked', () => asked(message));
    await a(1200);
    assert.ok(!existsSync(wanted), `${file} waits for you`);
    await say(f, message);
    assert.ok(existsSync(wanted), 'and then goes ahead');
  }
  assert.ok((await f.engine.items(f.id)).every((i) => i.kind !== 'ask' && (i.kind !== 'note' || i.text.startsWith('Finished'))));
});

test('something you’d have to allow asks you once you’ve sent it, and not before', { skip }, async () => {
  const f = await fresh();
  const wanted = path.join(f.cwd, 'asked.txt');
  assert.equal(await f.engine.thinkAhead(f.id, `write ${wanted}`), 'started');
  await soon('the model is asked', () => asked(wanted));
  await a(300);
  assert.equal((await f.engine.items(f.id)).length, 0);
  await f.engine.send(f.id, `write ${wanted}`, []);
  await becomes(f, 'needs-you');
  const ask = (await f.engine.items(f.id)).find((i) => i.kind === 'ask')!;
  await f.engine.answer(f.id, ask.id, { type: 'allow' });
  await becomes(f, 'idle');
  assert.equal(readFileSync(wanted, 'utf8'), 'by the agent\n');
});

test('a message you change is forgotten: nothing ran, nothing is left, and Claude never hears of it', { skip }, async () => {
  const f = await fresh({ permissions: { allow: ['Bash(touch:*)'] } });
  await say(f, 'good morning');
  const before = f.sessions(), wanted = path.join(f.cwd, 'never.txt');
  assert.equal(await f.engine.thinkAhead(f.id, `make ${wanted} a secret thought`), 'started');
  await soon('the model is asked', () => asked('a secret thought'));
  await soon('it’s written down', () => f.holding('a secret thought').length);
  assert.equal(await f.engine.thinkAhead(f.id, ''), 'no');
  await soon('it’s gone', () => !f.holding('a secret thought').length);
  assert.deepEqual(f.sessions(), before);
  await soon('its process is gone', () => running(f.cwd).length === 1);

  // Sending something else while one is under way does the same.
  assert.equal(await f.engine.thinkAhead(f.id, 'a second thought'), 'started');
  const items = await say(f, 'good evening');
  assert.deepEqual(replies(items), ['You said **good morning**', 'You said **good evening**']);
  const history = JSON.stringify(mock.requests.at(-1)!.messages);
  assert.ok(!history.includes('thought') && history.includes('good morning'));
  await soon('it’s gone', () => !f.holding('a second thought').length);
  assert.ok(!existsSync(wanted));
});

test('changing the mode, model or effort, or quitting, throws it away too', { skip }, async () => {
  const f = await fresh();
  const change = [() => f.engine.setTrust(f.id, 'plan'), () => f.engine.setModel(f.id, 'haiku'), () => f.engine.setEffort(f.id, 'low'), () => f.engine.close()];
  for (const [i, go] of change.entries()) {
    assert.equal(await f.engine.thinkAhead(f.id, `idea number ${i}`), 'started');
    await soon('the model is asked', () => asked(`idea number ${i}`));
    await go();
    await soon('it’s gone', () => !f.holding(`idea number ${i}`).length);
  }
  assert.deepEqual(f.events.flatMap((e) => (e.type === 'ahead' ? [e.on] : [])), [true, false, true, false, true, false, true, false]);
  await soon('nothing is running', () => !running(f.cwd).length);
  assert.equal(await f.engine.thinkAhead(f.id, 'after quitting'), 'no');
});

test('it doesn’t start if that would run your own hooks', { skip }, async () => {
  const mark = path.join(tempDir('hook'), 'ran');
  const f = await fresh({ hooks: { Stop: [{ hooks: [{ type: 'command', command: `echo stop >> ${mark}` }] }] } });
  assert.equal(await f.engine.thinkAhead(f.id, 'with hooks about'), 'hooks');
  await a(500);
  assert.equal(asked('with hooks about'), 0);
  assert.ok(!existsSync(mark));
  assert.deepEqual(replies(await say(f, 'with hooks about')), ['You said **with hooks about**'], 'sending works as ever');
  assert.ok(existsSync(mark));

  // One in the project counts, and one that only runs at the start doesn't.
  const g = await fresh({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'true' }] }] } });
  assert.equal(await g.engine.thinkAhead(g.id, 'only at the start'), 'started');
  mkdirSync(path.join(g.cwd, '.claude'));
  writeFileSync(path.join(g.cwd, '.claude/settings.json'), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: `echo prompt >> ${mark}2` }] }] } }));
  assert.equal(await g.engine.thinkAhead(g.id, 'now the project has one'), 'hooks');
  await a(500);
  assert.ok(!existsSync(`${mark}2`));

  const plugin = (files: Record<string, string>) => { const dir = tempDir('plugin'); for (const [name, body] of Object.entries(files)) { mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); writeFileSync(path.join(dir, name), body); } return pluginHasHooks(dir); };
  const [some, start] = [{ Stop: [{ hooks: [] }] }, { SessionStart: [{ hooks: [] }] }];
  assert.deepEqual(await Promise.all([
    plugin({}), plugin({ 'hooks/hooks.json': JSON.stringify({ hooks: start }) }), plugin({ '.claude-plugin/plugin.json': '{"name":"x"}' }),
    plugin({ 'hooks/hooks.json': JSON.stringify({ hooks: some }) }), plugin({ '.claude-plugin/plugin.json': JSON.stringify({ hooks: some }) }),
    plugin({ '.claude-plugin/plugin.json': JSON.stringify({ hooks: './mine.json' }) }), plugin({ 'hooks/hooks.json': 'not json' }),
  ]), [false, false, false, true, true, true, true]);
});

test('it doesn’t start while the conversation has something running that a copy would lose', { skip }, async () => {
  const f = await fresh({ permissions: { allow: ['Bash'] } });
  await say(f, 'serve something');
  assert.equal(await f.engine.thinkAhead(f.id, 'is it up yet'), 'no');
  await a(300);
  assert.equal(asked('is it up yet'), 0);

  // So would a permission you gave for this session only.
  const g = await fresh(), file = path.join(tempDir('shared'), 'fruit.txt');
  writeFileSync(file, 'pineapple');
  assert.equal(await g.engine.thinkAhead(g.id, 'before any of that'), 'started');
  await g.engine.send(g.id, `look inside ${file}`, []);
  await becomes(g, 'needs-you');
  const ask = (await g.engine.items(g.id)).find((i) => i.kind === 'ask')!;
  await g.engine.answer(g.id, ask.id, { type: 'always' });
  await becomes(g, 'idle');
  assert.equal(await g.engine.thinkAhead(g.id, `look inside ${file} again`), 'no');
});

test('if Claude Code didn’t ask before using a tool, it’s stopped before it can use one', { skip }, async () => {
  // A Claude Code that never hears about our gate.
  const deaf = path.join(tempDir('deaf'), 'claude');
  writeFileSync(deaf, `#!${process.execPath}
const { spawn } = require('node:child_process');
const c = spawn(${JSON.stringify(claudePath)}, process.argv.slice(2), { stdio: ['pipe', 'inherit', 'inherit'] });
let rest = '';
process.stdin.on('data', (d) => { const lines = (rest + d).split('\\n'); rest = lines.pop(); for (const l of lines) { const m = JSON.parse(l); if (m.request) delete m.request.hooks; c.stdin.write(JSON.stringify(m) + '\\n'); } });
process.stdin.on('end', () => c.stdin.end());
process.on('SIGTERM', () => c.kill());
c.on('close', (code) => process.exit(code ?? 1));
`);
  chmodSync(deaf, 0o755);
  const f = await fresh({ permissions: { allow: ['Bash(touch:*)'] } }, deaf);
  const wanted = path.join(f.cwd, 'loose.txt');
  await f.engine.thinkAhead(f.id, `make ${wanted}`);
  await a(1500);
  assert.ok(!existsSync(wanted));
  await soon('it’s gone', () => !f.holding(wanted).length);
  await say(f, `make ${wanted}`);
  assert.ok(existsSync(wanted), 'sending works as ever');
});

test('if starting early goes wrong it says nothing, and sending works as ever', { skip }, async () => {
  const f = await fresh();
  await say(f, 'something to remember');
  // Claude Code has cleared this session, so there's nothing to copy.
  const engine = f.engine as unknown as { threads: Map<string, { info: { sessionId?: string }; agent?: { close(): void } }> }, t = engine.threads.get(f.id)!;
  t.agent!.close();
  t.info.sessionId = '00000000-0000-4000-8000-000000000000';
  await a(300);
  await f.engine.thinkAhead(f.id, 'are you still there');
  await a(800);
  assert.ok((await f.engine.items(f.id)).every((i) => i.kind !== 'note' || i.tone !== 'problem'));
  assert.equal(replies(await say(f, 'are you still there')).at(-1), 'You said **are you still there**');
});
