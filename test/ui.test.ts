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
  // As on a Mac, except that the microphone is a sound made here, and what it says is decided by the test.
  await page.addInitScript(() => {
    if (window !== top) return; // Not in a preview.
    let bridge: Window['parley'];
    const voice = { allowed: true, loud: true, progress: null as number | null, tracks: [] as MediaStreamTrack[], heard: [] as number[], write: async () => '' };
    Object.assign(window, { voice });
    navigator.mediaDevices.getUserMedia = async () => {
      const sound = new AudioContext(), tone = sound.createOscillator(), beat = sound.createOscillator(), volume = sound.createGain(), out = sound.createMediaStreamDestination();
      const size = sound.createGain();
      size.gain.value = volume.gain.value = voice.loud ? 0.15 : 0; // On and off, three times a second.
      beat.type = 'square';
      beat.frequency.value = 3;
      beat.connect(size).connect(volume.gain);
      tone.connect(volume).connect(out);
      tone.start();
      beat.start();
      voice.tracks.push(...out.stream.getTracks());
      return out.stream;
    };
    Object.defineProperty(window, 'parley', { get: () => bridge, set: (made) => {
      bridge = made;
      Object.assign(made.shell, { canDictate: true, allowMicrophone: async () => voice.allowed, readySpeech: async () => {}, speechProgress: async () => voice.progress, writeDown: async (audio: Float32Array) => { voice.heard.push(audio.length / 16000); return voice.write(); } });
    } });
  });
  await page.goto(app.url);
});
// A failure on GitHub's machine may not happen on yours, so say what was there to see. Then tidy up, so one failure doesn't cause the next.
afterEach(async (t) => {
  if (skip || !('passed' in t) || t.passed) return;
  console.log('On screen when it failed:', JSON.stringify(await page.evaluate(() => ({
    keyboard: document.activeElement?.id || document.activeElement?.className || document.activeElement?.tagName,
    message: document.querySelector<HTMLTextAreaElement>('#composer')?.value,
    conversations: [...document.querySelectorAll('.row')].map((r) => `${r.querySelector('b')?.textContent}${r.classList.contains('selected') ? ' (open)' : ''}`),
    panels: [...document.querySelectorAll('.panels [aria-pressed=true]')].map((b) => b.getAttribute('aria-label')),
    terminals: [...document.querySelectorAll('.shell')].map((e) => [...e.querySelectorAll('.xterm-rows > div')].map((r) => r.textContent!.trimEnd()).filter(Boolean).slice(-12)),
  }))));
  mock.release();
  // Never `null`, which is whatever this computer is set to. With Reduce Motion on, there's nothing to test.
  await page.setViewportSize({ width: 1320, height: 840 });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
  await page.reload();
});
after(async () => { await browser?.close(); await app?.close(); mock?.close(); });

const shot = async (name: string) => {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  for (const scheme of ['light', 'dark'] as const) { await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' }); await page.waitForTimeout(80); await page.screenshot({ path: path.join(shots, `${name}-${scheme}.png`) }); }
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
};
/** The message box puts its cursor in place a frame after it fills something in for you. Nobody types that soon, but a test can. */
const write = async (text: string) => { await page.evaluate(() => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)))); await page.locator('#composer').fill(text); };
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
  for (const name of ['Edit freely', 'Plan only', 'Allow everything']) {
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
  // On a slow computer it's already stretching the first time it can be seen, so look at the moment before.
  const born = rows[rows.indexOf(seen[0]!) - 1] ?? seen[0]!;
  assert.ok(Math.abs(born.width - 36) < 1 && Math.abs(born.height - 36) < 1 && seen[0]!.width < end.width * 0.3, `it starts as a circle: ${JSON.stringify([born, seen[0]])}`);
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
  await write('');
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
  await page.waitForFunction(() => document.activeElement?.id === 'composer');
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

  await write('Look at');
  await pick('Mention a project file');
  await page.getByRole('option', { name: 'store.js' }).click();
  assert.equal(await box.inputValue(), 'Look at @store.js ');
  await write('');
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
  const dots = await page.getByRole('button', { name: 'Options for From the top' }).evaluate((e) => { const { width, height } = e.querySelector('path')!.getBBox(); return { width, height }; });
  assert.ok(dots.height > 9 && dots.width < 1, 'the dots are one above the other');
  await page.getByRole('button', { name: 'Options for From the top' }).click();
  // The question appears inside the conversation's own box, and nothing around it moves.
  const boxes = () => page.locator('.row, .row .globe').evaluateAll((all) => all.map((e) => { const { x, y, width, height } = e.getBoundingClientRect(); return [x, y, width, height]; }));
  const before = await boxes();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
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
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await asking.getByRole('button', { name: 'Keep' }).click();
  // Clicking another conversation puts it back, and so does clicking the one you're already in.
  for (const from of ['From the top', 'other']) {
    const other = page.locator('.row').filter({ hasNotText: 'From the top' });
    await (from === 'other' ? other : page.locator('.row', { hasText: from })).locator('.row-main').click();
    await page.locator('.row', { hasText: 'From the top' }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await asking.waitFor();
    await other.locator('.row-main').click();
    await asking.waitFor({ state: 'detached' });
    await page.locator('.row.selected').filter({ hasNotText: 'From the top' }).waitFor();
    await page.waitForFunction(() => [...document.querySelectorAll('.row-main')].every((e) => getComputedStyle(e).opacity === '1'));
  }
  await page.locator('.row', { hasText: 'From the top' }).locator('.row-main').click();
  await page.locator('.row', { hasText: 'From the top' }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete' }).click();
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
      const meets = (at: 'x' | 'y', size: 'width' | 'height') => small[at] + small[size] > button[at] && small[at] < button[at] + button[size];
      assert.ok(small.width < box.width / 3 && meets('x', 'width') && meets('y', 'height'), `${name} grows out of its button`);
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
  await early(page.getByRole('menuitem', { name: 'Delete' }));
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
  const contrast = (a: string, b: string) => { const [x, y] = [luminance(a), luminance(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  /** A color from the theme, as the page works it out. */
  const named = (name: string) => page.evaluate((name) => { const e = document.body.appendChild(document.createElement('i')); e.style.color = `var(${name})`; const { color } = getComputedStyle(e); e.remove(); return color; }, name);
  const seen = { dark: new Set<string>(), light: new Set<string>() };
  for (const name of ['Purple', 'Pink', 'Orange', 'Green', 'Teal', 'Graphite', 'Black', 'White', 'Blue']) {
    await pick(name);
    for (const colorScheme of ['dark', 'light'] as const) {
      await page.emulateMedia({ colorScheme });
      const text = (selector: string) => page.locator(selector).first().evaluate((e) => getComputedStyle(e).color);
      const [row, words, sheet, edge] = [await color('.row.selected .highlight'), await named('--on'), await named('--page'), await named('--edge')];
      seen[colorScheme].add(row);
      assert.deepEqual([await color('.mine .bubble'), await text('.mine .bubble'), await text('.row.selected b')], [row, words, words]);
      assert.ok(contrast(row, words) >= 4.5, `Words are hard to read on ${name} in ${colorScheme}`);
      if (name !== 'Black' && name !== 'White') continue;
      assert.ok(contrast(await named('--tint'), sheet) >= 4.5, `Lines are hard to see with ${name} in ${colorScheme}`);
      assert.equal(edge !== 'rgba(0, 0, 0, 0)', contrast(row, sheet) < 1.5, `${name} has an edge only where it would disappear, in ${colorScheme}`);
    }
  }
  assert.deepEqual([seen.dark.size, seen.light.size], [9, 9]);
  // Each color in the menu looks the same whichever is chosen.
  const swatches = async () => { await page.getByRole('button', { name: 'Color theme' }).click(); const all = await page.locator('.menu .swatch').evaluateAll((all) => all.map((e) => { const { backgroundColor, boxShadow } = getComputedStyle(e); return backgroundColor + boxShadow; })); await page.keyboard.press('Escape'); return all; };
  const usual = await swatches();
  await pick('White');
  assert.deepEqual(await swatches(), usual);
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

test('the message box: its glowing border opens from the middle, and the send button fades to color', { skip }, async () => {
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
  assert.equal(border.closed, 'inset(-24px 50%)');
  const side = Number(/^inset\(-24px calc\(([\d.]+)% - [\d.]+px\)\)$/.exec(border.partly)?.[1]);
  assert.ok(side > 5 && side < 48, `partway there, the same on both sides: ${border.partly}`);
  assert.match(border.open, /^inset\(-24px( calc\(0% - 24px\))?\)$/, 'and all of the glow shows');
  assert.equal(await page.locator('.field').evaluate((e) => getComputedStyle(e, '::after').borderTopWidth), '2px');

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

interface PretendVoice { allowed: boolean; loud: boolean; progress: number | null; tracks: MediaStreamTrack[]; heard: number[]; write: () => Promise<string> }
/** What the pretend microphone and speech model do next. */
const voice = (change: Partial<Omit<PretendVoice, 'write'>> & { says?: string; fails?: string; slowly?: boolean }) => page.evaluate(({ says, fails, slowly, ...rest }) => {
  const v = (window as unknown as { voice: PretendVoice }).voice;
  Object.assign(v, rest);
  if (says !== undefined || fails) v.write = async () => { if (slowly) await new Promise((r) => { Object.assign(window, { finishWriting: r }); }); if (fails) throw new Error(fails); return says!; };
}, change);
const microphone = () => page.evaluate(() => { const v = (window as unknown as { voice: PretendVoice }).voice; return { on: v.tracks.some((t) => t.readyState === 'live'), heard: v.heard }; });
const finishWriting = async () => { await page.waitForFunction(() => 'finishWriting' in window); await page.evaluate(() => { (window as unknown as { finishWriting: () => void }).finishWriting(); Reflect.deleteProperty(window, 'finishWriting'); }); };
const listening = () => page.locator('.voice[data-stage=listening]').waitFor();

test('dictation: you talk, press return, and what you said is where the cursor was', { skip }, async () => {
  const box = page.locator('#composer'), bar = page.getByRole('group', { name: 'Dictation' });
  await voice({ says: 'fix the save button', slowly: true });
  await box.fill('Please  on the phone.');
  await box.evaluate((e) => (e as HTMLTextAreaElement).setSelectionRange(7, 7));
  await page.getByRole('button', { name: 'Dictate' }).click();
  await listening();
  assert.equal((await microphone()).on, true);
  assert.equal(await box.isVisible(), false, 'the sound takes the place of the text');
  assert.equal(await bar.getByRole('button', { name: 'Done' }).evaluate((e) => e === document.activeElement), true);
  await bar.getByText('0:01').waitFor();
  /** Whether any bar is at least half as tall as it can be. Silence is a row of dots. */
  const drawn = () => page.evaluate(() => { const c = document.querySelector<HTMLCanvasElement>('.voice canvas')!, { data } = c.getContext('2d')!.getImageData(0, Math.floor(c.height / 4), c.width, 1); return data.some((x) => x > 0); });
  for (let i = 0; i < 60 && !await drawn(); i++) await page.waitForTimeout(50);
  assert.equal(await drawn(), true, 'the wave shows how loud you are');
  const moved = await bar.locator('canvas').evaluate(async (e) => {
    const c = e as HTMLCanvasElement, seen: string[] = [];
    for (let i = 0; i < 31; i++) { await new Promise(requestAnimationFrame); seen.push(c.toDataURL()); }
    return seen.filter((x, i) => i && x !== seen[i - 1]).length;
  });
  assert.ok(moved > 24, `the wave glides: it moved in ${moved} of 30 frames`);

  await page.keyboard.press('Enter');
  await bar.getByText('Writing it down').waitFor();
  assert.equal((await microphone()).on, false, 'the microphone is off as soon as you’re done');
  assert.equal(await drawn(), true, 'the wave stays while it’s written down');
  await finishWriting();
  await bar.waitFor({ state: 'detached' });
  assert.equal(await box.inputValue(), 'Please fix the save button on the phone.');
  await page.waitForFunction(() => document.activeElement?.id === 'composer');
  assert.equal(await box.evaluate((e) => (e as HTMLTextAreaElement).selectionStart), 26);
  const { heard } = await microphone();
  assert.equal(heard.length, 1);
  assert.ok(heard[0]! > 0.9 && heard[0]! < 10, `it got ${heard[0]} seconds of sound`);

  // Control-D belongs to the Mac, which deletes the next letter with it. It mustn't turn on a microphone. The menu's ⌘D starts, and then finishes.
  await page.keyboard.press('Control+d');
  assert.equal(await bar.count(), 0);
  const command = () => page.evaluate(() => { window.dispatchEvent(new CustomEvent('parley-command', { detail: 'dictate' })); });
  await voice({ says: 'now' });
  await box.fill('Do it');
  await command();
  await listening();
  await bar.getByText('0:01').waitFor();
  await command();
  await bar.waitFor({ state: 'detached' });
  assert.equal(await box.inputValue(), 'Do it now');
  await write('');
});

test('dictation: the microphone turns into the check mark, then a ring, and back into the microphone', { skip }, async () => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.locator('#composer').fill('');
  await voice({ says: 'hello', slowly: true });
  await page.evaluate(() => { document.querySelector<HTMLElement>('#composer')!.focus(); });
  const [mic, done] = ['.field > .mic', '.voice-done'];
  const shape = (button: string) => page.locator(`${button} path`).evaluate((e) => getComputedStyle(e).getPropertyValue('d'));
  /** What the button that's there now looks like halfway, and once it's done. `starts` is how far from its place it began. */
  const bend = (button: string) => page.evaluate(async (button) => {
    let path: Element | null = null;
    for (let i = 0; i < 300 && !path?.getAnimations().length; i++) { await new Promise(requestAnimationFrame); path = document.querySelector(`${button} path`); }
    const e = path!.closest('button')!, bends = path!.getAnimations(), slides = e.getAnimations().filter((a) => !(a instanceof CSSTransition));
    for (const a of [...bends, ...slides]) { a.pause(); a.currentTime = 0; }
    const place = () => e.getBoundingClientRect().left, first = place();
    for (const a of bends) a.currentTime = 210;
    const halfway = getComputedStyle(path!).getPropertyValue('d');
    for (const a of [...bends, ...slides]) a.finish();
    return { halfway, to: getComputedStyle(path!).getPropertyValue('d'), first, last: place() };
  }, button);
  const still = () => page.waitForFunction((mic) => !document.querySelector(mic)!.getAnimations({ subtree: true }).length, mic);
  await still();
  const [from, at] = [await shape(mic), (await page.locator(mic).boundingBox())!.x];

  await page.locator(mic).click();
  const check = await bend(done);
  await listening();
  await page.locator('.voice').getByText('0:01').waitFor();
  await page.keyboard.press('Enter');
  const ring = await bend(done);
  await finishWriting();
  const again = await bend(mic);
  assert.equal(await page.locator('#composer').inputValue(), 'hello');

  const all = [from, check.halfway, check.to, ring.halfway, ring.to, again.halfway];
  assert.equal(new Set(all).size, all.length, 'each bends into the next');
  assert.equal(new Set(all.map((d) => d.match(/[ML]/g)!.join(''))).size, 1);
  assert.equal(again.to, from, 'and it ends up as the microphone it was');
  assert.ok(check.last > at + 20, 'the check mark is where Send was');
  assert.ok(Math.abs(check.first - at) < 1, 'it sets off from where the microphone was');
  assert.ok(Math.abs(again.first - check.last) < 1 && Math.abs(again.last - at) < 1, 'and goes back there');

  // With Reduce Motion, one simply takes the other's place.
  await still();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.locator(mic).click();
  await listening();
  assert.equal(await page.locator(done).evaluate((e) => e.getAnimations({ subtree: true }).length), 0);
  assert.equal(await shape(done), check.to);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator(mic).evaluate((e) => e.getAnimations({ subtree: true }).length), 0);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.locator('#composer').fill('');
});

test('dictation: cancelling, hearing nothing, being refused and trying again', { skip }, async () => {
  const box = page.locator('#composer'), bar = page.getByRole('group', { name: 'Dictation' }), start = page.getByRole('button', { name: 'Dictate' });
  await voice({ says: 'never mind', slowly: true });
  await box.fill('Keep this');
  await start.click();
  await listening();
  await page.keyboard.press('Escape');
  await bar.waitFor({ state: 'detached' });
  assert.equal((await microphone()).on, false);

  // Cancelled while it's being written down, it doesn't turn up later.
  await start.click();
  await listening();
  await bar.getByText('0:01').waitFor();
  await page.keyboard.press('Enter');
  await bar.getByText('Writing it down').waitFor();
  await bar.getByRole('button', { name: 'Cancel' }).click();
  await finishWriting();
  await page.waitForTimeout(100);
  assert.equal(await box.inputValue(), 'Keep this');

  const before = (await microphone()).heard.length;
  await voice({ loud: false });
  await start.click();
  await listening();
  await bar.getByText('0:01').waitFor();
  await page.keyboard.press('Enter');
  await page.getByText('Didn’t hear anything.').waitFor();
  assert.equal((await microphone()).heard.length, before, 'the model isn’t asked about silence');

  await voice({ loud: true, allowed: false });
  await start.click();
  await page.getByText('Parley can’t hear you without the microphone. To be asked again, click it once more.').waitFor();
  await bar.waitFor({ state: 'detached' });

  // The first time, it says what it's waiting for. If that fails, what you said is still there.
  await voice({ allowed: true, progress: 0.42, fails: 'Couldn’t download the speech model: the connection stalled.' });
  await start.click();
  await bar.getByText('First time only: getting the speech model, 42%').waitFor();
  await bar.getByText('0:01').waitFor();
  await page.keyboard.press('Enter');
  await page.getByText('the connection stalled').waitFor();
  await voice({ progress: null, says: 'please' });
  await bar.getByRole('button', { name: 'Try again' }).click();
  await bar.waitFor({ state: 'detached' });
  assert.equal(await box.inputValue(), 'Keep this please');
  assert.equal((await microphone()).on, false);
  await write('');
});

test('dictation: going to another conversation stops listening, and your words go to the one you were in', { skip }, async () => {
  const rows = page.locator('.row-main'), box = page.locator('#composer');
  assert.ok(await rows.count() > 1);
  await rows.nth(0).click();
  await voice({ says: 'for the first one' });
  await page.getByRole('button', { name: 'Dictate' }).click();
  await listening();
  await page.locator('.voice').getByText('0:01').waitFor();
  await rows.nth(1).click();
  await page.locator('.voice').waitFor({ state: 'detached' });
  await page.waitForFunction(() => (window as unknown as { voice: PretendVoice }).voice.tracks.every((t) => t.readyState === 'ended'));
  assert.equal(await box.inputValue(), '');
  await rows.nth(0).click();
  await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('#composer')!.value === 'for the first one');
  await write('');
});

test('choosing what Claude may do turns one icon into the other, and the effort and model buttons have a little fun', { skip }, async () => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const button = page.getByRole('button', { name: 'How much Claude can do without asking' });
  const was = await button.innerText();
  const icons: { from: string; halfway: string; to: string; turns: number }[] = [];
  for (const name of ['Edit freely', 'Plan only', 'Allow everything', 'Ask first', was]) {
    if (await button.innerText() === name) continue;
    await button.click();
    icons.push(await page.getByRole('menuitemradio', { name }).evaluate(async (item, name) => {
      const path = document.querySelector('.trust-icon path')!, shape = () => getComputedStyle(path).getPropertyValue('d');
      const from = shape();
      (item as HTMLElement).click();
      while (!document.querySelector('.composer-foot .chip')!.textContent!.includes(name)) await new Promise(requestAnimationFrame);
      shape();
      const [bend, turn] = [path.getAnimations(), path.closest('svg')!.getAnimations()];
      for (const a of bend) { a.pause(); a.currentTime = 210; }
      const halfway = shape();
      for (const a of [...bend, ...turn]) a.finish();
      return { from, halfway, to: shape(), turns: turn.length };
    }, name));
  }
  assert.ok(icons.length >= 3);
  for (const { from, halfway, to, turns } of icons) {
    assert.equal(new Set([from, halfway, to]).size, 3, 'it bends from one to the other');
    assert.equal(new Set([from, halfway, to].map((d) => d.match(/[ML]/g)!.join(''))).size, 1);
    assert.equal(turns, 1);
  }

  // Point at one and it pops up beside the words, does its thing, and stands still. The button only grows to the left.
  await page.mouse.move(600, 300);
  for (const [name, joke, wide, times] of [['Effort', '.arm', 14, [1]], ['Model', '.robot', 18, [1, 1]]] as const) {
    const chip = page.locator('.composer').getByRole('button', { name });
    if (!await chip.count()) continue;
    const right = async () => { const box = (await chip.boundingBox())!; return Math.round(box.x + box.width); };
    const before = await right();
    assert.equal(await chip.locator(joke).evaluate((e) => (e as HTMLElement).offsetWidth), 0);
    await chip.hover();
    await page.waitForFunction(([s, wide]) => document.querySelector<HTMLElement>(s)!.offsetWidth === wide, [joke, wide] as const);
    const moves = await chip.locator(joke).evaluate((e) => { const all = e.getAnimations({ subtree: true }).filter((a) => a instanceof CSSAnimation); for (const a of all) a.finish(); return all.map((a) => a.effect!.getTiming().iterations); });
    assert.deepEqual(moves, times);
    assert.equal(await right(), before);
    await page.mouse.move(600, 300);
    await page.waitForFunction((s) => document.querySelector<HTMLElement>(s)!.offsetWidth === 0, joke);
  }

  // The arm curls twice in one steady motion, without stopping or jumping, and is never closed off at the shoulder.
  await page.locator('.composer').getByRole('button', { name: 'Effort' }).hover();
  await page.waitForFunction(() => document.querySelector('.arm path')!.getAnimations().some((a) => a instanceof CSSAnimation));
  const flex = await page.locator('.arm path').evaluate((e) => {
    const flexing = e.getAnimations().find((a) => a instanceof CSSAnimation)!, all: string[] = [];
    flexing.pause();
    for (let t = 400; t < 2200; t += 20) { flexing.currentTime = t; all.push(getComputedStyle(e).getPropertyValue('d')); }
    flexing.finish();
    return [...all, getComputedStyle(e).getPropertyValue('d')];
  });
  assert.ok(flex.every((d) => (d.match(/M/g) ?? []).length === 1 && !/z/i.test(d)), 'one open line');
  const spots = flex.map((d) => { const n = d.match(/-?[\d.]+(e-?\d+)?/g)!.map(Number); return Array.from({ length: n.length / 2 }, (_, i) => [n[2 * i]!, n[2 * i + 1]!] as const); });
  const [top, under] = [spots[0]![0]!, spots[0]!.at(-1)!];
  assert.ok(Math.hypot(top[0] - under[0], top[1] - under[1]) > 5, 'with its two ends apart');
  const fist = spots.map((all) => Math.min(...all.map(([x]) => x)));
  const steps = fist.slice(1).map((x, i) => x - fist[i]!), ways = steps.filter((s) => Math.abs(s) > 0.02).map(Math.sign);
  assert.equal(ways.filter((w, i) => i && w !== ways[i - 1]).length, 2, 'curl, relax, curl');
  assert.ok(Math.max(...steps.slice(1).map((s, i) => Math.abs(s - steps[i]!))) < 0.2, 'no sudden change of speed');
  await page.mouse.move(600, 300);
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.arm')!).display === 'none');
  // Leave halfway through, and it carries on from there while it fades.
  await page.locator('.composer').getByRole('button', { name: 'Effort' }).hover();
  const halfway = await page.waitForFunction(() => {
    const e = document.querySelector('.arm path')!, flexing = e.getAnimations()[0];
    if (!flexing) return false;
    flexing.pause();
    flexing.currentTime = 1300;
    return getComputedStyle(e).getPropertyValue('d');
  });
  const fading = page.evaluate(async () => {
    const arm = document.querySelector<HTMLElement>('.arm')!, seen = new Set<string>();
    while (arm.closest('.chip')!.matches(':hover')) await new Promise(requestAnimationFrame);
    while (getComputedStyle(arm).display !== 'none') { seen.add(getComputedStyle(arm.querySelector('path')!).getPropertyValue('d')); await new Promise(requestAnimationFrame); }
    return [...seen];
  });
  await page.mouse.move(600, 300);
  assert.deepEqual(await fading, [await halfway.jsonValue()]);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.locator('.composer').getByRole('button', { name: 'Model' }).hover();
  assert.equal(await page.locator('.robot').isVisible(), false);
  await page.mouse.move(600, 300);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
});

test('the colored box glides to the conversation you choose, quicker the further it goes, and its globe spins once', { skip }, async () => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  while (await page.locator('.row').count() < 5) {
    const before = await page.locator('.row').count();
    await page.locator('.sidebar-top [aria-haspopup=menu]').click();
    await page.getByRole('menuitem', { name: /recipe-box/ }).click();
    await page.waitForFunction((n) => document.querySelectorAll('.row').length > n, before);
  }
  // One that's still sliding in brings its own colored box, so nothing would glide to it.
  await page.waitForFunction(() => ![...document.querySelectorAll('.row')].some((e) => e.getAnimations().length));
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
      const spun = spins.length === 1 && spins.every((s) => s.mine && s.once);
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
  const parts = { panel: '[data-panel=terminal]', terminal: '.xterm', mine: '.mine', theirs: '.theirs .bubble', send: '.send', icon: '.panels svg', name: '.panels span' };
  const widths = (seen: Awaited<ReturnType<typeof during>>, part: string) => new Set(seen.flatMap((s) => (s[part] ? [s[part].width] : [])));

  const opening = await during('Terminal', parts);
  assert.ok(steady(opening.map((s) => s.panel!.left), -1) && opening[0]!.panel!.left > 1200, 'it comes in from the side');
  assert.ok(opening.every((s) => s.panel!.top === 0), 'and straight across');
  assert.ok(steady(opening.map((s) => s.send!.right), -1), 'and the chat makes room');
  // The names beside the icons tuck away in step with it. If they went all at once, the icons would jump back.
  assert.ok(steady(opening.map((s) => s.icon!.left), -1) && steady(opening.map((s) => s.name!.width), -1), JSON.stringify(opening.map((s) => [s.icon!.left, s.name!.width])));
  assert.equal(opening.at(-1)!.name!.width, 0);
  for (const part of ['panel', 'theirs', 'mine']) assert.equal(widths(opening, part).size, 1, `${part} is laid out once`);
  const closing = await during('Terminal', parts);
  assert.ok(steady(closing.flatMap((s) => (s.panel ? [s.panel.left] : [])), 1), 'it goes back out the same way');
  assert.ok(steady(closing.map((s) => s.icon!.left), 1) && steady(closing.map((s) => s.name!.width), 1), 'and the names come back');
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

test('a project gets the color you choose, from the menu of any conversation in it', { skip }, async () => {
  const colors = () => page.locator('.row').evaluateAll((all) => all.map((e) => `${e.querySelector('.row-project span')!.textContent} ${e.querySelector<SVGElement>('.globe')!.style.getPropertyValue('--light')}`));
  const others = (all: string[]) => all.filter((c) => !c.startsWith('deal-sniper'));
  const before = await colors();
  await page.locator('.row', { hasText: 'deal-sniper' }).last().click({ button: 'right' });
  const choices = page.getByRole('group', { name: 'Color for deal-sniper' }).getByRole('menuitemradio');
  assert.equal(await choices.count(), 14);
  assert.equal(await page.getByRole('menuitemradio', { name: 'used by recipe-box' }).count(), 1);
  // It stays open, so you can try a few.
  for (const [name, color] of [['Black', '#1d1d1f'], ['White', '#a2a2ac'], ['Teal', '#00afa0']] as const) {
    await page.getByRole('menuitemradio', { name }).click();
    await page.waitForFunction((c) => [...document.querySelectorAll('.row')].filter((e) => e.textContent!.includes('deal-sniper')).every((e) => e.querySelector<SVGElement>('.globe')!.style.getPropertyValue('--light') === c), color);
    assert.equal(await page.getByRole('menuitemradio', { checked: true }).getAttribute('aria-label'), name);
  }
  assert.deepEqual(others(await colors()), others(before));
  // The arrow keys go along the colors, and up and down by line. The first press only shows where you are.
  const at = () => page.evaluate(() => document.activeElement!.getAttribute('aria-label') ?? document.activeElement!.textContent);
  const seen: (string | null)[] = [];
  for (const key of ['ArrowRight', 'ArrowRight', 'ArrowRight', 'ArrowUp', 'ArrowUp', 'ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown']) { await page.keyboard.press(key); seen.push(await at()); }
  assert.deepEqual([...seen.slice(0, 8), seen[10]], ['Teal', 'Sky blue', 'Blue, used by recipe-box', 'Red', 'Delete', 'Rename', 'Rename', 'Delete', 'Rename']);
  await page.keyboard.press('Escape');
  await page.getByRole('menu').waitFor({ state: 'detached' });
});

test('each conversation has its own panels, and finds them as it left them', { skip }, async () => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const open = () => page.locator('.panels [aria-pressed=true]:not([aria-label="Show all"])').evaluateAll((all) => all.map((b) => b.getAttribute('aria-label')!.split(',')[0]));
  const settled = () => page.waitForFunction(() => document.querySelector<HTMLElement>('.app')!.dataset.sliding === undefined && !document.querySelector('.gliding'));
  const [a, b] = await page.locator('.row').evaluateAll((all) => all.map((e) => (e as HTMLElement).dataset.id!)) as [string, string];
  const row = (id: string) => page.locator(`.row[data-id="${id}"] .row-main`);
  const go = async (id: string) => { await row(id).click(); await page.locator(`.row.selected[data-id="${id}"]`).waitFor(); await settled(); };
  const toggle = async (name: string) => { await page.locator('.panels').getByRole('button', { name }).click(); await settled(); };
  for (const id of [a, b]) { await go(id); for (const name of await open()) await toggle(name!); }

  await go(a);
  await toggle('Terminal');
  await page.locator('.xterm-rows').getByText(/[$#]/).first().waitFor();
  await page.locator('.xterm').click();
  await page.keyboard.type('echo mine-$((40+2))\n');
  await page.locator('.xterm-rows').getByText('mine-42').waitFor();
  const edge = (await page.getByRole('separator', { name: 'Resize panels' }).boundingBox())!;
  await page.mouse.move(edge.x + 5, 300); await page.mouse.down(); await page.mouse.move(edge.x - 55, 300, { steps: 3 }); await page.mouse.up();
  const width = await page.locator('.inspector').evaluate((e) => (e as HTMLElement).offsetWidth);
  assert.equal(width, 580);

  // Going to another conversation, its panels are simply there or not. Nothing slides, and a slide that's still going is cut short.
  const started: string[] = [];
  const note = (r: { postData(): string | null; url(): string }) => { if (/term/.test(r.url() + (r.postData() ?? ''))) started.push(r.postData() ?? ''); };
  page.on('request', note);
  const looks = await page.evaluate(async ([a, b]) => {
    const press = async (selector: string) => { document.querySelector<HTMLElement>(selector)!.click(); await new Promise(requestAnimationFrame); };
    const look = () => ({
      panels: document.querySelectorAll('[data-panel]').length, left: document.querySelectorAll('.fading').length, right: document.querySelector('main')!.getBoundingClientRect().right,
      // Not counting the message box's border, which opens because the box takes the keyboard.
      moving: document.getAnimations().filter((x) => (x as CSSTransition).transitionProperty !== 'clip-path' && (x.effect as KeyframeEffect).target!.closest('.inspector, .top, .paper, .composer-row')).length,
    });
    const row = (id: string) => `.row[data-id="${id}"] .row-main`;
    const seen = [look()];
    await press(row(b)); seen.push(look());
    await press(row(a)); seen.push(look());
    await press('[aria-label="Close Terminal"]');
    const closing = look();
    await press(row(b)); seen.push(look());
    return { seen, closing };
  }, [a, b] as const);
  const [beside, none] = [{ panels: 1, left: 0, right: 1320 - width, moving: 0 }, { panels: 0, left: 0, right: 1320, moving: 0 }];
  assert.deepEqual(looks.seen, [beside, none, beside, none]);
  assert.ok(looks.closing.panels === 1 && looks.closing.moving > 0, 'though closing one yourself still slides');
  await go(a);
  assert.deepEqual(await open(), []);
  await toggle('Terminal');

  await go(b);
  assert.deepEqual(await open(), []);
  assert.equal(await page.locator('.inspector').count(), 0);
  page.off('request', note);
  assert.deepEqual(started.filter((r) => r.includes(b)), [], 'no terminal was started where none was opened');
  await go(a);
  assert.equal(await page.locator('.inspector').evaluate((e) => (e as HTMLElement).offsetWidth), width, 'as wide as you made it');
  await go(b);
  await toggle('Preview');
  await toggle('Changes');
  await go(a);
  assert.deepEqual(await open(), ['Terminal']);
  await page.locator('.xterm-rows').getByText('mine-42').waitFor();

  // Still so after a restart, in the order you opened them.
  await page.reload();
  await go(b);
  const tops = await page.locator('[data-panel]').evaluateAll((all) => all.map((e) => [(e as HTMLElement).dataset.panel, e.getBoundingClientRect().top] as const));
  assert.deepEqual(tops.toSorted((x, y) => x[1] - y[1]).map(([p]) => p), ['preview', 'changes']);
  await go(a);
  assert.deepEqual(await open(), ['Terminal']);

  // A new conversation starts with none. Deleting one that has some leaves the next as it was, and nothing behind.
  await page.locator('.sidebar-top [aria-haspopup=menu]').click();
  await page.getByRole('menuitem', { name: /recipe-box/ }).click();
  await page.waitForFunction((n) => document.querySelector<HTMLElement>('.row.selected')?.dataset.id !== n, a);
  await settled();
  assert.deepEqual(await open(), []);
  await toggle('Changes');
  const fresh = (await page.locator('.row.selected').getAttribute('data-id'))!;
  await page.locator(`.row[data-id="${fresh}"]`).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await row(fresh).waitFor({ state: 'detached' });
  await settled();
  const kept = await page.evaluate(() => JSON.parse(localStorage.getItem('panels')!));
  const now = (await page.locator('.row.selected').getAttribute('data-id'))!;
  assert.deepEqual((await open()).toSorted(), ((kept[now] ?? []) as string[]).map((p) => p[0]!.toUpperCase() + p.slice(1)).toSorted());
  assert.ok(!(fresh in kept) && a in kept);
});

/** Start a conversation in the usual project, and wait until it's there. */
const another = async () => {
  const was = await page.locator('.row.selected').getAttribute('data-id');
  await page.locator('.sidebar-top [aria-haspopup=menu]').click();
  await page.getByRole('menuitem', { name: /recipe-box/ }).click();
  await page.waitForFunction((id) => document.querySelector<HTMLElement>('.row.selected')?.dataset.id !== id, was);
  await page.getByText('What should we build?').waitFor();
  return (await page.locator('.row.selected').getAttribute('data-id'))!;
};
/** On every frame until you call what this returns: the cards' heights and whether each is out of use, and where your message and the three dots are. */
const watchCards = async () => {
  await page.evaluate(() => {
    const seen: object[] = [];
    let frame = requestAnimationFrame(function look() {
      const box = document.querySelector('.thread')!;
      seen.push({ cards: [...box.querySelectorAll<HTMLElement>('.card')].map((c) => [c.offsetHeight, c.inert]), message: [...box.querySelectorAll('.mine')].at(-1)?.getBoundingClientRect().top, dots: box.querySelector('.dots')?.closest('.theirs')!.getBoundingClientRect().top });
      frame = requestAnimationFrame(look);
    });
    Object.assign(window, { seenCards: () => { cancelAnimationFrame(frame); return seen; } });
  });
  return () => page.evaluate(() => (window as unknown as { seenCards: () => { cards: [number, boolean][]; message: number; dots?: number }[] }).seenCards());
};
const still = () => page.waitForFunction(() => !document.querySelector('.card[data-moving], .bubble[data-growing]'));
/** No step goes the wrong way. */
const oneWay = (n: number[], way: 1 | -1) => n.every((x, i) => i === 0 || (x - n[i - 1]!) * way >= -1.01);

test('a request opens up from a circle, and folds away once it’s answered', { skip }, async () => {
  const first = await another();
  let seen = await watchCards();
  await say('Please add notes.');
  await page.locator('.card').waitFor();
  await still();
  let tall = (await seen()).flatMap((f) => f.cards.map(([h]) => h));
  const full = tall.at(-1)!;
  assert.ok(tall[0]! < 60 && full > 150, `from ${tall[0]} to ${full}`);
  assert.ok(oneWay(tall, 1) && tall.filter((h) => h > 60 && h < full - 5).length >= 3, `it grows bit by bit: ${tall.join(' ')}`);

  // One that's waiting is just there when you come back to it.
  await another();
  seen = await watchCards();
  await page.locator(`.row[data-id="${first}"]`).click();
  await page.locator('.card').waitFor();
  await page.waitForTimeout(150);
  assert.deepEqual([...new Set((await seen()).flatMap((f) => f.cards.map(([h]) => h)))], [full]);

  // Room for "No, do this instead" is made smoothly, and given back.
  seen = await watchCards();
  await page.getByRole('button', { name: 'No', exact: true }).click();
  await page.locator('.refuse').waitFor();
  await still();
  tall = (await seen()).flatMap((f) => f.cards.map(([h]) => h));
  const more = tall.at(-1)!;
  assert.ok(more > full + 15 && oneWay(tall, 1) && tall.filter((h) => h > full + 2 && h < more - 2).length >= 2, `it makes room: ${tall.join(' ')}`);
  await page.keyboard.press('Escape');
  await page.waitForFunction((h) => document.querySelector<HTMLElement>('.card')!.offsetHeight === h, full);

  // Answered. The reply is kept back, so there are only the dots below it.
  const go = mock.hold();
  seen = await watchCards();
  await page.getByRole('button', { name: 'Allow', exact: true }).click();
  await page.locator('.card').waitFor({ state: 'detached' });
  await page.waitForTimeout(100);
  const frames = await seen(), folding = frames.filter((f) => f.cards[0]?.[1]);
  tall = folding.map((f) => f.cards[0]![0]);
  assert.ok(oneWay(tall, -1) && tall.filter((h) => h > 5 && h < full - 5).length >= 3 && tall.at(-1)! < 40, `it folds bit by bit: ${tall.join(' ')}`);
  const apart = frames.filter((f) => f.dots !== undefined).map((f) => f.dots! - f.message);
  assert.ok(apart.length > 5 && oneWay(apart, -1), `the dots only ever move up: ${apart.map(Math.round).join(' ')}`);
  const gone = frames.findLastIndex((f) => f.cards.length), before = frames[gone]!, after = frames[gone + 1]!;
  assert.ok(Math.abs((after.dots! - after.message) - (before.dots! - before.message)) < 6, `and don’t drop into a gap once it’s gone: ${apart.map(Math.round).join(' ')}`);
  go();
  await thread().getByText('Added notes.md.').waitFor();
  assert.ok(existsSync(path.join(project, 'notes.md')));
});

test('a request can be answered before it has finished opening, and doesn’t move at all if you’d rather it didn’t', { skip }, async () => {
  await another();
  // Pressed the moment it turns up, which is well before it's open.
  await page.evaluate(() => {
    const watch = new MutationObserver(() => { if (document.querySelector('.card')) { watch.disconnect(); requestAnimationFrame(() => { document.querySelector<HTMLElement>('.card [data-allow]')!.click(); }); } });
    watch.observe(document.querySelector('.thread')!, { childList: true, subtree: true });
  });
  await say('Please add notes.');
  await thread().getByText('Added notes.md.').waitFor();
  await page.locator('.card').waitFor({ state: 'detached' });

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await another();
  const seen = await watchCards();
  await say('Please add notes.');
  await page.getByRole('button', { name: 'Allow', exact: true }).click();
  await page.locator('.card').waitFor({ state: 'detached' });
  assert.equal(new Set((await seen()).flatMap((f) => f.cards.map(([h]) => h))).size, 1);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await idle();
});

test('a plan stays to be read once you’ve approved it, and only its buttons fold away', { skip }, async () => {
  await another();
  await page.getByRole('button', { name: 'How much Claude can do without asking' }).click();
  await page.getByRole('menuitemradio', { name: /Plan only/ }).click();
  await say('Make a plan, please.');
  const card = page.getByRole('region', { name: 'Plan' });
  await card.getByRole('button', { name: 'Approve plan' }).waitFor();
  await still();
  const full = await card.evaluate((e: HTMLElement) => e.offsetHeight);
  const seen = await watchCards();
  await card.getByRole('button', { name: 'Approve plan' }).click();
  await card.getByText('You approved this plan').waitFor();
  await still();
  const tall = (await seen()).flatMap((f) => f.cards.map(([h]) => h)), end = tall.at(-1)!;
  assert.ok(end < full - 5 && oneWay(tall, -1) && tall.some((h) => h > end + 2 && h < full - 2), `bit by bit: ${tall.join(' ')}`);
  assert.match(await card.innerText(), /Move to click\s+Listen for click\./);
  await thread().getByText('On it.').waitFor();
});

test('Claude Code is started when you reach for the message box or type, not when you only look', { skip }, async () => {
  const calls: string[] = [];
  const note = (r: { postData(): string | null; url(): string }) => { if (r.url().endsWith('/call')) { const { method, args } = JSON.parse(r.postData()!); if (method === 'getReady') calls.push(args[0]); } };
  await page.mouse.move(660, 300);
  const [a, b] = [await another(), await another()];
  page.on('request', note);
  const asked = async (n: number) => { for (let i = 0; i < 100 && calls.length < n; i++) await page.waitForTimeout(50); };
  const go = async (id: string) => { await page.locator(`.row[data-id="${id}"]`).click(); await page.waitForFunction((x) => document.querySelector<HTMLElement>('.row.selected')?.dataset.id === x, id); await page.waitForTimeout(100); };
  await go(a);
  await go(b);
  assert.deepEqual(calls, [], 'looking starts nothing');
  await page.getByRole('textbox', { name: 'Message' }).hover();
  await page.keyboard.type('Hello');
  await asked(1);
  assert.deepEqual(calls, [b], 'once is enough');
  await page.mouse.move(660, 300);
  await go(a);
  await page.keyboard.type('H');
  await asked(2);
  assert.deepEqual(calls, [b, a]);
  page.off('request', note);
});

test('Claude can start before you send: off unless you turn it on, once you pause, and only if the message is still the same', { skip }, async () => {
  const box = page.locator('#composer'), send = page.getByRole('button', { name: 'Send' }), started = page.locator('.send[data-started]');
  const asked = (words: string) => mock.requests.filter((r: { messages: unknown }) => JSON.stringify(r.messages).includes(words)).length;
  const soon = async (is: () => boolean) => { for (let i = 0; i < 200 && !is(); i++) await page.waitForTimeout(25); assert.ok(is()); };
  const turn = async (on: boolean) => {
    await page.locator('.composer').getByRole('button', { name: 'Model' }).click();
    const item = page.getByRole('menuitemcheckbox', { name: /Start before you send/ });
    assert.equal(await item.getAttribute('aria-checked'), String(!on));
    await item.click();
    assert.equal(await item.getAttribute('aria-checked'), String(on), 'the menu stays open to show it');
    await page.keyboard.press('Escape');
  };
  await page.mouse.move(660, 300);
  await another();
  await write('Is the kettle on');
  await page.waitForTimeout(1500);
  assert.equal(asked('Is the kettle on'), 0, 'it’s off to begin with');

  await turn(true);
  await started.waitFor();
  await soon(() => asked('Is the kettle on') === 1);
  assert.equal(await page.locator('.mine').count(), 0);
  await box.press('Enter');
  await page.locator('.theirs').last().getByText('Happy to help').waitFor();
  await idle();
  assert.equal(asked('Is the kettle on'), 1, 'its reply is the one that was already on its way');
  assert.equal(await started.count(), 0);

  // Another word and it's thrown away. Three tries for one message are enough, and commands are never tried.
  await page.reload();
  await page.locator('.mine').last().waitFor();
  for (const [i, words] of ['Now the first', 'Now the second', 'Now the third'].entries()) {
    await write(words);
    await started.waitFor();
    await box.press('End');
    await box.pressSequentially('x');
    await started.waitFor({ state: 'detached' });
    assert.equal(await page.locator('.mine').count(), 1, `try ${i + 1}`);
  }
  await write('Now the fourth');
  await page.waitForTimeout(1400);
  assert.equal(asked('Now the fourth'), 0);
  await send.hover();
  await started.waitFor(); // Pointing at Send means it's as good as sent.
  await page.mouse.move(660, 300);
  await write('');
  await started.waitFor({ state: 'detached' });
  await write('/compact');
  await page.waitForTimeout(1400);
  assert.equal(await started.count(), 0);
  await write('');

  // It belongs to the conversation you're in, and goes when you turn it off.
  await write('Something for later');
  await started.waitFor();
  await page.locator('.row:not(.selected) .row-main').first().click();
  await started.waitFor({ state: 'detached' });
  await write('Something for now');
  await started.waitFor();
  await turn(false);
  await started.waitFor({ state: 'detached' });
  await write('Nothing early any more');
  await page.waitForTimeout(1400);
  assert.equal(asked('Nothing early any more'), 0);

  // If it can't, it says so once.
  await page.evaluate(() => { const w = window as unknown as { asks: number }; w.asks = 0; window.parley.engine.thinkAhead = async (_id, text) => { if (text) w.asks++; return 'hooks'; }; });
  await turn(true);
  await page.getByText('You have hooks set up').waitFor();
  await write('And another one');
  await page.waitForTimeout(1400);
  assert.equal(await page.evaluate(() => (window as unknown as { asks: number }).asks), 1);
  await turn(false);
  await write('');
  await page.reload();
});

test('deleting the conversation you’re in takes you to the one that takes its place', { skip }, async () => {
  const ids = () => page.locator('.row').evaluateAll((all) => all.map((e) => (e as HTMLElement).dataset.id!));
  const row = (id: string) => page.locator(`.row[data-id="${id}"]`);
  const at = (id: string) => row(id).evaluate((e) => e.getBoundingClientRect().top);
  const open = async (id: string) => { await row(id).locator('.row-main').click(); await page.locator(`.row.selected[data-id="${id}"]`).waitFor(); };
  const remove = async (id: string) => {
    await row(id).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await row(id).waitFor({ state: 'detached' });
    return (await page.locator('.row.selected').getAttribute('data-id'))!;
  };
  for (let i = 0; i < 6; i++) await another();
  const [a, b, c, d, e, f] = await ids() as [string, string, string, string, string, string];

  await open(b);
  const place = await at(b);
  assert.equal(await remove(b), c, 'the one below');
  assert.equal(await at(c), place, 'so the colored box stays where it is');
  assert.equal(await remove(a), c, 'deleting another one leaves you where you are');

  // In a search it's the next one you found, and once there are none it's the next in the whole list.
  await page.evaluate(async ([c, e]) => { await window.parley.engine.rename(c!, 'Kiwi one'); await window.parley.engine.rename(e!, 'Kiwi two'); }, [c, e]);
  await page.getByRole('button', { name: 'Search' }).click();
  await page.getByRole('searchbox').fill('kiwi');
  await row(d).waitFor({ state: 'detached' });
  assert.deepEqual(await ids(), [c, e]);
  assert.equal(await remove(c), e);
  await row(e).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByText('Nothing matches “kiwi”').waitFor();
  await page.getByRole('searchbox').press('Escape');
  await page.locator(`.row.selected[data-id="${f}"]`).waitFor();

  // The last one has none below it.
  const all = await ids(), [above, last] = all.slice(-2) as [string, string];
  await open(last);
  assert.equal(await remove(last), above);
});

test('nothing went wrong in the console along the way', { skip }, () => { assert.deepEqual(problems, []); });
