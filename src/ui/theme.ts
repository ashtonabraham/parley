import { useSyncExternalStore } from 'react';
import type { Theme } from '../shared/types.ts';
import { stillness } from './bits.tsx';
import { shell } from './store.ts';

const isDark = () => window.matchMedia('(prefers-color-scheme: dark)').matches;
const wait = (ms: number) => new Promise<void>((done) => { setTimeout(done, ms); });
/** The next time the window is drawn. It never is while out of sight, so don't count on it. */
const drawn = () => Promise.race([new Promise((done) => { requestAnimationFrame(done); }), wait(100)]);

/** What was last asked for, until it's done, and what the Mac was last told. */
let wanted: Theme | null = null;
let told: Theme | null = null;
let working: Promise<void> | undefined;
/** The fade on screen: what it goes from, whether it's on its way back there, and the picture of that as it comes and goes. */
let fade: { from: boolean; back: boolean; picture: Animation } | undefined;
const FADE = 220;
const PICTURE = '::view-transition-old(root)';

// The button shows where things are heading, not where they are.
let heading = isDark();
const listeners = new Set<() => void>();
const head = (dark: boolean) => { if (dark !== heading) { heading = dark; for (const tell of listeners) tell(); } };
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (!working) head(isDark()); });
export const useDark = (): boolean => useSyncExternalStore((tell) => { listeners.add(tell); return () => listeners.delete(tell); }, () => heading);

/** From light to dark or back. Ask again at any moment, even partway, and it turns around from where it is. */
export const switchTheme = (): Promise<void> => setTheme((wanted === 'light' || wanted === 'dark' ? wanted === 'dark' : isDark()) ? 'light' : 'dark');

export function setTheme(theme: Theme): Promise<void> {
  wanted = theme;
  if (theme !== 'system') head(theme === 'dark');
  turn();
  return working ??= work().finally(() => { working = undefined; wanted = null; head(isDark()); });
}

async function work(): Promise<void> {
  while (wanted && wanted !== told) await (stillness.matches || document.hidden ? change(wanted) : fadeTo(wanted));
}

async function change(theme: Theme): Promise<void> {
  told = null; // If this goes wrong, there's no knowing.
  const dark = await shell.setTheme(theme);
  told = theme;
  for (let i = 0; i < 50 && isDark() !== dark; i++) await wait(5); // The news reaches the page a moment later.
}

/** Fade the picture in or out, starting from how it looks right now. */
function fadePicture(to: 0 | 1, easing: string): Animation {
  const now = Number(getComputedStyle(document.documentElement, PICTURE).opacity);
  return document.documentElement.animate({ opacity: [now, to] }, { duration: FADE * Math.abs(to - now), easing, fill: 'forwards', pseudoElement: PICTURE });
}

/** Turn the fade around, if what's wanted now is the other way. (Running it backwards would be simpler, but the browser jumps to the end.) */
function turn(): void {
  const back = wanted === (fade?.from ? 'dark' : 'light');
  if (!fade || fade.back === back) return;
  const before = fade.picture;
  fade.back = back;
  fade.picture = fadePicture(back ? 1 : 0, 'ease-out');
  before.cancel();
}

async function fadeTo(theme: Theme): Promise<void> {
  const root = document.documentElement, from = isDark();
  // The Mac changes the see-through layer behind the sidebar all at once. Cover it first, and make sure the cover is on screen.
  root.dataset.covered = '';
  await drawn(); await drawn();
  // The browser keeps a picture of the window as it was, and fades from that to the window as it is.
  const view = document.startViewTransition(async () => {
    // Only the picture fades, on top. The window itself is left out of it, so it can still be clicked.
    try { await change(theme); root.dataset.fading = ''; } finally { delete root.dataset.covered; }
  });
  const faded = view.ready.then(() => true, () => false);
  await view.updateCallbackDone;
  if (!await faded) { delete root.dataset.fading; return; } // It couldn't fade, so it just switched.

  // The browser drops the picture once nothing is moving. This keeps it until we say.
  const hold = root.animate({ opacity: [1, 1] }, { duration: 60_000, pseudoElement: '::view-transition' });
  const current = fade = { from, back: false, picture: fadePicture(0, 'ease-in-out') };
  turn(); // You may have clicked again already.
  for (let last; last !== current.picture;) { last = current.picture; await last.finished.catch(() => { /* Turned around. */ }); }
  fade = undefined;
  if (current.back) {
    // The picture of how it was is all there is to see. Make it true before taking the picture away.
    await change(from ? 'dark' : 'light');
    await drawn(); await drawn();
  }
  hold.cancel();
  await view.finished;
  current.picture.cancel(); // Or it would still be there for the next picture.
  delete root.dataset.fading;
}

// Just before a fade, the browser stops for a few hundredths of a second, and clicks land on the page and not on what's under the pointer.
window.addEventListener('click', (e) => {
  if (!working || e.target !== document.documentElement) return;
  const button = document.querySelector<HTMLElement>('[data-theme-button]'), box = button?.getBoundingClientRect();
  if (box && e.clientX >= box.left && e.clientX < box.right && e.clientY >= box.top && e.clientY < box.bottom) button!.click();
});
