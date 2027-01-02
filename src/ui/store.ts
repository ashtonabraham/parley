import { useSyncExternalStore } from 'react';
import { projectName } from './bits.tsx';
import { settle, slide } from './slide.ts';
import { makerOf, type Bridge, type Changes, type Conversation, type Engine, type Health, type Item, type ModelOption, type SlashCommand, type TerminalInfo, type Upload } from '../shared/types.ts';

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
  /** The one project whose conversations are listed, by its folder. Null for all of them. */
  project: string | null;
  /** What you're searching the list for. */
  query: string;
  /** Whether the list of conversations is on show. */
  sidebar: boolean;
  /** Open panels, by conversation, in the order you opened them, which is how they stack. */
  panels: Record<string, Panel[]>;
  /** Panels that were just closed, and the place each is sliding out from. */
  leaving: Partial<Record<Panel, { right: number; top: number; width: number; height: number }>>;
  /** Set when you open or switch terminals yourself, so the one you see takes the keyboard just that once. */
  focusTerminal: boolean;
  terminals: Record<string, TerminalInfo[]>;
  /** The terminal in front, by conversation. In a split, the one you're using. */
  terminal: Record<string, string>;
  /** Two terminals on show together, in their places. One of them is the one in front. */
  split: Record<string, [string, string] | undefined>;
  /** Shells a new terminal can use. The first is your usual one. */
  shells: string[];
  servers: Record<string, string>;
  changes: Record<string, Changes>;
  drafts: Record<string, Draft>;
  commands: SlashCommand[];
  models: ModelOption[];
  toast: string | null;
  /** Whether Claude may start on a message before you send it. */
  early: boolean;
  /** The conversation where it has. */
  started: string | null;
}

function savedPanels(): State['panels'] {
  try {
    const saved = Object.entries(JSON.parse(localStorage.getItem('panels') ?? '{}') as State['panels']);
    return Object.fromEntries(saved.map(([id, open]) => [id, open.filter((p) => PANELS.includes(p))]));
  } catch { return {}; }
}
/** Off unless you turn it on, because a wrong guess uses some of your plan. */
function savedEarly(): boolean { try { return localStorage.getItem('early') === 'on'; } catch { return false; } }
function savedSidebar(): boolean { try { return localStorage.getItem('sidebar') !== 'hidden'; } catch { return true; } }

let state: State = {
  ready: false, health: null, conversations: [], items: {}, selected: null, project: null, query: '', sidebar: savedSidebar(), panels: savedPanels(), leaving: {}, focusTerminal: false, terminals: {}, terminal: {}, split: {}, shells: [],
  servers: {}, changes: {}, drafts: {}, commands: [], models: [], toast: null, early: savedEarly(), started: null,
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
      // You go to the one that takes its place in the list you're looking at: the one below, or above if it was last.
      // If that leaves nothing in a search or a project, it's the one that takes its place in the next wider list.
      const near = (all: Conversation[]): Conversation | undefined => { const i = all.findIndex((c) => c.id === e.id); return i < 0 ? undefined : all[i + 1] ?? all[i - 1]; };
      const next = near(found(state)) ?? near(listed(state)) ?? near(state.conversations);
      const conversations = state.conversations.filter((c) => c.id !== e.id);
      const { [e.id]: _gone, ...items } = state.items;
      setState({ conversations, items });
      if (!listed(state).length) setState({ project: null });
      if (state.selected === e.id) void select(next?.id ?? null);
      setPanels(e.id, []);
      break;
    }
    case 'item': {
      if (e.item.kind === 'user') setState(arrived(e.conversationId)); // Drawn together with what follows.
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
    case 'ahead': if (e.on || state.started === e.conversationId) setState({ started: e.on ? e.conversationId : null }); break;
    case 'agent-info': setState({ commands: e.commands, models: e.models }); break;
    case 'terminals': {
      // Typing "exit" hands the keyboard to whichever terminal takes its place.
      const typing = !!document.activeElement?.closest('.xterm');
      setState({ ...withTerminals(e.conversationId, e.terminals), ...(typing ? { focusTerminal: true } : {}) });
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

/** The conversations in the list, latest first. */
export const listed = ({ conversations, project }: Pick<State, 'conversations' | 'project'>): Conversation[] => (project === null ? conversations : conversations.filter((c) => c.cwd === project));
/** Those of them that match what you're searching for. */
export function found(s: Pick<State, 'conversations' | 'project' | 'query'>): Conversation[] {
  const q = s.query.trim().toLowerCase();
  return q ? listed(s).filter((c) => `${c.title} ${projectName(c.cwd)} ${c.preview}`.toLowerCase().includes(q)) : listed(s);
}

export async function select(id: string | null): Promise<void> {
  const hidden = id !== null && !listed(state).some((c) => c.id === id); // You always see the one you're in.
  // Each conversation has its own panels, and they're simply there. One that's still sliding out belongs to the conversation you're leaving.
  if (Object.keys(state.leaving).length || panelsOf(state).join() !== panelsOf({ ...state, selected: id }).join()) settle();
  setState({ selected: id, leaving: {}, ...(hidden ? { project: null } : {}) });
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
  if (state.project !== null && state.project !== cwd) setState({ project: null }); // It has to be in the list to slide in.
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
export function toggleSidebar(): void {
  slide({ sidebar: !state.sidebar });
  try { localStorage.setItem('sidebar', state.sidebar ? 'shown' : 'hidden'); } catch { /* It still changes for now. */ }
}

export const draftOf = (s: State, id: string): Draft => s.drafts[id] ?? EMPTY;
export function editDraft(id: string, patch: Partial<Draft>): void {
  setState({ drafts: { ...state.drafts, [id]: { ...draftOf(state, id), ...patch } } });
}

/**
 * What's on its way. It stays in the message box until it turns up in the conversation, so that both change
 * at once. The box would shrink first otherwise, and the conversation drop into the gap and jump back.
 */
const sending = new Map<string, Draft>();
/** It's there now, so take it out of the message box. Anything you've added since stays. */
function arrived(id: string): Partial<State> {
  const sent = sending.get(id);
  if (!sent) return {};
  sending.delete(id);
  const { text, uploads, comments } = draftOf(state, id);
  return { drafts: { ...state.drafts, [id]: {
    text: text.startsWith(sent.text) ? text.slice(sent.text.length) : text,
    uploads: uploads.filter((u) => !sent.uploads.includes(u)),
    comments: comments.filter((c) => !sent.comments.includes(c)),
  } } };
}

let expected = { id: '', at: -Infinity };
/** You've reached for the message box or started typing, so Claude Code can be starting while you do. */
export function expectMessage(id: string): void {
  const now = performance.now();
  if (expected.id === id && now - expected.at < 60_000) return; // It's ready, or it will be in a moment.
  expected = { id, at: now };
  void engine.getReady(id).catch(() => {}); // If something's wrong, you'll hear when you send.
}

/** What a draft says once it's sent. */
function wording({ text, comments }: Draft): string {
  const review = comments.map((c) => `- ${c.path}:${c.line}\n  \`${c.code.trim()}\`\n  ${c.text}`).join('\n');
  return [text.trim(), review && `Comments on your changes:\n${review}`].filter(Boolean).join('\n\n');
}

/** Claude starts on your message once you've stopped typing for this long, and no more than this many times for one message. */
const PAUSE = 900, TRIES = 3;
/** The message Claude was last asked to start on, and everything that would make its answer a different one. */
const early = { id: '', key: '', timer: undefined as ReturnType<typeof setTimeout> | undefined };
const tries = new Map<string, number>();
/** Projects where it can't, so it isn't tried at every pause. */
const never = new Set<string>();

/**
 * You've written something, or gone somewhere else. What Claude had started on is no use if the message has
 * changed, and once you pause it can start on the new one. If you're `sure`, pointing at Send, there's no need to wait.
 */
export function mull(id: string | null, sure = false): void {
  clearTimeout(early.timer);
  if (id && sending.has(id)) return; // Sending uses what was started.
  const c = state.conversations.find((x) => x.id === id), draft = id ? draftOf(state, id) : EMPTY, text = wording(draft);
  if (id && !text) tries.delete(id);
  // A command could do anything, and a message that stops at a comma isn't finished.
  const fit = c && state.early && makerOf(c.model) === 'claude' && c.status === 'idle' && !never.has(c.cwd) && !draft.uploads.length && text.length > 1 && !/^\/|[,;:(–—-]$/.test(text);
  const key = fit ? [id, c.trust, c.model, c.effort, text].join('\n') : '';
  if (key === early.key && !(key && sure && state.started !== id)) return;
  if (key !== early.key && early.key) { early.key = ''; void engine.thinkAhead(early.id, '').catch(() => {}); }
  const tried = tries.get(id!) ?? 0;
  if (!key || (tried >= TRIES && !sure)) return;
  early.timer = setTimeout(() => {
    Object.assign(early, { id, key });
    tries.set(id!, tried + 1);
    void engine.thinkAhead(id!, text).then((how) => {
      if (how !== 'hooks' && how !== 'unknown') return;
      never.add(c!.cwd);
      toast(how === 'hooks' ? 'Claude can’t start early in this project. You have hooks set up, and they’d run for a message you haven’t sent.' : 'Claude can’t start early with this version of Claude Code. Update it, then try again.');
    }, () => {}); // Sending works as it always has.
  }, sure ? 0 : PAUSE);
}
export function setEarly(on: boolean): void {
  never.clear();
  setState({ early: on });
  try { localStorage.setItem('early', on ? 'on' : 'off'); } catch { /* It still changes for now. */ }
}

export async function sendDraft(id: string): Promise<void> {
  if (sending.has(id)) return;
  const draft = draftOf(state, id), text = wording(draft);
  if (!text && !draft.uploads.length) return;
  clearTimeout(early.timer);
  sending.set(id, draft);
  try { await engine.send(id, text, draft.uploads); setState(arrived(id)); } catch (err) {
    if (!sending.delete(id)) editDraft(id, draft); // Never lose what someone typed.
    toast(err instanceof Error ? err.message : String(err));
  }
}

// ── Terminals ────────────────────────────────────────────────────────────────

/** The terminal in front. If that one has closed, the last one. */
export const frontTerminal = (s: State, id: string): string | undefined => {
  const open = s.terminals[id];
  return (open?.find((t) => t.id === s.terminal[id]) ?? open?.at(-1))?.id;
};
/** Take in what's open now. When half of a split has closed, the other half gets the space. */
function withTerminals(id: string, open: TerminalInfo[]): Partial<State> {
  const terminals = { ...state.terminals, [id]: open };
  const left = state.split[id]?.filter((t) => open.some((o) => o.id === t));
  if (!left || left.length === 2) return { terminals };
  return { terminals, split: { ...state.split, [id]: undefined }, terminal: { ...state.terminal, ...(left[0] ? { [id]: left[0] } : {}) } };
}
export async function loadTerminals(id: string): Promise<void> {
  const found = await attempt(engine.termList(id));
  if (found) setState({ ...withTerminals(id, found.terminals), shells: found.shells });
}
/** Bring a terminal to the front. In a split, it takes the place of the one you were using. */
export function showTerminal(id: string, terminalId: string): void {
  const pair = state.split[id];
  const front = frontTerminal(state, id);
  const split = pair && !pair.includes(terminalId) ? { ...state.split, [id]: pair.map((t) => (t === front ? terminalId : t)) as [string, string] } : state.split;
  setState({ split, terminal: { ...state.terminal, [id]: terminalId }, focusTerminal: true });
}
/** You clicked into a terminal that is already on show. */
export function enterTerminal(id: string, terminalId: string): void {
  if (frontTerminal(state, id) !== terminalId) setState({ terminal: { ...state.terminal, [id]: terminalId } });
}
/** Show the terminal in front together with its neighbour, or on its own again. */
export function toggleSplit(id: string): void {
  const open = (state.terminals[id] ?? []).map((t) => t.id);
  const front = frontTerminal(state, id);
  if (!front || open.length < 2) return;
  const at = Math.min(open.indexOf(front), open.length - 2);
  setState({ split: { ...state.split, [id]: state.split[id] ? undefined : [open[at]!, open[at + 1]!] }, terminal: { ...state.terminal, [id]: front }, focusTerminal: true });
}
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
  openPanel('terminal', id);
}

const NO_PANELS: Panel[] = [];
/** The panels open beside the conversation you're in. */
export const panelsOf = (s: Pick<State, 'selected' | 'panels'>): Panel[] => (s.selected && s.panels[s.selected]) || NO_PANELS;
/** Change what's open beside a conversation, and remember it for next time. */
function setPanels(id: string, open: Panel[], focusTerminal = state.focusTerminal): void {
  const { [id]: _was, ...others } = state.panels;
  const panels = open.length ? { ...others, [id]: open } : others;
  try { localStorage.setItem('panels', JSON.stringify(panels)); } catch { /* It still changes for now. */ }
  if (id === state.selected) slide({ panels, focusTerminal }); else setState({ panels });
}
export function openPanel(panel: Panel, id = state.selected!): void {
  const open = state.panels[id] ?? NO_PANELS;
  setPanels(id, open.includes(panel) ? open : [...open, panel], panel === 'terminal');
}
export const closePanel = (panel: Panel): void => setPanels(state.selected!, panelsOf(state).filter((p) => p !== panel));
export const togglePanel = (panel: Panel): void => (panelsOf(state).includes(panel) ? closePanel(panel) : openPanel(panel));
export function toggleAll(): void {
  const open = panelsOf(state);
  setPanels(state.selected!, open.length === PANELS.length ? [] : [...open, ...PANELS.filter((p) => !open.includes(p))], false);
}
