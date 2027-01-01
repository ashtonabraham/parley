const pen = document.createElementNS('http://www.w3.org/2000/svg', 'path');

/** A line as so many points, which the browser can bend into another with as many. One with corners comes in pieces, so that a point lands on each corner. */
export const trace = (points: number, ...pieces: string[]): string => `M${pieces.flatMap((d) => {
  pen.setAttribute('d', d);
  const [length, n] = [pen.getTotalLength(), points / pieces.length];
  return Array.from({ length: n + 1 }, (_, i) => { const { x, y } = pen.getPointAtLength((length * i) / n); return `${x.toFixed(2)} ${y.toFixed(2)}`; });
}).join('L')}`;
