// End to end: Parley's engine ↔ the real Claude Code CLI ↔ a scripted API.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { ParleyEngine } from '../src/core/engine.ts';
import { BLACK, FOLDER, type Item, type Status, WHITE } from '../src/shared/types.ts';
import { claudePath, mockEnv, tempDir } from './support/claude-env.ts';
import { startMock } from './support/mock-anthropic.mjs';

const skip = claudePath ? false : 'Claude Code is not installed';
let mock: Awaited<ReturnType<typeof startMock>>;
let engine: ParleyEngine;
let env: NodeJS.ProcessEnv;
const dir = tempDir('data');
let n = 0;
const tool = (name: string, input: object) => [{ type: 'tool_use', id: `toolu_${++n}`, name, input }];

before(async () => {
  mock = await startMock((body: unknown, text: string, results: { content: unknown }[]) => {
    const said = JSON.stringify((body as { messages: unknown }).messages), made = /make a plan, then ([^\s"\\]+)/.exec(said); // It writes the plan to the file it's told about, and then asks you about it.
    if (made) return [
      tool('Write', { file_path: /\/[^\s"\\]+\.claude\/plans\/[^\s"\\]+\.md/.exec(said)?.[0], content: '1. Make a file.\n' }),
      tool('ExitPlanMode', {}), tool('Bash', { command: `touch ${made[1]}`, description: 'Make a file' }),
    ][said.split('"type":"tool_result"').length - 1] ?? [{ type: 'text', text: 'Made it.' }];
    if (results.length) return [{ type: 'text', text: `Got: ${JSON.stringify(results[0]!.content).slice(0, 200)}` }];
    const write = /write (\S+)/.exec(text);
    if (write) return [{ type: 'text', text: 'Writing it now.' }, ...tool('Write', { file_path: write[1], content: 'made by the agent\n' })];
    const look = /look inside (\S+)/.exec(text);
    if (look) return tool('Read', { file_path: look[1] });
    const remove = /remove (\S+)/.exec(text);
    if (remove) return tool('Bash', { command: `rm -rf ${remove[1]}`, description: 'Remove it' });
    if (text.includes('run a command')) return tool('Bash', { command: 'touch ran.txt', description: 'Make a file' });
    if (text.includes('which database')) return tool('AskUserQuestion', { questions: [{ question: 'Which database?', header: 'Database', multiSelect: false, options: [{ label: 'SQLite', description: 'One file' }, { label: 'Postgres', description: 'A server' }] }] });
    if (text.includes('talk for ages')) return [{ type: 'text', text: 'blah '.repeat(4000) }];
    return [{ type: 'text', text: `You said **${text.split('\n').at(-1)}**` }];
  }, { delay: 1, title: (text: string) => (/walrus/.test(text) ? 'Walrus facts' : /hello there/.test(text) ? 'Friendly greeting' : /trading/.test(text) ? 'Steam game cards Next.js project' : 'A named conversation') });
  env = mockEnv(mock.url);
  engine = make();
  await engine.load();
});
after(async () => { await engine.close(); mock.close(); });

const make = () => new ParleyEngine({ dir, env, trash: async () => {}, command: claudePath!, spawnPty: () => { throw new Error('unused'); } });

function until(id: string, status: Status, of = engine): Promise<void> {
  return new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(new Error(`Never became ${status}`)), 20_000);
    let started = false; // A conversation is idle before its turn as well as after.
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
const last = <K extends Item['kind']>(items: Item[], kind: K) => items.findLast((i): i is Extract<Item, { kind: K }> => i.kind === kind)!;

test('a message gets a streamed reply, and the streamed text matches the final text', { skip }, async () => {
  const c = await engine.create(tempDir('proj'));
  const streamed = new Map<string, string>();
  const off = engine.onEvent((e) => {
    if (e.type === 'item' && e.item.kind === 'agent' && e.item.streaming) streamed.set(e.item.id, e.item.text);
    if (e.type === 'delta') streamed.set(e.itemId, streamed.get(e.itemId)! + e.text);
  });
  const items = await say(c.id, 'hello there, this is a test');
  off();
  const reply = last(items, 'agent');
  assert.equal(reply.text, 'You said **hello there, this is a test**');
  assert.equal(streamed.get(reply.id), reply.text);
  assert.equal(items.filter((i) => i.kind === 'agent').length, 1);
});

test('a file write waits for approval, then happens', { skip }, async () => {
  const cwd = tempDir('proj');
  const file = path.join(cwd, 'new.txt');
  const c = await engine.create(cwd);
  let items = await say(c.id, `write ${file}`, 'needs-you');
  const ask = last(items, 'ask');
  assert.deepEqual([ask.label, ask.detail, ask.always, ask.edit?.after], ['Write this file?', 'new.txt', 'Allow all edits', 'made by the agent\n']);
  assert.ok(!existsSync(file));
  const done = until(c.id, 'idle');
  await engine.answer(c.id, ask.id, { type: 'allow' });
  await done;
  items = await engine.items(c.id);
  assert.equal(readFileSync(file, 'utf8'), 'made by the agent\n');
  assert.equal(last(items, 'tool').state, 'done');
});

test('saying no means it does not run, and the reason reaches the agent', { skip }, async () => {
  const cwd = tempDir('proj');
  const c = await engine.create(cwd);
  const ask = last(await say(c.id, 'run a command', 'needs-you'), 'ask');
  const done = until(c.id, 'idle');
  await engine.answer(c.id, ask.id, { type: 'deny', reason: 'use make instead' });
  await done;
  const items = await engine.items(c.id);
  assert.ok(!existsSync(path.join(cwd, 'ran.txt')));
  assert.equal(last(items, 'tool').state, 'stopped');
  assert.match(last(items, 'agent').text, /use make instead/);
});

/** An engine whose Claude Code has these settings. */
async function withSettings(settings: object, env = mockEnv(mock.url), dir = tempDir('data')): Promise<ParleyEngine> {
  const folder = path.join(env.HOME!, '.claude');
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, 'settings.json'), JSON.stringify(settings));
  const other = new ParleyEngine({ dir, env, trash: async () => {}, command: claudePath!, spawnPty: () => { throw new Error('unused'); } });
  await other.load();
  return other;
}
const mode = async (id: string, of = engine) => (await of.list()).find((x) => x.id === id)!.trust;

test('allowing everything runs commands and changes files anywhere without asking, in that conversation only', { skip }, async () => {
  const [cwd, elsewhere] = [tempDir('proj'), tempDir('elsewhere')];
  const c = await engine.create(cwd);
  assert.equal(await mode(c.id), 'ask');
  await engine.setTrust(c.id, 'anything');
  await say(c.id, 'run a command');
  await say(c.id, `write ${path.join(elsewhere, 'far.txt')}`);
  const items = await say(c.id, `write ${path.join(cwd, '.git/config')}`);
  assert.ok([path.join(cwd, 'ran.txt'), path.join(elsewhere, 'far.txt'), path.join(cwd, '.git/config')].every((f) => existsSync(f)));
  assert.ok(items.every((i) => i.kind !== 'ask'));
  assert.equal(last(items, 'user').trust, 'anything');

  // It still has to ask about a question, and before it deletes the whole project.
  const asked = await say(c.id, 'which database', 'needs-you');
  const answered = until(c.id, 'idle');
  await engine.answer(c.id, last(asked, 'question').id, { type: 'answers', answers: { 'Which database?': 'SQLite' } });
  await answered;
  const danger = last(await say(c.id, `remove ${cwd}`, 'needs-you'), 'ask');
  const kept = until(c.id, 'idle');
  await engine.answer(c.id, danger.id, { type: 'deny' });
  await kept;
  assert.ok(existsSync(path.join(cwd, 'ran.txt')));

  // The next conversation asks first, and so does this one when you go back. Each was started so that it could have been allowed everything.
  for (const [id, trust] of [[(await engine.create(tempDir('proj'))).id, 'ask'], [c.id, 'ask'], [c.id, 'edits'], [c.id, 'plan']] as const) {
    await engine.setTrust(id, trust);
    const ask = last(await say(id, `write ${path.join(elsewhere, `${trust}.txt`)}`, 'needs-you'), 'ask');
    const done = until(id, 'idle');
    await engine.answer(id, ask.id, { type: 'deny' });
    await done;
  }
  assert.ok(['ask', 'edits', 'plan'].every((trust) => !existsSync(path.join(elsewhere, `${trust}.txt`))));
});

test('allowing everything while it waits for you lets it go ahead, unless it would have asked anyway', { skip }, async () => {
  const cwd = tempDir('proj');
  const c = await engine.create(cwd);
  const ask = last(await say(c.id, 'run a command', 'needs-you'), 'ask');
  const done = until(c.id, 'idle');
  await engine.setTrust(c.id, 'anything');
  await done;
  assert.ok(existsSync(path.join(cwd, 'ran.txt')));
  assert.equal((await engine.items(c.id)).find((i) => i.id === ask.id && i.kind === 'ask' && i.state === 'allowed')?.id, ask.id);

  await Promise.all([`remove ${cwd}`, 'which database'].map(async (message) => {
    const { id } = await engine.create(cwd);
    await say(id, message, 'needs-you');
    await engine.setTrust(id, 'anything');
    await new Promise((r) => setTimeout(r, 400));
    assert.equal((await engine.list()).find((x) => x.id === id)!.status, 'needs-you', message);
    const stopped = until(id, 'idle');
    await engine.stop(id);
    await stopped;
  }));
  assert.ok(existsSync(path.join(cwd, 'ran.txt')));
});

test('a plan made after allowing everything changes nothing until you approve it', { skip }, async () => {
  const cwd = tempDir('proj'), file = path.join(cwd, 'planned.txt');
  const c = await engine.create(cwd);
  await engine.setTrust(c.id, 'anything');
  await say(c.id, 'hello');
  await engine.setTrust(c.id, 'plan');
  const plan = last(await say(c.id, `make a plan, then ${file}`, 'needs-you'), 'plan');
  assert.match(plan.plan, /Make a file/);
  assert.ok(!existsSync(file));
  const next = until(c.id, 'idle');
  await engine.answer(c.id, plan.id, { type: 'allow' });
  await next;
  assert.ok(existsSync(file));
  assert.equal(await mode(c.id), 'anything', 'then it goes back to what you’d chosen before the plan');
});

test('if your settings turn that off, Parley says so and keeps asking; your own rules count either way', { skip }, async () => {
  const home = mockEnv(mock.url), data = tempDir('data');
  const before = await withSettings({}, home, data);
  const b = await before.create(tempDir('proj'));
  await before.setTrust(b.id, 'anything');
  await before.close();
  const other = await withSettings({ permissions: { disableBypassPermissionsMode: 'disable' } }, home, data);
  const a = await other.create(tempDir('proj'));
  await say(a.id, 'hello', 'idle', other);
  await other.setTrust(a.id, 'edits');
  await assert.rejects(other.setTrust(a.id, 'anything'), /settings don’t let it/);
  assert.equal(await mode(a.id, other), 'edits', 'it goes back to what it was');
  // You may have chosen it before you changed your settings. Then you hear about it in the conversation.
  assert.equal(await mode(b.id, other), 'anything');
  const items = await say(b.id, 'run a command', 'needs-you', other);
  assert.match(last(items, 'note').text, /settings don’t let it/);
  assert.equal(await mode(b.id, other), 'ask');
  await other.close();

  const ruled = await withSettings({ permissions: { deny: ['Bash(touch:*)'], ask: ['Write'] } });
  const c = await ruled.create(tempDir('proj'));
  await ruled.setTrust(c.id, 'anything');
  await say(c.id, 'run a command', 'idle', ruled);
  assert.ok(!existsSync(path.join(c.cwd, 'ran.txt')), 'denied');
  await say(c.id, `write ${path.join(c.cwd, 'asked.txt')}`, 'needs-you', ruled);
  await ruled.close();
});

test('"always" for edits moves the conversation to auto-accept', { skip }, async () => {
  const cwd = tempDir('proj');
  const c = await engine.create(cwd);
  const ask = last(await say(c.id, `write ${path.join(cwd, 'one.txt')}`, 'needs-you'), 'ask');
  const done = until(c.id, 'idle');
  await engine.answer(c.id, ask.id, { type: 'always' });
  await done;
  assert.equal((await engine.list()).find((x) => x.id === c.id)!.trust, 'edits');
  await say(c.id, `write ${path.join(cwd, 'two.txt')}`);
  assert.ok(existsSync(path.join(cwd, 'two.txt')));
});

test('questions are answered with a choice', { skip }, async () => {
  const c = await engine.create(tempDir('proj'));
  const q = last(await say(c.id, 'which database', 'needs-you'), 'question');
  assert.equal(q.questions[0]!.options.length, 2);
  const done = until(c.id, 'idle');
  await engine.answer(c.id, q.id, { type: 'answers', answers: { 'Which database?': 'Postgres' } });
  await done;
  assert.match(last(await engine.items(c.id), 'agent').text, /Postgres/);
});

test('stop works mid-reply and while waiting, and leaves nothing spinning', { skip }, async () => {
  const c = await engine.create(tempDir('proj'));
  const streaming = new Promise<void>((ok) => { const off = engine.onEvent((e) => { if (e.type === 'delta' && e.conversationId === c.id) { off(); ok(); } }); });
  await engine.send(c.id, 'talk for ages', []);
  await streaming;
  let idle = until(c.id, 'idle');
  await engine.stop(c.id);
  await idle;
  assert.equal(last(await engine.items(c.id), 'note').text, 'Stopped');
  await say(c.id, 'run a command', 'needs-you');
  idle = until(c.id, 'idle');
  await engine.stop(c.id);
  await idle;
  for (const i of await engine.items(c.id)) {
    if (i.kind === 'ask') assert.equal(i.state, 'cancelled');
    if (i.kind === 'tool') assert.equal(i.state, 'stopped');
    if (i.kind === 'agent') assert.ok(!i.streaming);
  }
});

test('conversations survive a restart, with the agent’s memory intact', { skip }, async () => {
  const c = await engine.create(tempDir('proj'));
  await say(c.id, 'remember the word pineapple');
  await engine.close();
  engine = make();
  await engine.load();
  assert.equal(last(await engine.items(c.id), 'user').text, 'remember the word pineapple');
  await say(c.id, 'second message');
  assert.match(JSON.stringify(mock.requests.at(-1)!.messages), /pineapple/);
});

test('a project has one color, no other has the same, and it is kept', { skip }, async () => {
  const [one, two] = [tempDir('proj'), tempDir('proj')];
  const mine = [await engine.create(one), await engine.create(two), await engine.create(one)];
  const colors = async () => { const all = await engine.list(); return mine.map((c) => all.find((x) => x.id === c.id)!.color); };
  const apart = async () => { const all = await engine.list(); assert.equal(new Set(all.map((c) => c.color)).size, new Set(all.map((c) => c.cwd)).size); };
  const before = await colors();
  assert.equal(before[0], before[2]);
  await apart();
  type Saved = { id: string; color?: number; updatedAt: number };
  const restart = async (edit = (saved: Saved[]) => saved) => {
    await engine.close();
    const index = path.join(dir, 'conversations.json');
    writeFileSync(index, JSON.stringify(edit(JSON.parse(readFileSync(index, 'utf8')))));
    engine = make();
    await engine.load();
  };
  await restart();
  assert.deepEqual(await colors(), before);
  // From before colors were saved.
  await restart((saved) => saved.map(({ color, ...rest }) => (rest.id === mine[0]!.id ? { ...rest, color: color! } : rest)));
  const given = await colors();
  assert.deepEqual([given[0], given[2]], [before[0], before[0]]);
  await apart();
  // From when each conversation had its own: the project keeps the latest one's.
  await restart((saved) => saved.map((c) => (c.id === mine[0]!.id ? { ...c, color: 0.111 } : c.id === mine[2]!.id ? { ...c, color: 0.222, updatedAt: Date.now() + 1000 } : c)));
  const joined = await colors();
  assert.deepEqual(joined, [0.222, given[1], 0.222]);
  await restart();
  assert.deepEqual(await colors(), joined, 'and those are saved too');
});

test('choosing a color changes the whole project and nothing else, and it is kept', { skip }, async () => {
  const [one, two] = [tempDir('proj'), tempDir('proj')];
  const mine = [await engine.create(one), await engine.create(two), await engine.create(one)];
  const colors = async () => { const all = await engine.list(); return mine.map((c) => all.find((x) => x.id === c.id)!.color); };
  const [, other] = await colors();
  const order = (await engine.list()).map((c) => c.updatedAt);
  await engine.setColor(mine[0]!.id, 0.75);
  assert.deepEqual(await colors(), [0.75, other, 0.75]);
  assert.deepEqual((await engine.list()).map((c) => c.updatedAt), order, 'and the list stays in the same order');
  for (const only of [BLACK, WHITE]) { await engine.setColor(mine[1]!.id, only); assert.deepEqual(await colors(), [0.75, only, 0.75]); }
  for (const wrong of [-0.5, -3, 1, NaN, '0.5' as unknown as number, '-1' as unknown as number]) await assert.rejects(engine.setColor(mine[0]!.id, wrong), /one of the colors/);
  await engine.close();
  engine = make();
  await engine.load();
  assert.deepEqual(await colors(), [0.75, WHITE, 0.75]);
  assert.equal((await engine.create(one)).color, 0.75, 'a new conversation there has it too');
  assert.equal((await engine.create(two)).color, WHITE);
});

test('if the agent has lost the session, it starts fresh and still answers', { skip }, async () => {
  const c = await engine.create(tempDir('proj'));
  await say(c.id, 'first');
  await engine.close();
  const index = path.join(dir, 'conversations.json');
  writeFileSync(index, readFileSync(index, 'utf8').replace((await engine.list()).find((x) => x.id === c.id)!.sessionId!, '11111111-1111-4111-8111-111111111111'));
  engine = make();
  await engine.load();
  const items = await say(c.id, 'are you there');
  assert.match(last(items, 'agent').text, /are you there/);
  assert.ok(items.some((i) => i.kind === 'note' && /starting fresh/.test(i.text)));
});

/** The Claude Code processes this engine has started that are still going, by the folder they work in. */
const running = (of: ParleyEngine, cwds: string[]): string[] => {
  const agents = [...(of as unknown as { threads: Map<string, { info: { cwd: string }; agent?: { alive: boolean } }> }).threads.values()];
  return cwds.filter((cwd) => agents.some((t) => t.info.cwd === cwd && t.agent?.alive));
};

test('Claude Code is started before you send, once, and for one waiting conversation at a time', { skip }, async () => {
  const [a, b] = [tempDir('proj'), tempDir('proj')];
  const first = await engine.create(a);
  await engine.getReady(first.id);
  assert.deepEqual(running(engine, [a, b]), [a], 'a new conversation is ready for its first message');
  const second = await engine.create(b);
  await engine.getReady(second.id);
  assert.deepEqual(running(engine, [a, b]), [b], 'the one nobody wrote in is closed again');
  const before = mock.requests.length;
  assert.equal(last(await say(second.id, 'hello early bird'), 'agent').text, 'You said **hello early bird**');
  assert.equal(mock.requests.length, before + 1, 'being ready sends nothing by itself');
  await engine.getReady(first.id);
  assert.deepEqual(running(engine, [a, b]), [a, b], 'one you’ve talked to stays, and doesn’t count');
  // Coming back to one that was closed carries on where it left off.
  await say(first.id, 'the word is rhubarb');
  await engine.close();
  engine = make();
  await engine.load();
  assert.deepEqual(running(engine, [a, b]), [], 'opening Parley starts nothing');
  await engine.getReady(first.id);
  await say(first.id, 'what was the word');
  assert.match(JSON.stringify(mock.requests.at(-1)!.messages), /rhubarb/);
});

test('what you choose after it has started early still counts for the first message', { skip }, async () => {
  const cwd = tempDir('proj');
  const c = await engine.create(cwd);
  await engine.getReady(c.id);
  await engine.setTrust(c.id, 'edits');
  await engine.setEffort(c.id, 'low');
  await say(c.id, `write ${path.join(cwd, 'early.txt')}`); // It would need you first if it still asked.
  assert.ok(existsSync(path.join(cwd, 'early.txt')));
  assert.equal((mock.requests.at(-1) as unknown as { output_config?: { effort: string } }).output_config?.effort, 'low');
});

test('if starting early doesn’t work out it says nothing, and sending still does the right thing', { skip }, async () => {
  const c = await engine.create(tempDir('proj'));
  await say(c.id, 'before it was lost');
  await engine.close();
  const index = path.join(dir, 'conversations.json');
  writeFileSync(index, readFileSync(index, 'utf8').replace((await engine.list()).find((x) => x.id === c.id)!.sessionId!, '22222222-2222-4222-8222-222222222222'));
  engine = make();
  await engine.load();
  const had = (await engine.items(c.id)).length;
  await engine.getReady(c.id);
  await new Promise((r) => setTimeout(r, 1500)); // Long enough for it to find out that the session is gone.
  const now = (await engine.list()).find((x) => x.id === c.id)!;
  assert.deepEqual([(await engine.items(c.id)).length, now.status], [had, 'idle']);
  const items = await say(c.id, 'are you there');
  assert.equal(last(items, 'agent').text, 'You said **are you there**');
  assert.ok(items.some((i) => i.kind === 'note' && /starting fresh/.test(i.text)));
  assert.equal(items.filter((i) => i.kind === 'user').length, 2, 'nothing is sent twice');

  const gone = tempDir('proj');
  const moved = await engine.create(gone);
  await engine.getReady(moved.id);
  await engine.getReady((await engine.create(tempDir('proj'))).id); // Takes its place.
  rmSync(gone, { recursive: true });
  await engine.getReady(moved.id);
  assert.equal((await engine.items(moved.id)).length, 0);
  await engine.send(moved.id, 'hi', []);
  assert.match(last(await engine.items(moved.id), 'note').text, /has moved or been deleted/);
});

test('quitting while Claude Code is still being started leaves nothing running', { skip }, async () => {
  const other = new ParleyEngine({ dir: tempDir('data'), env, trash: async () => {}, command: claudePath!, spawnPty: () => { throw new Error('unused'); } });
  await other.load();
  const [a, b] = [tempDir('proj'), tempDir('proj')];
  await other.remove((await other.create(a)).id);
  const c = await other.create(b);
  const starting = other.getReady(c.id);
  await other.close();
  await starting;
  assert.deepEqual(running(other, [a, b]), []);
});

test('images reach the model; other files are passed by path', { skip }, async () => {
  const c = await engine.create(tempDir('proj'));
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const done = until(c.id, 'idle');
  await engine.send(c.id, 'look', [{ name: 'shot.png', mime: 'image/png', data: png }, { name: 'notes.txt', mime: 'text/plain', data: Buffer.from('hi').toString('base64') }]);
  await done;
  const sent = JSON.stringify(mock.requests.at(-1)!.messages);
  assert.match(sent, /"type":"image"/);
  assert.match(sent, /notes\.txt/);
});

test('a folder you add can be read from then on without asking, but writing there still asks', { skip }, async () => {
  const c = await engine.create(tempDir('proj'));
  const folder = tempDir('shared');
  const file = path.join(folder, 'fruit.txt');
  writeFileSync(file, 'pineapple\n');
  const refuse = async (items: Item[]) => { const done = until(c.id, 'idle'); await engine.answer(c.id, last(items, 'ask').id, { type: 'deny' }); await done; };
  const restart = async () => { await engine.close(); engine = make(); await engine.load(); };
  // Going idle without needing you first means it never asked.
  const reads = async () => assert.match(last(await say(c.id, `look inside ${file}`), 'agent').text, /pineapple/);

  await refuse(await say(c.id, `look inside ${file}`, 'needs-you'));
  const done = until(c.id, 'idle');
  await engine.send(c.id, `look inside ${file}`, [{ name: 'shared', mime: FOLDER, path: folder }]);
  await done;
  const items = await engine.items(c.id);
  assert.match(last(items, 'agent').text, /pineapple/);
  assert.deepEqual(last(items, 'user').attachments, [{ name: 'shared', path: folder, mime: FOLDER }]);
  assert.match(JSON.stringify(mock.requests.at(-1)!.messages), /Attached folders:/);

  await engine.setEffort(c.id, 'high'); // Sent the same way, so it mustn't undo it.
  await reads();
  await refuse(await say(c.id, `write ${path.join(folder, 'new.txt')}`, 'needs-you'));
  await restart();
  await reads();
  rmSync(folder, { recursive: true });
  await restart();
  assert.match(last(await say(c.id, 'still there?'), 'agent').text, /still there\?/);
});

test('effort can change mid-conversation, reaches the model, and survives a restart', { skip }, async () => {
  const sent = () => (mock.requests.at(-1) as { output_config?: { effort?: string } }).output_config?.effort;
  const c = await engine.create(tempDir('proj'));
  await say(c.id, 'one');
  const usual = sent();
  await engine.setEffort(c.id, 'max');
  await say(c.id, 'two');
  assert.equal(sent(), 'max');
  await engine.close();
  engine = make();
  await engine.load();
  assert.ok((await engine.agentInfo()).models.length, 'menus are ready before Claude Code starts');
  await say(c.id, 'three');
  assert.equal(sent(), 'max');
  await engine.setEffort(c.id, 'default');
  await say(c.id, 'four');
  assert.equal(sent(), usual);
});

const titled = (id: string, title: string) => new Promise<void>((ok, fail) => {
  const timer = setTimeout(() => fail(new Error(`Never named ${title}`)), 15_000);
  const check = async () => { if ((await engine.list()).find((x) => x.id === id)!.title === title) { clearTimeout(timer); clearInterval(poll); ok(); } };
  const poll = setInterval(() => void check(), 25);
});

test('conversations are named by what they are about, and renamed as they drift', { skip }, async () => {
  const c = await engine.create(tempDir('proj'));
  await say(c.id, 'hello there, how does this work?');
  await titled(c.id, 'Friendly greeting');
  await say(c.id, 'now tell me about the walrus');
  await say(c.id, 'and more about the walrus');
  await titled(c.id, 'Walrus facts');
});

test('a name you chose is never replaced', { skip }, async () => {
  const c = await engine.create(tempDir('proj'));
  await say(c.id, 'tell me about the walrus');
  await engine.rename(c.id, 'Mine');
  await say(c.id, 'walrus two');
  await say(c.id, 'walrus three');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await engine.list()).find((x) => x.id === c.id)!.title, 'Mine');
});

test('older conversations are named when the app starts', { skip }, async () => {
  const c = await engine.create(tempDir('proj'));
  await say(c.id, 'an old chat about the walrus');
  await titled(c.id, 'Walrus facts');
  await engine.close();
  const index = path.join(dir, 'conversations.json');
  const saved = JSON.parse(readFileSync(index, 'utf8'));
  const old = saved.find((x: { id: string }) => x.id === c.id);
  old.title = 'an old chat about the walrus';
  delete old.namedAt;
  writeFileSync(index, JSON.stringify(saved));
  engine = make();
  await engine.load();
  await engine.catchUp();
  assert.equal((await engine.list()).find((x) => x.id === c.id)!.title, 'Walrus facts');
});

test('names are short enough to fit, also ones from before, but yours stay as you typed them', { skip }, async () => {
  const c = await engine.create(tempDir('proj')), mine = await engine.create(tempDir('proj'));
  await say(c.id, 'help me with trading cards');
  await titled(c.id, 'Steam game cards Next.js');
  const typed = 'Everything about the trading cards site';
  await engine.rename(mine.id, typed);
  await engine.close();
  const index = path.join(dir, 'conversations.json');
  const saved = JSON.parse(readFileSync(index, 'utf8'));
  saved.find((x: { id: string }) => x.id === c.id).title = 'Greeting and session start';
  writeFileSync(index, JSON.stringify(saved));
  engine = make();
  await engine.load();
  const names = new Map((await engine.list()).map((x) => [x.id, x.title]));
  assert.equal(names.get(c.id), 'Greeting and session');
  assert.equal(names.get(mine.id), typed);
});

test('menus are filled at launch even if nothing was saved and nothing has been said', { skip }, async () => {
  const fresh = new ParleyEngine({ dir: tempDir('data'), env, trash: async () => {}, command: claudePath!, spawnPty: () => { throw new Error('unused'); } });
  await fresh.load();
  await fresh.catchUp();
  const { models } = await fresh.agentInfo();
  assert.ok(models.some((m) => m.efforts.length > 1));
  await fresh.close();
});

test('being signed out offers a way to sign in', { skip }, async () => {
  const signedOut = new ParleyEngine({ dir: tempDir('data'), env: { ...env, HOME: tempDir('home'), ANTHROPIC_API_KEY: undefined }, trash: async () => {}, command: claudePath!, spawnPty: () => { throw new Error('unused'); } });
  await signedOut.load();
  const c = await signedOut.create(tempDir('proj'));
  const items = await say(c.id, 'hi', 'idle', signedOut);
  assert.equal(last(items, 'note').action, 'sign-in');
  assert.ok(!items.some((i) => i.kind === 'agent'));
  await signedOut.close();
});
