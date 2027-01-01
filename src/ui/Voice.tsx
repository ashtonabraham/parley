import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { heardAnything } from '../shared/sound.ts';
import { Icon } from './bits.tsx';
import { handOver, MicIcon } from './MicIcon.tsx';
import { attempt, shell, toast } from './store.ts';
import { NOT_ALLOWED, record, type Recording } from './voice.ts';

const LONGEST = 10 * 60; // Seconds, in case it's forgotten.
const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

const STEP = 90; // Milliseconds of sound in each bar.
const APART = 4;

/** Sound going by, newest on the right. It glides along, and each bar grows as it comes in. It stays where it is once you stop. */
function Wave({ recording }: { recording: Recording | null }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const past = useRef({ bars: [] as number[], age: 0, times: 0 }); // How loud each was, how long ago the newest began, and how often it's been measured.
  useEffect(() => {
    const el = canvas.current!, pen = el.getContext('2d')!, heard = past.current;
    const draw = () => {
      const { clientWidth: w, clientHeight: h } = el, sharp = window.devicePixelRatio, [wide, high] = [Math.round(w * sharp), Math.round(h * sharp)];
      if (el.width !== wide || el.height !== high) { el.width = wide; el.height = high; }
      pen.setTransform(sharp, 0, 0, sharp, 0, 0);
      pen.clearRect(0, 0, w, h);
      pen.fillStyle = getComputedStyle(el).color;
      for (let i = 0; ; i++) {
        const age = heard.age + i * STEP, x = w - (age / STEP) * APART;
        if (x < -2) break;
        const level = heard.bars[heard.bars.length - 1 - i], grown = level === undefined ? 0 : 1 - (1 - Math.min(1, age / (STEP * 4))) ** 3;
        const tall = 2 + Math.max(0, (level ?? 0) ** 1.8 * h - 2) * grown; // Talking is mostly loud, so this shows more of the difference.
        pen.globalAlpha = 0.35 + 0.65 * grown;
        pen.beginPath();
        pen.roundRect(x, (h - tall) / 2, 2, tall, 1);
        pen.fill();
      }
    };
    draw();
    if (!recording) return;
    let last = performance.now();
    const move = (now: number) => {
      heard.age += Math.max(0, Math.min(100, now - last)); // It waits while the window can't be seen.
      last = now;
      while (heard.age >= STEP) { heard.age -= STEP; heard.times = 0; heard.bars.push(0); if (heard.bars.length > 1000) heard.bars.shift(); }
      const newest = heard.bars.length - 1;
      if (newest >= 0) heard.bars[newest]! += (recording.level() - heard.bars[newest]!) / ++heard.times;
      draw();
      next = requestAnimationFrame(move);
    };
    let next = requestAnimationFrame(move);
    return () => cancelAnimationFrame(next);
  }, [recording]);
  return <canvas ref={canvas} aria-hidden="true" />;
}

/**
 * Where the message box was, while you talk. `onText` gets what you said. If you
 * go to another conversation it stops listening, and what you'd said by then
 * still ends up in the message you were saying it for.
 */
export function Voice({ onText, onClose }: { onText: (said: string) => void; onClose: () => void }) {
  const [recording, setRecording] = useState<Recording | null>(null);
  const [stage, setStage] = useState<'asking' | 'listening' | 'writing' | 'failed'>('asking');
  const [seconds, setSeconds] = useState(0);
  const [progress, setProgress] = useState<number | null>(null);
  const live = useRef<Recording | null>(null);
  const audio = useRef<Float32Array | null>(null);
  const done = useRef<HTMLButtonElement>(null);
  const gone = useRef(false);
  const dropped = useRef(false);

  const finish = async () => {
    const from = live.current;
    live.current = null;
    if (!from && !audio.current) return;
    setStage('writing');
    try {
      audio.current ??= await from!.stop();
      if (!heardAnything(audio.current)) { if (!gone.current) toast('Didn’t hear anything.'); onClose(); return; }
      const said = await shell.writeDown(audio.current);
      if (dropped.current) return;
      if (said) onText(said); else if (!gone.current) toast('Didn’t catch that.');
      onClose();
    } catch (err) {
      if (dropped.current) return;
      toast(err instanceof Error ? err.message : String(err));
      setStage('failed'); // What you said is still here to try again.
    }
  };
  const cancel = () => { dropped.current = true; live.current?.cancel(); live.current = null; onClose(); };

  useEffect(() => {
    void (async () => {
      try {
        if (!(await shell.allowMicrophone())) throw new Error(NOT_ALLOWED);
        if (gone.current) return;
        void shell.readySpeech().catch(() => {}); // Said later, if it's still a problem once there's something to write down.
        const started = await record();
        if (gone.current) { started.cancel(); return; }
        live.current = started;
        setRecording(started);
        setStage('listening');
      } catch (err) { if (!gone.current) { await attempt(Promise.reject(err)); onClose(); } }
    })();
    return () => { gone.current = true; if (live.current) void finish(); };
  }, []);

  useLayoutEffect(() => { handOver(done.current!.closest('.field')!.querySelector(':scope > .mic')!)(done.current!); }, []);
  useEffect(() => { done.current!.focus(); }, []); // And there it stays, so return means done and the box keeps its glow.
  useEffect(() => {
    if (stage !== 'listening') return;
    const began = Date.now();
    const timer = setInterval(() => { const s = Math.floor((Date.now() - began) / 1000); setSeconds(s); if (s >= LONGEST) void finish(); }, 250);
    return () => clearInterval(timer);
  }, [stage]);
  useEffect(() => {
    const timer = setInterval(() => { void shell.speechProgress().then(setProgress, () => {}); }, 300);
    return () => clearInterval(timer);
  }, []);

  const about = progress !== null ? `First time only: getting the speech model, ${Math.floor(progress * 100)}%` : stage === 'asking' ? 'Waiting for the microphone' : stage === 'writing' ? 'Writing it down' : stage === 'failed' ? 'That didn’t work' : '';
  const busy = stage === 'asking' || stage === 'writing';
  return (
    <div className="voice" role="group" aria-label="Dictation" data-stage={stage} onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); } }}>
      <button type="button" className="mic voice-off" aria-label="Cancel" title="Cancel (esc)" onClick={cancel}><Icon name="close" size={15} /></button>
      <Wave recording={stage === 'listening' ? recording : null} />
      <span role="status">{about || <span className="unseen">Listening</span>}</span>
      <time>{clock(seconds)}</time>
      <button type="button" ref={done} className="send voice-done" aria-label={stage === 'failed' ? 'Try again' : 'Done'} title={stage === 'failed' ? 'Try again' : 'Done (return)'} aria-disabled={busy} onClick={() => { if (!busy) void finish(); }}>
        <MicIcon shape={({ asking: 'mic', listening: 'check', writing: 'busy', failed: 'again' } as const)[stage]} />
      </button>
    </div>
  );
}
