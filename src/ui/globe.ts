// A wire globe, tipped towards you, drawn as paths in a 40 by 40 box.
import { BLACK, WHITE } from '../shared/types.ts';

const RADIUS = 17.6;
const TILT = Math.PI / 8;
const SPACING = Math.PI / 4;
const POLE = Math.PI / 2;

function point(lat: number, lon: number): string {
  const x = Math.cos(lat) * Math.sin(lon);
  const y = Math.sin(lat) * Math.cos(TILT) - Math.cos(lat) * Math.cos(lon) * Math.sin(TILT);
  return `${(20 + x * RADIUS).toFixed(2)} ${(20 - y * RADIUS).toFixed(2)}`;
}
const line = (steps: number, at: (t: number) => string): string => `M${Array.from({ length: steps + 1 }, (_, i) => at(i / steps)).join('L')}`;
const between = (a: number, b: number, t: number): number => a + (b - a) * t;

/** The lines from pole to pole. Each passes out of sight at one latitude, so it has one near part and one far part. */
function meridians(turn: number, near: boolean): string {
  return Array.from({ length: 8 }, (_, i) => {
    const lon = (i + 0.5 + turn) * SPACING;
    const edge = Math.atan(-Math.cos(lon) / Math.tan(TILT));
    return line(9, (t) => point(near ? between(edge, POLE, t) : between(-POLE, edge, t), lon));
  }).join('');
}
function parallels(near: boolean): string {
  return [POLE / 2, 0, -POLE / 2].map((lat) => {
    const edge = Math.acos(-Math.tan(lat) * Math.tan(TILT));
    return line(24, (t) => point(lat, near ? between(-edge, edge, t) : between(edge, 2 * Math.PI - edge, t)));
  }).join('');
}

/** Turning by one gap between lines ends on the same picture it began with, so this repeats without a seam. */
const spin = (near: boolean): string[] => Array.from({ length: 13 }, (_, i) => meridians(i / 12, near));

export const NEAR = { parallels: parallels(true), spin: spin(true) };
export const FAR = { parallels: parallels(false), spin: spin(false) };

/** The ring of colors, for light and for dark. As bright as each can be while its thin lines still show up. */
const RING = [
  ['#f5222d', '#ff4b47'], ['#ff6a00', '#ff8126'], ['#f0a000', '#ffc928'], ['#6db800', '#a6e22e'], ['#00a63e', '#2ee06b'], ['#00afa0', '#1fe0c8'],
  ['#00a8e8', '#2ec4ff'], ['#1766ff', '#4a8cff'], ['#5b3df5', '#8168ff'], ['#9b30ff', '#b561ff'], ['#e01fd5', '#ff5cf0'], ['#ff1f7d', '#ff4592'],
] as const;
/** The main colors, by name, to choose from. */
export const COLORS = [
  ...['Red', 'Orange', 'Yellow', 'Lime', 'Green', 'Teal', 'Sky blue', 'Blue', 'Indigo', 'Purple', 'Magenta', 'Pink'].map((name, i) => ({ name, place: i / RING.length })),
  { name: 'Black', place: BLACK }, { name: 'White', place: WHITE },
];
export function globeColor(place: number): { light: string; dark: string } {
  // Thin black lines can't be seen on a dark page, nor white ones on a light page, so there they're gray.
  if (place === BLACK) return { light: '#1d1d1f', dark: '#7f7f88' };
  if (place === WHITE) return { light: '#a2a2ac', dark: '#ffffff' };
  const at = place * RING.length;
  const [a, b] = [RING[Math.floor(at) % RING.length]!, RING[(Math.floor(at) + 1) % RING.length]!];
  const mix = (i: 0 | 1): string => (at % 1 ? `color-mix(in oklch, ${a[i]}, ${b[i]} ${((at % 1) * 100).toFixed(2)}%)` : a[i]);
  return { light: mix(0), dark: mix(1) };
}
