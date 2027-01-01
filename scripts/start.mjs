// Opens Parley as a Mac app of its own. Run straight from a terminal, macOS takes
// it for part of whatever app that terminal is in: questions like "may this app
// use the microphone?" name the wrong app, or never come, because the answer for
// that app is already no.
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const electron = path.join(root, 'node_modules/electron');

/** A copy of Electron with Parley's name, made again whenever Electron or this file changes. */
export function parleyApp() {
  const app = path.join(root, 'node_modules/.parley/Parley.app'), note = path.join(root, 'node_modules/.parley/made-from.txt');
  const from = readFileSync(path.join(electron, 'package.json'), 'utf8') + readFileSync(fileURLToPath(import.meta.url), 'utf8');
  if (existsSync(app) && existsSync(note) && readFileSync(note, 'utf8') === from) return app;
  rmSync(path.dirname(app), { recursive: true, force: true });
  mkdirSync(path.dirname(app), { recursive: true });
  execFileSync('/usr/bin/ditto', ['--clone', path.join(electron, 'dist/Electron.app'), app]);
  const { NSMicrophoneUsageDescription } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).build.mac.extendInfo;
  for (const [key, value] of Object.entries({ CFBundleName: 'Parley', CFBundleDisplayName: 'Parley', CFBundleIdentifier: 'app.parley.dev', NSMicrophoneUsageDescription })) {
    execFileSync('/usr/bin/plutil', ['-replace', key, '-string', value, path.join(app, 'Contents/Info.plist')]);
  }
  const icons = path.join(path.dirname(app), 'Parley.iconset');
  mkdirSync(icons);
  copyFileSync(path.join(root, 'build/icon.png'), path.join(icons, 'icon_512x512@2x.png'));
  execFileSync('/usr/bin/iconutil', ['-c', 'icns', icons, '-o', path.join(app, 'Contents/Resources/electron.icns')]);
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'ignore' }); // Changing it broke the seal it came with.
  writeFileSync(note, from);
  return app;
}

function start() {
  const args = process.argv.slice(2);
  if (process.platform !== 'darwin') return spawn(path.join(electron, 'dist', readFileSync(path.join(electron, 'path.txt'), 'utf8')), [root, ...args], { stdio: 'inherit' }).on('exit', (code) => process.exit(code ?? 0));
  const app = parleyApp();
  const opened = spawn('/usr/bin/open', ['-n', '-W', '-a', app, '--args', root, ...args], { stdio: 'inherit' });
  opened.on('exit', (code) => process.exit(code ?? 0));
  // Control-C quits Parley, as it would if it ran right here.
  process.on('SIGINT', () => { try { execFileSync('/usr/bin/pkill', ['-f', `^${path.join(app, 'Contents/MacOS/Electron')} `]); } catch { /* It had quit already. */ } });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) start();
