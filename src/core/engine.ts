import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentItem, AskItem, Attachment, Changes, Conversation, Decision, EarlyStart, Effort, Engine, EngineEvent, Health, Item, Maker,
  ModelOption, NoteItem, PlanItem, QuestionItem, SlashCommand, Status, TerminalInfo, TermHistory, ToolItem, Trust, Upload,
} from '../shared/types.ts';
import { BLACK, FOLDER, makerOf, MAKERS, WHITE } from '../shared/types.ts';
import { Agent, type AgentEvent, type AgentOptions, type Assistant } from './agent.ts';
import { Ahead } from './ahead.ts';
import { Codex } from './codex.ts';
import { unusedColor } from './colors.ts';
import { describeAlways, describeEdit, describeTool, digest, recount, shortName, titleFrom } from './describe.ts';
import * as git from './git.ts';
import { findCommand, versionOf } from './locate.ts';
import { replace } from './sessions.ts';
import { Store } from './store.ts';
import { findServer, findShells, Terminals, type SpawnPty } from './terminal.ts';

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_OUTPUT = 12_000;
/** A quiet agent process is closed after this long; the next message resumes it. */
const IDLE_MS = 15 * 60 * 1000;
const REFUSED = 'Your Claude Code settings don’t let it run without asking, so it still checks with you.';
/** What Claude has started on is thrown away if you haven't sent it by now. The files it read may have changed. */
const AHEAD_MS = 2 * 60 * 1000;
const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Changes', 'Bash', 'Task', 'Agent']);

/** Conversations drift, so they are named again after this many of your messages. */
const RENAME_AT = [1, 3, 8, 20, 50];
const UNNAMED = 'New conversation';

type AskLike = AskItem | PlanItem | QuestionItem;
interface PendingAsk { requestId: string; input: Record<string, unknown>; suggestions?: unknown[]; insists: boolean; item: AskLike }

interface Thread {
  info: Conversation;
  items: Item[] | null; // null until first opened
  agent?: Assistant;
  idle?: NodeJS.Timeout;
  asks: Map<string, PendingAsk>;
  /** Streaming bubbles by the agent's block key. */
  live: Map<string, AgentItem>;
  /** The last message sent, kept so it can be retried if resuming fails. */
  lastSent?: Record<string, unknown>[];
  /** How much there was in the thread before that message. */
  before?: number;
  /** A message is on its way, though nothing shows it yet. */
  sending?: boolean;
  /** Its process has something a copy wouldn't: a command still running, a permission for this session, or an extra tool with something open. */
  tied?: boolean;
  /** Counts the times you've chosen a mode, since an answer about one can come after you've chosen the next. */
  chosen?: number;
  /** Its process came from an early start, and what to clear away once the reply is in. */
  took?: { session: string; tidy: () => Promise<void> };
}

export interface EngineOptions {
  dir: string;
  env: NodeJS.ProcessEnv;
  spawnPty: SpawnPty;
  trash: (path: string) => Promise<void>;
  /** Use these rather than look for `claude` and `codex`. */
  command?: string;
  codex?: string;
}

export class ParleyEngine implements Engine {
  private threads = new Map<string, Thread>();
  private listeners = new Set<(e: EngineEvent) => void>();
  private store: Store;
  private terminals: Terminals;
  private opts: EngineOptions;
  private info: { commands: SlashCommand[]; models: ModelOption[] } = { commands: [], models: [] };
  /** The conversation whose process was started early and hasn't been needed yet. */
  private spare: Thread | undefined;
  /** The one message Claude has started on before you've sent it. */
  private ahead: { t: Thread; it: Ahead; timer?: NodeJS.Timeout } | undefined;
  /** Counts every change of mind about that. */
  private turn = 0;
  private closed = false;

  constructor(opts: EngineOptions) {
    this.opts = opts;
    this.store = new Store(opts.dir);
    this.terminals = new Terminals(opts.spawnPty, findShells(opts.env.SHELL), (e) => this.emit(e));
  }

  async load(): Promise<void> {
    this.info = (await this.store.loadAgentInfo()) ?? this.info;
    for (const info of await this.store.load()) {
      // Nothing is running yet, whatever was true when the app last closed.
      const title = info.titled ? info.title : shortName(info.title); // Names used to be longer than fits.
      this.threads.set(info.id, { info: { ...info, title, effort: info.effort ?? 'default', status: 'idle' }, items: null, asks: new Map(), live: new Map() });
    }
    // Conversations used to have a color each. Now a project has one, and it keeps its latest conversation's.
    const latest = this.latest();
    let changed = false;
    for (const info of latest) {
      const { color } = latest.find((c) => c.cwd === info.cwd && c.color !== undefined) ?? info;
      if (info.color !== color) { info.color = color; changed = true; }
    }
    // Ones from before colors were saved get one now, oldest first.
    for (const info of latest.toReversed()) if (info.color === undefined) { info.color = this.colorFor(info.cwd); changed = true; }
    if (changed) this.store.saveIndex(() => this.index());
  }
  private latest(): Conversation[] { return this.index().sort((a, b) => b.updatedAt - a.updatedAt); }
  /** The project's color, or one that no other project has if it's new. */
  private colorFor(cwd: string): number {
    const latest = this.latest().filter((c) => c.color !== undefined);
    return latest.find((c) => c.cwd === cwd)?.color ?? unusedColor([...new Set(latest.map((c) => c.color))]);
  }

  onEvent(fn: (e: EngineEvent) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private emit(e: EngineEvent): void { for (const fn of this.listeners) fn(e); }

  async close(): Promise<void> {
    this.closed = true;
    this.terminals.closeAll();
    for (const t of this.threads.values()) this.retire(t);
    await Promise.all([this.dropAhead(), this.store.flush()]);
  }

  // ── Reading ────────────────────────────────────────────────────────────────

  private async command(maker: Maker = 'claude'): Promise<string | null> {
    const given = maker === 'claude' ? this.opts.command : this.opts.codex;
    return given ?? findCommand(maker === 'claude' ? 'claude' : 'codex', this.opts.env.PATH ?? '');
  }
  async health(): Promise<Health> {
    const find = async (maker: Maker) => {
      const cmd = await this.command(maker);
      return cmd ? { path: cmd, version: await versionOf(cmd, this.opts.env) } : null;
    };
    const [claude, chatgpt] = await Promise.all([find('claude'), find('chatgpt')]);
    return { claude, chatgpt, platform: process.platform };
  }
  async list(): Promise<Conversation[]> { return [...this.threads.values()].map((t) => t.info); }
  async agentInfo() { return this.info; }

  async items(id: string): Promise<Item[]> { return this.itemsOf(this.get(id)); }

  private async itemsOf(t: Thread): Promise<Item[]> {
    if (t.items) return t.items;
    const loaded = await this.store.loadItems(t.info.id);
    if (t.items) return t.items; // Another caller got here first.
    t.items = loaded.map(settle);
    return t.items;
  }

  private get(id: string): Thread {
    const t = this.threads.get(id);
    if (!t) throw new Error('That conversation no longer exists.');
    return t;
  }

  // ── Conversations ──────────────────────────────────────────────────────────

  async create(cwd: string): Promise<Conversation> {
    const full = path.resolve(cwd);
    if (!(await stat(full).catch(() => null))?.isDirectory()) throw new Error('Choose a folder that exists.');
    const model = (await this.command()) ? 'default' : this.modelsOf('chatgpt')[0]?.value ?? 'default';
    const now = Date.now();
    const info: Conversation = {
      id: randomUUID(), title: UNNAMED, titled: false, cwd: full, trust: 'ask', model, effort: 'default',
      createdAt: now, updatedAt: now, preview: '', unread: false, status: 'idle', color: this.colorFor(full),
    };
    const t: Thread = { info, items: [], asks: new Map(), live: new Map() };
    this.threads.set(info.id, t);
    this.changed(info);
    void this.getReady(info.id); // You're about to say something. The very first time, this is also how Parley learns which models and commands there are.
    return info;
  }

  async remove(id: string): Promise<void> {
    const t = this.get(id);
    void this.dropAhead(t);
    this.threads.delete(id);
    this.retire(t);
    this.terminals.closeAll(id);
    await this.store.remove(id);
    this.store.saveIndex(() => this.index());
    this.emit({ type: 'removed', id });
  }

  async rename(id: string, title: string): Promise<void> {
    const { info } = this.get(id);
    const name = title.trim();
    if (!name) return;
    info.title = name.slice(0, 120);
    info.titled = true;
    this.changed(info);
  }

  async setColor(id: string, color: number): Promise<void> {
    const { cwd } = this.get(id).info;
    if (color !== BLACK && color !== WHITE && (!Number.isFinite(color) || color < 0 || color >= 1)) throw new Error('That isn’t one of the colors.');
    for (const { info } of this.threads.values()) if (info.cwd === cwd && info.color !== color) { info.color = color; this.changed(info); }
  }

  async markRead(id: string): Promise<void> {
    const { info } = this.get(id);
    if (info.unread) { info.unread = false; this.changed(info); }
  }

  private index(): Conversation[] { return [...this.threads.values()].map((t) => t.info); }
  private changed(info: Conversation): void {
    if (!this.threads.has(info.id)) return;
    this.store.saveIndex(() => this.index());
    this.emit({ type: 'conversation', conversation: { ...info } });
  }

  private put(t: Thread, item: Item): void {
    if (!this.threads.has(t.info.id)) return;
    const items = t.items!;
    // Updates are nearly always to something recent, so search from the end.
    const at = items.findLastIndex((i) => i.id === item.id);
    if (at < 0) items.push(item); else items[at] = item;
    this.store.saveItems(t.info.id, () => items);
    this.emit({ type: 'item', conversationId: t.info.id, item: { ...item } });
  }
  private note(t: Thread, text: string, tone: NoteItem['tone'] = 'quiet'): void {
    this.put(t, { kind: 'note', id: randomUUID(), at: Date.now(), text, tone });
  }
  private setStatus(t: Thread, status: Status): void {
    if (t.info.status === status) return;
    t.info.status = status;
    this.changed(t.info);
  }

  // ── Talking ────────────────────────────────────────────────────────────────

  /**
   * Start Claude Code or Codex while you're still typing. With your plugins and settings that can take half a second, which
   * you'd otherwise spend waiting for the reply. Nothing is sent, so it costs nothing, and if it doesn't work out
   * then it's quiet: sending tries again, and says what's wrong.
   */
  async getReady(id: string): Promise<void> {
    const t = this.get(id);
    if (t.sending || t.info.status !== 'idle') return;
    if (!t.agent?.alive) {
      // Only one is ever kept waiting, however many conversations you look in on.
      if (this.spare && this.spare !== t) this.retire(this.spare);
      this.spare = t;
      await this.agentFor(t, true);
      if (this.spare && this.spare !== t && !t.sending && t.info.status === 'idle') { this.retire(t); return; } // You've moved on already.
    }
    this.rest(t);
  }

  /**
   * Have Claude start on a message you haven't sent, so its reply is there sooner. `send` uses that if the message
   * is still the same by then. Anything else, like another word or another mode, and it's thrown away.
   */
  async thinkAhead(id: string, text: string): Promise<EarlyStart> {
    const t = this.get(id), message = text.trim();
    if (t.sending) return 'no'; // It's being sent this very moment, and may be about to use what was started.
    if (message && this.ahead?.t === t && this.ahead.it.text === message) return 'started';
    const turn = ++this.turn;
    void this.dropAhead();
    if (makerOf(t.info.model) !== 'claude' || (t.info.maker ?? 'claude') !== 'claude') return 'no'; // Only Claude can, and only if it has heard everything.
    if (!message || t.info.status !== 'idle' || (t.tied && t.agent?.alive)) return 'no';
    const command = await this.command();
    const missing = !(await stat(t.info.cwd).catch(() => null));
    if (!command || missing || turn !== this.turn || t.sending || t.info.status !== 'idle' || this.closed || !this.threads.has(id)) return 'no';
    let hooked = false;
    const it = new Ahead(message, this.optionsFor(t, command), (hooks) => { hooked = hooks; if (this.ahead?.it === it) void this.dropAhead(); });
    this.ahead = { t, it };
    const how = await it.begin();
    if (this.ahead?.it !== it) return hooked ? 'hooks' : 'no'; // You've changed it, or sent it.
    if (how !== 'started') { void this.dropAhead(); return how; }
    this.ahead.timer = setTimeout(() => void this.dropAhead(), AHEAD_MS);
    this.ahead.timer.unref();
    this.emit({ type: 'ahead', conversationId: id, on: true });
    return how;
  }

  /** Throw away what Claude has started on, or only if it's for one conversation. */
  private async dropAhead(of?: Thread): Promise<void> {
    const { ahead } = this;
    if (ahead && (!of || ahead.t === of)) { this.endAhead(); await ahead.it.drop(); }
  }
  private endAhead(): void {
    const { t, timer } = this.ahead!;
    this.ahead = undefined;
    clearTimeout(timer);
    if (timer) this.emit({ type: 'ahead', conversationId: t.info.id, on: false });
  }

  /** What Claude has started on becomes the conversation, in place of the one it was copied from. */
  private adopt(t: Thread, it: Ahead): Assistant {
    this.endAhead();
    const { agent: was, info } = t;
    const old = info.copied ? info.sessionId : undefined; // The one you started with stays. Any copy in between has nothing the next one hasn't.
    this.retire(t);
    t.tied = false;
    t.took = { session: it.session, tidy: async () => { await was?.gone; if (old) await replace(this.opts.env, old, it.session); } };
    return t.agent = it.agent;
  }

  async send(id: string, text: string, uploads: Upload[]): Promise<void> {
    if (!text.trim() && !uploads.length) return;
    const t = this.get(id);
    t.sending = true;
    if (this.spare === t) this.spare = undefined;
    try { await this.deliver(t, text, uploads); } finally { t.sending = false; }
  }

  private async deliver(t: Thread, text: string, uploads: Upload[]): Promise<void> {
    await this.itemsOf(t);
    const attachments: Attachment[] = [];
    const content: Record<string, unknown>[] = [];
    const references: string[] = [];
    const folders: string[] = [];
    for (const up of uploads) {
      if (up.mime === FOLDER) {
        if (!up.path) continue;
        attachments.push({ name: up.name, path: up.path, mime: FOLDER });
        folders.push(up.path);
        continue;
      }
      const data = up.data ? Buffer.from(up.data, 'base64') : null;
      const file = up.path || (data ? await this.store.addAttachment(t.info.id, up.name, data) : '');
      if (!file) continue;
      attachments.push({ name: up.name, path: file, mime: up.mime, thumb: up.thumb });
      const image = IMAGE_TYPES.has(up.mime) ? (data ?? await readFile(file).catch(() => null)) : null;
      if (image && image.length <= MAX_IMAGE_BYTES) {
        content.push({ type: 'image', source: { type: 'base64', media_type: up.mime, data: image.toString('base64') } });
      } else references.push(file);
    }
    const listed = (title: string, paths: string[]): string => (paths.length ? `${title}:\n${paths.map((p) => `- ${p}`).join('\n')}` : '');
    const body = [text.trim(), listed('Attached folders', folders), listed('Attached files', references)].filter(Boolean).join('\n\n');
    if (folders.some((f) => !t.info.folders?.includes(f))) {
      t.info.folders = [...new Set([...(t.info.folders ?? []), ...folders])];
      t.agent?.setFolders(t.info.folders); // One that's already running. Otherwise it starts with them.
    }
    if (body) content.push({ type: 'text', text: body });

    const { ahead } = this;
    const early = ahead?.t === t && ahead.it.begun && !attachments.length && ahead.it.text === body && t.info.status === 'idle' ? ahead.it : null;
    if (!early) void this.dropAhead(t);

    // A reply sent while something is waiting on you answers it: no, do this instead.
    for (const ask of [...t.asks.values()]) this.settleAsk(t, ask, { type: 'deny', reason: 'See my next message.' });

    t.before = t.items!.length;
    this.put(t, { kind: 'user', id: randomUUID(), at: Date.now(), text: text.trim(), attachments, trust: t.info.trust });
    t.info.preview = text.trim().slice(0, 160) || attachments[0]?.name || '';
    t.info.updatedAt = Date.now();
    this.changed(t.info);

    t.lastSent = content;
    const agent = early ? this.adopt(t, early) : await this.agentFor(t);
    if (!agent) return;
    this.setStatus(t, 'working');
    if (early) early.take((e) => { if (t.agent === agent) this.onAgent(t, agent, e); }); else agent.send([...this.missed(t), ...content]);
    if (t.info.title === UNNAMED && t.info.status !== 'idle') void this.name(t); // A first name straight away; the reply improves it.
  }

  // ── Changing makers ────────────────────────────────────────────────────────

  /** The session this conversation has with the maker of its model, if they've talked before. */
  private sessionOf({ info }: Thread): string | undefined {
    const maker = makerOf(info.model);
    return maker === (info.maker ?? 'claude') ? info.sessionId : info.memories?.[maker]?.session;
  }

  /** What was said to another maker's model that this one hasn't heard, to go along with your message. */
  private missed(t: Thread): Record<string, unknown>[] {
    const { info } = t, maker = makerOf(info.model), from = info.maker ?? 'claude';
    if (maker === from) return [];
    const text = recount(t.items!.slice(info.memories?.[maker]?.heard ?? 0, t.before), from);
    return text ? [{ type: 'text', text }] : [];
  }

  /**
   * Another maker's model has your message. Until now nothing had changed, so choosing one and then going back
   * costs nothing. The session with the one before is kept for if you return.
   */
  private takeOver(t: Thread): void {
    const { info } = t, maker = makerOf(info.model), from = info.maker ?? 'claude';
    if (maker === from) return;
    const told = this.missed(t).length > 0, { name, company } = MAKERS[maker];
    const others = { ...info.memories };
    delete others[maker];
    if (info.sessionId) others[from] = { session: info.sessionId, copied: info.copied, heard: t.before ?? t.items!.length };
    Object.assign(info, { maker, memories: others, sessionId: undefined, copied: undefined });
    if (told) this.note(t, `${name} takes over from here. It was given a written copy of what it missed, so ${company} has that now too.`);
  }

  // ── Naming ─────────────────────────────────────────────────────────────────

  /** Name a conversation after what it's about. Never touches a name you chose. */
  private async name(t: Thread, by: Assistant | undefined = t.agent): Promise<void> {
    const items = await this.itemsOf(t);
    const sent = items.filter((i) => i.kind === 'user').length;
    const answered = items.some((i) => i.kind === 'agent');
    const title = t.info.titled ? null : await by?.nameFor(digest(items));
    if (t.info.titled || !this.threads.has(t.info.id)) return; // You may have named it meanwhile.
    if (title) {
      t.info.title = shortName(title).slice(0, 80);
      if (answered) t.info.namedAt = sent;
    } else if (answered && t.info.title === UNNAMED) {
      // Too little to summarise, like a lone "hi". Use that until there's more.
      const first = items.find((i) => i.kind === 'user');
      t.info.title = titleFrom(first?.text ?? '') || first?.attachments[0]?.name || UNNAMED;
    } else return;
    this.changed(t.info);
  }

  private async nameIfDue(t: Thread): Promise<void> {
    const sent = t.items!.filter((i) => i.kind === 'user').length;
    const last = t.info.namedAt ?? 0;
    if (!t.info.titled && RENAME_AT.some((n) => n > last && n <= sent)) await this.name(t);
  }

  /**
   * Catch up when the app starts: name conversations from before Parley could,
   * and learn which models and commands are on offer so the menus are never empty.
   */
  async catchUp(): Promise<void> {
    await Promise.all([this.catchUpClaude(), this.catchUpChatGPT()]);
  }
  /** Ask Codex for its models the first time it's here, and forget them once it's gone. Conversations with it are named as you go on with them. */
  private async catchUpChatGPT(): Promise<void> {
    const command = await this.command('chatgpt'), known = this.modelsOf('chatgpt').length > 0;
    if (!command && known) this.learn('chatgpt', { type: 'ready', commands: [], models: [] });
    if (!command || known || this.closed) return;
    await new Promise<void>((done) => {
      const helper = new Codex({ command, cwd: this.opts.dir, env: this.opts.env, trust: 'plan', model: '', effort: 'default' }, (e) => {
        if (e.type === 'ready') { this.learn('chatgpt', e); helper.close(); }
        if (e.type === 'ready' || e.type === 'exit') done();
      });
    });
  }
  private async catchUpClaude(): Promise<void> {
    const older = [...this.threads.values()].filter((t) => !t.info.titled && t.info.namedAt === undefined && t.info.preview && makerOf(t.info.model) === 'claude').slice(-30);
    const command = older.length || !this.modelsOf('claude').length ? await this.command() : null;
    if (!command) return;
    let known = (): void => {};
    const ready = new Promise<void>((done) => { known = done; });
    const helper = new Agent({ command, cwd: this.opts.dir, env: this.opts.env, trust: 'plan', model: 'default', effort: 'default' }, (e) => {
      if (e.type === 'ready') this.learn('claude', e);
      if (e.type === 'ready' || e.type === 'exit') known();
    });
    await ready;
    for (const t of older) if (helper.alive) await this.name(t, helper);
    helper.close();
  }

  private async agentFor(t: Thread, quiet = false): Promise<Assistant | null> {
    clearTimeout(t.idle);
    if (t.agent?.alive) return t.agent;
    const maker = makerOf(t.info.model);
    const command = await this.command(maker);
    const missing = !(await stat(t.info.cwd).catch(() => null));
    if (this.closed || !this.threads.has(t.info.id)) return null; // Parley was quit or the conversation deleted while we were checking.
    if (makerOf(t.info.model) !== maker) return this.agentFor(t, quiet); // You've chosen another's since.
    if (quiet && (!command || missing)) return null;
    if (!command) { this.note(t, `${maker === 'claude' ? 'Claude Code isn’t installed on this computer, so there’s nobody to reply. Install it' : 'ChatGPT needs its Mac app or the codex command, and neither is on this computer. Install one'}, then send your message again.`, 'problem'); return null; }
    if (missing) { this.note(t, `The folder ${t.info.cwd} has moved or been deleted.`, 'problem'); return null; }
    if (t.agent?.alive) return t.agent; // Started while we were checking.
    const agent: Assistant = new (maker === 'claude' ? Agent : Codex)(this.optionsFor(t, command), (e) => { if (t.agent === agent) this.onAgent(t, agent, e); });
    t.agent = agent;
    t.tied = false;
    return agent;
  }

  private optionsFor(t: Thread, command: string): AgentOptions {
    const { cwd, trust, model, effort } = t.info, resume = this.sessionOf(t);
    const folders = (t.info.folders ?? []).filter((f) => existsSync(f)); // You may have moved one since.
    return { command, cwd, env: this.opts.env, trust, model, effort, resume, readableDirs: [this.store.attachments, ...folders] };
  }

  /** Close its process. The next message starts another, which picks up where this one was. */
  private retire(t: Thread): void {
    clearTimeout(t.idle);
    if (this.spare === t) this.spare = undefined;
    t.agent?.close();
    t.agent = undefined;
  }

  /** It has nothing to do for now, so don't keep it forever. */
  private rest(t: Thread): void {
    clearTimeout(t.idle);
    t.idle = setTimeout(() => { if (t.info.status === 'idle' && !t.sending) this.retire(t); }, IDLE_MS);
    t.idle.unref();
  }

  async stop(id: string): Promise<void> {
    const t = this.get(id);
    if (t.info.status !== 'idle') t.agent?.interrupt();
  }

  async setTrust(id: string, trust: Trust): Promise<void> {
    const t = this.get(id);
    const { agent, info } = t, was = info.trust, nth = t.chosen = (t.chosen ?? 0) + 1;
    info.trust = trust;
    void this.dropAhead(t);
    const set = agent?.setTrust(trust);
    this.changed(info);
    if (trust !== 'anything' || !set) return;
    const agreed = await set;
    if (t.agent !== agent || !agent?.alive || nth !== t.chosen) return; // It has stopped, or you've chosen another since.
    if (!agreed) {
      if (info.trust === 'anything') { info.trust = was === 'anything' ? 'ask' : was; this.changed(info); }
      throw new Error(REFUSED);
    }
    // What it was already asking goes ahead too. Questions and plans are still yours, and so is anything it would ask about in any mode.
    for (const ask of [...t.asks.values()]) if (ask.item.kind === 'ask' && !ask.insists) this.settleAsk(t, ask, { type: 'allow' });
  }
  async setModel(id: string, model: string): Promise<void> {
    const t = this.get(id), was = MAKERS[makerOf(t.info.model)], now = MAKERS[makerOf(model)];
    if (was !== now && (t.info.status !== 'idle' || t.sending)) throw new Error(`Let ${was.name} finish, or stop it, before you switch to ${now.name}.`);
    t.info.model = model;
    void this.dropAhead(t);
    if (was !== now) this.retire(t); else t.agent?.setModel(model);
    // Not every model has every level.
    const offered = this.info.models.find((m) => m.value === model)?.efforts;
    if (offered && t.info.effort !== 'default' && !offered.includes(t.info.effort)) await this.setEffort(id, 'default');
    this.changed(t.info);
  }
  async setEffort(id: string, effort: Effort): Promise<void> {
    const t = this.get(id);
    t.info.effort = effort;
    void this.dropAhead(t);
    t.agent?.setEffort(effort);
    this.changed(t.info);
  }

  async answer(id: string, askId: string, decision: Decision): Promise<void> {
    const t = this.get(id);
    const ask = t.asks.get(askId);
    if (ask) this.settleAsk(t, ask, decision);
  }

  private settleAsk(t: Thread, ask: PendingAsk, d: Decision): void {
    t.asks.delete(ask.item.id);
    const { item, input, requestId } = ask;
    if (d.type === 'deny') {
      item.state = 'denied';
      t.agent?.deny(requestId, d.reason ? `The user said no, and replied: ${d.reason}` : 'The user said no. Stop and ask what they would like instead.');
    } else if (d.type === 'answers') {
      item.state = 'allowed';
      if (item.kind === 'question') { item.answers = d.answers; item.trust = t.info.trust; }
      t.agent?.allow(requestId, { ...input, answers: d.answers });
    } else {
      item.state = d.type === 'always' ? 'always' : 'allowed';
      if (d.type === 'always' && (ask.suggestions as { type?: string; destination?: string }[] | undefined)?.some((s) => s.destination === 'session' && s.type !== 'setMode')) t.tied = true;
      t.agent?.allow(requestId, input, d.type === 'always' ? ask.suggestions : undefined);
    }
    this.put(t, item);
    this.setStatus(t, t.asks.size ? 'needs-you' : 'working');
  }

  // ── Listening ──────────────────────────────────────────────────────────────

  private modelsOf(maker: Maker): ModelOption[] { return this.info.models.filter((m) => makerOf(m.value) === maker); }
  private learn(maker: Maker, e: Extract<AgentEvent, { type: 'ready' }>): void {
    const models = (Object.keys(MAKERS) as Maker[]).flatMap((m) => (m === maker ? e.models : this.modelsOf(m)));
    this.info = { commands: maker === 'claude' ? e.commands : this.info.commands, models }; // Codex has no slash commands for Parley.
    this.store.saveAgentInfo(this.info);
    this.emit({ type: 'agent-info', ...this.info });
  }

  private onAgent(t: Thread, agent: Assistant, e: AgentEvent): void {
    switch (e.type) {
      case 'ready':
        this.learn(makerOf(t.info.model), e);
        break;
      case 'session':
        this.takeOver(t);
        if (t.info.sessionId !== e.sessionId) { t.info.sessionId = e.sessionId; t.info.copied = e.sessionId === t.took?.session || undefined; this.changed(t.info); }
        break;
      case 'turn-start':
        clearTimeout(t.idle);
        if (t.info.status === 'idle') this.setStatus(t, 'working');
        break;
      case 'text-start': {
        const item: AgentItem = { kind: 'agent', id: randomUUID(), at: Date.now(), text: '', streaming: true };
        t.live.set(e.key, item);
        break; // Shown with its first words, so there is never an empty bubble.
      }
      case 'text-delta': {
        const item = t.live.get(e.key);
        if (!item) break;
        const first = !item.text;
        item.text += e.text;
        if (first) this.put(t, item);
        else this.emit({ type: 'delta', conversationId: t.info.id, itemId: item.id, text: e.text });
        break;
      }
      case 'text': {
        const item = t.live.get(e.key) ?? { kind: 'agent' as const, id: randomUUID(), at: Date.now(), text: '' };
        t.live.delete(e.key);
        if (!e.text.trim()) break;
        item.text = e.text;
        delete item.streaming;
        this.put(t, item);
        t.info.preview = e.text.replace(/[`*#]/g, '').replace(/\s+/g, ' ').trim().slice(0, 160);
        t.info.updatedAt = Date.now();
        this.changed(t.info);
        const url = findServer(e.text);
        if (url) this.emit({ type: 'server-found', conversationId: t.info.id, url });
        break;
      }
      case 'tool':
        if (e.input.run_in_background || e.tool.startsWith('mcp__')) t.tied = true;
        if (e.tool === 'AskUserQuestion' || e.tool === 'ExitPlanMode') break; // These get their own cards.
        this.put(t, { kind: 'tool', id: e.id, at: Date.now(), tool: e.tool, ...describeTool(e.tool, e.input, t.info.cwd), state: 'running' });
        break;
      case 'tool-result': this.onToolResult(t, e.id, e.ok, e.output); break;
      case 'ask': this.onAsk(t, e); break;
      case 'ask-cancelled':
        for (const [key, ask] of t.asks) {
          if (ask.requestId !== e.requestId) continue;
          t.asks.delete(key);
          ask.item.state = 'cancelled';
          this.put(t, ask.item);
        }
        if (t.info.status === 'needs-you' && !t.asks.size) this.setStatus(t, 'working');
        break;
      case 'trust':
        if (t.info.trust !== e.trust) { t.info.trust = e.trust; this.changed(t.info); }
        if (e.refused) this.note(t, REFUSED);
        break;
      case 'turn-end': this.onTurnEnd(t, agent, e); break;
      case 'exit':
        t.agent = undefined;
        if (t.info.status !== 'idle') {
          this.wrapUp(t);
          const { runs } = MAKERS[makerOf(t.info.model)];
          this.note(t, e.stderr ? `${runs} stopped unexpectedly: ${e.stderr.split('\n').at(-1)}` : `${runs} stopped unexpectedly. Send a message to pick up where you left off.`, 'problem');
          this.finishTurn(t);
        }
        break;
    }
  }

  private onToolResult(t: Thread, id: string, ok: boolean, output: string): void {
    const item = t.items!.findLast((i): i is ToolItem => i.kind === 'tool' && i.id === id);
    if (!item) return;
    const denied = t.items!.some((i) => i.kind === 'ask' && i.id === `ask-${id}` && (i.state === 'denied' || i.state === 'cancelled'));
    item.state = denied ? 'stopped' : ok ? 'done' : 'failed';
    if (item.tool === 'Bash' && /running in (the )?background/i.test(output)) t.tied = true; // It does that by itself when one takes long.
    if (!denied) item.output = output.length > MAX_OUTPUT ? `${output.slice(0, MAX_OUTPUT)}\n… ${(output.length - MAX_OUTPUT).toLocaleString('en-US')} more characters` : output;
    this.put(t, item);
    if (FILE_TOOLS.has(item.tool)) this.emit({ type: 'files-touched', conversationId: t.info.id });
    const url = item.tool === 'Bash' ? findServer(output) : null;
    if (url) this.emit({ type: 'server-found', conversationId: t.info.id, url });
  }

  private onAsk(t: Thread, e: Extract<AgentEvent, { type: 'ask' }>): void {
    const common = { id: `ask-${e.toolId}`, at: Date.now(), state: 'pending' as const };
    const item: AskLike =
      e.tool === 'AskUserQuestion' ? { ...common, kind: 'question', questions: (e.input.questions ?? []) as QuestionItem['questions'] }
      : e.tool === 'ExitPlanMode' ? { ...common, kind: 'plan', plan: String(e.input.plan ?? '') }
      : { ...common, kind: 'ask', tool: e.tool, ...describeTool(e.tool, e.input, t.info.cwd, true), edit: describeEdit(e.tool, e.input), why: e.why, always: describeAlways(e.suggestions) };
    t.asks.set(item.id, { requestId: e.requestId, input: e.input, suggestions: e.suggestions, insists: e.insists, item });
    this.put(t, item);
    t.info.unread = true;
    t.info.updatedAt = Date.now();
    t.info.status = 'needs-you';
    this.changed(t.info);
  }

  private onTurnEnd(t: Thread, agent: Assistant, e: Extract<AgentEvent, { type: 'turn-end' }>): void {
    // It was started early and failed before you'd asked it anything. That's for sending to find out, and to say.
    if (t.info.status === 'idle') { this.retire(t); return; }
    const maker = makerOf(t.info.model), { name, runs } = MAKERS[maker];
    if (e.problem === 'lost-session' && t.lastSent) {
      // Old sessions are cleared. Start fresh and resend rather than fail.
      if (maker === (t.info.maker ?? 'claude')) t.info.sessionId = undefined; else delete t.info.memories?.[maker];
      t.agent = undefined;
      agent.close();
      this.note(t, `${runs} no longer has this conversation’s history, so it’s starting fresh from here.`);
      const content = t.lastSent;
      void this.agentFor(t).then((fresh) => fresh?.send([...this.missed(t), ...content]));
      return;
    }
    this.wrapUp(t);
    if (e.problem === 'signed-out') this.put(t, { kind: 'note', id: randomUUID(), at: Date.now(), text: `${maker === 'claude' ? runs : name} isn’t signed in. Sign in from the terminal, then send your message again.`, tone: 'problem', action: 'sign-in', maker });
    else if (e.problem === 'error') this.note(t, e.message || `Something went wrong in ${runs}.`, 'problem');
    else if (!e.ok) this.note(t, e.why ?? 'Stopped');
    else if (e.durationMs >= 1000) this.note(t, `Finished in ${duration(e.durationMs)}${t.took ? ', having started before you pressed Send' : ''}`);
    if (e.ok) void t.took?.tidy().catch(() => {}); // Claude Code clears its old sessions in the end anyway.
    t.took = undefined;
    this.finishTurn(t);
    this.emit({ type: 'files-touched', conversationId: t.info.id });
    if (!e.problem) void this.nameIfDue(t);
    // A signed-out process never recovers, so the next message should start a new one.
    if (e.problem === 'signed-out') this.retire(t); else this.rest(t);
  }

  private finishTurn(t: Thread): void {
    t.info.unread = true;
    t.info.status = 'idle';
    t.info.updatedAt = Date.now();
    this.changed(t.info);
  }

  /** Nothing may be left spinning once a turn is over. */
  private wrapUp(t: Thread): void {
    t.asks.clear();
    t.live.clear();
    for (const [i, item] of t.items!.entries()) {
      const settled = settle(item);
      if (settled !== item) { t.items![i] = settled; this.put(t, settled); }
    }
  }

  // ── Project tools ──────────────────────────────────────────────────────────

  async changes(id: string): Promise<Changes> { return git.changes(this.get(id).info.cwd); }
  async startTracking(id: string): Promise<void> { return git.startTracking(this.get(id).info.cwd); }
  async discard(id: string, file: string): Promise<void> { return git.discard(this.get(id).info.cwd, file, this.opts.trash); }
  async commit(id: string, message: string, paths: string[]): Promise<void> { return git.commit(this.get(id).info.cwd, message, paths); }
  async findFiles(id: string, query: string): Promise<string[]> { return git.findFiles(this.get(id).info.cwd, query); }

  async termList(id: string): Promise<{ terminals: TerminalInfo[]; shells: string[] }> {
    this.get(id);
    if (!this.terminals.list(id).length) this.terminals.add(id);
    return { terminals: this.terminals.list(id), shells: this.terminals.shells };
  }
  async termNew(id: string, options?: { shell?: string; run?: string }): Promise<TerminalInfo> { this.get(id); return this.terminals.add(id, options); }
  async termOpen(id: string, terminalId: string, cols: number, rows: number): Promise<TermHistory> {
    const { cwd } = this.get(id).info;
    return this.terminals.start(terminalId, cwd || os.homedir(), this.opts.env, cols, rows);
  }
  async termInput(terminalId: string, data: string): Promise<void> { this.terminals.write(terminalId, data); }
  async termResize(terminalId: string, cols: number, rows: number): Promise<void> { this.terminals.resize(terminalId, cols, rows); }
  async termClose(terminalId: string): Promise<void> { this.terminals.close(terminalId); }
}

/** Close out anything in progress. Returns the same object when there is nothing to do. */
function settle(item: Item): Item {
  if (item.kind === 'tool' && item.state === 'running') return { ...item, state: 'stopped' };
  if ((item.kind === 'ask' || item.kind === 'plan' || item.kind === 'question') && item.state === 'pending') return { ...item, state: 'cancelled' };
  if (item.kind === 'agent' && item.streaming) { const { streaming: _, ...rest } = item; return rest; }
  return item;
}

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} second${s === 1 ? '' : 's'}`;
  const m = Math.floor(s / 60);
  return s % 60 ? `${m} min ${s % 60} sec` : `${m} min`;
}
