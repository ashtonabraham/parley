/**
 * A color for a new project, as a place from 0 to 1 on a ring of colors.
 *
 * It's always one that no other project has. The twelve main colors go
 * first, then the ones halfway between them, then halfway again. Of those still
 * free it takes the one least like your latest projects, which are the ones it will
 * sit next to. `all` lists the colors in use, latest project first. Black and white aren't on the ring.
 */
export function unusedColor(all: number[]): number {
  const used = all.filter((color) => color >= 0);
  if (!used.length) return 7 / 12; // Blue.
  const taken = new Set(used);
  const apart = (color: number): number => Math.min(...used.map((u, age) => { const d = Math.abs(color - u); return Math.min(d, 1 - d) * (age + 1); }));
  for (let steps = 12; ; steps *= 2) {
    const free = Array.from({ length: steps }, (_, i) => i / steps).filter((color) => !taken.has(color)).map((color) => ({ color, apart: apart(color) }));
    if (free.length) return free.reduce((best, next) => (next.apart > best.apart ? next : best)).color;
  }
}
