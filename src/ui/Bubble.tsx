import { createRef, memo, PureComponent, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { stillness } from './bits.tsx';
import { Markdown } from './markdown.tsx';
import { Dots } from './Sidebar.tsx';

export interface Spring { now: number; speed: number; to: number }
/** Move a spring on a little. It never overshoots, and it keeps its speed when it's given somewhere new to go, so that's one smooth movement and not two. */
export function pull(s: Spring, strength: number, seconds: number): void {
  const away = s.now - s.to, push = (s.speed + strength * away) * seconds, fade = Math.exp(-strength * seconds);
  s.now = s.to + (away + push) * fade;
  s.speed = (s.speed - strength * push) * fade;
}
/** Seconds since the last frame. After a hiccup things carry on from where they were, and don't jump. */
export const since = (last: number, now: number): number => Math.min(Math.max(now - last, 0), 32) / 1000;

/** The conversation that's already on screen, so that any bubble turning up in it is a new one. */
let showing: string | null = null;
export const nowShowing = (id: string | null): void => { showing = id; };
export const isShowing = (id: string): boolean => showing === id;

/** The bubbles and cards that are changing size right now. */
export const growing = new Set<object>();

const STRENGTH = 26;
/** As wide and tall as one line of words: a circle, with these corners. */
export const CIRCLE = 36;
export type Size = Record<'width' | 'height', number>;
/** Its size in the layout, whatever it's scaled to at the moment. */
export const sizeOf = (e: Element): Size => { const s = getComputedStyle(e); return { width: parseFloat(s.width), height: parseFloat(s.height) }; };

/** Whether enough of something new can be seen for it to open up. */
export const inView = (e: Element): boolean => e.getBoundingClientRect().top + CIRCLE * 0.6 < e.closest('.thread')!.getBoundingClientRect().bottom;
/** The circle that everything new starts as pops up. */
export function pop(e: Element): void {
  e.animate({ opacity: [0, 1] }, { duration: 60 });
  e.animate({ transform: ['scale(0.25)', 'none'] }, { duration: 220, easing: 'cubic-bezier(0.2, 0.8, 0.3, 1)' });
}

/** Words it hasn't reached yet fade out towards its edge. The closer it gets to its new size, the narrower the fade. */
export const fadeTo = (way: string, edge: number, s: Spring): string => `linear-gradient(to ${way}, #000 ${edge - Math.min(Math.max(s.to - s.now, 0), 32)}px, transparent ${edge}px)`;

/** A picture you've sent. It opens up from a circle too, but it's uncovered, because resizing it would squash it. */
export function Picture({ conversation, src, alt }: { conversation: string; src: string | undefined; alt: string }) {
  const img = useRef<HTMLImageElement>(null);
  useLayoutEffect(() => {
    if (!isShowing(conversation) || stillness.matches || document.hidden) return;
    const e = img.current!, start = performance.now();
    e.style.opacity = '0';
    let frame = requestAnimationFrame(function look(now) {
      const seen = e.complete && inView(e);
      if (!seen && now - start < 500) { frame = requestAnimationFrame(look); return; }
      e.style.opacity = '';
      if (!seen) return;
      pop(e);
      const rest = `calc(100% - ${CIRCLE}px)`;
      e.animate({ clipPath: [`inset(0 0 ${rest} ${rest} round ${CIRCLE / 2}px)`, 'inset(0 round 16px)'] }, { delay: 60, duration: 420, easing: 'cubic-bezier(0.32, 0.72, 0, 1)', fill: 'backwards' });
    });
    return () => { cancelAnimationFrame(frame); };
  }, []);
  return <img ref={img} className="shot" src={src} alt={alt} />;
}

/**
 * A chat bubble. A new one opens up from a circle, and when what it says
 * changes, it grows to fit. (A class, because only a class can look at the
 * bubble just before it changes.)
 */
export class Bubble extends PureComponent<{ conversation: string; mine?: boolean; className?: string; says: string; children: ReactNode }> {
  box = createRef<HTMLDivElement>();
  /** While it's growing: how big it is and needs to be, and how much of that is padding. */
  size: Record<'width' | 'height', Spring & { padding: number }> | undefined;
  frame = 0;
  last = 0;
  /** Since when a new bubble has been waiting to be seen. */
  waiting = 0;
  /** Something you've sent is given all its room straight away, so the conversation moves up for it once, by the right amount. */
  reserved = false;

  get inside(): HTMLElement { return this.box.current!.firstElementChild as HTMLElement; }

  override componentDidMount(): void {
    if (!isShowing(this.props.conversation) || stillness.matches || document.hidden) return;
    this.waiting = performance.now();
    this.reserved = !!this.props.mine;
    const across = Math.min(CIRCLE, sizeOf(this.box.current!).height);
    this.grow({ width: across, height: across });
  }

  /** A new bubble starts out below the end of the conversation, which then moves up. Wait until there's something to see. */
  arrive(time: number): void {
    const box = this.box.current!, seen = inView(box);
    if (!seen && time - this.waiting < 500) return;
    this.waiting = 0;
    if (!seen) { this.settle(); return; } // You're reading back, so it's just there when you come to it.
    pop(box); // It's nearly there when it starts to stretch.
    this.inside.animate({ opacity: [0, 1] }, { delay: 120, duration: 200, easing: 'ease-out', fill: 'backwards' });
    this.last = time + 60;
    this.draw();
  }

  override getSnapshotBeforeUpdate(): Size { return sizeOf(this.box.current!); }

  override componentDidUpdate(prev: { says: string }, _: unknown, before: Size): void {
    if (prev.says === this.props.says) return;
    if (stillness.matches || document.hidden) { this.waiting = 0; this.settle(); } else this.grow(before);
  }

  override componentWillUnmount(): void { cancelAnimationFrame(this.frame); growing.delete(this); }

  /** Go from this size to the one it needs. The words are laid out once, at that size, so they never re-wrap on the way. */
  grow(from: Size): void {
    const old = this.size;
    this.settle();
    const to = sizeOf(this.box.current!), inside = sizeOf(this.inside);
    if (!old && to.width === from.width && to.height === from.height) return;
    const side = (name: 'width' | 'height') => ({ now: from[name], speed: old?.[name].speed ?? 0, to: to[name], padding: to[name] - inside[name] });
    this.size = { width: side('width'), height: side('height') };
    this.inside.style.width = `${inside.width}px`;
    this.box.current!.dataset.growing = '';
    growing.add(this);
    this.draw();
    if (!old) this.last = performance.now();
    this.frame = requestAnimationFrame(this.step);
  }

  step = (time: number): void => {
    if (this.waiting) {
      this.arrive(time);
      if (this.size) this.frame = requestAnimationFrame(this.step);
      return;
    }
    const sides = Object.values(this.size!);
    for (const s of sides) pull(s, STRENGTH, since(this.last, time));
    this.last = Math.max(this.last, time);
    if (sides.every((s) => Math.abs(s.now - s.to) < 0.3 && Math.abs(s.speed) < 12)) { this.settle(); return; }
    this.draw();
    this.frame = requestAnimationFrame(this.step);
  };

  draw(): void {
    const { width, height } = this.size!, { style } = this.box.current!;
    style.width = `${width.now}px`;
    style.height = `${height.now}px`;
    style.opacity = this.waiting ? '0' : '';
    if (this.reserved) style.marginBottom = `${height.to - height.now}px`;
    this.inside.style.maskImage = `${fadeTo(this.props.mine ? 'left' : 'right', width.now - width.padding, width)}, ${fadeTo('bottom', height.now - height.padding, height)}`;
  }

  /** Done growing: back to being as big as what's in it. */
  settle(): void {
    cancelAnimationFrame(this.frame);
    this.size = undefined;
    growing.delete(this);
    delete this.box.current!.dataset.growing;
    for (const e of [this.box.current!, this.inside]) e.removeAttribute('style');
  }

  override render() { return <div ref={this.box} className={`bubble ${this.props.className ?? ''}`}><div className="inside">{this.props.children}</div></div>; }
}

/** What the agent says. Until there are words it's three dots, and then the same bubble grows into the reply. */
export const Reply = memo(function Reply({ conversation, text, tail }: { conversation: string; text: string; tail: boolean }) {
  const said = text.trim() !== '';
  const box = useRef<HTMLDivElement>(null);
  const [dots, setDots] = useState(!said);
  if (!said && !dots) setDots(true);
  useLayoutEffect(() => {
    if (!said || !dots) return;
    if (stillness.matches) { setDots(false); return; }
    box.current!.querySelector('.dots')!.animate({ opacity: [1, 0] }, { duration: 100, fill: 'forwards' });
    box.current!.querySelector('.md')!.animate({ opacity: [0, 1] }, { delay: 60, duration: 180, easing: 'ease-out', fill: 'backwards' });
    const t = setTimeout(() => { setDots(false); }, 100);
    return () => { clearTimeout(t); };
  }, [said, dots]);
  return <div className="theirs" ref={box}><Bubble conversation={conversation} className={tail ? 'tail' : ''} says={text}>{said && <Markdown text={text} />}{dots && <Dots />}</Bubble></div>;
});
