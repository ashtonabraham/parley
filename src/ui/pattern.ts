// Evenly bright and spread around the wheel, so no color stands out more than another.
const HUES = [255, 295, 345, 25, 60, 115, 155, 200];

/**
 * A conversation's icon: seven big dots among sixteen, in one of eight colors.
 * It comes from the id alone, so it never changes and there is nothing to save.
 * Symmetrical patterns look neater, but there are so few that they'd soon repeat.
 */
export function dotPattern(id: string): { hue: number; big: Set<number> } {
  let h = 2166136261;
  for (const c of id) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  const below = (n: number): number => {
    h = (h + 0x6d2b79f5) | 0;
    let t = Math.imul(h ^ (h >>> 15), h | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  const hue = HUES[below(HUES.length)]!;
  const spots = Array.from({ length: 16 }, (_, i) => i);
  const big = new Set(Array.from({ length: 7 }, () => spots.splice(below(spots.length), 1)[0]!));
  return { hue, big };
}
