import { loudness, RATE } from '../shared/sound.ts';

/** The microphone, while it's on. Nothing is kept once you stop. */
export interface Recording {
  /** How loud it is right now, from 0 to 1. */
  level(): number;
  /** Turns the microphone off, and gives what was heard the way the speech model wants it. */
  stop(): Promise<Float32Array>;
  cancel(): void;
}

export async function record(): Promise<Recording> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true }).catch((err: DOMException) => {
    throw new Error(err.name === 'NotFoundError' ? 'No microphone found. Connect one and try again.' : err.name === 'NotAllowedError' ? NOT_ALLOWED : `The microphone didn’t start: ${err.message}`);
  });
  const sound = new AudioContext(), meter = sound.createAnalyser(), wave = new Float32Array(1024);
  meter.fftSize = 2048;
  sound.createMediaStreamSource(stream).connect(meter);
  const recorder = new MediaRecorder(stream), parts: Blob[] = [];
  recorder.ondataavailable = (e) => { parts.push(e.data); };
  recorder.start();
  const off = () => { for (const t of stream.getTracks()) t.stop(); if (sound.state !== 'closed') void sound.close(); };
  return {
    level() { meter.getFloatTimeDomainData(wave); return loudness(wave); },
    async stop() {
      const ended = new Promise((done) => { recorder.addEventListener('stop', done, { once: true }); });
      const running = recorder.state !== 'inactive'; // It stops by itself if the microphone is unplugged.
      if (running) recorder.stop();
      off();
      if (running) await ended;
      const heard = await new Blob(parts, { type: recorder.mimeType }).arrayBuffer();
      return heard.byteLength ? (await new OfflineAudioContext(1, 1, RATE).decodeAudioData(heard)).getChannelData(0) : new Float32Array();
    },
    cancel() { if (recorder.state !== 'inactive') recorder.stop(); off(); },
  };
}

export const NOT_ALLOWED = 'Parley can’t hear you without the microphone. To be asked again, click it once more.';

/** Put what was said into the message at the cursor, with spaces where they belong. */
export function weave(text: string, caret: number, said: string): { text: string; caret: number } {
  const before = text.slice(0, caret), after = text.slice(caret);
  const start = before + (/\S$/.test(before) ? ' ' : '') + said;
  return { text: start + (/^[\p{L}\p{N}]/u.test(after) ? ' ' : '') + after, caret: start.length };
}
