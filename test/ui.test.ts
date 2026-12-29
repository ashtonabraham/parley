// The real interface, in a real browser, talking to the real CLI.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import type { Browser, Locator, Page } from 'playwright';
import { serve } from '../scripts/browser.ts';
import { claudePath, mockEnv, tempDir } from './support/claude-env.ts';
import { startMock } from './support/mock-anthropic.mjs';
import { agent, makeProject, title } from './support/scenario.mjs';

const chromium = await import('playwright').then((p) => p.chromium, () => null);
const built = existsSync(new URL('../dist/ui/index.js', import.meta.url));
const skip = !claudePath ? 'Claude Code is not installed' : !chromium ? 'Playwright is not installed' : !built ? 'Run npm run build first' : false;
const shots = process.env.SHOTS;

let app: Awaited<ReturnType<typeof serve>>;
let mock: Awaited<ReturnType<typeof startMock>>;
let browser: Browser;
let page: Page;
let project: string;
let shared: string;
let elsewhere: string | undefined; // Another project, to choose next.
const problems: string[] = [];

before(async () => {
  if (skip) return;
  project = makeProject(tempDir('ui'));
  shared = tempDir('shared');
  mock = await startMock(agent(project), { delay: 3, title });
  app = await serve({ dir: tempDir('data'), env: mockEnv(mock.url), command: claudePath!, pick: (purpose) => (purpose === 'add' ? shared : elsewhere ?? project) });
  browser = await chromium!.launch({ executablePath: process.env.CHROME || undefined });
  page = await browser.newPage({ viewport: { width: 1320, height: 840 }, deviceScaleFactor: shots ? 2 : 1 });
  page.on('pageerror', (e) => problems.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
  await page.goto(app.url);
});
// A failure on GitHub's machine may not happen on yours, so say what was there to see. Then tidy up, so one failure doesn't cause the next.
afterEach(async (t) => {
  if (skip || !('passed' in t) || t.passed) return;
  console.log('On screen when it failed:', JSON.stringify(await page.evaluate(() => ({
    keyboard: document.activeElement?.id || document.activeElement?.className || document.activeElement?.tagName,
    panels: [...document.querySelectorAll('.panels [aria-pressed=true]')].map((b) => b.getAttribute('aria-label')),
    terminals: [...document.querySelectorAll('.shell')].map((e) => [...e.querySelectorAll('.xterm-rows > div')].map((r) => r.textContent!.trimEnd()).filter(Boolean).slice(-12)),
  }))));
  await page.reload();
});
after(async () => { await browser?.close(); await app?.close(); mock?.close(); });

const shot = async (name: string) => {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  for (const scheme of ['light', 'dark'] as const) { await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' }); await page.waitForTimeout(80); await page.screenshot({ path: path.join(shots, `${name}-${scheme}.png`) }); }
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: null });
};
const say = async (text: string) => { await page.getByRole('textbox', { name: 'Message' }).fill(text); await page.keyboard.press('Enter'); };
const thread = () => page.getByRole('log');
const idle = () => page.waitForFunction(() => document.querySelector('.thread-wrap [role=status]')!.textContent === '' || /Finished|Stopped/.test(document.querySelector('.thread-wrap [role=status]')!.textContent!));

test('starting: pick a folder', { skip }, async () => {
  await page.getByRole('heading', { name: /like you’d message a friend/ }).waitFor();
  await shot('1-welcome');
  await page.getByRole('button', { name: 'Choose a folder' }).click();
  await page.getByText('What should we build?').waitFor();
});

test('a whole fix: read, approve an edit, approve a command, get the answer', { skip }, async () => {
  await say('The save button does nothing on my phone. Can you fix it?');
  await page.getByRole('heading', { name: 'Make this edit?' }).waitFor();
  assert.match(readFileSync(path.join(project, 'save.js'), 'utf8'), /mousedown/, 'nothing is written before approval');
  await shot('2-approve-edit');
  await page.getByRole('button', { name: 'Allow', exact: true }).click();
  await page.getByRole('heading', { name: 'Run this command?' }).waitFor();
  assert.match(readFileSync(path.join(project, 'save.js'), 'utf8'), /'click'/);
  await page.keyboard.press('Control+Enter'); // ⌘↩ allows
  await thread().getByText('Fixed, and the tests pass.').waitFor();
  await idle();
  await page.getByRole('button', { name: 'Changes, 1 file' }).waitFor();
  await page.locator('.row b', { hasText: 'Saving on phones' }).waitFor();
});

test('reviewing: comment on a line, mark as reviewed, notice later edits, commit', { skip }, async () => {
  await page.getByRole('button', { name: /^Changes/ }).click();
  const file = page.getByRole('region', { name: 'save.js' });
  await file.getByRole('button', { name: 'Comment on line 8' }).click();
  await page.getByPlaceholder('What should change here?').fill('Bring it back if they remove the recipe');
  await shot('3-review');
  await page.keyboard.press('Enter');
  await page.locator('.tray').getByText('save.js:8').waitFor();
  await page.locator('.tray').getByRole('button', { name: 'Remove comment' }).click();

  await file.getByRole('checkbox', { name: 'Reviewed' }).check();
  await page.getByRole('button', { name: 'Commit 1 file' }).waitFor();
  writeFileSync(path.join(project, 'save.js'), `${readFileSync(path.join(project, 'save.js'), 'utf8')}// later\n`);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await file.getByText('Changed since you reviewed it').waitFor();
  assert.equal(await file.getByRole('checkbox', { name: 'Reviewed' }).isChecked(), false);

  await file.getByRole('checkbox', { name: 'Reviewed' }).check();
  await page.getByRole('textbox', { name: 'Commit message' }).fill('Fix saving on phones');
  await page.getByRole('button', { name: 'Commit 1 file' }).click();
  await page.getByText('No changes since the last commit.').waitFor();
});

test('terminal: a server started there appears in the preview', { skip }, async () => {
  await page.getByRole('button', { name: /^Terminal/ }).click();
  await page.locator('.xterm').click();
  await page.locator('.xterm-rows').getByText(/[$#]/).first().waitFor(); // The first prompt is not lost.
  await page.keyboard.type('PORT=48731 npm run dev\n');
  await page.locator('.panels .live').waitFor();
  await shot('4-terminal');
  await page.getByRole('button', { name: 'Close Changes' }).click();
  await page.getByRole('button', { name: /^Preview/ }).click();
  await page.frameLocator('iframe').getByRole('heading', { name: 'Recipe Box' }).waitFor();
  await page.getByRole('button', { name: 'Phone size' }).click();
  await shot('5-preview');
  // Closing and reopening the panel keeps the session.
  await page.getByRole('button', { name: 'Close Terminal' }).click();
  await page.getByRole('button', { name: /^Terminal/ }).click();
  await page.locator('.xterm-rows').getByText(/Recipe Box is running/).waitFor();
  await page.locator('.xterm').click();
  await page.keyboard.press('Control+c');
  await page.keyboard.press('Control+c'); // Not a shortcut while the terminal has the keyboard.
  await page.locator('.xterm-rows').getByText(/[$#]\s*$/).last().waitFor(); // The server has stopped, and the shell is listening again.
  for (const name of ['Terminal', 'Preview']) await page.getByRole('button', { name: `Close ${name}` }).click();
});

test('several terminals: pick a shell, switch without losing anything, close', { skip }, async () => {
  const panel = page.getByRole('region', { name: 'Terminal', exact: true });
  const tab = (name: string) => panel.getByRole('button', { name, exact: true });
  const screen = page.locator('.shell:not(.behind) .xterm-rows');
  const focused = () => page.locator('.shell:not(.behind) .xterm.focus').waitFor();
  const add = async (shell: RegExp, name: string) => { await tab('New terminal').click(); await page.getByRole('menuitem', { name: shell }).click(); await tab(name).waitFor(); await focused(); };
  await page.getByRole('button', { name: /^Terminal/ }).click();
  await panel.getByRole('heading', { name: 'Terminal' }).waitFor(); // One terminal needs no tabs.
  await focused();
  await page.keyboard.type('echo first-$((40+2))\n');
  await screen.getByText('first-42', { exact: true }).waitFor();

  await tab('New terminal').click();
  assert.deepEqual(await page.getByRole('menuitem').locator('b').allTextContents(), ['bash', 'zsh']);
  await shot('4a-pick-a-shell');
  await page.keyboard.press('Escape');
  await add(/^zsh/, 'zsh');
  assert.equal(await tab('zsh').getAttribute('aria-pressed'), 'true');
  await screen.getByText(/[%$#]/).first().waitFor();
  await page.keyboard.type('echo "in ${ZSH_VERSION:+zsh}${BASH_VERSION:+bash}"\n'); // It has the keyboard already.
  await screen.getByText('in zsh', { exact: true }).waitFor();
  await add(/^bash/, 'bash 2');
  await screen.getByText(/[$#]/).first().waitFor();
  await page.keyboard.type('echo "in ${ZSH_VERSION:+zsh}${BASH_VERSION:+bash}"\n');
  await screen.getByText('in bash', { exact: true }).waitFor();
  await shot('4b-terminals');

  await tab('bash').click();
  await focused();
  await screen.getByText('first-42', { exact: true }).waitFor();
  await page.keyboard.type('echo back-$((40+3))\n');
  await screen.getByText('back-43', { exact: true }).waitFor();

  // Hiding the panel keeps them all, and which one was in front.
  await page.getByRole('button', { name: 'Close Terminal' }).click();
  await page.getByRole('button', { name: /^Terminal/ }).click();
  await screen.getByText('back-43', { exact: true }).waitFor();
  assert.equal(await page.locator('.tab').count(), 3);

  // Leaving a shell closes its tab and moves the keyboard to the next one.
  await tab('zsh').click();
  await focused();
  await page.keyboard.type('exit\n');
  await tab('zsh').waitFor({ state: 'detached' });
  await focused();
  await page.keyboard.type('echo next-$((40+4))\n');
  await screen.getByText('next-44', { exact: true }).waitFor();
  await tab('Close bash 2').click();
  await panel.getByRole('heading', { name: 'Terminal' }).waitFor();
  await screen.getByText('back-43', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Close Terminal' }).click();
});

test('two terminals at once: both on show, stacked or side by side, back to one when half closes', { skip }, async () => {
  const panel = page.getByRole('region', { name: 'Terminal', exact: true });
  const button = (name: string) => panel.getByRole('button', { name, exact: true });
  const half = (which: 'first' | 'second') => page.locator(`.shell.${which}`);
  const add = async (name: string) => { await button('New terminal').click(); await page.getByRole('menuitem', { name: /^bash/ }).click(); await button(name).waitFor(); await page.locator('.shell:not(.behind) .xterm.focus').waitFor(); };
  const typeIn = async (which: 'first' | 'second', word: string) => { await half(which).locator('.xterm.focus').waitFor(); await page.keyboard.type(`echo ${word}-$((40+2))\n`); await half(which).getByText(`${word}-42`, { exact: true }).waitFor(); };
  await page.getByRole('button', { name: /^Terminal/ }).click();
  await page.locator('.shell .xterm.focus').waitFor();
  assert.equal(await button('Show two at once').count(), 0); // Nothing to split yet.
  await add('bash 2');
  await button('Show two at once').click();
  await typeIn('second', 'right');
  await half('first').locator('.xterm').click(); // Clicking into the other half moves you there.
  await typeIn('first', 'left');
  assert.equal(await button('bash').getAttribute('aria-pressed'), 'true');
  await half('second').getByText('right-42', { exact: true }).waitFor();
  await shot('4c-two-at-once');

  const box = async (which: 'first' | 'second') => (await half(which).boundingBox())!;
  const columns = () => half('first').locator('.xterm-rows').evaluate((e) => e.clientWidth);
  let [a, b] = [await box('first'), await box('second')];
  assert.ok(Math.abs(a.x - b.x) < 1 && Math.abs(a.y + a.height - b.y) < 1, 'one above the other in a narrow panel');
  assert.ok(Math.abs(b.y + b.height - 840) < 1, 'together they reach the bottom of the window');
  const narrow = await columns();
  await page.setViewportSize({ width: 1728, height: 900 });
  const edge = (await page.getByRole('separator', { name: 'Resize panels' }).boundingBox())!;
  await page.mouse.move(edge.x + 4, 400);
  await page.mouse.down();
  await page.mouse.move(edge.x - 396, 400, { steps: 4 });
  await page.mouse.up();
  [a, b] = [await box('first'), await box('second')];
  assert.ok(Math.abs(a.y - b.y) < 1 && Math.abs(a.x + a.width - b.x) < 1, 'side by side in a wide one');
  assert.ok(await columns() < narrow, 'the terminal fits its half');
  await shot('4d-side-by-side');
  await page.setViewportSize({ width: 1320, height: 840 });

  // Another terminal takes the half you're in. Closing a half leaves the other with all the space.
  await add('bash 3');
  await typeIn('first', 'third');
  await half('second').getByText('right-42', { exact: true }).waitFor();
  await button('Close bash 3').click();
  await page.locator('.shells:not(.split)').waitFor();
  await page.locator('.shell:not(.behind)').getByText('right-42', { exact: true }).waitFor();
  await button('Close bash 2').click();
  await panel.getByRole('heading', { name: 'Terminal' }).waitFor();
  await page.getByRole('button', { name: 'Close Terminal' }).click();
});

test('questions are answered with one tap', { skip }, async () => {
  await say('How should we keep recipes?');
  await page.getByRole('button', { name: /In the browser/ }).waitFor();
  await shot('6-question');
  await page.getByRole('button', { name: /In the browser/ }).click();
  await page.locator('.mine .bubble', { hasText: 'In the browser' }).waitFor();
  await thread().getByText('nothing to move').waitFor();
  await idle();
});

test('saying no: the file is not written', { skip }, async () => {
  await say('Please add notes');
  await page.getByRole('heading', { name: 'Write this file?' }).waitFor();
  await page.getByRole('button', { name: 'No', exact: true }).click();
  await page.getByPlaceholder(/What should it do instead/).fill('not now');
  await page.keyboard.press('Enter');
  await thread().getByText('I’ll leave that as it is').waitFor();
  assert.ok(!existsSync(path.join(project, 'notes.md')));
  await idle();
});

test('how much Claude can do shows as a badge, leaves your colors alone, and changes what needs asking', { skip }, async () => {
  const colors = () => page.evaluate(() => ['.row.selected .highlight', '.mine .bubble', '.badge.on'].map((s) => { const e = document.querySelector(s); return e && getComputedStyle(e).backgroundColor; }));
  // Picks one, and says what is moving on the globe at the first moment its badge is there.
  const pick = async (name: string) => {
    await page.getByRole('button', { name: 'How much Claude can do without asking' }).click();
    return page.getByRole('menuitemradio', { name }).evaluate(async (e, label) => {
      (e as HTMLElement).click();
      const badge = () => document.querySelector('.row.selected .badge.on');
      while ((badge()?.getAttribute('aria-label') ?? 'Ask first') !== label) await new Promise(requestAnimationFrame);
      return badge()?.getAnimations().map((a) => (a as CSSTransition).transitionProperty) ?? [];
    }, name);
  };
  const [row, bubble, none] = await colors();
  assert.equal(none, null, 'Ask first has no badge');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  for (const name of ['Edit freely', 'Plan only']) {
    assert.deepEqual(await pick(name), ['transform'], `${name} pops up`);
    assert.equal(await page.locator('.row.selected').getByRole('img').count(), 1);
    assert.deepEqual((await colors()).slice(0, 2), [row, bubble]);
  }
  await pick('Ask first');
  assert.equal(await page.locator('.row.selected').getByRole('img').count(), 0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.deepEqual(await pick('Plan only'), []);
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  await page.getByRole('button', { name: 'How much Claude can do without asking' }).click();
  await shot('7-trust');
  await page.getByRole('menuitemradio', { name: /Edit freely/ }).click();
  await page.locator('.row.selected').getByRole('img', { name: 'Edit freely' }).waitFor();
  await say('OK, add notes after all');
  await thread().getByText('Added notes.md').waitFor();
  assert.ok(existsSync(path.join(project, 'notes.md')));
  assert.equal(await page.locator('.mine[title*="Edit freely"]').last().locator('.bubble').innerText(), 'OK, add notes after all');
  await idle();
});

test('long command names never make the thread scroll sideways', { skip }, async () => {
  await say('long label please');
  await thread().getByText('Checked.').waitFor();
  await page.getByRole('button', { name: /^Preview/ }).click();
  const spill = await page.locator('.work').last().evaluate((el) => el.getBoundingClientRect().right - document.querySelector('.thread')!.getBoundingClientRect().right);
  assert.ok(spill <= 0, `spills by ${spill}px`);
  assert.equal(await page.locator('.thread').evaluate((el) => el.scrollWidth - el.clientWidth), 0);
  await page.getByRole('button', { name: 'Close Preview' }).click();
  await idle();
});

test('replies cannot run code in the app', { skip }, async () => {
  await say('cause trouble');
  await page.getByRole('cell', { name: '2' }).waitFor();
  await thread().getByText('a link').click();
  assert.equal(await page.evaluate(() => (window as unknown as { hacked?: number }).hacked), undefined);
  assert.equal(await page.locator('.md img, .md script').count(), 0);
  await idle();
});

test('three dots while Claude thinks, in a bubble that then grows into the reply', { skip }, async () => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  // Note the newest bubble each time the window is drawn.
  await page.evaluate(() => {
    type Row = { at: number; bubble: number; dots: boolean; words: string; width: number; height: number };
    const rows: Row[] = [], seen: Element[] = [], old = document.querySelectorAll('.theirs').length;
    const note = () => {
      const bubble = [...document.querySelectorAll('.theirs')].slice(old).at(-1)?.querySelector('.bubble');
      if (bubble) {
        if (!seen.includes(bubble)) seen.push(bubble);
        const [width, height] = [getComputedStyle(bubble).width, getComputedStyle(bubble).height].map(parseFloat) as [number, number], words = bubble.querySelector('.md')?.textContent ?? '';
        rows.push({ at: performance.now(), bubble: seen.indexOf(bubble), dots: !words && !!bubble.querySelector('.dots'), words, width, height });
      }
      if (!('enough' in window)) requestAnimationFrame(note);
    };
    Object.assign(window, { rows });
    note();
  });
  const answer = mock.hold();
  await say('What can you do?');
  await page.waitForFunction(() => (window as unknown as { rows: { dots: boolean }[] }).rows.at(-1)?.dots);
  answer();
  await page.waitForFunction(() => (window as unknown as { rows: { words: string }[] }).rows.at(-1)?.words.includes('like to change?'));
  await idle();
  await page.waitForFunction(() => !document.querySelector('[data-growing], .dots'));
  const rows = await page.evaluate(() => { Object.assign(window, { enough: true }); return (window as unknown as { rows: { at: number; bubble: number; dots: boolean; words: string; width: number; height: number }[] }).rows; });
  const dots = rows.filter((r) => r.dots && r.bubble === 0), reply = rows.filter((r) => r.words), end = rows.at(-1)!;
  assert.ok(dots.length > 0 && reply.length > 3);
  assert.ok(reply.every((r) => r.bubble === 0), 'the dots and the reply are the same bubble');
  assert.equal(dots[0]!.height, end.height, 'the dots’ bubble is as tall as one line of words');
  assert.ok(end.width > dots[0]!.width * 3);
  assert.ok(reply[0]!.width < dots.at(-1)!.width + (end.width - dots.at(-1)!.width) * 0.3, `it starts from the size of the dots: ${reply.map((r) => Math.round(r.width)).join(' ')}`);
  assert.ok(reply.every((r, i) => !i || r.width >= reply[i - 1]!.width - 0.5), 'and only ever grows');
  // It's "working" for a moment longer than it's talking. That's no reason for another bubble.
  const talked = (reply.findLast((r, i) => i && r.words !== reply[i - 1]!.words) ?? reply[0]!).at;
  assert.ok(!rows.some((r) => r.bubble > 0 && r.at < talked + 500), 'no dots flash up after the last words');
});

test('a new message opens up from a circle while the conversation glides to it; old ones are just there', { skip }, async () => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.setViewportSize({ width: 1320, height: 520 });
  const left = () => page.locator('.thread').evaluate((e) => e.scrollHeight - e.clientHeight - e.scrollTop);
  await page.waitForFunction(() => { const e = document.querySelector('.thread')!; return e.scrollHeight > e.clientHeight * 1.5 && e.scrollHeight - e.clientHeight - e.scrollTop < 1; });
  await page.evaluate(() => {
    type Row = { top: number; left: number; seen: boolean; width: number; height: number; words: number };
    const rows: Row[] = [], thread = document.querySelector('.thread')!, old = document.querySelectorAll('.mine').length;
    const note = () => {
      const bubble = [...document.querySelectorAll('.mine')].slice(old).at(-1)?.querySelector('.bubble');
      if (bubble) { const { width, height, opacity } = getComputedStyle(bubble); rows.push({ top: thread.scrollTop, left: thread.scrollHeight - thread.clientHeight - thread.scrollTop, seen: Number(opacity) > 0, width: parseFloat(width), height: parseFloat(height), words: parseFloat(getComputedStyle(bubble.firstElementChild!).width) }); }
      if (!('enough' in window)) requestAnimationFrame(note);
    };
    Reflect.deleteProperty(window, 'enough');
    Object.assign(window, { sent: rows });
    note();
  });
  const answer = mock.hold();
  await say('Here is a message that needs a few lines. '.repeat(9));
  await page.waitForFunction(() => document.querySelector('.dots') && !document.querySelector('[data-growing]'));
  await page.waitForFunction(() => { const e = document.querySelector('.thread')!; return e.scrollHeight - e.clientHeight - e.scrollTop < 1; });
  const rows = await page.evaluate(() => { Object.assign(window, { enough: true }); return (window as unknown as { sent: { top: number; left: number; seen: boolean; width: number; height: number; words: number }[] }).sent; });
  const start = rows[0]!, end = rows.at(-1)!, seen = rows.filter((r) => r.seen);
  const went = end.top - start.top, steps = rows.slice(1).map((r, i) => r.top - rows[i]!.top);
  assert.ok(went > 60 && Math.max(...steps) < went * 0.4, `it glides: ${steps.map(Math.round).join(' ')}`);
  assert.ok(Math.min(...steps) > -1, 'and never goes back');
  assert.ok(Math.abs(seen[0]!.width - 36) < 1 && Math.abs(seen[0]!.height - 36) < 1, `it starts as a circle: ${JSON.stringify(seen[0])}`);
  assert.ok(end.width > 300 && end.height > 50);
  assert.ok(seen.every((r, i) => !i || (r.width >= seen[i - 1]!.width - 0.5 && r.height >= seen[i - 1]!.height - 0.5)), 'and only ever grows');
  assert.ok(rows.every((r) => Math.abs(r.words - end.words) < 0.5), 'the words are laid out once');
  answer();
  await page.waitForFunction(() => !document.querySelector('.dots, [data-growing]'));
  await idle();

  await page.reload();
  await page.locator('.mine').last().waitFor();
  assert.equal(await page.locator('[data-growing]').count(), 0);
  assert.ok(await left() < 1, 'a conversation opens at its end');
  await page.setViewportSize({ width: 1320, height: 840 });
});

test('reading back is not interrupted by new text; the globe turns until you stop it', { skip }, async () => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await say('tell me a long story');
  await page.getByText('Paragraph 30.').waitFor();
  await page.locator('.thread').evaluate((el) => { el.scrollTop = 0; });
  await page.getByRole('button', { name: 'Jump to latest' }).waitFor();
  await page.waitForTimeout(150);
  assert.equal(await page.locator('.thread').evaluate((el) => el.scrollTop), 0);
  const globe = page.locator('.row.selected .globe');
  const shape = () => globe.locator('path').last().evaluate((e) => getComputedStyle(e).getPropertyValue('d'));
  const flash = () => globe.evaluate((e) => getComputedStyle(e).animationName);
  assert.equal(await flash(), 'flash');
  const first = await shape();
  await page.waitForTimeout(120);
  assert.notEqual(await shape(), first, 'the globe turns');
  await page.getByRole('button', { name: 'Stop' }).click();
  await page.getByText('Stopped', { exact: true }).first().waitFor();
  await idle();
  assert.equal(await flash(), 'none');
  await page.waitForFunction(() => document.querySelector('.row.selected .globe')!.getAnimations({ subtree: true }).length === 0);
});

test('effort can be picked', { skip }, async () => {
  await page.getByRole('button', { name: 'Effort' }).click();
  await shot('10-effort');
  await page.getByRole('menuitemradio', { name: /^High/ }).click();
  await page.getByRole('button', { name: 'Effort' }).getByText('High effort').waitFor();
});

test('typing @ and / offers files and commands', { skip }, async () => {
  const box = page.getByRole('textbox', { name: 'Message' });
  await box.fill('');
  await box.pressSequentially('Look at @sto');
  await page.getByRole('option', { name: 'store.js' }).waitFor();
  await shot('8-mention');
  await page.keyboard.press('Enter');
  assert.equal(await box.inputValue(), 'Look at @store.js ');
  await box.fill('');
  await box.pressSequentially('/comp');
  await page.getByRole('option', { name: /\/compact/ }).waitFor();
  await page.keyboard.press('Escape');
  await box.fill('');
});

test('the plus button adds files and folders, and brings up the lists of files and commands', { skip }, async () => {
  const box = page.getByRole('textbox', { name: 'Message' });
  const plus = page.getByRole('button', { name: 'Add files and more' });
  const pick = async (name: string) => { await plus.click(); await page.getByRole('menuitem', { name }).click(); };
  await plus.click();
  assert.deepEqual((await page.getByRole('menuitem').allInnerTexts()).map((t) => t.split('\n')), [['Add files or photos', '⌘U'], ['Add folder'], ['Mention a project file', '@'], ['Slash commands', '/']]);
  await shot('8-plus');
  await page.keyboard.press('Escape');

  // Files, from the menu and from the keyboard. Then a folder, which can't be added twice.
  for (const [name, open] of [['one.txt', () => pick('Add files or photos')], ['two.txt', () => box.press('ControlOrMeta+u')]] as const) {
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), open()]);
    assert.ok(chooser.isMultiple());
    await chooser.setFiles({ name, mimeType: 'text/plain', buffer: Buffer.from('hi') });
    await page.locator('.tray li', { hasText: name }).waitFor();
  }
  const folder = page.locator('.tray li', { hasText: path.basename(shared) });
  await pick('Add folder');
  await folder.waitFor();
  await pick('Add folder');
  await page.waitForFunction(() => document.activeElement?.id === 'composer');
  assert.equal(await page.locator('.tray li').count(), 3);
  await shot('8-added');
  await say('What do you see?');
  await page.locator('.mine').last().getByText(path.basename(shared)).waitFor();
  assert.equal(await page.locator('.mine').last().locator('.bubble.file').count(), 3);
  await thread().getByText('Happy to help').last().waitFor();
  await idle();

  // A command goes in front of what you've typed. The whole list can be reached, and put away and brought back.
  await box.fill('the login page');
  await pick('Slash commands');
  await page.getByRole('option').first().waitFor();
  assert.equal(await box.inputValue(), '/the login page');
  const all = await page.getByRole('option').count();
  assert.ok(all > 7, `${all} commands`);
  await page.keyboard.press('ArrowUp');
  await page.waitForFunction(() => { const e = document.querySelector('.hints [aria-selected=true]:last-child'); if (!e) return false; const a = e.getBoundingClientRect(), b = e.parentElement!.getBoundingClientRect(); return a.top >= b.top && a.bottom <= b.bottom; });
  await page.keyboard.press('ArrowDown');
  await shot('8-commands');
  await page.keyboard.press('Escape');
  await page.getByRole('listbox').waitFor({ state: 'detached' });
  await pick('Slash commands');
  const first = await page.getByRole('option').first().locator('b').innerText();
  await page.waitForFunction(() => document.activeElement?.id === 'composer');
  await page.keyboard.press('Enter');
  assert.equal(await box.inputValue(), `${first} the login page`);

  await box.fill('Look at');
  await pick('Mention a project file');
  await page.getByRole('option', { name: 'store.js' }).click();
  assert.equal(await box.inputValue(), 'Look at @store.js ');
  await box.fill('');
});

test('images can be pasted and seen before sending', { skip }, async () => {
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 2400; canvas.height = 1500;
    canvas.getContext('2d')!.fillRect(0, 0, 900, 900);
    const blob = await new Promise<Blob>((ok) => canvas.toBlob((b) => ok(b!)));
    const data = new DataTransfer();
    data.items.add(new File([blob], 'screen.png', { type: 'image/png' }));
    document.getElementById('composer')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await page.locator('.tray img').waitFor();
  const asked = mock.requests.length;
  // It leaves the message box and arrives in the conversation at once. Otherwise the conversation drops into the gap and jumps back.
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.evaluate(() => {
    const seen = { gap: false, opening: '' }, sent = document.querySelectorAll('.mine').length;
    Object.assign(window, { leaving: seen });
    const watch = new MutationObserver(() => {
      const here = document.querySelectorAll('.mine').length > sent;
      if (!document.querySelector('.tray') && !here) seen.gap = true;
      if (here) watch.disconnect();
    });
    watch.observe(document.body, { childList: true, subtree: true });
    const look = () => {
      const first = document.querySelector('.mine img.shot')?.getAnimations().map((a) => (a.effect as KeyframeEffect).getKeyframes()[0]!.clipPath).find(Boolean);
      if (first) seen.opening = String(first); else requestAnimationFrame(look);
    };
    look();
  });
  await say('What do you see?');
  await page.locator('.mine img.shot').waitFor();
  await page.waitForFunction(() => (window as unknown as { leaving: { opening: string } }).leaving.opening);
  const { gap, opening } = await page.evaluate(() => (window as unknown as { leaving: { gap: boolean; opening: string } }).leaving);
  assert.equal(gap, false);
  assert.match(opening, /round 18px/, 'the picture opens up from a circle');
  assert.equal(await page.getByRole('textbox', { name: 'Message' }).inputValue(), '');
  for (let i = 0; i < 200 && mock.requests.length === asked; i++) await page.waitForTimeout(50); // The same reply is already there from before, so it can't be what to wait for.
  await thread().getByText('Happy to help').last().waitFor();
  assert.match(JSON.stringify(mock.requests.at(-1)!.messages), /"type":"image"/);
  await idle();
  await page.waitForTimeout(200);
  // Still following after the image loaded.
  await page.waitForFunction(() => { const el = document.querySelector('.thread')!; return el.scrollHeight - el.scrollTop - el.clientHeight < 5; });
});

test('conversations can be found, renamed and deleted; history survives a reload', { skip }, async () => {
  await page.getByRole('button', { name: 'New conversation' }).click();
  await page.getByRole('menuitem', { name: /recipe-box/ }).click();
  await page.getByText('What should we build?').waitFor();
  await say('Hello again');
  await thread().getByText('What would you like to change?').waitFor();
  await idle();
  await page.reload();
  await page.locator('.mine', { hasText: 'Hello again' }).waitFor();
  const row = page.locator('.row', { hasText: 'A quick hello' });
  await row.locator('b').dblclick();
  await page.getByRole('textbox', { name: 'Name' }).fill('Second thread');
  await page.keyboard.press('Enter');
  assert.equal(await page.getByRole('searchbox').count(), 0);
  await page.getByRole('button', { name: 'Search' }).click();
  await page.getByRole('searchbox').fill('second');
  assert.equal(await page.locator('.row').count(), 1);
  await page.waitForTimeout(250);
  await shot('13-search');
  await page.keyboard.press('Escape');
  await page.getByRole('searchbox').waitFor({ state: 'detached' });
  assert.equal(await page.locator('.row').count(), 2);
  await shot('9-list');
  // Right-click and the dots open the same menu.
  await page.locator('.row', { hasText: 'Second thread' }).click({ button: 'right' });
  await shot('9-menu');
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await page.getByRole('textbox', { name: 'Name' }).fill('Third name');
  await page.keyboard.press('Enter');
  await page.getByRole('heading', { name: 'Third name' }).dblclick();
  await page.getByRole('textbox', { name: 'Name' }).fill('Never mind');
  await page.keyboard.press('Escape');
  await page.getByRole('heading', { name: 'Third name' }).dblclick();
  await page.getByRole('textbox', { name: 'Name' }).fill('From the top');
  await page.keyboard.press('Enter');
  await page.locator('.row', { hasText: 'From the top' }).hover();
  await page.getByRole('button', { name: 'Options for From the top' }).click();
  // The question appears inside the conversation's own box, and nothing around it moves.
  const boxes = () => page.locator('.row, .row .globe').evaluateAll((all) => all.map((e) => { const { x, y, width, height } = e.getBoundingClientRect(); return [x, y, width, height]; }));
  const before = await boxes();
  await page.getByRole('menuitem', { name: 'Delete…' }).click();
  const asking = page.getByRole('group', { name: 'Delete From the top?' });
  assert.match(await asking.innerText(), /Are you sure you want to delete\?\s+Your project files stay as they are\.\s+Keep\s+Delete/);
  assert.deepEqual(await boxes(), before);
  assert.ok(await asking.evaluate((e) => { const row = e.closest('.row')!.getBoundingClientRect(); return [...e.querySelectorAll('b, span, button')].every((x) => { const r = x.getBoundingClientRect(); return r.left >= row.left && r.right <= row.right - 6 && r.top >= row.top + 3 && r.bottom <= row.bottom - 3; }); }), 'it all fits');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.asking .row-main')!).opacity === '0'); // The globe and the words are gone.
  await shot('9-delete');
  await page.keyboard.press('Escape');
  await asking.waitFor({ state: 'detached' });
  assert.ok(await page.locator('.row', { hasText: 'From the top' }).locator('.row-main').evaluate((e) => e === document.activeElement));
  await page.getByRole('button', { name: 'Options for From the top' }).click();
  await page.getByRole('menuitem', { name: 'Delete…' }).click();
  await asking.getByRole('button', { name: 'Keep' }).click();
  // Clicking another conversation puts it back, and so does clicking the one you're already in.
  for (const from of ['From the top', 'other']) {
    const other = page.locator('.row').filter({ hasNotText: 'From the top' });
    await (from === 'other' ? other : page.locator('.row', { hasText: from })).locator('.row-main').click();
    await page.locator('.row', { hasText: 'From the top' }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Delete…' }).click();
    await asking.waitFor();
    await other.locator('.row-main').click();
    await asking.waitFor({ state: 'detached' });
    await page.locator('.row.selected').filter({ hasNotText: 'From the top' }).waitFor();
    await page.waitForFunction(() => [...document.querySelectorAll('.row-main')].every((e) => getComputedStyle(e).opacity === '1'));
  }
  await page.locator('.row', { hasText: 'From the top' }).locator('.row-main').click();
  await page.locator('.row', { hasText: 'From the top' }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete…' }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.locator('.row', { hasText: 'From the top' }).waitFor({ state: 'detached' });
});

test('all three panels at once: stacked, side by side when there is room, without restarting', { skip }, async () => {
  await page.getByRole('button', { name: 'Show all' }).click();
  for (const name of ['Changes', 'Terminal', 'Preview']) await page.getByRole('region', { name, exact: true }).waitFor();
  await page.locator('.xterm').click();
  await page.keyboard.type('PORT=48732 npm run dev\n');
  await page.frameLocator('iframe').getByRole('button', { name: 'Save recipe' }).click();
  await page.frameLocator('iframe').getByRole('button', { name: 'Saved' }).waitFor();
  await shot('11-all');
  const box = async (name: string) => (await page.getByRole('region', { name, exact: true }).boundingBox())!;
  assert.equal((await box('Preview')).x, (await box('Changes')).x);

  const before = await box('Terminal');
  const edge = (await page.getByRole('separator', { name: 'Resize Terminal' }).boundingBox())!;
  await page.mouse.move(edge.x + 100, edge.y + 4);
  await page.mouse.down();
  await page.mouse.move(edge.x + 100, edge.y - 56, { steps: 4 });
  await page.mouse.up();
  assert.ok(Math.abs((await box('Terminal')).height - before.height - 60) < 3);

  await page.setViewportSize({ width: 1728, height: 1050 });
  await page.locator('.panel.beside[data-panel=preview]').waitFor();
  assert.ok((await box('Preview')).x > (await box('Changes')).x);
  await shot('12-all-wide');
  await page.frameLocator('iframe').getByRole('button', { name: 'Saved' }).waitFor(); // Still the same page.
  await page.setViewportSize({ width: 1320, height: 840 });
  await page.locator('.xterm').click();
  await page.keyboard.press('Control+c');
  await page.getByRole('button', { name: 'Show all' }).click();
  await page.locator('.inspector').waitFor({ state: 'detached' });
});

/** Where a menu is as it starts to open, and once it has. */
const grow = () => page.getByRole('menu').evaluate((e) => {
  const at = () => { const { x, y, width, height } = e.getBoundingClientRect(); return { x, y, width, height }; };
  const [opening] = e.getAnimations();
  if (!opening) throw new Error('It just appeared');
  opening.pause();
  opening.currentTime = 0;
  const start = at();
  opening.finish();
  return [start, at()] as const;
});

test('every menu opens inside the window, even at its smallest', { skip }, async () => {
  const seen: string[] = [];
  for (const size of [{ width: 720, height: 480 }, { width: 1320, height: 840 }]) {
    await page.setViewportSize(size);
    for (const trigger of await page.locator('main [aria-haspopup=menu], .sidebar-top [aria-haspopup=menu], .sidebar-foot [aria-haspopup=menu]').all()) {
      const name = (await trigger.getAttribute('aria-label'))!;
      await trigger.click();
      const [small, box] = await grow();
      const button = (await trigger.boundingBox())!;
      assert.ok(small.width < box.width / 3 && small.x + small.width > button.x && small.x < button.x + button.width && Math.abs(small.y - button.y) < 60, `${name} grows out of its button`);
      assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= size.width && box.y + box.height <= size.height, `${name} is cut off at ${size.width} wide`);
      seen.push(name);
      await page.keyboard.press('Escape');
    }
  }
  assert.ok(seen.includes('New conversation') && seen.includes('Model'));

  // Right-clicking a conversation: the menu grows out of the pointer.
  await page.locator('.row-main').first().click({ button: 'right', position: { x: 120, y: 30 } });
  const row = (await page.locator('.row-main').first().boundingBox())!;
  const [small, full] = await grow();
  assert.ok(Math.abs(small.x - (row.x + 120)) < 2 && Math.abs(small.y - (row.y + 30)) < 2);
  assert.ok(full.width >= 150 && Math.abs(full.x - small.x) < 2);
  await page.keyboard.press('Escape');

  // With Reduce Motion on, menus are simply there.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByRole('button', { name: 'Color theme' }).click();
  assert.equal(await page.getByRole('menu').evaluate((e) => e.getAnimations().length), 0);
  await page.keyboard.press('Escape');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
});

test('a click counts even if the menu is still growing when you press', { skip }, async () => {
  /** Press on an item as the menu starts to open, and let go once it's open, by when the item is somewhere else. */
  const early = async (item: Locator, away = 0) => {
    await page.getByRole('menu').evaluate((e) => { const [opening] = e.getAnimations(); opening!.pause(); opening!.currentTime = 10; });
    const box = (await item.boundingBox())!, x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.getByRole('menu').evaluate((e) => { e.getAnimations()[0]!.finish(); });
    const now = (await item.boundingBox())!;
    assert.ok(x < now.x || x > now.x + now.width || y < now.y || y > now.y + now.height, 'the item has moved away');
    if (away) await page.mouse.move(x - away, y, { steps: 4 });
    await page.mouse.up();
  };
  const model = page.locator('main').getByRole('button', { name: 'Model' });
  await model.click();
  await early(page.getByRole('menuitemradio', { checked: true }));
  await page.getByRole('menu').waitFor({ state: 'detached', timeout: 2000 });

  // Moving away before letting go still takes it back.
  await model.click();
  await early(page.getByRole('menuitemradio', { checked: true }), 60);
  await page.waitForTimeout(100);
  assert.equal(await page.getByRole('menu').count(), 1);
  await page.keyboard.press('Escape');

  await page.locator('.row-main').first().click({ button: 'right', position: { x: 120, y: 30 } });
  await early(page.getByRole('menuitem', { name: 'Delete…' }));
  await page.getByRole('button', { name: 'Keep' }).click({ timeout: 2000 });
});

test('a color theme changes the app, stays readable, and is remembered', { skip }, async () => {
  const color = (selector: string) => page.locator(selector).first().evaluate((e) => getComputedStyle(e).backgroundColor);
  const luminance = (rgb: string) => {
    const [r, g, b] = rgb.match(/\d+/g)!.map((v) => Number(v) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const pick = async (name: string) => {
    await page.getByRole('button', { name: 'Color theme' }).click();
    await page.getByRole('menuitemradio', { name }).click();
  };
  const seen = new Set<string>();
  for (const name of ['Purple', 'Pink', 'Orange', 'Green', 'Teal', 'Graphite', 'Blue']) {
    await pick(name);
    const row = await color('.row.selected .highlight');
    seen.add(row);
    assert.ok(1.05 / (luminance(row) + 0.05) >= 4.5, `White text is hard to read on ${name}`);
  }
  assert.equal(seen.size, 7);
  await pick('Pink');
  await page.reload();
  assert.equal(await color('.sidebar-foot .swatch'), 'rgb(194, 37, 107)');
  await pick('Blue');
});

test('a new conversation slides in from the top and pushes the others down, and names are never cut off', { skip }, async () => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.locator('.sidebar-top [aria-haspopup=menu]').click();
  const seen = await page.getByRole('menuitem', { name: /recipe-box/ }).evaluate((item) => {
    const list = document.querySelector('.sidebar ul')!;
    const tops = () => [...list.children].map((e) => Math.round(e.getBoundingClientRect().top));
    const before = tops();
    return new Promise<{ before: number[]; start: number[]; end: number[]; high: number; edge: number }>((done) => {
      // Looked at the moment it's added, and held still, so a slow machine can't miss it.
      new MutationObserver((_, watch) => {
        if (list.children.length === before.length) return;
        watch.disconnect();
        const slides = [...list.children].flatMap((e) => e.getAnimations());
        for (const a of slides) { a.pause(); a.currentTime = 0; }
        const start = tops();
        for (const a of slides) a.currentTime = 379.99;
        const end = tops();
        for (const a of slides) a.play();
        done({ before, start, end, high: Math.round(list.firstElementChild!.getBoundingClientRect().height), edge: Math.round(list.getBoundingClientRect().top) });
      }).observe(list, { childList: true });
      (item as HTMLElement).click();
    });
  });
  assert.deepEqual(seen.start.slice(1), seen.before, 'the others start from where they were');
  assert.equal(seen.start[0], seen.edge - seen.high, 'and the new one from just above the list');
  assert.deepEqual(seen.end, seen.start.map((y) => y + seen.high));
  await page.locator('.row.selected', { hasText: 'New conversation' }).waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll('.row')].every((e) => !e.getAnimations().length));

  // As long as names get, unless you type a longer one.
  const row = page.locator('.row').first();
  await row.locator('b').dblclick();
  await page.getByRole('textbox', { name: 'Name' }).fill('Steam game cards Next.js');
  await page.keyboard.press('Enter');
  const name = row.locator('b', { hasText: 'Steam' });
  const lines = () => name.evaluate((e) => { const words = document.createRange(); words.selectNodeContents(e); return { cut: e.scrollHeight > e.clientHeight || e.scrollWidth > e.clientWidth, lines: Math.round(e.clientHeight / parseFloat(getComputedStyle(e).lineHeight)) }; });
  assert.deepEqual(await lines(), { cut: false, lines: 1 });
  await page.setViewportSize({ width: 800, height: 840 });
  assert.equal((await lines()).cut, false);
  await page.setViewportSize({ width: 1320, height: 840 });
});

test('the message box: its colored border opens from the middle, and the send button fades to color', { skip }, async () => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const border = await page.locator('.field').evaluate((field) => {
    const input = field.querySelector('textarea')!;
    const shape = () => getComputedStyle(field, '::after').clipPath;
    const opening = () => { shape(); return field.getAnimations({ subtree: true }).find((a) => (a as CSSTransition).transitionProperty === 'clip-path'); };
    input.blur();
    opening()?.finish();
    const closed = shape();
    input.focus();
    const going = opening()!;
    going.pause();
    going.currentTime = 100;
    const partly = shape();
    going.finish();
    return { closed, partly, open: shape() };
  });
  assert.equal(border.closed, 'inset(0px 50%)');
  const side = Number(/^inset\(0px ([\d.]+)%\)$/.exec(border.partly)?.[1]);
  assert.ok(side > 5 && side < 48, `partway there, the same on both sides: ${border.partly}`);
  assert.match(border.open, /^inset\(0(px|%)?( 0%)?\)$/);

  const send = page.getByRole('button', { name: 'Send', exact: true });
  await send.evaluate((e) => { const faded: string[] = []; Object.assign(window, { faded }); e.addEventListener('transitionrun', (t) => faded.push(t.propertyName)); });
  const color = () => send.evaluate(async (e) => { await Promise.all(e.getAnimations().map((a) => a.finished)); return getComputedStyle(e).backgroundColor; });
  const grey = await color();
  await page.getByRole('textbox', { name: 'Message' }).fill('H');
  await page.waitForFunction(() => (window as unknown as { faded: string[] }).faded.includes('background-color'));
  const ready = await color();
  assert.notEqual(ready, grey);
  await page.getByRole('textbox', { name: 'Message' }).fill('');
  await page.waitForFunction(() => (window as unknown as { faded: string[] }).faded.filter((p) => p === 'background-color').length > 1);
  assert.equal(await color(), grey);
});

test('the colored box glides to the conversation you choose, quicker the further it goes, and its globe spins once', { skip }, async () => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  while (await page.locator('.row').count() < 5) {
    const before = await page.locator('.row').count();
    await page.locator('.sidebar-top [aria-haspopup=menu]').click();
    await page.getByRole('menuitem', { name: /recipe-box/ }).click();
    await page.waitForFunction((n) => document.querySelectorAll('.row').length > n, before);
  }
  const top = (n: number) => page.locator('.row').nth(n).evaluate((e) => (e as HTMLElement).offsetTop);
  const glide = async (to: number) => {
    // All in one go, so a slow machine can't miss it.
    return page.locator('.row').nth(to).evaluate(async (row) => {
      const frame = () => new Promise(requestAnimationFrame);
      row.querySelector<HTMLElement>('.row-main')!.click();
      while (!row.querySelector('.highlight')) await frame();
      await frame();
      const [moving] = row.querySelector('.highlight')!.getAnimations();
      const spins = [...document.querySelectorAll('.globe path')].flatMap((e) => e.getAnimations().map((a) => ({ a, mine: row.contains(e), once: a.effect!.getTiming().iterations === 1 })));
      for (const { a } of spins) a.finish();
      const spun = spins.length === 2 && spins.every((s) => s.mine && s.once);
      if (!moving) return { from: 0, time: 0, spun, still: !spins.length };
      const { transform } = (moving.effect as KeyframeEffect).getKeyframes()[0]!;
      const time = Number(moving.effect!.getTiming().duration);
      moving.finish();
      return { from: Math.round(parseFloat(String(transform).slice('translateY('.length))), time, spun, still: !spins.length };
    });
  };
  const colors = await page.locator('.globe').evaluateAll((all) => all.map((e) => (e as SVGElement).style.getPropertyValue('--light')));
  assert.equal(new Set(colors).size, 1, 'they are all in one project, so they share its color');
  assert.equal(await page.getByRole('button', { name: 'Filter by project' }).count(), 0, 'and there is nothing to filter');
  await glide(0);
  const near = await glide(1);
  assert.equal(near.from, await top(0) - await top(1));
  await glide(0);
  const far = await glide(4);
  assert.equal(far.from, await top(0) - await top(4));
  assert.ok(near.spun && far.spun, 'only the chosen globe spins, and only once');
  assert.ok(far.time < near.time && far.time > 0, `${far.time} ms for a long way, ${near.time} ms for a short one`);
  assert.equal((await glide(2)).from, await top(4) - await top(2)); // Upwards too.
  await page.waitForFunction(() => !document.querySelector('.gliding'));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const calm = await glide(0);
  assert.ok(calm.time === 0 && calm.still);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
});

/**
 * Clicks a button, then notes where things are at each step until they've settled.
 * The steps are taken by hand. Left to run, the whole slide can be over before a busy machine draws its next frame.
 */
const during = (button: string, parts: Record<string, string>) => page.evaluate(async ([button, parts]) => {
  const app = document.querySelector<HTMLElement>('.app')!;
  const seen: Record<string, { left: number; right: number; top: number; width: number } | null>[] = [];
  const look = () => seen.push(Object.fromEntries(Object.entries(parts).map(([name, selector]) => {
    const e = document.querySelector<HTMLElement>(selector), r = e?.getBoundingClientRect();
    return [name, r ? { left: r.left, right: r.right, top: r.top, width: e!.offsetWidth } : null];
  })));
  document.querySelector<HTMLElement>(`button[aria-label="${button}"], .panels button[aria-label^="${button}"]`)!.click();
  const moving = document.getAnimations().filter((a) => a.effect!.getComputedTiming().endTime !== Infinity);
  for (const a of moving) a.pause();
  for (let time = 0; !time || (time < 420 && app.dataset.sliding !== undefined); time += 30) {
    for (const a of moving) a.currentTime = time;
    look();
    await new Promise(requestAnimationFrame);
  }
  for (const a of moving) a.finish();
  while (app.dataset.sliding !== undefined) await new Promise(requestAnimationFrame);
  return seen;
}, [button, parts] as const);
/** Goes one way only, and does move. */
const steady = (values: number[], way: 1 | -1) => values.every((v, i) => !i || (v - values[i - 1]!) * way >= -0.5) && (values.at(-1)! - values[0]!) * way > 40;

test('the first panel comes in from the side and the next from the bottom, everything is laid out only once, and you can change your mind halfway', { skip }, async () => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  for (let open = await page.locator('.panels [aria-pressed=true]').count(); open; open = await page.locator('.panels [aria-pressed=true]').count()) { await page.locator('.panels [aria-pressed=true]').first().click(); await page.waitForTimeout(500); }
  for (const row of await page.locator('.row-main').all()) { await row.click(); if (await page.locator('.mine').count()) break; }
  await page.waitForFunction(() => document.querySelector('.theirs .bubble') && !document.querySelector('.gliding'));
  const parts = { panel: '[data-panel=terminal]', terminal: '.xterm', mine: '.mine', theirs: '.theirs .bubble', send: '.send' };
  const widths = (seen: Awaited<ReturnType<typeof during>>, part: string) => new Set(seen.flatMap((s) => (s[part] ? [s[part].width] : [])));

  const opening = await during('Terminal', parts);
  assert.ok(steady(opening.map((s) => s.panel!.left), -1) && opening[0]!.panel!.left > 1200, 'it comes in from the side');
  assert.ok(opening.every((s) => s.panel!.top === 0), 'and straight across');
  assert.ok(steady(opening.map((s) => s.send!.right), -1), 'and the chat makes room');
  for (const part of ['panel', 'theirs', 'mine']) assert.equal(widths(opening, part).size, 1, `${part} is laid out once`);
  const closing = await during('Terminal', parts);
  assert.ok(steady(closing.flatMap((s) => (s.panel ? [s.panel.left] : [])), 1), 'it goes back out the same way');
  for (const part of ['panel', 'terminal', 'theirs', 'mine']) assert.equal(widths(closing, part).size, 1, `${part} is laid out once`);
  assert.equal(await page.locator('.inspector, .fading').count(), 0, 'and nothing is left behind');

  // Closed and opened again before it has gone: it turns around, and it's still the same terminal.
  await during('Terminal', parts);
  const jump = await page.evaluate(async () => {
    const button = document.querySelector<HTMLElement>('.panels button[aria-label=Terminal]')!, panel = document.querySelector('[data-panel=terminal]')!;
    const frame = () => new Promise(requestAnimationFrame);
    button.click();
    for (const a of document.getAnimations()) { a.pause(); a.currentTime = 200; }
    await frame();
    const was = panel.getBoundingClientRect().left;
    button.click();
    for (const a of document.getAnimations()) { a.pause(); a.currentTime = 0; }
    const is = panel.getBoundingClientRect().left;
    for (const a of document.getAnimations()) a.play();
    return { was, moved: Math.abs(is - was), same: panel === document.querySelector('[data-panel=terminal]') };
  });
  assert.ok(jump.same && jump.moved < 2 && jump.was > 820, JSON.stringify(jump));
  await page.waitForFunction(() => document.querySelector<HTMLElement>('.app')!.dataset.sliding === undefined);
  assert.equal(await page.locator('[data-panel=terminal]').evaluate((e) => e.getBoundingClientRect().right), 1320);

  // The next one rises into place below it. Close the first, and it goes right as the second moves up.
  const second = await during('Changes', { changes: '[data-panel=changes]', terminal: '[data-panel=terminal]' });
  const paths = JSON.stringify(second);
  assert.ok(steady(second.map((s) => s.changes!.top), -1), `it rises all the way: ${paths}`);
  assert.ok(second.every((s) => s.terminal!.top === 0 && s.changes!.left === s.terminal!.left), `straight up, below the other: ${paths}`);
  assert.ok(await page.locator('[data-panel=changes]').evaluate((e) => e.getBoundingClientRect().top > 300 && Math.round(e.getBoundingClientRect().bottom) === 840));
  const first = await during('Close Terminal', { changes: '[data-panel=changes]', terminal: '[data-panel=terminal]' });
  assert.ok(steady(first.map((s) => s.changes!.top), -1) && steady(first.flatMap((s) => (s.terminal ? [s.terminal.left] : [])), 1) && first.every((s) => !s.terminal || s.terminal.top === 0));
  assert.deepEqual(await page.locator('[data-panel]').evaluateAll((all) => all.map((e) => [(e as HTMLElement).dataset.panel, e.getBoundingClientRect().top])), [['changes', 0]]);
  // Close the lower one instead. The upper one is full height at once, so it mustn't cover the one that's leaving.
  await during('Terminal', {});
  const lower = await page.evaluate(async () => {
    document.querySelector<HTMLElement>('[aria-label="Close Terminal"]')!.click();
    const [changes, terminal] = ['changes', 'terminal'].map((p) => document.querySelector(`[data-panel=${p}]`)!);
    return { tall: changes!.getBoundingClientRect().height, front: Number(getComputedStyle(terminal!).zIndex) > Number(getComputedStyle(changes!).zIndex), top: terminal!.getBoundingClientRect().top };
  });
  assert.ok(lower.tall === 840 && lower.front && lower.top > 300, JSON.stringify(lower));
  await page.locator('[data-panel=terminal]').waitFor({ state: 'detached' });

  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal((await during('Changes', {})).length, 1);
  assert.equal(await page.locator('.inspector').count(), 0);
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // Things may ask to be scrolled to while they're still off to the side, as a terminal's tab does. The window itself must stay put.
  const moved = await page.evaluate(() => {
    document.querySelector<HTMLElement>('.panels button[aria-label=Terminal]')!.click();
    for (const a of document.getAnimations()) { a.pause(); a.currentTime = 0; }
    const moved = ['[data-panel=terminal] button', '.row-main'].map((s) => { document.querySelector(s)!.scrollIntoView({ block: 'start', inline: 'start' }); const { left, top } = document.querySelector('.app')!.getBoundingClientRect(); return { left, top }; });
    for (const a of document.getAnimations()) a.finish();
    return moved;
  });
  assert.deepEqual(moved, [{ left: 0, top: 0 }, { left: 0, top: 0 }]);
  await page.waitForFunction(() => document.querySelector<HTMLElement>('.app')!.dataset.sliding === undefined);
  await during('Terminal', {});
});

test('the sidebar can be hidden, leaving the chat, and brought back', { skip }, async () => {
  const at = (selector: string) => page.locator(selector).first().evaluate((e) => { const { left, right, top, bottom } = e.getBoundingClientRect(); return { left, right, top, bottom }; });
  const settled = (left: number) => page.waitForFunction((x) => document.querySelector('main')!.getBoundingClientRect().left === x && document.getAnimations().length === 0, left);
  const hidden = () => page.locator('.sidebar').evaluate((e) => (e as HTMLElement).inert && getComputedStyle(e).visibility === 'hidden');
  if (await page.getByRole('button', { name: 'Show all' }).getAttribute('aria-pressed') === 'true') await page.getByRole('button', { name: 'Show all' }).click();
  for (const open of await page.locator('.panels [aria-pressed=true]').all()) await open.click();
  await settled(292);

  // Globes stand clear of the words, and of the dot that says something is new.
  const [dot, globe, words] = [await at('.row .dot'), await at('.row .globe'), await at('.row .row-text')];
  assert.ok(words.left - globe.right >= 14 && globe.left - dot.right >= 4);

  // It slides, and the arrow goes with it to the corner without covering anything.
  const seen = await during('Hide sidebar', { sidebar: '.sidebar', paper: '.paper', arrow: '.tuck button', name: '.who' });
  for (const part of ['sidebar', 'paper', 'arrow', 'name']) assert.ok(steady(seen.map((s) => s[part]!.right), -1), `${part} moves left all the way`);
  assert.ok(seen.every((s) => Math.abs(s.sidebar!.right - s.paper!.left) < 1), 'the chat follows the edge of the sidebar');
  await settled(0);
  assert.equal((await at('main')).right, 1320);
  assert.ok(await hidden());
  assert.ok((await at('.who')).left >= 84, 'the name is clear of the window buttons');
  const [arrow, plus, chip] = [await at('.tuck button'), await at('.composer .round'), await at('.composer .chip')];
  assert.ok(arrow.left > 0 && arrow.top >= plus.bottom && arrow.right <= chip.left && arrow.bottom < 840, 'the arrow has its own place');
  await shot('10-no-sidebar');

  // It stays that way, until you ask for it or for something that's in it.
  await page.reload();
  await page.getByRole('button', { name: 'Show sidebar' }).waitFor();
  await settled(0);
  await page.keyboard.press('ControlOrMeta+k');
  await settled(292);
  await page.waitForFunction(() => document.activeElement?.getAttribute('type') === 'search');
  await page.keyboard.press('Escape');
  await page.keyboard.press('ControlOrMeta+b');
  await settled(0);
  await page.getByRole('button', { name: 'Show sidebar' }).click();
  await settled(292);
  assert.ok(!(await hidden()));
});

test('everything clickable shows the pointing hand', { skip }, async () => {
  for (const name of [/^Changes/, /^Preview/]) {
    await page.getByRole('button', { name }).click();
    await page.waitForTimeout(150);
    const wrong = await page.evaluate(() => [...document.querySelectorAll('button:enabled, a, label:has([type=checkbox]), [type=checkbox]')].flatMap((el) => [el, ...el.querySelectorAll('*:not(input)')])
      .filter((el) => getComputedStyle(el).cursor !== 'pointer').map((el) => el.outerHTML.slice(0, 120)));
    assert.deepEqual(wrong, []);
  }
});

test('the latest project is at the top of the list, and nothing is highlighted until you use the keyboard', { skip }, async () => {
  const button = page.locator('.sidebar-top [aria-haspopup=menu]'), items = page.getByRole('menuitem');
  const lit = () => items.evaluateAll((all) => all.map((e) => getComputedStyle(e).backgroundColor !== 'rgba(0, 0, 0, 0)'));
  elsewhere = path.join(tempDir('other'), 'deal-sniper');
  mkdirSync(elsewhere);
  await button.click();
  await page.getByRole('menuitem', { name: 'Choose another folder…' }).click();
  await page.locator('.row.selected', { hasText: 'deal-sniper' }).waitFor();
  await button.click();
  assert.deepEqual((await items.locator('b').allInnerTexts()), ['deal-sniper', 'recipe-box', 'Choose another folder…']);
  await page.mouse.move(700, 500);
  assert.deepEqual(await lit(), [false, false, false]);
  await page.keyboard.press('ArrowDown');
  assert.deepEqual(await lit(), [true, false, false], 'the first press shows where you are');
  await page.keyboard.press('ArrowDown');
  assert.deepEqual(await lit(), [false, true, false]);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Enter');
  assert.deepEqual(await lit(), [true, false, false], 'opened with the keyboard, it shows straight away');
  await page.keyboard.press('Escape');

  // Working in the other one again puts that at the top.
  await page.locator('.row', { hasText: 'recipe-box' }).first().locator('.row-main').click();
  await page.locator('#composer').fill('Hello again');
  await page.keyboard.press('Enter');
  await page.locator('.row').first().filter({ hasText: 'recipe-box' }).waitFor();
  await button.click();
  assert.deepEqual((await items.locator('b').allInnerTexts()).slice(0, 2), ['recipe-box', 'deal-sniper']);
  await page.keyboard.press('Escape');
  await idle();

  // The date follows the project, with a dot between them, and the button that appears doesn't cover it.
  const row = page.locator('.row', { hasText: 'deal-sniper' });
  await row.hover();
  const at = await row.evaluate((e) => { const box = (s: string) => e.querySelector(s)!.getBoundingClientRect(); return { dot: getComputedStyle(e.querySelector('time')!, '::before').content, project: box('.row-project span'), date: box('time'), more: box('.row-more') }; });
  assert.equal(at.dot, '"·"');
  assert.ok(Math.abs(at.date.left - at.project.right) < 1 && Math.abs(at.date.top - at.project.top) < 1);
  assert.ok(at.date.right <= at.more.left);
});

test('each project has its own globe color, and the list can show just one project', { skip }, async () => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const rows = () => page.locator('.row').evaluateAll((all) => all.map((e) => ({ project: e.querySelector('.row-project span')!.textContent!, color: e.querySelector<SVGElement>('.globe')!.style.getPropertyValue('--light') })));
  const filter = page.getByRole('button', { name: 'Filter by project' });
  const show = async (name: string) => { await filter.click(); await page.getByRole('menuitemradio', { name }).click(); await page.waitForFunction(() => document.querySelectorAll('.row').length && [...document.querySelectorAll('.row')].every((e) => !e.getAnimations().length)); };
  const all = await rows(), colors = new Map(all.map((r) => [r.project, r.color]));
  assert.deepEqual([...colors.keys()].sort(), ['deal-sniper', 'recipe-box']);
  assert.ok(all.every((r) => r.color === colors.get(r.project)) && colors.get('deal-sniper') !== colors.get('recipe-box'));

  // A reply that comes in out of sight still shows, on the filter and in its menu.
  await page.locator('.row', { hasText: 'deal-sniper' }).locator('.row-main').click();
  const answer = mock.hold();
  await page.locator('#composer').fill('Hello again');
  await page.keyboard.press('Enter');
  await page.locator('.row.selected', { hasText: 'Working' }).waitFor();
  await show('recipe-box');
  assert.ok((await rows()).every((r) => r.project === 'recipe-box') && (await rows()).length === all.length - 1);
  assert.equal(await page.locator('.mine').last().innerText(), 'Hello again', 'the conversation you were in stays open');
  await page.locator('.row').first().locator('.row-main').click();
  answer();
  await filter.getByRole('img', { name: 'Something new in another project' }).waitFor();
  await filter.click();
  assert.match(await page.getByRole('menuitemradio', { name: 'deal-sniper' }).innerText(), /Something new/);
  await page.keyboard.press('Escape');

  // Stepping through conversations and searching stay inside the project.
  await page.keyboard.press('Control+Shift+BracketLeft');
  assert.equal((await rows()).length, all.length - 1);
  await page.getByRole('button', { name: 'Search' }).click();
  await page.getByRole('searchbox').fill('deal-sniper');
  await page.getByText('Nothing matches “deal-sniper” in recipe-box.').waitFor();
  await page.keyboard.press('Escape');

  // A new conversation somewhere else is always shown.
  await page.locator('.sidebar-top [aria-haspopup=menu]').click();
  await page.getByRole('menuitem', { name: /deal-sniper/ }).click();
  await page.locator('.row.selected', { hasText: 'deal-sniper' }).waitFor();
  assert.equal((await rows()).length, all.length + 1);
  assert.equal(await filter.innerText(), 'All projects');
  assert.equal((await rows())[0]!.color, colors.get('deal-sniper'));
});

test('nothing went wrong in the console along the way', { skip }, () => { assert.deepEqual(problems, []); });
