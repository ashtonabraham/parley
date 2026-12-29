import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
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
  | { type: 'ask'; requestId: string; toolId: string; tool: string; input: Record<string, unknown>; suggestions?: unknown[] }
  | { type: 'ask-cancelled'; requestId: string }
  | { type: 'trust'; trust: Trust }
  | { type: 'turn-end'; ok: boolean; durationMs: number; problem?: 'signed-out' | 'lost-session' | 'error'; message?: string }
  | { type: 'exit'; code: number | null; stderr: string };

const MODES: Record<Trust, string> = { ask: 'default', edits: 'acceptEdits', plan: 'plan' };
const TRUST: Record<string, Trust> = { default: 'ask', acceptEdits: 'edits', plan: 'plan' };

export interface AgentOptions {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  trust: Trust;
  model: string;
  effort: Effort;
  resume?: string;
  readableDirs?: string[];
}

/* eslint-disable @typescript-eslint/no-explicit-any -- the wire format is untyped JSON; narrowed below */
type Json = Record<string, any>;

export class Agent {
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
    ];
    if (opts.model !== 'default') args.push('--model', opts.model);
    if (opts.effort !== 'default') args.push('--effort', opts.effort);
    if (opts.resume) args.push('--resume', opts.resume);
    for (const dir of opts.readableDirs ?? []) args.push('--add-dir', dir);

    this.child = spawn(opts.command, args, { cwd: opts.cwd, env: opts.env });
    this.child.on('error', (err) => this.finish(null, err.message));
    this.child.on('close', (code) => this.finish(code, this.stderr));
    this.child.stdin.on('error', () => {}); // A dying process is reported by 'close'.
    this.child.stderr.on('data', (d: Buffer) => { this.stderr = (this.stderr + d).slice(-4000); });
    readLines(this.child.stdout, (line) => this.receive(line));

    this.request({ subtype: 'initialize' });
  }

  send(content: Json[]): void {
    this.interrupted = false;
    this.write({ type: 'user', message: { role: 'user', content } });
  }

  interrupt(): void { this.interrupted = true; this.request({ subtype: 'interrupt' }); }
  setTrust(trust: Trust): void { this.request({ subtype: 'set_permission_mode', mode: MODES[trust] }); }
  setModel(model: string): void { this.request({ subtype: 'set_model', model }); }

  /** Every folder besides the project that may be used from now on. It's the same as starting with them. */
  setFolders(folders: string[]): void { this.request({ subtype: 'apply_flag_settings', settings: { permissions: { additionalDirectories: folders } } }); }

  setEffort(effort: Effort): void {
    this.request({ subtype: 'apply_flag_settings', settings: { effortLevel: effort === 'default' ? null : effort } });
  }

  /** Ask Claude Code to name a conversation. Null if it can't, or there's too little to go on. */
  async nameFor(summary: string): Promise<string | null> {
    if (!this.alive) return null;
    const id = this.request({ subtype: 'generate_session_title', description: summary, persist: false });
    const body = await new Promise<Json | null>((done) => {
      this.waiting.set(id, done);
      setTimeout(() => done(null), 30_000).unref();
    });
    this.waiting.delete(id);
    return typeof body?.title === 'string' ? body.title.trim() || null : null;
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

  private finish(code: number | null, stderr: string): void {
    if (!this.alive) return;
    this.alive = false;
    for (const done of this.waiting.values()) done(null);
    this.emit({ type: 'exit', code, stderr: stderr.trim() });
  }

  private write(msg: Json): void { if (this.alive) this.child.stdin.write(`${JSON.stringify(msg)}\n`); }
  private request(request: Json): string {
    const id = `parley-${++this.nextId}`;
    this.write({ type: 'control_request', request_id: id, request });
    return id;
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
    if (msg.subtype === 'init') {
      this.emit({ type: 'session', sessionId: msg.session_id });
      this.emit({ type: 'turn-start' });
    }
    // Claude Code can change its own mode, e.g. leaving plan mode once a plan is approved.
    const trust = TRUST[msg.permissionMode];
    if (trust) this.emit({ type: 'trust', trust });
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
    if (!Array.isArray(body?.commands)) return;
    this.emit({
      type: 'ready',
      commands: body.commands.map((c: Json) => ({ name: c.name, description: c.description ?? '' })),
      models: (body.models ?? []).map((m: Json) => ({ value: m.value, name: m.displayName ?? m.value, description: m.description ?? '', efforts: m.supportedEffortLevels ?? [] })),
    });
  }

  private onRequest(msg: Json): void {
    const r = msg.request;
    if (r.subtype === 'can_use_tool') {
      this.emit({ type: 'ask', requestId: msg.request_id, toolId: r.tool_use_id, tool: r.tool_name, input: r.input ?? {}, suggestions: r.permission_suggestions });
    } else {
      // Always answer, or Claude Code would wait on us forever.
      this.write({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: `Unsupported request: ${r.subtype}` } });
    }
  }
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
