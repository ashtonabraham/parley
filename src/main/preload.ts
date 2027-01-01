import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { ENGINE_METHODS, type Bridge, type EngineEvent } from '../shared/types.ts';

async function call(channel: string, ...args: unknown[]): Promise<unknown> {
  const reply = await ipcRenderer.invoke(channel, ...args);
  if (!reply.ok) throw new Error(reply.error);
  return reply.value;
}

const engine = Object.fromEntries(ENGINE_METHODS.map((m) => [m, (...args: unknown[]) => call('engine', m, args)]));

const bridge: Bridge = {
  engine: engine as unknown as Bridge['engine'],
  shell: {
    pickFolder: (purpose) => call('pick-folder', purpose) as Promise<string | null>,
    openExternal: (url) => call('open-external', url) as Promise<void>,
    capture: (rect) => call('capture', rect) as Promise<string | null>,
    pathForFile: (file) => webUtils.getPathForFile(file),
    setTheme: (theme) => call('set-theme', theme) as Promise<boolean>,
    allowMicrophone: () => call('allow-microphone') as Promise<boolean>,
    readySpeech: () => call('ready-speech') as Promise<void>,
    speechProgress: () => call('speech-progress') as Promise<number | null>,
    writeDown: (audio) => call('write-down', audio) as Promise<string>,
    canSetTheme: true,
    canCapture: true,
    canDictate: process.platform === 'darwin' && process.arch === 'arm64', // What runs the speech model isn't made for Intel Macs.
  },
  onEvent(fn) {
    const listener = (_: unknown, e: EngineEvent) => fn(e);
    ipcRenderer.on('event', listener);
    return () => ipcRenderer.off('event', listener);
  },
};
contextBridge.exposeInMainWorld('parley', bridge);
ipcRenderer.on('command', (_, command: string) => window.dispatchEvent(new CustomEvent('parley-command', { detail: command })));
