// The two outlines have matching points, so the browser can bend one into the
// other: the hollow side of the moon fills out as it shrinks into the sun.
const arc = (steps: number, x: number, y: number, r: number, from: number, to: number): string[] => Array.from({ length: steps }, (_, i) => {
  const a = (from + ((to - from) * i) / steps) * (Math.PI / 180);
  return `${(x + r * Math.cos(a)).toFixed(2)} ${(y + r * Math.sin(a)).toFixed(2)}`;
});
const outline = (points: string[]): string => `M${points.join('L')}Z`;
const MOON = outline([...arc(40, 9.8, 10.2, 7.2, 13.6, 256.4), ...arc(20, 12.45, 7.55, 6.15, 225, 45)]);
const SUN = outline([...arc(40, 10, 10, 3.4, 13.6, 256.4), ...arc(20, 10, 10, 3.4, 256.4, 373.6)]);

export function SunMoon({ sun }: { sun: boolean }) {
  return (
    <svg className={`sun-moon ${sun ? 'sun' : 'moon'}`} width={16} height={16} viewBox="0 0 20 20" aria-hidden="true">
      <path className="disc" d={sun ? SUN : MOON} />
      {Array.from({ length: 8 }, (_, i) => <g key={i} transform={`rotate(${i * 45} 10 10)`}><path className="ray" d="M10 2v1.6" style={{ ['--i' as string]: i }} /></g>)}
    </svg>
  );
}
