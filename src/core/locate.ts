import { execFile } from 'node:child_process';
import { access, constants } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** ChatGPT's Mac app brings its own copy of Codex, so having the app is enough. It comes last: one you've installed yourself is used first. */
export const CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin';

/**
 * Apps opened from Finder get a bare PATH, without Homebrew, nvm or
 * ~/.local/bin. Ask the person's login shell for the real one.
 */
export async function loginPath(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const fallback = [env.PATH, path.join(os.homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', CODEX];
  const parts: string[] = [];
  try {
    const mark = '__PARLEY__';
    const { stdout } = await run(env.SHELL || '/bin/zsh', ['-ilc', `printf '${mark}%s${mark}' "$PATH"`], { timeout: 5000, env });
    parts.push(...(stdout.split(mark)[1] ?? '').split(':'));
  } catch { /* An unusual shell setup; the fallback covers the common places. */ }
  for (const p of fallback) if (p) parts.push(...p.split(':'));
  return [...new Set(parts.filter(Boolean))].join(':');
}

export async function findCommand(name: string, searchPath: string): Promise<string | null> {
  for (const dir of searchPath.split(':')) {
    const file = path.join(dir, name);
    try { await access(file, constants.X_OK); return file; } catch { /* keep looking */ }
  }
  return null;
}

export async function versionOf(command: string, env: NodeJS.ProcessEnv): Promise<string> {
  try { return (await run(command, ['--version'], { timeout: 10_000, env })).stdout.match(/\d+\.\S+/)?.[0] ?? ''; } catch { return ''; }
}
