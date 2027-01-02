// ChatGPT in the real interface, in a real browser, talking to the real Codex.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { Browser, Page } from 'playwright';
import { serve } from '../scripts/browser.ts';
import { claudePath, mockEnv, tempDir } from './support/claude-env.ts';
import { startMock } from './support/mock-anthropic.mjs';
import { codexPath, patch, runFreely, startOpenAI, useMock, words } from './support/mock-openai.mjs';
import { makeProject } from './support/scenario.mjs';

const chromium = await import('playwright').then((p) => p.chromium, () => null);
const built = existsSync(new URL('../dist/ui/index.js', import.meta.url));
const skip = !claudePath ? 'Claude Code is not installed' : !codexPath ? 'Codex is not installed' : !chromium ? 'Playwright is not installed' : !built ? 'Run npm run build first' : false;

let app: Awaited<ReturnType<typeof serve>>, claude: Awaited<ReturnType<typeof startMock>>, openai: Awaited<ReturnType<typeof startOpenAI>>;
let browser: Browser, page: Page, project: string, signedOut = false;
const problems: string[] = [];

before(async () => {
  if (skip) return;
  project = makeProject(tempDir('ui'));
  claude = await startMock(() => [{ type: 'text', text: 'You’re welcome.' }], { delay: 1, title: () => 'Saving on phones' });
  openai = await startOpenAI((_body: unknown, text: string, outputs: string[]) => {
    if (signedOut) return { status: 401, body: { error: { message: 'Signed out' } } };
    if (!text.includes('save button')) return [words('Anything else?')];
    return [
      [patch("*** Update File: save.js\n@@\n-button.addEventListener('mousedown', () => {\n+button.addEventListener('click', () => {")],
      [runFreely('echo tested > tested.txt', 'May I run the tests?')],
    ][outputs.length] ?? [words('Fixed by ChatGPT.')];
  }, { title: () => 'Saving on phones' });
  // Nothing here may start a real sign-in.
  const bin = tempDir('bin'), fake = path.join(bin, 'codex'), env = useMock(mockEnv(claude.url), openai.url);
  writeFileSync(fake, '#!/bin/sh\necho "pretending to $1"\n');
  chmodSync(fake, 0o755);
  app = await serve({ dir: tempDir('data'), env: { ...env, PATH: `${bin}:${env.PATH}` }, command: claudePath!, codex: codexPath!, pick: () => project });
  browser = await chromium!.launch({ executablePath: process.env.CHROME || undefined });
  page = await browser.newPage({ viewport: { width: 1320, height: 840 } });
  page.setDefaultTimeout(15_000);
  page.on('pageerror', (e) => problems.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
  await page.goto(app.url);
});
after(async () => { await browser?.close(); await app?.close(); claude?.close(); openai?.close(); });

const button = (name: string | RegExp) => page.getByRole('button', { name, exact: true });
const say = async (text: string) => { await page.getByRole('textbox', { name: 'Message' }).fill(text); await page.keyboard.press('Enter'); };
const allow = (what: string) => page.getByRole('region', { name: what }).getByRole('button', { name: 'Allow', exact: true }).click(); // The one before may still be folding away.
const note = (text: string) => page.locator('.note', { hasText: text });
const choices = () => page.getByRole('menuitemradio').locator('b').allTextContents();

test('the Model menu has a side for each, and choosing ChatGPT changes what it says', { skip }, async () => {
  await page.getByRole('heading', { name: 'Message Claude or ChatGPT like you’d message a friend' }).waitFor();
  await button('Choose a folder').click();
  await page.getByText('Your messages go to Claude Code').waitFor();
  await button('Model').click();
  await button('ChatGPT').waitFor(); // Once Codex has said which there are.
  const claudes = await choices();
  assert.ok(claudes.length > 1 && !claudes.some((n) => n.startsWith('GPT')));
  await page.getByRole('menuitemcheckbox', { name: /Start before you send/ }).waitFor();
  await page.locator('.menu').evaluate((m) => Promise.all(m.getAnimations().map((a) => a.finished))); // It has finished growing.
  const where = await button('ChatGPT').boundingBox();
  await button('ChatGPT').click();
  const gpts = await choices();
  assert.ok(gpts.length > 1 && gpts.every((n) => n.startsWith('GPT')), gpts.join());
  assert.equal(await page.getByRole('menuitemcheckbox').count(), 0, 'only Claude can start early');
  assert.deepEqual(await button('ChatGPT').boundingBox(), where, 'the two buttons stay where they are');
  // The same from the keyboard.
  await page.keyboard.press('ArrowLeft');
  assert.deepEqual(await choices(), claudes);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await page.getByText('Your messages go to ChatGPT').waitFor();
  assert.equal(await page.getByRole('textbox', { name: 'Message' }).getAttribute('placeholder'), 'Message ChatGPT');
  assert.equal((await button('Model').textContent())!.trim(), gpts[0]);
  await button('How much ChatGPT can do without asking').click();
  await page.getByText('Looks at any file and plans. Can’t change anything').waitFor();
  await page.keyboard.press('Escape');
  await button('Add files and more').click();
  assert.equal(await page.getByRole('menuitem', { name: 'Slash commands' }).count(), 0);
  await page.keyboard.press('Escape');
});

test('ChatGPT asks with its reason, and Claude can take over afterwards', { skip }, async () => {
  await page.evaluate(async () => { const [c] = await window.parley.engine.list(); await window.parley.engine.setModel(c!.id, 'chatgpt/gpt-5.5'); }); // Its plain tools are the easiest to script.
  await say('The save button does nothing on my phone');
  await page.getByRole('heading', { name: 'Make this edit?' }).waitFor();
  assert.deepEqual(await page.getByRole('region', { name: 'Make this edit?' }).locator('.line code').allTextContents(), ["button.addEventListener('mousedown', () => {", "button.addEventListener('click', () => {"]);
  assert.match(readFileSync(path.join(project, 'save.js'), 'utf8'), /mousedown/);
  await allow('Make this edit?');
  await page.getByRole('heading', { name: 'Run this command?' }).waitFor();
  await page.getByText('“May I run the tests?”').waitFor();
  assert.match(readFileSync(path.join(project, 'save.js'), 'utf8'), /'click'/);
  assert.match((await page.locator('.step-label').allTextContents()).join(), /Run a command/, 'it hasn’t run yet');
  assert.equal(existsSync(path.join(project, 'tested.txt')), false);
  await allow('Run this command?');
  await page.getByRole('log').getByText('Fixed by ChatGPT.').waitFor();
  await page.getByText('Edited 1 file and ran 1 command').waitFor();
  assert.ok(existsSync(path.join(project, 'tested.txt')));

  await button('Model').click();
  await button('Claude').click();
  await page.getByRole('menuitemradio').first().click();
  await say('thanks');
  await note('Claude takes over from here. It was given a written copy of what it missed, so Anthropic has that now too.').waitFor();
  assert.match(JSON.stringify(claude.requests.at(-1)!.messages), /another assistant, ChatGPT.*Fixed by ChatGPT/s);
  assert.equal(await page.getByRole('textbox', { name: 'Message' }).getAttribute('placeholder'), 'Message Claude');
});

test('if ChatGPT is signed out, the button signs in to the right one', { skip }, async () => {
  signedOut = true;
  await button('Send').waitFor(); // Claude is done.
  await page.evaluate(async () => { const [c] = await window.parley.engine.list(); await window.parley.engine.setModel(c!.id, 'chatgpt/gpt-5.5'); });
  await say('one more thing');
  await note('ChatGPT isn’t signed in.').waitFor();
  await button('Sign in').click();
  await page.locator('.shell').getByText('pretending to login').waitFor();
  assert.deepEqual(problems, []);
});
