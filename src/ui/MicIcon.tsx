import { stillness } from './bits.tsx';
import { trace } from './trace.ts';

const line = (...pieces: [string, string]) => trace(28, ...pieces);

/**
 * The button you talk with, each time drawn as the same three lines: the
 * microphone's body, the cup around it, and its stand. The cup bends into the
 * check mark, the body lies down along it, and the stand slips into the corner.
 */
const SHAPES = {
  mic: [line('M10 2.6a2.5 2.5 0 0 1 2.5 2.5v4.6a2.5 2.5 0 0 1-2.5 2.5', 'M10 12.2a2.5 2.5 0 0 1-2.5-2.5V5.1a2.5 2.5 0 0 1 2.5-2.5'), line('M4.9 9.7a5.1 5.1 0 0 0 5.1 5.1', 'M10 14.8a5.1 5.1 0 0 0 5.1-5.1'), 'M10 14.8L10 17.4'].join(''),
  check: [line('M15.5 6l-7.5 8', 'M8 14l7.5-8'), line('M4.5 10.5l3.5 3.5', 'M8 14l7.5-8'), 'M8 14L8 14'].join(''),
  busy: [line('M15.63 6.75a6.5 6.5 0 0 1-5.63 9.75', 'M10 16.5a6.5 6.5 0 0 0 5.63-9.75'), line('M4.37 6.75a6.5 6.5 0 0 0 5.63 9.75', 'M10 16.5a6.5 6.5 0 0 0 5.63-9.75'), 'M10 16.5L10 16.5'].join(''),
  again: [line('M14.5 3v3.5', 'M14.5 6.5H11'), line('M13.8 6A5.5 5.5 0 0 0 4.95 12.17', 'M4.95 12.17A5.5 5.5 0 0 0 15.5 10'), 'M14.5 6.5L14.5 6.5'].join(''),
};

export function MicIcon({ shape }: { shape: keyof typeof SHAPES }) {
  return <svg className="mic-icon" width={17} height={17} viewBox="0 0 20 20" aria-hidden="true"><path d={SHAPES[shape]} /></svg>;
}

/**
 * The microphone and the check mark are two buttons, but look like one. This
 * remembers the first as it is right now, and gives you what makes the second
 * carry on from there.
 */
export function handOver(first: Element): (second: Element) => void {
  const { left } = first.getBoundingClientRect(), { backgroundColor, color } = getComputedStyle(first), icon = first.querySelector('svg')!;
  const { rotate } = getComputedStyle(icon), d = getComputedStyle(icon.firstElementChild!).getPropertyValue('d');
  return (second) => {
    if (stillness.matches) return;
    const timing = { duration: 420, easing: 'cubic-bezier(0.4, 0, 0.2, 1)' }, now = second.querySelector('svg')!;
    second.animate([{ translate: `${left - second.getBoundingClientRect().left}px`, backgroundColor, color }, {}], timing);
    now.firstElementChild!.animate([{ d }, {}], timing);
    if (rotate !== 'none') now.animate([{ rotate }, { rotate: parseFloat(rotate) > 180 ? '360deg' : '0deg' }], { duration: 200, easing: 'ease-out' }); // It was going around, so it straightens up first, the short way.
  };
}
