import { createRequire } from 'node:module';
import type { Pty, SpawnPty } from '../core/terminal.ts';

const load = createRequire(__filename);

export const spawnPty: SpawnPty = ({ cwd, env, cols, rows }) => {
  // Loaded on first use, so a broken native module costs you the terminal, not the app.
  const pty = load('node-pty') as typeof import('node-pty');
  const shell = env.SHELL || '/bin/zsh';
  return pty.spawn(shell, ['-l'], { name: 'xterm-256color', cwd, env: env as Record<string, string>, cols, rows }) as unknown as Pty;
};
