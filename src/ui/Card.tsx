import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { stillness } from './bits.tsx';
import { CIRCLE, fadeTo, growing, inView, isShowing, pop, pull, since, sizeOf, type Spring } from './Bubble.tsx';

/** The space above and below a card, which it takes with it when it goes. The last of it is the gap between things in the conversation. */
const ROOM = 8, GAP = 3;
/** A little slower than a bubble, because it's bigger and moves the whole conversation. */
const STRENGTH = 19;

/** Opens a card up from a circle, folds it away into one, and in between it lets it change size without a jump. */
class Fold {
  box: HTMLElement;
  inside: HTMLElement;
  /** How big it is and needs to be, while it's moving. */
  size: { width: Spring; height: Spring } | undefined;
  /** How tall it was when it last stood still. */
  tall = 0;
  frame = 0;
  last = 0;
  /** Since when a new card has been waiting to be seen. */
  waiting = 0;
  closed: (() => void) | undefined;

  constructor(box: HTMLElement) {
    this.box = box;
    this.inside = box.firstElementChild as HTMLElement;
    this.tall = sizeOf(box).height;
  }

  open(): void {
    const { width, height } = sizeOf(this.box);
    this.waiting = performance.now();
    this.go({ now: CIRCLE, speed: 0, to: width }, { now: CIRCLE, speed: 0, to: height });
  }

  /** What's in it has changed, so it may need to be taller or shorter. */
  fit(): void {
    if (this.closed) return;
    const { size } = this;
    this.box.style.height = '';
    const { width, height } = sizeOf(this.box);
    if (size) { size.height.to = height; this.draw(); return; }
    if (stillness.matches || document.hidden || Math.abs(height - this.tall) < 0.5) { this.tall = height; return; }
    this.go({ now: width, speed: 0, to: width }, { now: this.tall, speed: 0, to: height });
  }

  /** Fold away, and say when it's gone. */
  close(closed: () => void): void {
    if (stillness.matches || document.hidden || (this.waiting && !inView(this.box))) { this.stop(); closed(); return; }
    this.closed = closed;
    this.waiting = 0;
    const { width, height } = sizeOf(this.box);
    this.tall = height;
    this.inside.animate({ opacity: [getComputedStyle(this.inside).opacity, '0'] }, { duration: 170, fill: 'forwards' });
    this.go({ now: width, speed: this.size?.width.speed ?? 0, to: CIRCLE }, { now: height, speed: this.size?.height.speed ?? 0, to: 0 });
  }

  go(width: Spring, height: Spring): void {
    if (!this.size) { this.inside.style.width = `${sizeOf(this.inside).width}px`; this.last = performance.now(); } // So its words never re-wrap on the way.
    this.size = { width, height };
    this.box.dataset.moving = '';
    growing.add(this);
    this.draw();
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(this.step);
  }

  /** The conversation moves up for a new one. Wait until there's something to see. */
  arrive(time: number): void {
    const seen = inView(this.box);
    if (!seen && time - this.waiting < 500) return;
    this.waiting = 0;
    if (!seen) { this.settle(); return; } // You're reading back, so it's just there when you come to it.
    pop(this.box);
    this.inside.animate({ opacity: [0, 1] }, { delay: 80, duration: 200, easing: 'ease-out', fill: 'backwards' });
    this.last = time + 60;
    this.draw();
  }

  step = (time: number): void => {
    if (this.waiting) this.arrive(time);
    if (!this.size) return;
    if (!this.waiting) {
      const sides = Object.values(this.size);
      for (const s of sides) pull(s, STRENGTH, since(this.last, time));
      this.last = Math.max(this.last, time);
      if (this.closed ? this.size.height.now < 2 : sides.every((s) => Math.abs(s.now - s.to) < 0.3 && Math.abs(s.speed) < 12)) { this.settle(); return; }
      this.draw();
    }
    this.frame = requestAnimationFrame(this.step);
  };

  draw(): void {
    const { width, height } = this.size!, { style } = this.box;
    style.width = `${width.now}px`;
    style.height = `${height.now}px`;
    style.opacity = this.waiting ? '0' : '';
    if (this.closed) {
      const left = Math.min(height.now / this.tall, 1); // Its room goes with it, or everything would drop into the gap at the end.
      style.margin = `${ROOM * left}px 0 ${(ROOM + GAP) * left - GAP}px`;
      style.opacity = `${Math.min(height.now / CIRCLE, 1)}`;
    } else this.inside.style.maskImage = `${fadeTo('right', width.now, width)}, ${fadeTo('bottom', height.now, height)}`;
  }

  settle(): void {
    const { closed } = this;
    this.stop();
    if (closed) { closed(); return; }
    delete this.box.dataset.moving;
    for (const e of [this.box, this.inside]) e.removeAttribute('style');
    this.tall = sizeOf(this.box).height;
  }

  stop(): void {
    cancelAnimationFrame(this.frame);
    this.size = undefined;
    growing.delete(this);
  }
}

/**
 * Something in the conversation that wants an answer from you. A new one opens up from a circle, as the bubbles
 * do. Once it's `answered` it can't be used any more, and folds away.
 */
export function Card({ conversation, title, answered = false, onGone, children }: { conversation: string; title: string; answered?: boolean; onGone?: () => void; children: ReactNode }) {
  const box = useRef<HTMLElement>(null);
  const fold = useRef<Fold>(null);
  useLayoutEffect(() => {
    const f = new Fold(box.current!);
    fold.current = f;
    if (isShowing(conversation) && !stillness.matches && !document.hidden) f.open();
    // It hears about a change before it's painted, so it can start from the size it was.
    const changes = new MutationObserver(() => { f.fit(); });
    changes.observe(f.inside, { childList: true, subtree: true });
    const shape = new ResizeObserver(() => { if (!f.size) f.tall = sizeOf(f.box).height; });
    shape.observe(f.box);
    return () => { changes.disconnect(); shape.disconnect(); f.stop(); };
  }, []);
  useLayoutEffect(() => { if (answered) fold.current!.close(() => onGone?.()); }, [answered]);
  return <section ref={box} className="card" aria-label={title} inert={answered}><div className="inside">{children}</div></section>;
}
