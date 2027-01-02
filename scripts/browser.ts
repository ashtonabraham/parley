/**
 * Runs Parley's real engine behind a small local server so the interface can be
 * opened in a browser: for quick UI work, and for the interface tests.
 *
 *   npm run build && node scripts/browser.ts
 *
 * Development only. It listens on this computer alone and every call needs a
 * token that is baked into the page, so other sites cannot reach it.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ParleyEngine } from '../src/core/engine.ts';
import type { SpawnPty } from '../src/core/terminal.ts';
import { ENGINE_METHODS } from '../src/shared/types.ts';

const ui = fileURLToPath(new URL('../dist/ui/', import.meta.url));
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

/** A pty without native modules, borrowed from Python's standard library. */
const PTY = `
import os,pty,sys,select,struct,fcntl,termios
def size(fd,s):
    c,r=map(int,s.split()); fcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack('HHHH',r,c,0,0))
pid,fd=pty.fork()
if pid==0: os.execvp(sys.argv[1],sys.argv[1:2])
size(fd,sys.argv[2])
while True:
    for f in select.select([0,3,fd],[],[])[0]:
        try: d=os.read(f,65536)
        except OSError: sys.exit()
        if not d: sys.exit()
        if f==0: os.write(fd,d)
        elif f==3: size(fd,d.decode().strip().split('\\n')[-1])
        else: os.write(1,d)
`;
const pythonPty: SpawnPty = ({ shell, cwd, env, cols, rows }) => {
  const child = spawn('python3', ['-c', PTY, shell, `${cols} ${rows}`], { cwd, env, stdio: ['pipe', 'pipe', 'inherit', 'pipe'] });
  const control = child.stdio[3] as import('node:stream').Writable;
  for (const s of [child.stdin!, control]) s.on('error', () => {});
  child.stdout!.setEncoding('utf8');
  return {
    onData: (fn) => child.stdout!.on('data', fn), onExit: (fn) => child.on('close', () => fn()),
    write: (d) => child.stdin!.write(d), resize: (c, r) => control.write(`${c} ${r}\n`), kill: () => child.kill(),
  };
};

export async function serve(opts: { dir: string; env?: NodeJS.ProcessEnv; port?: number; command?: string; codex?: string; pick?: (purpose?: 'project' | 'add') => string }) {
  const bin = path.join(opts.dir, 'trash');
  await mkdir(bin, { recursive: true });
  const engine = new ParleyEngine({ dir: opts.dir, env: opts.env ?? process.env, command: opts.command, codex: opts.codex, spawnPty: pythonPty, trash: (p) => rename(p, path.join(bin, `${Date.now()}-${path.basename(p)}`)) });
  await engine.load();
  void engine.catchUp();
  const token = randomUUID();

  const shim = `
    const post = async (method, args) => {
      const r = await fetch('/call', { method: 'POST', headers: { 'x-token': '${token}' }, body: JSON.stringify({ method, args }) });
      const reply = await r.json();
      if (!reply.ok) throw new Error(reply.error);
      return reply.value;
    };
    window.parley = {
      engine: Object.fromEntries(${JSON.stringify(ENGINE_METHODS)}.map((m) => [m, (...args) => post(m, args)])),
      shell: { pickFolder: (purpose) => post('pick', [purpose]), openExternal: async (u) => { window.open(u, '_blank', 'noopener'); }, capture: async () => null, pathForFile: () => '', setTheme: async () => false, allowMicrophone: async () => false, readySpeech: async () => {}, speechProgress: async () => null, writeDown: async () => '', canDictate: false, canSetTheme: false, canCapture: false },
      onEvent(fn) { const s = new EventSource('/events?token=${token}'); s.onmessage = (e) => fn(JSON.parse(e.data)); return () => s.close(); },
    };`;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? '')) { res.writeHead(403).end(); return; }
    if (url.pathname === '/events' && url.searchParams.get('token') === token) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' }).write(':ok\n\n');
      const off = engine.onEvent((e) => res.write(`data: ${JSON.stringify(e)}\n\n`));
      req.on('close', off);
      return;
    }
    if (url.pathname === '/call' && req.method === 'POST' && req.headers['x-token'] === token) {
      let raw = '';
      for await (const c of req) raw += c;
      const { method, args } = JSON.parse(raw);
      let reply: object;
      try {
        if (method !== 'pick' && !ENGINE_METHODS.includes(method)) throw new Error('Unknown method');
        reply = { ok: true, value: method === 'pick' ? (opts.pick?.(args[0]) ?? process.cwd()) : await (engine as unknown as Record<string, (...a: unknown[]) => unknown>)[method]!(...args) };
      } catch (err) { reply = { ok: false, error: (err as Error).message }; }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
      return;
    }
    if (url.pathname === '/shim.js') { res.writeHead(200, { 'content-type': 'text/javascript' }).end(shim); return; }
    if (url.pathname === '/favicon.ico') { res.writeHead(204).end(); return; } // Chrome asks; there isn't one.
    const name = url.pathname === '/' ? 'index.html' : path.basename(url.pathname);
    try {
      let body: string | Buffer = await readFile(path.join(ui, name));
      if (name === 'index.html') body = body.toString().replace('<script src="./index.js">', '<script src="./shim.js"></script><script src="./index.js">');
      res.writeHead(200, { 'content-type': TYPES[path.extname(name)] ?? 'application/octet-stream', 'cross-origin-resource-policy': 'same-origin' }).end(body);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise<void>((ok) => server.listen(opts.port ?? 0, '127.0.0.1', ok));
  const { port } = server.address() as import('node:net').AddressInfo;
  return { url: `http://localhost:${port}`, engine, close: async () => { await engine.close(); server.closeAllConnections(); server.close(); } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { url } = await serve({ dir: path.resolve('.browser-data'), port: 4310 });
  console.log(`Parley is at ${url}`);
}
