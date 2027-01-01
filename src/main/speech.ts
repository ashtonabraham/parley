import { fork, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import type { Heard, Reply } from './listener.ts';

interface ModelFile { name: string; size: number; sha256: string }

/** OpenAI's Whisper, in its "small" size. Pinned to one version, and every file is checked against these. */
export const WHISPER: { from: string; files: ModelFile[] } = {
  from: 'https://huggingface.co/onnx-community/whisper-small/resolve/36050c46d777d46dc4b5f43f6d90574fc38f8732/',
  files: [
    { name: 'config.json', size: 2227, sha256: '457854d452f17661e197d74aee12b8e74fb75ba30ebfaa7426d0d61ea1e08a18' },
    { name: 'generation_config.json', size: 3893, sha256: 'f538b28220c6a6d6f1af1458d4141cacb4ef4963df3de98a19490440c412ddf0' },
    { name: 'preprocessor_config.json', size: 339, sha256: 'a6a76d28c93edb273669eb9e0b0636a2bddbb1272c3261e47b7ca6dfdbac1b8d' },
    { name: 'tokenizer_config.json', size: 282683, sha256: '2a4c4281cf9f51ac6ccc406fdc711a087afe6530f671fa7b80953edc498275ce' },
    { name: 'tokenizer.json', size: 2480466, sha256: '27fc476bfe7f17299480be2273fc0608e4d5a99aba2ab5dec5374b4482d1a566' },
    { name: 'onnx/encoder_model_quantized.onnx', size: 92326160, sha256: 'a43a83f3c5361cd591cfa7c36f14b43cf7cb22f47a415cc14a8d557be800fa92' },
    { name: 'onnx/decoder_model_merged_quantized.onnx', size: 156750845, sha256: 'ec07c3cbb64172c39791e26ee870a65ac22b458c36722bfe2776b3dbf741e0c9' },
  ],
};

/** The languages Whisper knows best, by the codes a Mac uses. For any other it's told English. */
const LANGUAGES = new Set('ar bg ca cs da de el en es et fa fi fr he hi hr hu id it ja ko lt lv ms nl no pl pt ro ru sk sl sr sv ta th tr uk ur vi zh'.split(' '));

/** Whisper describes sounds that aren't speech, like "[BLANK_AUDIO]" or "(music)". Nobody said those. */
export const spoken = (text: string): string => text.replace(/\[[^\]]*\]|\((?:[a-z ]*(?:music|silence|noise|applause|laugh|sigh|cough|click|typing|beep|wind|inaudible)[a-z ]*)\)|[♪♫]+/gi, ' ').replace(/\s+/g, ' ').trim();

interface Options { dir: string; worker: string; model?: typeof WHISPER; fetch?: (url: string, init: { signal: AbortSignal }) => Promise<Response>; idle?: number }

/** Speech to text on this Mac. Downloads its model the first time, and closes the listener when it hasn't been needed for a while. */
export class Speech {
  /** How much of the model has arrived, from 0 to 1, while it's being downloaded. */
  progress: number | null = null;
  private o: Required<Options>;
  private getting: Promise<void> | null = null;
  private child: ChildProcess | null = null;
  private loaded: Promise<void> | null = null;
  private waiting = new Map<number, { done: (text: string) => void; fail: (err: Error) => void }>();
  private next = 1;
  private timer: NodeJS.Timeout | undefined;

  constructor(options: Options) { this.o = { model: WHISPER, fetch: (url, init) => fetch(url, init), idle: 120_000, ...options }; }

  /** Everything that takes time, so it can be done while you're still talking. */
  async ready(): Promise<void> {
    clearTimeout(this.timer);
    await (this.getting ??= this.download().finally(() => { this.getting = null; this.progress = null; }));
    await this.start();
    this.rest();
  }

  async write(audio: Float32Array, locale: string): Promise<string> {
    await this.ready();
    const language = locale.toLowerCase().split(/[-_]/)[0]!;
    const id = this.next++;
    try {
      return spoken(await new Promise<string>((done, fail) => {
        this.waiting.set(id, { done, fail });
        clearTimeout(this.timer);
        this.child!.send({ id, audio, language: LANGUAGES.has(language) ? language : 'en' } satisfies Heard);
      }));
    } finally { this.waiting.delete(id); this.rest(); }
  }

  close(): void { clearTimeout(this.timer); this.child?.kill(); }

  private rest(): void {
    clearTimeout(this.timer);
    if (!this.waiting.size) this.timer = setTimeout(() => this.close(), this.o.idle).unref();
  }

  private start(): Promise<void> {
    return this.loaded ??= new Promise<void>((done, fail) => {
      const child = fork(this.o.worker, [this.o.dir], { serialization: 'advanced', execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
      this.child = child;
      child.on('message', (reply: Reply) => {
        if ('ready' in reply) return done();
        const asked = reply.id === undefined ? undefined : this.waiting.get(reply.id);
        if ('text' in reply) asked?.done(reply.text);
        else if (asked) asked.fail(new Error(`Couldn’t write that down: ${reply.error}`));
        else { fail(new Error(`The speech model didn’t open: ${reply.error}`)); child.kill(); }
      });
      const gone = () => {
        if (this.child === child) { this.child = null; this.loaded = null; }
        const err = new Error('The speech model stopped. Try again.');
        fail(err);
        for (const w of this.waiting.values()) w.fail(err);
      };
      child.once('exit', gone);
      child.once('error', gone);
    });
  }

  private async download(): Promise<void> {
    const { dir, model } = this.o;
    const missing = model.files.filter((f) => !existsSync(path.join(dir, f.name))); // A file only gets its name once it's been checked.
    if (!missing.length) return;
    const total = missing.reduce((sum, f) => sum + f.size, 0);
    let got = 0;
    this.progress = 0;
    for (const f of missing) {
      const to = path.join(dir, f.name), part = `${to}.part`;
      mkdirSync(path.dirname(to), { recursive: true });
      const stuck = new AbortController();
      let clock = setTimeout(() => stuck.abort(), 30_000);
      try {
        const res = await this.o.fetch(model.from + f.name, { signal: stuck.signal });
        if (!res.ok || !res.body) throw new Error(`it answered ${res.status}`);
        const hash = createHash('sha256'), file = createWriteStream(part);
        for await (const piece of res.body as unknown as AsyncIterable<Uint8Array>) {
          clearTimeout(clock);
          clock = setTimeout(() => stuck.abort(), 30_000);
          hash.update(piece);
          if (!file.write(piece)) await once(file, 'drain');
          this.progress = Math.min(1, (got += piece.length) / total);
        }
        file.end();
        await finished(file);
        if (hash.digest('hex') !== f.sha256) throw new Error('a file arrived damaged');
        renameSync(part, to);
      } catch (err) {
        rmSync(part, { force: true });
        throw new Error(`Couldn’t download the speech model: ${stuck.signal.aborted ? 'the connection stalled' : err instanceof Error ? err.message : String(err)}.`);
      } finally { clearTimeout(clock); }
    }
  }
}
