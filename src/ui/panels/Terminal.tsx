import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState } from 'react';
import type { EngineEvent, TerminalInfo } from '../../shared/types.ts';
import { Icon, Menu } from '../bits.tsx';
import { closeTerminal, engine, enterTerminal, frontTerminal, loadTerminals, newTerminal, setState, showTerminal, toggleSplit, touched, useStore } from '../store.ts';

const dark = window.matchMedia('(prefers-color-scheme: dark)');
const theme = () => (dark.matches
  ? { background: '#1e1e1e', foreground: '#e8e8ea', cursor: '#e8e8ea', selectionBackground: '#4a4a50' }
  : { background: '#ffffff', foreground: '#1d1d1f', cursor: '#1d1d1f', selectionBackground: '#cfe0ff', yellow: '#8a6100', brightYellow: '#8a6100', green: '#1b7f37', brightGreen: '#1b7f37', cyan: '#0b7285', brightCyan: '#0b7285', white: '#6e6e73', brightWhite: '#1d1d1f' });

const NONE: TerminalInfo[] = [];

/** The panel's title. It turns into tabs once there is more than one terminal to tell apart. */
export function TerminalTabs({ id }: { id: string }) {
  const terminals = useStore((s) => s.terminals[id]) ?? NONE;
  const front = useStore((s) => frontTerminal(s, id));
  const split = useStore((s) => s.split[id]);
  const shells = useStore((s) => s.shells);
  const tabs = useRef<HTMLDivElement>(null);
  useEffect(() => { tabs.current?.querySelector('[aria-pressed=true]')?.parentElement!.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }, [front, terminals]);
  return (
    <>
      {terminals.length < 2 ? <h2>Terminal</h2> : (
        <div className="tabs" role="group" aria-label="Open terminals" ref={tabs}>
          {terminals.map((t) => (
            <span key={t.id} className={`tab ${split?.includes(t.id) ? 'on-show' : ''}`}>
              <button type="button" aria-pressed={t.id === front} onClick={() => showTerminal(id, t.id)}>{t.name}</button>
              <button type="button" className="tab-close" aria-label={`Close ${t.name}`} title={`Close ${t.name}`} onClick={() => void closeTerminal(t.id)}><Icon name="close" size={11} /></button>
            </span>
          ))}
        </div>
      )}
      {terminals.length > 1 && <button type="button" className="icon-btn" aria-pressed={!!split} aria-label="Show two at once" title="Show two at once" onClick={() => toggleSplit(id)}><Icon name="split" /></button>}
      <Menu label="New terminal" className="icon-btn" align="end" options={shells.map((s, i) => ({ value: s, label: s, about: i ? undefined : 'Your usual shell' }))} onPick={(shell) => void newTerminal(id, { shell })}><Icon name="plus" /></Menu>
    </>
  );
}

/**
 * All of a conversation's terminals stay in place, with one or two on show. The
 * hidden ones keep the size they'd be shown at, so switching never redraws or
 * resizes a running program.
 */
export function TerminalPanel({ id }: { id: string }) {
  const terminals = useStore((s) => s.terminals[id]) ?? NONE;
  const front = useStore((s) => frontTerminal(s, id));
  const split = useStore((s) => s.split[id]);
  useEffect(() => { void loadTerminals(id); }, [id]);
  const place = (t: string) => (split ? (['first', 'second'][split.indexOf(t)] ?? 'behind') : t === front ? '' : 'behind');
  return <div className={`shells ${split ? 'split' : ''}`}>{terminals.map((t) => <Shell key={t.id} conversation={id} id={t.id} front={t.id === front} place={place(t.id)} />)}</div>;
}

function Shell({ conversation, id, front, place }: { conversation: string; id: string; front: boolean; place: string }) {
  const box = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal>(null);
  const [ready, setReady] = useState(false);
  const wanted = useStore((s) => s.focusTerminal);
  const [error, setError] = useState('');
  const [ended, setEnded] = useState(false);
  const [round, setRound] = useState(0);

  useEffect(() => {
    setError('');
    setEnded(false);
    setReady(false);
    const term = new Terminal({ fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace', fontSize: 12.5, lineHeight: 1.25, theme: theme(), scrollback: 5000, macOptionIsMeta: true });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(box.current!);
    terminal.current = term;
    fit.fit();

    let shown = -1; // Until the history arrives, hold on to anything new.
    const early: { data: string; end: number }[] = [];
    let gone = false;
    const onData = (e: Event) => { const d = (e as CustomEvent<EngineEvent & { type: 'term-data' }>).detail; if (d.terminalId !== id) return; if (shown < 0) early.push(d); else term.write(d.data); };
    const onExit = (e: Event) => { if ((e as CustomEvent<EngineEvent & { type: 'term-exit' }>).detail.terminalId === id) setEnded(true); };
    const onTheme = () => { term.options.theme = theme(); };
    touched.addEventListener('term-data', onData);
    touched.addEventListener('term-exit', onExit);
    dark.addEventListener('change', onTheme);
    engine.termOpen(conversation, id, term.cols, term.rows).then((history) => { if (gone) return; term.write(history.text); shown = history.end; for (const d of early) if (d.end > shown) term.write(d.data); setReady(true); }, (err: Error) => setError(err.message));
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

  useEffect(() => { if (front && ready && wanted) { setState({ focusTerminal: false }); terminal.current!.focus(); } }, [front, ready, wanted]);

  return (
    <div className={`shell ${place}`} onFocus={() => enterTerminal(conversation, id)}>
      {error && <p className="empty">The terminal couldn’t start: {error}</p>}
      {ended && <div className="empty">This terminal session ended. <button type="button" className="btn" onClick={() => setRound(round + 1)}>Start a new one</button></div>}
      <div ref={box} className="xterm-box" />
    </div>
  );
}
