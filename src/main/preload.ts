import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { ENGINE_METHODS, type Bridge, type EngineEvent, type Theme } from '../shared/types.ts';

async function call(channel: string, ...args: unknown[]): Promise<unknown> {
  const reply = await ipcRenderer.invoke(channel, ...args);
  if (!reply.ok) throw new Error(reply.error);
  return reply.value;
}

const engine = Object.fromEntries(ENGINE_METHODS.map((m) => [m, (...args: unknown[]) => call('engine', m, args)]));

const bridge: Bridge = {
  engine: engine as unknown as Bridge['engine'],
  shell: {
    pickFolder: () => call('pick-folder') as Promise<string | null>,
    openExternal: (url) => call('open-external', url) as Promise<void>,
    capture: (rect) => call('capture', rect) as Promise<string | null>,
    pathForFile: (file) => webUtils.getPathForFile(file),
    theme: () => call('theme') as Promise<Theme>,
    setTheme: (theme) => call('set-theme', theme) as Promise<void>,
    canCapture: true,
  },
  onEvent(fn) {
    const listener = (_: unknown, e: EngineEvent) => fn(e);
    ipcRenderer.on('event', listener);
    return () => ipcRenderer.off('event', listener);
  },
};
contextBridge.exposeInMainWorld('parley', bridge);
ipcRenderer.on('command', (_, command: string) => window.dispatchEvent(new CustomEvent('parley-command', { detail: command })));
