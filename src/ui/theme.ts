import type { Theme } from '../shared/types.ts';
import { stillness } from './bits.tsx';
import { shell } from './store.ts';

const ask = () => window.matchMedia('(prefers-color-scheme: dark)');
export const darkQuery = ask();

const wait = (ms: number) => new Promise<void>((done) => { setTimeout(done, ms); });
/** The next time the window is drawn. It never is while out of sight, so don't count on it. */
const drawn = () => Promise.race([new Promise((done) => { requestAnimationFrame(done); }), wait(100)]);
let last: Promise<unknown> = Promise.resolve();

/** Switch light and dark, fading one into the other. Another click before it's done waits its turn, so the colors never jump. */
export function setTheme(theme: Theme): Promise<void> {
  const next = last.then(() => fade(theme));
  last = next.catch(() => { /* Whoever asked hears about it. */ });
  return next;
}

async function fade(theme: Theme): Promise<void> {
  if (stillness.matches || document.hidden) { await shell.setTheme(theme); return; }
  const root = document.documentElement;
  // The Mac changes the see-through layer behind the sidebar all at once. Cover it first, and make sure the cover is on screen.
  root.dataset.covered = '';
  await drawn(); await drawn();
  // The browser keeps a picture of the window as it was, and fades from that to the window as it is.
  const fading = document.startViewTransition(async () => {
    try {
      const dark = await shell.setTheme(theme);
      // The news reaches the page a moment later. Ask afresh each time: one that has already answered won't tell its listeners.
      for (let i = 0; i < 50 && ask().matches !== dark; i++) await wait(5);
    } finally { delete root.dataset.covered; }
  });
  fading.ready.catch(() => { /* It couldn't fade, so it just switched. */ });
  await fading.updateCallbackDone;
  await fading.finished;
}
