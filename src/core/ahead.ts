import { randomUUID } from 'node:crypto';
import { Agent, type AgentEvent, type AgentOptions } from './agent.ts';
import { forget } from './sessions.ts';

/**
 * A message Claude has started on before you've pressed Send.
 *
 * It runs in a copy of the conversation, so the real one never hears of it, and everything it has to say is kept
 * here. Until you press Send it can only look at files: anything else it wants to do waits, however much you've
 * allowed. Then either the copy becomes the conversation, or it's thrown away and nothing of it is left.
 */
export class Ahead {
  readonly text: string;
  readonly session = randomUUID();
  readonly agent: Agent;
  /** It has the message, so there's a reply to be had. */
  begun = false;
  private env: NodeJS.ProcessEnv;
  private heard: AgentEvent[] = [];
  private listen: (e: AgentEvent) => void;

  /** `failed` is called if it stops being any use. */
  constructor(text: string, opts: Omit<AgentOptions, 'session' | 'gated'>, failed: (hooks: boolean) => void) {
    this.text = text;
    this.env = opts.env;
    this.listen = (e) => {
      this.heard.push(e);
      if (e.type === 'hook' || e.type === 'exit' || (e.type === 'turn-end' && !e.ok)) failed(e.type === 'hook');
    };
    this.agent = new Agent({ ...opts, session: this.session, gated: true }, (e) => this.listen(e));
  }

  /** Give it the message, unless that would set off something of yours. */
  async begin(): Promise<'started' | 'hooks' | 'unknown'> {
    const hooks = await this.agent.hasHooks();
    if (hooks === null) return 'unknown';
    if (hooks) return 'hooks';
    this.agent.send([{ type: 'text', text: this.text }]);
    this.begun = true;
    return 'started';
  }

  /** You sent it. Hear what it has said so far and all that follows, and let it do what it's been waiting to. */
  take(listen: (e: AgentEvent) => void): void {
    const { heard } = this;
    this.heard = [];
    this.listen = listen;
    for (const e of heard) listen(e);
    this.agent.ungate();
  }

  /** You didn't. */
  async drop(): Promise<void> {
    this.listen = () => {};
    await this.agent.kill();
    await forget(this.env, this.session).catch(() => {}); // Claude Code clears its old sessions in the end anyway.
  }
}
