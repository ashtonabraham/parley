import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Where the real CLI lives, or null to skip the end-to-end tests. */
export const claudePath: string | null = (() => {
  try { return execFileSync('which', ['claude'], { encoding: 'utf8' }).trim(); } catch { return null; }
})();

export const tempDir = (name: string): string => realpathSync(mkdtempSync(path.join(os.tmpdir(), `parley-${name}-`)));

/** A clean environment: a throwaway home, a fake key, and the mock API. Never touches your account. */
export function mockEnv(url: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH, HOME: tempDir('home'), SHELL: '/bin/bash', LANG: 'C.UTF-8',
    ANTHROPIC_API_KEY: 'sk-ant-mock', ANTHROPIC_BASE_URL: url, NO_PROXY: '127.0.0.1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com',
  };
}
