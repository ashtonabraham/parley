import { existsSync } from 'node:fs';
import { readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** Claude Code keeps a transcript of every session. This looks after the ones Parley had it start on its own. */

async function transcript(env: NodeJS.ProcessEnv, session: string): Promise<string | null> {
  if (!/^[\da-f-]{36}$/.test(session)) return null;
  const projects = path.join(env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude'), 'projects');
  for (const project of await readdir(projects).catch(() => [])) {
    const file = path.join(projects, project, `${session}.jsonl`);
    if (existsSync(file)) return file;
  }
  return null;
}

/** Delete a session. Only ever for one Parley made. */
export async function forget(env: NodeJS.ProcessEnv, session: string): Promise<void> {
  const file = await transcript(env, session);
  if (!file) return;
  await rm(file, { force: true });
  await rm(file.slice(0, -'.jsonl'.length), { recursive: true, force: true }); // Long output is kept beside it.
}

/** Delete a session that another has carried on from, once it's certain that everything said in it is in the other. */
export async function replace(env: NodeJS.ProcessEnv, old: string, by: string): Promise<void> {
  const [before, after] = await Promise.all([old, by].map((s) => transcript(env, s)));
  if (!before || !after || before === after) return;
  const [had, has] = await Promise.all([before, after].map(messages));
  if (had!.size && [...had!].every((id) => has!.has(id))) await forget(env, old);
}

async function messages(file: string): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const line of (await readFile(file, 'utf8')).split('\n')) {
    if (!line) continue;
    const { type, uuid } = JSON.parse(line) as { type?: string; uuid?: string };
    if (uuid && (type === 'user' || type === 'assistant')) ids.add(uuid);
  }
  return ids;
}
