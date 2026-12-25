import type { EngineEvent, TermHistory } from '../shared/types.ts';

export interface Pty {
  onData(fn: (data: string) => void): unknown;
  onExit(fn: () => void): unknown;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}
export type SpawnPty = (opts: { cwd: string; env: NodeJS.ProcessEnv; cols: number; rows: number }) => Pty;

const SCROLLBACK = 200_000;

/** One shell per conversation. It outlives the panel, so hiding it loses nothing. */
export class Terminals {
  private open = new Map<string, { pty: Pty; text: string; end: number }>();
  private spawn: SpawnPty;
  private emit: (e: EngineEvent) => void;
  constructor(spawn: SpawnPty, emit: (e: EngineEvent) => void) { this.spawn = spawn; this.emit = emit; }

  /** Start or reattach. Returns what has been printed so far. */
  start(id: string, cwd: string, env: NodeJS.ProcessEnv, cols: number, rows: number): TermHistory {
    const existing = this.open.get(id);
    if (existing) { existing.pty.resize(cols, rows); return { text: existing.text, end: existing.end }; }
    const pty = this.spawn({ cwd, env: { ...env, TERM: 'xterm-256color', COLORTERM: 'truecolor' }, cols, rows });
    const entry = { pty, text: '', end: 0 };
    this.open.set(id, entry);
    pty.onData((data) => {
      entry.text = (entry.text + data).slice(-SCROLLBACK);
      entry.end += data.length;
      this.emit({ type: 'term-data', conversationId: id, data, end: entry.end });
      const url = findServer(data);
      if (url) this.emit({ type: 'server-found', conversationId: id, url });
    });
    pty.onExit(() => {
      if (this.open.get(id) !== entry) return;
      this.open.delete(id);
      this.emit({ type: 'term-exit', conversationId: id });
    });
    return { text: '', end: 0 };
  }
  write(id: string, data: string): void { this.open.get(id)?.pty.write(data); }
  resize(id: string, cols: number, rows: number): void { this.open.get(id)?.pty.resize(cols, rows); }
  close(id: string): void { const t = this.open.get(id); this.open.delete(id); t?.pty.kill(); }
  closeAll(): void { for (const id of [...this.open.keys()]) this.close(id); }
}

/** Spot a dev server announcing itself, e.g. "Local: http://localhost:5173/". */
export function findServer(text: string): string | null {
  // eslint-disable-next-line no-control-regex
  const plain = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  const m = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})(\/[^\s"'`)\]>]*)?/.exec(plain);
  if (!m) return null;
  return m[0].replace(/0\.0\.0\.0|\[::1?\]/, 'localhost').replace(/[.,;:]+$/, '');
}
