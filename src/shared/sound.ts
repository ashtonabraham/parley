/** Sound as the speech model wants it: this many numbers a second, each from -1 to 1. */
export const RATE = 16_000;
const MOMENT = RATE / 20;

/** From 0, a quiet room, to 1, someone talking loudly. Ears hear loudness by how many times stronger it gets, so this does too. */
export function loudness(wave: Float32Array): number {
  let sum = 0;
  for (const x of wave) sum += x * x;
  return Math.max(0, Math.min(1, (20 * Math.log10(Math.sqrt(sum / wave.length) || 1e-6) + 55) / 45));
}

function moments(audio: Float32Array): number[] {
  const all: number[] = [];
  for (let i = 0; i + MOMENT <= audio.length; i += MOMENT) all.push(loudness(audio.subarray(i, i + MOMENT)));
  return all;
}

/** Whether anybody spoke. Given silence or a fan, the model makes something up. A voice stands out from the room it's in; a fan is the room. If it's too loud to tell, better to write down noise than to lose words. */
export function heardAnything(audio: Float32Array): boolean {
  const all = moments(audio), room = [...all].sort((a, b) => a - b)[Math.floor(all.length / 10)] ?? 0;
  return all.filter((l) => l > Math.min(0.95, Math.max(0.12, room + 0.12))).length >= 3;
}

/** The model hears 30 seconds at a time. Cut anything longer where it's quietest, so no word is cut in half, and leave out parts where nobody spoke. */
export function pieces(audio: Float32Array): Float32Array[] {
  const all: Float32Array[] = [];
  let from = 0;
  while (audio.length - from > 28 * RATE) {
    const levels = moments(audio.subarray(from, from + 28 * RATE));
    let quietest = Infinity, cut = levels.length;
    for (let i = 14 * 20; i + 6 <= levels.length; i++) {
      const pause = levels.slice(i, i + 6).reduce((a, b) => a + b);
      if (pause <= quietest) { quietest = pause; cut = i + 3; }
    }
    all.push(audio.subarray(from, from += cut * MOMENT));
  }
  all.push(audio.subarray(from));
  return all.filter(heardAnything);
}
