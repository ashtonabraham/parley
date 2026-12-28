import { useSyncExternalStore } from 'react';
import type { Bridge, Changes, Conversation, Engine, Health, Item, ModelOption, SlashCommand, TerminalInfo, Upload } from '../shared/types.ts';

declare global { interface Window { parley: Bridge } }
export const engine: Engine = window.parley.engine;
export const shell = window.parley.shell;

export type Panel = 'changes' | 'terminal' | 'preview';
export const PANELS: Panel[] = ['changes', 'terminal', 'preview'];
export interface Comment { id: string; path: string; line: number; code: string; text: string }
export interface Draft { text: string; uploads: Upload[]; comments: Comment[] }

export interface State {
  ready: boolean;
  health: Health | null;
  conversations: Conversation[];
  items: Record<string, Item[]>;
  selected: string | null;
  /** Open panels, always in the order above. */
  panels: Panel[];
  /** Set when you open or switch terminals yourself, so the one you see takes the keyboard just that once. */
  focusTerminal: boolean;
  terminals: Record<string, TerminalInfo[]>;
  /** The terminal in front, by conversation. */
  terminal: Record<string, string>;
  /** Shells a new terminal can use. The first is your usual one. */
  shells: string[];
  servers: Record<string, string>;
  changes: Record<string, Changes>;
  drafts: Record<string, Draft>;
  commands: SlashCommand[];
  models: ModelOption[];
  toast: string | null;
}

let state: State = {
  ready: false, health: null, conversations: [], items: {}, selected: null, panels: [], focusTerminal: false, terminals: {}, terminal: {}, shells: [],
  servers: {}, changes: {}, drafts: {}, commands: [], models: [], toast: null,
};
const listeners = new Set<() => void>();

export const getState = (): State => state;
export function setState(patch: Partial<State>): void {
  state = { ...state, ...patch };
  for (const fn of listeners) fn();
}
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
/** Read a slice of state. The selector must return an existing reference, not build a new one. */
export function useStore<T>(select: (s: State) => T): T { return useSyncExternalStore(subscribe, () => select(state)); }

// ── Engine events ────────────────────────────────────────────────────────────

// Words can arrive hundreds of times a second. Gather them and draw once per frame.
let deltas = new Map<string, { conversationId: string; text: string }>();
let scheduled = false;

function applyDeltas(): void {
  scheduled = false;
  if (!deltas.size) return;
  const items = { ...state.items };
  for (const [itemId, d] of deltas) {
    items[d.conversationId] = items[d.conversationId]!.map((i) => (i.id === itemId && i.kind === 'agent' ? { ...i, text: i.text + d.text } : i));
  }
  deltas = new Map();
  setState({ items });
}

export const touched = new EventTarget();

window.parley.onEvent((e) => {
  switch (e.type) {
    case 'conversation': {
      const rest = state.conversations.filter((c) => c.id !== e.conversation.id);
      setState({ conversations: [...rest, e.conversation].sort((a, b) => b.updatedAt - a.updatedAt) });
      if (e.conversation.unread && e.conversation.id === state.selected && document.hasFocus()) void engine.markRead(e.conversation.id);
      break;
    }
    case 'removed': {
      const conversations = state.conversations.filter((c) => c.id !== e.id);
      const { [e.id]: _gone, ...items } = state.items;
      setState({ conversations, items });
      if (state.selected === e.id) void select(conversations[0]?.id ?? null);
      break;
    }
    case 'item': {
      const list = state.items[e.conversationId];
      if (!list) break; // Not opened yet; it will be loaded whole.
      deltas.delete(e.item.id); // A full item replaces whatever was still queued for it.
      const at = list.findLastIndex((i) => i.id === e.item.id);
      setState({ items: { ...state.items, [e.conversationId]: at < 0 ? [...list, e.item] : list.with(at, e.item) } });
      break;
    }
    case 'delta': {
      if (!state.items[e.conversationId]) break;
      const queued = deltas.get(e.itemId);
      deltas.set(e.itemId, { conversationId: e.conversationId, text: (queued?.text ?? '') + e.text });
      if (!scheduled) { scheduled = true; setTimeout(applyDeltas, 16); }
      break;
    }
    case 'files-touched': scheduleChanges(e.conversationId); break;
    case 'server-found': setState({ servers: { ...state.servers, [e.conversationId]: e.url } }); break;
    case 'agent-info': setState({ commands: e.commands, models: e.models }); break;
    case 'terminals': {
      // Typing "exit" hands the keyboard to whichever terminal takes its place.
      const typing = !!document.activeElement?.closest('.xterm');
      setState({ terminals: { ...state.terminals, [e.conversationId]: e.terminals }, ...(typing ? { focusTerminal: true } : {}) });
      break;
    }
    case 'term-data':
    case 'term-exit': touched.dispatchEvent(new CustomEvent(e.type, { detail: e })); break;
  }
});

// ── Actions ──────────────────────────────────────────────────────────────────

let toastTimer: ReturnType<typeof setTimeout>;
export function toast(message: string): void {
  setState({ toast: message });
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => setState({ toast: null }), 4000);
}
/** Run something the person asked for; if it fails, say why. */
export async function attempt<T>(work: Promise<T>): Promise<T | undefined> {
  try { return await work; } catch (err) { toast(err instanceof Error ? err.message : String(err)); return undefined; }
}

export async function start(): Promise<void> {
  const conversations = (await attempt(engine.list())) ?? [];
  setState({ conversations: conversations.sort((a, b) => b.updatedAt - a.updatedAt), ready: true });
  await select(state.conversations[0]?.id ?? null);
  const [health, info] = await Promise.all([engine.health(), engine.agentInfo()]);
  setState({ health, ...(info.models.length ? info : {}) });
}

export async function select(id: string | null): Promise<void> {
  setState({ selected: id });
  if (!id) return;
  if (!state.items[id]) {
    const items = await attempt(engine.items(id));
    if (items) setState({ items: { ...state.items, [id]: items } });
  }
  void engine.markRead(id).catch(() => {});
  scheduleChanges(id, 0);
}

export async function newConversation(folder?: string): Promise<void> {
  const cwd = folder ?? (await attempt(shell.pickFolder()));
  if (!cwd) return;
  const c = await attempt(engine.create(cwd));
  if (c) await select(c.id);
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();
function scheduleChanges(id: string, wait = 250): void {
  if (id !== state.selected) return; // Others refresh when you open them.
  clearTimeout(timers.get(id));
  timers.set(id, setTimeout(() => void refreshChanges(id), wait));
}
export async function refreshChanges(id: string): Promise<void> {
  try { setState({ changes: { ...state.changes, [id]: await engine.changes(id) } }); } catch { /* The folder may be gone; the thread says so on send. */ }
}

const EMPTY: Draft = { text: '', uploads: [], comments: [] };
export const draftOf = (s: State, id: string): Draft => s.drafts[id] ?? EMPTY;
export function editDraft(id: string, patch: Partial<Draft>): void {
  setState({ drafts: { ...state.drafts, [id]: { ...draftOf(state, id), ...patch } } });
}

export async function sendDraft(id: string): Promise<void> {
  const draft = draftOf(state, id);
  const review = draft.comments.map((c) => `- ${c.path}:${c.line}\n  \`${c.code.trim()}\`\n  ${c.text}`).join('\n');
  const text = [draft.text.trim(), review && `Comments on your changes:\n${review}`].filter(Boolean).join('\n\n');
  if (!text && !draft.uploads.length) return;
  setState({ drafts: { ...state.drafts, [id]: EMPTY } });
  try { await engine.send(id, text, draft.uploads); } catch (err) {
    editDraft(id, draft); // Never lose what someone typed.
    toast(err instanceof Error ? err.message : String(err));
  }
}

// ── Terminals ────────────────────────────────────────────────────────────────

/** The terminal in front. If that one has closed, the last one. */
export const frontTerminal = (s: State, id: string): string | undefined => {
  const open = s.terminals[id];
  return (open?.find((t) => t.id === s.terminal[id]) ?? open?.at(-1))?.id;
};
export async function loadTerminals(id: string): Promise<void> {
  const found = await attempt(engine.termList(id));
  if (found) setState({ terminals: { ...state.terminals, [id]: found.terminals }, shells: found.shells });
}
export const showTerminal = (id: string, terminalId: string): void => setState({ terminal: { ...state.terminal, [id]: terminalId }, focusTerminal: true });
export async function newTerminal(id: string, options: { shell?: string; run?: string }): Promise<void> {
  const made = await attempt(engine.termNew(id, options));
  if (!made) return;
  const open = state.terminals[id] ?? [];
  // The engine announces it too, sometimes later than this reply.
  if (!open.some((t) => t.id === made.id)) setState({ terminals: { ...state.terminals, [id]: [...open, made] } });
  showTerminal(id, made.id);
}
export async function closeTerminal(terminalId: string): Promise<void> {
  await attempt(engine.termClose(terminalId));
  setState({ focusTerminal: true });
}
/** Run something in a terminal of its own, so it can't land in the middle of whatever another one is doing. */
export async function runInTerminal(id: string, line: string): Promise<void> {
  await newTerminal(id, { run: line });
  openPanel('terminal');
}

export const openPanel = (panel: Panel): void => setState({ panels: PANELS.filter((p) => p === panel || state.panels.includes(p)), focusTerminal: panel === 'terminal' });
export const closePanel = (panel: Panel): void => setState({ panels: state.panels.filter((p) => p !== panel) });
export const togglePanel = (panel: Panel): void => (state.panels.includes(panel) ? closePanel(panel) : openPanel(panel));
export const toggleAll = (): void => setState({ panels: state.panels.length === PANELS.length ? [] : PANELS, focusTerminal: false });
