import { flushSync } from 'react-dom';
import { stillness } from './bits.tsx';
import { getState, PANELS, panelsOf, setState, type Panel, type State } from './store.ts';

const MOTION: KeyframeAnimationOptions = { duration: 420, easing: 'cubic-bezier(0.4, 0, 0.1, 1)' };
/** Quick, so you never see two sets of words for long. */
const FADE: KeyframeAnimationOptions = { duration: 200, easing: 'ease-in-out' };
let moving: Animation[] = [];

type Side = 'left' | 'right' | 'center';
const at = (r: DOMRect, side: Side): number => (side === 'center' ? (r.left + r.right) / 2 : r[side]);
/** Which of its edges a part of the window holds on to when there is more or less room. */
const sideOf = (e: Element): Side => (e.matches('.mine, .to-end') ? 'right' : e.matches('.time, .note, .hello, .welcome') ? 'center' : 'left');

function look(app: HTMLElement) {
  const all = (selector: string) => [...app.querySelectorAll<HTMLElement>(selector)];
  const one = (selector: string) => app.querySelector<HTMLElement>(selector);
  const rects = (list: HTMLElement[]) => new Map(list.map((e) => [e, e.getBoundingClientRect()]));
  return {
    sidebar: one('.sidebar')!.getBoundingClientRect(),
    /** These follow the edges of the chat. */
    parts: rects(all('.paper, .tuck button, .welcome, .to-end, .thread-inner > *')),
    view: one('.thread-wrap')?.getBoundingClientRect(),
    /** These stretch between them. They are small, so laying them out again on every frame costs nothing. */
    bars: new Map(all('.top, .composer').map((e) => [e, { rect: e.getBoundingClientRect(), padding: getComputedStyle(e).paddingLeft }])),
    /** The names beside the panels' icons, which tuck away when there's less room. */
    names: new Map(all('.panels span').map((e) => { const { width, marginLeft, opacity } = getComputedStyle(e); return [e, { width, marginLeft, opacity }]; })),
    inspector: one('.inspector')?.getBoundingClientRect(),
    panels: new Map(all('[data-panel]').map((e) => [e.dataset.panel as Panel, { e, rect: e.getBoundingClientRect() }])),
  };
}

/**
 * Show or hide the sidebar or a panel, and slide everything from where it was.
 *
 * The new layout is worked out once, before anything moves. Then each part is
 * drawn where it used to be and let go, which the graphics layer does by itself.
 * So text never re-wraps on the way, a terminal changes size only once, and it
 * stays smooth however long the conversation is.
 */
export function slide(change: Partial<State>): void {
  const app = document.querySelector<HTMLElement>('.app');
  if (!app || stillness.matches) { setState({ ...change, leaving: {} }); return; }
  const edge = window.innerWidth;

  const before = look(app); // Mid-slide this is where things have got to, so changing your mind turns them around.
  const hadPanels = panelsOf(getState()).length > 0;
  const panels = panelsOf({ ...getState(), ...change });
  const leaving: State['leaving'] = {};
  for (const [p, { rect }] of before.panels) if (!panels.includes(p)) leaving[p] = { right: edge - rect.right, top: rect.top, width: rect.width, height: rect.height };

  // Keep your place: the end if you were there, or else whatever was at the top.
  const thread = app.querySelector<HTMLElement>('.thread');
  const ended = thread && thread.scrollHeight - thread.scrollTop - thread.clientHeight < 60;
  const first = thread && ([...thread.firstElementChild!.children] as HTMLElement[]).find((e) => e.offsetTop + e.offsetHeight > thread.scrollTop);
  const offset = first ? first.offsetTop - thread.scrollTop : 0;

  // Copies of the messages on show, in case their words end up on other lines.
  const inView = (r: DOMRect, v: DOMRect) => r.bottom > v.top && r.top < v.bottom;
  const seen = before.view;
  const copies = new Map([...before.parts].flatMap(([e, rect]) => (seen && e.parentElement === thread!.firstElementChild && inView(rect, seen) ? [[e, e.cloneNode(true) as HTMLElement] as const] : [])));

  for (const a of moving) a.cancel();
  app.querySelector('.fading')?.remove();
  flushSync(() => setState({ ...change, leaving }));
  app.dataset.sliding = '';
  if (thread) thread.scrollTop = ended || !first ? thread.scrollHeight : first.offsetTop - offset;
  const after = look(app);

  const next: Animation[] = [];
  const move = (e: Element, from: Keyframe, to: Keyframe = { transform: 'none' }, options = MOTION) => next.push(e.animate([from, to], options));
  const shift = (x: number, y = 0) => ({ transform: `translate(${x}px, ${y}px)` });

  const { sidebar: was } = before, { sidebar: is } = after;
  const bar = app.querySelector('.sidebar')!;
  if (was.right !== is.right) {
    if (was.left === is.left) move(bar, { width: `${was.width}px`, marginRight: `${is.width - was.width}px` }, { width: `${is.width}px`, marginRight: 0 }); // Only narrower.
    else move(bar, { ...shift(was.right - is.right), visibility: 'visible' }, { transform: 'none', visibility: 'visible' });
  }

  const view = after.view;
  // A wide message can start out reaching past the edge of the chat. Cut it off there, wherever that edge has got to.
  const paper = app.querySelector<HTMLElement>('.paper')!;
  const cut = before.parts.get(paper)!.left - after.parts.get(paper)!.left;
  if (thread && cut) move(thread.parentElement!, { clipPath: `inset(0 -200vw 0 ${cut}px)` }, { clipPath: 'inset(0 -200vw 0 0px)' });
  const fading = document.createElement('div');
  fading.className = 'fading';
  fading.inert = true;
  thread?.after(fading);
  for (const [e, rect] of after.parts) {
    const old = before.parts.get(e);
    if (!old) continue;
    const by = at(old, sideOf(e)) - at(rect, sideOf(e));
    const message = view && e.parentElement === thread!.firstElementChild;
    if (by && (!message || inView(rect, view))) move(e, shift(by));
    // Its words are on other lines now, or it's further up or down. Fade from the old one to the new one as they both glide.
    if (!message || (Math.abs(old.height - rect.height) < 1 && Math.abs(old.top - rect.top) < 1)) continue;
    if (inView(rect, view)) move(e, { opacity: 0 }, { opacity: 1 }, FADE);
    const copy = copies.get(e);
    if (!copy) continue;
    Object.assign(copy.style, { position: 'absolute', margin: 0, maxWidth: 'none', left: `${old.left - view.left}px`, top: `${old.top - view.top}px`, width: `${old.width}px`, height: `${old.height}px` });
    fading.append(copy);
    move(copy, { transform: 'none' }, shift(-by));
    move(copy, { opacity: 1 }, { opacity: 0 }, { ...FADE, fill: 'forwards' });
  }
  for (const [e, { rect, padding }] of after.bars) {
    const old = before.bars.get(e);
    if (old && (old.rect.left !== rect.left || old.rect.right !== rect.right || old.padding !== padding)) {
      move(e, { marginLeft: `${old.rect.left - rect.left}px`, marginRight: `${rect.right - old.rect.right}px`, paddingLeft: old.padding }, { marginLeft: 0, marginRight: 0, paddingLeft: padding });
    }
  }

  // In step with everything else. If they went by how much room there is so far, they'd go all at once partway, and the icons would jump back.
  for (const [e, name] of after.names) {
    const old = before.names.get(e);
    if (old && old.width !== name.width) move(e, old, name);
  }

  // The first panel comes in from the side, and any more rise from the bottom. Whichever you close goes out to the right,
  // in front of those that stay, which move over to fit.
  // The box around them moves too, and carries them with it, so what it does is taken off what each of them does.
  const bottom = window.innerHeight;
  let [boxX, boxY] = [0, 0];
  if (after.inspector && panels.length) {
    const back = panels.find((p) => before.panels.has(p)); // If none was open, this one was on its way out and is wanted again after all.
    if (hadPanels) boxX = before.inspector!.left - after.inspector.left;
    else if (back) {
      const [old, rect] = [before.panels.get(back)!.rect, after.panels.get(back)!.rect];
      [boxX, boxY] = [old.left - rect.left, old.top - rect.top];
    } else boxX = edge - after.inspector.left;
    if (boxX || boxY) move(app.querySelector('.inspector')!, shift(boxX, boxY));
  }
  const rise = bottom - Math.min(...[...after.panels].filter(([p]) => !before.panels.has(p)).map(([, { rect }]) => rect.top));
  const out = [...before.panels].filter(([p]) => leaving[p]).map(([, { rect }]) => rect);
  const gone = shift(edge - Math.min(...out.map((r) => r.left)));
  for (const [p, { e, rect }] of after.panels) {
    const old = before.panels.get(p)?.rect;
    if (leaving[p]) move(e, shift(-boxX, -boxY), gone, { ...MOTION, fill: 'forwards' });
    else {
      const [x, y] = old ? [old.left - rect.left - boxX, old.top - rect.top - boxY] : hadPanels ? [-boxX, rise] : [0, 0];
      if (x || y) move(e, shift(x, y));
    }
  }

  moving = next;
  Promise.all(next.map((a) => a.finished)).then(() => {
    delete app.dataset.sliding;
    fading.remove();
    if (Object.keys(getState().leaving).length) flushSync(() => setState({ leaving: {} }));
    for (const a of next) a.cancel(); // Only the ones holding a panel out of sight are left.
  }, () => { /* Something else was opened or closed first, and took over from here. */ });
}

/** Cut a slide short, with everything where it was going. */
export function settle(): void {
  for (const a of moving) a.cancel();
  document.querySelector('.fading')?.remove();
  delete document.querySelector<HTMLElement>('.app')?.dataset.sliding;
}

/** Panels on show, and any still on their way out, always in the same order so none is ever moved in the page. */
export const present = (panels: Panel[], leaving: State['leaving']): Panel[] => PANELS.filter((p) => panels.includes(p) || leaving[p]);
