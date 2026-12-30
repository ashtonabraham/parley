// The actual desktop app: Electron, its bridge and the native terminal.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ElectronApplication, Page } from 'playwright';
import { claudePath, mockEnv, tempDir } from './support/claude-env.ts';
import { startMock } from './support/mock-anthropic.mjs';
import { agent, makeProject, title } from './support/scenario.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const electron: string | null = process.env.ELECTRON ?? await import('electron').then((m) => m.default as unknown as string, () => null);
const launcher = await import('playwright').then((p) => p._electron, () => null);
const skip = !electron || !existsSync(electron) ? 'Electron is not installed' : !launcher ? 'Playwright is not installed' : !claudePath ? 'Claude Code is not installed'
  : !existsSync(path.join(root, 'dist/main.cjs')) ? 'Run npm run build first' : process.platform === 'linux' && !process.env.DISPLAY ? 'There is no display' : false;

let mock: Awaited<ReturnType<typeof startMock>>;
let app: ElectronApplication;
let page: Page;
let env: Record<string, string>;
const copy = tempDir('app');
const data = tempDir('userdata');
const args = [copy, '--no-sandbox', '--mute-audio', '--use-fake-device-for-media-stream', `--user-data-dir=${data}`];

before(async () => {
  if (skip) return;
  cpSync(path.join(root, 'dist'), path.join(copy, 'dist'), { recursive: true });
  cpSync(path.join(root, 'package.json'), path.join(copy, 'package.json'));
  symlinkSync(path.join(root, 'node_modules'), path.join(copy, 'node_modules'));
  const project = makeProject(tempDir('proj'));
  mock = await startMock(agent(project), { title });
  env = { ...mockEnv(mock.url), DISPLAY: process.env.DISPLAY ?? '', XAUTHORITY: process.env.XAUTHORITY ?? '' } as Record<string, string>;
  app = await launcher!.launch({ executablePath: electron!, args, env, colorScheme: null }); // Playwright would force light.
  await app.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }); }, project);
  page = await app.firstWindow();
});
after(() => {
  mock?.close();
  try { execFileSync('pkill', ['-f', data]); } catch { /* Nothing left running. */ }
});

test('the app opens a project and gets a reply', { skip }, async () => {
  await page.getByRole('button', { name: 'Choose a folder' }).click();
  await page.getByText('What should we build?').waitFor();
  await page.getByRole('textbox', { name: 'Message' }).fill('Hello again');
  await page.keyboard.press('Enter');
  await page.getByRole('log').getByText('What would you like to change?').waitFor();
  await page.getByRole('button', { name: 'Effort' }).waitFor();
  await page.getByRole('heading', { name: 'A quick hello' }).waitFor();
});

test('you can type in the terminal straight away, and after clicking elsewhere and back', { skip }, async () => {
  await page.getByRole('button', { name: 'Terminal' }).click();
  await page.locator('.xterm-rows').getByText(/[$#%]/).first().waitFor();
  await page.keyboard.type('echo first-$((40+2))\n');
  await page.locator('.xterm-rows').getByText('first-42', { exact: true }).waitFor();
  await page.getByRole('textbox', { name: 'Message' }).click();
  await page.locator('.xterm').click();
  await page.keyboard.type('echo second-$((40+3))\n');
  await page.locator('.xterm-rows').getByText('second-43', { exact: true }).waitFor();
});

test('dictation: Parley may use the microphone, and nothing else may, and what you say ends up in the message', { skip: skip || ((process.platform !== 'darwin' || process.arch !== 'arm64') && 'Only for Macs with Apple silicon') }, async () => {
  // Electron makes the sound by itself (see args), and macOS's own question is answered here. The speech model is pretend, but the rest is real.
  await app.evaluate(({ systemPreferences }) => { systemPreferences.getMediaAccessStatus = () => 'not-determined'; systemPreferences.askForMediaAccess = async (kind) => kind === 'microphone'; });
  const { WHISPER } = await import('../src/main/speech.ts');
  for (const { name } of WHISPER.files) { const to = path.join(data, 'speech/whisper-small', name); mkdirSync(path.dirname(to), { recursive: true }); writeFileSync(to, ''); }
  writeFileSync(path.join(copy, 'dist/listener.cjs'), `process.on('disconnect', () => process.exit()); process.on('message', ({ id, audio, language }) => process.send({ id, text: [audio.constructor.name, audio.length > 8000, audio.some((x) => x !== 0), language.length].join(' ') })); process.send({ ready: true });`);
  await page.getByRole('button', { name: 'Dictate' }).click();
  await page.locator('.voice[data-stage=listening]').waitFor();
  await page.locator('.voice').getByText('0:02').waitFor();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('#composer')!.value !== '');
  assert.equal(await page.locator('#composer').inputValue(), 'Float32Array true true 2');
  await page.locator('#composer').fill('');
  assert.equal(await page.evaluate(() => navigator.mediaDevices.getUserMedia({ video: true }).then(() => 'allowed', (err: Error) => err.name)), 'NotAllowedError', 'no camera');
  assert.equal(await page.evaluate(() => navigator.mediaDevices.getUserMedia({ video: true, audio: true }).then(() => 'allowed', (err: Error) => err.name)), 'NotAllowedError', 'not even with the microphone');
  assert.equal(await app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.items.flatMap((i) => i.submenu?.items ?? []).find((i) => i.label === 'Dictate')?.accelerator), 'Cmd+D');
});

test('a second terminal can use the other shell, next to the first', { skip }, async () => {
  const front = page.locator('.shell:not(.behind)');
  await page.getByRole('button', { name: 'New terminal' }).click();
  await page.getByRole('menuitem', { name: 'zsh' }).click();
  await page.getByRole('button', { name: 'zsh', exact: true }).waitFor();
  await front.locator('.xterm.focus').waitFor();
  await page.keyboard.type('echo "in ${ZSH_VERSION:+zsh}${BASH_VERSION:+bash}"\n');
  await front.getByText('in zsh', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Close zsh' }).click();
  await front.locator('.xterm-rows').getByText('second-43', { exact: true }).waitFor();
});

test('no button in the title bar is lost to moving the window', { skip }, async () => {
  await page.getByRole('button', { name: 'New terminal' }).click();
  await page.getByRole('menuitem', { name: 'zsh' }).click();
  await page.getByRole('button', { name: 'zsh', exact: true }).waitFor();
  // The window takes these clicks before the page sees them, which Playwright's clicks skip. So work out
  // what it would do: every box is marked drag, no-drag or neither, and where they overlap the last one wins.
  const { checked, lost } = await page.evaluate(() => {
    const boxes: { r: DOMRect; drag: boolean }[] = [];
    const add = (el: Element, pseudo?: string) => {
      const css = getComputedStyle(el, pseudo);
      const region = css.getPropertyValue('-webkit-app-region');
      if (css.visibility === 'visible' && region !== 'none' && (!pseudo || css.content !== 'none')) boxes.push({ r: el.getBoundingClientRect(), drag: region === 'drag' });
    };
    const walk = (el: Element) => { add(el); add(el, '::before'); for (const child of el.children) walk(child); add(el, '::after'); };
    const bars = [...document.querySelectorAll('.drag')];
    bars.forEach(walk);
    const buttons = bars.flatMap((bar) => [...bar.querySelectorAll('button')]);
    const taken = (b: Element) => { const r = b.getBoundingClientRect(); const [x, y] = [r.x + r.width / 2, r.y + r.height / 2]; return boxes.findLast((o) => x > o.r.left && x < o.r.right && y > o.r.top && y < o.r.bottom)?.drag; };
    const name = (b: Element) => b.getAttribute('aria-label') ?? b.textContent;
    return { checked: buttons.map(name), lost: buttons.filter(taken).map(name) };
  });
  for (const name of ['Search', 'New conversation', 'Terminal', 'zsh', 'Show two at once', 'Close Terminal']) assert.ok(checked.includes(name), `${name} is in a title bar`);
  assert.deepEqual(lost, []);
  await page.getByRole('button', { name: 'Close zsh' }).click();
});

test('one click switches light and dark, it reaches the terminal, and is remembered', { skip }, async () => {
  const isDark = (p: Page) => p.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches);
  const background = (selector: string) => page.locator(selector).first().evaluate((e) => getComputedStyle(e).backgroundColor);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  if (await isDark(page)) { await page.getByRole('button', { name: 'Switch to light' }).click(); await page.locator('.moon').waitFor(); await page.locator('.moon .disc').evaluate((e) => { for (const a of e.getAnimations()) a.finish(); }); }
  for (const [name, dark, main, terminal] of [['dark', true, 'rgb(30, 30, 31)', 'rgb(30, 30, 30)'], ['light', false, 'rgb(255, 255, 255)', 'rgb(255, 255, 255)']] as const) {
    // The moon bends into the sun, or back: a shape partway between the two. It's quick, so look from the moment of the click.
    const { moving, shapes } = await page.getByRole('button', { name: `Switch to ${name}` }).evaluate(async (button, sun) => {
      const e = button.querySelector('.disc')!;
      button.click();
      while (!e.closest(sun ? '.sun' : '.moon')) await new Promise(requestAnimationFrame);
      const all = e.getAnimations() as CSSTransition[];
      const shape = (at: number) => { for (const a of all) { a.pause(); a.currentTime = at; } return getComputedStyle(e).getPropertyValue('d'); };
      const shapes = [shape(0), shape(110), shape(219)];
      for (const a of all) a.finish();
      return { moving: all.map((a) => a.transitionProperty).sort(), shapes };
    }, dark);
    assert.deepEqual(moving, ['d', 'transform']);
    assert.equal(new Set(shapes).size, 3);
    assert.equal(await page.getByRole('menu').count(), 0);
    await page.waitForFunction((want) => matchMedia('(prefers-color-scheme: dark)').matches === want, dark);
    assert.equal(await page.locator('.paper').evaluate((e) => getComputedStyle(e, '::before').backgroundColor), main);
    await page.waitForFunction((want) => getComputedStyle(document.querySelector('.xterm-viewport')!).backgroundColor === want || getComputedStyle(document.querySelector('.xterm-scrollable-element')!).backgroundColor === want, terminal);
  }
  assert.deepEqual(JSON.parse(readFileSync(path.join(data, 'settings.json'), 'utf8')), { theme: 'light' });

  // The View menu goes back to following the Mac. A fresh start opens in the saved choice, here the opposite.
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.items.find((i) => i.label === 'View')!.submenu!.items.find((i) => i.label === 'Match System Light or Dark')!.click());
  const chosen = () => JSON.parse(readFileSync(path.join(data, 'settings.json'), 'utf8')).theme;
  for (let i = 0; i < 100 && chosen() !== 'system'; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(chosen(), 'system');
  const theme = await app.evaluate(({ nativeTheme }) => nativeTheme.shouldUseDarkColors) ? 'light' : 'dark';
  const saved = tempDir('userdata');
  writeFileSync(path.join(saved, 'settings.json'), JSON.stringify({ theme }));
  const next = await launcher!.launch({ executablePath: electron!, args: [copy, '--no-sandbox', '--mute-audio', `--user-data-dir=${saved}`], env, colorScheme: null });
  const running = next.process();
  try {
    assert.equal(await isDark(await next.firstWindow()), theme === 'dark');
    // And one Control-C quits it.
    const closed = next.waitForEvent('close', { timeout: 8000 });
    running.kill('SIGTERM');
    await closed;
  } finally { running.kill('SIGKILL'); }
});

test('light and dark fade into each other, and the sidebar is solid while the Mac changes what is behind it', { skip }, async () => {
  const isDark = () => page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches);
  const button = page.locator('.sidebar-foot > button');
  const still = () => page.waitForFunction(() => !document.getAnimations().some((a) => (a.effect as KeyframeEffect).pseudoElement?.startsWith('::view-transition')) && !('covered' in document.documentElement.dataset));
  const { height, edge } = await page.evaluate(() => ({ height: innerHeight, edge: document.querySelector('.paper')!.getBoundingClientRect().left }));
  /** How bright and how solid the window is at a point: an empty bit of the chat, and of the sidebar. */
  const look = async () => {
    await page.evaluate(() => new Promise((drawn) => { requestAnimationFrame(() => requestAnimationFrame(drawn)); }));
    return app.evaluate(async ({ BrowserWindow }, { height, edge }) => {
      const at = async (x: number) => { const [b, g, r, solid] = (await BrowserWindow.getAllWindows()[0]!.webContents.capturePage({ x, y: height - 5, width: 2, height: 2 })).toBitmap(); return { bright: (r! + g! + b!) / 3, solid: solid! / 255 }; };
      return { chat: await at(Math.ceil(edge) + 3), side: await at(3) };
    }, { height, edge });
  };
  type Look = Awaited<ReturnType<typeof look>>;
  /** A slow machine can still be showing the picture before. Give it a moment to look right; it's checked properly after. */
  const see = async (right: (now: Look) => boolean) => { let now = await look(); for (let i = 0; i < 40 && !right(now); i++) now = await look(); return now; };
  const near = (a: Look, b: Look) => Math.abs(a.chat.bright - b.chat.bright) < 4;
  const between = (now: Look) => now.chat.bright > 100 && now.chat.bright < 190;
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await still();
  const start = await isDark();
  // Note each sound as it's played.
  await page.evaluate(() => {
    const played: { sound: number[]; rate: number; speed: number }[] = [];
    Object.assign(window, { played });
    const { start } = AudioBufferSourceNode.prototype;
    AudioBufferSourceNode.prototype.start = function (...when) { if (this.context instanceof AudioContext) played.push({ sound: [...this.buffer!.getChannelData(0)], rate: this.buffer!.sampleRate, speed: this.playbackRate.value }); start.apply(this, when); };
  });
  const heard = () => page.evaluate(() => (window as unknown as { played: { sound: number[]; rate: number; speed: number }[] }).played);
  // Hold each fade still as it starts, so that a slow machine can't miss it.
  await page.evaluate(() => {
    const { animate } = Element.prototype;
    Element.prototype.animate = function (frames, options) { const a = animate.call(this, frames, options); if ((options as KeyframeAnimationOptions).pseudoElement === '::view-transition-old(root)' && !('go' in window)) a.pause(); return a; };
  });
  const before = await look();
  assert.ok(before.side.solid < 0.8, 'you can see through the sidebar');

  await button.click();
  const fading = () => page.waitForFunction(() => document.getAnimations().some((a) => (a.effect as KeyframeEffect).pseudoElement === '::view-transition-old(root)'));
  await fading();
  const hold = async (time: number, right: (now: Look) => boolean) => { await page.evaluate((time) => { for (const a of document.getAnimations()) if ((a.effect as KeyframeEffect).pseudoElement === '::view-transition-old(root)') a.currentTime = time; }, time); return see(right); };
  const finish = async () => { await page.evaluate(() => { for (const a of document.getAnimations()) if ((a.effect as KeyframeEffect).pseudoElement === '::view-transition-old(root)') a.finish(); }); await still(); };
  const [first, half] = [await hold(0, (now) => near(now, before) && now.side.solid > 0.99), await hold(110, between)];
  await finish();
  const after = await see((now) => !between(now) && !near(now, before) && now.side.solid < 0.8);
  assert.equal(await isDark(), !start);
  const played = await heard();
  assert.equal(played.length, 1, 'the button snaps once');
  const { sound, rate, speed } = played[0]!;
  const loudest = (from: number, to = 1) => sound.slice(from * rate, to * rate).reduce((most, v) => Math.max(most, Math.abs(v)), 0);
  const strength = (pitch: number) => { let [x, y] = [0, 0]; sound.forEach((v, i) => { x += v * Math.cos((2 * Math.PI * pitch * i) / rate); y += v * Math.sin((2 * Math.PI * pitch * i) / rate); }); return x * x + y * y; };
  const share = (from: number, to: number) => { let [part, all] = [0, 0]; for (let p = 50; p < 12_000; p += 50) { const s = strength(p); all += s; if (p >= from && p < to) part += s; } return part / all; };
  assert.ok(loudest(0) > 0.05 && loudest(0) < 0.2 && Math.abs(speed - 1) <= 0.0401, `quiet: ${loudest(0)}`);
  assert.ok(share(0, 1000) < 0.01 && share(7000, 12_000) < 0.02, 'no thump, and nothing harsh');
  assert.ok(loudest(0.03, 0.04) > loudest(0) * 0.03 && loudest(0.2) < loudest(0) * 0.01, 'it fades away');
  const shades = JSON.stringify({ before, first, half, after });
  assert.ok(Math.abs(first.chat.bright - before.chat.bright) < 4, `it starts from how it was: ${shades}`);
  assert.ok(Math.abs(half.chat.bright - (before.chat.bright + after.chat.bright) / 2) < 25, `it's halfway, halfway through: ${shades}`);
  assert.ok(Math.abs(after.chat.bright - before.chat.bright) > 150, shades);
  assert.ok(first.side.solid > 0.99 && after.side.solid < 0.8, `the sidebar is covered, then see-through again: ${shades}`);

  // Click again halfway, and it turns around from right there. These are plain clicks at a spot, so the button has to be what's under the pointer.
  const { x, y, width, height: tall } = (await button.boundingBox())!;
  const click = () => page.mouse.click(x + width / 2, y + tall / 2);
  await click();
  await fading();
  const there = await hold(110, between);
  await click();
  await page.locator(start ? '.moon' : '.sun').waitFor();
  const turned = [await hold(0, (now) => near(now, there)), await hold(55, (now) => !near(now, there)), await hold(109, (now) => near(now, after))].map((l) => l.chat.bright);
  assert.ok(Math.abs(turned[0]! - there.chat.bright) < 4 && Math.abs(turned[1]! - there.chat.bright) > 10 && Math.abs(turned[2]! - after.chat.bright) < 4, `it goes back from there, without a jump: ${JSON.stringify({ there, turned, after })}`);
  await finish();
  await page.waitForFunction((dark) => matchMedia('(prefers-color-scheme: dark)').matches === dark, !start);
  assert.ok(near(await see((now) => near(now, after)), after), 'and it ends up how it was');

  // However fast the clicks come, every one counts.
  await page.evaluate(() => { Object.assign(window, { go: true }); });
  for (let i = 0; i < 5; i++) { await click(); assert.equal(await page.locator('.sun').count(), Number(i % 2 ? !start : start), `click ${i + 1}`); }
  await page.waitForFunction((dark) => matchMedia('(prefers-color-scheme: dark)').matches === dark, start);
  await still();
  assert.equal(await isDark(), start);
  // Now and then one lands on the page itself, just before a fade. The button still gets it, but only if that's where it was.
  const suns = await button.evaluate(async (button, { x, y }) => {
    const suns: number[] = [], note = async () => { await Promise.resolve(); suns.push(document.querySelectorAll('.sun').length); };
    const stray = (clientX: number, clientY: number) => { document.documentElement.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX, clientY })); return note(); };
    button.click();
    await note();
    await stray(x, y);
    await stray(x + 400, y - 200);
    await stray(x, y);
    return suns;
  }, { x: x + width / 2, y: y + tall / 2 });
  assert.deepEqual(suns, [!start, start, start, !start].map(Number));
  await page.waitForFunction((dark) => matchMedia('(prefers-color-scheme: dark)').matches === dark, !start);
  await still();

  // With Reduce Motion on, it just switches.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await button.click();
  await page.waitForFunction((dark) => matchMedia('(prefers-color-scheme: dark)').matches === dark, start);
  assert.equal(await page.evaluate(() => document.getAnimations().filter((a) => (a.effect as KeyframeEffect).pseudoElement?.startsWith('::view-transition')).length), 0);
  assert.equal((await heard()).length, 12, 'and once for every click');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
});

test('the preview screenshot button attaches a picture', { skip }, async () => {
  await page.locator('.xterm').click();
  await page.keyboard.type('PORT=48733 npm run dev\n');
  await page.getByRole('button', { name: 'Preview' }).click();
  await page.frameLocator('iframe').getByRole('heading', { name: 'Recipe Box' }).waitFor();
  await page.getByRole('button', { name: 'Attach a screenshot' }).click();
  await page.locator('.tray img').waitFor();
});

test('opening the same build again reuses the app; a newer build replaces it', { skip }, async () => {
  const again = () => new Promise((done) => spawn(electron!, args, { env, stdio: 'ignore' }).on('exit', done));
  await again();
  assert.equal(app.windows().length, 1);
  const pid = app.process().pid;
  writeFileSync(path.join(copy, 'dist/build.txt'), 'something newer');
  const closed = app.waitForEvent('close');
  await again();
  await closed;
  const running = () => execFileSync('pgrep', ['-f', data], { encoding: 'utf8' }).split('\n').filter(Boolean).map(Number);
  let found: number[] = [];
  for (let i = 0; i < 40 && !found.length; i++) { await new Promise((r) => setTimeout(r, 250)); try { found = running().filter((p) => p !== pid); } catch { /* Between the two. */ } }
  assert.ok(found.length, 'the new build is running');
});
