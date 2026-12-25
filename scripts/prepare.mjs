// Two things npm can leave undone, depending on its version and settings.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

// Newer npm versions can skip install scripts, which is how Electron downloads itself.
if (!existsSync('node_modules/electron/dist') && existsSync('node_modules/electron/install.js')) {
  execFileSync(process.execPath, ['node_modules/electron/install.js'], { stdio: 'inherit' });
}

// node-pty has shipped this helper without its executable bit, which breaks the
// terminal with "posix_spawnp failed". https://github.com/microsoft/node-pty/pull/858
const prebuilds = 'node_modules/node-pty/prebuilds';
if (existsSync(prebuilds)) {
  for (const dir of readdirSync(prebuilds)) {
    const helper = path.join(prebuilds, dir, 'spawn-helper');
    if (existsSync(helper)) chmodSync(helper, 0o755);
  }
}
