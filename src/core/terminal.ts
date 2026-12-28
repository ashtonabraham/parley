import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { EngineEvent, TerminalInfo, TermHistory } from '../shared/types.ts';

export interface Pty {
  onData(fn: (data: string) => void): unknown;
  onExit(fn: () => void): unknown;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}
export type SpawnPty = (opts: { shell: string; cwd: string; env: NodeJS.ProcessEnv; cols: number; rows: number }) => Pty;

const SCROLLBACK = 200_000;

/** The shells on offer: your own first, then the two that come with every Mac. */
export function findShells(own = '/bin/zsh'): string[] {
  const found = new Map<string, string>();
  for (const p of [own, '/bin/zsh', '/bin/bash']) if (existsSync(p) && !found.has(path.basename(p))) found.set(path.basename(p), p);
  return found.size ? [...found.values()] : ['/bin/sh'];
}

/** A shell has no process until it is first shown, when its size is known, and none after it exits. */
interface Session { info: TerminalInfo; conversationId: string; shell: string; run?: string; pty: Pty | null; text: string; end: number }

/** Every conversation's shells. They outlive the panel, so hiding it loses nothing. */
export class Terminals {
  private all = new Map<string, Session>();
  private spawn: SpawnPty;
  private paths: string[];
  private emit: (e: EngineEvent) => void;
  constructor(spawn: SpawnPty, paths: string[], emit: (e: EngineEvent) => void) { this.spawn = spawn; this.paths = paths; this.emit = emit; }

  /** What you can pick from, by name. The first is the default. */
  get shells(): string[] { return this.paths.map((p) => path.basename(p)); }

  list(conversationId: string): TerminalInfo[] { return this.of(conversationId).map((s) => s.info); }
  private of(conversationId: string): Session[] { return [...this.all.values()].filter((s) => s.conversationId === conversationId); }

  /** Shells are chosen by name, so only the ones on offer can ever be started. */
  add(conversationId: string, { shell: name = this.shells[0]!, run }: { shell?: string; run?: string } = {}): TerminalInfo {
    const shell = this.paths.find((p) => path.basename(p) === name);
    if (!shell) throw new Error(`${name} isn’t available on this computer.`);
    const taken = new Set(this.list(conversationId).map((t) => t.name));
    let label = name;
    for (let n = 2; taken.has(label); n++) label = `${name} ${n}`;
    const info = { id: randomUUID(), name: label };
    this.all.set(info.id, { info, conversationId, shell, run, pty: null, text: '', end: 0 });
    this.changed(conversationId);
    return info;
  }

  /** Start or reattach. Returns what has been printed so far. */
  start(id: string, cwd: string, env: NodeJS.ProcessEnv, cols: number, rows: number): TermHistory {
    const s = this.all.get(id);
    if (!s) throw new Error('That terminal was closed.');
    if (s.pty) { s.pty.resize(cols, rows); return { text: s.text, end: s.end }; }
    const pty = this.spawn({ shell: s.shell, cwd, env: { ...env, TERM: 'xterm-256color', COLORTERM: 'truecolor' }, cols, rows });
    Object.assign(s, { pty, text: '', end: 0 });
    pty.onData((data) => {
      if (s.pty !== pty) return;
      s.text = (s.text + data).slice(-SCROLLBACK);
      s.end += data.length;
      this.emit({ type: 'term-data', terminalId: id, data, end: s.end });
      const url = findServer(data);
      if (url) this.emit({ type: 'server-found', conversationId: s.conversationId, url });
    });
    pty.onExit(() => {
      if (s.pty !== pty) return;
      s.pty = null;
      // One of several just goes away. The last one stays, to offer a fresh start.
      if (this.of(s.conversationId).length > 1) this.close(id);
      else this.emit({ type: 'term-exit', terminalId: id });
    });
    if (s.run) pty.write(`${s.run}\r`);
    s.run = undefined;
    return { text: '', end: 0 };
  }
  write(id: string, data: string): void { this.all.get(id)?.pty?.write(data); }
  resize(id: string, cols: number, rows: number): void { this.all.get(id)?.pty?.resize(cols, rows); }
  close(id: string): void {
    const s = this.all.get(id);
    if (!s) return;
    this.all.delete(id);
    const { pty } = s;
    s.pty = null;
    pty?.kill();
    this.changed(s.conversationId);
  }
  /** Close one conversation's terminals, or everyone's. */
  closeAll(conversationId?: string): void { for (const s of [...this.all.values()]) if (!conversationId || s.conversationId === conversationId) this.close(s.info.id); }
  private changed(conversationId: string): void { this.emit({ type: 'terminals', conversationId, terminals: this.list(conversationId) }); }
}

/** Spot a dev server announcing itself, e.g. "Local: http://localhost:5173/". */
export function findServer(text: string): string | null {
  // eslint-disable-next-line no-control-regex
  const plain = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  const m = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})(\/[^\s"'`)\]>]*)?/.exec(plain);
  if (!m) return null;
  return m[0].replace(/0\.0\.0\.0|\[::1?\]/, 'localhost').replace(/[.,;:]+$/, '');
}
