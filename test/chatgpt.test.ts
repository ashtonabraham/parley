// End to end with ChatGPT: Parley's engine ↔ the real Codex ↔ a scripted API.
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { ParleyEngine } from '../src/core/engine.ts';
import type { AskItem, Conversation, Item, Status, ToolItem, Trust } from '../src/shared/types.ts';
import { claudePath, mockEnv, tempDir } from './support/claude-env.ts';
import { startMock } from './support/mock-anthropic.mjs';
import { codexPath, patch, run, runFreely, startOpenAI, useMock, words, call } from './support/mock-openai.mjs';

const skip = codexPath ? false : 'Codex is not installed', both = skip || (claudePath ? false : 'Claude Code is not installed');
let openai: Awaited<ReturnType<typeof startOpenAI>>, claude: Awaited<ReturnType<typeof startMock>>;
let engine: ParleyEngine, env: NodeJS.ProcessEnv;
const dir = tempDir('data'), made: ParleyEngine[] = [];
/** What ChatGPT does, step by step, about a message with these words in it. Then it says what came of the last step. */
const script = new Map<string, unknown[][]>();

before(async () => {
  openai = await startOpenAI((_body: unknown, text: string, outputs: string[]) => {
    const steps = [...script].find(([key]) => text.includes(key))?.[1];
    return steps?.[outputs.length] ?? [words(outputs.length ? `Got: ${outputs.at(-1)}` : `You said **${text}**`)];
  }, { title: (text: string) => (/walrus/.test(text) ? 'Walrus facts' : 'A named chat') });
  claude = await startMock((_body: unknown, text: string) => [{ type: 'text', text: `Claude heard **${text.split('\n').at(-1)}**` }], { delay: 0, title: () => 'Named by Claude' });
  env = useMock(mockEnv(claude.url), openai.url, `[mcp_servers.box]\ncommand = "${process.execPath}"\nargs = ["${path.join(import.meta.dirname, 'support/mcp-box.mjs')}"]\n`);
  engine = await make();
});
after(async () => { await Promise.all(made.map((e) => e.close())); openai.close(); claude.close(); });

async function make(more: Partial<ConstructorParameters<typeof ParleyEngine>[0]> = {}): Promise<ParleyEngine> {
  const e = new ParleyEngine({ dir, env, trash: async () => {}, command: claudePath ?? undefined, codex: codexPath ?? undefined, spawnPty: () => { throw new Error('unused'); }, ...more });
  made.push(e);
  await e.load();
  return e;
}
function until(id: string, status: Status, of = engine): Promise<void> {
  return new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(new Error(`Never became ${status}`)), 20_000);
    let started = false;
    const off = of.onEvent((e) => {
      if (e.type !== 'conversation' || e.conversation.id !== id) return;
      if (e.conversation.status !== 'idle') started = true;
      if (started && e.conversation.status === status) { clearTimeout(timer); off(); ok(); }
    });
  });
}
async function say(id: string, text: string, status: Status = 'idle', of = engine): Promise<Item[]> {
  const done = until(id, status, of);
  await of.send(id, text, []);
  await done;
  return of.items(id);
}
async function answer(id: string, ask: Item, decision: Parameters<ParleyEngine['answer']>[2], status: Status = 'idle', of = engine): Promise<Item[]> {
  const done = until(id, status, of);
  await of.answer(id, ask.id, decision);
  await done;
  return of.items(id);
}
const bare = (): string => { const bin = tempDir('bin'); symlinkSync(process.execPath, path.join(bin, 'node')); return `${bin}:/usr/bin:/bin`; };
const last = <K extends Item['kind']>(items: Item[], kind: K) => items.findLast((i): i is Extract<Item, { kind: K }> => i.kind === kind)!;
const asks = (items: Item[]): AskItem[] => items.filter((i) => i.kind === 'ask');
/** A project with a.txt in it, and a conversation with ChatGPT about it. Its plain tools are the easiest to script. */
async function start(trust: Trust = 'ask', of = engine): Promise<Conversation> {
  const cwd = tempDir('proj');
  writeFileSync(path.join(cwd, 'a.txt'), 'one\ntwo\nthree\n');
  const c = await of.create(cwd);
  await of.setModel(c.id, 'chatgpt/gpt-5.5');
  if (trust !== 'ask') await of.setTrust(c.id, trust);
  return c;
}
const info = async (id: string, of = engine): Promise<Conversation> => (await of.list()).find((c) => c.id === id)!;
const read = (c: Conversation, file: string): string | null => (existsSync(path.join(c.cwd, file)) ? readFileSync(path.join(c.cwd, file), 'utf8') : null);
const wait = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));

test('ChatGPT’s models are in the menu after Claude’s, and go if Codex does', { skip: both }, async () => {
  const mine = tempDir('data'), e = await make({ dir: mine });
  await e.catchUp();
  const { models, commands } = await e.agentInfo();
  const makers = models.map((m) => m.value.startsWith('chatgpt/'));
  assert.ok(makers.includes(true) && makers.includes(false) && commands.length > 0);
  assert.deepEqual(makers, makers.toSorted((a, b) => Number(a) - Number(b)));
  const gpt = models.filter((m) => m.value.startsWith('chatgpt/'));
  assert.ok(gpt.every((m) => m.name && m.description && m.efforts.includes('low') && !(m.efforts as string[]).includes('ultra')), JSON.stringify(gpt));
  assert.ok(!gpt.some((m) => m.value.endsWith('gpt-5.5')), 'ones with a successor are left out');
  await e.close();
  const without = await make({ dir: mine, codex: undefined, env: { ...env, PATH: bare() } });
  assert.ok((await without.agentInfo()).models.some((m) => m.value.startsWith('chatgpt/')));
  await without.catchUp();
  const left = (await without.agentInfo()).models;
  assert.ok(left.length > 0 && !left.some((m) => m.value.startsWith('chatgpt/')));
});

test('ChatGPT replies as it goes, is asked nothing twice, and remembers after a restart', { skip }, async () => {
  const c = await start();
  const streamed = new Map<string, string>();
  const off = engine.onEvent((e) => {
    if (e.type === 'item' && e.item.kind === 'agent' && e.item.streaming) streamed.set(e.item.id, e.item.text);
    if (e.type === 'delta') streamed.set(e.itemId, streamed.get(e.itemId)! + e.text);
  });
  const items = await say(c.id, 'tell me about the walrus');
  off();
  const reply = last(items, 'agent');
  assert.equal(reply.text, 'You said **tell me about the walrus**');
  assert.equal(streamed.get(reply.id), reply.text);
  assert.equal(items.filter((i) => i.kind === 'agent').length, 1);
  for (let i = 0; (await info(c.id)).title !== 'Walrus facts' && i < 100; i++) await wait(50);
  assert.equal((await info(c.id)).title, 'Walrus facts');
  await engine.close();
  engine = await make();
  await say(c.id, 'and then?');
  assert.match(JSON.stringify(openai.requests.at(-1)!.input), /tell me about the walrus/);
});

test('a picture reaches ChatGPT, and so do the model and effort you choose', { skip }, async () => {
  const c = await start(), png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  await engine.setEffort(c.id, 'high');
  const done = until(c.id, 'idle');
  await engine.send(c.id, 'what is this', [{ name: 'dot.png', mime: 'image/png', data: png }]);
  await done;
  const body = openai.requests.at(-1)!;
  assert.match(JSON.stringify(body.input.at(-1)), new RegExp(png.slice(0, 40)));
  assert.deepEqual([body.model, body.reasoning.effort], ['gpt-5.5', 'high']);
  await engine.setEffort(c.id, 'default');
  await say(c.id, 'again');
  assert.notEqual(openai.requests.at(-1)!.reasoning.effort, 'high');
});

test('“Ask first” lets ChatGPT look around, but nothing changes until you say so', { skip }, async () => {
  const c = await start(), outside = path.join(tempDir('out'), 'x.txt');
  script.set('look then sneak', [[run('cat a.txt')], [run('echo no > sneaky.txt')], [run(`echo no > ${outside}`)], [run('find . -name a.txt -delete')]]);
  let items = await say(c.id, 'look then sneak');
  const steps = items.filter((i): i is ToolItem => i.kind === 'tool');
  assert.deepEqual(steps.slice(0, 3).map((s) => s.state), ['done', 'failed', 'failed']);
  assert.match(steps[3]!.output!, /not permitted/); // `find` says it went well either way.
  assert.deepEqual([steps[0]!.detail, steps[0]!.output], ['cat a.txt', 'one\ntwo\nthree\n']);
  assert.equal(asks(items).length, 0);
  assert.deepEqual([read(c, 'sneaky.txt'), existsSync(outside), read(c, 'a.txt')], [null, false, 'one\ntwo\nthree\n']);

  script.set('make a file', [[runFreely('echo yes > made.txt', 'May I make the file?')]]);
  items = await say(c.id, 'make a file', 'needs-you');
  const ask = last(items, 'ask');
  assert.deepEqual([ask.label, ask.detail, ask.why, ask.always], ['Run this command?', 'echo yes > made.txt', 'May I make the file?', 'Keep allowing this command']);
  assert.equal(read(c, 'made.txt'), null);
  await answer(c.id, ask, { type: 'allow' });
  assert.equal(read(c, 'made.txt'), 'yes\n');
  items = await say(c.id, 'make a file', 'needs-you'); // That was for once.
  await answer(c.id, last(items, 'ask'), { type: 'deny' });

  script.set('make another', [[runFreely('echo yes > other.txt')]]);
  items = await say(c.id, 'make another', 'needs-you');
  items = await answer(c.id, last(items, 'ask'), { type: 'deny', reason: 'use yarn' });
  assert.equal(read(c, 'other.txt'), null);
  assert.equal(last(items, 'tool').state, 'stopped');
  assert.match(last(items, 'agent').text, /The user said no, and replied: use yarn/);
});

test('a command that runs in another folder says so', { skip }, async () => {
  const c = await start(), other = tempDir('other');
  script.set('tidy up', [[run('rm -rf *', { workdir: other, sandbox_permissions: 'require_escalated' })]]);
  const items = await say(c.id, 'tidy up', 'needs-you');
  assert.equal(last(items, 'ask').detail, `rm -rf *\n\nin ${other}`);
  await answer(c.id, last(items, 'ask'), { type: 'deny' });
});

test('its edits are shown before they happen, one file or several', { skip }, async () => {
  const c = await start();
  script.set('change two', [[patch('*** Update File: a.txt\n@@\n one\n-two\n+TWO\n three')]]);
  let items = await say(c.id, 'change two', 'needs-you'), ask = last(items, 'ask');
  assert.deepEqual([ask.label, ask.detail, ask.edit], ['Make this edit?', 'a.txt', { before: 'two', after: 'TWO' }]);
  assert.equal(read(c, 'a.txt'), 'one\ntwo\nthree\n');
  items = await answer(c.id, ask, { type: 'always' });
  assert.equal(read(c, 'a.txt'), 'one\nTWO\nthree\n');
  assert.deepEqual([last(items, 'ask').state, last(items, 'tool').label, last(items, 'tool').state], ['always', 'Edited', 'done']);

  script.set('change one', [[patch('*** Update File: a.txt\n@@\n-one\n+ONE')]]);
  await say(c.id, 'change one'); // You said to keep allowing that file.
  assert.equal(read(c, 'a.txt'), 'ONE\nTWO\nthree\n');

  script.set('do it all', [[patch('*** Add File: new.txt\n+fresh\n*** Delete File: a.txt')]]);
  items = await say(c.id, 'do it all', 'needs-you'), ask = last(items, 'ask');
  assert.deepEqual([ask.label, ask.detail.split('\n').toSorted()], ['Make these 2 changes?', ['Delete a.txt', 'Write new.txt']]);
  assert.match(ask.edit!.before, /a\.txt:\nONE\nTWO\nthree/);
  assert.match(ask.edit!.after, /new\.txt:\nfresh/);
  await answer(c.id, ask, { type: 'deny' });
  assert.deepEqual([read(c, 'new.txt'), read(c, 'a.txt')], [null, 'ONE\nTWO\nthree\n']);
});

test('“Edit freely” stays inside the project, and your Codex settings are left alone', { skip }, async () => {
  const settings = readFileSync(path.join(env.CODEX_HOME!, 'config.toml'), 'utf8');
  const c = await start('edits'), out = path.join(env.HOME!, 'elsewhere.txt');
  execSync('git init -q && mkdir -p .git/hooks', { cwd: c.cwd });
  script.set('work freely', [[patch('*** Add File: n.txt\n+new')], [run('echo ran > ran.txt')], [run(`echo no > ${out}`)], [run('echo no > .git/hooks/pre-commit')]]);
  let items = await say(c.id, 'work freely');
  assert.deepEqual([read(c, 'n.txt'), read(c, 'ran.txt'), existsSync(out), read(c, '.git/hooks/pre-commit'), asks(items).length], ['new\n', 'ran\n', false, null, 0]);
  for (const [words, file] of [['leave it', out], ['hook it', '.git/hooks/pre-commit']] as const) {
    script.set(words, [[patch(`*** Add File: ${file}\n+no`)]]);
    items = await say(c.id, words, 'needs-you');
    assert.equal(last(items, 'ask').state, 'pending');
    await answer(c.id, last(items, 'ask'), { type: 'deny' });
  }
  assert.deepEqual([existsSync(out), read(c, '.git/hooks/pre-commit')], [false, null]);
  assert.equal(readFileSync(path.join(env.CODEX_HOME!, 'config.toml'), 'utf8'), settings);
});

test('a folder you add counts as part of the project, also in a conversation that’s under way', { skip }, async () => {
  const c = await start('edits'), extra = path.join(env.HOME!, 'extra');
  mkdirSync(extra, { recursive: true });
  script.set('write there', [[run(`echo ok > ${extra}/f.txt`)]]);
  await say(c.id, 'write there');
  assert.equal(existsSync(path.join(extra, 'f.txt')), false);
  const done = until(c.id, 'idle');
  await engine.send(c.id, 'write there', [{ name: 'extra', mime: 'inode/directory', path: extra }]);
  await done;
  assert.equal(readFileSync(path.join(extra, 'f.txt'), 'utf8'), 'ok\n');
});

test('“Plan only” changes nothing, even what you had allowed before, and ChatGPT knows why', { skip }, async () => {
  const c = await start();
  script.set('add a line', [[runFreely('echo x >> lines.txt')]]);
  await answer(c.id, last(await say(c.id, 'add a line', 'needs-you'), 'ask'), { type: 'always' });
  await say(c.id, 'add a line');
  assert.equal(read(c, 'lines.txt'), 'x\nx\n');
  await engine.setTrust(c.id, 'plan');
  script.set('try everything', [[runFreely('echo x >> lines.txt')], [run('echo x >> lines.txt')], [patch('*** Add File: n.txt\n+new')], [call('put_thing', { thing: 'hat' }, { namespace: 'mcp__box' })]]);
  const before = asks(await engine.items(c.id)).length;
  const items = await say(c.id, 'try everything');
  assert.deepEqual([asks(items).length, read(c, 'lines.txt'), read(c, 'n.txt')], [before, 'x\nx\n', null]);
  assert.match(last(items, 'agent').text, /requires approval/);
  assert.match(JSON.stringify(openai.requests.at(-1)!.input), /The user has chosen \\"Plan only\\"/);
  await engine.setTrust(c.id, 'ask');
  await say(c.id, 'go on then');
  assert.match(JSON.stringify(openai.requests.at(-1)!.input), /The user has left \\"Plan only\\"/);
});

test('“Allow everything” doesn’t ask, and choosing less stops a reply that Codex wouldn’t hold back', { skip }, async () => {
  const c = await start('anything'), out = path.join(env.HOME!, 'anywhere.txt');
  script.set('do anything', [[run(`echo ok > ${out}`)], [patch('*** Delete File: a.txt')], [call('put_thing', { thing: 'hat' }, { namespace: 'mcp__box' })]]);
  let items = await say(c.id, 'do anything');
  assert.deepEqual([readFileSync(out, 'utf8'), read(c, 'a.txt'), asks(items).length, last(items, 'agent').text.includes('did put_thing')], ['ok\n', null, 0, true]);
  script.set('keep going', Array.from({ length: 30 }, () => [run('sleep 0.2; echo x >> lines.txt')]));
  const done = until(c.id, 'idle');
  await engine.send(c.id, 'keep going', []);
  while (!read(c, 'lines.txt')) await wait(20);
  await engine.setTrust(c.id, 'ask');
  await done;
  const then = read(c, 'lines.txt');
  await wait(500);
  assert.equal(read(c, 'lines.txt'), then);
  items = await engine.items(c.id);
  assert.match(last(items, 'note').text, /^Stopped here, because ChatGPT can’t be given less freedom/);
  script.set('one more', [[run('echo x >> lines.txt')]]);
  await say(c.id, 'one more');
  assert.equal(read(c, 'lines.txt'), then);
});

test('choosing more freedom counts at once, but not for what’s outside the project or can be run', { skip }, async () => {
  const c = await start(), out = tempDir('out');
  symlinkSync(out, path.join(c.cwd, 'link'));
  script.set('edit away', [[runFreely('touch first.txt')], [patch('*** Add File: in.txt\n+in')], [patch('*** Add File: link/out.txt\n+out')], [patch('*** Add File: .codex/config.toml\n+x')]]);
  let items = await say(c.id, 'edit away', 'needs-you');
  await engine.setTrust(c.id, 'edits');
  items = await answer(c.id, last(items, 'ask'), { type: 'allow' }, 'needs-you');
  assert.deepEqual([read(c, 'in.txt'), asks(items).length, last(items, 'ask').detail], ['in\n', 2, 'link/out.txt']);
  items = await answer(c.id, last(items, 'ask'), { type: 'allow' }, 'needs-you');
  assert.deepEqual([asks(items).length, last(items, 'ask').detail], [3, '.codex/config.toml']);
  await Promise.all([until(c.id, 'idle'), engine.setTrust(c.id, 'anything')]); // And that answers what's still being asked.
  assert.equal(read(c, '.codex/config.toml'), 'x\n');
});

test('stopping ends the command too, leaves nothing spinning, and the next message carries on', { skip }, async () => {
  const c = await start('anything');
  const nap = `sleep 31.${process.pid}`; // Nobody else's.
  script.set('take ages', [[run(`${nap}; echo late > late.txt`)]]);
  const running = (): boolean => execSync(`pgrep -f "^${nap}" || true`).length > 0;
  let done = until(c.id, 'idle');
  await engine.send(c.id, 'take ages', []);
  for (let i = 0; !(await engine.items(c.id)).some((x) => x.kind === 'tool') && i < 200; i++) await wait(20); // Codex says so a moment after it starts one.
  assert.ok(running());
  await engine.stop(c.id);
  await done;
  let items = await engine.items(c.id);
  assert.deepEqual([last(items, 'note').text, last(items, 'tool').state], ['Stopped', 'stopped']);
  items = await say(c.id, 'are you there');
  assert.equal(last(items, 'agent').text, 'You said **are you there**');
  assert.match(JSON.stringify(openai.requests.at(-1)!.input), /take ages/);
  assert.equal(running(), false);

  await engine.setTrust(c.id, 'ask');
  script.set('ask me', [[runFreely('touch asked.txt')]]);
  await say(c.id, 'ask me', 'needs-you');
  done = until(c.id, 'idle');
  await engine.stop(c.id);
  await done;
  items = await engine.items(c.id);
  assert.deepEqual([last(items, 'ask').state, last(items, 'tool').state, read(c, 'asked.txt')], ['cancelled', 'stopped', null]);
  // Before it has even begun.
  done = until(c.id, 'idle');
  await engine.send(c.id, 'never mind', []);
  await engine.stop(c.id);
  await done;
  assert.equal(last(await engine.items(c.id), 'note').text, 'Stopped');
});

test('a message sent while it waits for you says no, and is heard', { skip }, async () => {
  const c = await start();
  script.set('may I', [[runFreely('touch may.txt')]]);
  await say(c.id, 'may I', 'needs-you');
  const items = await say(c.id, 'rather tell me a joke');
  assert.deepEqual([last(items, 'ask').state, read(c, 'may.txt'), last(items, 'agent').text], ['denied', null, 'You said **rather tell me a joke**']);
});

test('extra tools ask by name, and can be allowed from then on', { skip }, async () => {
  const c = await start();
  script.set('use the box', [[call('put_thing', { thing: 'hat' }, { namespace: 'mcp__box' })]]);
  let items = await say(c.id, 'use the box', 'needs-you');
  const ask = last(items, 'ask');
  assert.deepEqual([ask.label, JSON.parse(ask.detail), ask.always], ['Use put thing (box)?', { thing: 'hat' }, 'Keep allowing this tool']);
  items = await answer(c.id, ask, { type: 'always' });
  assert.deepEqual([last(items, 'tool').state, last(items, 'tool').output], ['done', 'did put_thing']);
  assert.equal(items.filter((i) => i.kind === 'tool').length, 1);
  items = await say(c.id, 'use the box');
  assert.equal(asks(items).length, 1);
});

test('the newest models, which write little programs to use their tools, work the same', { skip }, async () => {
  const c = await start(), program = (input: string) => ({ ...patch(''), name: 'exec', input });
  await engine.setModel(c.id, 'chatgpt/gpt-6.3-astra');
  script.set('the new way', [[program('text((await tools.exec_command({ cmd: "cat a.txt" })).output)')], [program('text(await tools.apply_patch("*** Begin Patch\\n*** Add File: n.txt\\n+new\\n*** End Patch"))')]]);
  let items = await say(c.id, 'the new way', 'needs-you');
  assert.deepEqual([items.find((i) => i.kind === 'tool')!.detail, last(items, 'ask').label, last(items, 'ask').detail], ['cat a.txt', 'Write this file?', 'n.txt']);
  items = await answer(c.id, last(items, 'ask'), { type: 'allow' });
  assert.equal(read(c, 'n.txt'), 'new\n');
});

test('changing from Claude to ChatGPT and back: each hears what it missed, and remembers the rest itself', { skip: both }, async () => {
  const c = await engine.create(tempDir('proj'));
  await say(c.id, 'my dog is called Biscuit');
  const first = (await info(c.id)).sessionId;
  // Only looking costs nothing.
  await engine.setModel(c.id, 'chatgpt/gpt-5.5');
  await engine.setModel(c.id, 'default');
  assert.deepEqual([(await info(c.id)).sessionId, (await engine.items(c.id)).filter((i) => i.kind === 'note' && /takes over/.test(i.text)).length], [first, 0]);

  await engine.setModel(c.id, 'chatgpt/gpt-5.5');
  let items = await say(c.id, 'and the cat is Mango');
  const heard = JSON.stringify(openai.requests.at(-1)!.input);
  assert.match(heard, /another assistant, Claude.*my dog is called Biscuit.*Claude heard/s);
  assert.equal(heard.split('and the cat is Mango').length, 2, 'your new message is there once');
  assert.equal(last(items, 'agent').text, 'You said **and the cat is Mango**');
  assert.match(items.findLast((i) => i.kind === 'note' && /takes over/.test(i.text))?.text ?? '', /^ChatGPT takes over from here\..*OpenAI has that now too/);
  await say(c.id, 'and a fish');
  assert.equal(JSON.stringify(openai.requests.at(-1)!.input).split('<conversation_so_far>').length, 2, 'it’s told once');

  await engine.close(); // All of it is kept.
  engine = await make();
  await engine.setModel(c.id, 'default');
  items = await say(c.id, 'who are my pets');
  const messages = claude.requests.at(-1)!.messages as { role: string; content: unknown }[], told = JSON.stringify(messages.at(-1));
  assert.equal((await info(c.id)).sessionId, first);
  assert.match(told, /another assistant, ChatGPT.*and the cat is Mango.*and a fish/s);
  assert.doesNotMatch(told, /Biscuit/, 'it remembers that by itself');
  assert.match(JSON.stringify(messages), /my dog is called Biscuit/);

  await engine.setModel(c.id, 'chatgpt/gpt-5.5');
  await say(c.id, 'ok thanks');
  const again = JSON.stringify(openai.requests.at(-1)!.input);
  assert.equal(again.split('<conversation_so_far>').length, 3);
  assert.match(again.split('<conversation_so_far>').at(-1)!, /who are my pets/);
  assert.doesNotMatch(again.split('<conversation_so_far>').at(-1)!, /Biscuit|a fish/);
});

test('you can’t change maker in the middle of a reply, and a conversation is only named by the one it’s with', { skip: both }, async () => {
  const c = await start(), before = claude.names.length + claude.requests.length;
  script.set('hold on', [[runFreely('touch x')]]);
  await say(c.id, 'hold on', 'needs-you');
  await assert.rejects(engine.setModel(c.id, 'default'), /Let ChatGPT finish, or stop it, before you switch to Claude/);
  assert.equal((await info(c.id)).model, 'chatgpt/gpt-5.5');
  const done = until(c.id, 'idle');
  await engine.stop(c.id);
  await done;
  await engine.close();
  engine = await make();
  assert.equal((await info(c.id)).namedAt, undefined); // So it's one that would get a name at launch, if it were Claude's.
  await engine.catchUp();
  assert.equal(claude.names.length + claude.requests.length, before);
});

test('if something is wrong it says what, in ChatGPT’s name, and your message isn’t lost', { skip: both }, async () => {
  const broken = async (change: NodeJS.ProcessEnv, more = {}) => {
    const e = await make({ dir: tempDir('data'), env: { ...env, ...change }, ...more }), c = await e.create(tempDir('proj'));
    await say(c.id, 'hello', 'idle', e);
    await e.setModel(c.id, 'chatgpt/gpt-5.5');
    return { e, c };
  };
  const lastNote = async (e: ParleyEngine, id: string) => last(await e.items(id), 'note');

  // Signed out: no model is asked anything, and Claude's session is still the one in use.
  const empty = path.join(tempDir('codex'), 'home');
  mkdirSync(empty);
  const out = await broken({ CODEX_HOME: empty }), had = (await info(out.c.id, out.e)).sessionId;
  await say(out.c.id, 'psst', 'idle', out.e);
  const note = await lastNote(out.e, out.c.id);
  assert.deepEqual([note.text, note.action, note.maker], ['ChatGPT isn’t signed in. Sign in from the terminal, then send your message again.', 'sign-in', 'chatgpt']);
  assert.ok(had && (await info(out.c.id, out.e)).sessionId === had);
  assert.ok(!(await out.e.items(out.c.id)).some((i) => i.kind === 'note' && /takes over/.test(i.text)));
  // Then you sign in, and it gets everything.
  writeFileSync(path.join(empty, 'config.toml'), readFileSync(path.join(env.CODEX_HOME!, 'config.toml')));
  await say(out.c.id, 'psst again', 'idle', out.e);
  assert.match(JSON.stringify(openai.requests.at(-1)!.input), /hello.*psst.*psst again/s);

  const missing = await broken({ PATH: bare() }, { codex: undefined });
  await missing.e.send(missing.c.id, 'hi', []);
  assert.match((await lastNote(missing.e, missing.c.id)).text, /^ChatGPT needs its Mac app or the codex command/);

  const bad = tempDir('codex');
  writeFileSync(path.join(bad, 'config.toml'), 'this = = wrong');
  const settings = await broken({ CODEX_HOME: bad });
  await say(settings.c.id, 'hi', 'idle', settings.e);
  assert.match((await lastNote(settings.e, settings.c.id)).text, /^Codex couldn’t start: failed to load configuration/);

  const c = await start();
  for (const [status, body, text, action] of [
    [429, { error: { type: 'usage_limit_reached', message: 'limit', resets_in_seconds: 60 } }, /usage limit/, undefined],
    [401, { error: { message: 'Incorrect API key' } }, /^ChatGPT isn’t signed in/, 'sign-in'],
  ] as const) {
    script.set(`fail with ${status}`, { 0: { status, body } } as never);
    await say(c.id, `fail with ${status}`);
    const problem = await lastNote(engine, c.id);
    assert.match(problem.text, text);
    assert.deepEqual([problem.tone, problem.action], ['problem', action]);
  }
  assert.equal(last(await say(c.id, 'better now?'), 'agent').text, 'You said **better now?**');
});

test('if Codex has lost the session, it starts fresh and still answers', { skip }, async () => {
  const c = await start();
  await say(c.id, 'remember the walrus');
  await engine.close();
  const moved = useMock(mockEnv(claude.url), openai.url);
  const e = await make({ env: moved });
  const items = await say(c.id, 'still there?', 'idle', e);
  assert.ok(items.some((i) => i.kind === 'note' && i.text === 'Codex no longer has this conversation’s history, so it’s starting fresh from here.'));
  assert.equal(last(items, 'agent').text, 'You said **still there?**');
  await e.close();
  engine = await make();
});

test('without Claude Code, new conversations are with ChatGPT', { skip }, async () => {
  const e = await make({ dir: tempDir('data'), command: undefined, env: { ...env, PATH: bare() } });
  await e.catchUp();
  const health = await e.health();
  assert.ok(!health.claude && /^\d+\.\d+/.test(health.chatgpt!.version), JSON.stringify(health));
  const c = await e.create(tempDir('proj'));
  assert.match(c.model, /^chatgpt\/gpt-/);
  assert.equal(last(await say(c.id, 'hi', 'idle', e), 'agent').text, 'You said **hi**');
});
