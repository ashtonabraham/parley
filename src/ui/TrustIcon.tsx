import { useLayoutEffect, useRef } from 'react';
import type { Trust } from '../shared/types.ts';
import { stillness } from './bits.tsx';
import { trace as points } from './trace.ts';

const trace = (...pieces: string[]): string => points(12, ...pieces);
/** Pad a line out, since they all need as many points as the longest. */
const even = (d: string): string => { const all = d.slice(1).split('L'); return `M${[...all, ...Array.from({ length: 14 - all.length }, () => all.at(-1)!)].join('L')}`; };

/** The same icons as everywhere else, each drawn as four lines with matching points, so the browser can bend one into another. */
const SHAPES: Record<Trust, string> = {
  ask: [trace('M7 7.3a3 3 0 0 1 3-3.04'), trace('M10 4.26a3 3 0 0 1 1.6 5.54'), trace('M10 16h.01'), trace('M11.6 9.8c-1 .7-1.6 1.3-1.6 2.6')].map(even).join(''),
  edits: [trace('M4.7 12.4l8.5-8.5'), trace('M13.2 3.9a2 2 0 0 1 2.9 2.9'), trace('M4.7 12.4l-.9 3.8'), trace('M16.1 6.8l-8.5 8.5', 'M7.6 15.3l-3.8.9')].map(even).join(''),
  plan: [trace('M2.8 5.8l1.7 1.7', 'M4.5 7.5l3-3.3'), trace('M11 6h6.2'), trace('M2.8 13.8l1.7 1.7', 'M4.5 15.5l3-3.3'), trace('M11 14h6.2')].map(even).join(''),
  anything: [trace('M11.4 2.6L4.6 11.4'), trace('M4.6 11.4h4.6', 'M9.2 11.4l-.8 6'), trace('M8.4 17.4l6.9-8.9'), trace('M15.3 8.5h-4.7', 'M10.6 8.5l.8-5.9')].map(even).join(''),
};

/** How much Claude can do, on the button under the message box. Choose another and the icon turns into it. */
export function TrustIcon({ trust }: { trust: Trust }) {
  const icon = useRef<SVGSVGElement>(null);
  const was = useRef(trust);
  useLayoutEffect(() => {
    if (was.current !== trust && !stillness.matches) icon.current!.animate({ transform: ['none', 'rotate(360deg)'] }, { duration: 420, easing: 'cubic-bezier(0.4, 0, 0.2, 1)' });
    was.current = trust;
  }, [trust]);
  return <i className="badge"><svg ref={icon} className="trust-icon" width={12} height={12} viewBox="0 0 20 20" aria-hidden="true"><path d={SHAPES[trust]} /></svg></i>;
}
