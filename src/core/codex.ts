import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { CHATGPT, type Effort, type ModelOption, type Trust } from '../shared/types.ts';
import { readLines, type AgentEvent, type AgentOptions, type Assistant } from './agent.ts';

/**
 * One running Codex process, which is how ChatGPT works on your computer.
 *
 * `codex app-server` speaks newline-delimited JSON over stdio: we ask it to start a reply, it tells us what
 * happens, and it asks us whether it may do things. This class owns that format, and says the same things
 * about it that `Agent` says about Claude Code, so nothing else has to know which of the two is replying.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- the wire format is untyped JSON; narrowed below */
type Json = Record<string, any>;
type Answer = { result?: Json; error?: { message?: string } };
type Trouble = { problem: 'signed-out' | 'lost-session' | 'error'; message?: string };

const EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'] satisfies Effort[];

/**
 * What a mode means to Codex. It runs commands in a sandbox that macOS enforces, so looking around needs no
 * question: a command that tries to change something, or to go online, is stopped. Then it has to ask you to run
 * it outside the sandbox. Parley never goes by what Codex says a command does. It calls `find . -delete` a listing.
 */
const asksIn = (trust: Trust): string => (trust === 'ask' || trust === 'edits' ? 'on-request' : 'never');
const sandboxIn = (trust: Trust, folders: string[]): Json =>
  trust === 'anything' ? { type: 'dangerFullAccess' }
  : trust === 'edits' ? { type: 'workspaceWrite', writableRoots: folders, networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
  : { type: 'readOnly', networkAccess: false };
/** How far its sandbox lets it go. */
const REACH: Record<Trust, number> = { plan: 0, ask: 0, edits: 1, anything: 2 };

const PLANNING = 'The user has chosen "Plan only". You can look at files but can\'t change anything, and there is no way to ask for that now, so don\'t try. Reply with a plan. They will choose another mode when they want it carried out.';
const PLANNED = 'The user has left "Plan only". You may carry things out again.';
const NAMING = 'You name conversations between a user and a coding assistant. Reply with a name of two to four words that says what the conversation is about, in the language the user writes in. Don\'t use tools.';
const NAME = { type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false };

const say = (text: string): Json => ({ type: 'text', text, text_elements: [] });

export class Codex implements Assistant {
  private child: ChildProcessWithoutNullStreams;
  private emit: (e: AgentEvent) => void;
  private nextId = 0;
  private stderr = '';
  private cwd: string;
  private trust: Trust;
  private model: string;
  private effort: Effort;
  private folders: string[];
  /** Requests of ours that are waiting for an answer. */
  private waiting = new Map<number, (a: Answer) => void>();
  /** Requests of its own that are waiting for you. */
  private asked = new Map<string, { toolId: string; answer: (yes: boolean, keep?: boolean) => void }>();
  /** Its name for the conversation, and for the reply in progress. */
  private thread = '';
  private turn = '';
  /** How far the reply in progress may go. That's settled when it starts. */
  private reach = 0;
  /** You've said to stop, or chosen a mode that a reply in progress can't be held to. */
  private stopped: false | 'you' | 'mode' = false;
  /** It has been told it's only planning. */
  private planning = false;
  /** How hard each model thinks unless you choose. */
  private usual = new Map<string, string>();
  /** What you've been shown of each step, and the files each edit is about. */
  private steps = new Map<string, string>();
  private edits = new Map<string, Json[]>();
  /** Steps that use an extra tool, to tell which one a question is about. */
  private tools = new Map<string, string>();
  /** Names being thought of, by the thread that's thinking. */
  private naming = new Map<string, { text: string; done: (text: string) => void }>();
  private queue: Promise<void> = Promise.resolve();
  private ready: Promise<Trouble | null>;
  private left = (): void => {};
  readonly gone = new Promise<void>((done) => { this.left = done; });
  alive = true;

  constructor(opts: AgentOptions, emit: (e: AgentEvent) => void) {
    this.emit = emit;
    this.cwd = opts.cwd;
    this.trust = opts.trust;
    this.model = bare(opts.model);
    this.effort = opts.effort;
    this.folders = opts.readableDirs ?? [];
    this.child = spawn(opts.command, ['app-server'], { cwd: opts.cwd, env: opts.env });
    this.child.on('error', (err) => this.finish(null, err.message));
    this.child.on('close', (code) => this.finish(code, this.stderr));
    this.child.stdin.on('error', () => {}); // A dying process is reported by 'close'.
    this.child.stderr.on('data', (d: Buffer) => { this.stderr = (this.stderr + d).slice(-4000); });
    readLines(this.child.stdout, (line) => this.receive(line));
    this.ready = this.begin(opts.resume);
  }

  /** Everything that can be done before you've said anything. Null if all is well. */
  private async begin(resume?: string): Promise<Trouble | null> {
    const hello = await this.ask('initialize', { clientInfo: { name: 'parley', title: 'Parley', version: '0' }, capabilities: null });
    if (hello.error) return wrong(hello);
    this.write({ method: 'initialized' });
    const [account, list] = await Promise.all([this.ask('account/read', {}), this.ask('model/list', { limit: 100 })]);
    if (list.result) this.learn(list.result.data ?? []);
    // Always read-only, whatever the mode. Each message brings its own sandbox, and starting with a wider one would mark the project as trusted in your Codex settings.
    const how = { cwd: this.cwd, model: this.model || null, approvalPolicy: asksIn(this.trust), approvalsReviewer: 'user', sandbox: 'read-only' };
    const thread = resume ? await this.ask('thread/resume', { threadId: resume, excludeTurns: true, ...how }) : await this.ask('thread/start', how);
    if (thread.error) return /no rollout found|not found/i.test(thread.error.message ?? '') ? { problem: 'lost-session' } : wrong(thread);
    if (account.result?.requiresOpenaiAuth && !account.result.account) return { problem: 'signed-out' }; // Last, since with settings it can't read Codex would say this too.
    this.thread = thread.result!.thread.id;
    this.model ||= thread.result!.model;
    return null;
  }

  private learn(models: Json[]): void {
    for (const m of models) this.usual.set(m.model, m.defaultReasoningEffort);
    // Ones it would rather you didn't start with any more name their successor.
    const current = models.filter((m) => !m.hidden && !m.upgrade);
    this.emit({
      type: 'ready', commands: [],
      models: (current.length ? current : models).map((m): ModelOption => ({
        value: CHATGPT + m.model, name: m.displayName ?? m.model, description: m.description ?? '',
        efforts: (m.supportedReasoningEfforts ?? []).map((e: Json) => e.reasoningEffort).filter((e: string) => EFFORTS.includes(e)),
      })),
    });
  }

  // ── Talking ────────────────────────────────────────────────────────────────

  send(content: Json[]): void {
    this.stopped = false;
    const input = content.map((c) => (c.type === 'image' ? { type: 'image', url: `data:${c.source.media_type};base64,${c.source.data}` } : say(c.text)));
    this.queue = this.queue.then(() => this.deliver(input));
  }

  private async deliver(input: Json[]): Promise<void> {
    const trouble = await this.ready;
    if (!this.alive) return;
    if (trouble) return this.fail(trouble);
    if (this.stopped) return this.emit({ type: 'turn-end', ok: false, durationMs: 0 });
    const trust = this.trust;
    if (this.planning !== (trust === 'plan')) {
      this.planning = trust === 'plan';
      await this.ask('thread/inject_items', { threadId: this.thread, items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: this.planning ? PLANNING : PLANNED }] }] });
    }
    // Sent while it's replying, this joins the reply, and Codex leaves that as free as it was when it started.
    if (!this.turn) this.reach = REACH[trust];
    const started = await this.ask('turn/start', {
      threadId: this.thread, input, model: this.model, effort: this.effort === 'default' ? this.usual.get(this.model) ?? null : this.effort,
      approvalPolicy: asksIn(trust), approvalsReviewer: 'user', sandboxPolicy: sandboxIn(trust, this.folders),
    });
    if (started.error && this.alive) this.fail(wrong(started));
  }

  /** It can't go on, so the next message starts another. */
  private fail(trouble: Trouble): void {
    this.emit({ type: 'turn-end', ok: false, durationMs: 0, ...trouble });
    this.close();
  }

  interrupt(): void { this.halt('you'); }
  private halt(by: 'you' | 'mode'): void {
    this.stopped = by;
    if (this.turn) void this.ask('turn/interrupt', { threadId: this.thread, turnId: this.turn });
  }

  /**
   * More freedom counts at once, since Parley can answer for you. Less can't: Codex says it has understood and then
   * carries on as before, until the reply ends. So if this one could still do what you've just ruled out, it's stopped.
   */
  async setTrust(trust: Trust): Promise<boolean> {
    this.trust = trust;
    if (this.turn && REACH[trust] < this.reach) this.halt('mode');
    return true;
  }
  // These count from your next message.
  setModel(model: string): void { this.model = bare(model); }
  setEffort(effort: Effort): void { this.effort = effort; }
  setFolders(folders: string[]): void { this.folders = folders; }

  /** Have it name a conversation, in a thread that isn't kept. */
  async nameFor(summary: string): Promise<string | null> {
    if (!summary || await this.ready || !this.alive) return null;
    const thread = await this.ask('thread/start', { cwd: this.cwd, model: this.model, ephemeral: true, approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: 'read-only', baseInstructions: NAMING });
    const threadId = thread.result?.thread.id;
    if (!threadId) return null;
    const text = await new Promise<string>((done) => {
      this.naming.set(threadId, { text: '', done });
      setTimeout(() => done(''), 30_000).unref();
      void this.gone.then(() => done(''));
      void this.ask('turn/start', { threadId, input: [say(summary)], effort: 'low', outputSchema: NAME }).then((a) => { if (a.error) done(''); });
    });
    this.naming.delete(threadId);
    try { return String(JSON.parse(text).title ?? '').trim() || null; } catch { return null; }
  }

  allow(requestId: string, _input: Json, keep?: unknown[]): void { this.settle(requestId, true, !!keep); }
  /** Codex only takes a no, so what you said goes along as a message. It has to be there first, or the no would be all it hears. */
  deny(requestId: string, message: string): void {
    if (this.turn) void this.ask('turn/steer', { threadId: this.thread, expectedTurnId: this.turn, input: [say(message)] });
    this.settle(requestId, false);
  }
  private settle(requestId: string, yes: boolean, keep?: boolean): void {
    const asked = this.asked.get(requestId);
    this.asked.delete(requestId);
    asked?.answer(yes, keep);
  }

  /** Let it finish writing things down, then make sure it is gone. Any command it was still running goes too. */
  close(): void {
    if (!this.alive) return;
    this.alive = false;
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill(), 1500);
    void this.gone.then(() => clearTimeout(timer));
    timer.unref();
  }

  // ── The wire ───────────────────────────────────────────────────────────────

  private finish(code: number | null, stderr: string): void {
    const unexpected = this.alive;
    this.alive = false;
    this.left();
    for (const done of this.waiting.values()) done({ error: { message: stderr.trim() } });
    this.waiting.clear();
    if (unexpected) this.emit({ type: 'exit', code, stderr: stderr.trim() });
  }
  private write(msg: Json): void { if (this.alive) this.child.stdin.write(`${JSON.stringify(msg)}\n`); }
  private ask(method: string, params: Json): Promise<Answer> {
    if (!this.alive) return Promise.resolve({ error: {} });
    const id = ++this.nextId;
    return new Promise((done) => { this.waiting.set(id, done); this.write({ id, method, params }); });
  }

  private receive(line: string): void {
    let msg: Json;
    try { msg = JSON.parse(line); } catch { return; }
    if (!this.alive) return;
    if (!msg.method) { this.waiting.get(msg.id)?.(msg); this.waiting.delete(msg.id); }
    else if (msg.id !== undefined) this.onRequest(msg);
    else this.onNews(msg.method, msg.params ?? {});
  }

  private onNews(method: string, p: Json): void {
    const naming = this.naming.get(p.threadId);
    if (naming) {
      if (method === 'item/completed' && p.item.type === 'agentMessage') naming.text = p.item.text;
      if (method === 'turn/completed') naming.done(naming.text);
      return;
    }
    // A helper's edits are only kept in case it asks about them. What it does is summed up by the step that started it.
    if (method === 'item/started' && p.item.type === 'fileChange') this.edits.set(p.item.id, p.item.changes);
    if (method === 'serverRequest/resolved') this.withdraw(String(p.requestId));
    if (p.threadId !== this.thread) return;
    switch (method) {
      case 'turn/started':
        this.turn = p.turn.id;
        this.emit({ type: 'session', sessionId: this.thread });
        this.emit({ type: 'turn-start' });
        if (this.stopped || REACH[this.trust] < this.reach) this.halt(this.stopped || 'mode'); // You said so while it was starting.
        break;
      case 'item/agentMessage/delta': this.emit({ type: 'text-delta', key: p.itemId, text: p.delta }); break;
      case 'item/started': this.onStep(p.item, false); break;
      case 'item/completed': this.onStep(p.item, true); break;
      case 'turn/completed': this.onEnd(p.turn); break;
    }
  }

  private onStep(item: Json, done: boolean): void {
    if (item.type === 'agentMessage') return this.emit(done ? { type: 'text', key: item.id, text: item.text } : { type: 'text-start', key: item.id });
    const step = this.stepFor(item);
    if (!step) return;
    // Some only know what they did once they've done it, like a web search.
    const shown = JSON.stringify(step.input);
    if (this.steps.get(item.id) !== shown) this.emit({ type: 'tool', id: item.id, tool: step.tool, input: step.input });
    if (!done) { this.steps.set(item.id, shown); if (item.type === 'mcpToolCall') this.tools.set(step.tool, item.id); return; }
    for (const [id, { toolId }] of this.asked) if (toolId === item.id) this.withdraw(id); // It's over without your answer.
    this.emit({ type: 'tool-result', id: item.id, ok: step.ok, output: step.output ?? '' });
    this.steps.delete(item.id);
    this.edits.delete(item.id);
  }

  /** Each kind of step, as the tool of Claude Code's that does the same. */
  private stepFor(item: Json): { tool: string; input: Json; ok: boolean; output?: string } | null {
    const ok = item.status === undefined || item.status === 'completed';
    switch (item.type) {
      case 'commandExecution': return { tool: 'Bash', input: this.commandInput(item), ok, output: item.aggregatedOutput ?? '' };
      case 'fileChange': return { ...editFor(item.changes), ok };
      case 'mcpToolCall': return { tool: `mcp__${item.server}__${item.tool}`, input: item.arguments ?? {}, ok: ok && !item.error, output: item.error?.message ?? (item.result?.content ?? []).map((c: Json) => c.text ?? `[${c.type}]`).join('\n') };
      case 'webSearch': return item.action?.url ? { tool: 'WebFetch', input: { url: item.action.url }, ok } : { tool: 'WebSearch', input: { query: item.query || item.action?.query || '' }, ok };
      case 'imageView': return { tool: 'Read', input: { file_path: item.path }, ok };
      case 'imageGeneration': return { tool: 'image generation', input: {}, ok, output: item.savedPath ?? '' };
      case 'collabAgentToolCall': return item.prompt ? { tool: 'Agent', input: { description: item.prompt }, ok } : null;
      default: return null;
    }
  }
  private commandInput(p: Json): Json {
    const elsewhere = p.cwd && path.relative(real(this.cwd), real(p.cwd)) !== '';
    return { command: unwrap(p.command), ...(elsewhere ? { in_folder: p.cwd } : {}) };
  }

  private onEnd(turn: Json): void {
    const { stopped } = this;
    this.turn = '';
    this.stopped = false;
    this.steps.clear();
    this.edits.clear();
    this.tools.clear();
    if (turn.status === 'interrupted') {
      this.emit({
        type: 'turn-end', ok: false, durationMs: turn.durationMs ?? 0,
        ...(stopped === 'mode' ? { why: 'Stopped here, because ChatGPT can’t be given less freedom partway through a reply. Your next message uses the mode you chose.' } : {}),
      });
      this.close(); // Codex ends the reply but leaves its command running. Closing ends that too, and the next message picks up from here.
      return;
    }
    const { message, codexErrorInfo: info } = turn.error ?? {};
    const signedOut = info === 'unauthorized' || Object.values(info ?? {}).some((v) => (v as Json)?.httpStatusCode === 401);
    this.emit({ type: 'turn-end', ok: turn.status === 'completed', durationMs: turn.durationMs ?? 0, ...(turn.status === 'completed' ? {} : { problem: signedOut ? 'signed-out' : 'error', message }) });
  }

  // ── Asking ─────────────────────────────────────────────────────────────────

  private onRequest({ id, method, params: p }: Json): void {
    const reply = (result: Json): void => this.write({ id, result });
    const decide = (yes: boolean, keep?: boolean): void => reply({ decision: !yes ? 'decline' : keep ? 'acceptForSession' : 'accept' });
    const own = p.threadId === this.thread;
    switch (method) {
      case 'item/commandExecution/requestApproval': {
        const { host, protocol } = p.networkApprovalContext ?? {};
        const input = p.command ? this.commandInput(p) : { command: host ? `Connect to ${host} (${protocol})` : '' };
        return this.consider(id, p.itemId, 'Bash', input, p.reason, decide, input.command ? undefined : false, 'Keep allowing this command');
      }
      case 'item/fileChange/requestApproval': {
        const changes = this.edits.get(p.itemId) ?? [], { tool, input } = editFor(changes);
        const files = changes.flatMap((c) => [c.path, c.kind?.move_path]).filter(Boolean) as string[];
        // It can only be yours to allow if you can see it, and a wider permission isn't something the question shows.
        const known = !files.length || p.grantRoot ? false : this.trust === 'edits' && !this.reach && files.every((f) => inside(f, [this.cwd, ...this.folders])) ? true : undefined;
        return this.consider(id, p.itemId, tool, input, p.reason, decide, known, `Keep allowing edits to ${files.length > 1 ? 'these files' : 'this file'}`);
      }
      case 'mcpServer/elicitation/request': {
        const about = p._meta ?? {}, answer = (yes: boolean, keep?: boolean): void => reply({ action: yes ? 'accept' : 'decline', content: yes ? {} : null, _meta: keep ? { persist: 'session' } : null });
        if (about.codex_approval_kind !== 'mcp_tool_call') return answer(false); // A form of its own, which Parley has no way to show.
        const tool = `mcp__${p.serverName}__${about.tool_name}`;
        return this.consider(id, (own && this.tools.get(tool)) || `mcp-${id}`, tool, about.tool_params ?? {}, undefined, answer, undefined, about.persist?.includes('session') ? 'Keep allowing this tool' : undefined);
      }
      case 'item/permissions/requestApproval': return reply({ permissions: {}, scope: 'turn' }); // None of what it wants for the whole reply. It can still ask about one thing at a time.
      default: this.write({ id, error: { code: -32601, message: `Unsupported request: ${method}` } }); // Always answer, or it would wait on us forever.
    }
  }

  private withdraw(requestId: string): void { if (this.asked.delete(requestId)) this.emit({ type: 'ask-cancelled', requestId }); }

  /** Ask you, unless the mode you've chosen since the reply started has already answered. */
  private consider(id: string | number, toolId: string, tool: string, input: Json, why: string | undefined, answer: (yes: boolean, keep?: boolean) => void, known?: boolean, keep?: string): void {
    if (known === false || this.trust === 'plan' || this.stopped) return answer(false);
    if (known || this.trust === 'anything') return answer(true);
    this.asked.set(String(id), { toolId, answer });
    this.emit({ type: 'ask', requestId: String(id), toolId, tool, input, why: why || undefined, suggestions: keep ? [{ type: 'keep', label: keep }] : undefined, insists: false });
  }
}

const bare = (model: string): string => (model.startsWith(CHATGPT) ? model.slice(CHATGPT.length) : model);
const wrong = ({ error }: Answer): Trouble => ({ problem: 'error', message: error?.message ? `Codex couldn’t start: ${error.message}` : 'Codex couldn’t start.' });

/** Where something really is, whatever links lead there. If it doesn't exist yet, where it would be. */
function real(file: string): string {
  const parent = path.dirname(file);
  try { return realpathSync(file); } catch { return parent === file ? file : path.join(real(parent), path.basename(file)); }
}
/** Folders in a project that Codex always asks about, because what's in them can be run, or changes what it may do. */
const GUARDED = ['..', '.git', '.codex', '.agents'];
function inside(file: string, folders: string[]): boolean {
  return folders.some((f) => {
    const rel = path.relative(real(f), real(file));
    return !!rel && !path.isAbsolute(rel) && !rel.split(path.sep).some((part) => GUARDED.includes(part.toLowerCase()));
  });
}

/**
 * Codex runs everything through your shell, as in `/bin/zsh -lc 'npm test'`. Show what's inside the quotes, or
 * the whole of it if there's any doubt about where they end.
 */
export function unwrap(command: string): string {
  const inner = /^\S*\/(?:zsh|bash|sh) -l?c ([\s\S]+)$/.exec(command)?.[1];
  let plain = '';
  for (const [, single, double, safe] of inner?.matchAll(/'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|([\w@%+=:,./-]+)|[\s\S]/g) ?? []) {
    const part = single ?? double?.replace(/\\([$`"\\])/g, '$1') ?? safe;
    if (part === undefined) return command;
    plain += part;
  }
  return plain || command;
}

/** Its edits come as a list of files with a diff each. One file is shown like Claude Code's own edits, and more as a list. */
export function editFor(changes: Json[]): { tool: string; input: Json } {
  const parts = changes.map(({ path: file, kind, diff }) => {
    if (kind.type !== 'update') return { file, what: kind.type as string, before: kind.type === 'delete' ? diff as string : '', after: kind.type === 'add' ? diff as string : '' };
    const pick = (sign: string): string => String(diff).split(/^@@.*@@.*\n/m).map((hunk) => hunk.split('\n').filter((l) => l[0] === sign).map((l) => l.slice(1)).join('\n')).filter(Boolean).join('\n…\n');
    return { file, what: kind.move_path ? 'move' : 'update', to: kind.move_path as string | undefined, before: pick('-'), after: pick('+') };
  });
  const [one] = parts;
  if (parts.length === 1 && one!.what === 'add') return { tool: 'Write', input: { file_path: one!.file, content: one!.after } };
  if (parts.length === 1 && one!.what === 'update') return { tool: 'Edit', input: { file_path: one!.file, old_string: one!.before, new_string: one!.after } };
  return { tool: 'Changes', input: { files: parts } };
}
