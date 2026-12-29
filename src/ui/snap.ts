// A quiet finger snap for the light and dark button: a real recording, trimmed
// to the snap itself. "Finger Snap" by Clurky (https://freesound.org/s/426255/),
// dedicated to the public domain (CC0), so it needs no credit.
import recording from './snap.wav';

/** Of the most there is. Kept low: it should be felt more than heard. */
const VOLUME = 0.21;
/** Pitches below this are cut, which takes out the thump of the finger on the palm. */
const LOW_CUT = 1500;
/** Pitches above this are turned down, which takes the harshness off. */
const HIGH_CUT = 6000;
/** A little faster than it was recorded, which makes it lighter. */
const SPEED = 1.04;
/** The finger lands all at once. Starting it this quiet, and letting it up over a few milliseconds, makes it a snap and not a knock. */
const EASE = { from: 0.3, start: 0.004, end: 0.0095 };
/** A trace of a small, soft room, so that it fades away. The recording stops dead. */
const ROOM = { seconds: 0.16, soft: 4000, loudness: 0.22 };
/** Each snap is up to this much faster or slower, so a run of them sounds like a hand and not a recording. */
const VARY = 0.04;

let audio: AudioContext | undefined;
let snap: Promise<AudioBuffer> | undefined;
let resting = 0;

/** What one clap in that room would sound like: soft noise, dying away. */
function room(context: BaseAudioContext): AudioBuffer {
  const { sampleRate: rate } = context;
  const echo = context.createBuffer(1, Math.round(rate * ROOM.seconds), rate), sound = echo.getChannelData(0);
  const keep = Math.exp((-2 * Math.PI * ROOM.soft) / rate);
  let [seed, last, energy] = [11, 0, 0];
  for (let i = 0; i < sound.length; i++) {
    seed = (seed * 16807) % 2147483647; // The same noise every time, so it's always the same room.
    last = (seed / 1073741824 - 1) * (1 - keep) + last * keep;
    sound[i] = last * Math.min(1, i / (rate * 0.005)) * Math.exp((-5 * i) / sound.length);
    energy += sound[i]! ** 2;
  }
  for (let i = 0; i < sound.length; i++) sound[i]! /= Math.sqrt(energy);
  return echo;
}

/** Lighter and smoother than it was recorded. Done once, ahead of time. */
async function shape(raw: AudioBuffer): Promise<AudioBuffer> {
  const context = new OfflineAudioContext(1, Math.ceil(raw.sampleRate * (raw.duration + ROOM.seconds)), raw.sampleRate);
  const filter = (type: BiquadFilterType, frequency: number, Q: number) => new BiquadFilterNode(context, { type, frequency, Q });
  const source = new AudioBufferSourceNode(context, { buffer: raw, playbackRate: SPEED });
  const ease = new GainNode(context, { gain: EASE.from }), level = new GainNode(context, { gain: VOLUME });
  ease.gain.setValueAtTime(EASE.from, EASE.start).linearRampToValueAtTime(1, EASE.end);
  // Two low cuts, tuned to work as one that is twice as steep.
  const dry = source.connect(ease).connect(filter('highpass', LOW_CUT, -5.33)).connect(filter('highpass', LOW_CUT, 2.32)).connect(filter('lowpass', HIGH_CUT, -3));
  dry.connect(level);
  dry.connect(new ConvolverNode(context, { buffer: room(context), disableNormalization: true })).connect(new GainNode(context, { gain: ROOM.loudness })).connect(level);
  level.connect(context.destination);
  source.start();
  return context.startRendering();
}

/** Get the speakers ready, which takes a moment, so that the snap is heard as you click. They rest again soon after. */
export function warmUp(): void {
  try {
    audio ??= new AudioContext();
    snap ??= audio.decodeAudioData(recording.slice().buffer).then(shape);
    snap.catch(() => { /* It's only a sound. */ });
    audio.resume().catch(() => { /* No speakers. */ });
    window.clearTimeout(resting);
    resting = window.setTimeout(() => { audio?.suspend().catch(() => { /* Already resting. */ }); }, 3000);
  } catch { /* It's only a sound. */ }
}

export function playSnap(): void {
  warmUp();
  snap?.then((buffer) => {
    const source = new AudioBufferSourceNode(audio!, { buffer, playbackRate: 1 + (Math.random() * 2 - 1) * VARY });
    source.connect(audio!.destination);
    source.start();
  }).catch(() => { /* Nor should it get in the way of the button. */ });
}
