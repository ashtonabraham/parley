// Records docs/demo.webm: the real app and CLI, with scripted model replies.
//   npm run build && node scripts/demo.ts
//   (THEME=dark for the dark version)
//   ffmpeg -i docs/demo.webm -pix_fmt yuv420p docs/demo.mp4
import { mkdtempSync, renameSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Locator } from 'playwright';
import { claudePath, mockEnv, tempDir } from '../test/support/claude-env.ts';
import { startMock } from '../test/support/mock-anthropic.mjs';
import { agent, makeProject, title } from '../test/support/scenario.mjs';
import { serve } from './browser.ts';

const size = { width: 1600, height: 960 };
const project = makeProject(tempDir('demo'));
const mock = await startMock(agent(project), { delay: 45, title });
const env = { ...mockEnv(mock.url), PS1: 'recipe-box $ ', SHELL: '/bin/sh' };
const app = await serve({ dir: tempDir('data'), env, command: claudePath!, pick: () => project });
const videos = mkdtempSync(path.join(os.tmpdir(), 'parley-video-'));
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: size, recordVideo: { dir: videos, size }, colorScheme: process.env.THEME === 'dark' ? 'dark' : 'light' });
const page = await context.newPage();
await page.goto(app.url);
await page.evaluate(() => {
  const c = document.createElement('div');
  c.id = 'cursor';
  c.style.cssText = 'position:fixed;z-index:99;left:640px;top:700px;width:22px;height:22px;pointer-events:none;transition:left .55s cubic-bezier(.3,.7,.2,1),top .55s cubic-bezier(.3,.7,.2,1),scale .12s';
  c.innerHTML = '<svg viewBox="0 0 22 22"><path d="M4 2v15l4-3.6 2.6 6 2.7-1.2-2.6-5.8h5.6Z" fill="#111" stroke="#fff" stroke-width="1.4"/></svg>';
  document.body.append(c);
});
const rest = (ms: number) => page.waitForTimeout(ms);
const click = async (target: Locator) => {
  await target.waitFor();
  const b = (await target.boundingBox())!;
  await page.evaluate(([x, y]) => { const c = document.getElementById('cursor')!; c.style.left = `${x}px`; c.style.top = `${y}px`; }, [b.x + b.width / 2, b.y + b.height / 2]);
  await rest(650);
  await page.evaluate(() => { const c = document.getElementById('cursor')!; c.style.scale = '.8'; setTimeout(() => { c.style.scale = '1'; }, 130); });
  await target.click();
};
const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });

await rest(900);
await click(button('Choose a folder'));
await rest(500);
await page.getByRole('textbox', { name: 'Message' }).pressSequentially('The save button does nothing on my phone. Can you fix it?', { delay: 32 });
await rest(250);
await page.keyboard.press('Enter');
await page.getByRole('heading', { name: 'Make this edit?' }).waitFor();
await rest(1700);
await click(button('Allow'));
await page.getByRole('heading', { name: 'Run this command?' }).waitFor();
await rest(900);
await click(button('Allow'));
await page.getByRole('log').getByText(/^Finished/).waitFor();
await rest(1300);
await click(button(/^Changes/));
await rest(1200);
await click(page.getByRole('checkbox', { name: 'Reviewed' }));
await click(page.getByRole('textbox', { name: 'Commit message' }));
await page.keyboard.type('Fix saving on phones', { delay: 30 });
await click(button('Commit 1 file'));
await rest(1100);
await click(button('Show all'));
await rest(900);
await click(page.locator('.xterm'));
await page.keyboard.type('npm run dev\n', { delay: 40 });
await page.frameLocator('iframe').getByRole('button', { name: 'Save recipe' }).waitFor();
await rest(900);
await click(page.frameLocator('iframe').getByRole('button', { name: 'Save recipe' }));
await rest(2200);

const video = page.video()!;
await context.close();
renameSync(await video.path(), 'docs/demo.webm');
await browser.close();
await app.close();
mock.close();
