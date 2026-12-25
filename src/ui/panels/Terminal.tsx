import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState } from 'react';
import type { EngineEvent } from '../../shared/types.ts';
import { engine, getState, setState, touched } from '../store.ts';

const dark = window.matchMedia('(prefers-color-scheme: dark)');
const theme = () => (dark.matches
  ? { background: '#1e1e1e', foreground: '#e8e8ea', cursor: '#e8e8ea', selectionBackground: '#4a4a50' }
  : { background: '#ffffff', foreground: '#1d1d1f', cursor: '#1d1d1f', selectionBackground: '#cfe0ff', yellow: '#8a6100', brightYellow: '#8a6100', green: '#1b7f37', brightGreen: '#1b7f37', cyan: '#0b7285', brightCyan: '#0b7285', white: '#6e6e73', brightWhite: '#1d1d1f' });

export function TerminalPanel({ id }: { id: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');
  const [ended, setEnded] = useState(false);
  const [round, setRound] = useState(0);

  useEffect(() => {
    setError('');
    setEnded(false);
    const term = new Terminal({ fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace', fontSize: 12.5, lineHeight: 1.25, theme: theme(), scrollback: 5000, macOptionIsMeta: true });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(box.current!);
    fit.fit();

    let shown = -1; // Until the history arrives, hold on to anything new.
    const early: { data: string; end: number }[] = [];
    let gone = false;
    const onData = (e: Event) => { const d = (e as CustomEvent<EngineEvent & { type: 'term-data' }>).detail; if (d.conversationId !== id) return; if (shown < 0) early.push(d); else term.write(d.data); };
    const onExit = (e: Event) => { if ((e as CustomEvent<EngineEvent & { type: 'term-exit' }>).detail.conversationId === id) setEnded(true); };
    const onTheme = () => { term.options.theme = theme(); };
    touched.addEventListener('term-data', onData);
    touched.addEventListener('term-exit', onExit);
    dark.addEventListener('change', onTheme);
    engine.termOpen(id, term.cols, term.rows).then((history) => { if (gone) return; term.write(history.text); shown = history.end; for (const d of early) if (d.end > shown) term.write(d.data); if (getState().focusTerminal) { setState({ focusTerminal: false }); term.focus(); } }, (err: Error) => setError(err.message));
    term.onData((d: string) => void engine.termInput(id, d));
    const watch = new ResizeObserver(() => { if (!box.current?.clientWidth) return; fit.fit(); void engine.termResize(id, term.cols, term.rows); });
    watch.observe(box.current!);
    return () => {
      gone = true;
      watch.disconnect();
      touched.removeEventListener('term-data', onData);
      touched.removeEventListener('term-exit', onExit);
      dark.removeEventListener('change', onTheme);
      term.dispose();
    };
  }, [id, round]);

  return (
    <div className="shell">
      {error && <p className="empty">The terminal couldn’t start: {error}</p>}
      {ended && <div className="empty">This terminal session ended. <button type="button" className="btn" onClick={() => setRound(round + 1)}>Start a new one</button></div>}
      <div ref={box} className="xterm-box" />
    </div>
  );
}
