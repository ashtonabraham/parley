import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, Notification, shell, type IpcMainInvokeEvent, type MenuItemConstructorOptions } from 'electron';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ParleyEngine } from '../core/engine.ts';
import { loginPath } from '../core/locate.ts';
import { ENGINE_METHODS, THEMES, type Conversation, type Engine, type EngineEvent, type Theme } from '../shared/types.ts';
import { spawnPty } from './pty.ts';

app.setName('Parley');

const buildOnDisk = (): string => { try { return readFileSync(path.join(__dirname, 'build.txt'), 'utf8'); } catch { return ''; } };
/** The build this process is running, whatever is on disk by now. */
const build = buildOnDisk();

if (!app.requestSingleInstanceLock()) app.quit();

let win: BrowserWindow | null = null;
let engine: ParleyEngine | null = null;
let quitting = false;

const starting = (async () => {
  await app.whenReady();
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: await loginPath() };
  // Left over from the terminal Parley was started in. They describe that terminal, not ours.
  for (const key of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'ELECTRON_RUN_AS_NODE', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION', 'TERM_SESSION_ID']) delete env[key];
  const e = new ParleyEngine({ dir: app.getPath('userData'), env, spawnPty, trash: (p) => shell.trashItem(p) });
  await e.load();
  e.onEvent(relay);
  engine = e;
  void e.catchUp();
  return e;
})();

// ── Window ───────────────────────────────────────────────────────────────────

function createWindow(): void {
  const mac = process.platform === 'darwin';
  win = new BrowserWindow({
    width: 1240, height: 820, minWidth: 720, minHeight: 480, show: false,
    title: 'Parley',
    ...(mac ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 18, y: 18 }, vibrancy: 'sidebar' as const, visualEffectState: 'followWindow' as const } : { backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1e1e' : '#ffffff' }),
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: true },
  });
  win.once('ready-to-show', () => win?.show());
  win.on('closed', () => { win = null; });
  win.on('focus', () => app.setBadgeCount(0));

  // The window only ever shows Parley. Links open in the browser; previews live in a sandboxed frame.
  win.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_wc, _permission, done) => done(false));
  void win.loadFile(path.join(__dirname, 'ui/index.html'));
}

// Electron passes the theme on to everything in the window: Parley's styles, the terminal and the preview.
const settingsFile = (): string => path.join(app.getPath('userData'), 'settings.json');
function savedTheme(): Theme {
  try { const { theme } = JSON.parse(readFileSync(settingsFile(), 'utf8')); return THEMES.includes(theme) ? theme : 'system'; } catch { return 'system'; }
}
function setTheme(theme: Theme): boolean {
  if (!THEMES.includes(theme)) throw new Error('Unknown theme');
  nativeTheme.themeSource = theme;
  writeFileSync(`${settingsFile()}.tmp`, JSON.stringify({ theme }));
  renameSync(`${settingsFile()}.tmp`, settingsFile());
  return nativeTheme.shouldUseDarkColors;
}

function openExternal(url: string): void { if (/^https?:\/\//i.test(url)) void shell.openExternal(url); }

// ── Bridge ───────────────────────────────────────────────────────────────────

type Reply = { ok: true; value: unknown } | { ok: false; error: string };

/** Accept calls only from our own page, never from a preview frame. */
function handle(channel: string, fn: (...args: never[]) => unknown): void {
  ipcMain.handle(channel, async (e: IpcMainInvokeEvent, ...args: unknown[]): Promise<Reply> => {
    if (!win || e.senderFrame !== win.webContents.mainFrame) return { ok: false, error: 'Not allowed' };
    try { return { ok: true, value: await fn(...(args as never[])) }; } catch (err) { return { ok: false, error: err instanceof Error ? err.message : String(err) }; }
  });
}

handle('engine', async (method: keyof Engine, args: unknown[]) => {
  if (!ENGINE_METHODS.includes(method)) throw new Error('Unknown method');
  const target = (await starting) as unknown as Record<string, (...a: unknown[]) => unknown>;
  return target[method]!(...args);
});
handle('pick-folder', async (purpose?: 'project' | 'add') => {
  const words = purpose === 'add' ? { buttonLabel: 'Add', message: 'Choose a folder Claude can use in this conversation, along with the project' } : { buttonLabel: 'Open', message: 'Choose the project you want to work on' };
  const res = await dialog.showOpenDialog(win!, { properties: ['openDirectory', 'createDirectory'], ...words });
  return res.filePaths[0] ?? null;
});
handle('open-external', openExternal);
handle('set-theme', setTheme);
handle('capture', async (r: Electron.Rectangle) => (await win!.webContents.capturePage({ x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) })).toPNG().toString('base64'));

const known = new Map<string, Conversation['status']>();

function relay(e: EngineEvent): void {
  win?.webContents.send('event', e);
  if (e.type !== 'conversation') return;
  const { id, status, title, preview } = e.conversation;
  const before = known.get(id);
  known.set(id, status);
  if (before === undefined || before === status || win?.isFocused() || !Notification.isSupported()) return;
  if (status === 'working') return;
  const note = new Notification({ title, body: status === 'needs-you' ? 'Needs your answer' : preview, silent: status !== 'needs-you' });
  note.on('click', () => { reopen(); win?.webContents.send('command', `open:${id}`); });
  note.show();
  if (status === 'needs-you') app.setBadgeCount([...known.values()].filter((s) => s === 'needs-you').length);
}

// ── Menu ─────────────────────────────────────────────────────────────────────

const cmd = (label: string, accelerator: string, command: string): MenuItemConstructorOptions =>
  ({ label, accelerator, click: () => win?.webContents.send('command', command) });

function buildMenu(): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : []),
    { label: 'File', submenu: [cmd('New Conversation', 'CmdOrCtrl+N', 'new'), { type: 'separator' }, { role: 'close' }] },
    { role: 'editMenu' },
    { label: 'Conversation', submenu: [cmd('Find…', 'CmdOrCtrl+K', 'find'), cmd('Stop', 'CmdOrCtrl+.', 'stop'), { type: 'separator' }, cmd('Previous', 'CmdOrCtrl+Shift+[', 'previous'), cmd('Next', 'CmdOrCtrl+Shift+]', 'next')] },
    { label: 'View', submenu: [cmd('Changes', 'CmdOrCtrl+1', 'changes'), cmd('Terminal', 'CmdOrCtrl+2', 'terminal'), cmd('Preview', 'CmdOrCtrl+3', 'preview'), cmd('All Panels', 'CmdOrCtrl+0', 'all'), { type: 'separator' }, cmd('Show or Hide Sidebar', 'CmdOrCtrl+B', 'sidebar'), { label: 'Match System Light or Dark', click: () => { if (win) win.webContents.send('command', 'match'); else setTheme('system'); } }, { type: 'separator' }, { role: 'resetZoom', accelerator: 'CmdOrCtrl+Alt+0' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'togglefullscreen' }, { role: 'toggleDevTools' }] },
    { role: 'windowMenu' },
  ]));
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

void app.whenReady().then(() => { nativeTheme.themeSource = savedTheme(); buildMenu(); createWindow(); });
starting.catch((err: Error) => { dialog.showErrorBox('Parley couldn’t start', err.message); app.exit(1); });
app.on('activate', () => { if (!win && app.isReady()) reopen(); });
app.on('second-instance', reopen);

/**
 * On a Mac, closing the window leaves the app running. If Parley was rebuilt or
 * updated since, a new window would put new screens on top of an old engine, so
 * start again instead.
 */
function reopen(): void {
  if (buildOnDisk() !== build) { app.relaunch(); app.quit(); return; }
  if (!win) createWindow();
  win?.show();
}
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', (e) => {
  if (quitting || !engine) return;
  e.preventDefault(); // Give conversations a moment to reach the disk.
  quitting = true;
  void engine.close().finally(() => app.quit());
});
