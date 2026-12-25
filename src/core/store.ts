import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Conversation, Item, ModelOption, SlashCommand } from '../shared/types.ts';

export interface AgentInfo { commands: SlashCommand[]; models: ModelOption[] }

/**
 * Plain JSON on disk: one index plus one file per thread. Writes are debounced,
 * serialized per file and atomic (write aside, then rename), so a crash leaves
 * the previous version intact rather than half a file.
 */
export class Store {
  private timers = new Map<string, NodeJS.Timeout>();
  private pending = new Map<string, () => unknown>();
  private chain = Promise.resolve();
  readonly dir: string;

  constructor(dir: string) { this.dir = dir; }

  get attachments(): string { return path.join(this.dir, 'attachments'); }
  private threadFile(id: string): string {
    if (!/^[\w-]+$/.test(id)) throw new Error('Bad conversation id');
    return path.join(this.dir, 'threads', `${id}.json`);
  }

  async load(): Promise<Conversation[]> {
    await mkdir(path.join(this.dir, 'threads'), { recursive: true });
    await mkdir(this.attachments, { recursive: true });
    return (await readJson<Conversation[]>(path.join(this.dir, 'conversations.json'))) ?? [];
  }
  async loadItems(id: string): Promise<Item[]> { return (await readJson<Item[]>(this.threadFile(id))) ?? []; }

  saveIndex(get: () => Conversation[]): void { this.schedule(path.join(this.dir, 'conversations.json'), get); }
  saveItems(id: string, get: () => Item[]): void { this.schedule(this.threadFile(id), get); }

  /** What Claude Code last said it offers, so menus are ready before it next starts. */
  async loadAgentInfo(): Promise<AgentInfo | null> { return readJson<AgentInfo>(path.join(this.dir, 'agent.json')); }
  saveAgentInfo(info: AgentInfo): void { this.schedule(path.join(this.dir, 'agent.json'), () => info); }

  async remove(id: string): Promise<void> {
    const file = this.threadFile(id);
    clearTimeout(this.timers.get(file));
    this.timers.delete(file);
    this.pending.delete(file);
    await this.chain;
    await rm(file, { force: true });
    await rm(path.join(this.attachments, id), { recursive: true, force: true });
  }

  async addAttachment(id: string, name: string, data: Buffer): Promise<string> {
    const dir = path.join(this.attachments, id);
    await mkdir(dir, { recursive: true });
    const safe = path.basename(name).replace(/[^\w.\- ]/g, '_') || 'file';
    const file = path.join(dir, `${Date.now().toString(36)}-${safe}`);
    await writeFile(file, data);
    return file;
  }

  async flush(): Promise<void> {
    for (const [file, timer] of this.timers) { clearTimeout(timer); this.write(file); }
    this.timers.clear();
    await this.chain;
  }

  private schedule(file: string, get: () => unknown): void {
    this.pending.set(file, get);
    if (this.timers.has(file)) return;
    this.timers.set(file, setTimeout(() => { this.timers.delete(file); this.write(file); }, 300));
  }

  private write(file: string): void {
    const get = this.pending.get(file);
    if (!get) return;
    this.pending.delete(file);
    const body = JSON.stringify(get());
    this.chain = this.chain.then(async () => {
      await writeFile(`${file}.tmp`, body);
      await rename(`${file}.tmp`, file);
    }).catch((err) => console.error('Could not save', file, err));
  }
}

async function readJson<T>(file: string): Promise<T | null> {
  let raw: string;
  try { raw = await readFile(file, 'utf8'); } catch { return null; }
  try { return JSON.parse(raw) as T; } catch {
    await rename(file, `${file}.damaged`).catch(() => {}); // Keep it for rescue; never overwrite it.
    return null;
  }
}
