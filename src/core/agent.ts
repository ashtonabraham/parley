import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { Effort, ModelOption, SlashCommand, Trust } from '../shared/types.ts';

/**
 * One running Claude Code process.
 *
 * Claude Code speaks newline-delimited JSON over stdio. Besides chat messages
 * there is a small request/response protocol ("control" messages) that flows
 * both ways: we ask it to change model or interrupt; it asks us whether a tool
 * may run. This class owns that wire format so nothing else has to know it.
 */

export type AgentEvent =
  | { type: 'ready'; commands: SlashCommand[]; models: ModelOption[] }
  | { type: 'session'; sessionId: string }
  | { type: 'turn-start' }
  | { type: 'text-start'; key: string }
  | { type: 'text-delta'; key: string; text: string }
  | { type: 'text'; key: string; text: string }
  | { type: 'tool'; id: string; tool: string; input: Record<string, unknown> }
  | { type: 'tool-result'; id: string; ok: boolean; output: string }
  /** `why` is its own reason for asking. `insists` if it would ask whatever the mode: you have a rule to be asked, or it's too dangerous, like deleting your home folder. */
  | { type: 'ask'; requestId: string; toolId: string; tool: string; input: Record<string, unknown>; why?: string; suggestions?: unknown[]; insists: boolean }
  | { type: 'ask-cancelled'; requestId: string }
  /** `refused` if it was started to allow everything and your settings don't let it. */
  | { type: 'trust'; trust: Trust; refused?: boolean }
  | { type: 'hook' }
  /** `why` it stopped, if that wasn't simply your doing. */
  | { type: 'turn-end'; ok: boolean; durationMs: number; problem?: 'signed-out' | 'lost-session' | 'error'; message?: string; why?: string }
  | { type: 'exit'; code: number | null; stderr: string };

const MODES: Record<Trust, string> = { ask: 'default', edits: 'acceptEdits', plan: 'plan', anything: 'bypassPermissions' };
const TRUST: Record<string, Trust> = { default: 'ask', acceptEdits: 'edits', plan: 'plan', bypassPermissions: 'anything' };

/** All a gated agent may do. They only look at files. */
const LOOKING = new Set(['Read', 'Glob', 'Grep']);
/** Your own commands for these have already run by the time it's started. */
const STARTING = new Set(['SessionStart', 'Setup']);

export interface AgentOptions {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  trust: Trust;
  model: string;
  effort: Effort;
  resume?: string;
  /** An id for its session. Together with `resume`, that session is copied and left as it is. */
  session?: string;
  /** Only let it look at files until `ungate`. */
  gated?: boolean;
  readableDirs?: string[];
}

/* eslint-disable @typescript-eslint/no-explicit-any -- the wire format is untyped JSON; narrowed below */
type Json = Record<string, any>;

/** All that the engine needs of whoever is replying. */
export interface Assistant {
  readonly alive: boolean;
  /** Once its process has ended. */
  readonly gone: Promise<void>;
  send(content: Json[]): void;
  interrupt(): void;
  /** False if it won't have it. */
  setTrust(trust: Trust): Promise<boolean>;
  setModel(model: string): void;
  setEffort(effort: Effort): void;
  setFolders(folders: string[]): void;
  nameFor(summary: string): Promise<string | null>;
  allow(requestId: string, input: Json, updatedPermissions?: unknown[]): void;
  deny(requestId: string, message: string): void;
  close(): void;
}

export class Agent implements Assistant {
  private child: ChildProcessWithoutNullStreams;
  private nextId = 0;
  private stderr = '';
  private interrupted = false;
  /** Message id of the reply currently streaming; block indexes hang off it. */
  private streamId = '';
  /** Text blocks seen for each message, so final text lands on the right bubble. */
  private openText: string[] = [];
  private emit: (e: AgentEvent) => void;
  /** Requests of ours that are waiting for an answer. */
  private waiting = new Map<string, (body: Json | null) => void>();
  /** While it's gated, what lets each tool that's waiting go ahead. */
  private held: (() => void)[] | null = null;
  /** Claude Code has shown that it asks us first. */
  private guarded = false;
  private first: string;
  /** The mode it was started with, until it has confirmed it or you've chosen another. */
  private starting: Trust | null;
  private left = (): void => {};
  readonly gone = new Promise<void>((done) => { this.left = done; });
  alive = true;

  constructor(opts: AgentOptions, emit: (e: AgentEvent) => void) {
    this.emit = emit;
    const args = [
      '--print', '--verbose',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--include-partial-messages',
      '--permission-prompt-tool', 'stdio',
      '--permission-mode', MODES[opts.trust],
      '--allow-dangerously-skip-permissions', // Lets you choose "Allow everything" later on. By itself it allows nothing: the other modes ask as they always do.
    ];
    if (opts.model !== 'default') args.push('--model', opts.model);
    if (opts.effort !== 'default') args.push('--effort', opts.effort);
    if (opts.resume) args.push('--resume', opts.resume);
    if (opts.session) args.push('--session-id', opts.session, ...(opts.resume ? ['--fork-session'] : []));
    if (opts.gated) args.push('--include-hook-events');
    for (const dir of opts.readableDirs ?? []) args.push('--add-dir', dir);

    this.child = spawn(opts.command, args, { cwd: opts.cwd, env: opts.env });
    this.child.on('error', (err) => this.finish(null, err.message));
    this.child.on('close', (code) => this.finish(code, this.stderr));
    this.child.stdin.on('error', () => {}); // A dying process is reported by 'close'.
    this.child.stderr.on('data', (d: Buffer) => { this.stderr = (this.stderr + d).slice(-4000); });
    readLines(this.child.stdout, (line) => this.receive(line));

    this.starting = opts.trust;
    // Claude Code asks this before every tool, whatever your settings or the mode allow. If it gets no answer, the tool doesn't run.
    if (opts.gated) this.held = [];
    const hooks = { UserPromptSubmit: [{ hookCallbackIds: ['gate'] }], PreToolUse: [{ hookCallbackIds: ['gate'], timeout: 600 }] };
    this.first = this.request({ subtype: 'initialize', ...(opts.gated ? { hooks } : {}) });
  }

  send(content: Json[]): void {
    this.interrupted = false;
    this.write({ type: 'user', message: { role: 'user', content } });
  }

  interrupt(): void { this.interrupted = true; this.request({ subtype: 'interrupt' }); }
  /** False if Claude Code won't have it, which your settings can decide about allowing everything. */
  async setTrust(trust: Trust): Promise<boolean> {
    this.starting = null;
    return (await this.ask({ subtype: 'set_permission_mode', mode: MODES[trust] }, 5000)) !== null;
  }
  setModel(model: string): void { this.request({ subtype: 'set_model', model }); }

  /** Every folder besides the project that may be used from now on. It's the same as starting with them. */
  setFolders(folders: string[]): void { this.request({ subtype: 'apply_flag_settings', settings: { permissions: { additionalDirectories: folders } } }); }

  setEffort(effort: Effort): void {
    this.request({ subtype: 'apply_flag_settings', settings: { effortLevel: effort === 'default' ? null : effort } });
  }

  /** Ask Claude Code to name a conversation. Null if it can't, or there's too little to go on. */
  async nameFor(summary: string): Promise<string | null> {
    if (!this.alive) return null;
    const body = await this.ask({ subtype: 'generate_session_title', description: summary, persist: false }, 30_000);
    return typeof body?.title === 'string' ? body.title.trim() || null : null;
  }

  /**
   * Whether you've set up commands of your own for Claude Code to run when a message is sent, a tool is used or a
   * reply ends. They can come from your settings, the project's, or a plugin. Null if it's too old to say.
   */
  async hasHooks(): Promise<boolean | null> {
    const [settings, extras] = await Promise.all([this.ask({ subtype: 'get_settings' }, 5000), this.ask({ subtype: 'reload_plugins' }, 5000)]);
    if (!settings?.effective || !Array.isArray(extras?.plugins)) return null;
    const plugins = (extras.plugins as Json[]).filter((p) => p.path && p.path !== 'builtin');
    return runsLater(settings.effective.hooks) || (await Promise.all(plugins.map((p) => pluginHasHooks(p.path)))).some(Boolean);
  }

  /** Let it do all that it normally may, starting with whatever has been waiting. */
  ungate(): void {
    const { held } = this;
    this.held = null;
    for (const go of held ?? []) go();
  }

  allow(requestId: string, input: Json, updatedPermissions?: unknown[]): void {
    this.respond(requestId, { behavior: 'allow', updatedInput: input, ...(updatedPermissions ? { updatedPermissions } : {}) });
  }
  deny(requestId: string, message: string): void { this.respond(requestId, { behavior: 'deny', message }); }

  /** Let the process finish writing its session, then make sure it is gone. */
  close(): void {
    if (!this.alive) return;
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill(), 1500);
    this.child.once('close', () => clearTimeout(timer));
    timer.unref();
  }

  /** Stop it at once, in the middle of whatever it's doing. */
  kill(): Promise<void> {
    if (!this.alive) return this.gone;
    this.child.kill();
    const timer = setTimeout(() => this.child.kill('SIGKILL'), 1000);
    return this.gone.finally(() => clearTimeout(timer));
  }

  private finish(code: number | null, stderr: string): void {
    if (!this.alive) return;
    this.alive = false;
    this.left();
    for (const done of this.waiting.values()) done(null);
    this.emit({ type: 'exit', code, stderr: stderr.trim() });
  }

  private write(msg: Json): void { if (this.alive) this.child.stdin.write(`${JSON.stringify(msg)}\n`); }
  private request(request: Json): string {
    const id = `parley-${++this.nextId}`;
    this.write({ type: 'control_request', request_id: id, request });
    return id;
  }
  /** Ask it something and wait for the answer. Null if it can't say, or takes too long. */
  private async ask(request: Json, patience: number): Promise<Json | null> {
    if (!this.alive) return null;
    const id = this.request(request);
    const body = await new Promise<Json | null>((done) => {
      this.waiting.set(id, done);
      setTimeout(() => done(null), patience).unref();
    });
    this.waiting.delete(id);
    return body;
  }
  private respond(id: string, response: Json): void {
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
  }

  private receive(line: string): void {
    let msg: Json;
    try { msg = JSON.parse(line); } catch { return; } // Stray output from a hook or wrapper.
    // Messages from helpers (subagents) are summarised by their parent tool call.
    if (msg.parent_tool_use_id) return;
    switch (msg.type) {
      case 'system': return this.onSystem(msg);
      case 'stream_event': return this.onStream(msg.event);
      case 'assistant': return this.onAssistant(msg);
      case 'user': return this.onToolResults(msg);
      case 'result': return this.onResult(msg);
      case 'control_response': return this.onReply(msg.response);
      case 'control_cancel_request': return this.emit({ type: 'ask-cancelled', requestId: msg.request_id });
      case 'control_request': return this.onRequest(msg);
    }
  }

  private onSystem(msg: Json): void {
    if (msg.subtype === 'hook_started' && !STARTING.has(msg.hook_event)) this.emit({ type: 'hook' });
    if (msg.subtype === 'init') {
      // By now it should have asked about your message. If it hasn't, it wouldn't ask about tools either.
      if (this.held && !this.guarded) { void this.kill(); return; }
      this.emit({ type: 'session', sessionId: msg.session_id });
      this.emit({ type: 'turn-start' });
    }
    // Claude Code can change its own mode, e.g. leaving plan mode once a plan is approved.
    const trust = TRUST[msg.permissionMode];
    if (trust) this.emit({ type: 'trust', trust, refused: this.starting === 'anything' && trust !== 'anything' });
    if (trust) this.starting = null;
  }

  private onStream(ev: Json): void {
    if (ev.type === 'message_start') { this.streamId = ev.message.id; this.openText = []; }
    const key = `${this.streamId}:${ev.index}`;
    if (ev.type === 'content_block_start' && ev.content_block.type === 'text') {
      this.openText.push(key);
      this.emit({ type: 'text-start', key });
    }
    if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') this.emit({ type: 'text-delta', key, text: ev.delta.text });
  }

  private onAssistant(msg: Json): void {
    // Sent once per finished block, in order, so finished text matches the oldest open block.
    for (const [i, block] of (msg.message.content as Json[]).entries()) {
      if (block.type === 'text') {
        if (msg.error === 'authentication_failed') continue; // Reported at turn end, with a way to fix it.
        this.emit({ type: 'text', key: this.openText.shift() ?? `${msg.uuid}:${i}`, text: block.text });
      }
      if (block.type === 'tool_use') this.emit({ type: 'tool', id: block.id, tool: block.name, input: block.input ?? {} });
    }
  }

  private onToolResults(msg: Json): void {
    if (!Array.isArray(msg.message?.content)) return;
    for (const block of msg.message.content as Json[]) {
      if (block.type === 'tool_result') this.emit({ type: 'tool-result', id: block.tool_use_id, ok: !block.is_error, output: flatten(block.content) });
    }
  }

  private onResult(msg: Json): void {
    const message = [msg.result, ...(msg.errors ?? [])].filter((s) => typeof s === 'string').join('\n');
    let problem: 'signed-out' | 'lost-session' | 'error' | undefined;
    if (msg.is_error && !this.interrupted) {
      if (/not logged in|\/login|authentication/i.test(message)) problem = 'signed-out';
      else if (/no conversation found/i.test(message)) problem = 'lost-session';
      else problem = 'error';
    }
    this.interrupted = false;
    this.emit({ type: 'turn-end', ok: !msg.is_error, durationMs: msg.duration_ms ?? 0, problem, message });
  }

  private onReply(res: Json): void {
    const body = res?.response;
    this.waiting.get(res?.request_id)?.(body ?? null);
    if (res?.request_id !== this.first || !Array.isArray(body?.commands)) return;
    this.emit({
      type: 'ready',
      commands: body.commands.map((c: Json) => ({ name: c.name, description: c.description ?? '' })),
      models: (body.models ?? []).map((m: Json) => ({ value: m.value, name: m.displayName ?? m.value, description: m.description ?? '', efforts: m.supportedEffortLevels ?? [] })),
    });
  }

  private onRequest(msg: Json): void {
    const r = msg.request;
    if (r.subtype === 'can_use_tool') {
      this.emit({ type: 'ask', requestId: msg.request_id, toolId: r.tool_use_id, tool: r.tool_name, input: r.input ?? {}, suggestions: r.permission_suggestions, insists: ['rule', 'safetyCheck'].includes(r.decision_reason_type) });
    } else if (r.subtype === 'hook_callback') {
      const { hook_event_name: event, tool_name: tool } = r.input ?? {};
      const go = (): void => this.respond(msg.request_id, {});
      if (event === 'UserPromptSubmit') this.guarded = true;
      if (this.held && event !== 'UserPromptSubmit' && !LOOKING.has(tool)) this.held.push(go); else go();
    } else {
      // Always answer, or Claude Code would wait on us forever.
      this.write({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: `Unsupported request: ${r.subtype}` } });
    }
  }
}

const runsLater = (hooks: unknown): boolean => !!hooks && Object.entries(hooks).some(([event, run]) => !STARTING.has(event) && (!Array.isArray(run) || run.length > 0));

/** If it isn't clear, then yes. */
export async function pluginHasHooks(dir: string): Promise<boolean> {
  const read = async (file: string): Promise<Json> => {
    const text = await readFile(path.join(dir, file), 'utf8').catch(() => '{}');
    try { return JSON.parse(text); } catch { return { hooks: { unclear: true } }; }
  };
  const [list, about] = await Promise.all([read('hooks/hooks.json'), read('.claude-plugin/plugin.json')]);
  return runsLater(list.hooks) || (typeof about.hooks === 'string' || Array.isArray(about.hooks) ? about.hooks.length > 0 : runsLater(about.hooks?.hooks ?? about.hooks));
}

function flatten(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as Json[]).map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n');
}

/** Split a byte stream into lines without breaking multi-byte characters. */
export function readLines(stream: NodeJS.ReadableStream, onLine: (line: string) => void): void {
  const decoder = new StringDecoder('utf8');
  let rest = '';
  stream.on('data', (chunk: Buffer) => {
    const parts = (rest + decoder.write(chunk)).split('\n');
    rest = parts.pop()!;
    for (const line of parts) if (line.trim()) onLine(line);
  });
  stream.on('end', () => { if (rest.trim()) onLine(rest); });
}
