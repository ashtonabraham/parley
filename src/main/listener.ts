// Turns speech into text, in a process of its own: it needs a lot of memory, so it can be closed when it isn't needed.
import path from 'node:path';
import { env, pipeline } from '@huggingface/transformers';
import { pieces } from '../shared/sound.ts';

export interface Heard { id: number; audio: Float32Array; language: string }
export type Reply = { ready: true } | { id: number; text: string } | { id?: number; error: string };

const say = (reply: Reply) => process.send!(reply);
const words = (err: unknown) => (err instanceof Error ? err.message : String(err));

const dir = process.argv[2]!;
env.allowRemoteModels = false; // Parley fetches the model and checks it. This only reads it.
env.localModelPath = path.dirname(dir) + path.sep;

const model = pipeline('automatic-speech-recognition', path.basename(dir), { dtype: 'q8', device: 'cpu' });
model.then(() => say({ ready: true }), (err) => say({ error: words(err) }));

process.on('message', ({ id, audio, language }: Heard) => {
  void (async () => {
    try {
      const listen = await model, heard: string[] = [];
      for (const piece of pieces(audio)) heard.push(((await listen(piece, { language, task: 'transcribe' })) as { text: string }).text.trim());
      say({ id, text: heard.join(' ') });
    } catch (err) { say({ id, error: words(err) }); }
  })();
});
process.on('disconnect', () => process.exit(0)); // Never outlive Parley.
